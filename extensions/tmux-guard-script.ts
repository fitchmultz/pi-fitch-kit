import { homedir } from "node:os";
import { basename } from "node:path";
import type * as shSyntax from "sh-syntax";
import { resolveAgainstDir } from "./execution-cwd.ts";
import { inspectProcessKill, inspectTmuxArgs, type XargsParsed } from "./tmux-guard-argv.ts";

type CallExpr = shSyntax.CallExpr;
type Word = shSyntax.Word;
type WordPart = shSyntax.WordPart;

export type WordReader = { source: string; charIndex: (n: number) => number };

/** Unescapes bash backslash sequences inside an unquoted or double-quoted literal token. */
const unescapeLit = (value: string, inDoubleQuotes: boolean): string =>
	inDoubleQuotes
		? value.replace(/\\(["$`\\\n])/g, (_, ch: string) => (ch === "\n" ? "" : ch))
		: value.replace(/\\([\s\S])/g, (_, ch: string) => (ch === "\n" ? "" : ch));

/** Best-effort static string for a shell AST word, preserving dynamic source spans. */
const wordPartText = (part: WordPart, reader: WordReader, inDoubleQuotes: boolean): string => {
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

export const wordText = (word: Word, reader: WordReader): string =>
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

export const isLiteralWord = (word: Word): boolean => {
	const first = word.parts[0];
	return (
		!(first?.type === "Lit" && first.value.startsWith("~")) &&
		word.parts.every((part) => isLiteralWordPart(part))
	);
};

export const isStaticPathWord = (word: Word): boolean =>
	word.parts.every((part) => isLiteralWordPart(part));

const skipCdWrappers = (words: readonly Word[], reader: WordReader): number => {
	let index = 0;
	while (index < words.length) {
		const word = words[index];
		const token = word === undefined ? "" : wordText(word, reader);
		if (token !== "command" && token !== "builtin") {
			break;
		}
		index += 1;
	}
	return index;
};

const findCdOperandIndex = (words: readonly Word[], start: number, reader: WordReader): number => {
	let index = start;
	while (index < words.length) {
		const word = words[index];
		const token = word === undefined ? "" : wordText(word, reader);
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

/** Resolves the target directory of a static `cd` or `pushd` call, or `undefined` when dynamic. */
export const resolveStaticCdTarget = (
	call: CallExpr,
	reader: WordReader,
	currentCwd: string,
): string | undefined => {
	const words = call.args;
	const index = skipCdWrappers(words, reader);
	const headWord = words[index];
	if (headWord === undefined) {
		return undefined;
	}
	const cmd = wordText(headWord, reader);
	if (cmd !== "cd" && cmd !== "pushd") {
		return undefined;
	}
	const argIndex = findCdOperandIndex(words, index + 1, reader);
	const targetWord = words[argIndex];
	if (targetWord === undefined) {
		return cmd === "cd" ? homedir() : undefined;
	}
	const target = wordText(targetWord, reader);
	if (
		!isStaticPathWord(targetWord) ||
		target === "-" ||
		target.length === 0 ||
		target.includes("\0")
	) {
		return undefined;
	}
	return resolveAgainstDir(currentCwd, target);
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
		const name = basename(token.replace(/^\\+/, ""));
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

export const hasTmuxKillKeywords = (source: string): boolean =>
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
 * with `inspectShell` (`sh-syntax`), while argv-array calls share `inspectTmuxArgs` and `inspectProcessKill`.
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
