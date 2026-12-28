import type { Command, CommandArgument, Word, WordPart } from "../roam/unbash.ts";
import {
	inspectProcessKill,
	inspectTmuxArgs,
	isWindowsPath,
	pathBasename,
	resolvePathAgainstDir,
	type XargsParsed,
} from "./tmux-guard-argv.ts";

interface PathResolveOptions {
	readonly homeDir?: string | undefined;
	readonly resolvePath?: ((baseDir: string, target: string) => string) | undefined;
}

/** True when `rawPath` is `~` or home-relative (`~/...`, or `~\\...` on Windows roots). */
export const isHomePath = (rawPath: string, refDir: string): boolean =>
	rawPath === "~" ||
	rawPath.startsWith("~/") ||
	(isWindowsPath(refDir) && rawPath.startsWith("~\\"));

/** Resolves `rawPath` against `baseDir` using optional host path/home overrides. */
export const resolveTargetPath = (
	baseDir: string,
	rawPath: string,
	options?: PathResolveOptions,
): string => {
	if (rawPath === "~") {
		return options?.homeDir ?? rawPath;
	}
	if (options?.homeDir !== undefined && isHomePath(rawPath, options.homeDir)) {
		const rest = rawPath.slice(2).replace(isWindowsPath(options.homeDir) ? /^[\\/]+/ : /^\/+/, "");
		return options.resolvePath === undefined
			? resolvePathAgainstDir(options.homeDir, rest, options.homeDir)
			: options.resolvePath(options.homeDir, rest);
	}
	return options?.resolvePath === undefined
		? resolvePathAgainstDir(baseDir, rawPath, options?.homeDir)
		: options.resolvePath(baseDir, rawPath);
};

/** Best-effort static string for a parsed command word or assignment argument. */
export const argText = (arg: CommandArgument): string =>
	arg.type === "Word" ? arg.value : arg.text;

/** Returns a simple command's name and argument nodes in source order. */
export const commandWords = (command: Command): readonly CommandArgument[] =>
	command.name === undefined ? [] : [command.name, ...command.args];

const isLiteralWordPart = (part: WordPart): boolean => {
	switch (part.type) {
		case "Literal":
		case "SingleQuoted":
			return true;
		case "DoubleQuoted":
			return part.parts.every((inner) => inner.type === "Literal");
		case "AnsiCQuoted":
			return !part.text.includes("\\");
		case "Glob":
		case "ExtendedGlob":
		case "BraceExpansion":
		case "LocaleString":
		case "SimpleExpansion":
		case "ParameterExpansion":
		case "CommandExpansion":
		case "ArithmeticExpansion":
		case "ProcessSubstitution":
			return false;
	}
};

export const isStaticPathWord = (word: Word): boolean =>
	word.parts === undefined || word.parts.every(isLiteralWordPart);

export const isLiteralWord = (word: Word): boolean =>
	!word.text.startsWith("~") && isStaticPathWord(word);

const skipCdWrappers = (words: readonly CommandArgument[]): number => {
	let index = 0;
	while (index < words.length) {
		const item = words[index];
		const token = item === undefined ? "" : argText(item);
		if (token !== "command" && token !== "builtin") {
			break;
		}
		index += 1;
	}
	return index;
};

const findCdOperandIndex = (words: readonly CommandArgument[], start: number): number => {
	let index = start;
	while (index < words.length) {
		const item = words[index];
		const token = item === undefined ? "" : argText(item);
		if (token === "--") {
			return index + 1;
		}
		if (!token.startsWith("-") || token === "-") {
			return index;
		}
		index += 1;
	}
	return index;
};

const isUsableStaticCdWord = (item: CommandArgument): item is Word =>
	item.type === "Word" &&
	isStaticPathWord(item) &&
	item.value !== "-" &&
	item.value.length > 0 &&
	!item.value.includes("\0");

/** Resolves the target directory of a static `cd` or `pushd` call, or `undefined` when dynamic. */
export const resolveStaticCdTarget = (
	command: Command,
	currentCwd: string,
	options?: PathResolveOptions,
): string | undefined => {
	const words = commandWords(command);
	const index = skipCdWrappers(words);
	const headWord = words[index];
	if (headWord === undefined) {
		return undefined;
	}
	const cmd = argText(headWord);
	if (cmd !== "cd" && cmd !== "pushd") {
		return undefined;
	}
	const targetItem = words[findCdOperandIndex(words, index + 1)];
	if (targetItem === undefined) {
		return cmd === "cd" ? options?.homeDir : undefined;
	}
	if (!isUsableStaticCdWord(targetItem)) {
		return undefined;
	}
	const target = targetItem.value;
	if (isHomePath(target, options?.homeDir ?? currentCwd) && options?.homeDir === undefined) {
		return undefined;
	}
	return resolveTargetPath(currentCwd, target, options);
};

export const shellQuoteToken = (token: string): string => `'${token.replaceAll("'", "'\\''")}'`;

export const buildXargsCommand = (parsed: XargsParsed, rawInput: string): string | undefined => {
	const inputTokens = rawInput
		.split(/[\s\0]+/)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	if (inputTokens.length === 0) {
		return undefined;
	}
	const base = parsed.targetArgv.length > 0 ? parsed.targetArgv : ["echo"];
	const repl = parsed.replaceStr;
	if (repl !== undefined && base.some((arg) => arg.includes(repl))) {
		const joined = inputTokens.join(" ");
		return base.map((arg) => shellQuoteToken(arg.replaceAll(repl, joined))).join(" ");
	}
	return [...base, ...inputTokens].map(shellQuoteToken).join(" ");
};

const SPAWN_CALL_HEAD_RE =
	/\b(execSync|exec|execFileSync|execFile|spawnSync|spawn|run|Popen|check_call|check_output|call|system|popen)\s*\(/g;
const SHELL_STRING_FNS = new Set(["execSync", "exec", "system", "popen"]);
const TEMPLATE_SHELL_RE = /\$\s*`((?:\\.|[^`\\])*)`/g;
const STRING_ESCAPES: Readonly<Record<string, string>> = {
	n: "\n",
	r: "\r",
	t: "\t",
	"'": "'",
	'"': '"',
	"\\": "\\",
};

const decodeStringEscapes = (raw: string): string =>
	raw.replace(/\\([nrt'"\\])/g, (_, ch: string) => STRING_ESCAPES[ch] ?? ch);

/** Extracts quoted string literals (with escapes decoded) and bare identifier tokens. */
const parseCallTokens = (rawArgs: string): { strings: string[]; argv: string[] } => {
	const strings: string[] = [];
	const argv: string[] = [];
	const tokenRe = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`|([^\s,[\]{}()]+)/g;
	for (const match of rawArgs.matchAll(tokenRe)) {
		const rawQuoted = match[1] ?? match[2] ?? match[3];
		if (rawQuoted !== undefined) {
			const decoded = decodeStringEscapes(rawQuoted);
			strings.push(decoded);
			argv.push(decoded.trim());
		} else if (match[4] !== undefined) {
			argv.push(match[4]);
		}
	}
	return { strings, argv };
};

const inspectSingleArgvToken = (name: string, rest: readonly string[]): string | undefined => {
	if (name === "tmux") {
		return inspectTmuxArgs(rest);
	}
	if (name === "pkill" || name === "killall") {
		return inspectProcessKill(name, rest, () => true);
	}
	return undefined;
};

const inspectArgvTokens = (tokens: readonly string[], label: string): string | undefined => {
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) {
			continue;
		}
		const name = pathBasename(token.replace(/^\\+/, ""));
		const hit = inspectSingleArgvToken(name, tokens.slice(index + 1));
		if (hit !== undefined) {
			return hit.replace("Blocked: ", `Blocked in ${label}: `);
		}
	}
	return undefined;
};

const skipQuotedLiteral = (source: string, quoteStart: number): number => {
	const quote = source[quoteStart];
	let cursor = quoteStart + 1;
	while (cursor < source.length) {
		const ch = source[cursor];
		if (ch === "\\") {
			cursor += 2;
			continue;
		}
		if (ch === quote) {
			return cursor + 1;
		}
		cursor += 1;
	}
	return source.length;
};

const readBalancedCallArgs = (source: string, openParenIndex: number): string | undefined => {
	let depth = 1;
	let cursor = openParenIndex + 1;
	while (cursor < source.length) {
		const ch = source[cursor];
		if (ch === "'" || ch === '"' || ch === "`") {
			cursor = skipQuotedLiteral(source, cursor);
			continue;
		}
		if (ch === "(") {
			depth += 1;
		} else if (ch === ")") {
			depth -= 1;
			if (depth === 0) {
				return source.slice(openParenIndex + 1, cursor);
			}
		}
		cursor += 1;
	}
	return undefined;
};

const inspectSpawnCall = async (
	fnName: string,
	rawArgs: string,
	label: string,
	inspectShell: (cmd: string) => Promise<string | undefined>,
): Promise<string | undefined> => {
	const { strings, argv } = parseCallTokens(rawArgs);
	const isShellCall = SHELL_STRING_FNS.has(fnName);
	for (const candidate of strings) {
		if (!isShellCall && !/\s/.test(candidate)) {
			continue;
		}
		const hit = await inspectShell(candidate);
		if (hit !== undefined) {
			return hit.replace("Blocked: ", `Blocked in ${label}: `);
		}
	}
	return inspectArgvTokens(argv, label);
};

const hasTmuxKillKeywords = (source: string): boolean =>
	source.includes("tmux") &&
	(source.includes("kill-ser") ||
		source.includes("kill-ses") ||
		source.includes("pkill") ||
		source.includes("killall"));

const inspectTemplateShellMatches = async (
	source: string,
	label: string,
	inspectShell: (cmd: string) => Promise<string | undefined>,
): Promise<string | undefined> => {
	for (const match of source.matchAll(TEMPLATE_SHELL_RE)) {
		const body = match[1];
		if (body !== undefined) {
			const hit = await inspectShell(decodeStringEscapes(body));
			if (hit !== undefined) {
				return hit.replace("Blocked: ", `Blocked in ${label}: `);
			}
		}
	}
	return undefined;
};

/**
 * Inspects JS/TS/Python/Ruby/Perl source for subprocess calls killing an unisolated tmux server.
 * Shell-string calls (`execSync('...')`, `` $`...` ``, or strings containing spaces) are parsed
 * with `inspectShell` (`unbash`), while argv-array calls share `inspectTmuxArgs` and `inspectProcessKill`.
 */
export const inspectScriptSourceWithShell = async (
	source: string,
	label: string,
	inspectShell: (cmd: string) => Promise<string | undefined>,
): Promise<string | undefined> => {
	if (!hasTmuxKillKeywords(source)) {
		return undefined;
	}
	const templateHit = await inspectTemplateShellMatches(source, label, inspectShell);
	if (templateHit !== undefined) {
		return templateHit;
	}
	for (const match of source.matchAll(SPAWN_CALL_HEAD_RE)) {
		const fnName = match[1];
		const openParenIndex = match.index + match[0].length - 1;
		const rawArgs = readBalancedCallArgs(source, openParenIndex);
		if (fnName !== undefined && rawArgs !== undefined) {
			const hit = await inspectSpawnCall(fnName, rawArgs, label, inspectShell);
			if (hit !== undefined) {
				return hit;
			}
		}
	}
	return undefined;
};

const formatEchoCall = (args: readonly string[]): string => {
	let index = 0;
	while (index < args.length && /^-[neE]+$/.test(args[index] ?? "")) {
		index += 1;
	}
	return decodeStringEscapes(args.slice(index).join(" "));
};

const formatPrintfCall = (args: readonly string[]): string => {
	const start = args[0] === "--" ? 1 : 0;
	const fmt = args[start];
	if (fmt === undefined) {
		return "";
	}
	const params = args.slice(start + 1);
	const decodedFmt = decodeStringEscapes(fmt);
	if (!/%[sb%]/.test(decodedFmt)) {
		return decodedFmt;
	}
	const chunks: string[] = [];
	let consumed = 0;
	for (let pass = 0; pass <= params.length; pass += 1) {
		let usedInPass = 0;
		chunks.push(
			decodedFmt.replace(/%([sb%])/g, (_, spec: string) => {
				if (spec === "%") {
					return "%";
				}
				const value = params[consumed + usedInPass] ?? "";
				usedInPass += 1;
				return spec === "b" ? decodeStringEscapes(value) : value;
			}),
		);
		consumed += usedInPass;
		if (usedInPass === 0 || consumed >= params.length) {
			break;
		}
	}
	return chunks.join("");
};

/** Evaluates `printf` format/arguments and `echo` flags into the text written to a redirect or pipe. */
export const formatShellOutputCall = (head: string, args: readonly string[]): string => {
	return head === "echo" ? formatEchoCall(args) : formatPrintfCall(args);
};
