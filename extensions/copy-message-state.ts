import {
	decodePrintableKey,
	matchesKey,
	truncateToWidth,
	type TuiMode,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
	ALL_MESSAGE_VISIBILITY,
	type CopyableMessage,
	type CopyFormat,
	DEFAULT_MESSAGE_VISIBILITY,
	filteredMessages,
	formatMessageForCopy,
	messageBucket,
	type MessageVisibility,
} from "./copy-message-content.ts";
import { compactPreview, isPrintableSearchInput, splitGraphemes } from "./copy-message-display.ts";
import {
	type CopyMessageTheme,
	filterLabel,
	helpLines,
	hotkeyHint,
	MAX_VISIBLE_MESSAGES,
	type PickerKeybindings,
	renderEmptyListLine,
	renderFooterLine,
	renderMessageLine,
	renderPeekLines,
	renderTitleLine,
	type ViewContext,
} from "./copy-message-view.ts";

export type PickerInputResult = "copy" | "cancel" | "render" | "none";

type RuleResult = PickerInputResult | undefined;

/** Pi's built-in footer uses two rows plus one for extension statuses. */
const PI_FOOTER_ROWS = 3;
const MAX_PEEK_LINES = 16;

function visibleCountFor(finiteRows: number | undefined, fixedRows: number): number {
	return finiteRows === undefined
		? MAX_VISIBLE_MESSAGES
		: Math.max(1, Math.min(MAX_VISIBLE_MESSAGES, finiteRows - PI_FOOTER_ROWS - fixedRows));
}

function step(action: (typeof SELECT_ACTIONS)[number]): number {
	return action.startsWith("page") ? MAX_VISIBLE_MESSAGES : 1;
}

function backwards(action: (typeof SELECT_ACTIONS)[number]): boolean {
	return action === "up" || action === "pageUp";
}

type FilterField = keyof MessageVisibility;
type MatchKey = Parameters<typeof matchesKey>[1];

const FILTER_KEYS: ReadonlyArray<readonly [key: MatchKey, field: FilterField]> = [
	["ctrl+t", "showTools"],
	["ctrl+a", "showAssistant"],
	["ctrl+u", "showUser"],
	["alt+c", "showOther"],
];

const SELECT_ACTIONS = ["up", "down", "pageUp", "pageDown"] as const;

export class CopyMessagePickerState {
	visibility: MessageVisibility;
	search = "";
	visibleMessages: CopyableMessage[];
	selectedIndex: number;
	format: CopyFormat;
	peek = false;
	private searchAnchor: CopyableMessage | undefined;
	private readonly messages: CopyableMessage[];
	private readonly previews = new Map<CopyableMessage, string>();
	private readonly buckets = new Set<FilterField>();
	private matchingMessages: CopyableMessage[];
	private firstVisibleIndex = 0;
	private visibleCount = MAX_VISIBLE_MESSAGES;
	private pressedIndex: number | "outside" | undefined;
	private pressedTitleToggle = false;
	private titleToggle: { startX: number; endX: number } | undefined;

	constructor(messages: CopyableMessage[], initialFormat: CopyFormat = "raw", includeAll = false) {
		this.messages = messages;
		for (const message of messages) {
			const bucket = messageBucket(message);
			if (bucket !== undefined) {
				this.buckets.add(bucket);
			}
		}
		this.matchingMessages = messages;
		this.visibility = { ...(includeAll ? ALL_MESSAGE_VISIBILITY : DEFAULT_MESSAGE_VISIBILITY) };
		this.format = initialFormat;
		this.visibleMessages = filteredMessages(messages, this.visibility);
		this.selectedIndex = Math.max(0, this.visibleMessages.length - 1);
	}

	selectedMessage(): CopyableMessage | undefined {
		return this.visibleMessages[this.selectedIndex];
	}

	selectedCopyText(): string | undefined {
		const selected = this.selectedMessage();
		return selected === undefined ? undefined : formatMessageForCopy(selected, this.format);
	}

	render(
		width: number,
		theme: CopyMessageTheme,
		keybindings: PickerKeybindings,
		tuiMode: TuiMode = "regular",
		rows?: number,
	): string[] {
		const view: ViewContext = {
			width,
			theme,
			keybindings,
			tuiMode,
			total: this.visibleMessages.length,
		};
		const allPresentVisible = this.allPresentVisible();
		const hiddenMatches = this.matchingMessages.length - view.total;
		const title = renderTitleLine(
			view,
			this.hasNonDefaultMessages() || !allPresentVisible
				? { allPresentVisible, hiddenMatches, searching: this.search !== "" }
				: undefined,
		);
		this.titleToggle = title.toggle;
		const help = helpLines(
			view,
			allPresentVisible,
			this.hasNonDefaultMessages(),
			this.hasOtherMessages(),
		);
		const selected = this.selectedMessage();
		const peekOpen = this.peek && selected !== undefined;
		const finiteRows = rows !== undefined && Number.isFinite(rows) ? rows : undefined;
		let peekOutput: string[] | undefined;
		let blankBeforePeek = true;
		let blankBeforeHelp = true;
		let trailingBlank = true;
		if (peekOpen) {
			const fullPeek = renderPeekLines(selected, width, theme, this.format);
			if (finiteRows !== undefined) {
				const planned = this.fitPeek(fullPeek, theme, help.length, finiteRows);
				peekOutput = planned.output;
				blankBeforePeek = planned.blanks >= 1;
				blankBeforeHelp = planned.blanks >= 2;
				trailingBlank = planned.blanks >= 3;
			} else {
				peekOutput = fullPeek;
				this.visibleCount = MAX_VISIBLE_MESSAGES;
			}
		} else {
			this.visibleCount = visibleCountFor(finiteRows, 5 + help.length);
		}
		const lines = [title.line, "", ...this.listLines(view, hiddenMatches)];
		// Pi bottom-aligns custom components. Keep a second click on the title, not a new list row.
		const listHeight = Math.min(this.matchingMessages.length, this.visibleCount);
		while (lines.length < 2 + listHeight) {
			lines.push("");
		}
		if (peekOutput !== undefined) {
			if (blankBeforePeek) {
				lines.push("");
			}
			lines.push(...peekOutput);
		}
		lines.push(
			renderFooterLine(view, {
				position: this.positionLabel(),
				filters: this.filterLabels(view),
				search: this.searchState(view),
				format: this.formatState(theme),
			}),
		);
		if (blankBeforeHelp) {
			lines.push("");
		}
		lines.push(...help.map((line) => hotkeyHint(theme, line)));
		if (trailingBlank) {
			lines.push("");
		}
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	private fitPeek(
		full: string[],
		theme: CopyMessageTheme,
		helpRows: number,
		rows: number,
	): { output: string[]; blanks: number } {
		const budget = rows - PI_FOOTER_ROWS;
		const hasTrailer = full.length > MAX_PEEK_LINES + 1;
		const body = hasTrailer ? full.slice(1, -1) : full.slice(1);
		const minSpare = budget - 4 - helpRows;
		const idealPeek = !hasTrailer && body.length <= 3 ? 1 + body.length : 5;
		const blanks = minSpare >= idealPeek ? Math.min(3, minSpare - idealPeek) : 0;
		const floor = minSpare >= idealPeek ? 3 : Math.max(0, minSpare - 2);
		const floorPeekHeight = !hasTrailer && body.length <= floor ? 1 + body.length : floor + 2;
		const base = 3 + helpRows + blanks;
		this.visibleCount = Math.max(
			1,
			Math.min(MAX_VISIBLE_MESSAGES, budget - base - floorPeekHeight),
		);
		const listHeight = Math.min(this.matchingMessages.length, this.visibleCount);
		const leftover = budget - base - listHeight;
		const contentLimit =
			!hasTrailer && 1 + body.length <= leftover ? body.length : Math.max(floor, leftover - 2);
		if (contentLimit >= body.length) {
			return { output: full, blanks };
		}
		const hidden = body.length - contentLimit;
		const trailer = hasTrailer
			? theme.fg("dim", "  … more wrapped lines")
			: theme.fg("dim", `  … ${hidden} more wrapped ${hidden === 1 ? "line" : "lines"}`);
		return { output: [full[0] ?? "", ...body.slice(0, contentLimit), trailer], blanks };
	}

	handleInput(data: string, keybindings: PickerKeybindings): PickerInputResult {
		return (
			this.pastedText(data) ??
			this.configuredActions(data, keybindings) ??
			this.filterShortcut(data) ??
			this.searchEditing(data) ??
			this.jumpKeys(data) ??
			"none"
		);
	}

	handleMouse(event: TuiMouseEvent): PickerInputResult {
		if (event.type === "wheel" && event.wheelDelta !== undefined && event.wheelDelta !== 0) {
			this.move(1, event.wheelDelta < 0 ? -1 : 1);
			return "render";
		}
		if (event.type === "press") {
			return this.handlePressMouse(event);
		}
		if (event.type === "click") {
			return this.handleClickMouse(event);
		}
		return "none";
	}

	private handlePressMouse(event: TuiMouseEvent): PickerInputResult {
		this.pressedTitleToggle = this.onTitleToggle(event);
		this.pressedIndex = this.clickedIndex(event);
		if (this.pressedTitleToggle) {
			return "render";
		}
		if (this.pressedIndex === undefined) {
			// A press outside the list is distinct from a click delivered without a press.
			this.pressedIndex = "outside";
			return "none";
		}
		this.selectedIndex = this.pressedIndex;
		return "render";
	}

	private handleClickMouse(event: TuiMouseEvent): PickerInputResult {
		const pressedTitleToggle = this.pressedTitleToggle;
		const target = this.pressedIndex;
		this.clearPress();
		if (pressedTitleToggle && this.onTitleToggle(event)) {
			this.toggleAll();
			return "render";
		}
		if (pressedTitleToggle || target === "outside" || event.button !== "left") {
			return "none";
		}
		// Pi clicks stay on the same terminal cell, but a resized peek can shift even the title under it.
		const index = target ?? this.clickedIndex(event);
		if (index === undefined) {
			return "none";
		}
		this.selectedIndex = index;
		return "copy";
	}

	private onTitleToggle(event: TuiMouseEvent): boolean {
		return (
			event.button === "left" &&
			event.y === 0 &&
			this.titleToggle !== undefined &&
			event.x >= this.titleToggle.startX &&
			event.x < this.titleToggle.endX
		);
	}

	private clearPress(): void {
		this.pressedIndex = undefined;
		this.pressedTitleToggle = false;
	}

	/** Rows below the title and spacer address the visible window; rows outside it select nothing. */
	private clickedIndex(event: TuiMouseEvent): number | undefined {
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) {
			return undefined;
		}
		const row = event.y - 2;
		if (row < 0 || row >= this.visibleCount) {
			return undefined;
		}
		const index = this.firstVisibleIndex + row;
		return index < this.visibleMessages.length ? index : undefined;
	}

	private pastedText(data: string): RuleResult {
		if (!data.startsWith("\x1b[200~") || !data.endsWith("\x1b[201~")) {
			return undefined;
		}
		const text = data.slice(6, -6).replace(/\s+/gu, " ");
		if (!isPrintableSearchInput(text)) {
			return "none";
		}
		this.setSearch(this.search + text);
		return "render";
	}

	private configuredActions(data: string, keybindings: PickerKeybindings): RuleResult {
		for (const action of SELECT_ACTIONS) {
			if (keybindings.matches(data, `tui.select.${action}`)) {
				this.move(step(action), backwards(action) ? -1 : 1);
				return "render";
			}
		}
		if (keybindings.matches(data, "tui.select.confirm")) {
			return this.visibleMessages.length > 0 ? "copy" : "none";
		}
		if (keybindings.matches(data, "tui.select.cancel")) {
			return "cancel";
		}
		return undefined;
	}

	private filterShortcut(data: string): RuleResult {
		if (matchesKey(data, "alt+a")) {
			this.toggleAll();
			return "render";
		}
		for (const [key, field] of FILTER_KEYS) {
			if (matchesKey(data, key)) {
				this.visibility[field] = !this.visibility[field];
				this.refreshMessages();
				return "render";
			}
		}
		if (matchesKey(data, "alt+m")) {
			this.format = this.format === "metadata" ? "raw" : "metadata";
			return "render";
		}
		if (matchesKey(data, "tab")) {
			this.peek = !this.peek;
			return "render";
		}
		return undefined;
	}

	private searchEditing(data: string): RuleResult {
		if (matchesKey(data, "backspace") || matchesKey(data, "shift+backspace") || data === "\x7f") {
			this.setSearch(splitGraphemes(this.search).slice(0, -1).join(""));
			return "render";
		}
		const printable = decodePrintableKey(data) ?? data;
		if (isPrintableSearchInput(printable)) {
			this.setSearch(this.search + printable);
			return "render";
		}
		return undefined;
	}

	private jumpKeys(data: string): RuleResult {
		if (matchesKey(data, "ctrl+pageUp")) {
			this.move(MAX_VISIBLE_MESSAGES, -1);
			return "render";
		}
		if (matchesKey(data, "ctrl+pageDown")) {
			this.move(MAX_VISIBLE_MESSAGES, 1);
			return "render";
		}
		if (matchesKey(data, "ctrl+home") || matchesKey(data, "home")) {
			this.jumpToTop();
			return "render";
		}
		if (matchesKey(data, "ctrl+end") || matchesKey(data, "end")) {
			this.jumpToBottom();
			return "render";
		}
		return undefined;
	}

	private listLines(view: ViewContext, hiddenMatches: number): string[] {
		const maxVisible = Math.min(this.visibleMessages.length, this.visibleCount);
		const start = this.windowStart(maxVisible);
		this.firstVisibleIndex = start;
		if (maxVisible === 0) {
			return [renderEmptyListLine(view, this.search !== "", hiddenMatches, this.visibility)];
		}
		const lines: string[] = [];
		for (let i = start; i < start + maxVisible; i++) {
			const message = this.visibleMessages[i];
			if (message !== undefined) {
				lines.push(
					renderMessageLine(
						message,
						i,
						i === this.selectedIndex,
						view,
						this.messagePreview(message),
					),
				);
			}
		}
		return lines;
	}

	private messagePreview(message: CopyableMessage): string {
		const cached = this.previews.get(message);
		if (cached !== undefined) {
			return cached;
		}
		const preview = compactPreview(message.text, 300);
		this.previews.set(message, preview);
		return preview;
	}

	windowStart(maxVisible: number): number {
		if (maxVisible === 0) {
			return 0;
		}
		const maxStart = Math.max(0, this.visibleMessages.length - maxVisible);
		const current = Math.max(0, Math.min(this.firstVisibleIndex, maxStart));
		if (this.selectedIndex < current) {
			return this.selectedIndex;
		}
		if (this.selectedIndex >= current + maxVisible) {
			return Math.min(maxStart, this.selectedIndex - maxVisible + 1);
		}
		return current;
	}

	private filterLabels(view: ViewContext): string[] {
		const labels = [
			filterLabel(view, "user", this.visibility.showUser, "warning"),
			filterLabel(view, "assistant", this.visibility.showAssistant, "accent"),
			filterLabel(view, "tools", this.visibility.showTools, "muted"),
		];
		if (this.hasOtherMessages()) {
			labels.push(filterLabel(view, "other", this.visibility.showOther, "muted"));
		}
		return labels;
	}

	private searchState(view: ViewContext): string {
		return this.search === ""
			? view.theme.fg("dim", "filter")
			: view.theme.fg("accent", `“${this.search}”`);
	}

	private formatState(theme: CopyMessageTheme): string {
		const metadata = this.format === "metadata";
		return theme.fg(metadata ? "accent" : "dim", metadata ? "meta" : "raw");
	}

	positionLabel(): string {
		return this.visibleMessages.length === 0
			? "0/0"
			: `${this.selectedIndex + 1}/${this.visibleMessages.length}`;
	}

	hasOtherMessages(): boolean {
		return this.buckets.has("showOther");
	}

	hasNonDefaultMessages(): boolean {
		return this.buckets.has("showTools") || this.hasOtherMessages();
	}

	private allPresentVisible(): boolean {
		return [...this.buckets].every((field) => this.visibility[field]);
	}

	toggleAll(): void {
		this.visibility = {
			...(this.allPresentVisible() ? DEFAULT_MESSAGE_VISIBILITY : ALL_MESSAGE_VISIBILITY),
		};
		this.refreshMessages();
	}

	private refreshMessages(preferred = this.selectedMessage()): void {
		this.clearPress();
		const row = this.selectedIndex - this.windowStart(this.visibleCount);
		this.visibleMessages = filteredMessages(this.matchingMessages, this.visibility);
		this.selectedIndex = this.nearestIndex(preferred);
		const maxStart = Math.max(0, this.visibleMessages.length - this.visibleCount);
		this.firstVisibleIndex = Math.max(0, Math.min(this.selectedIndex - row, maxStart));
	}

	private nearestIndex(preferred: CopyableMessage | undefined): number {
		// Walk the chronological subsequence up to the selection, even if it just disappeared.
		let index = -1;
		for (const message of this.matchingMessages) {
			if (this.visibleMessages[index + 1] === message) {
				index++;
			}
			if (message === preferred) {
				break;
			}
		}
		return Math.max(0, index);
	}

	private setSearch(nextSearch: string): void {
		if (this.search === "" && nextSearch !== "") {
			this.searchAnchor = this.selectedMessage();
		}
		this.search = nextSearch;
		if (this.search === "") {
			this.matchingMessages = this.messages;
			this.refreshMessages(this.searchAnchor);
			this.searchAnchor = undefined;
			return;
		}
		this.matchingMessages = filteredMessages(this.messages, ALL_MESSAGE_VISIBILITY, this.search);
		this.refreshMessages();
	}

	private move(rows: number, direction: 1 | -1): void {
		this.clearPress();
		if (this.visibleMessages.length === 0) {
			return;
		}
		this.selectedIndex = Math.max(
			0,
			Math.min(this.visibleMessages.length - 1, this.selectedIndex + rows * direction),
		);
	}

	private jumpToTop(): void {
		this.clearPress();
		if (this.visibleMessages.length === 0) {
			return;
		}
		this.selectedIndex = 0;
	}

	private jumpToBottom(): void {
		this.clearPress();
		if (this.visibleMessages.length === 0) {
			return;
		}
		this.selectedIndex = this.visibleMessages.length - 1;
	}
}
