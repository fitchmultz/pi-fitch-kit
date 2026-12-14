import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { resolveAgainstDir } from "./execution-cwd.ts";
import { parseRunnerArgs, parseShellRunnerArgs, unwrapCommandDetail } from "./tmux-guard-argv.ts";
import { hasTmuxKillKeywords } from "./tmux-guard-script.ts";

/** Bounds cyclic shell invocations (e.g. `sh a.sh` invoking `sh a.sh`). */
export const MAX_INSPECT_DEPTH = 3;
/** Avoids reading large binary files passed to interpreters (e.g. archives or dumps). */
export const MAX_SCRIPT_BYTES = 256 * 1024;

export const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
export const SCRIPT_RUNNERS = new Set([
	"bun",
	"node",
	"deno",
	"tsx",
	"python",
	"python3",
	"ruby",
	"perl",
]);

const DIRECT_DANGER_RE = /(?:tmux|pkill|killall|kill-ser|kill-ses)/i;
const RUNNER_TRIGGER_RE =
	/\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs)\b/;
const ENV_ASSIGN_RE = /^[A-Za-z_]\w*=/;
const CD_DYNAMIC_META_RE = /[*?[{]/;

type SimpleStatement = {
	argv: string[];
	inputFiles: string[];
	hasWriteFile: boolean;
	fromPipe: boolean;
};

type TokenStep = {
	readonly value: string;
	readonly next: number;
};

type RedirStep = {
	readonly next: number;
	readonly inputFile?: string;
	readonly hasWriteFile?: boolean;
};

/** Reads a regular file (following symlinks) from disk up to MAX_SCRIPT_BYTES. */
export const readDiskScript = (fullPath: string): string | undefined => {
	try {
		const stat = statSync(fullPath, { throwIfNoEntry: false });
		if (stat === undefined || !stat.isFile() || stat.size > MAX_SCRIPT_BYTES) {
			return undefined;
		}
		return readFileSync(fullPath, "utf8");
	} catch {
		return undefined;
	}
};

const readSingleQuoted = (source: string, start: number): TokenStep | undefined => {
	const end = source.indexOf("'", start + 1);
	return end < 0 ? undefined : { value: source.slice(start + 1, end), next: end + 1 };
};

const readDoubleQuoted = (source: string, start: number): TokenStep | undefined => {
	let cursor = start + 1;
	while (cursor < source.length) {
		const ch = source[cursor];
		if (ch === '"') {
			return { value: source.slice(start + 1, cursor), next: cursor + 1 };
		}
		if (ch === "$" || ch === "`" || ch === "\\") {
			return undefined;
		}
		cursor += 1;
	}
	return undefined;
};

const isTokenDelimiter = (ch: string): boolean =>
	ch === " " ||
	ch === "\t" ||
	ch === "\r" ||
	ch === "\n" ||
	ch === ";" ||
	ch === "|" ||
	ch === "&" ||
	ch === "<" ||
	ch === ">";

const isBailoutChar = (ch: string): boolean =>
	ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "$" || ch === "`" || ch === "\\";

const readSimpleWord = (source: string, start: number): TokenStep | undefined => {
	let cursor = start;
	let value = "";
	while (cursor < source.length) {
		const ch = source[cursor];
		if (ch === undefined || isTokenDelimiter(ch)) {
			break;
		}
		if (ch === "'" || ch === '"') {
			const quoted =
				ch === "'" ? readSingleQuoted(source, cursor) : readDoubleQuoted(source, cursor);
			if (quoted === undefined) {
				return undefined;
			}
			value += quoted.value;
			cursor = quoted.next;
			continue;
		}
		if (isBailoutChar(ch)) {
			return undefined;
		}
		value += ch;
		cursor += 1;
	}
	return cursor === start ? undefined : { value, next: cursor };
};

const skipInlineSpaces = (source: string, start: number): number => {
	let cursor = start;
	while (cursor < source.length && (source[cursor] === " " || source[cursor] === "\t")) {
		cursor += 1;
	}
	return cursor;
};

const FD_DIGITS = new Set(["0", "1", "2"]);
/**
 * Positively recognized simple non-exec utilities allowed on the fast path alongside
 * `SCRIPT_RUNNERS`, `SHELL_RUNNERS`, and `cd`/`pushd`. Every shell reserved word
 * (`if`/`then`/`for`/`while`/`case`/`time`/`!`/`[[`, etc.), unknown wrapper, or
 * unrecognized command head falls through to full `sh-syntax` AST parsing.
 */
const SAFE_SIMPLE_COMMANDS: ReadonlySet<string> = new Set([
	"basename",
	"cargo",
	"cat",
	"cmp",
	"cut",
	"date",
	"df",
	"diff",
	"dirname",
	"du",
	"echo",
	"egrep",
	"false",
	"fgrep",
	"file",
	"git",
	"go",
	"grep",
	"head",
	"id",
	"jq",
	"ls",
	"md5sum",
	"mkdir",
	"npm",
	"pnpm",
	"printenv",
	"printf",
	"pwd",
	"readlink",
	"realpath",
	"rg",
	"rm",
	"sha256sum",
	"shasum",
	"sleep",
	"sort",
	"stat",
	"tail",
	"touch",
	"tr",
	"true",
	"uname",
	"uniq",
	"wc",
	"which",
	"whoami",
	"yarn",
]);

const skipRedirPrefix = (source: string, start: number): number => {
	const ch = source[start];
	const next = source[start + 1];
	if (ch !== undefined && FD_DIGITS.has(ch) && (next === "<" || next === ">")) {
		return start + 1;
	}
	if (ch === "&" && next === ">") {
		return start + 1;
	}
	return start;
};

const readInputRedir = (source: string, cursor: number): RedirStep | undefined => {
	const after = source[cursor + 1];
	if (after === "<" || after === "(" || after === "&") {
		return undefined;
	}
	const target = readSimpleWord(source, skipInlineSpaces(source, cursor + 1));
	return target === undefined ? undefined : { next: target.next, inputFile: target.value };
};

const readOutputRedir = (source: string, start: number): RedirStep | undefined => {
	let cursor = start + 1;
	const next = source[cursor];
	if (next === "&") {
		const fd = source[cursor + 1];
		return fd === "1" || fd === "2" || fd === "-" ? { next: cursor + 2 } : undefined;
	}
	if (next === "(") {
		return undefined;
	}
	if (next === ">" || next === "|") {
		cursor += 1;
	}
	const target = readSimpleWord(source, skipInlineSpaces(source, cursor));
	return target === undefined
		? undefined
		: { next: target.next, hasWriteFile: target.value !== "/dev/null" };
};

const readRedirAt = (source: string, start: number): RedirStep | undefined => {
	const cursor = skipRedirPrefix(source, start);
	const op = source[cursor];
	if (op === "<") {
		return readInputRedir(source, cursor);
	}
	if (op === ">") {
		return readOutputRedir(source, cursor);
	}
	return undefined;
};

const isRedirStart = (source: string, cursor: number): boolean => {
	const ch = source[cursor];
	if (ch === "<" || ch === ">") {
		return true;
	}
	const next = source[cursor + 1];
	return (
		((ch === "0" || ch === "1" || ch === "2") && (next === "<" || next === ">")) ||
		(ch === "&" && next === ">")
	);
};

const makeStatement = (fromPipe: boolean): SimpleStatement => ({
	argv: [],
	inputFiles: [],
	hasWriteFile: false,
	fromPipe,
});

const readSeparator = (
	source: string,
	cursor: number,
): { next: number; fromPipe: boolean } | undefined => {
	const ch = source[cursor];
	const next = source[cursor + 1];
	if (ch === ";" || ch === "\n" || ch === "\r") {
		return { next: cursor + 1, fromPipe: false };
	}
	if (ch === "&" && next === "&") {
		return { next: cursor + 2, fromPipe: false };
	}
	if (ch === "|") {
		if (next === "|") {
			return { next: cursor + 2, fromPipe: false };
		}
		return { next: cursor + (next === "&" ? 2 : 1), fromPipe: true };
	}
	return undefined;
};

type StatementToken =
	| { readonly kind: "word"; readonly value: string; readonly next: number }
	| {
			readonly kind: "redir";
			readonly next: number;
			readonly inputFile?: string;
			readonly hasWriteFile?: boolean;
	  };

const readStatementToken = (source: string, cursor: number): StatementToken | undefined => {
	if (isRedirStart(source, cursor)) {
		const redir = readRedirAt(source, cursor);
		return redir === undefined ? undefined : { kind: "redir", ...redir };
	}
	if (source[cursor] === "&") {
		return undefined;
	}
	const word = readSimpleWord(source, cursor);
	return word === undefined ? undefined : { kind: "word", value: word.value, next: word.next };
};

/** Parses simple shell statements without `sh-syntax`, returning `undefined` on any complex construct. */
const tokenizeSimpleShell = (source: string): SimpleStatement[] | undefined => {
	const statements: SimpleStatement[] = [];
	let current = makeStatement(false);
	let cursor = 0;

	const flush = (fromPipe: boolean): void => {
		if (current.argv.length > 0 || current.inputFiles.length > 0 || current.hasWriteFile) {
			statements.push(current);
		}
		current = makeStatement(fromPipe);
	};

	const applyToken = (token: StatementToken): void => {
		if (token.kind === "word") {
			current.argv.push(token.value);
			return;
		}
		if (token.inputFile !== undefined) {
			current.inputFiles.push(token.inputFile);
		}
		if (token.hasWriteFile === true) {
			current.hasWriteFile = true;
		}
	};

	while (cursor < source.length) {
		cursor = skipInlineSpaces(source, cursor);
		if (cursor >= source.length) {
			break;
		}
		if (source[cursor] === "#") {
			const nl = source.indexOf("\n", cursor);
			cursor = nl < 0 ? source.length : nl;
			continue;
		}
		const sep = readSeparator(source, cursor);
		if (sep !== undefined) {
			flush(sep.fromPipe);
			cursor = sep.next;
			continue;
		}
		const token = readStatementToken(source, cursor);
		if (token === undefined) {
			return undefined;
		}
		applyToken(token);
		cursor = token.next;
	}
	flush(false);
	if (statements.length > 1 && statements.some((stmt) => stmt.hasWriteFile)) {
		return undefined;
	}
	return statements;
};

const stripLeadingEnvAssignments = (argv: readonly string[]): readonly string[] => {
	let index = 0;
	while (index < argv.length && ENV_ASSIGN_RE.test(argv[index] ?? "")) {
		index += 1;
	}
	return argv.slice(index);
};

const applyChdirs = (baseDir: string, chdirs: readonly string[]): string => {
	let current = baseDir;
	for (const dir of chdirs) {
		if (dir.length > 0 && !dir.includes("\0")) {
			current = resolveAgainstDir(current, dir);
		}
	}
	return current;
};

const resolveChdirCwds = (
	baseCwds: readonly string[],
	chdirs: readonly string[],
	onRelativeLookup: (() => void) | undefined,
): readonly string[] => {
	if (chdirs.length === 0) {
		return baseCwds;
	}
	if (chdirs.some((dir) => !isAbsolute(dir) && !dir.startsWith("~"))) {
		onRelativeLookup?.();
	}
	return [...new Set(baseCwds.map((base) => applyChdirs(base, chdirs)))];
};

const findStaticCdTarget = (
	args: readonly string[],
): { ok: true; target: string | undefined } | { ok: false } => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index] ?? "";
		if (arg === "--") {
			return { ok: true, target: args[index + 1] };
		}
		if (arg === "-L" || arg === "-P") {
			index += 1;
			continue;
		}
		if (arg.startsWith("-")) {
			return { ok: false };
		}
		return { ok: true, target: arg };
	}
	return { ok: true, target: undefined };
};

const isStaticCdPath = (target: string): boolean =>
	target !== "-" && target.length > 0 && !target.includes("\0") && !CD_DYNAMIC_META_RE.test(target);

const resolveCdNextCwds = (
	cmd: string,
	args: readonly string[],
	cwds: readonly string[],
	onRelativeLookup: (() => void) | undefined,
): readonly string[] | undefined => {
	const parsed = findStaticCdTarget(args);
	if (!parsed.ok) {
		return undefined;
	}
	if (parsed.target === undefined) {
		return cmd === "cd" ? [...new Set([homedir(), ...cwds])] : undefined;
	}
	if (!isStaticCdPath(parsed.target)) {
		return undefined;
	}
	if (!isAbsolute(parsed.target) && !parsed.target.startsWith("~")) {
		onRelativeLookup?.();
	}
	const nextCwd = resolveAgainstDir(cwds[0] ?? process.cwd(), parsed.target);
	// Always keep fallback cwds on the allow-fast-path so conditional `cd` (`||`) stays sound.
	return [...new Set([nextCwd, ...cwds])];
};

const loadDiskScript = (
	rawPath: string,
	cwds: readonly string[],
	onRelativeLookup: (() => void) | undefined,
): string | undefined => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	if (!isAbsolute(rawPath) && !rawPath.startsWith("~")) {
		onRelativeLookup?.();
	}
	for (const baseCwd of cwds) {
		const diskText = readDiskScript(resolveAgainstDir(baseCwd, rawPath));
		if (diskText !== undefined) {
			return diskText;
		}
	}
	return undefined;
};

const isSafeScriptRunner = (
	cmd: string,
	args: readonly string[],
	stmt: SimpleStatement,
	cwds: readonly string[],
	onRelativeLookup: (() => void) | undefined,
): boolean => {
	const { inlineCodes, scriptPaths, mayReadStdin } = parseRunnerArgs(cmd, args);
	if (inlineCodes.some((code) => hasTmuxKillKeywords(code))) {
		return false;
	}
	if (mayReadStdin && stmt.fromPipe) {
		return false;
	}
	const candidates = mayReadStdin ? [...scriptPaths, ...stmt.inputFiles] : scriptPaths;
	for (const scriptPath of candidates) {
		const text = loadDiskScript(scriptPath, cwds, onRelativeLookup);
		if (text !== undefined && hasTmuxKillKeywords(text)) {
			return false;
		}
	}
	return true;
};

const isSafeShellRunner = (
	args: readonly string[],
	stmt: SimpleStatement,
	cwds: readonly string[],
	depth: number,
	onRelativeLookup: (() => void) | undefined,
): boolean => {
	if (depth >= MAX_INSPECT_DEPTH) {
		return true;
	}
	const { inline, scriptPath } = parseShellRunnerArgs(args);
	if (inline !== undefined) {
		return isDefinitelySafeWithoutShSyntax(inline, cwds, depth + 1, onRelativeLookup);
	}
	if (scriptPath !== undefined) {
		const text = loadDiskScript(scriptPath, cwds, onRelativeLookup);
		return (
			text === undefined || isDefinitelySafeWithoutShSyntax(text, cwds, depth + 1, onRelativeLookup)
		);
	}
	if (stmt.fromPipe) {
		return false;
	}
	for (const inputFile of stmt.inputFiles) {
		const text = loadDiskScript(inputFile, cwds, onRelativeLookup);
		if (
			text !== undefined &&
			!isDefinitelySafeWithoutShSyntax(text, cwds, depth + 1, onRelativeLookup)
		) {
			return false;
		}
	}
	return true;
};

type FastPathScope = {
	readonly cwds: readonly string[];
	readonly depth: number;
	readonly onRelativeLookup: (() => void) | undefined;
};

const isSafeCommand = (
	rawCmd: string,
	args: readonly string[],
	stmt: SimpleStatement,
	scope: FastPathScope,
): boolean => {
	const cmd = basename(rawCmd);
	if (SCRIPT_RUNNERS.has(cmd)) {
		return isSafeScriptRunner(cmd, args, stmt, scope.cwds, scope.onRelativeLookup);
	}
	if (SHELL_RUNNERS.has(cmd)) {
		return isSafeShellRunner(args, stmt, scope.cwds, scope.depth, scope.onRelativeLookup);
	}
	return rawCmd === cmd && SAFE_SIMPLE_COMMANDS.has(cmd);
};

const isSafeStatement = (
	stmt: SimpleStatement,
	scope: FastPathScope,
): { safe: boolean; nextCwds: readonly string[] } => {
	const cleaned = stripLeadingEnvAssignments(stmt.argv);
	if (cleaned.length === 0) {
		return { safe: true, nextCwds: scope.cwds };
	}
	const detail = unwrapCommandDetail(cleaned);
	if (detail.splitStrings.length > 0) {
		return { safe: false, nextCwds: scope.cwds };
	}
	const callCwds = resolveChdirCwds(scope.cwds, detail.chdirs, scope.onRelativeLookup);
	const rawCmd = detail.argv[0];
	if (rawCmd === undefined) {
		return { safe: true, nextCwds: scope.cwds };
	}
	const cmd = basename(rawCmd);
	const args = detail.argv.slice(1);
	if (cmd === "cd" || cmd === "pushd") {
		const nextCwds = resolveCdNextCwds(cmd, args, callCwds, scope.onRelativeLookup);
		return nextCwds === undefined
			? { safe: false, nextCwds: scope.cwds }
			: { safe: true, nextCwds };
	}
	return {
		safe: isSafeCommand(rawCmd, args, stmt, { ...scope, cwds: callCwds }),
		nextCwds: scope.cwds,
	};
};

/**
 * Sound allow-fast-path that proves routine commands cannot trigger `tmux-guard` without
 * dynamically importing `sh-syntax` (~39 MB Go WASM). Returns `false` on any ambiguity so
 * callers fall through to full `sh-syntax` AST inspection.
 */
export const isDefinitelySafeWithoutShSyntax = (
	command: string,
	cwds: readonly string[],
	depth: number,
	onRelativeLookup?: () => void,
): boolean => {
	if (DIRECT_DANGER_RE.test(command)) {
		return false;
	}
	if (!RUNNER_TRIGGER_RE.test(command)) {
		return true;
	}
	const statements = tokenizeSimpleShell(command);
	if (statements === undefined) {
		return false;
	}
	let currentCwds = cwds;
	for (const stmt of statements) {
		const result = isSafeStatement(stmt, { cwds: currentCwds, depth, onRelativeLookup });
		if (!result.safe) {
			return false;
		}
		currentCwds = result.nextCwds;
	}
	return true;
};
