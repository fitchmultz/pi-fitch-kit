#!/usr/bin/env node
// Standalone TypeScript-lexer gate enforcing directive and compiler-comment discipline.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeLineStarts, createScanner, LanguageVariant, SyntaxKind } from "typescript/ast";

/** One directive or compiler-comment violation at an exact 1-based line. */
export type DirectiveViolation = {
	readonly file: string;
	readonly line: number;
	readonly message: string;
};

type CommentLine = {
	readonly line: number;
	readonly text: string;
};

const JS_TS_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const JSX_EXTENSION = /\.[tj]sx$/;
const EXCLUDED_PATH = /(?:^|\/)(?:node_modules|dist|\.fitchhub)\//;
const TYPE_TEST_FILE = /\.(?:test|spec)-d\.(?:ts|tsx|mts|cts)$/;
const RULE_TOKEN = /^[@a-z0-9_/-]+$/i;

const NON_REGEX_PREV_TOKENS = new Set<SyntaxKind>([
	SyntaxKind.Identifier,
	SyntaxKind.PrivateIdentifier,
	SyntaxKind.NumericLiteral,
	SyntaxKind.BigIntLiteral,
	SyntaxKind.StringLiteral,
	SyntaxKind.NoSubstitutionTemplateLiteral,
	SyntaxKind.TemplateTail,
	SyntaxKind.RegularExpressionLiteral,
	SyntaxKind.TrueKeyword,
	SyntaxKind.FalseKeyword,
	SyntaxKind.NullKeyword,
	SyntaxKind.ThisKeyword,
	SyntaxKind.SuperKeyword,
	SyntaxKind.NumberKeyword,
	SyntaxKind.StringKeyword,
	SyntaxKind.BooleanKeyword,
	SyntaxKind.AnyKeyword,
	SyntaxKind.UnknownKeyword,
	SyntaxKind.SymbolKeyword,
	SyntaxKind.BigIntKeyword,
	SyntaxKind.NeverKeyword,
	SyntaxKind.VoidKeyword,
	SyntaxKind.ObjectKeyword,
	SyntaxKind.UndefinedKeyword,
	SyntaxKind.ExclamationToken,
	SyntaxKind.CloseParenToken,
	SyntaxKind.CloseBracketToken,
	SyntaxKind.CloseBraceToken,
	SyntaxKind.PlusPlusToken,
	SyntaxKind.MinusMinusToken,
	SyntaxKind.GreaterThanToken,
]);

const lineNumberAt = (lineStarts: readonly number[], offset: number): number => {
	let low = 0;
	let high = lineStarts.length - 1;
	while (low <= high) {
		const mid = (low + high) >>> 1;
		const start = lineStarts[mid] ?? 0;
		if (start <= offset) {
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return Math.max(1, high + 1);
};

const extractCommentLines = (
	kind: SyntaxKind.SingleLineCommentTrivia | SyntaxKind.MultiLineCommentTrivia,
	tokenText: string,
	startLine: number,
): CommentLine[] => {
	if (kind === SyntaxKind.SingleLineCommentTrivia) {
		return [{ line: startLine, text: tokenText.replace(/^\/+/, "") }];
	}
	const inner = tokenText.slice(2, tokenText.endsWith("*/") ? -2 : tokenText.length);
	return inner.split(/\r\n|[\n\r\u2028\u2029]/u).map((rawLine, index) => ({
		line: startLine + index,
		text: rawLine.replace(/^\s*\*+/, ""),
	}));
};

const markCodeLines = (
	codeLines: Set<number>,
	lineStarts: readonly number[],
	start: number,
	end: number,
): void => {
	const endLine = lineNumberAt(lineStarts, end - 1);
	for (let line = lineNumberAt(lineStarts, start); line <= endLine; line += 1) {
		codeLines.add(line);
	}
};

const scanComments = (
	file: string,
	source: string,
): { comments: CommentLine[]; codeLines: Set<number> } => {
	const variant = JSX_EXTENSION.test(file) ? LanguageVariant.JSX : LanguageVariant.Standard;
	const scanner = createScanner(false, variant, source);
	const lineStarts = computeLineStarts(source);
	const braceStack: Array<"template" | "block"> = [];
	const comments: CommentLine[] = [];
	const codeLines = new Set<number>();
	let prevSig = SyntaxKind.Unknown;
	let token = scanner.scan();

	while (token !== SyntaxKind.EndOfFile) {
		if (token === SyntaxKind.TemplateHead) {
			braceStack.push("template");
		} else if (token === SyntaxKind.OpenBraceToken) {
			braceStack.push("block");
		} else if (token === SyntaxKind.CloseBraceToken) {
			if (braceStack.pop() === "template") {
				token = scanner.reScanTemplateToken(false);
				if (token === SyntaxKind.TemplateMiddle) {
					braceStack.push("template");
				}
			}
		} else if (
			(token === SyntaxKind.SlashToken || token === SyntaxKind.SlashEqualsToken) &&
			!NON_REGEX_PREV_TOKENS.has(prevSig)
		) {
			token = scanner.reScanSlashToken();
		}

		if (
			token === SyntaxKind.SingleLineCommentTrivia ||
			token === SyntaxKind.MultiLineCommentTrivia
		) {
			const startLine = lineNumberAt(lineStarts, scanner.getTokenStart());
			comments.push(...extractCommentLines(token, scanner.getTokenText(), startLine));
		} else if (token !== SyntaxKind.WhitespaceTrivia && token !== SyntaxKind.NewLineTrivia) {
			prevSig = token;
			markCodeLines(codeLines, lineStarts, scanner.getTokenStart(), scanner.getTokenEnd());
		}
		token = scanner.scan();
	}

	return { comments, codeLines };
};

const validateOxlintNextLine = (trimmed: string): string | undefined => {
	const rest = trimmed.slice("oxlint-disable-next-line".length).trim();
	if (rest.length === 0 || rest.startsWith("--")) {
		return "blanket oxlint-disable-next-line must specify at least one rule";
	}
	const separator = /\s--(?:\s|$)/.exec(rest);
	if (separator === null) {
		return "undocumented oxlint-disable-next-line must include '-- <reason>'";
	}
	const rulesPart = rest.slice(0, separator.index).trim();
	const rules = rulesPart.split(/[\s,]+/).filter((part) => part.length > 0);
	if (rules.length === 0 || !rules.every((rule) => RULE_TOKEN.test(rule))) {
		return "oxlint-disable-next-line must specify valid rule name(s) before '--'";
	}
	const reason = rest.slice(separator.index + separator[0].length).trim();
	if (!/[\p{L}\p{N}]/u.test(reason)) {
		return "undocumented oxlint-disable-next-line must include a reason with a letter or digit after '--'";
	}
	return undefined;
};

const checkLinterDirective = (trimmed: string, hasCode: boolean): string | undefined => {
	if (/^eslint-(?:disable|enable)[\w-]*(?:\s|$|--)/i.test(trimmed)) {
		return "forbidden ESLint directive comment";
	}
	if (/^oxlint-enable(?:\s|$|--)/i.test(trimmed)) {
		return "forbidden oxlint-enable directive";
	}
	if (/^oxlint-disable-line(?:\s|$|--)/i.test(trimmed)) {
		return "forbidden oxlint-disable-line directive";
	}
	if (/^oxlint-disable-next-line(?:\s|$|--)/i.test(trimmed)) {
		if (hasCode) {
			return "oxlint-disable-next-line must be on a line without code";
		}
		return validateOxlintNextLine(trimmed);
	}
	if (/^oxlint-disable[\w-]*(?:\s|$|--)/i.test(trimmed)) {
		return "forbidden oxlint-disable directive; use documented oxlint-disable-next-line";
	}
	return undefined;
};

const checkTsCommentDirective = (file: string, trimmed: string): string | undefined => {
	if (/^@ts-nocheck(?:$|[^A-Za-z0-9_])/i.test(trimmed)) {
		return "forbidden @ts-nocheck directive";
	}
	if (/^@ts-ignore(?:$|[^A-Za-z0-9_])/i.test(trimmed)) {
		return "forbidden @ts-ignore directive";
	}
	if (/^@ts-expect-error(?:$|[^A-Za-z0-9_])/i.test(trimmed)) {
		if (!TYPE_TEST_FILE.test(file)) {
			return "forbidden @ts-expect-error outside *.{test,spec}-d.{ts,tsx,mts,cts}";
		}
		const description = trimmed
			.slice("@ts-expect-error".length)
			.replace(/^[\s:;-]+/, "")
			.trim();
		if (description.replace(/\s+/g, "").length < 10) {
			return "@ts-expect-error requires a description of at least 10 non-whitespace characters";
		}
	}
	return undefined;
};

/** Scans one JS/TS source string with the TypeScript lexer and returns directive violations. */
export function checkDirectivesInText(file: string, source: string): DirectiveViolation[] {
	const violations: DirectiveViolation[] = [];
	const { comments, codeLines } = scanComments(file, source);
	for (const comment of comments) {
		const trimmed = comment.text.trim();
		if (trimmed.length === 0) {
			continue;
		}
		const message =
			checkLinterDirective(trimmed, codeLines.has(comment.line)) ??
			checkTsCommentDirective(file, trimmed);
		if (message !== undefined) {
			violations.push({ file, line: comment.line, message });
		}
	}
	return violations;
}

/** Lists maintained JS/TS files in a Git working tree, excluding build and vendor directories. */
export function listMaintainedFiles(root: string): string[] {
	const output = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
		{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	return output
		.split("\0")
		.filter(
			(file) =>
				file.length > 0 &&
				JS_TS_EXTENSION.test(file) &&
				!EXCLUDED_PATH.test(file) &&
				lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() === true,
		)
		.sort((a, b) => a.localeCompare(b));
}

/** Scans every maintained JS/TS file under `root` and returns all directive violations. */
export function checkDirectivesInRepo(root: string): DirectiveViolation[] {
	const violations: DirectiveViolation[] = [];
	for (const file of listMaintainedFiles(root)) {
		const source = readFileSync(join(root, file), "utf8");
		violations.push(...checkDirectivesInText(file, source));
	}
	return violations;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const violations = checkDirectivesInRepo(process.cwd());
	if (violations.length > 0) {
		for (const violation of violations) {
			process.stderr.write(`${violation.file}:${violation.line}: ${violation.message}\n`);
		}
		process.exitCode = 1;
	}
}
