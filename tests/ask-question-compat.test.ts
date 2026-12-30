#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	createAgentSession,
	DefaultResourceLoader,
	initTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type EventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	KeybindingsManager,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	TuiMainScreen,
	type Terminal,
	type TUI,
	type TuiInputListener,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import askQuestion from "../extensions/ask-question.ts";
import { askWithDialogs, type DialogUi } from "../extensions/ask-question/ask-dialogs.ts";
import { askWithKeyboard, type QuestionUi } from "../extensions/ask-question/ask-keyboard.ts";
import type { QuestionDraft } from "../extensions/ask-question/form-answers.ts";
import {
	buildFormPage,
	type FormTheme,
	type FormView,
} from "../extensions/ask-question/form-page.ts";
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
import { PREVIEW_SECTIONS_EVENT } from "../extensions/system-prompt-preview.ts";
import {
	disposeSession,
	drivenHandlers,
	jsonString,
	loadFactory,
	requireRecord,
} from "./support/test-harness.test-support.ts";

const makeTheme = (): FormTheme => ({
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
});

const makeTerminal = (columns: number, rows: number): Terminal => ({
	start: () => undefined,
	stop: () => undefined,
	drainInput: async () => undefined,
	write: () => undefined,
	get columns() {
		return columns;
	},
	get rows() {
		return rows;
	},
	get kittyProtocolActive() {
		return false;
	},
	moveBy: () => undefined,
	hideCursor: () => undefined,
	showCursor: () => undefined,
	clearLine: () => undefined,
	clearFromCursor: () => undefined,
	clearScreen: () => undefined,
	setTitle: () => undefined,
	setProgress: () => undefined,
	setProgramStatus: () => undefined,
});

class TestTui extends TuiMainScreen {
	readonly listeners = new Set<TuiInputListener>();
	renders = 0;

	constructor(rows = 24) {
		super(makeTerminal(80, rows));
	}

	override requestRender(_force?: boolean): void {
		this.renders += 1;
	}

	override addInputListener(listener: TuiInputListener): () => void {
		this.listeners.add(listener);
		const unsubscribe = super.addInputListener(listener);
		return () => {
			this.listeners.delete(listener);
			unsubscribe();
		};
	}
}

const makeTui = (
	rows = 24,
): {
	tui: TUI;
	listeners: Set<TuiInputListener>;
	renderRequests: () => number;
} => {
	const tui = new TestTui(rows);
	return {
		tui,
		listeners: tui.listeners,
		renderRequests: () => tui.renders,
	};
};

const makePi = (): QuestionPi => ({
	on: () => () => undefined,
	events: {
		emit: () => undefined,
		on: () => () => undefined,
	},
});

const makeUi = (overrides: Partial<QuestionUi & DialogUi> = {}): QuestionUi & DialogUi => ({
	setWidget: () => undefined,
	custom: async () => ({ answers: [], cancelled: true }),
	select: async () => undefined,
	input: async () => undefined,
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

async function openQuestionSession(
	temp: string,
	journal: SessionManager,
	fixtures: ((pi: ExtensionAPI) => void)[] = [],
	eventBus?: EventBus,
) {
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const loader = new DefaultResourceLoader({
		cwd: temp,
		agentDir: temp,
		settingsManager,
		...(eventBus ? { eventBus } : {}),
		extensionFactories: [askQuestion, ...fixtures],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const { session } = await createAgentSession({
		cwd: temp,
		agentDir: temp,
		modelRuntime,
		settingsManager,
		sessionManager: journal,
		resourceLoader: loader,
		tools: [],
	});
	return { session, loader };
}

const makeQuestionForm = (questions: NormalizedQuestion[], rows = 24) => {
	const pi = makePi();
	const observer = createQuestionObserver(pi);
	const { tui } = makeTui(rows);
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
	return { form, results };
};

const makeFormView = (
	questions: NormalizedQuestion[],
	tab: number,
	answers: Map<string, Answer> = new Map(),
): FormView => {
	const current = questions[tab];
	const choices = [...(current?.options ?? []), "Type a custom answer"];
	return {
		questions,
		answers,
		customAnswers: new Map(),
		tab,
		option: 0,
		editing: false,
		showTabs: true,
		submitTab: questions.length,
		timeoutActive: true,
		mode: "wait",
		working: false,
		laterKey: undefined,
		theme: makeTheme(),
		keyText: (binding) => binding,
		current: () => questions[tab],
		choices: () => choices,
		customOption: () => "Type a custom answer",
		allAnswered: () => true,
		selectedSet: () => new Set(),
		renderEditor: () => [],
	};
};

await test("askWithKeyboard catches cancelPendingUI AbortError and returns clean cancelled result", async () => {
	const pi = makePi();
	const observer = createQuestionObserver(pi);

	// 1. DOMException("UI is reloading", "AbortError") as emitted by Fitch Pi cancelPendingUI()
	const reloadResult = await askWithKeyboard({
		questions: sampleQuestions,
		ui: makeUi({
			custom: async () => {
				throw new DOMException("UI is reloading", "AbortError");
			},
		}),
		pi,
		observer,
		presentation: { mode: "wait", promptId: "p1", summary: "Pick?" },
		timeout: makeTimeout(),
		signal: undefined,
	});
	assert.deepEqual(reloadResult, { answers: [], cancelled: true });

	// 2. Node ABORT_ERR style error
	const abortErrCodeResult = await askWithKeyboard({
		questions: sampleQuestions,
		ui: makeUi({
			custom: async () => {
				const err = new Error("aborted");
				Object.assign(err, { code: "ABORT_ERR" });
				throw err;
			},
		}),
		pi,
		observer,
		presentation: { mode: "wait", promptId: "p2", summary: "Pick?" },
		timeout: makeTimeout(),
		signal: undefined,
	});
	assert.deepEqual(abortErrCodeResult, { answers: [], cancelled: true });

	// 3. Rejection after signal aborted (even with a non-AbortError reason) + stale setWidget in release()
	const controller = new AbortController();
	let stale = false;
	const { tui } = makeTui();
	const staleResult = await askWithKeyboard({
		questions: sampleQuestions,
		ui: makeUi({
			setWidget: () => {
				if (stale) {
					throw new Error("This extension ctx is stale after session replacement or reload.");
				}
			},
			custom: async (factory) => {
				await factory(tui, makeTheme(), new KeybindingsManager(TUI_KEYBINDINGS), () => undefined);
				stale = true;
				controller.abort(new Error("session replaced"));
				throw new Error("session replaced");
			},
		}),
		pi,
		observer,
		presentation: { mode: "wait", promptId: "p3", summary: "Pick?" },
		timeout: makeTimeout(),
		signal: controller.signal,
	});
	assert.deepEqual(staleResult, { answers: [], cancelled: true });

	// 4. Genuine non-abort error when signal is NOT aborted still propagates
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
			presentation: { mode: "wait", promptId: "p4", summary: "Pick?" },
			timeout: makeTimeout(),
			signal: new AbortController().signal,
		}),
		/unexpected renderer crash/,
	);
});

await test("pending.ts reconciles out-of-band dismissal, reply, and pending entries without session_start/session_tree", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-ask-pending-compat-"));
	try {
		const journal = SessionManager.inMemory(temp);
		const { session } = await openQuestionSession(temp, journal);
		let widget = "";
		let dialogAborted = false;
		const dialogOpened = Promise.withResolvers<undefined>();
		try {
			await session.bindExtensions({
				mode: "rpc",
				uiContext: {
					...session.extensionRunner.createContext().ui,
					setWidget: (_key, content) => {
						widget = Array.isArray(content) ? content.join("\n") : "";
					},
					select: async (_title, _options, opts) => {
						dialogOpened.resolve(undefined);
						return new Promise<string | undefined>((resolveSelect) => {
							opts?.signal?.addEventListener(
								"abort",
								() => {
									dialogAborted = true;
									resolveSelect(undefined);
								},
								{ once: true },
							);
						});
					},
				},
				onError: ({ error }) => assert.fail(error),
			});
			const runner = session.extensionRunner;
			const tool = runner.getToolDefinition("ask_question");
			const answerCmd = runner.getCommand("answer");
			assert.ok(tool && answerCmd);

			// 1. Queue a pending question and start answering it.
			const queued1 = requireRecord(
				(
					await tool.execute(
						"q1",
						{ delivery: "steer", question: "Dismiss out of band?", options: ["Yes", "No"] },
						undefined,
						undefined,
						runner.createToolContext("q1", undefined),
					)
				).details,
				"queued question 1",
			);
			const id1 = jsonString(queued1["id"], "id1");
			assert.match(widget, /Dismiss out of band\?/);

			const answerRun = answerCmd.handler("", runner.createCommandContext());
			await dialogOpened.promise;

			// Write an out-of-band dismissal entry directly to the session branch (no session_start/session_tree).
			journal.appendCustomEntry("fitch-kit-question-dismissal", id1);
			await runner.emit({ type: "agent_settled", aborted: false });
			await answerRun;
			assert.equal(dialogAborted, true, "out-of-band dismissal must abort active answer dialog");
			assert.equal(widget, "", "out-of-band dismissal must clear the pending widget");

			// 2. Unrelated entries after syncing must still short-circuit without getBranch().
			const getBranch = t.mock.method(journal, "getBranch");
			journal.appendCustomEntry("unrelated-note", { ok: true });
			await runner.emit({ type: "agent_settled", aborted: false });
			assert.equal(
				getBranch.mock.callCount(),
				0,
				"unrelated entries must not trigger a full getBranch() scan",
			);
			getBranch.mock.restore();

			// 3. Queue another question, then write an out-of-band reply directly to the branch.
			const queued2 = requireRecord(
				(
					await tool.execute(
						"q2",
						{ delivery: "steer", question: "Reply out of band?", options: ["Alpha", "Beta"] },
						undefined,
						undefined,
						runner.createToolContext("q2", undefined),
					)
				).details,
				"queued question 2",
			);
			const id2 = jsonString(queued2["id"], "id2");
			assert.match(widget, /Reply out of band\?/);
			journal.appendCustomMessageEntry(
				"fitch-kit-question-reply",
				"User answered the pending question:\nReply out of band?\nAlpha",
				true,
				{
					id: id2,
					questions: queued2["questions"],
					answers: [],
					cancelled: false,
					timedOut: false,
				},
			);
			await runner.emit({ type: "agent_settled", aborted: false });
			assert.equal(widget, "", "out-of-band reply must reconcile and clear the pending widget");

			// Dismiss tool call on already-replied ID must report missing without session_tree.
			const dismissAfterReply = requireRecord(
				(
					await tool.execute(
						"dismiss-after-reply",
						{ dismissId: id2 },
						undefined,
						undefined,
						runner.createToolContext("dismiss-after-reply", undefined),
					)
				).details,
				"dismiss result",
			);
			assert.equal(dismissAfterReply["dismissed"], false);

			// 4. Out-of-band pending entry written directly to branch is also picked up.
			const id3 = "out-of-band-pending-3";
			journal.appendCustomEntry("fitch-kit-pending-question", {
				sessionId: journal.getSessionId(),
				id: id3,
				questions: [
					{
						id: "question_1",
						question: "Queued out of band?",
						options: ["OK"],
						multiSelect: false,
					},
				],
			});
			await runner.emit({ type: "agent_settled", aborted: false });
			assert.match(widget, /Queued out of band\?/);

			// Padded dismissId trims once for lookup and echoes the trimmed id.
			const paddedDismiss = requireRecord(
				(
					await tool.execute(
						"dismiss-padded",
						{ dismissId: `  ${id3}  ` },
						undefined,
						undefined,
						runner.createToolContext("dismiss-padded", undefined),
					)
				).details,
				"padded dismiss",
			);
			assert.equal(paddedDismiss["dismissed"], true);
			assert.equal(paddedDismiss["id"], id3);
		} finally {
			await disposeSession(session);
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("QuestionForm markInteraction ignores stray mouse motion, out-of-bounds events, and non-meaningful inputs", () => {
	const pi = makePi();
	const observer = createQuestionObserver(pi);

	const createForm = () => {
		const { tui } = makeTui();
		const timeout = makeTimeout();
		const results: QuestionResult[] = [];
		const form = new QuestionForm(
			{
				questions: sampleQuestions,
				promptId: "mouse-test",
				ui: makeUi(),
				pi,
				observer,
				presentation: { mode: "wait", promptId: "mouse-test", summary: "Pick?" },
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
		const lines = form.render(80);
		return { form, timeout, results, height: lines.length };
	};

	// Stray mouse events must NOT stop the 10-minute auto-continue timeout.
	{
		const { form, timeout, height } = createForm();
		try {
			// Mouse hover/move inside bounds
			assert.equal(
				form.handleMouse(makeMouse({ type: "move", button: "none", x: 5, y: 2, height })),
				undefined,
			);
			// Mouse drag/release inside bounds
			assert.equal(
				form.handleMouse(makeMouse({ type: "drag", button: "left", x: 5, y: 2, height })),
				undefined,
			);
			assert.equal(
				form.handleMouse(makeMouse({ type: "release", button: "left", x: 5, y: 2, height })),
				undefined,
			);
			// Out-of-bounds press, click, and wheel
			assert.equal(
				form.handleMouse(makeMouse({ type: "press", button: "left", x: -1, y: 2, height })),
				undefined,
			);
			assert.equal(
				form.handleMouse(makeMouse({ type: "press", button: "left", x: 80, y: 2, height })),
				undefined,
			);
			assert.equal(
				form.handleMouse(makeMouse({ type: "click", button: "left", x: 2, y: -1, height })),
				undefined,
			);
			assert.equal(
				form.handleMouse(makeMouse({ type: "click", button: "left", x: 2, y: height, height })),
				undefined,
			);
			assert.equal(
				form.handleMouse(
					makeMouse({ type: "wheel", button: "none", x: 2, y: height + 2, height, wheelDelta: 1 }),
				),
				undefined,
			);
			// Zero-delta wheel inside bounds
			assert.equal(
				form.handleMouse(
					makeMouse({ type: "wheel", button: "none", x: 2, y: 2, height, wheelDelta: 0 }),
				),
				undefined,
			);
			assert.equal(
				timeout.active,
				true,
				"stray mouse events must not disable auto-continue timeout",
			);
			assert.equal(timeout.stopCalls, 0);

			// Stray non-meaningful inputs must NOT stop the timeout.
			form.handleInput("");
			form.handleInput("\x1b[I"); // focus in
			form.handleInput("\x1b[O"); // focus out
			form.handleInput("\x1b[<35;10;5M"); // raw SGR mouse motion
			form.handleInput("\x1b[97;1:3u"); // Kitty key release
			form.handleInput("z"); // unbound key while not editing
			assert.equal(
				timeout.active,
				true,
				"stray/unbound input must not disable auto-continue timeout",
			);
			assert.equal(timeout.stopCalls, 0);

			// Real navigation keypress DOES stop the timeout.
			form.handleInput("\x1b[B"); // Down arrow
			assert.equal(timeout.active, false, "meaningful keypress must disable auto-continue timeout");
			assert.equal(timeout.stopCalls, 1);
		} finally {
			form.release();
		}
	}

	// Real in-bounds option press stops the timeout.
	{
		const { form, timeout, height } = createForm();
		try {
			const result = form.handleMouse(
				makeMouse({ type: "press", button: "left", x: 4, y: 3, height }),
			);
			assert.equal(result?.handled, true);
			assert.equal(timeout.active, false, "in-bounds option press must stop timeout");
			assert.equal(timeout.stopCalls, 1);
		} finally {
			form.release();
		}
	}

	// In-bounds wheel scrolls the form without killing the auto-continue timeout.
	{
		const { form, timeout, height } = createForm();
		try {
			const result = form.handleMouse(
				makeMouse({ type: "wheel", button: "none", x: 4, y: 3, height, wheelDelta: 1 }),
			);
			assert.equal(result?.handled, true);
			assert.equal(
				timeout.active,
				true,
				"accidental wheel scroll must not disable auto-continue timeout",
			);
			assert.equal(timeout.stopCalls, 0);
		} finally {
			form.release();
		}
	}
});

await test("QuestionForm toggles and clears multi-select custom answers with Space and Enter", () => {
	const question: NormalizedQuestion = {
		id: "q1",
		question: "Pick tools?",
		options: ["Alpha", "Beta"],
		multiSelect: true,
	};
	const { form, results } = makeQuestionForm([question]);
	try {
		const render = () => stripTerminalSequences(form.render(80).join("\n"));
		form.handleInput("\x1b[B");
		form.handleInput("\x1b[B");
		assert.equal(form.option, 2);

		// Enter edits the custom row.
		form.handleInput("\r");
		assert.equal(form.editing, true);
		for (const char of "Custom") {
			form.handleInput(char);
		}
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

		// Space on the custom row with no custom answer opens the editor.
		form.handleInput(" ");
		assert.equal(form.editing, true);
		for (const char of "Other") {
			form.handleInput(char);
		}
		form.handleInput("\r");
		assert.deepEqual(form.answers.get("q1")?.selectedOptions, ["Other"]);

		// Enter edits the existing custom answer; blank submit clears it.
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

		// A custom answer matching a listed option normalizes to that choice.
		form.handleInput(" ");
		assert.equal(form.editing, true);
		for (const char of "Alpha") {
			form.handleInput(char);
		}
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
	} finally {
		form.release();
	}
});

await test("QuestionForm revisits single-select answers with saved cursor and marker", () => {
	const questions: NormalizedQuestion[] = [
		{ id: "q1", question: "First?", options: ["One", "Two"], multiSelect: false },
		{ id: "q2", question: "Second?", options: ["A", "B"], multiSelect: false },
	];
	const { form } = makeQuestionForm(questions);
	try {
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
	} finally {
		form.release();
	}
});

await test("QuestionForm pages overflowing options with PageUp and PageDown", () => {
	const options = Array.from({ length: 30 }, (_, index) => `Option ${index + 1}`);
	const { form } = makeQuestionForm(
		[{ id: "q1", question: "Choose?", options, multiSelect: false }],
		16,
	);
	const render = () => stripTerminalSequences(form.render(80).join("\n"));
	const renderedOptions = (page: string) =>
		Array.from(page.matchAll(/Option (\d+)/g), (match) => Number(match[1]));
	try {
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
	} finally {
		form.release();
	}
});

await test("form-page footer hints match the active tab and question type", () => {
	const single: NormalizedQuestion = {
		id: "single",
		question: "Pick one?",
		options: ["A", "B"],
		multiSelect: false,
	};
	const multi: NormalizedQuestion = {
		id: "multi",
		question: "Pick many?",
		options: ["A", "B"],
		multiSelect: true,
	};
	const singlePage = buildFormPage(makeFormView([single, multi], 0), 120).lines.join("\n");
	assert.doesNotMatch(singlePage, /Space toggle multi-select/);
	assert.match(singlePage, /options • tui\.select\.confirm next\/submit/);

	const multiPage = buildFormPage(makeFormView([single, multi], 1), 120).lines.join("\n");
	assert.match(multiPage, /options • Space toggle multi-select/);

	const submitPage = buildFormPage(makeFormView([single, multi], 2), 120).lines.join("\n");
	assert.doesNotMatch(submitPage, /Space toggle multi-select/);
	assert.doesNotMatch(submitPage, /options •/);
	assert.match(submitPage, /tui\.select\.confirm submit/);
});

await test("askWithDialogs returns to choices when nested note or custom inputs are canceled", async () => {
	const question: NormalizedQuestion = {
		id: "choice",
		question: "Pick?",
		options: ["Alpha", "Beta"],
		multiSelect: false,
	};
	const ui = (selects: (string | undefined)[], inputs: (string | undefined)[]): DialogUi =>
		makeUi({
			select: async (_title, _options) => selects.shift(),
			input: async () => inputs.shift(),
		});
	const customTimeout = makeTimeout();
	let customInputActive: boolean | undefined;
	const customSelects = ["Type a custom answer", "Alpha"];
	const customCancel = await askWithDialogs(
		[question],
		makeUi({
			select: async (_title, _options) => customSelects.shift(),
			input: async () => {
				customInputActive = customTimeout.active;
				return;
			},
		}),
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
		makeUi({
			select: async (_title, _options) => {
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
		}),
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
	const topCancel = await askWithDialogs([question], ui([undefined], []), cancelTimeout, undefined);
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
		makeUi({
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
		}),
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
		makeUi({
			select: async (_title, choices) => {
				const next = resumeChoices.shift();
				if (next !== undefined) {
					assert.ok(choices.includes(next), `expected menu choice ${next}`);
				}
				return next;
			},
			input: async () => undefined,
		}),
		makeTimeout(),
		undefined,
		false,
		{ draft, saveDraft: () => undefined },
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

await test("form-page.ts sanitizes ANSI, OSC, and control sequences in model-generated text and previews", () => {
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
	const answers = new Map<string, Answer>([[evilQuestion.id, evilAnswer]]);
	const questionPage = buildFormPage(makeFormView([evilQuestion], 0, answers), 100).lines.join(
		"\n",
	);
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

	const reviewPage = buildFormPage(makeFormView([evilQuestion], 1, answers), 100).lines.join("\n");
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

await test("RPC /answer resumes partial answers after a blocking question and reports a queued reply", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-ask-rpc-draft-"));
	try {
		const journal = SessionManager.inMemory(temp);
		const { session } = await openQuestionSession(temp, journal);
		try {
			const notifications: string[] = [];
			const asked: string[] = [];
			let holdDestination = true;
			const destinationStarted = Promise.withResolvers<undefined>();
			const base = session.extensionRunner.createContext().ui;
			await session.bindExtensions({
				mode: "rpc",
				uiContext: {
					...base,
					notify: (message: string) => {
						notifications.push(message);
					},
					select: async (title, _options, opts) => {
						asked.push(title);
						if (title === "Format?") {
							return "CSV";
						}
						if (title === "Destination?") {
							if (holdDestination) {
								holdDestination = false;
								destinationStarted.resolve(undefined);
								return new Promise<string | undefined>((resolve) => {
									opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
								});
							}
							return "Local";
						}
						if (title === "Blocking?") {
							return "Yes";
						}
						return;
					},
				},
				onError: ({ error }) => assert.fail(error),
			});
			const send = t.mock.method(session, "sendCustomMessage", async () => {});
			const runner = session.extensionRunner;
			const tool = runner.getToolDefinition("ask_question");
			const answerCmd = runner.getCommand("answer");
			assert.ok(tool && answerCmd);
			const queued = requireRecord(
				(
					await tool.execute(
						"queue",
						{
							delivery: "steer",
							questions: [
								{ question: "Format?", options: ["CSV", "JSON"] },
								{ question: "Destination?", options: ["Local", "Cloud"] },
							],
						},
						undefined,
						undefined,
						runner.createToolContext("queue", undefined),
					)
				).details,
				"queued request",
			);
			assert.equal(queued["pending"], true);
			const answerRun = answerCmd.handler("", runner.createCommandContext());
			await destinationStarted.promise;
			assert.deepEqual(asked, ["Format?", "Destination?"]);

			await tool.execute(
				"blocking",
				{ question: "Blocking?", options: ["Yes"] },
				undefined,
				undefined,
				runner.createToolContext("blocking", undefined),
			);
			await answerRun;
			assert.equal(send.mock.callCount(), 0, "aborted /answer must not deliver partial answers");
			assert.deepEqual(asked, ["Format?", "Destination?", "Blocking?"]);

			asked.length = 0;
			await answerCmd.handler("", runner.createCommandContext());
			assert.deepEqual(asked, ["Destination?"], "resume must not re-ask answered questions");
			assert.equal(send.mock.callCount(), 1);
			const message = requireRecord(send.mock.calls[0]?.arguments[0], "queued reply");
			assert.deepEqual(message["details"], {
				id: queued["id"],
				questions: queued["questions"],
				answers: [
					{ id: "question_1", question: "Format?", answer: "CSV", wasCustom: false },
					{ id: "question_2", question: "Destination?", answer: "Local", wasCustom: false },
				],
				cancelled: false,
				timedOut: false,
			});

			await answerCmd.handler("", runner.createCommandContext());
			assert.equal(notifications.at(-1), "The previous answer is waiting for delivery.");
		} finally {
			await disposeSession(session);
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("grill-me keeps RPC status and skips guidance and preview for delegated headless children", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-ask-grill-"));
	const previousParent = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	try {
		const journal = SessionManager.inMemory(temp);
		journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
		let emitPreview: ((payload: unknown) => void) | undefined;
		const { session, loader } = await openQuestionSession(temp, journal, [
			(pi) => {
				emitPreview = (payload) => {
					pi.events.emit(PREVIEW_SECTIONS_EVENT, payload);
				};
			},
		]);
		try {
			const statusCalls: Array<[string, string | undefined]> = [];
			initTheme("dark", false);
			const base = session.extensionRunner.createContext().ui;
			await session.bindExtensions({
				mode: "rpc",
				uiContext: {
					...base,
					setStatus: (key, text) => {
						statusCalls.push([key, text]);
					},
				},
				onError: ({ error }) => assert.fail(error),
			});
			assert.ok(
				statusCalls.some(
					([key, text]) => key === "ask-question.grill-me" && text?.includes("grill-mode") === true,
				),
				"RPC clients must receive persistent grill-me status",
			);

			const extension = loader
				.getExtensions()
				.extensions.find(({ commands }) => commands.has("grill-me"));
			assert.ok(extension);
			const handlers = drivenHandlers(extension);
			const beforeAgentStart = handlers["before_agent_start"]?.at(-1);
			assert.ok(beforeAgentStart);
			process.env["PI_INTERCOM_PARENT_SESSION_ID"] = "parent-session";
			const headless = { hasUI: false, mode: "rpc" };
			const headlessSections: Record<string, string> = {};
			const headlessEvent = {
				systemPrompt: "base",
				systemPromptOptions: { sections: headlessSections },
			};
			assert.equal(await beforeAgentStart(headlessEvent, headless), undefined);
			assert.equal(headlessSections["grill_me"], undefined);
			emitPreview?.({ ctx: headless, sections: headlessSections });
			assert.equal(headlessSections["grill_me"], undefined);

			const interactive = { hasUI: true, mode: "rpc" };
			const interactiveSections: Record<string, string> = {};
			emitPreview?.({ ctx: interactive, sections: interactiveSections });
			assert.match(interactiveSections["grill_me"] ?? "", /grill-me mode is active/);
			const interactiveEventSections: Record<string, string> = {};
			const interactiveEvent = {
				systemPrompt: "base",
				systemPromptOptions: { sections: interactiveEventSections },
			};
			await beforeAgentStart(interactiveEvent, interactive);
			assert.match(interactiveEventSections["grill_me"] ?? "", /grill-me mode is active/);
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			await disposeSession(session);
		}
	} finally {
		if (previousParent === undefined) {
			delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
		} else {
			process.env["PI_INTERCOM_PARENT_SESSION_ID"] = previousParent;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("ask_question resets blocking state when setBlocking throws on an invalidated UI", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-ask-blocking-throw-"));
	try {
		const journal = SessionManager.inMemory(temp);
		const { session } = await openQuestionSession(temp, journal);
		try {
			let failWidget = false;
			const notifications: string[] = [];
			const selected: string[] = [];
			const base = session.extensionRunner.createContext().ui;
			await session.bindExtensions({
				mode: "rpc",
				uiContext: {
					...base,
					setWidget: () => {
						if (failWidget) {
							throw new Error("UI proxy invalidated");
						}
					},
					notify: (message: string) => {
						notifications.push(message);
					},
					select: async (title) => {
						selected.push(title);
						return "Yes";
					},
				},
				onError: ({ error }) => assert.fail(error),
			});
			t.mock.method(session, "sendCustomMessage", async () => {});
			const runner = session.extensionRunner;
			const tool = runner.getToolDefinition("ask_question");
			const answerCmd = runner.getCommand("answer");
			assert.ok(tool && answerCmd);

			await tool.execute(
				"q-pending",
				{ delivery: "steer", question: "Pending question?", options: ["Yes", "No"] },
				undefined,
				undefined,
				runner.createToolContext("q-pending", undefined),
			);

			failWidget = true;
			await assert.rejects(
				tool.execute(
					"q-blocking-throw",
					{ question: "Blocking question?", options: ["Yes", "No"] },
					undefined,
					undefined,
					runner.createToolContext("q-blocking-throw", undefined),
				),
				/UI proxy invalidated/,
			);

			// Once UI recovers, blocking must have been reset so /answer is not wedged.
			failWidget = false;
			await answerCmd.handler("", runner.createCommandContext());
			assert.deepEqual(selected, ["Pending question?"]);
			assert.equal(
				notifications.includes("Finish the current question first."),
				false,
				"blocking state must be cleared in finally when setBlocking throws",
			);
		} finally {
			await disposeSession(session);
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("ask_question emits active: false and clears blocking when blocking-prompt listeners throw", async (t) => {
	for (const throwOn of ["open", "close"] as const) {
		const temp = mkdtempSync(join(tmpdir(), `pi-ask-blocking-event-${throwOn}-`));
		try {
			const handlers = new Map<string, Set<(data: unknown) => void>>();
			const eventBus: EventBus = {
				emit(channel, data) {
					for (const handler of handlers.get(channel) ?? []) {
						handler(data);
					}
				},
				on(channel, handler) {
					let set = handlers.get(channel);
					if (!set) {
						set = new Set();
						handlers.set(channel, set);
					}
					set.add(handler);
					return () => {
						set.delete(handler);
					};
				},
			};
			const observed: Array<{ active: boolean; id: string }> = [];
			let activeThrow: "open" | "close" | undefined;
			eventBus.on("pi-fitch-kit:blocking-prompt", (payload) => {
				const record = requireRecord(payload, "blocking prompt payload");
				const active = record["active"];
				const id = record["id"];
				if (typeof active !== "boolean" || typeof id !== "string") {
					assert.fail("Expected boolean active and string id on blocking-prompt payload");
				}
				observed.push({ active, id });
			});
			eventBus.on("pi-fitch-kit:blocking-prompt", (payload) => {
				const record = requireRecord(payload, "blocking prompt payload");
				if (activeThrow === "open" && record["active"] === true) {
					throw new Error("listener failed on open");
				}
				if (activeThrow === "close" && record["active"] === false) {
					throw new Error("listener failed on close");
				}
			});

			const journal = SessionManager.inMemory(temp);
			const { session } = await openQuestionSession(temp, journal, [], eventBus);
			try {
				const notifications: string[] = [];
				const selected: string[] = [];
				const base = session.extensionRunner.createContext().ui;
				await session.bindExtensions({
					mode: "rpc",
					uiContext: {
						...base,
						notify: (message: string) => {
							notifications.push(message);
						},
						select: async (title) => {
							selected.push(title);
							return "Yes";
						},
					},
					onError: ({ error }) => assert.fail(error),
				});
				t.mock.method(session, "sendCustomMessage", async () => {});
				const runner = session.extensionRunner;
				const tool = runner.getToolDefinition("ask_question");
				const answerCmd = runner.getCommand("answer");
				assert.ok(tool && answerCmd);

				await tool.execute(
					`q-pending-${throwOn}`,
					{ delivery: "steer", question: `Pending ${throwOn}?`, options: ["Yes", "No"] },
					undefined,
					undefined,
					runner.createToolContext(`q-pending-${throwOn}`, undefined),
				);

				activeThrow = throwOn;
				await assert.rejects(
					tool.execute(
						`q-throw-${throwOn}`,
						{ question: `Throw on ${throwOn}?`, options: ["Yes", "No"] },
						undefined,
						undefined,
						runner.createToolContext(`q-throw-${throwOn}`, undefined),
					),
					new RegExp(`listener failed on ${throwOn}`),
				);
				const opened = observed.at(0);
				assert.ok(opened !== undefined);
				assert.deepEqual(observed, [
					{ active: true, id: opened.id },
					{ active: false, id: opened.id },
				]);

				activeThrow = undefined;
				selected.length = 0;
				await answerCmd.handler("", runner.createCommandContext());
				assert.deepEqual(selected, [`Pending ${throwOn}?`]);
				assert.equal(
					notifications.includes("Finish the current question first."),
					false,
					`blocking state must be cleared when blocking-prompt listener throws on ${throwOn}`,
				);
			} finally {
				await disposeSession(session);
			}
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}
});

// Keep loadFactory referenced cleanly for host-compatibility smoke of ask-question factory.
await test("ask-question factory loads cleanly", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-ask-load-"));
	try {
		const loaded = await loadFactory(temp, askQuestion);
		assert.equal(loaded.extensions.length, 1);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
