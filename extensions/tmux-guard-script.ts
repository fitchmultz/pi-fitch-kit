import type {
	Command,
	CommandArgument,
	Redirection,
	RedirectOperator,
	Word,
	WordPart,
} from "../roam/unbash.ts";
import { unwrapCommand } from "./tmux-guard-command.ts";
import { isWindowsPath, pathBasename, resolvePathAgainstDir } from "./tmux-guard-paths.ts";
import { SCRIPT_RUNNERS, SHELL_RUNNERS } from "./tmux-guard-runners.ts";
import type { XargsParsed } from "./tmux-guard-xargs.ts";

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

const SHELL_SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|dash|ksh)$/i;
const PROGRAM_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb|pl)$/i;

const shebangRunner = (source: string): string | undefined => {
	const newline = source.indexOf("\n");
	const firstLine = newline === -1 ? source : source.slice(0, newline);
	if (!firstLine.startsWith("#!")) {
		return undefined;
	}
	const tokens = firstLine
		.slice(2)
		.trim()
		.split(/\s+/)
		.filter((token) => token.length > 0);
	const first = tokens[0];
	if (first === undefined) {
		return undefined;
	}
	const head = pathBasename(first);
	if (head !== "env") {
		return head;
	}
	let index = 1;
	while (index < tokens.length) {
		const token = tokens[index] ?? "";
		if (token.startsWith("-") || /^[A-Za-z_]\w*=/.test(token)) {
			index += 1;
			continue;
		}
		break;
	}
	const runner = tokens[index];
	return runner === undefined ? undefined : pathBasename(runner.replace(/^["']|["']$/g, ""));
};

export type ScriptScanner = "shell" | "script";

/** Chooses the shell or program scanner for a local script from its extension or shebang. */
export const scriptScannerFor = (rawPath: string, source: string): ScriptScanner => {
	const runner = shebangRunner(source);
	if (runner !== undefined) {
		if (SHELL_RUNNERS.has(runner)) {
			return "shell";
		}
		if (SCRIPT_RUNNERS.has(runner)) {
			return "script";
		}
	}
	if (SHELL_SCRIPT_EXT_RE.test(rawPath)) {
		return "shell";
	}
	if (PROGRAM_SCRIPT_EXT_RE.test(rawPath)) {
		return "script";
	}
	return "shell";
};

const SPAWN_CALL_HEAD_RE =
	/(?:((?<![\w$])[\w$]+|\/[a-z]*)\s*\.\s*)?\b(execSync|exec|execFileSync|execFile|fork|spawnSync|spawn|run|Popen|check_call|check_output|call|system|popen)\s*\(/g;
const SHELL_STRING_FNS = new Set(["execSync", "exec", "system", "popen"]);
const REGEX_DECLARATION_RE =
	/(?<![\w$])([A-Za-z_$][\w$]*)\s*=\s*(?:\/(?:\\.|[^/\\\n])+\/[a-z]*|(?:new\s+)?RegExp\s*\()/g;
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
	// Python keyword arguments and Bun options name the command before its first token.
	const args = rawArgs.replace(/^\s*(?:\{\s*)?(?:[\w$]+|"[\w$]+"|'[\w$]+')\s*[:=]\s*/, "");
	for (const match of args.matchAll(tokenRe)) {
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

const inspectArgvTokens = async (
	tokens: readonly string[],
	label: string,
	inspectShell: (cmd: string) => Promise<string | undefined>,
): Promise<string | undefined> => {
	if (tokens.length === 0) {
		return undefined;
	}
	const hit = await inspectShell(tokens.map(shellQuoteToken).join(" "));
	return hit === undefined ? undefined : hit.replace("Blocked: ", `Blocked in ${label}: `);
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
	if (SHELL_STRING_FNS.has(fnName)) {
		for (const candidate of strings) {
			const hit = await inspectShell(candidate);
			if (hit !== undefined) {
				return hit.replace("Blocked: ", `Blocked in ${label}: `);
			}
		}
		return undefined;
	}
	const command = argv[0];
	if (command !== undefined && /\s/.test(command)) {
		const hit = await inspectShell(command);
		if (hit !== undefined) {
			return hit.replace("Blocked: ", `Blocked in ${label}: `);
		}
	}
	return await inspectArgvTokens(argv, label, inspectShell);
};

const hasTmuxKillKeywords = (source: string): boolean =>
	source.includes("tmux") &&
	(source.includes("kill") || source.includes("pgrep") || source.includes("pidof"));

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
	const regexReceivers = new Set(Array.from(source.matchAll(REGEX_DECLARATION_RE), (m) => m[1]));
	for (const match of source.matchAll(SPAWN_CALL_HEAD_RE)) {
		const [, receiver, fnName] = match;
		if (fnName === undefined) {
			continue;
		}
		// RegExp.exec searches text, even when its argument looks like a shell command.
		if (
			fnName === "exec" &&
			receiver !== undefined &&
			(receiver.startsWith("/") || regexReceivers.has(receiver))
		) {
			continue;
		}
		const openParenIndex = match.index + match[0].length - 1;
		const rawArgs = readBalancedCallArgs(source, openParenIndex);
		if (rawArgs !== undefined) {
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
	let newline = "\n";
	for (const arg of args) {
		if (!/^-[neE]+$/.test(arg)) {
			break;
		}
		if (arg.includes("n")) {
			newline = "";
		}
		index += 1;
	}
	return decodeStringEscapes(args.slice(index).join(" ")) + newline;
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

const STDOUT_WRITE_OPS = new Set<RedirectOperator>([">", ">>", ">|", "&>", "&>>"]);

const isRedirectDescriptorFd = (descriptor: Redirection["descriptor"], fd: number): boolean =>
	descriptor === undefined || (descriptor.type === "FileDescriptor" && descriptor.value === fd);

export const isStdinRedirect = (redir: Redirection): boolean => {
	if (!isRedirectDescriptorFd(redir.descriptor, 0)) {
		return false;
	}
	if (redir.type === "HereDoc" || redir.type === "HereString") {
		return true;
	}
	return redir.operator === "<" || redir.operator === "<>" || redir.operator === "<&";
};

export const hasStdinRedirect = (redirects: readonly Redirection[]): boolean =>
	redirects.some(isStdinRedirect);

export const hasStdoutWriteRedirect = (redirects: readonly Redirection[]): boolean =>
	redirects.some(
		(redir) =>
			redir.type === "Redirect" &&
			STDOUT_WRITE_OPS.has(redir.operator) &&
			isRedirectDescriptorFd(redir.descriptor, 1),
	);

/** Only the last stdin redirection supplies stdin; an earlier heredoc is ignored after `< file`. */
export const lastStdinRedirectBody = (redirects: readonly Redirection[]): string | undefined => {
	for (let index = redirects.length - 1; index >= 0; index -= 1) {
		const redir = redirects[index];
		if (redir === undefined || !isStdinRedirect(redir)) {
			continue;
		}
		if (redir.type === "HereDoc") {
			return redir.body.text;
		}
		if (redir.type === "HereString" && redir.target !== undefined) {
			return redir.target.value;
		}
		return undefined;
	}
	return undefined;
};

const hasOnlyStdinOperands = (args: readonly string[]): boolean => {
	let afterDoubleDash = false;
	for (const arg of args) {
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
			continue;
		}
		if (arg !== "-") {
			return false;
		}
	}
	return true;
};

/** Static text a simple command writes via arguments or stdin, ignoring stdout redirection. */
export const commandStdout = (command: Command): string | undefined => {
	const argv = unwrapCommand(commandWords(command).map(argText));
	const head = pathBasename(argv[0] ?? "");
	const args = argv.slice(1);
	if (head === "echo" || head === "printf") {
		return args.length > 0 ? formatShellOutputCall(head, args) : undefined;
	}
	return head === "cat" && hasOnlyStdinOperands(args)
		? lastStdinRedirectBody(command.redirects)
		: undefined;
};
