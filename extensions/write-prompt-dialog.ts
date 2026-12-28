import { stripVTControlCharacters } from "node:util";
import {
	type ExtensionCommandContext,
	DynamicBorder,
	keyHint,
	keyText,
	rawKeyHint,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type KeybindingsManager,
	SelectList,
	Spacer,
	stripTerminalSequences,
	Text,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { isSshSession } from "./ssh-env.ts";
import type { WriterPassMeta, WriterRunMeta } from "./write-prompt-writer.ts";

/** Structured preview metadata so narrow terminals shorten model labels before dropping tokens. */
export type PreviewMeta = {
	sessionModel: { provider: string; id: string } | undefined;
	run: WriterRunMeta;
};

function formatApproxK(tokens: number): string {
	const clamped = Math.max(0, tokens);
	if (clamped >= 10_000) {
		return `~${Math.round(clamped / 1000)}k`;
	}
	const tenths = Math.max(0.1, Math.round(clamped / 100) / 10);
	const text = Number.isInteger(tenths) ? String(tenths) : tenths.toFixed(1);
	return `~${text}k`;
}

function sameWriter(left: WriterPassMeta["writer"], right: WriterPassMeta["writer"]): boolean {
	return left.provider === right.provider && left.id === right.id;
}

function modelLabel(
	model: { provider: string; id: string } | undefined,
	includeProvider: boolean,
): string {
	if (model === undefined) {
		return "none";
	}
	return includeProvider ? `${model.provider}/${model.id}` : model.id;
}

function writerLabel(
	passes: readonly WriterPassMeta[],
	includeProvider: boolean,
	includePerPassTokens: boolean,
): { label: string; parts: string[]; split: boolean } {
	const first = passes[0];
	if (first === undefined) {
		return { label: "none", parts: ["none"], split: false };
	}
	const allSame = passes.every((pass) => sameWriter(pass.writer, first.writer));
	if (allSame) {
		const single = modelLabel(first.writer, includeProvider);
		return { label: single, parts: [single], split: false };
	}
	const parts = passes.map((pass) => {
		const name = modelLabel(pass.writer, includeProvider);
		return includePerPassTokens ? `${name} (${formatApproxK(pass.inputTokens)})` : name;
	});
	return { label: parts.join("→"), parts, split: true };
}

function assembleMeta(session: string, writer: string, tokenSuffix: string): string {
	return `[Session: ${session} | Writer: ${writer} | ${tokenSuffix}]`;
}

function clipPlain(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	if (maxChars <= 1) {
		return text.slice(0, Math.max(0, maxChars));
	}
	return `${text.slice(0, maxChars - 1)}…`;
}

function clipPassParts(parts: readonly string[], maxChars: number): string {
	const arrows = Math.max(0, parts.length - 1);
	const budget = maxChars - arrows;
	if (parts.length <= 1 || budget < parts.length * 2) {
		return clipPlain(parts.join("→"), maxChars);
	}
	const baseShare = Math.floor(budget / parts.length);
	let remaining = budget;
	const shares = parts.map((part, index) => {
		const left = parts.length - index;
		const share = Math.min(part.length, Math.max(baseShare, Math.floor(remaining / left)));
		remaining -= share;
		return share;
	});
	return parts.map((part, index) => clipPlain(part, shares[index] ?? baseShare)).join("→");
}

function formatWrappedSplitMeta(
	session: string,
	writerParts: readonly string[],
	tokenSuffix: string,
	maxWidth: number,
): string {
	const sessionChrome = `[Session:  | ${tokenSuffix}]`.length;
	const sessionLine =
		maxWidth - sessionChrome >= 4
			? `[Session: ${clipPlain(session, maxWidth - sessionChrome)} | ${tokenSuffix}]`
			: clipPlain(`[Session: ${session} | ${tokenSuffix}]`, maxWidth);
	const writerChrome = "[Writer: ]".length;
	const writerLine =
		maxWidth - writerChrome >= writerParts.length * 3
			? `[Writer: ${clipPassParts(writerParts, maxWidth - writerChrome)}]`
			: clipPlain(`[Writer: ${writerParts.join("→")}]`, maxWidth);
	return `${sessionLine}\n${writerLine}`;
}

function fitNarrowMeta(
	session: string,
	writerParts: readonly string[],
	tokenSuffix: string,
	maxWidth: number,
): string {
	const writer = writerParts.join("→");
	const chrome = assembleMeta("", "", tokenSuffix).length;
	const available = maxWidth - chrome;
	if (writerParts.length > 1) {
		const minSingleLine =
			Math.min(session.length, 8) + writerParts.length * 8 + (writerParts.length - 1);
		if (available < minSingleLine) {
			return formatWrappedSplitMeta(session, writerParts, tokenSuffix, maxWidth);
		}
	}
	if (available < 8) {
		return clipPlain(assembleMeta(session, writer, tokenSuffix), maxWidth);
	}
	const half = Math.floor(available / 2);
	let sessionShare = Math.min(session.length, half);
	const writerShare = Math.min(writer.length, available - sessionShare);
	sessionShare = Math.min(session.length, available - writerShare);
	const shortSession = clipPlain(session, Math.max(4, sessionShare));
	const shortWriter =
		writerParts.length > 1
			? clipPassParts(writerParts, Math.max(4, writerShare))
			: clipPlain(writer, Math.max(4, writerShare));
	return assembleMeta(shortSession, shortWriter, tokenSuffix);
}

/**
 * Formats the compact TUI preview metadata line. When `maxWidth` is given, drops
 * provider prefixes first and shortens model fields separately (wrapping split-pass
 * writers to two lines on narrow terminals) so every model label and the token count
 * remain visible at 80 columns and narrower splits.
 */
export function formatPreviewMeta(
	sessionModel: { provider: string; id: string } | undefined,
	run: WriterRunMeta | undefined,
	maxWidth?: number,
): string | undefined {
	if (run === undefined || run.passes.length === 0) {
		return undefined;
	}
	const totalTokens = run.passes.reduce((sum, pass) => sum + pass.inputTokens, 0);
	const fullWriter = writerLabel(run.passes, true, true);
	const tokenSuffix = fullWriter.split
		? `${formatApproxK(totalTokens)} tok total`
		: `${formatApproxK(totalTokens)} tok`;
	const full = assembleMeta(modelLabel(sessionModel, true), fullWriter.label, tokenSuffix);
	if (maxWidth === undefined || full.length <= maxWidth) {
		return full;
	}
	const compactSession = modelLabel(sessionModel, false);
	const compactWithCounts = assembleMeta(
		compactSession,
		writerLabel(run.passes, false, true).label,
		tokenSuffix,
	);
	if (compactWithCounts.length <= maxWidth) {
		return compactWithCounts;
	}
	const compactWriter = writerLabel(run.passes, false, false);
	const compact = assembleMeta(compactSession, compactWriter.label, tokenSuffix);
	if (compact.length <= maxWidth) {
		return compact;
	}
	return fitNarrowMeta(compactSession, compactWriter.parts, tokenSuffix, maxWidth);
}

/** One-line scroll position indicator, truncated so it can never wrap. */
const positionIndicator = (above: number, below: number, scrollHint: string): string =>
	[
		above > 0 ? `↑ ${above} line${above === 1 ? "" : "s"} above` : "",
		below > 0 ? `↓ ${below} line${below === 1 ? "" : "s"} below` : "",
		scrollHint,
	]
		.filter(Boolean)
		.join(" · ");

/** A cancelled dialog result. */
const cancelled = (): string | undefined => undefined;

/** Inputs for one draft dialog run. */
type DialogOptions = {
	draft: string;
	actions: readonly string[];
	done: (result: string | undefined) => void;
	meta?: PreviewMeta | undefined;
};

/** The writer's draft dialog: full draft text in a scrolling viewport plus the action list. */
class DraftDialog implements Component {
	readonly capturesViewportInput = true;
	private readonly topBorder: DynamicBorder;
	private readonly draftText: Text;
	private readonly scrollHint: Text;
	private readonly previewMeta: PreviewMeta | undefined;
	private readonly metaText: Text | undefined;
	private readonly warningText: Text | undefined;
	private readonly spacer: Spacer;
	private readonly list: SelectList;
	private readonly hints: Text;
	private readonly bottomBorder: DynamicBorder;
	private readonly children: Component[];
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly scrollKeysHint: string;
	private readonly keybindings: KeybindingsManager;
	private scrollTop = 0;
	private viewportLines = 1;
	private maxScroll = 0;
	private listTop = 0;
	private listHeight = 0;

	// The dialog renders inside the TUI's editor dock slot below the chat
	// transcript (minimum one line) and the footer (two lines built-in,
	// up to about four with extension statuses). The slot height is not
	// queryable, so the budget reserves for those dock-mates; if a footer
	// ever exceeds the reserve, the bottom border is the first line lost.
	private static readonly DOCK_RESERVE = 5;

	constructor(tui: TUI, theme: Theme, keybindings: KeybindingsManager, options: DialogOptions) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.topBorder = new DynamicBorder((s) => theme.fg("border", s));
		this.bottomBorder = new DynamicBorder((s) => theme.fg("border", s));
		this.draftText = new Text(
			theme.fg("text", stripTerminalSequences(stripVTControlCharacters(options.draft))),
			1,
			0,
		);
		this.scrollHint = new Text(theme.fg("muted", ""), 1, 0);
		this.previewMeta =
			options.meta !== undefined && options.meta.run.passes.length > 0 ? options.meta : undefined;
		this.metaText = this.previewMeta !== undefined ? new Text("", 1, 0) : undefined;
		const warning = options.meta?.run.warning;
		this.warningText =
			warning !== undefined && warning !== ""
				? new Text(theme.fg("warning", warning), 1, 0)
				: undefined;
		this.spacer = new Spacer(1);
		this.list = new SelectList(
			options.actions.map((value) => ({ value, label: value })),
			options.actions.length,
			{
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("muted", text),
				noMatch: (text) => theme.fg("muted", text),
			},
		);
		this.list.onSelect = (item) => options.done(item.value);
		this.list.onCancel = () => options.done(cancelled());
		const pairedHint = (
			description: string,
			first: Parameters<typeof keyText>[0],
			second: Parameters<typeof keyText>[0],
		) => {
			const keys = [keyText(first), keyText(second)].filter(Boolean).join("/");
			return keys.length > 0 ? rawKeyHint(keys, description) : "";
		};
		this.scrollKeysHint = pairedHint("scroll", "tui.select.pageUp", "tui.select.pageDown");
		this.hints = new Text(
			[
				pairedHint("navigate", "tui.select.up", "tui.select.down"),
				keybindings.getKeys("tui.select.confirm").length > 0
					? keyHint("tui.select.confirm", "select")
					: "",
				keybindings.getKeys("tui.select.cancel").length > 0
					? keyHint("tui.select.cancel", "cancel")
					: "",
			]
				.filter(Boolean)
				.join("  "),
			1,
			0,
		);
		this.children = [
			this.topBorder,
			...(this.warningText === undefined ? [] : [this.warningText]),
			this.draftText,
			this.scrollHint,
			...(this.metaText === undefined ? [] : [this.metaText]),
			this.spacer,
			this.list,
			this.hints,
			this.bottomBorder,
		];
	}

	render(width: number): string[] {
		const rows = Number.isFinite(this.tui.terminal.rows)
			? this.tui.terminal.rows
			: Number.POSITIVE_INFINITY;
		const top = this.topBorder.render(width);
		const warning = this.warningText?.render(width) ?? [];
		const meta = this.renderMeta(width);
		const spacer = this.spacer.render(width);
		const actions = this.list.render(width);
		const hints = this.hints.render(width);
		const bottom = this.bottomBorder.render(width);
		const chromeHeight =
			top.length +
			warning.length +
			meta.length +
			2 * spacer.length +
			actions.length +
			hints.length +
			bottom.length;
		const draft = this.renderDraft(width, rows - chromeHeight - DraftDialog.DOCK_RESERVE);
		this.listTop = top.length + warning.length + draft.length + meta.length + spacer.length;
		this.listHeight = actions.length;
		return [
			...top,
			...warning,
			...draft,
			...meta,
			...spacer,
			...actions,
			...spacer,
			...hints,
			...bottom,
		];
	}

	private renderMeta(width: number): readonly string[] {
		if (this.metaText === undefined || this.previewMeta === undefined) {
			return [];
		}
		const maxWidth = Math.max(1, width - 2);
		const formatted = formatPreviewMeta(
			this.previewMeta.sessionModel,
			this.previewMeta.run,
			maxWidth,
		);
		if (formatted === undefined) {
			return [];
		}
		const sanitized = stripTerminalSequences(stripVTControlCharacters(formatted));
		const lines = sanitized.split("\n").map((line) => truncateToWidth(line, maxWidth, "…"));
		this.metaText.setText(this.theme.fg("muted", lines.join("\n")));
		return this.metaText.render(width);
	}

	private renderDraft(width: number, free: number): readonly string[] {
		const content = this.draftText.render(width);
		if (content.length <= free) {
			this.viewportLines = content.length;
			this.maxScroll = 0;
			this.scrollTop = 0;
			return content;
		}
		// One line of the free budget goes to the position indicator.
		this.viewportLines = Math.max(1, free - 1);
		this.maxScroll = Math.max(0, content.length - this.viewportLines);
		this.scrollTop = Math.min(this.scrollTop, this.maxScroll);
		this.scrollHint.setText(
			this.theme.fg(
				"muted",
				truncateToWidth(
					positionIndicator(this.scrollTop, this.maxScroll - this.scrollTop, this.scrollKeysHint),
					Math.max(1, width - 2),
					"",
				),
			),
		);
		return [
			...content.slice(this.scrollTop, this.scrollTop + this.viewportLines),
			...this.scrollHint.render(width),
		];
	}

	invalidate(): void {
		for (const child of this.children) {
			child.invalidate();
		}
	}

	handleInput(data: string): void {
		const kb = this.keybindings;
		if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollPage(-1);
			return;
		}
		if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollPage(1);
			return;
		}
		this.list.handleInput(data);
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const listY = event.y - this.listTop;
		if (listY >= 0 && listY < this.listHeight) {
			const result = this.list.handleMouse({ ...event, y: listY, height: this.listHeight });
			return result ?? (event.type === "wheel" ? { handled: true, render: false } : undefined);
		}
		if (event.type === "wheel") {
			return { handled: true, render: this.scrollBy(event.wheelDelta ?? 0) };
		}
		return undefined;
	}

	private scrollPage(direction: 1 | -1): void {
		this.scrollBy(direction * this.viewportLines);
		this.tui.requestRender();
	}

	private scrollBy(lines: number): boolean {
		const next = Math.max(0, Math.min(this.maxScroll, this.scrollTop + lines));
		const changed = next !== this.scrollTop;
		this.scrollTop = next;
		return changed;
	}
}

export function copyNotice(
	item: "prompt" | "answer",
	mode: ExtensionCommandContext["mode"],
	env: NodeJS.ProcessEnv,
): { message: string; type: "info" | "warning" } {
	if (mode === "rpc") {
		return {
			message: `Copy requested for ${item}; RPC mode cannot verify clipboard delivery. Paste to verify.`,
			type: "warning",
		};
	}
	if (isSshSession(env)) {
		return {
			message: `Copy requested for ${item}; SSH session cannot verify local clipboard delivery. Paste to verify.`,
			type: "warning",
		};
	}
	if (mode !== "tui") {
		return {
			message: `Copy requested for ${item}; non-interactive mode cannot verify clipboard delivery. Paste to verify.`,
			type: "warning",
		};
	}
	return { message: `Copied ${item}`, type: "info" };
}

/** Shows the draft with its action menu, scrollable in the TUI and plain in RPC mode. */
export function pickAction(
	ctx: ExtensionCommandContext,
	draft: string,
	actions: readonly string[],
	meta?: PreviewMeta,
): Promise<string | undefined> {
	if (ctx.mode !== "tui") {
		return ctx.ui.select(draft, [...actions]);
	}
	// The dialog must stay fully readable in small terminals: the draft is
	// clipped to the viewport and scrolls independently of the action list.
	return ctx.ui.custom<string | undefined>(
		(
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: string | undefined) => void,
		) => new DraftDialog(tui, theme, keybindings, { draft, actions, done, meta }),
	);
}
