import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type * as shSyntax from "sh-syntax";
import {
	ADVICE,
	formatShellOutputCall,
	inspectProcessKill,
	inspectScriptSourceWithShell,
	inspectTmuxArgs,
	parseRunnerArgs,
	parseShellRunnerArgs,
	parseTeeArgs,
	unwrapCommand,
	unwrapCommandWithChdir,
} from "./tmux-guard-argv.ts";

type BinaryCmd = shSyntax.BinaryCmd;
type CallExpr = shSyntax.CallExpr;
type Node = shSyntax.Node;
type Stmt = shSyntax.Stmt;
type Word = shSyntax.Word;
type WordPart = shSyntax.WordPart;
type ShRuntime = {
	sh: typeof shSyntax;
	writeRedirOps: ReadonlySet<number>;
	appendRedirOps: ReadonlySet<number>;
	readRedirOps: ReadonlySet<number>;
};

/** Bounds cyclic shell invocations (e.g. `sh a.sh` invoking `sh a.sh`). */
const MAX_INSPECT_DEPTH = 3;
/** Avoids reading large binary files passed to interpreters (e.g. archives or dumps). */
const MAX_SCRIPT_BYTES = 256 * 1024;
/** Event emitted to resolve the active directory from `pi-change-working-dir`. */
const RESOLVE_CWD_EVENT = "pi-change-working-dir:resolve-execution-cwd";

const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SCRIPT_RUNNERS = new Set(["bun", "node", "deno", "tsx", "python", "python3", "ruby", "perl"]);
const DIRECT_SHELL_EXT_RE = /\.(?:sh|bash|zsh|ksh)$/i;
const DIRECT_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb|pl)$/i;
const SHEBANG_SCRIPT_RE = /\b(?:node|bun|deno|tsx|python3?|ruby|perl)\b/;
const SHEBANG_SHELL_RE = /\b(?:sh|bash|zsh|dash|ksh)\b/;
const DIRECTORY_CHANGERS = new Set(["cd", "pushd", "popd"]);

let shRuntime: ShRuntime | undefined;

const loadShRuntime = async (): Promise<ShRuntime> => {
	if (shRuntime !== undefined) {
		return shRuntime;
	}
	const sh = await import("sh-syntax");
	const { RedirOperator } = sh;
	shRuntime = {
		sh,
		writeRedirOps: new Set<number>([
			RedirOperator.RdrOut,
			RedirOperator.AppOut,
			RedirOperator.ClbOut,
			RedirOperator.AppClob,
			RedirOperator.RdrAll,
			RedirOperator.AppAll,
			RedirOperator.RdrAllClob,
			RedirOperator.AppAllClob,
		]),
		appendRedirOps: new Set<number>([
			RedirOperator.AppOut,
			RedirOperator.AppClob,
			RedirOperator.AppAll,
			RedirOperator.AppAllClob,
		]),
		readRedirOps: new Set<number>([RedirOperator.RdrIn, RedirOperator.RdrInOut]),
	};
	return shRuntime;
};

const FAST_TRIGGER_RE =
	/(?:tmux|pkill|killall|kill-ser|kill-ses|\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs|source)\b|(?:^|[;\s&|()])(?:\.\s|\.?\.?\/|~\b))/;
const FALLBACK_DANGER_RE =
	/(?:tmux[\s\S]*?(?:kill-ser|kill-ses[\s\S]*?-a)|(?:pkill|killall)[\s\S]*?tmux)/;

type SourceReader = { source: string; charIndex: (n: number) => number; runtime: ShRuntime };
type InspectContext = {
	cwd: string;
	scriptPath?: string | undefined;
	depth: number;
	inlineFiles: ReadonlyMap<string, string>;
};

/** Expands `~` or `~/...` and resolves relative paths against `baseDir`. */
const resolveAgainstDir = (baseDir: string, rawPath: string): string => {
	if (rawPath === "~") {
		return homedir();
	}
	if (rawPath.startsWith("~/")) {
		return resolve(homedir(), rawPath.slice(2));
	}
	return resolve(baseDir, rawPath);
};

/** Unescapes bash backslash sequences inside an unquoted or double-quoted literal token. */
const unescapeLit = (value: string, inDoubleQuotes: boolean): string =>
	inDoubleQuotes
		? value.replace(/\\(["$`\\\n])/g, (_, ch: string) => (ch === "\n" ? "" : ch))
		: value.replace(/\\([\s\S])/g, (_, ch: string) => (ch === "\n" ? "" : ch));

/** Best-effort static string for a shell AST word, preserving dynamic source spans. */
const wordPartText = (part: WordPart, reader: SourceReader, inDoubleQuotes: boolean): string => {
	if (part.type === "Lit") {
		return unescapeLit(part.value, inDoubleQuotes);
	}
	if (part.type === "SglQuoted") {
		return part.value;
	}
	if (part.type === "DblQuoted") {
		return part.parts.map((inner) => wordPartText(inner, reader, true)).join("");
	}
	return reader.source.slice(reader.charIndex(part.start), reader.charIndex(part.end));
};

const wordText = (word: Word, reader: SourceReader): string =>
	word.parts.map((part) => wordPartText(part, reader, false)).join("");

const isLiteralWordPart = (part: WordPart, quoted = false): boolean => {
	switch (part.type) {
		case "Lit":
			// Globs and brace patterns can be represented as unquoted Lit nodes.
			return quoted || !/[*?[{]/.test(part.value.replaceAll(/\\[\s\S]/g, ""));
		case "SglQuoted":
			return !part.dollar || !part.value.includes("\\");
		case "DblQuoted":
			return !part.dollar && part.parts.every((inner) => isLiteralWordPart(inner, true));
		case "ArithmExp":
		case "BraceExp":
		case "CmdSubst":
		case "ExtGlob":
		case "ParamExp":
		case "ProcSubst":
			return false;
	}
};

const isLiteralWord = (word: Word): boolean => {
	const first = word.parts[0];
	return (
		!(first?.type === "Lit" && first.value.startsWith("~")) &&
		word.parts.every((part) => isLiteralWordPart(part))
	);
};

/** True when a directory operand has no shell expansions (leading `~` is safe to expand). */
const isStaticPathWord = (word: Word): boolean =>
	word.parts.every((part) => isLiteralWordPart(part));

const statementArgv = (stmt: Stmt, reader: SourceReader): string[] =>
	stmt.cmd?.type === "CallExpr" ? stmt.cmd.args.map((word) => wordText(word, reader)) : [];

/** Inspects script source using `sh-syntax` for shell-string subprocess calls and shared tmux argv checks. */
export const inspectScriptSource = async (
	source: string,
	label: string,
	cwd = process.cwd(),
	depth = 0,
): Promise<string | undefined> =>
	await inspectScriptSourceWithShell(source, label, async (shellCmd) =>
		depth < MAX_INSPECT_DEPTH ? await inspectShellCommand(shellCmd, cwd, depth + 1) : undefined,
	);

/** Reads a regular file (following symlinks) from disk up to MAX_SCRIPT_BYTES. */
const readDiskScript = (fullPath: string): string | undefined => {
	const stat = statSync(fullPath, { throwIfNoEntry: false });
	if (stat === undefined || !stat.isFile() || stat.size > MAX_SCRIPT_BYTES) {
		return undefined;
	}
	try {
		return readFileSync(fullPath, "utf8");
	} catch {
		return undefined;
	}
};

/** Reads a script from inline redirects collected earlier in the same command, or from disk. */
const loadScriptContent = (
	rawPath: string,
	ctx: InspectContext,
): { path: string; text: string } | undefined => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	const fullPath = resolveAgainstDir(ctx.cwd, rawPath);
	const inlineText = ctx.inlineFiles.get(fullPath);
	if (inlineText !== undefined) {
		return { path: fullPath, text: inlineText };
	}
	const diskText = readDiskScript(fullPath);
	return diskText === undefined ? undefined : { path: fullPath, text: diskText };
};

/** Inspects a shell runner call (`sh`, `bash`, `zsh`, etc.) including `-c` strings and script files. */
const inspectShellRunner = async (
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	const { inline, scriptPath } = parseShellRunnerArgs(args);
	if (inline !== undefined) {
		return await inspectShellCommand(inline, ctx.cwd, ctx.depth + 1);
	}
	const loaded = scriptPath === undefined ? undefined : loadScriptContent(scriptPath, ctx);
	return loaded === undefined
		? undefined
		: await inspectShellCommand(loaded.text, ctx.cwd, ctx.depth + 1, loaded.path);
};

const inspectScriptRunnerCall = async (
	cmd: string,
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	const { inlineCodes, scriptPaths } = parseRunnerArgs(cmd, args);
	for (const code of inlineCodes) {
		const hit = await inspectScriptSource(code, `${cmd} inline script`, ctx.cwd, ctx.depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const scriptPath of scriptPaths) {
		const loaded = loadScriptContent(scriptPath, ctx);
		if (loaded === undefined) {
			continue;
		}
		const hit = await inspectScriptSource(loaded.text, scriptPath, ctx.cwd, ctx.depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

/** Inspects a sourced shell file (`. file` or `source file`). */
const inspectSourcedShell = async (
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	const target = args[0] === "--" ? args[1] : args[0];
	const loaded = target === undefined ? undefined : loadScriptContent(target, ctx);
	return loaded === undefined
		? undefined
		: await inspectShellCommand(loaded.text, ctx.cwd, ctx.depth + 1, loaded.path);
};

/** Classifies a direct local script by extension or shebang interpreter. */
const classifyDirectScript = (rawCmd: string, text: string): "script" | "shell" | undefined => {
	const newline = text.indexOf("\n");
	const firstLine = newline >= 0 ? text.slice(0, newline) : text;
	const hasShebang = firstLine.startsWith("#!");
	if (DIRECT_SCRIPT_EXT_RE.test(rawCmd) || (hasShebang && SHEBANG_SCRIPT_RE.test(firstLine))) {
		return "script";
	}
	if (DIRECT_SHELL_EXT_RE.test(rawCmd) || (hasShebang && SHEBANG_SHELL_RE.test(firstLine))) {
		return "shell";
	}
	return undefined;
};

/** Inspects a directly executed local script (`./cleanup.sh`, `./nuke.mjs`, `~/bin/clean`). */
const inspectDirectLocalCommand = async (
	rawCmd: string,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH || (!rawCmd.includes("/") && !rawCmd.startsWith("~"))) {
		return undefined;
	}
	const loaded = loadScriptContent(rawCmd, ctx);
	if (loaded === undefined || loaded.text.includes("\0")) {
		return undefined;
	}
	const kind = classifyDirectScript(rawCmd, loaded.text);
	if (kind === "script") {
		return await inspectScriptSource(loaded.text, rawCmd, ctx.cwd, ctx.depth);
	}
	return kind === "shell"
		? await inspectShellCommand(loaded.text, ctx.cwd, ctx.depth + 1, loaded.path)
		: undefined;
};

const inspectNestedShell = async (
	rawCmd: string,
	cmd: string,
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	if (cmd === "trap" && args[0] !== undefined) {
		return await inspectShellCommand(args[0], ctx.cwd, ctx.depth + 1);
	}
	if (cmd === "eval" && args.length > 0) {
		return await inspectShellCommand(args.join(" "), ctx.cwd, ctx.depth + 1);
	}
	if ((rawCmd === "." || cmd === "source") && args.length > 0) {
		return await inspectSourcedShell(args, ctx);
	}
	if (SHELL_RUNNERS.has(cmd)) {
		return await inspectShellRunner(args, ctx);
	}
	return await inspectDirectLocalCommand(rawCmd, ctx);
};

/** Inspects a single parsed shell CallExpr, applying wrapper chdirs (`env -C`, `sudo -D`). */
const inspectCall = async (
	call: CallExpr,
	reader: SourceReader,
	baseCtx: InspectContext,
): Promise<string | undefined> => {
	const { argv: unwrapped, chdirs } = unwrapCommandWithChdir(
		call.args.map((word) => wordText(word, reader)),
	);
	const rawCmd = unwrapped[0];
	if (rawCmd === undefined) {
		return undefined;
	}
	let effectiveCwd = baseCtx.cwd;
	for (const chdir of chdirs) {
		effectiveCwd = resolveAgainstDir(effectiveCwd, chdir);
	}
	const ctx = effectiveCwd === baseCtx.cwd ? baseCtx : { ...baseCtx, cwd: effectiveCwd };
	const cmd = basename(rawCmd);
	const args = unwrapped.slice(1);
	const argsStart = call.args.length - args.length;
	const isLiteral = (index: number): boolean => {
		const word = call.args[argsStart + index];
		return word !== undefined && isLiteralWord(word);
	};
	if (cmd === "tmux") {
		return inspectTmuxArgs(args, isLiteral);
	}
	if (cmd === "pkill" || cmd === "killall") {
		return inspectProcessKill(cmd, args, isLiteral);
	}
	if (SCRIPT_RUNNERS.has(cmd)) {
		return await inspectScriptRunnerCall(cmd, args, ctx);
	}
	return await inspectNestedShell(rawCmd, cmd, args, ctx);
};

/** Resolves the unwrapped runner command only when it reads its program from stdin (no `-c`/`-e`/file operand). */
const resolveStdinRunner = (stmt: Stmt, reader: SourceReader): string | undefined => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	const head = unwrapped[0] === undefined ? "" : basename(unwrapped[0]);
	const args = unwrapped.slice(1);
	if (SCRIPT_RUNNERS.has(head)) {
		return parseRunnerArgs(head, args).mayReadStdin ? head : undefined;
	}
	if (SHELL_RUNNERS.has(head)) {
		const { inline, scriptPath } = parseShellRunnerArgs(args);
		return inline === undefined && scriptPath === undefined ? head : undefined;
	}
	return undefined;
};

const extractRedirectTarget = (
	stmt: Stmt,
	reader: SourceReader,
): { target: string; append: boolean } | undefined => {
	const { writeRedirOps, appendRedirOps } = reader.runtime;
	for (const redir of stmt.redirs) {
		if (redir.hdoc === null && redir.word !== null && writeRedirOps.has(redir.op)) {
			return { target: wordText(redir.word, reader), append: appendRedirOps.has(redir.op) };
		}
	}
	return undefined;
};

/** Extracts body text produced by a statement via heredoc, here-string, `printf`, or `echo`. */
const extractProducedBody = (stmt: Stmt, reader: SourceReader): string | undefined => {
	const { RedirOperator } = reader.runtime.sh;
	for (const redir of stmt.redirs) {
		if (redir.hdoc !== null) {
			return wordText(redir.hdoc, reader);
		}
		if (redir.op === RedirOperator.WordHdoc && redir.word !== null) {
			return wordText(redir.word, reader);
		}
	}
	const argv = statementArgv(stmt, reader);
	const head = argv[0] === undefined ? "" : basename(argv[0]);
	if ((head === "printf" || head === "echo") && argv.length >= 2) {
		return formatShellOutputCall(head, argv.slice(1));
	}
	return undefined;
};

const extractTeeTargets = (
	stmt: Stmt,
	reader: SourceReader,
): { targets: string[]; append: boolean } => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	if (unwrapped[0] === undefined || basename(unwrapped[0]) !== "tee") {
		return { targets: [], append: false };
	}
	return parseTeeArgs(unwrapped.slice(1));
};

const recordInlineFile = (
	files: Map<string, string>,
	filePath: string,
	body: string,
	append: boolean,
): void => {
	if (!append) {
		files.set(filePath, body);
		return;
	}
	const base = files.get(filePath) ?? readDiskScript(filePath);
	files.set(filePath, base === undefined ? body : `${base}\n${body}`);
};

const recordTeeInlineFiles = (
	files: Map<string, string>,
	pipe: BinaryCmd,
	reader: SourceReader,
	cwd: string,
): void => {
	if (pipe.x === null || pipe.y === null) {
		return;
	}
	const { targets, append } = extractTeeTargets(pipe.y, reader);
	if (targets.length === 0) {
		return;
	}
	const bodies = collectProducedBodies(pipe.x, reader);
	if (bodies.length === 0) {
		return;
	}
	const combined = bodies.join("\n");
	for (const target of targets) {
		recordInlineFile(files, resolveAgainstDir(cwd, target), combined, append);
	}
};

const inspectRunnerBody = async (
	cmdName: string,
	body: string,
	label: string,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (SCRIPT_RUNNERS.has(cmdName)) {
		return await inspectScriptSource(body, `${cmdName} ${label}`, ctx.cwd, ctx.depth);
	}
	if (SHELL_RUNNERS.has(cmdName) && ctx.depth < MAX_INSPECT_DEPTH) {
		return await inspectShellCommand(body, ctx.cwd, ctx.depth + 1, ctx.scriptPath);
	}
	return undefined;
};

const resolveRedirInput = (
	redir: Stmt["redirs"][number],
	reader: SourceReader,
	ctx: InspectContext,
): { body: string; label: string; scriptPath?: string | undefined } | undefined => {
	const {
		sh: { RedirOperator },
		readRedirOps,
	} = reader.runtime;
	if (redir.hdoc !== null) {
		return { body: wordText(redir.hdoc, reader), label: "heredoc" };
	}
	if (redir.op === RedirOperator.WordHdoc && redir.word !== null) {
		return { body: wordText(redir.word, reader), label: "here-string" };
	}
	if (readRedirOps.has(redir.op) && redir.word !== null) {
		const target = wordText(redir.word, reader);
		const loaded = loadScriptContent(target, ctx);
		return loaded === undefined
			? undefined
			: { body: loaded.text, label: `script ${loaded.path}`, scriptPath: loaded.path };
	}
	return undefined;
};

/** Inspects heredoc, here-string (`<<<`), and `< file` inputs fed directly to shell/script runners. */
const inspectStatementInputs = async (
	stmt: Stmt,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	const cmdName = resolveStdinRunner(stmt, reader);
	if (cmdName === undefined) {
		return undefined;
	}
	for (const redir of stmt.redirs) {
		const input = resolveRedirInput(redir, reader, ctx);
		if (input === undefined) {
			continue;
		}
		const hit = await inspectRunnerBody(
			cmdName,
			input.body,
			input.label,
			input.scriptPath === undefined ? ctx : { ...ctx, scriptPath: input.scriptPath },
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

/** Collects all heredoc/`printf`/`echo` bodies anywhere inside a pipeline's upstream producer subtree. */
const collectProducedBodies = (root: Node, reader: SourceReader): string[] => {
	const bodies: string[] = [];
	reader.runtime.sh.walk(root, (node) => {
		if (node.type !== "Stmt") {
			return;
		}
		const body = extractProducedBody(node, reader);
		if (body !== undefined) {
			bodies.push(body);
		}
	});
	return bodies;
};

/** Inspects pipelines feeding a heredoc/`printf`/`echo` body into a shell or script runner (`cat <<EOF | node`). */
const inspectPipeline = async (
	pipe: BinaryCmd,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (pipe.x === null || pipe.y === null) {
		return undefined;
	}
	const consumer = resolveStdinRunner(pipe.y, reader);
	if (consumer === undefined) {
		return undefined;
	}
	for (const body of collectProducedBodies(pipe.x, reader)) {
		const hit = await inspectRunnerBody(consumer, body, "piped script", ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

/** Tracks current shell directory and `pushd`/`popd`/`cd -` history during an AST walk. */
type DirState = {
	readonly cwd: string;
	readonly oldPwd: string | undefined;
	readonly stack: readonly string[];
	readonly scriptPath: string | undefined;
};

const applyPopd = (state: DirState): DirState => {
	const popped = state.stack.at(-1);
	return popped === undefined
		? state
		: { ...state, cwd: popped, oldPwd: state.cwd, stack: state.stack.slice(0, -1) };
};

/** Extracts the target word of `cd` / `pushd`, skipping flags like `-L`, `-P`, `-e`, `--`. */
const findDirOperand = (words: readonly Word[], reader: SourceReader): Word | undefined => {
	for (let index = 0; index < words.length; index += 1) {
		const word = words[index];
		if (word === undefined) {
			continue;
		}
		const text = wordText(word, reader);
		if (text === "--") {
			return words[index + 1];
		}
		if (text.startsWith("-") && text !== "-") {
			continue;
		}
		return word;
	}
	return undefined;
};

/** Resolves `$(dirname "$0")` or `$(dirname "${BASH_SOURCE[0]}")` prefixes when `scriptPath` is known. */
const SCRIPT_DIR_PREFIX_RE =
	/^\$\(\s*dirname\s+(?:--\s+)?(?:"?(?:\$0|\$\{0\}|\$BASH_SOURCE|\$\{BASH_SOURCE(?:\[0\])?\})"?)\s*\)(?:\/(.*))?$/;

const resolveScriptRelativeDir = (
	raw: string,
	scriptPath: string | undefined,
): string | undefined => {
	if (scriptPath === undefined) {
		return undefined;
	}
	const match = SCRIPT_DIR_PREFIX_RE.exec(raw);
	if (match === null) {
		return undefined;
	}
	const base = dirname(scriptPath);
	const suffix = match[1];
	return suffix === undefined || suffix.length === 0 ? base : resolve(base, suffix);
};

const resolveDirTarget = (
	cmd: string,
	targetWord: Word | undefined,
	reader: SourceReader,
	state: DirState,
): string | undefined => {
	if (targetWord === undefined) {
		return cmd === "cd" ? homedir() : undefined;
	}
	const raw = wordText(targetWord, reader);
	const scriptRel = resolveScriptRelativeDir(raw, state.scriptPath);
	if (scriptRel !== undefined) {
		return scriptRel;
	}
	if (!isStaticPathWord(targetWord)) {
		return undefined;
	}
	return raw === "-" ? state.oldPwd : resolveAgainstDir(state.cwd, raw);
};

/** Returns the updated `DirState` after `cd`, `pushd`, or `popd` when statically resolvable. */
const nextDirStateForCall = (call: CallExpr, reader: SourceReader, state: DirState): DirState => {
	const unwrapped = unwrapCommand(call.args.map((word) => wordText(word, reader)));
	const cmd = unwrapped[0];
	if (cmd === undefined || !DIRECTORY_CHANGERS.has(cmd)) {
		return state;
	}
	if (cmd === "popd") {
		return applyPopd(state);
	}
	const restWords = call.args.slice(call.args.length - (unwrapped.length - 1));
	const nextCwd = resolveDirTarget(cmd, findDirOperand(restWords, reader), reader, state);
	if (nextCwd === undefined) {
		return state;
	}
	const stack = cmd === "pushd" ? [...state.stack, state.cwd] : state.stack;
	return { ...state, cwd: nextCwd, oldPwd: state.cwd, stack };
};

const isPipeCmd = (node: Node, runtime: ShRuntime): node is BinaryCmd =>
	node.type === "BinaryCmd" &&
	(node.op === runtime.sh.BinCmdOperator.Pipe || node.op === runtime.sh.BinCmdOperator.PipeAll);

/** True when entering `node` spawns a child subshell whose `cd` cannot mutate the parent shell. */
const entersIsolatedSubshell = (node: Node, parent: Node | null, runtime: ShRuntime): boolean =>
	node.type === "Subshell" ||
	node.type === "CmdSubst" ||
	node.type === "ProcSubst" ||
	(parent !== null && isPipeCmd(parent, runtime));

type CollectedTargets = {
	calls: Array<{ call: CallExpr; cwd: string }>;
	stmts: Array<{ stmt: Stmt; cwd: string }>;
	pipes: Array<{ pipe: BinaryCmd; cwd: string }>;
	inlineFiles: Map<string, string>;
};

/** Walks the AST in execution order, tracking `cd`/`pushd`/`popd` and subshell boundaries. */
const collectAstTargets = (
	ast: Node,
	reader: SourceReader,
	initialCwd: string,
	scriptPath: string | undefined,
): CollectedTargets => {
	const calls: Array<{ call: CallExpr; cwd: string }> = [];
	const stmts: Array<{ stmt: Stmt; cwd: string }> = [];
	const pipes: Array<{ pipe: BinaryCmd; cwd: string }> = [];
	const inlineFiles = new Map<string, string>();
	let dirState: DirState = { cwd: initialCwd, oldPwd: undefined, stack: [], scriptPath };
	const savedDirs = new Map<Node, DirState>();

	reader.runtime.sh.walk(ast, {
		enter: (node, parent) => {
			if (entersIsolatedSubshell(node, parent, reader.runtime)) {
				savedDirs.set(node, dirState);
			}
			if (node.type === "Stmt" && node.redirs.length > 0) {
				stmts.push({ stmt: node, cwd: dirState.cwd });
				const redir = extractRedirectTarget(node, reader);
				const body = redir === undefined ? undefined : extractProducedBody(node, reader);
				if (redir !== undefined && body !== undefined) {
					recordInlineFile(
						inlineFiles,
						resolveAgainstDir(dirState.cwd, redir.target),
						body,
						redir.append,
					);
				}
			} else if (isPipeCmd(node, reader.runtime)) {
				pipes.push({ pipe: node, cwd: dirState.cwd });
				recordTeeInlineFiles(inlineFiles, node, reader, dirState.cwd);
			} else if (node.type === "CallExpr") {
				calls.push({ call: node, cwd: dirState.cwd });
			}
		},
		exit: (node) => {
			if (node.type === "CallExpr") {
				dirState = nextDirStateForCall(node, reader, dirState);
			}
			const saved = savedDirs.get(node);
			if (saved !== undefined) {
				dirState = saved;
				savedDirs.delete(node);
			}
		},
	});
	return { calls, stmts, pipes, inlineFiles };
};

const inspectParsedAst = async (
	ast: Node,
	reader: SourceReader,
	cwd: string,
	depth: number,
	scriptPath: string | undefined,
): Promise<string | undefined> => {
	const { calls, stmts, pipes, inlineFiles } = collectAstTargets(ast, reader, cwd, scriptPath);
	for (const { call, cwd: callCwd } of calls) {
		const hit = await inspectCall(call, reader, { cwd: callCwd, scriptPath, depth, inlineFiles });
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const { stmt, cwd: stmtCwd } of stmts) {
		const hit = await inspectStatementInputs(stmt, reader, {
			cwd: stmtCwd,
			scriptPath,
			depth,
			inlineFiles,
		});
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const { pipe, cwd: pipeCwd } of pipes) {
		const hit = await inspectPipeline(pipe, reader, {
			cwd: pipeCwd,
			scriptPath,
			depth,
			inlineFiles,
		});
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

/** Parses a shell command with `sh-syntax` and returns a refusal reason if it kills an unisolated tmux server. */
export const inspectShellCommand = async (
	command: string,
	cwd: string,
	depth = 0,
	scriptPath?: string,
): Promise<string | undefined> => {
	if (!FAST_TRIGGER_RE.test(command)) {
		return undefined;
	}
	const runtime = await loadShRuntime();
	let ast: Node;
	try {
		ast = await runtime.sh.parse(command);
	} catch (error) {
		if (!FALLBACK_DANGER_RE.test(command)) {
			return undefined;
		}
		const message = error instanceof Error ? error.message : String(error);
		return `Blocked: unreadable command referencing tmux server termination (${message}). ${ADVICE}`;
	}
	const reader: SourceReader = {
		source: command,
		charIndex: runtime.sh.createSourceIndex(command),
		runtime,
	};
	return await inspectParsedAst(ast, reader, cwd, depth, scriptPath);
};

/** Resolves the active shell execution directory, honoring `pi-change-working-dir` when loaded. */
const resolveExecutionDir = (pi: ExtensionAPI, ctx: ExtensionContext): string => {
	const request: { sessionManager: unknown; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit(RESOLVE_CWD_EVENT, request);
	const { result } = request;
	if (typeof result === "object" && result !== null && "cwd" in result) {
		const { cwd } = result;
		if (typeof cwd === "string" && isAbsolute(cwd) && !cwd.includes("\0")) {
			return cwd;
		}
	}
	return ctx.cwd;
};

/** Extracts the shell command and optional `cwd` override from `bash` or `background_command`. */
const shellCall = (
	event: ToolCallEvent,
): { command: string; cwdOverride: string | undefined } | undefined => {
	if (isToolCallEventType("bash", event)) {
		return { command: event.input.command, cwdOverride: undefined };
	}
	// Fitch Pi's detached shell tool. Its status and cancel calls carry no command.
	if (
		isToolCallEventType<"background_command", { command?: unknown; cwd?: unknown }>(
			"background_command",
			event,
		) &&
		typeof event.input.command === "string"
	) {
		const { cwd } = event.input;
		return {
			command: event.input.command,
			cwdOverride: typeof cwd === "string" && cwd.length > 0 ? cwd : undefined,
		};
	}
	return undefined;
};

/**
 * Refuses shell tool calls that kill an unisolated tmux server (`tmux kill-server`,
 * `tmux kill-session -a`, `pkill tmux`, `killall tmux`), including inside `sh -c`, `eval`,
 * `trap`, `source`/`.`, inline scripts, heredocs, and local script files executed directly
 * or by `bun`/`node`/`python` across `change_dir`, `background_command(cwd)`, and `cd`.
 *
 * Explicit non-default socket isolation (`-L <unique-name>` or `-S <temp-socket-path>`) passes.
 * `TMUX_TMPDIR` alone is intentionally NOT treated as safe because `TMUX` overrides it and
 * runtimes such as `Bun.spawnSync` ignore `process.env` mutations unless `env` is passed.
 */
export default function tmuxGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		const call = shellCall(event);
		if (call === undefined) {
			return;
		}
		const baseDir = resolveExecutionDir(pi, ctx);
		const targetDir =
			call.cwdOverride === undefined ? baseDir : resolveAgainstDir(baseDir, call.cwdOverride);
		const reason = await inspectShellCommand(call.command, targetDir);
		if (reason === undefined) {
			return;
		}
		return { block: true, reason };
	});
}
