import assert from "node:assert/strict";
import { test } from "node:test";
import { askWithDialogs, type DialogUi } from "../extensions/ask-question/ask-dialogs.ts";
import type { QuestionDraft } from "../extensions/ask-question/form-answers.ts";
import type { NormalizedQuestion, QuestionTimeout } from "../extensions/ask-question/types.ts";

const makeTimeout = (): QuestionTimeout & { readonly stopCalls: number } => {
	let active = true;
	let stops = 0;
	return {
		deadline: Date.now() + 600_000,
		get active() {
			return active;
		},
		get stopCalls() {
			return stops;
		},
		stop() {
			if (!active) {
				return false;
			}
			active = false;
			stops += 1;
			return true;
		},
	};
};

await test("askWithDialogs returns to choices when nested custom or handoff note inputs are canceled", async () => {
	const question: NormalizedQuestion = {
		id: "choice",
		question: "Pick?",
		options: ["Alpha", "Beta"],
		multiSelect: false,
	};

	const customTimeout = makeTimeout();
	let customInputActive: boolean | undefined;
	const customSelects = ["Type a custom answer", "Alpha"];
	const customCancel = await askWithDialogs(
		[question],
		{
			select: async () => customSelects.shift(),
			input: async () => {
				customInputActive = customTimeout.active;
				return;
			},
		},
		customTimeout,
		undefined,
	);
	assert.equal(
		customInputActive,
		false,
		"selecting custom answer must stop the inactivity timeout before typing",
	);
	assert.equal(customTimeout.stopCalls, 1);
	assert.deepEqual(customCancel, {
		answers: [{ id: "choice", question: "Pick?", answer: "Alpha", wasCustom: false }],
		cancelled: false,
	});

	const handoffQuestion: NormalizedQuestion = {
		id: "handoff",
		question: "Sign in",
		options: ["Done", "Unable to complete"],
		multiSelect: false,
	};
	const handoffTimeout = makeTimeout();
	const handoffSelects = ["Done", "Unable to complete"];
	const handoffInputs: (string | undefined)[] = [undefined, "offline"];
	let firstInputStopCalls: number | undefined;
	let reopenedActive: boolean | undefined;
	const noteCancel = await askWithDialogs(
		[handoffQuestion],
		{
			select: async () => {
				const next = handoffSelects.shift();
				if (next === "Unable to complete") {
					reopenedActive = handoffTimeout.active;
				}
				return next;
			},
			input: async () => {
				if (firstInputStopCalls === undefined) {
					firstInputStopCalls = handoffTimeout.stopCalls;
				}
				return handoffInputs.shift();
			},
		},
		handoffTimeout,
		undefined,
		true,
	);
	assert.equal(
		firstInputStopCalls,
		1,
		"picking a handoff action must stop the inactivity timeout before typing an optional note",
	);
	assert.equal(
		reopenedActive,
		false,
		"timeout stays stopped after interaction, matching TUI markInteraction()",
	);
	assert.equal(handoffTimeout.active, false);
	assert.deepEqual(noteCancel, {
		answers: [
			{
				id: "handoff",
				question: "Sign in",
				answer: "Unable to complete: offline",
				wasCustom: false,
				handoff: "unable",
			},
		],
		cancelled: false,
	});

	const cancelTimeout = makeTimeout();
	const topCancelUi: DialogUi = {
		select: async () => undefined,
		input: async () => undefined,
	};
	const topCancel = await askWithDialogs([question], topCancelUi, cancelTimeout, undefined);
	assert.equal(cancelTimeout.active, true, "cancelling before any selection must not stop timeout");
	assert.deepEqual(topCancel, { answers: [], cancelled: true });
});

await test("askWithDialogs accumulates distinct multi-select custom answers in drafts", async () => {
	const question: NormalizedQuestion = {
		id: "multi",
		question: "Pick many?",
		options: ["Alpha", "Beta"],
		multiSelect: true,
	};
	const controller = new AbortController();
	const inputs = ["Custom One", "Custom Two"];
	let savedDraft: QuestionDraft | undefined;
	let selectCalls = 0;
	const interrupted = await askWithDialogs(
		[question],
		{
			select: async (_title, choices) => {
				selectCalls += 1;
				if (selectCalls < 3) {
					assert.ok(choices.includes("Type a custom answer"));
					return "Type a custom answer";
				}
				controller.abort();
				return;
			},
			input: async () => inputs.shift(),
		},
		makeTimeout(),
		controller.signal,
		false,
		{
			draft: undefined,
			saveDraft: (draft) => {
				savedDraft = draft;
			},
		},
	);
	assert.equal(interrupted.cancelled, true);
	assert.ok(savedDraft !== undefined, "aborted dialog must save its partial draft");
	const draft = savedDraft;
	assert.deepEqual([...draft.sheet.selectedSet(question)], ["Custom One", "Custom Two"]);

	const resumeChoices = ["☑ Custom One", "Done selecting"];
	const resumed = await askWithDialogs(
		[question],
		{
			select: async (_title, choices) => {
				const next = resumeChoices.shift();
				if (next !== undefined) {
					assert.ok(choices.includes(next), `expected menu choice ${next}`);
				}
				return next;
			},
			input: async () => undefined,
		},
		makeTimeout(),
		undefined,
		false,
		{ draft, saveDraft: () => {} },
	);
	assert.equal(resumed.cancelled, false);
	assert.deepEqual(resumed.answers, [
		{
			id: "multi",
			question: "Pick many?",
			answer: "Custom Two",
			selectedOptions: ["Custom Two"],
			wasCustom: true,
		},
	]);
});
