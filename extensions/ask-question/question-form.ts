/** Full-screen question form component with paging and cooperative answers. */

import {
	keyText as piKeyText,
	type KeybindingsManager as AppKeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	Key,
	matchesKey,
	type Component,
	type Editor,
	type Focusable,
	type Keybinding,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { AnswerSheet, type Presentation, type QuestionMode } from "./form-answers.ts";
import {
	buildFormPage,
	ContextReader,
	createPromptEditor,
	reserveWidgetRows,
	type FormTheme,
	type FormView,
	type FormWidgetUi,
} from "./form-page.ts";
import { FormScrolls } from "./form-scrolls.ts";
import { clean, handoffAnswer, uniqueOptionLabel } from "./normalize.ts";
import { PromptChannel, type ChannelHost } from "./prompt-channel.ts";
import type { ValidatedRemoteAnswer } from "./remote-answers.ts";
import type { QuestionObserver, QuestionPi } from "./question-observer.ts";
import {
	CUSTOM_OPTION,
	type Answer,
	type NormalizedQuestion,
	type QuestionResult,
	type QuestionTimeout,
} from "./types.ts";

/** Keybinding matcher subset used by the question form. */
export type FormKeys = Pick<AppKeybindingsManager, "matches">;

/** Wiring the form needs from the registering ask flow. */
export type QuestionFormDeps = {
	presentation: Presentation;
	questions: NormalizedQuestion[];
	promptId: string;
	ui: FormWidgetUi;
	pi: QuestionPi;
	observer: QuestionObserver;
	timeout: QuestionTimeout;
	signal: AbortSignal | undefined;
	onDone: (result: QuestionResult) => void;
};

/** The interactive question form shown by ui.custom in TUI mode. */
export class QuestionForm implements Component, Focusable, FormView, ChannelHost {
	private readonly deps: QuestionFormDeps;
	private readonly tui: TUI;
	readonly theme: FormTheme;
	private readonly keys: FormKeys;
	readonly capturesViewportInput = true;
	private readonly sheet: AnswerSheet;
	private readonly scrolls = new FormScrolls();
	private readonly context = new ContextReader();
	private readonly editor: Editor;
	readonly submitTab: number;
	readonly showTabs: boolean;
	private readonly widgetKey: string;
	private readonly unsubscribeInput: () => void;
	private readonly unsubscribeShutdown: () => void;
	private readonly channel: PromptChannel | undefined;
	private readonly optionAt = new Map<number, number>();
	private pressedOption: { question: NormalizedQuestion; index: number } | undefined;
	readonly abort = (): void => this.finish(true);

	tab = 0;
	option = 0;
	editing = false;
	finished = false;

	private overlayHandle: OverlayHandle | undefined;
	private reservedRows = 0;
	private cachedWidth: number | undefined;
	private cachedHeight: number | undefined;
	private cachedWorking = false;
	private cachedLines: string[] | undefined;

	constructor(deps: QuestionFormDeps, tui: TUI, theme: FormTheme, keys: FormKeys) {
		this.deps = deps;
		this.tui = tui;
		this.theme = theme;
		this.keys = keys;
		this.submitTab = deps.questions.length;
		this.showTabs =
			deps.questions.length > 1 || deps.questions.some((question) => question.multiSelect);
		this.widgetKey = `ask-question.${deps.promptId}`;
		this.editor = createPromptEditor(tui, theme);
		const draft = deps.presentation.mode === "steer" ? deps.presentation.draft : undefined;
		if (draft === undefined) {
			this.sheet = new AnswerSheet();
		} else {
			this.sheet = draft.sheet;
			this.tab = draft.tab;
			this.option = draft.option;
			this.editing = draft.text !== undefined;
			this.editor.setText(draft.text ?? "");
		}
		this.editor.onSubmit = (value) => {
			this.submitCustomAnswer(value);
		};

		reserveWidgetRows(deps.ui, this.widgetKey, () => this.reservedRows);

		this.unsubscribeInput = tui.addInputListener((data) => {
			if (this.postpone(data)) {
				return { consume: true };
			}
			if (
				matchesKey(data, Key.ctrl("o")) &&
				(this.context.reading || this.overlayHandle?.isFocused() === true)
			) {
				this.markInteraction();
				this.toggleContext();
				return { consume: true };
			}
			if (this.context.reading) {
				// Honor a separately bound tool-output action without letting typing steer.
				if (this.keys.matches(data, "app.tools.expand")) {
					this.markInteraction();
					return;
				}
				if (this.keys.matches(data, "tui.select.cancel")) {
					this.markInteraction();
					this.toggleContext();
				}
				return { consume: true };
			}
			return;
		});
		// A manual step must be confirmed by the user in the active UI, never by the answer bus.
		this.channel =
			deps.presentation.mode === "handoff"
				? undefined
				: new PromptChannel(
						{
							pi: deps.pi,
							observer: deps.observer,
							timeout: deps.timeout,
							signal: deps.signal,
							promptId: deps.promptId,
						},
						this,
					);
		this.unsubscribeShutdown = deps.pi.on("session_shutdown", this.abort);

		deps.signal?.addEventListener("abort", this.abort, { once: true });
		if (deps.signal?.aborted === true) {
			this.finish(true);
		} else {
			this.syncReservedRows();
		}
	}

	get focused(): boolean {
		return this.editor.focused;
	}

	set focused(value: boolean) {
		if (this.editor.focused === value) {
			return;
		}
		this.editor.focused = value;
		this.cachedLines = undefined;
		this.tui.requestRender();
	}

	get questions(): NormalizedQuestion[] {
		return this.deps.questions;
	}

	get answers(): Map<string, Answer> {
		return this.sheet.answers;
	}

	get customAnswers(): Map<string, string> {
		return this.sheet.custom;
	}

	get timeoutActive(): boolean {
		return this.deps.timeout.active;
	}

	get mode(): QuestionMode {
		return this.deps.presentation.mode;
	}

	get working(): boolean {
		const view = this.deps.presentation;
		return view.mode === "steer" && !view.isIdle();
	}

	get laterKey(): string | undefined {
		const view = this.deps.presentation;
		return view.mode === "steer" ? view.laterKey : undefined;
	}

	private postpone(data: string): boolean {
		const view = this.deps.presentation;
		if (view.mode !== "steer" || view.laterKey === undefined || !matchesKey(data, view.laterKey)) {
			return false;
		}
		if (this.context.reading || this.overlayHandle?.isFocused() === true) {
			view.later();
			return true;
		}
		return false;
	}

	invalidate(): void {
		this.cachedLines = undefined;
	}

	dispose(): void {
		this.finish(true);
	}

	/** Release subscriptions and widget state without completing the prompt. */
	release(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		if (this.deps.presentation.mode === "steer" && this.deps.signal?.aborted === true) {
			this.deps.presentation.saveDraft({
				sheet: this.sheet,
				tab: this.tab,
				option: this.option,
				...(this.editing ? { text: this.editor.getExpandedText() } : {}),
			});
		}
		this.deps.signal?.removeEventListener("abort", this.abort);
		this.channel?.release();
		this.unsubscribeShutdown();
		this.unsubscribeInput();
		try {
			this.deps.ui.setWidget(this.widgetKey, undefined);
		} catch {
			// Teardown after cancelPendingUI() may invalidate the captured UI proxy.
		}
	}

	attachOverlay(handle: OverlayHandle): void {
		this.overlayHandle = handle;
		this.channel?.announce();
	}

	finish(cancelled: boolean): void {
		if (this.finished) {
			return;
		}
		if (this.context.reading) {
			this.overlayHandle?.focus();
		}
		this.release();
		this.deps.onDone({ answers: this.sheet.ordered(this.deps.questions), cancelled });
	}

	current(): NormalizedQuestion | undefined {
		return this.deps.questions[this.tab];
	}

	customOption(): string {
		return uniqueOptionLabel(CUSTOM_OPTION, this.current()?.options ?? []);
	}

	choices(): string[] {
		if (this.mode === "handoff") {
			return this.current()?.options ?? [];
		}
		return [...(this.current()?.options ?? []), this.customOption()];
	}

	allAnswered(): boolean {
		return this.deps.questions.every((question) => this.sheet.has(question.id));
	}

	selectedSet(question: NormalizedQuestion): Set<string> {
		return this.sheet.selectedSet(question);
	}

	keyText(binding: Keybinding): string {
		return piKeyText(binding);
	}

	renderEditor(width: number): string[] {
		return this.editor.render(width);
	}

	private refresh(): void {
		this.cachedLines = undefined;
		this.tui.requestRender();
	}

	private markInteraction(): boolean {
		if (!this.deps.timeout.stop()) {
			return false;
		}
		this.refresh();
		this.channel?.publishState();
		return true;
	}

	private toggleContext(): void {
		if (this.overlayHandle === undefined) {
			return;
		}
		this.context.toggle(this.overlayHandle);
		if (this.context.reading) {
			this.reservedRows = 0;
		} else {
			this.syncReservedRows();
		}
		this.refresh();
	}

	private moveTab(next: number): void {
		this.pressedOption = undefined;
		const count = this.deps.questions.length + 1;
		this.tab = (next + count) % count;
		this.option = this.savedOption();
		this.scrolls.resetForWidth();
		this.scrolls.reviewScroll = undefined;
		this.editing = false;
		this.editor.setText("");
		this.channel?.stateChanged();
		this.refresh();
	}

	private savedOption(): number {
		const question = this.current();
		const answer = question === undefined ? undefined : this.sheet.get(question.id);
		if (question === undefined || answer === undefined || question.multiSelect) {
			return 0;
		}
		if (answer.wasCustom) {
			return Math.max(0, this.choices().length - 1);
		}
		const index = question.options.indexOf(answer.answer);
		return index >= 0 ? index : 0;
	}

	private toggleMultiChoice(question: NormalizedQuestion, choice: string): void {
		this.sheet.toggleMultiChoice(question, choice);
		this.sheet.syncMultiAnswer(question);
		this.channel?.stateChanged();
		this.scrolls.labelScroll = 0;
		this.refresh();
	}

	private toggleMultiCustom(question: NormalizedQuestion): void {
		this.sheet.removeMultiCustom(question);
		this.sheet.syncMultiAnswer(question);
		this.channel?.stateChanged();
		this.scrolls.labelScroll = 0;
		this.refresh();
	}

	private startCustomEdit(question: NormalizedQuestion): void {
		const existing = this.sheet.get(question.id);
		let currentCustom: string | undefined;
		if (question.multiSelect) {
			currentCustom = this.sheet.custom.get(question.id);
		} else if (existing !== undefined && existing.wasCustom) {
			currentCustom = existing.answer;
		}
		this.editor.setText(currentCustom ?? "");
		this.editing = true;
		this.scrolls.resetForWidth();
		this.channel?.stateChanged();
		this.refresh();
	}

	private saveMultiCustomAnswer(question: NormalizedQuestion, answer: string): void {
		this.sheet.setMultiCustom(question, answer);
		this.sheet.syncMultiAnswer(question);
		this.channel?.stateChanged();
		this.refresh();
	}

	private moveForwardIfAnswered(question: NormalizedQuestion): void {
		if (this.sheet.has(question.id)) {
			this.moveTab(Math.min(this.tab + 1, this.submitTab));
		} else {
			this.refresh();
		}
	}

	private saveSingleAnswer(answer: string, wasCustom: boolean): void {
		const question = this.current();
		if (question === undefined) {
			return;
		}
		this.sheet.setSingle(question, answer, wasCustom);
		this.channel?.stateChanged();
		if (this.deps.questions.length === 1) {
			this.finish(false);
		} else {
			this.moveTab(Math.min(this.tab + 1, this.submitTab));
		}
	}

	private submitCustomAnswer(value: string): void {
		const answer = clean(value);
		const question = this.current();
		this.editing = false;
		this.editor.setText("");
		if (this.mode === "handoff" && question) {
			this.answers.set(
				question.id,
				handoffAnswer(question, question.options[this.option] ?? "", value),
			);
			this.finish(false);
			return;
		}
		if (
			question?.multiSelect === true &&
			answer === undefined &&
			this.sheet.custom.has(question.id)
		) {
			this.toggleMultiCustom(question);
			return;
		}
		if (answer === undefined || question === undefined) {
			this.channel?.stateChanged();
			this.refresh();
			return;
		}
		if (question.multiSelect) {
			this.saveMultiCustomAnswer(question, answer);
		} else {
			this.saveSingleAnswer(answer, true);
		}
	}

	applyRemoteAnswer(question: NormalizedQuestion, validated: ValidatedRemoteAnswer): void {
		if (validated.kind === "text") {
			const trimmed = validated.text.trim();
			if (question.multiSelect) {
				this.saveMultiCustomAnswer(question, trimmed);
				this.moveForwardIfAnswered(question);
			} else {
				this.saveSingleAnswer(trimmed, !question.options.includes(trimmed));
			}
			return;
		}
		this.sheet.applyOptions(question, validated.options);
		this.sheet.syncMultiAnswer(question);
		this.channel?.stateChanged();
		this.moveForwardIfAnswered(question);
	}

	private isMeaningfulEditingInput(data: string): boolean {
		if (data === "" || data === "\x1b[I" || data === "\x1b[O" || isKeyRelease(data)) {
			return false;
		}
		if (/^\x1b\[(?:<\d+;\d+;\d+[Mm]|M[\s\S]{3}|\d+;\d+;\d+M|\?[\d;]*c|\d+;\d+R)$/.test(data)) {
			return false;
		}
		return true;
	}

	private withinBounds(event: TuiMouseEvent): boolean {
		return event.x >= 0 && event.x < event.width && event.y >= 0 && event.y < event.height;
	}

	handleInput(data: string): void {
		if (this.finished) {
			return;
		}
		if (this.editing) {
			if (!this.isMeaningfulEditingInput(data)) {
				return;
			}
			this.markInteraction();
			this.handleEditingInput(data);
			return;
		}
		if (this.navigateTabs(data)) {
			return;
		}
		if (this.keys.matches(data, "tui.select.cancel")) {
			this.markInteraction();
			this.finish(true);
			return;
		}
		if (this.tab === this.submitTab) {
			this.handleSubmitTabInput(data);
			return;
		}
		this.handleOptionInput(data);
	}

	private handleEditingInput(data: string): void {
		const page = this.pageDirection(data, true);
		if (this.scrolls.maxQuestionScroll > 0 && page !== 0) {
			this.scrolls.scrollQuestion(page, "page");
			this.refresh();
			return;
		}
		if (this.keys.matches(data, "tui.select.cancel")) {
			this.editing = false;
			this.editor.setText("");
			this.channel?.stateChanged();
			this.refresh();
			return;
		}
		this.editor.handleInput(data);
		this.refresh();
	}

	private handleSubmitTabInput(data: string): void {
		const page = this.pageDirection(data);
		if (page !== 0) {
			this.markInteraction();
			if (this.scrolls.maxReviewScroll > 0) {
				this.scrolls.scrollReview(page, "page");
				this.refresh();
			}
			return;
		}
		if (this.keys.matches(data, "tui.select.confirm")) {
			this.markInteraction();
			if (this.allAnswered()) {
				this.finish(false);
			}
		}
	}

	private handleOptionInput(data: string): void {
		const page = this.pageDirection(data);
		if (page !== 0) {
			this.markInteraction();
			if (this.scrolls.maxQuestionScroll > 0 || this.scrolls.maxLabelScroll > 0) {
				this.scrolls.scrollChoice(page, "page");
			} else if (this.scrolls.optionOverflow) {
				this.pageOption(page);
			}
			this.refresh();
			return;
		}
		const up = this.keys.matches(data, "tui.select.up");
		if (up || this.keys.matches(data, "tui.select.down")) {
			this.markInteraction();
			this.scrolls.labelScroll = 0;
			this.moveOption(up ? -1 : 1);
			this.refresh();
			return;
		}
		const question = this.current();
		if (question === undefined) {
			return;
		}
		this.activateOption(data, question);
	}

	private activateOption(data: string, question: NormalizedQuestion): void {
		const toggle = question.multiSelect && matchesKey(data, Key.space);
		if (toggle || this.keys.matches(data, "tui.select.confirm")) {
			this.markInteraction();
			this.selectOption(toggle, question);
		}
	}

	private pageDirection(data: string, shiftOnly = false): number {
		if (
			matchesKey(data, Key.shift("pageUp")) ||
			(!shiftOnly && this.keys.matches(data, "tui.select.pageUp"))
		) {
			return -1;
		}
		if (
			matchesKey(data, Key.shift("pageDown")) ||
			(!shiftOnly && this.keys.matches(data, "tui.select.pageDown"))
		) {
			return 1;
		}
		return 0;
	}

	private navigateTabs(data: string): boolean {
		if (
			this.showTabs &&
			(matchesKey(data, Key.right) || this.keys.matches(data, "tui.input.tab"))
		) {
			this.markInteraction();
			this.moveTab(this.tab + 1);
			return true;
		}
		if (this.showTabs && (matchesKey(data, Key.left) || matchesKey(data, Key.shift("tab")))) {
			this.markInteraction();
			this.moveTab(this.tab - 1);
			return true;
		}
		return false;
	}

	private moveOption(delta: number): boolean {
		const next = Math.max(0, Math.min(this.choices().length - 1, this.option + delta));
		if (next === this.option) {
			return false;
		}
		this.option = next;
		this.scrolls.labelScroll = 0;
		return true;
	}

	private pageOption(direction: number): void {
		const step = Math.max(1, this.scrolls.optionPageStep);
		const next = Math.max(0, Math.min(this.choices().length - 1, this.option + direction * step));
		if (next === this.option) {
			return;
		}
		this.option = next;
		this.scrolls.optionScroll = Math.max(
			0,
			Math.min(next, this.scrolls.optionScroll + direction * step),
		);
		this.scrolls.labelScroll = 0;
	}

	private selectOption(toggle: boolean, question: NormalizedQuestion): void {
		const options = this.choices();
		const picked = options[this.option];
		const isCustom = picked === this.customOption();
		if (this.mode === "handoff" || isCustom) {
			if (isCustom && toggle && question.multiSelect && this.sheet.custom.has(question.id)) {
				this.toggleMultiCustom(question);
				return;
			}
			this.startCustomEdit(question);
			return;
		}
		if (picked === undefined) {
			return;
		}
		if (toggle) {
			this.toggleMultiChoice(question, picked);
		} else if (question.multiSelect) {
			this.moveForwardIfAnswered(question);
		} else {
			this.saveSingleAnswer(picked, false);
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.finished || !this.withinBounds(event)) {
			return;
		}
		if (event.type === "wheel" && event.wheelDelta !== undefined && event.wheelDelta !== 0) {
			return this.context.reading ? undefined : this.handleWheel(event.wheelDelta);
		}
		if (event.type === "click" && event.button === "left" && this.context.contains(event)) {
			this.markInteraction();
			this.toggleContext();
			return { handled: true };
		}
		if (
			!this.context.reading &&
			(event.type === "press" || event.type === "click") &&
			event.button !== "none"
		) {
			this.markInteraction();
			return this.handleOptionMouse(event);
		}
		return;
	}

	private handleOptionMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const question = this.current();
		if (event.button !== "left" || this.context.reading || this.editing || question === undefined) {
			return;
		}
		if (event.type === "press") {
			const index = this.optionAt.get(event.y);
			this.pressedOption = undefined;
			if (index !== undefined) {
				this.pressedOption = { question, index };
				this.option = index;
				this.scrolls.labelScroll = 0;
				this.refresh();
				return { handled: true, focus: true };
			}
		} else if (event.type === "click" && this.pressedOption?.question === question) {
			this.option = this.pressedOption.index;
			this.pressedOption = undefined;
			this.selectOption(question.multiSelect, question);
			return { handled: true };
		}
		return;
	}

	private handleWheel(lines: number): TuiMouseEventResult {
		let scrolled = this.tab === this.submitTab && this.scrolls.scrollReview(lines);
		if (this.tab !== this.submitTab) {
			scrolled = this.editing
				? this.scrolls.scrollQuestion(lines)
				: this.scrolls.scrollChoice(lines) || this.moveOption(Math.sign(lines));
		}
		if (scrolled) {
			this.invalidate();
		}
		return { handled: true, render: scrolled };
	}

	private measureLayout(width: number, height: number): string[] {
		if (this.cachedWidth !== width) {
			this.scrolls.resetForWidth();
		}
		const page = buildFormPage(this, width);
		this.optionAt.clear();
		if (this.tab === this.submitTab) {
			this.scrolls.applyReviewScrolling(page, this, height);
		} else {
			const footerRows = page.lines.length - page.optionEnd;
			this.scrolls.applyQuestionScrolling(page, this, height);
			const offset =
				(page.optionRows[this.scrolls.optionScroll]?.start ?? 0) + this.scrolls.labelScroll;
			for (let y = page.optionStart; y < page.lines.length - footerRows; y++) {
				const row = y - page.optionStart + offset;
				const index = page.optionRows.findIndex(({ end }) => row < end);
				if (index >= 0) {
					this.optionAt.set(y, index);
				}
			}
		}
		this.cachedWidth = width;
		this.cachedHeight = height;
		this.cachedWorking = this.working;
		this.cachedLines = page.lines;
		this.context.trackHint(page);
		return page.lines;
	}

	private syncReservedRows(): void {
		const columns = this.tui.terminal.columns;
		const rows = this.tui.terminal.rows;
		if (columns > 0 && rows > 0) {
			this.reservedRows = this.measureLayout(columns, rows).length;
		}
	}

	render(width: number): readonly string[] {
		if (this.context.reading) {
			return this.context.renderHint(this.theme, width, this.mode);
		}
		const height = this.tui.terminal.rows;
		const lines =
			this.cachedLines !== undefined &&
			this.cachedWidth === width &&
			this.cachedHeight === height &&
			this.cachedWorking === this.working
				? this.cachedLines
				: this.measureLayout(width, height);
		if (this.reservedRows !== lines.length) {
			this.reservedRows = lines.length;
			this.tui.requestRender();
		}
		return lines;
	}
}
