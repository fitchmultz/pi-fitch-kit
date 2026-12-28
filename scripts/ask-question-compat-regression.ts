#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager as AppKeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	KeybindingsManager,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import askQuestion from "../extensions/ask-question.ts";
import { askWithKeyboard } from "../extensions/ask-question/ask-keyboard.ts";
import { buildFormPage, type FormView } from "../extensions/ask-question/form-page.ts";
import { QuestionForm } from "../extensions/ask-question/question-form.ts";
import { createQuestionObserver } from "../extensions/ask-question/question-observer.ts";
import type {
	Answer,
	NormalizedQuestion,
	QuestionResult,
	QuestionTimeout,
} from "../extensions/ask-question/types.ts";
import { disposeSession, jsonString, loadFactory, requireRecord } from "./test-harness.ts";

const makeTheme = (): Theme => {
	const stub = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: minimal Theme stub for deterministic TUI form layout tests.
	return stub as unknown as Theme;
};

const makeTui = (): {
	tui: TUI;
	listeners: Set<(data: string) => unknown>;
	renderRequests: () => number;
} => {
	let renders = 0;
	const listeners = new Set<(data: string) => unknown>();
	const stub = {
		terminal: { columns: 80, rows: 24 },
		requestRender: () => {
			renders += 1;
		},
		addInputListener: (listener: (data: string) => unknown) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: minimal TUI stub for QuestionForm unit tests.
		tui: stub as unknown as TUI,
		listeners,
		renderRequests: () => renders,
	};
};

const makePi = (): ExtensionAPI => {
	const stub = {
		on: () => () => undefined,
		events: {
			emit: () => undefined,
			on: () => () => undefined,
		},
	};
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: minimal ExtensionAPI stub for QuestionForm unit tests.
	return stub as unknown as ExtensionAPI;
};

const makeUi = (overrides: Partial<ExtensionContext["ui"]> = {}): ExtensionContext["ui"] => {
	const stub = {
		setWidget: () => undefined,
		notify: () => undefined,
		custom: async () => ({ answers: [], cancelled: true }),
		...overrides,
	};
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: minimal UI stub for ask-keyboard tests.
	return stub as unknown as ExtensionContext["ui"];
};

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
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: TUI KeybindingsManager satisfies the subset used by QuestionForm.
				const appKeys = new KeybindingsManager(TUI_KEYBINDINGS) as unknown as AppKeybindingsManager;
				await factory(tui, makeTheme(), appKeys, () => undefined);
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
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
		const loader = new DefaultResourceLoader({
			cwd: temp,
			agentDir: temp,
			settingsManager,
			extensionFactories: [askQuestion],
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
			const id1 = jsonString(queued1.id, "id1");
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
			const id2 = jsonString(queued2.id, "id2");
			assert.match(widget, /Reply out of band\?/);
			journal.appendCustomMessageEntry(
				"fitch-kit-question-reply",
				"User answered the pending question:\nReply out of band?\nAlpha",
				true,
				{ id: id2, questions: queued2.questions, answers: [], cancelled: false, timedOut: false },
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
			assert.equal(dismissAfterReply.dismissed, false);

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
	const makeView = (tab: number): FormView => ({
		questions: [evilQuestion],
		answers,
		customAnswers: new Map(),
		tab,
		option: 0,
		editing: false,
		showTabs: true,
		submitTab: 1,
		timeoutActive: true,
		mode: "wait",
		working: false,
		laterKey: undefined,
		theme: makeTheme(),
		keyText: (binding) => binding,
		current: () => (tab === 0 ? evilQuestion : undefined),
		choices: () => [...evilQuestion.options, "Type a custom answer"],
		customOption: () => "Type a custom answer",
		allAnswered: () => true,
		selectedSet: () => new Set(),
		renderEditor: () => [],
	});

	const questionPage = buildFormPage(makeView(0), 100).lines.join("\n");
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

	const reviewPage = buildFormPage(makeView(1), 100).lines.join("\n");
	assert.doesNotMatch(
		reviewPage,
		/\x1b|\x07|\x9b/,
		"review page must leak zero raw escape/control chars",
	);
	assert.match(reviewPage, /q1\s*: Picked BG\s+val/);
	assert.equal(stripTerminalSequences(reviewPage), reviewPage);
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
