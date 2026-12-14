import {
	actionIconFor,
	DECORATION_RE,
	HAS_DECORATION_RE,
	labelIconFor,
	LINE_LEAD_PREFIX,
	pill,
	restoreAfterMark,
	restoreAfterPill,
	TRAILING_PILLS,
	type Palette,
	type SpanStyle,
} from "./style.ts";

/** The native render hook on Fitch Pi. Official Pi uses the Markdown transformer. */
interface InlineSpan {
	text: string;
	linePrefix: string;
	headingLevel: number;
	inStrong: boolean;
	inItalic: boolean;
	inQuote: boolean;
}

type TextSpan = InlineSpan & { kind: "text" | "escape"; linked: boolean };
type Replacement = { start: number; end: number; text: string };
type ColorSpan = { open: string; close: string };
type TextDecoration = { style?: ColorSpan; replacements?: readonly Replacement[] };

export interface RenderDecorator {
	headingPrefix: (text: string, level: number) => string | undefined;
	strongPrefix: (span: InlineSpan & { plain: boolean }) => string | undefined;
	text: (span: TextSpan) => TextDecoration | undefined;
}

function markColor(mark: string, palette: Palette): Palette["passed"] {
	switch (mark) {
		case "→":
			return palette.arrow;
		case "✓":
		case "✔":
			return palette.passed;
		case "✗":
		case "✘":
			return palette.failed;
		default:
			return palette.tree;
	}
}

function decorateMatch(
	match: RegExpMatchArray,
	linked: boolean,
	context: SpanStyle,
	palette: Palette,
): string | undefined {
	const [mark, label] = match;
	if (label === undefined) {
		const color = markColor(mark, palette);
		return color === undefined ? undefined : color(mark) + restoreAfterMark(context, palette);
	}
	if (linked || palette.pills === undefined || label.trim().length === 0) {
		return undefined;
	}
	return (
		pill(
			label,
			palette.pills,
			palette.roundCaps === true,
			context.headingDepth === 1,
			context.inItalic,
		) + restoreAfterPill(context, palette)
	);
}

function decorateSpan(
	span: TextSpan,
	palette: Palette,
	bold: ColorSpan,
): TextDecoration | undefined {
	const inBold = span.inStrong && span.headingLevel === 0;
	const style = inBold ? bold : undefined;
	if (span.kind === "escape" || !HAS_DECORATION_RE.test(span.text)) {
		return style === undefined ? undefined : { style };
	}
	const context: SpanStyle = {
		headingDepth: span.headingLevel,
		inBold,
		inItalic: span.inItalic,
		inQuote: span.inQuote,
		boldOpen: bold.open,
	};
	const replacements: Replacement[] = [];
	for (const match of span.text.matchAll(DECORATION_RE)) {
		const text = decorateMatch(match, span.linked, context, palette);
		if (text !== undefined) {
			replacements.push({ start: match.index, end: match.index + match[0].length, text });
		}
	}
	if (style !== undefined) {
		return { style, replacements };
	}
	return replacements.length > 0 ? { replacements } : undefined;
}

export function renderDecorator(palette: Palette): RenderDecorator {
	const [open = "", close = ""] = palette.bold("\u0000").split("\u0000");
	const bold: ColorSpan = { open, close };
	return {
		headingPrefix(text) {
			const icon = labelIconFor(text.replace(TRAILING_PILLS, "").trim());
			return icon === undefined ? undefined : `${icon} `;
		},
		strongPrefix({ text, plain, linePrefix, headingLevel }) {
			if (!plain || text.length > 32 || text.includes("\n")) {
				return;
			}
			const icon =
				(LINE_LEAD_PREFIX.test(linePrefix) ? labelIconFor(text) : undefined) ?? actionIconFor(text);
			if (icon === undefined) {
				return;
			}
			const prefix = `${icon} `;
			return headingLevel === 0 ? palette.bold(prefix) : prefix;
		},
		text: (span) => decorateSpan(span, palette, bold),
	};
}
