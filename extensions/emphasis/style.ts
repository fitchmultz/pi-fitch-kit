import type { Theme } from "@earendil-works/pi-coding-agent";

type Colorize = (text: string) => string;
export type PillTone = "success" | "error" | "warning" | "danger" | "mode" | "owner" | "neutral";

export interface Palette {
	/** Wraps bold text in a color. */
	bold: Colorize;
	/** Raw foreground escape used to restore heading color after inline pills or marks. */
	headingAnsi?: string;
	/** Raw foreground escape used to restore blockquote color after inline pills or marks. */
	quoteAnsi?: string;
	passed?: Colorize;
	failed?: Colorize;
	/** Opening escapes for each pill tone: label colors and the cap color. */
	pills?: Record<PillTone, { label: string; cap: string }>;
	/** Colors for arrows and tree connectors. */
	arrow?: Colorize;
	tree?: Colorize;
	/** Rounded Nerd Font end caps; false draws square chips with a space on each side. */
	roundCaps?: boolean;
}

/** Minimal slice of Pi's Theme used to build a palette. */
export type ThemeLike = Pick<Theme, "fg" | "getFgAnsi" | "getBgAnsi">;
type Foreground = Parameters<ThemeLike["fg"]>[0];
type Background = Parameters<ThemeLike["getBgAnsi"]>[0];

// The environment accepts the host's theme token names, which vary between hosts.
function themeForeground(theme: ThemeLike, name: string, text: string): string {
	const colored: unknown = Reflect.apply(theme.fg, theme, [name, text]);
	return typeof colored === "string" ? colored : text;
}

/** Each tone's words. `core` are the words agents are told to write; `also` are accepted and colored the same. */
export const VOCABULARY: Record<
	Exclude<PillTone, "neutral">,
	{ core: string[]; also: string[] }
> = {
	error: {
		core: ["Failed", "Blocked", "Broken", "Unsafe"],
		also: ["fail", "failing", "error", "rejected", "down"],
	},
	warning: {
		core: [
			"Needs you",
			"Decision",
			"Unverified",
			"Partial",
			"Skipped",
			"In progress",
			"Pending",
			"At risk",
		],
		also: ["needs review", "waiting", "review", "todo", "stale", "draft"],
	},
	success: {
		core: ["Done", "Passed", "Observed", "Fixed", "Live", "Recommended", "Keep"],
		also: [
			"pass",
			"ready",
			"merged",
			"safe",
			"verified",
			"shipped",
			"ok",
			"approved",
			"complete",
			"completed",
			"finished",
			"healthy",
		],
	},
	danger: { core: ["Costs money", "Destructive", "Irreversible"], also: [] },
	mode: {
		core: ["Brainstorm", "Investigate", "Preview", "Implement", "Verify"],
		also: ["qualify"],
	},
	owner: { core: ["Owned", "Shared", "Foreign"], also: [] },
};
/** Words that are soft blue like any unknown label, but have an icon and a place in the guidance. */
export const CONTEXT_WORDS = ["Inferred", "New", "Changed", "Optional"];

const TONE_ORDER = ["danger", "error", "warning", "success", "mode", "owner"] as const;
const TONE_WORDS = new Map(
	TONE_ORDER.map((tone) => [
		tone,
		[...VOCABULARY[tone].core, ...VOCABULARY[tone].also].map((word) => word.toLowerCase()),
	]),
);

// Font Awesome glyphs from the Nerd Font set: one cell wide in every terminal.
const CHECK = "\uf00c";
const CROSS = "\uf00d";
const CLOCK = "\uf017";
/** The icon each known pill word carries. Words without an entry stay text-only. */
const PILL_ICONS: Record<string, string> = {
	done: CHECK,
	passed: CHECK,
	pass: CHECK,
	complete: CHECK,
	completed: CHECK,
	ok: CHECK,
	verified: CHECK,
	observed: "\uf06e",
	recommended: "\uf005",
	fixed: "\uf0ad",
	live: "\uf135",
	shipped: "\uf135",
	approved: "\uf164",
	failed: CROSS,
	fail: CROSS,
	failing: CROSS,
	error: CROSS,
	rejected: CROSS,
	blocked: "\uf05e",
	broken: "\uf127",
	unsafe: "\uf132",
	down: "\uf063",
	"needs you": "\uf007",
	decision: "\uf126",
	unverified: "\uf128",
	"at risk": "\uf071",
	"in progress": "\uf110",
	pending: CLOCK,
	waiting: CLOCK,
	partial: "\uf042",
	skipped: "\uf04e",
	inferred: "\uf0eb",
	new: "\uf067",
	changed: "\uf040",
	optional: "\uf10c",
	"costs money": "\uf155",
	destructive: "\uf1f8",
	irreversible: "\uf023",
	review: "\uf06e",
	stale: "\uf1da",
	draft: "\uf044",
	safe: "\uf132",
	brainstorm: "\uf0eb",
	investigate: "\uf002",
	preview: "\uf06e",
	implement: "\uf0ad",
	verify: "\uf0c3",
	qualify: "\uf0c3",
	owned: "\uf007",
	shared: "\uf0c0",
	foreign: "\uf023",
	keep: "\uf08d",
	ready: CHECK,
	merged: "\uf126",
	healthy: "\uf004",
	todo: "\uf0ae",
};

/** Words that display as one canonical word, so the same state always reads the same. */
const SYNONYMS: Record<string, string> = {
	complete: "Done",
	completed: "Done",
	ok: "Done",
	finished: "Done",
	pass: "Passed",
	fail: "Failed",
	failing: "Failed",
	error: "Failed",
	waiting: "Pending",
	"needs review": "Review",
};

/** The icon a heading or a line's leading bold label takes from its word. */
const LABEL_ICONS: Record<string, string> = {
	finding: "\uf002",
	terminal: "\uf120",
	folder: "\uf07b",
	file: "\uf15b",
	branch: "\uf126",
	review: "\uf06e",
	ideas: "\uf0eb",
	cause: "\uf0e7",
	fix: "\uf0ad",
	risk: "\uf071",
	limits: "\uf071",
	next: "\uf061",
	rollback: "\uf0e2",
	undo: "\uf0e2",
	options: "\uf0ca",
	result: "\uf11e",
	why: "\uf059",
	how: "\uf013",
	cost: "\uf155",
	rule: "\uf0e3",
	example: "\uf121",
	checked: "\uf00c",
	pills: "\uf02b",
	colors: "\uf1fc",
	icons: "\uf005",
	scoreboard: "\uf080",
	verdict: "\uf0e3",
	effect: "\uf140",
	evidence: "\uf06e",
	plan: "\uf0ae",
	status: "\uf012",
	decision: "\uf126",
};

// A label may open with its own Private Use Area glyph, which wins over the table's icon.
const OWN_ICON = /^\s*([\ue000-\uf8ff]|[\u{f0000}-\u{ffffd}])\s*/u;

const KNOWN = [
	...new Set([
		...[...TONE_WORDS.values()].flat(),
		...Object.keys(PILL_ICONS),
		...Object.keys(SYNONYMS),
	]),
].sort((a, b) => b.length - a.length);

/** A pill label read as its word: a known word may be followed by detail ("Passed 12/12", "Failed: 3 tests"). */
function splitLabel(label: string): { icon: string | undefined; word: string; key: string } {
	const own = label.match(OWN_ICON);
	const text = (own ? label.slice(own[0].length) : label).replace(/\s+/g, " ").trim();
	const lower = text.toLowerCase();
	const known = KNOWN.find(
		(k) => lower === k || (lower.startsWith(k) && /[ :]/.test(lower.charAt(k.length))),
	);
	const canonical = known !== undefined ? SYNONYMS[known] : undefined;
	const key = (canonical ?? known ?? lower).toLowerCase();
	const word =
		canonical !== undefined && known !== undefined ? canonical + text.slice(known.length) : text;
	return { icon: own?.[1] ?? PILL_ICONS[key], word, key };
}

export function toneOf(label: string): PillTone {
	const { key } = splitLabel(label);
	for (const tone of TONE_ORDER) {
		if (TONE_WORDS.get(tone)?.includes(key) === true) {
			return tone;
		}
	}
	return "neutral";
}

/** A background escape turned into the same color as a foreground, for pill caps. */
function bgToFg(bg: string): string {
	return bg
		.replace(/\x1b\[48;/g, "\x1b[38;")
		.replace(
			/\x1b\[(4|10)([0-7])m/g,
			(_, p: string, n: string) => `\x1b[${p === "4" ? "3" : "9"}${n}m`,
		);
}

// Indexed ANSI 0–7 foreground escapes; bold-is-bright terminals promote these to bright 8–15 when bold.
const LOW_INDEXED_FG = /^\x1b\[(?:3[0-7]|38;5;[0-7])m$/;

export function createPalette(theme: ThemeLike, boldColor = "mdLink"): Palette {
	const fg = (name: Foreground) => (text: string) => theme.fg(name, text);
	const tone = (labelFg: Foreground, bg: Background) => {
		const bgAnsi = theme.getBgAnsi(bg);
		// A theme without its own panel colors (Pi's system theme when the terminal reports
		// none) draws pills in reverse video: the tone's color becomes the background.
		if (bgAnsi.length === 0 || /^\x1b\[49m$/.test(bgAnsi)) {
			const fgAnsi = theme.getFgAnsi(labelFg === "text" ? "accent" : labelFg);
			return { label: `${fgAnsi}\x1b[7m`, cap: fgAnsi };
		}
		return { label: bgAnsi + theme.getFgAnsi(labelFg), cap: bgToFg(bgAnsi) };
	};
	const solidTone = (color: Foreground, fallbackCode: number) => {
		const fgAnsi = theme.getFgAnsi(color);
		const base =
			fgAnsi.length > 0 && !/^\x1b\[39m$/.test(fgAnsi) ? fgAnsi : `\x1b[${fallbackCode}m`;
		return { label: `${base}\x1b[7m`, cap: base };
	};
	return {
		bold: (text) => themeForeground(theme, boldColor, text),
		headingAnsi: theme.getFgAnsi("mdHeading"),
		quoteAnsi: theme.getFgAnsi("mdQuote"),
		passed: fg("success"),
		failed: fg("error"),
		pills: {
			success: tone("success", "toolSuccessBg"),
			error: tone("error", "toolErrorBg"),
			warning: tone("warning", "searchMatchBg"),
			neutral: tone("text", "selectedBg"),
			// Solid reverse-video chips in the active theme's error, cyan, and blue tones so
			// they stay consistent across terminals and do not split under bold-is-bright.
			danger: solidTone("error", 31),
			mode: solidTone("syntaxVariable", 36),
			owner: solidTone("mdLink", 34),
		},
		arrow: fg("accent"),
		tree: fg("dim"),
		roundCaps: process.env.PI_EMPHASIS_ROUND_CAPS !== "0",
	};
}

/** Lead-in words that name the action a pill calls for. With a colon they take an icon anywhere in a line. */
const ACTION_ICONS: Record<string, string> = {
	check: "\uf046",
	do: "\uf0a4",
	next: "\uf061",
	unblock: "\uf09c",
	left: "\uf141",
	run: "\uf04b",
	guard: "\uf132",
	undo: "\uf0e2",
	see: "\uf08e",
};

export const PILL_RE = /\[\[([^[\]\n]{1,32})\]\]/g;
export const LINE_LEAD_PREFIX =
	/^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:\[[ xX]\][ \t]+)?(?:[├└]──[ \t]+)?$/;
export const ATX_HEADING_PREFIX = /^ {0,3}#{1,6}[ \t]+/;
export const TRAILING_PILLS = /(?:\s*\[\[[^[\]\n]{1,32}\]\])+\s*$/;
export const DECORATION_RE = /\[\[([^[\]\n]{1,32})\]\]|[✓✔✗✘→]|[├└]──/g;
// Keep ANSI outside paths when the host must reparse the transformed Markdown.
const CJK_PUNCTUATION_SRC =
	"(?:(?=\\p{Punctuation})[\\p{Script_Extensions=Han}\\p{Script_Extensions=Hiragana}\\p{Script_Extensions=Katakana}\\p{Script_Extensions=Hangul}\\p{Script_Extensions=Bopomofo}]|[，．：；！？（）［］｛｝“”‘’…—])";
export const LOCAL_PATH_RE = new RegExp(
	`(?<=^|[\\s(["'<=]|${CJK_PUNCTUATION_SRC})(?:~\\/|\\/[^\\s/"'<>\\x60]+\\/)(?:(?!${CJK_PUNCTUATION_SRC})[^\\s"'<>\\x60])+`,
	"gu",
);

/** Return the Nerd Font icon for a known heading or leading bold label, or undefined. */
export function labelIconFor(label: string): string | undefined {
	if (OWN_ICON.test(label) || process.env.PI_EMPHASIS_PILL_ICONS === "0") {
		return undefined;
	}
	const word = label
		.replace(/[:\s]+$/, "")
		.trim()
		.toLowerCase();
	return LABEL_ICONS[word] ?? (label.trimEnd().endsWith(":") ? ACTION_ICONS[word] : undefined);
}

/** Return the Nerd Font icon for an inline action lead-in (`**Check:**`, `**Next:**`, etc.). */
export function actionIconFor(label: string): string | undefined {
	if (OWN_ICON.test(label) || process.env.PI_EMPHASIS_PILL_ICONS === "0") {
		return undefined;
	}
	if (!label.trimEnd().endsWith(":")) {
		return undefined;
	}
	const word = label.slice(0, -1).trim().toLowerCase();
	return ACTION_ICONS[word];
}

export interface SpanStyle {
	headingDepth: number;
	inBold: boolean;
	inItalic: boolean;
	inQuote: boolean;
	boldOpen: string;
}

type PillStyles = NonNullable<Palette["pills"]>;

function pillCap(sgr: string, glyph: string, bold: boolean): string {
	// Match the label on terminals where bold promotes ANSI colors 0–7.
	return `${bold ? "\x1b[1m" : ""}${sgr}${glyph}${bold ? "\x1b[22m" : ""}\x1b[39m`;
}

function pillText(label: string): string {
	const { icon, word } = splitLabel(label);
	const fallback = word.length > 0 ? word : label.trim();
	const text =
		icon !== undefined && word.length > 0 && process.env.PI_EMPHASIS_PILL_ICONS !== "0"
			? `${icon} ${word}`
			: fallback;
	return text.replace(/ /g, "\u00a0");
}

export function pill(
	label: string,
	styles: PillStyles,
	rounded: boolean,
	disableUnderline: boolean,
	disableItalic: boolean,
): string {
	const style = styles[toneOf(label)];
	const capBold = LOW_INDEXED_FG.test(style.cap);
	const left = rounded ? pillCap(style.cap, "\ue0b6", capBold) : "";
	const right = rounded ? pillCap(style.cap, "\ue0b4", capBold) : "";
	const pad = rounded ? "" : "\u00a0";
	// Combined SGR keeps Chalk from reopening underline/italic across the pill.
	const resets = [];
	if (disableUnderline) {
		resets.push("24");
	}
	if (disableItalic) {
		resets.push("23");
	}
	const prefix = resets.length > 0 ? `\x1b[${resets.join(";")};22m` : "";
	return `${prefix}${left}${style.label}\x1b[1m${pad}${pillText(label)}${pad}\x1b[22;27m\x1b[39m\x1b[49m${right}`;
}

export function restoreAfterPill(ctx: SpanStyle, palette: Palette): string {
	const italic = ctx.inItalic ? "\x1b[3m" : "";
	if (ctx.headingDepth > 0) {
		const underline = ctx.headingDepth === 1 ? "\x1b[4m" : "";
		return `\x1b[1m${underline}${italic}${palette.headingAnsi ?? ""}`;
	}
	if (ctx.inBold) {
		return `\x1b[1m${italic}${ctx.boldOpen}`;
	}
	if (ctx.inQuote) {
		return `${italic}${palette.quoteAnsi ?? ""}`;
	}
	return italic;
}

export function restoreAfterMark(ctx: SpanStyle, palette: Palette): string {
	if (ctx.headingDepth > 0) {
		return palette.headingAnsi ?? "";
	}
	if (ctx.inBold) {
		return ctx.boldOpen;
	}
	if (ctx.inQuote) {
		return palette.quoteAnsi ?? "";
	}
	return "";
}

const pills = (words: string[]) => words.map((w) => `[[${w}]]`).join(", ");
const titled = (words: string[]) =>
	words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(", ");
const actionLabels = (words: string[]) =>
	words.map((w) => `**${w.charAt(0).toUpperCase() + w.slice(1)}:**`).join(", ");

/** The reply-style rules given to the model, with every word list read from the tables that draw them. */
export function replyGuidance(): string {
	const v = VOCABULARY;
	return `Plain, natural human prose always takes precedence over formatting decoration. Never turn questions, blockers, or explanations into dense pill-and-label chains or cryptic shorthand. These rules shape visual presentation only in this terminal, which colors pills, adds icons, and cannot change text size. User and project instructions govern substance, plain language, and when plain text is required.

- **Brief updates stay plain.** Keep routine 1–2 line progress updates in plain prose, without bold lead labels, mode pills, or action lead-ins (an optional [[In progress]] pill is fine). Still use red, yellow, or solid-red pills for real failures, blockers, asks, or risky/costly actions. Save headings and multi-part layouts for longer replies (findings, comparisons, final summaries).
- **Status pills (sparse and purposeful).** Write \`[[Word]]\` beside its subject (optional short detail: [[Passed 12/12]], [[Failed: 3 tests]]). At most one pill per bullet, heading, or cell (except \`→\` sequences and a single count line); never invent status words:
  - **Red (use for real failures or blockers):** ${pills(v.error.core)}.
  - **Yellow (use for real asks, decisions, or notable risks):** ${pills(v.warning.core)}.
  - **Solid red (use before risky or costly actions):** ${pills(v.danger.core)}.
  - **Green (optional when scanning benefits):** ${pills(v.success.core)}.
  - **Cyan (kind of work, optional):** ${pills(v.mode.core)}.
  - **Blue (ownership outside task files, optional):** ${pills(v.owner.core)}.
  - **Soft blue (context, optional):** ${pills(CONTEXT_WORDS)}, and any other short label.
  - **Evidence pills (optional):** use [[Observed]], [[Inferred]], or [[Unverified]] only when distinguishing unverified guesses from observed facts helps—do not tag every claim.
- **Action lead-ins (optional).** Do not pair every pill with a bold lead-in. Use ${actionLabels(Object.keys(ACTION_ICONS))} only when a short scannable action line helps, never when a plain sentence is clearer.
- **Labels and shapes (optional).** Only when grouping helps, use short \`##\` headings (\`###\` shows hash marks) or plain-word bold lead labels—never type icon glyphs or label every bullet. Icon-backed labels: ${titled(Object.keys(LABEL_ICONS))}. Only when clearer than plain prose or lists, use \`├──\`/\`└──\` (indented, no list dash) for trees, \`→\` for sequences, \`✓\`/\`✗\` for checked items, and blockquotes for dim asides.
- **Bold and code.** Bold selectively when a key term aids scanning—no quota per paragraph or bullet. Reserve inline code for copyable literals (paths, commands, exact identifiers).
- **Closing line.** If instructions require a final status line, let that single line carry the closing state or ask (for example [[Done]], [[In progress]], or [[Needs you]]) rather than adding a second closing line.
- **Clean copyable text.** Omit pills and tree shapes inside paths, commands, code, literal output, machine-readable data, copy-paste blocks, external drafts, and plain-text requests.`;
}
