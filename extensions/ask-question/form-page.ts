/** Page layout for the question form: line accumulation and section bounds. */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Editor,
	replaceControlCharacters,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Keybinding,
	type OverlayHandle,
	type TUI,
} from "@earendil-works/pi-tui";
import type { QuestionMode } from "./form-answers.ts";
import { formatAnswer } from "./normalize.ts";
import { wrapByColumn } from "./text.ts";
import { QUESTION_TIMEOUT_MINUTES, type Answer, type NormalizedQuestion } from "./types.ts";

/** Theme subset used by the question form and its page builders. */
export type FormTheme = Pick<Theme, "fg" | "bg" | "bold">;

/** Widget subset of the host UI used to reserve spacer rows below the form overlay. */
export type FormWidgetUi = Pick<ExtensionContext["ui"], "setWidget">;

/** Read-only form surface the page builders render from. */
export type FormView = {
	readonly questions: NormalizedQuestion[];
	readonly answers: Map<string, Answer>;
	readonly customAnswers: Map<string, string>;
	readonly tab: number;
	readonly option: number;
	readonly editing: boolean;
	readonly showTabs: boolean;
	readonly submitTab: number;
	readonly timeoutActive: boolean;
	readonly mode: QuestionMode;
	readonly working: boolean;
	readonly laterKey: string | undefined;
	readonly theme: FormTheme;
	keyText: (binding: Keybinding) => string;
	current: () => NormalizedQuestion | undefined;
	choices: () => string[];
	customOption: () => string;
	allAnswered: () => boolean;
	selectedSet: (question: NormalizedQuestion) => Set<string>;
	renderEditor: (width: number) => string[];
};

/** Accumulates rendered lines while tracking page-section bounds. */
export class PageBuilder {
	readonly width: number;
	readonly lines: string[] = [];
	readonly optionRows: Array<{ start: number; end: number }> = [];
	questionStart = 0;
	questionEnd = 0;
	optionStart = 0;
	optionEnd = 0;
	reviewStart = 0;
	reviewEnd = 0;
	contextHint = "";

	constructor(width: number) {
		this.width = width;
	}

	get length(): number {
		return this.lines.length;
	}

	add(line = ""): void {
		this.lines.push(
			visibleWidth(line) > this.width ? sliceByColumn(line, 0, this.width, true) : line,
		);
	}

	beginQuestion(): void {
		this.questionStart = this.lines.length;
	}

	endQuestion(): void {
		this.questionEnd = this.lines.length;
	}

	beginOptions(): void {
		this.optionStart = this.lines.length;
	}

	endOptions(): void {
		this.optionEnd = this.lines.length;
	}

	beginReview(): void {
		this.reviewStart = this.lines.length;
	}

	endReview(): void {
		this.reviewEnd = this.lines.length;
	}

	pushOptionRow(start: number): void {
		this.optionRows.push({ start, end: this.lines.length - this.optionStart });
	}

	setLine(index: number, line: string): void {
		this.lines[index] = line;
	}

	setContextHint(hint: string): void {
		this.contextHint = hint;
	}

	/** Drop clipped rows and shift the option section up by the removed count. */
	shiftOptions(removed: number): void {
		this.optionStart -= removed;
		this.optionEnd -= removed;
	}
}

type WrapOptions = {
	firstPrefix?: string;
	restPrefix?: string;
	style?: (text: string) => string;
	prefixStyle?: (text: string) => string;
	preserveWhitespace?: boolean;
};

type ResolvedWrap = {
	firstPrefix: string;
	restPrefix: string;
	style: (text: string) => string;
	prefixStyle: (text: string) => string;
	preserveWhitespace: boolean;
};

function resolveWrapOptions(options: WrapOptions): ResolvedWrap {
	return {
		firstPrefix: options.firstPrefix ?? "",
		restPrefix: options.restPrefix ?? "",
		style: options.style ?? ((value: string) => value),
		prefixStyle: options.prefixStyle ?? ((value: string) => value),
		preserveWhitespace: options.preserveWhitespace === true,
	};
}

/** Append wrapped text with optional prefixes and styling. */
function addWrapped(page: PageBuilder, text: string, options: WrapOptions = {}): void {
	const resolved = resolveWrapOptions(options);
	const wrap = resolved.preserveWhitespace ? wrapByColumn : wrapTextWithAnsi;
	const prefixWidth = visibleWidth(resolved.firstPrefix);
	if (prefixWidth >= page.width || (resolved.preserveWhitespace && page.width - prefixWidth < 2)) {
		for (const line of wrap(
			`${resolved.prefixStyle(resolved.firstPrefix)}${resolved.style(text)}`,
			page.width,
		)) {
			page.add(line);
		}
		return;
	}
	const wrapped = wrap(resolved.style(text), page.width - prefixWidth);
	page.add(`${resolved.prefixStyle(resolved.firstPrefix)}${wrapped[0] ?? ""}`);
	for (let index = 1; index < wrapped.length; index += 1) {
		page.add(`${resolved.prefixStyle(resolved.restPrefix)}${wrapped[index] ?? ""}`);
	}
}

/** Build the full page for the current form state. */
export function buildFormPage(view: FormView, width: number): PageBuilder {
	const page = new PageBuilder(width);
	page.add(view.theme.fg("accent", "─".repeat(page.width)));
	if (view.showTabs && !view.editing) {
		addTabRow(page, view);
	}
	if (view.tab === view.submitTab) {
		addReviewPage(page, view);
	} else {
		addQuestionPage(page, view);
	}
	addFooter(page, view);
	return page;
}

/** The single-line hint shown while the user reads the conversation. */
export function contextHint(
	theme: FormTheme,
	width: number,
	mode: QuestionMode,
): { line: string; width: number } {
	const hint = truncateToWidth(
		`${mode === "steer" ? "/answer · " : ""}ctrl+o / esc return to question • scroll conversation`,
		width,
		"…",
	);
	return { line: theme.fg("dim", hint), width: visibleWidth(hint) };
}

/** Tracks ctrl+o context-reading mode: overlay focus handoff and hint hit-testing. */
export class ContextReader {
	private active = false;
	private hintStart = 0;
	private hintEnd = 0;
	private hintWidth = 0;

	get reading(): boolean {
		return this.active;
	}

	contains(event: { x: number; y: number }): boolean {
		return event.y >= this.hintStart && event.y < this.hintEnd && event.x < this.hintWidth;
	}

	toggle(overlay: OverlayHandle | undefined): void {
		this.active = !this.active;
		if (this.active) {
			overlay?.unfocus();
		} else {
			overlay?.focus();
		}
	}

	renderHint(theme: FormTheme, width: number, mode: QuestionMode): string[] {
		const hint = contextHint(theme, width, mode);
		this.hintStart = 0;
		this.hintEnd = 1;
		this.hintWidth = hint.width;
		return [hint.line];
	}

	trackHint(page: PageBuilder): void {
		this.hintStart = page.lines.length - 1;
		this.hintEnd = page.lines.length;
		this.hintWidth = visibleWidth(page.contextHint);
	}
}

/** The inline editor for typed custom answers. */
export function createPromptEditor(tui: TUI, theme: FormTheme): Editor {
	return new Editor(tui, {
		borderColor: (text) => theme.fg("accent", text),
		selectList: {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		},
	});
}

/** Reserve terminal rows below the form overlay so the transcript does not shift. */
export function reserveWidgetRows(
	ui: FormWidgetUi,
	widgetKey: string,
	reservedRows: () => number,
): void {
	ui.setWidget(widgetKey, () => ({
		render: () => Array.from({ length: reservedRows() }, () => ""),
		invalidate() {
			// The spacer has no cached output to invalidate.
		},
	}));
}

function addTabRow(page: PageBuilder, view: FormView): void {
	const labels = [
		...view.questions.map((question, index) => {
			const marker = view.answers.has(question.id) ? "■" : "□";
			const label = ` ${marker} Q${index + 1} `;
			return index === view.tab
				? view.theme.bg("selectedBg", view.theme.fg("text", label))
				: view.theme.fg("muted", label);
		}),
		view.tab === view.submitTab
			? view.theme.bg("selectedBg", view.theme.fg("text", " Submit "))
			: view.theme.fg(view.allAnswered() ? "success" : "dim", " Submit "),
	].join(" ");
	addWrapped(page, labels);
	page.add();
}

function sanitizeSingleLine(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}

function sanitizeMultiline(text: string): string {
	return stripTerminalSequences(text).split("\n").map(replaceControlCharacters).join("\n");
}

function addReviewPage(page: PageBuilder, view: FormView): void {
	addWrapped(page, view.theme.bold("Review answers"));
	page.add();
	page.beginReview();
	for (const [index, question] of view.questions.entries()) {
		if (index > 0) {
			page.add();
		}
		const answer = view.answers.get(question.id);
		addWrapped(page, sanitizeMultiline(question.question));
		addWrapped(page, sanitizeMultiline(formatAnswer(answer)), {
			firstPrefix: "  Answer: ",
			restPrefix: "          ",
			...(answer ? {} : { style: (text: string) => view.theme.fg("warning", text) }),
			preserveWhitespace: answer?.selectedOptions !== undefined,
		});
	}
	page.endReview();
	page.add();
	addWrapped(
		page,
		view.allAnswered()
			? `${view.keyText("tui.select.confirm")} to submit`
			: "Answer all questions before submitting",
		{
			style: (text) => view.theme.fg(view.allAnswered() ? "success" : "warning", text),
		},
	);
}

function addQuestionPage(page: PageBuilder, view: FormView): void {
	const question = view.current();
	if (question === undefined) {
		return;
	}
	const answer = view.answers.get(question.id);
	const prompt = sanitizeMultiline(question.question);
	page.beginQuestion();
	addWrapped(page, question.multiSelect ? `${prompt} (select one or more)` : prompt);
	page.endQuestion();
	page.add();
	page.beginOptions();
	addOptionRows(page, view, question);
	page.endOptions();
	if (answer !== undefined && !view.editing) {
		addAnswerPreview(page, view, question, answer);
	}
	if (view.editing) {
		addEditorLines(page, view);
	}
}

function addOptionRows(page: PageBuilder, view: FormView, question: NormalizedQuestion): void {
	const answer = question.multiSelect ? undefined : view.answers.get(question.id);
	const customOption = view.customOption();
	for (const [index, choice] of view.choices().entries()) {
		if (view.editing && index !== view.option) {
			continue;
		}
		const start = page.length - page.optionStart;
		const highlighted = index === view.option;
		const isCustom = choice === customOption;
		const customValue = isCustom ? view.customAnswers.get(question.id) : undefined;
		const checked = isOptionChecked(view, question, answer, choice, isCustom, customValue);
		const marker = optionMarker(question.multiSelect, index, checked, isCustom);
		const label = optionLabel(question.multiSelect, choice, isCustom, checked, customValue);
		const prefix = `${highlighted ? ">" : " "} ${marker} `;
		addWrapped(page, sanitizeMultiline(label), {
			firstPrefix: prefix,
			restPrefix: " ".repeat(prefix.length),
			style: (text) => view.theme.fg(highlighted ? "accent" : "text", text),
			prefixStyle: (text) =>
				highlighted && text.includes(">") ? view.theme.fg("accent", text) : text,
		});
		page.pushOptionRow(start);
	}
}

function isOptionChecked(
	view: FormView,
	question: NormalizedQuestion,
	answer: Answer | undefined,
	choice: string,
	isCustom: boolean,
	customValue: string | undefined,
): boolean {
	if (question.multiSelect) {
		return view.selectedSet(question).has(customValue ?? choice);
	}
	if (answer === undefined) {
		return false;
	}
	return isCustom ? answer.wasCustom : !answer.wasCustom && answer.answer === choice;
}

function optionMarker(
	multiSelect: boolean,
	index: number,
	checked: boolean,
	isCustom: boolean,
): string {
	if (!multiSelect) {
		return `${index + 1}.${checked ? "✓" : " "}`;
	}
	if (isCustom) {
		return checked ? "☑" : "✎";
	}
	return checked ? "☑" : "☐";
}

function optionLabel(
	multiSelect: boolean,
	choice: string,
	isCustom: boolean,
	checked: boolean,
	customValue: string | undefined,
): string {
	if (multiSelect && isCustom && checked && customValue !== undefined) {
		return `${choice}: ${customValue}`;
	}
	return choice;
}

function addAnswerPreview(
	page: PageBuilder,
	view: FormView,
	question: NormalizedQuestion,
	answer: Answer,
): void {
	const custom = question.multiSelect ? view.customAnswers.get(question.id) : undefined;
	const selected = question.multiSelect ? view.selectedSet(question) : undefined;
	let summary = answer.answer;
	if (custom !== undefined && selected !== undefined && selected.has(custom)) {
		summary = `${custom} (${selected.size} selected)`;
	}
	const preview = `Current answer: ${sanitizeSingleLine(summary).replace(/\s+/g, " ")}`;
	page.add(view.theme.fg("muted", truncateToWidth(preview, page.width, "…")));
}

function addEditorLines(page: PageBuilder, view: FormView): void {
	addWrapped(
		page,
		view.theme.fg(
			"muted",
			view.mode === "handoff" ? "Optional note (leave blank to submit):" : "Your answer:",
		),
	);
	const indent = page.width > 1 ? " " : "";
	const editorWidth = Math.max(1, page.width - visibleWidth(indent));
	for (const line of view.renderEditor(Math.max(3, editorWidth))) {
		const cursorIndex = line.indexOf(CURSOR_MARKER);
		const cursorColumn = cursorIndex === -1 ? 0 : visibleWidth(line.slice(0, cursorIndex));
		const startColumn = Math.max(0, cursorColumn - editorWidth + 1);
		page.add(`${indent}${sliceByColumn(line, startColumn, editorWidth, true)}`);
	}
}

function footerHints(view: FormView): string {
	if (view.editing) {
		return `${view.keyText("tui.input.submit")} save answer • ${view.keyText("tui.select.cancel")} cancel edit`;
	}
	const tabs = view.showTabs ? `←/→ or ${view.keyText("tui.input.tab")} questions • ` : "";
	if (view.tab === view.submitTab) {
		return `${tabs}${view.keyText("tui.select.confirm")} submit • ${view.keyText("tui.select.cancel")} cancel`;
	}
	const options = `${view.keyText("tui.select.up")}/${view.keyText("tui.select.down")} options`;
	const toggle = view.current()?.multiSelect === true ? " • Space toggle multi-select" : "";
	return view.showTabs
		? `${tabs}${options}${toggle} • ${view.keyText("tui.select.confirm")} next/submit • ${view.keyText("tui.select.cancel")} cancel`
		: `${options}${toggle} • ${view.keyText("tui.select.confirm")} select • ${view.keyText("tui.select.cancel")} cancel`;
}

function formStatus(view: FormView): string {
	if (view.mode === "steer") {
		const hint = view.laterKey === undefined ? "" : ` · ${view.laterKey} later`;
		return `${view.working ? "Working" : "Ready"} · question pending${hint}`;
	}
	return view.timeoutActive
		? `Auto-continues after ${QUESTION_TIMEOUT_MINUTES} minutes without interaction.`
		: "No time limit while you answer.";
}

function addFooter(page: PageBuilder, view: FormView): void {
	if (!view.editing) {
		page.add();
	}
	addWrapped(page, formStatus(view), {
		style: (text) => view.theme.fg("dim", text),
	});
	addWrapped(page, footerHints(view), {
		style: (text) => view.theme.fg("dim", text),
	});
	const hint = truncateToWidth(
		`${view.mode === "steer" ? "/answer · " : ""}ctrl+o read context`,
		page.width,
		"…",
	);
	page.add(
		`${view.theme.fg("dim", hint)}${view.theme.fg(
			"accent",
			"─".repeat(Math.max(0, page.width - visibleWidth(hint))),
		)}`,
	);
	page.setContextHint(hint);
}
