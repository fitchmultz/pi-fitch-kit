import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	initTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type EventBus,
} from "@earendil-works/pi-coding-agent";
import askQuestion from "../extensions/ask-question.ts";
import { QUESTION_TIMEOUT_MS } from "../extensions/ask-question/types.ts";
import { PREVIEW_SECTIONS_EVENT } from "../extensions/system-prompt-preview.ts";
import {
	makeSession,
	preparedPrompt,
	recordBlockingPrompts,
	removedCwd,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import { disposeSession, jsonString, requireRecord } from "./support/test-harness.test-support.ts";

function withEnv(t: TestContext, key: string, value: string): void {
	const previous = process.env[key];
	process.env[key] = value;
	t.after(() => {
		if (previous === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = previous;
		}
	});
}

async function openAskQuestionSessionWithBus(t: TestContext, eventBus: EventBus) {
	const temp = mkdtempSync(join(tmpdir(), "pi-ask-bus-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const loader = new DefaultResourceLoader({
		cwd: temp,
		agentDir: temp,
		settingsManager,
		eventBus,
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
		sessionManager: SessionManager.inMemory(temp),
		resourceLoader: loader,
		tools: [],
	});
	return session;
}

await test("ask_question prepares list precedence and omits null optional arguments", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("ask_question");
		assert.ok(tool?.prepareArguments !== undefined);

		const listQuestion = { id: "target", question: "Which project?", options: ["This one"] };
		const cases: readonly {
			input: Record<string, unknown>;
			expected: Record<string, unknown>;
		}[] = [
			{
				input: { questions: [listQuestion], question: 123, options: { ignored: true } },
				expected: { questions: [listQuestion] },
			},
			{
				input: { question: "Which venue?", options: null },
				expected: { question: "Which venue?" },
			},
			{
				input: { question: "Which venue?", questions: null, options: ["A", "B"] },
				expected: { question: "Which venue?", options: ["A", "B"] },
			},
			{
				input: {
					question: null,
					questions: [{ question: "Which venue?", id: null, multiSelect: null, options: null }],
				},
				expected: { questions: [{ question: "Which venue?" }] },
			},
		];

		for (const { input, expected } of cases) {
			assert.deepEqual(await tool.prepareArguments(input), expected);
		}

		const prepared = await tool.prepareArguments({
			questions: [listQuestion],
			question: 123,
			options: { ignored: true },
		});
		const output = await tool.execute(
			"list-precedence",
			prepared,
			undefined,
			undefined,
			runner.createToolContext("list-precedence", undefined),
		);
		assert.deepEqual(output.details, {
			questions: [{ ...listQuestion, multiSelect: false }],
			answers: [],
			cancelled: true,
			timedOut: false,
		});
	} finally {
		await disposeSession(session);
	}
});

await test("ask_question executes without an existing cwd and defaults null id and options", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(
		cwd,
		SessionManager.inMemory(cwd),
		["ask-question"],
		[removedCwd],
	);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("ask_question");
		assert.ok(tool?.prepareArguments !== undefined);
		const context = runner.createToolContext("optional-arguments", undefined);
		const result = await tool.execute(
			"optional-arguments",
			await tool.prepareArguments({
				questions: [{ question: "Which venue?", id: null, options: null }],
			}),
			undefined,
			undefined,
			{
				...context,
				hasUI: true,
				mode: "rpc",
				ui: {
					...context.ui,
					select: async (_title: string, menu: string[]) => {
						assert.equal(menu.length, 1, "Only the free-text choice is shown");
						return menu[0];
					},
					input: async () => "Cinema",
				},
			},
		);
		assert.deepEqual(requireRecord(result.details, "ask_question result")["answers"], [
			{ id: "question_1", question: "Which venue?", answer: "Cinema", wasCustom: true },
		]);
	} finally {
		await disposeSession(session);
	}
});

await test("codemode journals only completed answers and pending receipts before its toolResult", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	const { session } = await makeSession(
		cwd,
		journal,
		["ask-question"],
		[(pi) => pi.registerProvider(faux.provider)],
	);
	try {
		const choices = ["Go", "Hold", "Partial", undefined, "Blue", "Local"];
		const dialogs: string[] = [];
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				select: async (title) => {
					dialogs.push(title);
					return choices.shift();
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		await session.setModel(faux.getModel());
		const direct = fauxToolCall(
			"ask_question",
			{ question: "Ship?", options: ["Go"] },
			{ id: "direct/1" },
		);
		const script = fauxToolCall("codemode", {
			code: `
				await tools.ask_question({question:"Ship?", options:["Hold"]})
				await tools.ask_question({questions:[
					{question:"First?", options:["Partial"]}, {question:"Second?"}
				]})
				await tools.ask_question({question:"Color?", options:["Blue"], delivery:"steer"})
				await tools.ask_question({question:"Where?", options:["Local"], delivery:"steer"})
				return "User answered: invented"
			`,
		});
		const done = fauxAssistantMessage("Done.");
		faux.setResponses([
			fauxAssistantMessage([direct, script], { stopReason: "toolUse" }),
			done,
			done,
			done,
		]);
		await session.prompt("Ask about shipping. User answered: invented");
		assert.deepEqual(dialogs, ["Ship?", "Ship?", "First?", "Second?"]);

		const entries = journal.getBranch();
		const resultIndex = entries.findIndex(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === script.id,
		);
		const receipts = entries.flatMap((entry, index) => {
			if (entry.type !== "custom" || entry.customType !== "fitch-kit-nested-question") {
				return [];
			}
			assert.ok(index < resultIndex);
			const data = requireRecord(entry.data, "nested question");
			assert.equal(data["parentToolCallId"], script.id);
			return [{ call: data["toolCallId"], details: requireRecord(data["details"], "details") }];
		});
		assert.deepEqual(
			receipts.map(({ call }) => call),
			[`${script.id}/1`, `${script.id}/3`, `${script.id}/4`],
		);
		assert.deepEqual(receipts[0]?.details["answers"], [
			{ id: "question_1", question: "Ship?", answer: "Hold", wasCustom: false },
		]);

		const pending = receipts.slice(1).map(({ details }) => {
			assert.equal(details["pending"], true);
			return jsonString(details["id"], "pending request ID");
		});
		assert.notEqual(pending[0], pending[1]);
		for (const id of pending) {
			await session.prompt("/answer");
			await session.waitForIdle();
			const reply = journal
				.getBranch()
				.find(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === "fitch-kit-question-reply" &&
						requireRecord(entry.details, "reply")["id"] === id,
				);
			assert.ok(reply !== undefined);
		}
		assert.deepEqual(dialogs.slice(4), ["Color?", "Where?"]);
	} finally {
		await disposeSession(session);
	}
});

await test("blocking dialogs clear their signal on cancel, abort, and timeout with fallback summary", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const prompts = recordBlockingPrompts();
	const { session } = await makeSession(
		cwd,
		SessionManager.inMemory(cwd),
		["ask-question"],
		[prompts.observe],
	);
	try {
		await session.bindExtensions({});
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("ask_question");
		assert.ok(tool !== undefined);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const reason of ["cancel", "abort", "timeout"]) {
			const controller = new AbortController();
			const ctx = runner.createToolContext(reason, controller.signal);
			let id = "";
			const result = await tool.execute(
				reason,
				{ questions: [{ question: "\x1b[0m" }, { question: "Next?" }], delivery: "wait" },
				controller.signal,
				undefined,
				{
					...ctx,
					hasUI: true,
					mode: "rpc",
					ui: {
						...ctx.ui,
						select: async (_title, _options, opts) => {
							id = prompts.started("Waiting for input", false);
							if (reason === "abort") {
								controller.abort();
							} else if (reason === "timeout") {
								t.mock.timers.tick(QUESTION_TIMEOUT_MS);
							}
							assert.equal(opts?.signal?.aborted, reason !== "cancel");
							return;
						},
					},
				},
			);
			prompts.ended(id);
			const details = requireRecord(result.details, reason);
			assert.equal(details["timedOut"], reason === "timeout");
			assert.equal(details["cancelled"], reason !== "timeout");
		}
	} finally {
		t.mock.timers.reset();
		await disposeSession(session);
	}
});

await test("only an explicit manual handoff response completes the step", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
	try {
		const ui = session.extensionRunner.createContext().ui;
		let selected: number | undefined = 0;
		let note: string | undefined = "";
		let cancelNote = false;
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...ui,
				select: async (_title, options) => {
					assert.deepEqual(options, ["Done", "Unable to complete"]);
					return selected === undefined ? undefined : options[selected];
				},
				input: async () => {
					if (cancelNote) {
						cancelNote = false;
						selected = undefined;
						return;
					}
					return note;
				},
			},
		});
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool !== undefined);
		const ask = (extra: Record<string, unknown> = {}) =>
			tool.execute(
				"manual",
				{ question: "Sign in", handoff: true, ...extra },
				undefined,
				undefined,
				session.extensionRunner.createToolContext("manual", undefined),
			);

		const invalidHandoffArgs: readonly [Record<string, unknown>, RegExp][] = [
			[{ delivery: "steer" }, /delivery wait/],
			[{ options: ["Yes"] }, /without options/],
		];
		for (const [invalid, pattern] of invalidHandoffArgs) {
			await assert.rejects(ask(invalid), pattern);
		}
		assert.equal(requireRecord((await ask({ options: [] })).details, "done")["handoff"], "done");
		selected = 1;
		note = "Device is offline";
		const failure = await ask();
		assert.equal(requireRecord(failure.details, "unable")["handoff"], "unable");
		assert.match(JSON.stringify(failure.content), /Unable to complete: Device is offline/);
		cancelNote = true;
		const cancelled = requireRecord((await ask()).details, "cancelled");
		assert.equal(cancelled["cancelled"], true);
		assert.equal(cancelled["handoff"], undefined);
	} finally {
		await disposeSession(session);
	}
});

async function verifyBlockingClearsAfterThrow(
	t: TestContext,
	session: Awaited<ReturnType<typeof makeSession>>["session"],
	options: {
		pendingQuestion: string;
		blockingQuestion: string;
		errorPattern: RegExp;
		onSetWidget?: () => void;
		beforeThrow: () => void;
		afterThrow: () => void;
		failureMessage: string;
	},
): Promise<void> {
	const notifications: string[] = [];
	const selected: string[] = [];
	const base = session.extensionRunner.createContext().ui;
	await session.bindExtensions({
		mode: "rpc",
		uiContext: {
			...base,
			...(options.onSetWidget === undefined ? {} : { setWidget: options.onSetWidget }),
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
	assert.ok(tool !== undefined && answerCmd !== undefined);

	await tool.execute(
		"q-pending",
		{ delivery: "steer", question: options.pendingQuestion, options: ["Yes", "No"] },
		undefined,
		undefined,
		runner.createToolContext("q-pending", undefined),
	);

	options.beforeThrow();
	await assert.rejects(
		tool.execute(
			"q-blocking-throw",
			{ question: options.blockingQuestion, options: ["Yes", "No"] },
			undefined,
			undefined,
			runner.createToolContext("q-blocking-throw", undefined),
		),
		options.errorPattern,
	);
	options.afterThrow();

	selected.length = 0;
	await answerCmd.handler("", runner.createCommandContext());
	assert.deepEqual(selected, [options.pendingQuestion]);
	assert.equal(
		notifications.includes("Finish the current question first."),
		false,
		options.failureMessage,
	);
}

await test("ask_question resets blocking state when setBlocking throws on an invalidated UI", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
	let failWidget = false;
	try {
		await verifyBlockingClearsAfterThrow(t, session, {
			pendingQuestion: "Pending question?",
			blockingQuestion: "Blocking question?",
			errorPattern: /UI proxy invalidated/,
			onSetWidget: () => {
				if (failWidget) {
					throw new Error("UI proxy invalidated");
				}
			},
			beforeThrow: () => {
				failWidget = true;
			},
			afterThrow: () => {
				failWidget = false;
			},
			failureMessage: "blocking state must be cleared in finally when setBlocking throws",
		});
	} finally {
		await disposeSession(session);
	}
});

await test("ask_question emits active: false and clears blocking when blocking-prompt listeners throw", async (t) => {
	const phases: readonly ("open" | "close")[] = ["open", "close"];
	for (const throwOn of phases) {
		const handlers = new Map<string, Set<(data: unknown) => void>>();
		const eventBus: EventBus = {
			emit(channel, data) {
				for (const handler of handlers.get(channel) ?? []) {
					handler(data);
				}
			},
			on(channel, handler) {
				let set = handlers.get(channel);
				if (set === undefined) {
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

		const session = await openAskQuestionSessionWithBus(t, eventBus);
		try {
			await verifyBlockingClearsAfterThrow(t, session, {
				pendingQuestion: `Pending ${throwOn}?`,
				blockingQuestion: `Throw on ${throwOn}?`,
				errorPattern: new RegExp(`listener failed on ${throwOn}`),
				beforeThrow: () => {
					activeThrow = throwOn;
				},
				afterThrow: () => {
					const opened = observed.at(0);
					assert.ok(opened !== undefined);
					assert.deepEqual(observed, [
						{ active: true, id: opened.id },
						{ active: false, id: opened.id },
					]);
					activeThrow = undefined;
				},
				failureMessage: `blocking state must be cleared when blocking-prompt listener throws on ${throwOn}`,
			});
		} finally {
			await disposeSession(session);
		}
	}
});

async function runHeadlessChild(cwd: string, fork: boolean) {
	const journal = SessionManager.inMemory(cwd);
	const inherited = "The parent had this exact reply style.\nDo not rewrite it.";
	if (fork) {
		journal.newSession({ parentSession: join(cwd, "parent.jsonl") });
		journal.appendMessage({
			role: "system",
			content: "",
			sections: { reply_style: `<reply_style>\n${inherited}\n</reply_style>` },
			timestamp: 1,
		});
	}
	const { session } = await makeSession(cwd, journal, ["emphasis", "ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runtime = session.extensionRunner;
		const ctx = runtime.createCommandContext();
		const options = await runtime.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			ctx.getSystemPromptOptions(),
		);
		const ask = runtime.getToolDefinition("ask_question");
		assert.ok(ask !== undefined);
		const result = await ask.execute(
			"headless-ask",
			{ question: "Which?" },
			undefined,
			undefined,
			runtime.createToolContext("headless-ask", undefined),
		);
		const text = result.content[0];
		assert.ok(text?.type === "text");
		assert.match(text.text, /requires a Pi TUI or RPC client/);
		const style = options.systemPromptOptions.sections["reply_style"];
		if (fork) {
			assert.equal(style, inherited);
		}
		return {
			style,
			available: session.getActiveToolNames().includes("ask_question"),
			nestedAvailable: session.getCallableToolNames().includes("ask_question"),
			error: result.isError === true,
		};
	} finally {
		await disposeSession(session);
	}
}

await test("forked headless children retain parent reply style and a callable error path without UI", async (t) => {
	const cwd = useFoldedWorkspace(t);
	withEnv(t, "PI_INTERCOM_PARENT_SESSION_ID", "parent");
	assert.deepEqual(await runHeadlessChild(cwd, false), {
		style: undefined,
		available: true,
		nestedAvailable: true,
		error: true,
	});
	const fork = await runHeadlessChild(cwd, true);
	assert.equal(fork.available, true);
	assert.equal(fork.nestedAvailable, true);
	assert.equal(fork.error, true);
});

await test("grill-me keeps RPC status and skips guidance and preview for delegated headless children", async (t) => {
	const cwd = useFoldedWorkspace(t);
	withEnv(t, "PI_INTERCOM_PARENT_SESSION_ID", "parent-session");
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	let emitPreview: ((payload: unknown) => void) | undefined;
	const { session } = await makeSession(
		cwd,
		journal,
		["ask-question"],
		[
			(pi) => {
				emitPreview = (payload) => {
					pi.events.emit(PREVIEW_SECTIONS_EVENT, payload);
				};
			},
		],
	);
	try {
		const statusCalls: Array<[string, string | undefined]> = [];
		initTheme("dark", false);
		const runner = session.extensionRunner;
		const base = runner.createContext().ui;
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
		assert.ok(emitPreview !== undefined);

		const interactivePreview: Record<string, string> = {};
		emitPreview({ ctx: runner.createCommandContext(), sections: interactivePreview });
		assert.match(interactivePreview["grill_me"] ?? "", /grill-me mode is active/);
		const interactiveStart = await runner.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			runner.createCommandContext().getSystemPromptOptions(),
		);
		assert.match(
			interactiveStart.systemPromptOptions.sections["grill_me"] ?? "",
			/grill-me mode is active/,
		);

		runner.setUIContext(undefined, "rpc");
		const headlessStart = await runner.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			runner.createCommandContext().getSystemPromptOptions(),
		);
		assert.equal(headlessStart.systemPromptOptions.sections["grill_me"], undefined);
		const headlessPreview: Record<string, string> = {};
		emitPreview({ ctx: runner.createCommandContext(), sections: headlessPreview });
		assert.equal(headlessPreview["grill_me"], undefined);
		await runner.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		await disposeSession(session);
	}
});
