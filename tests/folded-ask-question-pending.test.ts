import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import askQuestion from "../extensions/ask-question.ts";
import {
	makeSession,
	memoryTerminal,
	recordBlockingPrompts,
	stopInteractive,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import {
	disposeSession,
	drivenHandlers,
	jsonString,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("pending questions survive reload, follow the active branch and close on delivered replies", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const before = journal.appendCustomEntry("before-question");
	const { session } = await makeSession(cwd, journal, ["ask-question"]);
	const ui = session.extensionRunner.createContext().ui;
	const dialogs: string[] = [];
	let widget = "";
	const choices: (string | undefined)[] = [];
	let hold: Promise<string | undefined> | undefined;
	const send = t.mock.method(session, "sendCustomMessage", async () => {
		/* delivered below */
	});
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				select: async (title) => {
					dialogs.push(title);
					return hold ?? choices.shift();
				},
				input: async () => "  YAML  ",
			},
			onError: ({ error }) => assert.fail(error),
		});
		const answer = async () => {
			const runner = session.extensionRunner;
			const command = runner.getCommand("answer");
			assert.ok(command);
			await command.handler("", runner.createCommandContext());
		};
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const context = session.extensionRunner.createToolContext("steer", undefined);
		const result = await tool.execute(
			"steer",
			{
				delivery: "steer",
				questions: [
					{ question: "Format?", options: ["CSV", "JSON"] },
					{ question: "Destination?", options: ["Local", "Cloud"] },
				],
			},
			undefined,
			undefined,
			context,
		);
		const queued = requireRecord(result.details, "pending");
		assert.equal(queued["pending"], true);
		const id = jsonString(queued["id"], "pending request ID");
		assert.ok(
			result.content.some(
				(block) =>
					block.type === "text" && block.text.includes(`ask_question({dismissId:"${id}"})`),
			),
		);
		assert.match(widget, /Format\?/);
		assert.deepEqual(dialogs, []);
		const pending = journal.getLeafId();
		assert.ok(pending !== null);
		await session.reload();
		assert.match(widget, /Format\?/);
		const deferred = Promise.withResolvers<string | undefined>();
		hold = deferred.promise;
		const stale = answer();
		journal.branch(before);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: pending,
			newLeafId: before,
		});
		deferred.resolve("CSV");
		await stale;
		assert.equal(send.mock.callCount(), 0);
		assert.equal(widget, "");
		journal.branch(pending);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: before,
			newLeafId: pending,
		});
		assert.match(widget, /Format\?/);
		hold = undefined;
		choices.push("JSON", "Local");
		await answer();
		await answer();
		assert.equal(send.mock.callCount(), 1);
		const first = send.mock.calls[0];
		assert.ok(first);
		const [reply, options] = first.arguments;
		assert.ok(reply);
		assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
		assert.match(jsonString(reply.content, "answer"), /Format\?\nJSON/);
		assert.deepEqual(reply.details, {
			id,
			questions: queued["questions"],
			answers: [
				{ id: "question_1", question: "Format?", answer: "JSON", wasCustom: false },
				{ id: "question_2", question: "Destination?", answer: "Local", wasCustom: false },
			],
			cancelled: false,
			timedOut: false,
		});
		await session.extensionRunner.emit({ type: "agent_settled", aborted: true });
		assert.match(widget, /Format\?/, "aborting before delivery restores the question");
		await session.reload();
		assert.match(widget, /Format\?/, "queue admission alone is not proof of delivery");
		choices.push("Type a custom answer", undefined);
		await answer();
		const cancel = send.mock.calls[1]?.arguments[0];
		assert.ok(cancel);
		assert.match(jsonString(cancel.content, "cancellation"), /cancelled.*No answer or approval/);
		assert.deepEqual(cancel.details, {
			id,
			questions: queued["questions"],
			answers: [{ id: "question_1", question: "Format?", answer: "YAML", wasCustom: true }],
			cancelled: true,
			timedOut: false,
		});
		journal.appendCustomMessageEntry(
			cancel.customType,
			cancel.content,
			cancel.display,
			cancel.details,
		);
		await session.reload();
		assert.equal(widget, "");
		await answer();
		assert.equal(send.mock.callCount(), 2);
	} finally {
		await disposeSession(session);
	}
});

await test("ask-question shares one deferred branch scan across pending and grill-me restore", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("fitch-kit-pending-question", {
		sessionId: journal.getSessionId(),
		id: "shared-scan-question",
		questions: [
			{
				id: "question_1",
				question: "Ship shared scan?",
				options: ["Yes", "No"],
				multiSelect: false,
			},
		],
	});
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	const loaded = await loadFactory(cwd, askQuestion);
	const handlers = drivenHandlers(soleExtension(loaded));
	const getBranch = t.mock.method(journal, "getBranch");
	let widget: unknown;
	const ctx = {
		hasUI: true,
		mode: "rpc",
		sessionManager: journal,
		ui: {
			setWidget: (_key: string, content: unknown) => {
				widget = content;
			},
			setStatus: () => undefined,
			notify: () => undefined,
			theme: { fg: (_color: string, text: string) => text },
		},
	};
	const startEvent = { type: "session_start", reason: "startup" };
	for (const handler of handlers["session_start"] ?? []) {
		await handler(startEvent, ctx);
	}
	assert.equal(getBranch.mock.callCount(), 1, "session_start must read the deferred branch once");
	assert.ok(Array.isArray(widget));
	assert.match(widget.join("\n"), /Ship shared scan\?/);
	const treeEvent = { type: "session_tree", oldLeafId: null, newLeafId: null };
	for (const handler of handlers["session_tree"] ?? []) {
		await handler(treeEvent, ctx);
	}
	assert.equal(getBranch.mock.callCount(), 2, "session_tree must read the deferred branch once");
});

await test("dismiss only the requested pending question, never a queued reply", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const { session } = await makeSession(cwd, journal, ["ask-question"]);
	const opened = Promise.withResolvers<AbortSignal>();
	const choice = Promise.withResolvers<string>();
	let widget = "";
	const send = t.mock.method(session, "sendCustomMessage", async () => {
		/* Keep the reply queued. */
	});
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				select: async (_title, _options, opts) => {
					assert.ok(opts?.signal);
					opened.resolve(opts.signal);
					return choice.promise;
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const call = async (args: Record<string, unknown>) => {
			const runner = session.extensionRunner;
			const tool = runner.getToolDefinition("ask_question");
			assert.ok(tool?.prepareArguments);
			const params = await tool.prepareArguments(args);
			const result = await tool.execute(
				"ask",
				params,
				undefined,
				undefined,
				runner.createToolContext("ask", undefined),
			);
			return requireRecord(result.details, "question result");
		};
		const queue = async (question: string) =>
			jsonString(
				(await call({ delivery: "steer", question, options: ["Yes"] }))["id"],
				"request ID",
			);
		const answer = async () => {
			const runner = session.extensionRunner;
			const command = runner.getCommand("answer");
			assert.ok(command);
			await command.handler("", runner.createCommandContext());
		};
		const first = await queue("First?");
		const second = await queue("Second?");
		const original = journal.getLeafId();
		assert.ok(original !== null);
		for (const extra of [
			{ question: "New?" },
			{ questions: [] },
			{ delivery: "wait" },
			{ handoff: false },
			{ options: [] },
			{ multiSelect: false },
		]) {
			await assert.rejects(call({ dismissId: first, ...extra }), /dismissId/);
		}
		await assert.rejects(call({ dismissId: "  " }), /dismissId/);
		assert.equal(journal.getLeafId(), original);
		assert.match(widget, /First\?/);

		const answering = answer();
		const signal = await opened.promise;
		assert.equal((await call({ dismissId: second }))["dismissed"], true);
		assert.equal(signal.aborted, false);
		const third = await queue("Third?");
		assert.deepEqual(await call({ dismissId: first }), {
			id: first,
			dismissed: true,
			cancelled: true,
			timedOut: false,
			questions: [],
			answers: [],
		});
		assert.equal(signal.aborted, true);
		assert.match(widget, /Third\?/);
		choice.resolve("Yes");
		await answering;
		assert.equal(send.mock.callCount(), 0);
		const dismissed = journal.getLeafId();
		assert.ok(dismissed !== null);
		await session.reload();
		assert.match(widget, /Third\?/);
		assert.equal((await call({ dismissId: first }))["dismissed"], false);
		await answer();
		assert.equal((await call({ dismissId: third }))["dismissed"], false);
		await answer();
		assert.equal(send.mock.callCount(), 1);
		assert.equal(
			requireRecord(send.mock.calls[0]?.arguments[0]?.details, "queued reply")["id"],
			third,
		);
		assert.equal(journal.getLeafId(), dismissed);

		journal.branch(original);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: dismissed,
			newLeafId: original,
		});
		assert.equal((await call({ dismissId: third }))["dismissed"], false);
		assert.equal(journal.getLeafId(), original);
		assert.match(widget, /First\?/);
		await call({ dismissId: first });
		assert.match(widget, /Second\?/);
	} finally {
		await disposeSession(session);
	}
});

await test(
	"question form stays blocked through paging, context and editing, but not deferred answers",
	{ timeout: 8_000 },
	async (t) => {
		const cwd = useFoldedWorkspace(t);
		const prompts = recordBlockingPrompts();
		const states: unknown[] = [];
		const keybindingsPath = join(cwd, "keybindings.json");
		writeFileSync(keybindingsPath, JSON.stringify({ "tui.select.confirm": ["enter", "alt+x"] }));
		t.after(() => rmSync(keybindingsPath, { force: true }));
		const settingsManager = SettingsManager.inMemory({
			tuiMode: "fullscreen",
			theme: "dark",
			quietStartup: true,
		});
		const journal = SessionManager.inMemory(cwd);
		journal.appendMessage({
			role: "bashExecution",
			command: "printed output",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			output: Array.from({ length: 30 }, (_, i) => `Command output line ${i + 1}`).join("\n"),
			timestamp: 1,
		});
		const runtime = await createAgentSessionRuntime(
			async ({ cwd: sessionCwd, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd: sessionCwd,
					agentDir: cwd,
					settingsManager,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						additionalExtensionPaths: [join(process.cwd(), "extensions/ask-question.ts")],
						extensionFactories: [
							prompts.observe,
							(pi) => {
								pi.events.on("pi-ask-question:state", (event) => {
									states.push(event);
								});
							},
						],
					},
				});
				return {
					...(await createAgentSessionFromServices({
						services,
						sessionManager,
						tools: ["ask_question"],
					})),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd, agentDir: cwd, sessionManager: journal },
		);
		const device = memoryTerminal();
		const mode = new InteractiveMode(runtime, {
			terminal: device.terminal,
			initialThemeSetting: "dark",
		});
		const waitForOutput = (pattern: RegExp) =>
			t.waitFor(
				() => {
					assert.match(device.output(), pattern);
				},
				{ interval: 10, timeout: 2_000 },
			);
		try {
			await mode.init();
			const tool = runtime.session.state.tools.find(({ name }) => name === "ask_question");
			assert.ok(tool);
			const runner = runtime.session.extensionRunner;
			const custom = t.mock.method(runner.createContext().ui, "custom");
			const question = Array.from({ length: 32 }, (_, i) => `Decision line ${i + 1}`).join("\n");
			const answer = tool.execute("tui-choice", {
				question,
				options: ["Accept", "Decline"],
				delivery: "wait",
			});
			await t.waitFor(
				() => {
					assert.match(device.output(), /Decision line 1\b/);
				},
				{ interval: 10, timeout: 2_000 },
			);
			const summary = question.replaceAll("\n", " ").slice(0, 180);
			const id = prompts.started(summary, false);
			assert.equal(requireRecord(states[0], "remote prompt")["promptId"], id);
			assert.deepEqual(custom.mock.calls[0]?.arguments[1]?.blocked, {
				kind: "question",
				message: summary,
			});
			const modifier = process.platform === "darwin" ? "option" : "alt";
			assert.ok(device.output().includes(`enter/${modifier}+x select`));
			device.clear();
			device.send("\x1b[6~");
			await waitForOutput(/Decision line (1[1-9]|2\d)\b/);
			device.clear();
			device.send("\x1b[<64;5;20M");
			await waitForOutput(/Decision line \d+/);
			device.send("\x0f");
			await waitForOutput(/return to question/);
			const beforePageUp = device.output();
			device.send("\x1b[5~");
			device.send("\x1b[5~");
			await t.waitFor(
				() => {
					const output = device.output();
					assert.match(output.slice(beforePageUp.length), /Command output line \d+\b/);
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.equal(prompts.started(summary, false), id);
			device.clear();
			device.send("\x0f");
			await waitForOutput(/ctrl\+o read context/);
			device.clear();
			device.send("\x0f");
			await waitForOutput(/return to question/);
			device.clear();
			device.send("\x1b");
			await waitForOutput(/ctrl\+o read context/);
			device.send("\x1b[B");
			device.send("\x1b[B");
			device.send("\r");
			device.send("reviewing");
			await t.waitFor(
				() => {
					assert.match(device.output(), /reviewing/);
					assert.deepEqual(states.at(-1), { status: "closed", promptId: id });
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.equal(prompts.started(summary, false), id);
			device.send("\x1b");
			device.send("\x1b[A");
			device.send("\x1b[A");
			device.send("\r");
			const result = await answer;
			prompts.ended(id);
			assert.equal(result.isError, undefined);
			assert.match(JSON.stringify(result.content), /Accept/);
			const manual = tool.execute("manual", {
				question: "  \x1b[1mSign\x1b[0m \n\t in  ",
				handoff: true,
			});
			await t.waitFor(
				() => {
					prompts.started("Sign in", true);
					assert.deepEqual(custom.mock.calls[1]?.arguments[1]?.blocked, {
						kind: "question",
						message: "Sign in",
					});
				},
				{ interval: 10, timeout: 2_000 },
			);
			const manualId = prompts.started("Sign in", true);
			device.send("\r");
			device.send("\r");
			assert.equal(requireRecord((await manual).details, "handoff")["handoff"], "done");
			prompts.ended(manualId);
			device.clear();
			const pending = await tool.execute("later", {
				question: "Choose format",
				options: ["CSV", "JSON"],
				delivery: "steer",
			});
			assert.equal(requireRecord(pending.details, "pending")["pending"], true);
			await waitForOutput(/Pending question · \/answer · F8 · Choose format/);
			const send = t.mock.method(runtime.session, "sendCustomMessage", async () => {
				/* inspect submission below */
			});
			device.clear();
			const command = runner.getCommand("answer");
			assert.ok(command);
			const deferred = command.handler("", runner.createCommandContext());
			await t.waitFor(
				() => {
					assert.match(device.output(), /Ready · question pending · f8 later/);
					assert.deepEqual(prompts.events, []);
					assert.ok(
						!("blocked" in requireRecord(custom.mock.calls[2]?.arguments[1], "deferred overlay")),
					);
				},
				{ interval: 10, timeout: 2_000 },
			);
			device.send("\x1b[B");
			device.send("\x1b[B");
			device.send("\r");
			device.send("draft");
			device.clear();
			device.send("\x1b[19~");
			await deferred;
			await t.waitFor(
				() => {
					assert.equal(send.mock.callCount(), 0);
					assert.match(device.output(), /Pending question · \/answer/);
					assert.deepEqual(prompts.events, []);
				},
				{ interval: 10, timeout: 2_000 },
			);
			device.clear();
			device.send("\x1b[19~");
			await waitForOutput(/draft/);
			const interrupt = tool.execute("blocking", {
				question: "Destination?",
				options: ["Local", "Cloud"],
			});
			await waitForOutput(/Destination\?/);
			device.send("\r");
			assert.match(JSON.stringify((await interrupt).content), /Local/);
			device.clear();
			device.send("\x1b[19~");
			await waitForOutput(/draft/);
			device.clear();
			device.send("\x1b");
			await waitForOutput(/options/);
			// JSON is the sixth row from the bottom of the 24-line terminal.
			device.send("\x1b[<0;6;19M");
			device.send("\x1b[<64;6;19M");
			device.clear();
			device.resize(75);
			await waitForOutput(/JSON/);
			device.send("\x1b[<0;6;19m");
			await t.waitFor(
				() => {
					assert.equal(send.mock.callCount(), 1);
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.match(
				jsonString(send.mock.calls[0]?.arguments[0]?.content, "submitted answer"),
				/Choose format\nJSON/,
			);
		} finally {
			await stopInteractive(mode);
			await runtime.dispose();
		}
	},
);
