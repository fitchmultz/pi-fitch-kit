import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
	KeybindingsManager,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	TuiMainScreen,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { askWithKeyboard, type QuestionUi } from "../extensions/ask-question/ask-keyboard.ts";
import type { FormTheme } from "../extensions/ask-question/form-page.ts";
import { QuestionForm } from "../extensions/ask-question/question-form.ts";
import {
	createQuestionObserver,
	type QuestionPi,
} from "../extensions/ask-question/question-observer.ts";
import type {
	Answer,
	NormalizedQuestion,
	QuestionResult,
	QuestionTimeout,
} from "../extensions/ask-question/types.ts";
import { memoryTerminal } from "./support/folded-extensions-harness.test-support.ts";

const makeTheme = (): FormTheme => ({
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
});

class TestTui extends TuiMainScreen {
	constructor(rows = 24) {
		super({ ...memoryTerminal().terminal, rows });
	}

	override requestRender(_force?: boolean): void {}
}

const makePi = (): QuestionPi => ({
	on: () => () => {},
	events: {
		emit: () => {},
		on: () => () => {},
	},
});

const makeUi = (overrides: Partial<QuestionUi> = {}): QuestionUi => ({
	setWidget: () => {},
	custom: async () => ({ answers: [], cancelled: true }),
	...overrides,
});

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

const makeMouse = (overrides: Partial<TuiMouseEvent>): TuiMouseEvent => ({
	type: "move",
	button: "none",
	x: 2,
	y: 2,
	screenX: 2,
	screenY: 2,
	width: 80,
	height: 12,
	shift: false,
	alt: false,
	ctrl: false,
	...overrides,
});

const sampleQuestions: NormalizedQuestion[] = [
	{
		id: "choice",
		question: "Pick a deployment target?",
		options: ["Staging", "Production"],
		multiSelect: false,
	},
];

const createQuestionForm = (t: TestContext, questions: NormalizedQuestion[], rows = 24) => {
	const pi = makePi();
	const observer = createQuestionObserver(pi);
	const tui = new TestTui(rows);
	const timeout = makeTimeout();
	const results: QuestionResult[] = [];
	const form = new QuestionForm(
		{
			questions,
			promptId: "form-test",
			ui: makeUi(),
			pi,
			observer,
			presentation: { mode: "wait", promptId: "form-test", summary: "Pick?" },
			timeout,
			signal: undefined,
			onDone: (result) => {
				results.push(result);
			},
		},
		tui,
		makeTheme(),
		new KeybindingsManager(TUI_KEYBINDINGS),
	);
	t.after(() => form.release());
	return { form, timeout, results };
};

await test("askWithKeyboard catches abort errors and stale release teardown but propagates real errors", async () => {
	const pi = makePi();
	const observer = createQuestionObserver(pi);

	const abortErrors: readonly { promptId: string; error: () => Error }[] = [
		{
			promptId: "reload-abort",
			error: () => new DOMException("UI is reloading", "AbortError"),
		},
		{
			promptId: "node-abort",
			error: () => Object.assign(new Error("aborted"), { code: "ABORT_ERR" }),
		},
	];
	for (const { promptId, error } of abortErrors) {
		const result = await askWithKeyboard({
			questions: sampleQuestions,
			ui: makeUi({
				custom: async () => {
					throw error();
				},
			}),
			pi,
			observer,
			presentation: { mode: "wait", promptId, summary: "Pick?" },
			timeout: makeTimeout(),
			signal: undefined,
		});
		assert.deepEqual(result, { answers: [], cancelled: true });
	}

	// Signal-aborted rejection with non-AbortError reason + stale setWidget throw during release().
	const controller = new AbortController();
	let stale = false;
	const tui = new TestTui();
	const staleResult = await askWithKeyboard({
		questions: sampleQuestions,
		ui: makeUi({
			setWidget: () => {
				if (stale) {
					throw new Error("This extension ctx is stale after session replacement or reload.");
				}
			},
			custom: async (factory) => {
				await factory(tui, makeTheme(), new KeybindingsManager(TUI_KEYBINDINGS), () => {});
				stale = true;
				controller.abort(new Error("session replaced"));
				throw new Error("session replaced");
			},
		}),
		pi,
		observer,
		presentation: { mode: "wait", promptId: "stale-release", summary: "Pick?" },
		timeout: makeTimeout(),
		signal: controller.signal,
	});
	assert.deepEqual(staleResult, { answers: [], cancelled: true });

	await assert.rejects(
		askWithKeyboard({
			questions: sampleQuestions,
			ui: makeUi({
				custom: async () => {
					throw new Error("unexpected renderer crash");
				},
			}),
			pi,
			observer,
			presentation: { mode: "wait", promptId: "real-error", summary: "Pick?" },
			timeout: makeTimeout(),
			signal: new AbortController().signal,
		}),
		/unexpected renderer crash/,
	);
});

await test("QuestionForm ignores stray mouse and non-meaningful inputs for timeout cancellation", (t) => {
	const { form, timeout } = createQuestionForm(t, sampleQuestions);
	const height = form.render(80).length;

	const strayMouseEvents: readonly Partial<TuiMouseEvent>[] = [
		{ type: "move", button: "none", x: 5, y: 2 },
		{ type: "drag", button: "left", x: 5, y: 2 },
		{ type: "release", button: "left", x: 5, y: 2 },
		{ type: "press", button: "left", x: -1, y: 2 },
		{ type: "press", button: "left", x: 80, y: 2 },
		{ type: "click", button: "left", x: 2, y: -1 },
		{ type: "click", button: "left", x: 2, y: height },
		{ type: "wheel", button: "none", x: 2, y: height + 2, wheelDelta: 1 },
		{ type: "wheel", button: "none", x: 2, y: 2, wheelDelta: 0 },
	];
	for (const event of strayMouseEvents) {
		assert.equal(form.handleMouse(makeMouse({ ...event, height })), undefined);
	}
	assert.equal(timeout.active, true, "stray mouse events must not disable auto-continue timeout");
	assert.equal(timeout.stopCalls, 0);

	const strayInputs = ["", "\x1b[I", "\x1b[O", "\x1b[<35;10;5M", "\x1b[97;1:3u", "z"];
	for (const input of strayInputs) {
		form.handleInput(input);
	}
	assert.equal(timeout.active, true, "stray/unbound input must not disable auto-continue timeout");
	assert.equal(timeout.stopCalls, 0);

	form.handleInput("\x1b[B");
	assert.equal(timeout.active, false, "meaningful keypress must disable auto-continue timeout");
	assert.equal(timeout.stopCalls, 1);

	const press = createQuestionForm(t, sampleQuestions);
	const pressHeight = press.form.render(80).length;
	assert.equal(
		press.form.handleMouse(
			makeMouse({ type: "press", button: "left", x: 4, y: 3, height: pressHeight }),
		)?.handled,
		true,
	);
	assert.equal(press.timeout.active, false, "in-bounds option press must stop timeout");
	assert.equal(press.timeout.stopCalls, 1);

	const wheel = createQuestionForm(t, sampleQuestions);
	const wheelHeight = wheel.form.render(80).length;
	assert.equal(
		wheel.form.handleMouse(
			makeMouse({ type: "wheel", button: "none", x: 4, y: 3, height: wheelHeight, wheelDelta: 1 }),
		)?.handled,
		true,
	);
	assert.equal(
		wheel.timeout.active,
		true,
		"accidental wheel scroll must not disable auto-continue timeout",
	);
	assert.equal(wheel.timeout.stopCalls, 0);
});

await test("QuestionForm toggles, clears, and normalizes multi-select custom answers", (t) => {
	const question: NormalizedQuestion = {
		id: "q1",
		question: "Pick tools?",
		options: ["Alpha", "Beta"],
		multiSelect: true,
	};
	const { form, results } = createQuestionForm(t, [question]);
	const render = () => stripTerminalSequences(form.render(80).join("\n"));
	const type = (text: string) => {
		for (const char of text) {
			form.handleInput(char);
		}
	};

	form.handleInput("\x1b[B");
	form.handleInput("\x1b[B");
	assert.equal(form.option, 2);

	form.handleInput("\r");
	assert.equal(form.editing, true);
	type("Custom");
	form.handleInput("\r");
	assert.equal(form.editing, false);
	assert.deepEqual(form.answers.get("q1")?.selectedOptions, ["Custom"]);
	assert.match(render(), /☑ Type a custom answer: Custom/);

	// Space toggles an existing selected custom answer off without opening the editor.
	form.handleInput(" ");
	assert.equal(form.editing, false);
	assert.equal(form.answers.has("q1"), false);
	assert.equal(form.customAnswers.has("q1"), false);
	assert.doesNotMatch(render(), /Type a custom answer: Custom/);

	// Space on an unset custom row opens the editor; Enter + blank submit clears it.
	form.handleInput(" ");
	assert.equal(form.editing, true);
	type("Other");
	form.handleInput("\r");
	assert.deepEqual(form.answers.get("q1")?.selectedOptions, ["Other"]);

	form.handleInput("\r");
	assert.equal(form.editing, true);
	for (let index = 0; index < 5; index += 1) {
		form.handleInput("\x7f");
	}
	form.handleInput("\r");
	assert.equal(form.editing, false);
	assert.equal(form.answers.has("q1"), false);
	assert.equal(form.customAnswers.has("q1"), false);
	assert.match(render(), /✎ Type a custom answer/);

	form.handleInput(" ");
	assert.equal(form.editing, true);
	form.handleInput("\x1b");
	assert.equal(form.editing, false);

	// Custom text matching a listed option normalizes to that option.
	form.handleInput(" ");
	type("Alpha");
	form.handleInput("\r");
	assert.equal(form.answers.get("q1")?.wasCustom, false);
	assert.deepEqual(form.answers.get("q1")?.selectedOptions, ["Alpha"]);
	assert.equal(form.customAnswers.has("q1"), false);
	const normalized = render();
	assert.match(normalized, /☑ Alpha/);
	assert.match(normalized, /✎ Type a custom answer/);
	assert.doesNotMatch(normalized, /Type a custom answer: Alpha/);

	form.handleInput("\x1b[A");
	form.handleInput("\x1b[A");
	form.handleInput(" ");
	assert.equal(form.answers.has("q1"), false);
	form.handleInput(" ");
	assert.deepEqual(form.answers.get("q1")?.selectedOptions, ["Alpha"]);
	assert.equal(form.customAnswers.has("q1"), false);
	assert.doesNotMatch(render(), /Type a custom answer: Alpha/);
	assert.equal(results.length, 0);
});

await test("QuestionForm revisits single-select answers with saved cursor and marker", (t) => {
	const questions: NormalizedQuestion[] = [
		{ id: "q1", question: "First?", options: ["One", "Two"], multiSelect: false },
		{ id: "q2", question: "Second?", options: ["A", "B"], multiSelect: false },
	];
	const { form } = createQuestionForm(t, questions);
	form.handleInput("\x1b[B");
	assert.equal(form.option, 1);
	form.handleInput("\r");
	assert.equal(form.tab, 1);
	assert.equal(form.option, 0);

	form.handleInput("\x1b[D");
	assert.equal(form.tab, 0);
	assert.equal(form.option, 1);
	assert.match(stripTerminalSequences(form.render(80).join("\n")), /> 2\.✓ Two/);

	form.handleInput("\x1b[B");
	assert.equal(form.option, 2);
	form.handleInput("\r");
	for (const char of "Mine") {
		form.handleInput(char);
	}
	form.handleInput("\r");
	assert.equal(form.tab, 1);

	form.handleInput("\x1b[D");
	assert.equal(form.tab, 0);
	assert.equal(form.option, 2);
	assert.match(stripTerminalSequences(form.render(80).join("\n")), /> 3\.✓ Type a custom answer/);
});

await test("QuestionForm pages overflowing options with PageUp and PageDown", (t) => {
	const options = Array.from({ length: 30 }, (_, index) => `Option ${index + 1}`);
	const { form } = createQuestionForm(
		t,
		[{ id: "q1", question: "Choose?", options, multiSelect: false }],
		16,
	);
	const render = () => stripTerminalSequences(form.render(80).join("\n"));
	const renderedOptions = (page: string) =>
		Array.from(page.matchAll(/Option (\d+)/g), (match) => Number(match[1]));

	const first = render();
	assert.match(first, /pageUp\/pageDown page options/);
	assert.deepEqual(renderedOptions(first), [1, 2, 3, 4, 5, 6, 7, 8, 9]);

	form.handleInput("\x1b[6~");
	const second = render();
	assert.deepEqual(renderedOptions(second), [10, 11, 12, 13, 14, 15, 16, 17, 18]);
	assert.match(second, /> 10\.\s+Option 10/);

	form.handleInput("\x1b[6~");
	const third = render();
	assert.deepEqual(renderedOptions(third), [19, 20, 21, 22, 23, 24, 25, 26, 27]);
	assert.match(third, /> 19\.\s+Option 19/);

	form.handleInput("\x1b[5~");
	assert.deepEqual(renderedOptions(render()), [10, 11, 12, 13, 14, 15, 16, 17, 18]);
	form.handleInput("\x1b[5~");
	assert.deepEqual(renderedOptions(render()), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
	form.handleInput("\x1b[5~");
	assert.deepEqual(
		renderedOptions(render()),
		[1, 2, 3, 4, 5, 6, 7, 8, 9],
		"PageUp at the top must not wrap",
	);

	for (let index = 0; index < 5; index += 1) {
		form.handleInput("\x1b[6~");
	}
	assert.equal(form.option, options.length);
	const end = render();
	assert.deepEqual(renderedOptions(end), [23, 24, 25, 26, 27, 28, 29, 30]);
	assert.match(end, /> 31\.\s+Type a custom answer/);
});

await test("QuestionForm footer hints match the active tab and question type", (t) => {
	const questions: NormalizedQuestion[] = [
		{ id: "single", question: "Pick one?", options: ["A", "B"], multiSelect: false },
		{ id: "multi", question: "Pick many?", options: ["A", "B"], multiSelect: true },
	];
	const { form } = createQuestionForm(t, questions);
	const confirmKey = form.keyText("tui.select.confirm").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const tabs: readonly { expect: readonly RegExp[]; forbid: readonly RegExp[] }[] = [
		{
			expect: [new RegExp(`options • ${confirmKey} next/submit`)],
			forbid: [/Space toggle multi-select/],
		},
		{
			expect: [/options • Space toggle multi-select/],
			forbid: [],
		},
		{
			expect: [new RegExp(`${confirmKey} submit`)],
			forbid: [/Space toggle multi-select/, /options •/],
		},
	];
	for (const [index, { expect, forbid }] of tabs.entries()) {
		if (index > 0) {
			form.handleInput("\x1b[C");
		}
		const page = form.render(120).join("\n");
		for (const pattern of expect) {
			assert.match(page, pattern);
		}
		for (const pattern of forbid) {
			assert.doesNotMatch(page, pattern);
		}
	}
});

await test("QuestionForm sanitizes ANSI, OSC, and control sequences in model-generated text and previews", (t) => {
	const evilQuestion: NormalizedQuestion = {
		id: "q1\x1b[31m\x07",
		question:
			"Line 1 \x1b[31mRED\x1b[0m \x1b]8;;https://evil.invalid\x07click\x1b]8;;\x07\nLine 2 \x1b]0;pwn\x07\x9b32mok",
		options: [
			"Safe \x1b[1;35mMagenta\x1b[0m \x07opt",
			"\x1b]8;;https://bad.invalid\x07Link\x1b]8;;\x07",
		],
		multiSelect: false,
	};
	const evilAnswer: Answer = {
		id: evilQuestion.id,
		question: evilQuestion.question,
		answer: "Picked \x1b[41mBG\x1b[0m \x1b]0;title\x07\x07val",
		wasCustom: true,
	};
	const { form } = createQuestionForm(t, [
		evilQuestion,
		{ id: "q2", question: "Next?", options: ["Ok"], multiSelect: false },
	]);
	form.answers.set(evilQuestion.id, evilAnswer);
	form.invalidate();

	const questionPage = form.render(100).join("\n");
	assert.doesNotMatch(
		questionPage,
		/\x1b|\x07|\x9b/,
		"question page must leak zero raw escape/control chars",
	);
	assert.match(questionPage, /Line 1 RED click/);
	assert.match(questionPage, /Line 2/);
	assert.match(questionPage, /Safe Magenta\s+opt/);
	assert.match(questionPage, /Link/);
	assert.match(questionPage, /Current answer: Picked BG\s+val/);

	form.handleInput("\x1b[C");
	form.handleInput("\x1b[C");
	assert.equal(form.tab, 2);
	const reviewPage = form.render(100).join("\n");
	assert.doesNotMatch(
		reviewPage,
		/\x1b|\x07|\x9b/,
		"review page must leak zero raw escape/control chars",
	);
	assert.match(reviewPage, /Line 1 RED click/);
	assert.match(reviewPage, /Line 2\s+32mok/);
	assert.match(reviewPage, /\n\s+Answer: Picked BG\s+val/);
	assert.doesNotMatch(reviewPage, /\bq1\b/);
	assert.equal(stripTerminalSequences(reviewPage), reviewPage);
});
