/** Dialog-mode ask flow for RPC UIs. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AnswerSheet, type QuestionDraft } from "./form-answers.ts";
import { clean, handoffAnswer, uniqueOptionLabel } from "./normalize.ts";
import {
	CUSTOM_OPTION,
	DONE_OPTION,
	HANDOFF_OPTIONS,
	type NormalizedQuestion,
	type QuestionResult,
	type QuestionTimeout,
} from "./types.ts";

/** Dialog subset of the host UI used by RPC sequential question prompts. */
export type DialogUi = Pick<ExtensionContext["ui"], "select" | "input">;

type DialogContext = {
	ui: DialogUi;
	timeout: QuestionTimeout;
	signal: AbortSignal | undefined;
};

type DialogMenu = {
	options: string[];
	choices: string[];
	customOption: string;
	doneOption: string;
};

type DialogAnswer = { status: "retry" } | { status: "picked"; answer: string; wasCustom: boolean };

/** Ask one question set through sequential select/input dialogs. */
export async function askWithDialogs(
	questions: NormalizedQuestion[],
	ui: DialogUi,
	timeout: QuestionTimeout,
	signal: AbortSignal | undefined,
	handoff = false,
	draft?: {
		draft: QuestionDraft | undefined;
		saveDraft: (draft: QuestionDraft) => void;
	},
): Promise<QuestionResult> {
	const sheet = draft?.draft?.sheet ?? new AnswerSheet();
	const start = Math.max(0, Math.min(draft?.draft?.tab ?? 0, questions.length));
	let index = start;
	const onAbort = (): void => {
		draft?.saveDraft({ sheet, tab: index, option: 0 });
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const ask = handoff ? askHandoff : askOneByDialog;
		for (const [offset, question] of questions.slice(start).entries()) {
			index = start + offset;
			if (signal?.aborted === true) {
				return { answers: sheet.ordered(questions), cancelled: true };
			}
			const cancelled = await ask(question, sheet, { ui, timeout, signal });
			if (cancelled) {
				return { answers: sheet.ordered(questions), cancelled: true };
			}
		}
		return { answers: sheet.ordered(questions), cancelled: false };
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

async function askHandoff(
	question: NormalizedQuestion,
	sheet: AnswerSheet,
	{ ui, timeout, signal }: DialogContext,
): Promise<boolean> {
	const options = signal ? { signal } : {};
	while (true) {
		const picked = await ui.select(question.question, [...HANDOFF_OPTIONS], options);
		if (picked === undefined) {
			return true;
		}
		timeout.stop();
		const note = await ui.input(`${picked} · Optional note`, "Leave blank to submit", options);
		if (note === undefined) {
			if (signal?.aborted === true) {
				return true;
			}
			continue;
		}
		sheet.answers.set(question.id, handoffAnswer(question, picked, note));
		return false;
	}
}

async function askOneByDialog(
	question: NormalizedQuestion,
	sheet: AnswerSheet,
	context: DialogContext,
): Promise<boolean> {
	while (true) {
		const selected = [...sheet.selectedSet(question)];
		const menu = buildDialogMenu(question, selected);
		const choice = await context.ui.select(
			question.question,
			menu.choices,
			...(context.signal ? [{ signal: context.signal }] : []),
		);
		if (choice === undefined) {
			return true;
		}
		context.timeout.stop();
		if (choice === menu.doneOption) {
			return false;
		}

		const resolved = await resolveDialogAnswer(question, menu, choice, context);
		if (resolved.status === "retry") {
			if (context.signal?.aborted === true) {
				return true;
			}
			continue;
		}
		applyDialogSelection(question, sheet, resolved);
		if (!question.multiSelect) {
			return false;
		}
	}
}

function buildDialogMenu(question: NormalizedQuestion, selected: string[]): DialogMenu {
	const customOption = uniqueOptionLabel(CUSTOM_OPTION, question.options);
	const doneOption = uniqueOptionLabel(DONE_OPTION, question.options);
	const options = [
		...question.options,
		...selected.filter((answer) => !question.options.includes(answer)),
	];
	const labels = question.multiSelect
		? options.map((answer) => `${selected.includes(answer) ? "☑" : "☐"} ${answer}`)
		: options;
	const choices = [...labels, customOption];
	if (question.multiSelect && selected.length > 0) {
		choices.push(doneOption);
	}
	return { options, choices, customOption, doneOption };
}

async function resolveDialogAnswer(
	question: NormalizedQuestion,
	menu: DialogMenu,
	choice: string,
	context: DialogContext,
): Promise<DialogAnswer> {
	if (choice !== menu.customOption) {
		const answer = menu.options[menu.choices.indexOf(choice)] ?? choice;
		return { status: "picked", answer, wasCustom: false };
	}
	const input = await context.ui.input(
		question.question,
		"Type your answer",
		...(context.signal ? [{ signal: context.signal }] : []),
	);
	if (input === undefined) {
		return { status: "retry" };
	}
	const custom = clean(input);
	if (custom === undefined) {
		return { status: "retry" };
	}
	return { status: "picked", answer: custom, wasCustom: true };
}

function applyDialogSelection(
	question: NormalizedQuestion,
	sheet: AnswerSheet,
	picked: { answer: string; wasCustom: boolean },
): void {
	if (!question.multiSelect) {
		sheet.setSingle(question, picked.answer, picked.wasCustom);
		return;
	}
	if (!picked.wasCustom || !sheet.selectedSet(question).has(picked.answer)) {
		sheet.toggleMultiChoice(question, picked.answer);
	}
	sheet.syncMultiAnswer(question);
}
