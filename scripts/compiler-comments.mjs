import { definePlugin } from "@oxlint/plugins";

/** @typedef {import("@oxlint/plugins").Comment} Comment */
/** @typedef {import("@oxlint/plugins").Context} Context */

const TYPE_TEST_FILE = /\.(?:test|spec)-d\.(?:ts|tsx|mts|cts)$/u;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/u;
const RULE_TOKEN = /^[@a-z0-9_/-]+$/iu;
const REASON_TEXT = /[\p{L}\p{N}]/u;

const LEGACY_COMPILER_DIRECTIVE = /^@ts-(?:ignore|nocheck|expect-error)(?!\w)/iu;
// TypeScript uses an ASCII suffix boundary. Unicode case folding treats K as K.
const NO_CHECK = /^\/?\s*@ts-nocheck(?![a-z-])/i;
const LINE_SUPPRESSION = /^(\/*\s*)(@ts-(?:ignore|expect-error))/u;
const BLOCK_SUPPRESSION = /^(\s*[/*]*\s*)(@ts-(?:ignore|expect-error))/u;

/** @param {Context} context */
function nativeNextLines(context) {
	/** @type {Set<number>} */
	const nextLines = new Set();
	for (const { node, type, value } of context.sourceCode.getDisableDirectives().directives) {
		if (type === "enable" || !/^\p{White_Space}*oxlint-/u.test(node.value)) {
			continue;
		}
		const rules = value.split(/[,\p{White_Space}]+/u).filter(Boolean);
		if (
			rules.length === 0 ||
			rules.some((rule) => rule === "ban-ts-comment" || rule.endsWith("/ban-ts-comment"))
		) {
			// A diagnostic can itself be disabled by the comment it reports.
			throw new Error(
				`${context.filename}:${node.loc.start.line}: Disabling ${context.id} is prohibited.`,
			);
		}
		if (type === "disable-next-line") {
			nextLines.add(node.range[0]);
		}
	}
	return nextLines;
}

/** @param {string} text */
function validateReason(text) {
	const rest = text.slice("oxlint-disable-next-line".length).trim();
	if (rest.length === 0 || rest.startsWith("--")) {
		return "blanket oxlint-disable-next-line must specify at least one rule";
	}
	const separator = /[\s\p{White_Space}]--(?:[\s\p{White_Space}]|$)/u.exec(rest);
	if (separator === null) {
		return "undocumented oxlint-disable-next-line must include '-- <reason>'";
	}
	const rules = rest
		.slice(0, separator.index)
		.split(/[\s,\p{White_Space}]+/u)
		.filter(Boolean);
	if (rules.length === 0 || !rules.every((rule) => RULE_TOKEN.test(rule))) {
		return "oxlint-disable-next-line must specify valid rule name(s) before '--'";
	}
	if (!REASON_TEXT.test(rest.slice(separator.index + separator[0].length))) {
		return "undocumented oxlint-disable-next-line must include a reason with a letter or digit after '--'";
	}
	return;
}

/**
 * @param {string} text
 * @param {Context["sourceCode"]} sourceCode
 * @param {Comment} comment
 * @param {boolean} isNativeNextLine
 */
function checkLintDirective(text, sourceCode, comment, isNativeNextLine) {
	if (/^eslint-(?:disable|enable)[\w-]*(?:[\s\p{White_Space}]|$|--)/iu.test(text)) {
		return "forbidden ESLint directive comment";
	}
	if (/^oxlint-(?:enable|disable-line)(?:[\s\p{White_Space}]|$|--)/iu.test(text)) {
		return "forbidden same-line or range Oxlint directive";
	}
	if (/^oxlint-disable-next-line(?:[\s\p{White_Space}]|$|--)/iu.test(text)) {
		if (!isNativeNextLine) {
			return "oxlint-disable-next-line must use comment syntax recognized by Oxlint";
		}
		const { start, end } = comment.loc;
		if (
			sourceCode.getTokenBefore(comment, { includeComments: true })?.loc.end.line === start.line ||
			sourceCode.getTokenAfter(comment, { includeComments: true })?.loc.start.line === end.line
		) {
			return "oxlint-disable-next-line must be on a line without code";
		}
		return validateReason(text);
	}
	if (/^oxlint-disable[\w-]*(?:[\s\p{White_Space}]|$|--)/iu.test(text)) {
		return "forbidden oxlint-disable directive; use documented oxlint-disable-next-line";
	}
	return;
}

/** @param {string} description */
function validateTypeTestReason(description) {
	const reason = description.replace(/^[\s:;-]+/u, "");
	if (reason.replace(/\s+/gu, "").length < 10 || !REASON_TEXT.test(reason)) {
		return "@ts-expect-error requires a description of at least 10 non-whitespace characters";
	}
	return;
}

/**
 * @param {string} text
 * @param {string} raw
 * @param {"Line" | "Block"} type
 * @param {boolean} isLastLine
 * @param {boolean} isTypeTest
 */
function checkCompilerDirective(text, raw, type, isLastLine, isTypeTest) {
	if (type === "Line" && NO_CHECK.test(raw)) {
		return "forbidden @ts-nocheck directive";
	}
	// TypeScript can match a directive prefix without a word boundary. It only
	// gives the final line of a block comment this meaning.
	const pattern = type === "Line" ? LINE_SUPPRESSION : BLOCK_SUPPRESSION;
	const match = isLastLine ? pattern.exec(raw) : null;
	const directive = match?.[2] ?? LEGACY_COMPILER_DIRECTIVE.exec(text)?.[0].toLowerCase();
	switch (directive) {
		case "@ts-nocheck":
		case "@ts-ignore":
			return `forbidden ${directive} directive`;
		case "@ts-expect-error": {
			if (!isTypeTest) {
				return "forbidden @ts-expect-error outside *.{test,spec}-d.{ts,tsx,mts,cts}";
			}
			if (match?.[1]?.includes("\uFEFF") === true) {
				return "TypeScript @ts-expect-error comments preceded by U+FEFF are prohibited.";
			}
			return validateTypeTestReason(
				match === null ? text.slice(directive.length) : raw.slice(match[0].length),
			);
		}
		case undefined:
		default:
			return;
	}
}

/**
 * @param {Context} context
 * @param {Comment} comment
 * @param {boolean} isNativeNextLine
 * @param {boolean} isTypeTest
 */
function checkComment(context, comment, isNativeNextLine, isTypeTest) {
	const { type } = comment;
	if (type === "Shebang") {
		return;
	}
	const lines = comment.value.split(LINE_BREAK);
	for (const [index, raw] of lines.entries()) {
		const text = raw
			.replace(type === "Line" ? /^\/+/u : /^\s*\*+/u, "")
			.replace(/^[\s\p{White_Space}]+|[\s\p{White_Space}]+$/gu, "");
		const message =
			checkLintDirective(text, context.sourceCode, comment, isNativeNextLine) ??
			checkCompilerDirective(text, raw, type, index === lines.length - 1, isTypeTest);
		if (message !== undefined) {
			if (index === 0) {
				context.report({ node: comment, message });
			} else {
				context.report({ loc: { line: comment.loc.start.line + index, column: 0 }, message });
			}
		}
	}
}

export default definePlugin({
	meta: { name: "compiler-comments" },
	rules: {
		"ban-ts-comment": {
			meta: {
				type: "problem",
				docs: { description: "Enforce the compiler and linter comment policy." },
			},
			create(context) {
				return {
					Program() {
						const nextLines = nativeNextLines(context);
						const isTypeTest = TYPE_TEST_FILE.test(context.filename);
						for (const comment of context.sourceCode.getAllComments()) {
							checkComment(context, comment, nextLines.has(comment.range[0]), isTypeTest);
						}
					},
				};
			},
		},
	},
});
