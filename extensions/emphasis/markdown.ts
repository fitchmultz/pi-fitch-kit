import type { Marked, Token } from "@earendil-works/pi-tui";
import { tui } from "../host.ts";
import {
	actionIconFor,
	ATX_HEADING_PREFIX,
	labelIconFor,
	LINE_LEAD_PREFIX,
	LOCAL_PATH_RE,
	PILL_RE,
	pill,
	restoreAfterMark,
	restoreAfterPill,
	TRAILING_PILLS,
	type Palette,
	type SpanStyle,
} from "./style.ts";

interface DecorateContext extends SpanStyle {
	boldClose: string;
	pendingIcon?: string | undefined;
}

function isBareAutolink(token: Token | undefined): boolean {
	return token?.type === "link" && !token.raw.startsWith("[") && !token.raw.startsWith("<");
}

// Only the official Pi fallback needs a lexer of its own.
let fallbackParser: Marked | undefined;

function matchRaw(
	markdown: string,
	raw: string,
	from: number,
	limit: number,
): [number, number] | undefined {
	const trimmed = raw.replace(/\n+$/, "");
	if (trimmed.length === 0) {
		return undefined;
	}
	if (!trimmed.includes("\n") && !trimmed.includes("|")) {
		const index = markdown.indexOf(trimmed, from);
		return index < 0 || index + trimmed.length > limit
			? undefined
			: [index, index + trimmed.length];
	}
	// marked strips each line's list indent or blockquote ">" prefix, and unescapes "\|" in table cells.
	const lines = trimmed
		.split("\n")
		.map((line) =>
			line.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "|" ? "\\\\?\\|" : `\\${ch}`)),
		);
	const pattern = new RegExp(lines.join("\\r?\\n[ >]*"));
	const match = pattern.exec(markdown.slice(from, limit));
	return match ? [from + match.index, from + match.index + match[0].length] : undefined;
}

/** Find the opening `[` of an unparsed `[...](` span ending at `closeIdx` (the `]` of `](`). */
function unparsedLinkSpanStart(line: string, closeIdx: number): number {
	let depth = 0;
	for (let i = closeIdx - 1; i >= 0; i--) {
		const ch = line[i];
		if (ch === "]") {
			depth++;
		} else if (ch === "[") {
			if (depth === 0) {
				return i;
			}
			depth--;
		}
	}
	return 0;
}

function decorateMarksAndPills(text: string, ctx: DecorateContext, palette: Palette): string {
	// Avoid emitting \x1b[ inside an unparsed `[...](` span, or marked pairs the CSI `[` with `](` as a fake link.
	if (!text.includes("](")) {
		return decoratePlainText(text, ctx, palette);
	}
	return text
		.split(/(\r?\n)/)
		.map((part, idx) => (idx % 2 === 0 ? decorateUnparsedLinks(part, ctx, palette) : part))
		.join("");
}

function decorateUnparsedLinks(line: string, ctx: DecorateContext, palette: Palette): string {
	// Find the rightmost span first, since it may contain other `](` sequences.
	const spans: Array<{ start: number; end: number }> = [];
	let limit = line.length;
	while (limit >= 2) {
		const close = line.lastIndexOf("](", limit - 2);
		if (close < 0) {
			break;
		}
		const start = unparsedLinkSpanStart(line, close);
		spans.push({ start, end: close + 2 });
		limit = start;
	}
	const out: string[] = [];
	let cursor = 0;
	for (const { start, end } of spans.reverse()) {
		out.push(decoratePlainText(line.slice(cursor, start), ctx, palette), line.slice(start, end));
		cursor = end;
	}
	out.push(decoratePlainText(line.slice(cursor), ctx, palette));
	return out.join("");
}

function decoratePlainText(text: string, ctx: DecorateContext, palette: Palette): string {
	const afterMark = restoreAfterMark(ctx, palette);
	let out = text;
	const { passed } = palette;
	if (passed !== undefined) {
		out = out.replace(/[✓✔]/g, (m) => passed(m) + afterMark);
	}
	const { failed } = palette;
	if (failed !== undefined) {
		out = out.replace(/[✗✘]/g, (m) => failed(m) + afterMark);
	}
	const { arrow } = palette;
	if (arrow !== undefined) {
		out = out.replace(/→/g, (m) => arrow(m) + afterMark);
	}
	const { tree } = palette;
	if (tree !== undefined) {
		out = out.replace(/[├└]──/g, (m) => tree(m) + afterMark);
	}
	const { pills } = palette;
	if (pills !== undefined) {
		const afterPill = restoreAfterPill(ctx, palette);
		const disableUnderline = ctx.headingDepth === 1;
		const disableItalic = ctx.inItalic;
		out = out.replace(PILL_RE, (match, label: string) => {
			if (label.trim().length === 0) {
				return match;
			}
			return (
				pill(label, pills, palette.roundCaps === true, disableUnderline, disableItalic) + afterPill
			);
		});
	}
	return out;
}

type FramedText = { left: string; text: string; right: string };

function avoidLeadingAutolink(text: FramedText): FramedText | undefined {
	const split = text.text.match(/^(\S+)([ \t]+)([\s\S]+)$/);
	if (split === null) {
		return undefined;
	}
	const [, word = "", space = "", remainder = ""] = split;
	return { ...text, left: word + space, text: remainder };
}

function avoidTrailingAutolink(text: FramedText): FramedText | undefined {
	const content = text.text;
	let split = content.length;
	while (split > 0 && !/[A-Za-z0-9._+-]/.test(content.charAt(split - 1))) {
		split -= 1;
	}
	return split > 0 && split < content.length
		? { ...text, text: content.slice(0, split), right: content.slice(split) }
		: undefined;
}

function safeBoldSpan(
	line: FramedText,
	avoidLeading: boolean,
	avoidTrailing: boolean,
): FramedText | undefined {
	// Keep ANSI escapes away from adjoining bare URLs and addresses.
	const leftSafe = avoidLeading && line.left.length === 0 ? avoidLeadingAutolink(line) : line;
	if (leftSafe === undefined) {
		return undefined;
	}
	return avoidTrailing && line.right.length === 0 ? avoidTrailingAutolink(leftSafe) : leftSafe;
}

function decorateBoldLine(
	segment: string,
	ctx: DecorateContext,
	palette: Palette,
	avoidLeadingEdge: boolean,
	avoidTrailingEdge: boolean,
): string {
	let start = 0;
	while (segment[start] === " " || segment[start] === "\t") {
		start += 1;
	}
	if (start === segment.length) {
		return segment;
	}
	let end = segment.length;
	while (segment[end - 1] === " " || segment[end - 1] === "\t") {
		end -= 1;
	}
	const span = safeBoldSpan(
		{ left: segment.slice(0, start), text: segment.slice(start, end), right: segment.slice(end) },
		avoidLeadingEdge,
		avoidTrailingEdge,
	);
	if (span === undefined) {
		return decorateMarksAndPills(segment, { ...ctx, inBold: false }, palette);
	}
	return `${span.left}${ctx.boldOpen}${decorateMarksAndPills(span.text, ctx, palette)}${ctx.boldClose}${span.right}`;
}

function decorateTextSlice(
	slice: string,
	ctx: DecorateContext,
	palette: Palette,
	prevSibling: Token | undefined,
	nextSibling: Token | undefined,
): string {
	const withIcon = ctx.pendingIcon !== undefined ? `${ctx.pendingIcon} ${slice}` : slice;
	// A raw transform runs before the host has identified links. Styling even one glyph in a path
	// can put escape bytes into the file URL on hosts that linkify bare paths.
	let result = "";
	let cursor = 0;
	for (const path of withIcon.matchAll(LOCAL_PATH_RE)) {
		result += decorateUnlinkedText(
			withIcon.slice(cursor, path.index),
			ctx,
			palette,
			cursor === 0 ? prevSibling : undefined,
			undefined,
		);
		result += path[0];
		cursor = path.index + path[0].length;
	}
	return (
		result +
		decorateUnlinkedText(
			withIcon.slice(cursor),
			ctx,
			palette,
			cursor === 0 ? prevSibling : undefined,
			nextSibling,
		)
	);
}

function decorateUnlinkedText(
	text: string,
	ctx: DecorateContext,
	palette: Palette,
	prevSibling: Token | undefined,
	nextSibling: Token | undefined,
): string {
	if (!ctx.inBold) {
		return decorateMarksAndPills(text, ctx, palette);
	}

	const parts = text.split(/(\r?\n)/);
	const lastLineIdx = parts.length - 1;
	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i];
		if (line === undefined) {
			continue;
		}
		if (line.includes("](")) {
			parts[i] = decorateMarksAndPills(line, { ...ctx, inBold: false }, palette);
			continue;
		}
		// On continuation lines inside a blockquote, keep the leading ">" marker outside ANSI escapes.
		const quotePrefix = i > 0 && ctx.inQuote ? continuationQuote(line) : "";
		const content = line.slice(quotePrefix.length);
		const avoidLeading = i === 0 && isBareAutolink(prevSibling);
		const avoidTrailing = i === lastLineIdx && isBareAutolink(nextSibling);
		parts[i] = quotePrefix + decorateBoldLine(content, ctx, palette, avoidLeading, avoidTrailing);
	}
	return parts.join("");
}

function continuationQuote(line: string): string {
	return line.match(/^[ \t]*(?:>[ \t]?)+/)?.[0] ?? "";
}

// This instance has no tokenizer extensions. A native token's discriminant
// determines its shape; Marked's public union also includes custom tokens.
function nativeToken<K extends Token["type"]>(
	token: Token,
	kind: K,
): token is Extract<Token, { type: K }> {
	return token.type === kind;
}

function lexedToken(value: unknown): value is Token {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		typeof value.type === "string" &&
		"raw" in value &&
		typeof value.raw === "string"
	);
}

function children(token: Token): Token[] {
	if (!("tokens" in token)) {
		return [];
	}
	const inner: unknown = token.tokens;
	return Array.isArray(inner) ? inner.filter(lexedToken) : [];
}

type Bounds = [start: number, end: number];
type Edit = [...Bounds, text: string];
type Siblings = [Token | undefined, Token | undefined];

const LITERAL_TOKENS = new Set([
	"code",
	"codespan",
	"html",
	"link",
	"image",
	"hr",
	"def",
	"checkbox",
	"br",
	"space",
]);

class MarkdownEdits {
	private readonly edits: Edit[] = [];
	private readonly source: string;
	private readonly palette: Palette;

	constructor(source: string, palette: Palette) {
		this.source = source;
		this.palette = palette;
	}

	private replace([start, end]: Bounds, text: string): void {
		this.edits.push([start, end, text]);
	}

	private heading(
		token: Extract<Token, { type: "heading" }>,
		hit: Bounds,
		ctx: DecorateContext,
	): void {
		const [start, end] = hit;
		const raw = this.source.slice(start, end);
		const prefix = raw.match(ATX_HEADING_PREFIX)?.[0] ?? raw.match(/^ {0,3}/)?.[0] ?? "";
		const titleStart = start + prefix.length;
		const icon = labelIconFor(token.text.replace(TRAILING_PILLS, "").trim());
		if (icon !== undefined) {
			this.replace([titleStart, titleStart], `${icon} `);
		}
		this.walk(token.tokens, [titleStart, end], {
			...ctx,
			headingDepth: token.depth,
			inBold: false,
			pendingIcon: undefined,
		});
	}

	private strongIcon(token: Extract<Token, { type: "strong" }>, start: number): string | undefined {
		const [child, ...rest] = token.tokens;
		if (
			child?.type !== "text" ||
			rest.length !== 0 ||
			children(child).length > 0 ||
			token.text.includes("\n") ||
			token.text.length > 32
		) {
			return undefined;
		}
		const lineStart = this.source.lastIndexOf("\n", start - 1) + 1;
		const before = this.source.slice(lineStart, start);
		return (
			(LINE_LEAD_PREFIX.test(before) ? labelIconFor(token.text) : undefined) ??
			actionIconFor(token.text)
		);
	}

	private strong(
		token: Extract<Token, { type: "strong" }>,
		hit: Bounds,
		ctx: DecorateContext,
	): void {
		const [start, end] = hit;
		const open = this.source.slice(start, start + 2);
		const ownDelimiters =
			(open === "**" || open === "__") && open === this.source.slice(end - 2, end);
		const skip = ownDelimiters ? 2 : 0;
		this.walk(token.tokens, [start + skip, end - skip], {
			...ctx,
			inBold: ctx.headingDepth === 0,
			pendingIcon: this.strongIcon(token, start),
		});
	}

	private list(
		token: Extract<Token, { type: "list" }>,
		[start, end]: Bounds,
		ctx: DecorateContext,
	): number {
		let pos = start;
		for (const item of token.items) {
			const hit = matchRaw(this.source, item.raw, pos, end) ?? [pos, end];
			this.walk(item.tokens, hit, { ...ctx, pendingIcon: undefined });
			pos = hit[1];
		}
		return pos;
	}

	private table(
		token: Extract<Token, { type: "table" }>,
		[start, end]: Bounds,
		ctx: DecorateContext,
	): number {
		let pos = start;
		for (const cell of [token.header, ...token.rows].flat()) {
			pos = this.walk(cell.tokens, [pos, end], { ...ctx, pendingIcon: undefined });
		}
		return pos;
	}

	private text(token: Token, hit: Bounds, ctx: DecorateContext, siblings: Siblings): void {
		const raw = this.source.slice(...hit);
		if (token.type === "escape" && ctx.inBold) {
			this.replace(hit, `${ctx.boldOpen}${raw}${ctx.boldClose}`);
		}
		if (token.type === "text") {
			const next = decorateTextSlice(raw, ctx, this.palette, ...siblings);
			if (next !== raw) {
				this.replace(hit, next);
			}
		}
	}

	private span(token: Token, hit: Bounds): Bounds {
		if (token.type === "em") {
			return [hit[0] + 1, hit[1] - 1];
		}
		if (token.type === "del") {
			const skip = token.raw.startsWith("~~") ? 2 : 1;
			return [hit[0] + skip, hit[1] - skip];
		}
		return hit;
	}

	private walkInline(
		token: Token,
		range: Bounds,
		hit: Bounds | undefined,
		ctx: DecorateContext,
		siblings: Siblings,
	): number {
		const span = token.type === "em" || token.type === "del" || token.type === "blockquote";
		if (span) {
			return hit === undefined ? range[0] : this.walkSpan(token, hit, ctx);
		}
		const tokens = children(token);
		if (tokens.length > 0) {
			const pos = this.walk(tokens, hit ?? range, ctx);
			return Math.max(pos, hit?.[1] ?? pos);
		}
		if (hit === undefined) {
			return range[0];
		}
		this.text(token, hit, ctx, siblings);
		return hit[1];
	}

	private walkSpan(token: Token, hit: Bounds, ctx: DecorateContext): number {
		this.walk(children(token), this.span(token, hit), {
			...ctx,
			inItalic: ctx.inItalic || token.type === "em" || token.type === "blockquote",
			inQuote: ctx.inQuote || token.type === "blockquote",
			pendingIcon: undefined,
		});
		return hit[1];
	}

	private walkBlock(
		token: Token,
		range: Bounds,
		hit: Bounds | undefined,
		ctx: DecorateContext,
	): number | undefined {
		if (nativeToken(token, "list")) {
			const pos = this.list(token, hit ?? range, ctx);
			return endAfterChildren(pos, hit);
		}
		if (nativeToken(token, "table")) {
			const pos = this.table(token, hit ?? range, ctx);
			return endAfterChildren(pos, hit);
		}
		if (token.type === "strong" || token.type === "heading") {
			this.decorateMatchedBlock(token, hit, ctx);
			return hit?.[1] ?? range[0];
		}
		return undefined;
	}

	private decorateMatchedBlock(token: Token, hit: Bounds | undefined, ctx: DecorateContext): void {
		if (hit === undefined) {
			return;
		}
		if (nativeToken(token, "heading")) {
			this.heading(token, hit, ctx);
		} else if (nativeToken(token, "strong")) {
			this.strong(token, hit, ctx);
		}
	}

	private walkToken(token: Token, range: Bounds, ctx: DecorateContext, siblings: Siblings): number {
		const hit = matchRaw(this.source, token.raw, ...range);
		if (LITERAL_TOKENS.has(token.type)) {
			return hit?.[1] ?? range[0];
		}
		return (
			this.walkBlock(token, range, hit, ctx) ?? this.walkInline(token, range, hit, ctx, siblings)
		);
	}

	walk(tokens: readonly Token[], [start, end]: Bounds, ctx: DecorateContext): number {
		let pos = start;
		for (const [i, token] of tokens.entries()) {
			pos = this.walkToken(token, [pos, end], ctx, [tokens[i - 1], tokens[i + 1]]);
		}
		return pos;
	}

	render(): string {
		let out = "";
		let cursor = 0;
		for (const [start, end, replacement] of this.edits) {
			if (start >= cursor) {
				out += this.source.slice(cursor, start) + replacement;
				cursor = end;
			}
		}
		return out + this.source.slice(cursor);
	}
}

function endAfterChildren(cursor: number, hit: Bounds | undefined): number {
	return Math.max(cursor, hit?.[1] ?? cursor);
}

/** Transform assistant Markdown on hosts without the native render decorator. */
export function decorate(markdown: string, palette: Palette): string {
	const [boldOpen = "", boldClose = ""] = palette.bold("\u0000").split("\u0000");
	// Pi converts tabs to three spaces before parsing.
	const source = markdown.replace(/\t/g, "   ");
	const edits = new MarkdownEdits(source, palette);
	const { Marked } = tui();
	edits.walk((fallbackParser ??= new Marked()).lexer(source), [0, source.length], {
		headingDepth: 0,
		inBold: false,
		inItalic: false,
		inQuote: false,
		boldOpen,
		boldClose,
	});
	return edits.render();
}
