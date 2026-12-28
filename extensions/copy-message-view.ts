import type { KeybindingsManager, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	type TuiMode,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	type CopyableMessage,
	type CopyFormat,
	formatMessageForCopy,
	type MessageVisibility,
} from "./copy-message-content.ts";
import { compactPreview, formatTime, roleLabel, safeDisplayText } from "./copy-message-display.ts";

export const MAX_VISIBLE_MESSAGES = 8;
const MAX_PEEK_LINES = 16;
const PEEK_WRAP_CHARS = 65_536;
const WIDE_LAYOUT_WIDTH = 74;

/** The theme calls the picker makes; the host theme satisfies this structurally. */
export interface CopyMessageTheme {
	fg: (color: ThemeColor, text: string) => string;
	bold: (text: string) => string;
}

export type PickerKeybindings = Pick<KeybindingsManager, "getKeys" | "matches">;

/** Everything a line builder needs that does not belong to one message. */
export interface ViewContext {
	width: number;
	theme: CopyMessageTheme;
	keybindings: PickerKeybindings;
	tuiMode: TuiMode;
	total: number;
}

type Hint = { label: string; data: string };

const FILTER_HINTS: Hint[] = [
	{ label: "U", data: "\x15" },
	{ label: "A", data: "\x01" },
	{ label: "T", data: "\x14" },
];

const JUMP_HINTS: Record<TuiMode, Hint[]> = {
	regular: [
		{ label: "Home", data: "\x1b[H" },
		{ label: "End", data: "\x1b[F" },
	],
	fullscreen: [
		{ label: "Ctrl+Home", data: "\x1b[1;5H" },
		{ label: "Ctrl+End", data: "\x1b[1;5F" },
	],
};

const PEEK_HINT: Hint = { label: "Tab", data: "\t" };
const ALL_HINT: Hint = { label: "Alt+A", data: "\x1b[97;3u" };
const OTHER_HINT: Hint = { label: "Alt+C", data: "\x1b[99;3u" };
const META_HINT: Hint = { label: "Alt+M", data: "\x1b[109;3u" };

export function filterLabel(
	view: ViewContext,
	label: string,
	enabled: boolean,
	color: "accent" | "warning" | "muted",
): string {
	const name = view.width >= WIDE_LAYOUT_WIDTH ? `${label} ` : label.charAt(0).toUpperCase();
	const text = `${name}${enabled ? "✓" : "-"}`;
	return view.theme.fg(enabled ? color : "dim", text);
}

export function hotkeyHint(theme: CopyMessageTheme, text: string): string {
	return theme.fg("text", text);
}

function roleColor(theme: CopyMessageTheme, role: string, text: string): string {
	switch (roleLabel(role)) {
		case "user":
			return theme.fg("warning", text);
		case "assistant":
			return theme.fg("accent", text);
		case "tool":
		case "bash":
			return theme.fg("dim", text);
		default:
			return theme.fg("muted", text);
	}
}

function styleRoleText(
	theme: CopyMessageTheme,
	role: string,
	text: string,
	selected: boolean,
): string {
	return roleColor(theme, role, selected ? theme.bold(text) : text);
}

export function renderTitleLine(
	view: ViewContext,
	scope: { allPresentVisible: boolean; hiddenMatches: number; searching: boolean } | undefined,
): { line: string; toggle?: { startX: number; endX: number } } {
	const { theme, width } = view;
	const title = theme.bold(theme.fg("accent", "Copy message"));
	if (scope === undefined) {
		return { line: title };
	}
	const prefix = `${title}  `;
	const startX = visibleWidth(prefix);
	const key = available(ALL_HINT.data, view.keybindings) ? `${ALL_HINT.label} ` : "";
	const hidden = `${scope.hiddenMatches} hidden`;
	let labels = [`${key}show all · ${hidden}`, `+${hidden}`, `+${scope.hiddenMatches}`];
	if (scope.allPresentVisible) {
		labels = [`${key}chat only`, "all"];
	} else if (scope.searching && scope.hiddenMatches === 0) {
		labels = [`${key}show all`, "show all"];
	}
	const pill = labels
		.map((label) => `[${label}]`)
		.find((label) => startX + visibleWidth(label) <= width);
	if (pill === undefined) {
		return { line: title };
	}
	const line = prefix + theme.fg("accent", pill);
	return { line, toggle: { startX, endX: visibleWidth(line) } };
}

export function renderEmptyListLine(
	view: ViewContext,
	searching: boolean,
	hiddenMatches: number,
	visibility: MessageVisibility,
): string {
	if (hiddenMatches === 0) {
		return view.theme.fg("warning", "No messages match search.");
	}
	const chat =
		visibility.showUser &&
		visibility.showAssistant &&
		!visibility.showTools &&
		!visibility.showOther;
	const scope = chat ? "user or assistant" : "visible";
	const matching = searching ? "matching " : "";
	const action = available(ALL_HINT.data, view.keybindings) ? "Alt+A for all" : "show all";
	const hint = `${hiddenMatches} hidden: ${action}`;
	const message = `No ${matching}${scope} messages (${hint})`;
	const compact = chat ? `No ${matching}chat` : "No visible messages";
	return view.theme.fg(
		"warning",
		visibleWidth(message) <= view.width ? message : `${compact} (${hint})`,
	);
}

export function renderMessageLine(
	message: CopyableMessage,
	index: number,
	selected: boolean,
	view: ViewContext,
	preview = compactPreview(message.text, 300),
): string {
	const numberWidth = String(view.total).length;
	const number = `${String(index + 1).padStart(numberWidth)}.`;
	const arrow = selected ? view.theme.fg("accent", "→") : " ";
	const styledNumber = selected
		? view.theme.fg("accent", view.theme.bold(number))
		: view.theme.fg("dim", number);
	const role = styleRoleText(view.theme, message.role, roleLabel(message.role), selected);
	const time = view.theme.fg("muted", formatTime(message.timestamp));
	const separator = view.theme.fg("dim", "·");
	const meta = `${arrow} ${styledNumber} ${role} ${separator} ${time}`;
	const previewWidth = Math.max(0, view.width - visibleWidth(meta) - 2);
	const visiblePreview = truncateToWidth(preview, previewWidth, "…");
	const styledPreview = view.theme.fg(
		"text",
		selected ? view.theme.bold(visiblePreview) : visiblePreview,
	);
	return visiblePreview === "" ? meta : `${meta}  ${styledPreview}`;
}

export function renderPeekLines(
	message: CopyableMessage,
	width: number,
	theme: CopyMessageTheme,
	format: CopyFormat,
	maxLines?: number,
): string[] {
	const contentWidth = Math.max(1, width - 2);
	const limit =
		maxLines === undefined ? MAX_PEEK_LINES : Math.min(MAX_PEEK_LINES, Math.max(0, maxLines));
	let wrapped: string[] = [];
	let complete = false;
	for (let chars = PEEK_WRAP_CHARS; ; chars *= 2) {
		complete = chars >= message.text.length;
		const prefix = { ...message, text: complete ? message.text : message.text.slice(0, chars) };
		const text = safeDisplayText(formatMessageForCopy(prefix, format));
		const styled = theme.fg("text", complete ? text : text.trimEnd());
		wrapped = wrapTextWithAnsi(styled, contentWidth);
		if (complete || wrapped.length >= limit + 2) {
			break;
		}
	}
	const shown = wrapped.slice(0, limit);
	const remaining = wrapped.length - shown.length;
	const kind = format === "metadata" ? "metadata" : "raw";
	const title = theme.fg("dim", `Peek ${kind} ${roleLabel(message.role)} message`);
	const lines = [title, ...shown.map((line) => `  ${line}`)];
	if (!complete) {
		lines.push(theme.fg("dim", "  … more wrapped lines"));
	} else if (remaining > 0) {
		const plural = remaining === 1 ? "line" : "lines";
		lines.push(theme.fg("dim", `  … ${remaining} more wrapped ${plural}`));
	}
	return lines;
}

export function bindingHint(
	keybindings: PickerKeybindings,
	action: "up" | "down" | "confirm" | "cancel",
): string {
	const keys = keybindings.getKeys(`tui.select.${action}`);
	return keys.reduce(
		(shortest, key) => (visibleWidth(key) < visibleWidth(shortest) ? key : shortest),
		keys[0] ?? "unbound",
	);
}

function available(data: string, keybindings: PickerKeybindings): boolean {
	return !bound(data, keybindings);
}

function bound(data: string, keybindings: PickerKeybindings): boolean {
	return (
		keybindings.matches(data, "tui.select.up") ||
		keybindings.matches(data, "tui.select.down") ||
		keybindings.matches(data, "tui.select.pageUp") ||
		keybindings.matches(data, "tui.select.pageDown") ||
		keybindings.matches(data, "tui.select.confirm") ||
		keybindings.matches(data, "tui.select.cancel")
	);
}

function joinHints(hints: Array<string | undefined>): string {
	return hints.filter((hint) => hint !== undefined).join("  ");
}

function optionalHints(
	view: ViewContext,
	allPresentVisible: boolean,
	hasNonDefault: boolean,
	hasOther: boolean,
): Array<string | undefined> {
	const keybindings = view.keybindings;
	const showAllAction = hasNonDefault || !allPresentVisible;
	const all =
		showAllAction && available(ALL_HINT.data, keybindings)
			? `${ALL_HINT.label} ${allPresentVisible ? "chat" : "all"}`
			: undefined;
	const jumps = JUMP_HINTS[view.tuiMode].filter((hint) => available(hint.data, keybindings));
	const jumpHint =
		jumps.length > 0 ? `${jumps.map((hint) => hint.label).join("/")} jump` : undefined;
	const peek = available(PEEK_HINT.data, keybindings) ? `${PEEK_HINT.label} peek` : undefined;
	const filters = FILTER_HINTS.filter((hint) => available(hint.data, keybindings));
	const filterHint =
		filters.length > 0 ? `Ctrl+${filters.map((hint) => hint.label).join("/")} filters` : undefined;
	const other =
		hasOther && available(OTHER_HINT.data, keybindings) ? `${OTHER_HINT.label} other` : undefined;
	const meta = available(META_HINT.data, keybindings) ? `${META_HINT.label} meta` : undefined;
	return [all, filterHint, other, peek, meta, jumpHint];
}

export function helpLines(
	view: ViewContext,
	allPresentVisible: boolean,
	hasNonDefault: boolean,
	hasOther: boolean,
): string[] {
	const up = bindingHint(view.keybindings, "up");
	const down = bindingHint(view.keybindings, "down");
	const confirm = bindingHint(view.keybindings, "confirm");
	const cancel = bindingHint(view.keybindings, "cancel");
	const wide = view.width >= WIDE_LAYOUT_WIDTH;
	const core = wide
		? [`${up} older`, `${down} newer`, `${confirm} copy`, `${cancel} cancel`]
		: [`${up}/${down} nav`, `${confirm} copy`, `${cancel} cancel`];

	const optional = optionalHints(view, allPresentVisible, hasNonDefault, hasOther).filter(
		(hint) => hint !== undefined,
	);
	return wrapHints([...core, ...optional], view.width);
}

function wrapHints(hints: string[], width: number): string[] {
	const lines: string[] = [];
	for (const hint of hints) {
		const candidate = joinHints([lines.at(-1), hint]);
		if (lines.length === 0 || visibleWidth(candidate) > width) {
			lines.push(hint);
		} else {
			lines[lines.length - 1] = candidate;
		}
	}
	return lines;
}

export function renderFooterLine(
	view: ViewContext,
	parts: { position: string; filters: string[]; search: string; format: string },
): string {
	const separator = view.width >= WIDE_LAYOUT_WIDTH ? " · " : " ";
	const left = [view.theme.fg("dim", `(${parts.position})`), ...parts.filters].join(separator);
	const room = Math.max(0, view.width - visibleWidth(left + separator + separator + parts.format));
	return [left, truncateToWidth(parts.search, room, "…"), parts.format].join(separator);
}
