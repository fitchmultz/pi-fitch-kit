import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import askQuestion from "../extensions/ask-question.ts";
import {
	makeSession,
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

await test("pending questions survive reload, follow the active branch, and close on delivered replies", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const before = journal.appendCustomEntry("before-question");
	const { session } = await makeSession(cwd, journal, ["ask-question"]);
	const ui = session.extensionRunner.createContext().ui;
	const dialogs: string[] = [];
	let widget = "";
	const choices: (string | undefined)[] = [];
	let hold: Promise<string | undefined> | undefined;
	const send = t.mock.method(session, "sendCustomMessage", async () => {});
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
			assert.ok(command !== undefined);
			await command.handler("", runner.createCommandContext());
		};
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool !== undefined);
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
			session.extensionRunner.createToolContext("steer", undefined),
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
		assert.ok(first !== undefined);
		const [reply, options] = first.arguments;
		assert.ok(reply !== undefined);
		assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
		assert.deepEqual(requireRecord(reply, "reply")["origin"], { kind: "human" });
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
		assert.ok(cancel !== undefined);
		assert.deepEqual(requireRecord(cancel, "cancel")["origin"], {
			kind: "extension",
			name: "ask-question",
		});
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

await test("dismiss only the requested pending question, never a queued reply", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const { session } = await makeSession(cwd, journal, ["ask-question"]);
	const opened = Promise.withResolvers<AbortSignal>();
	const choice = Promise.withResolvers<string>();
	let widget = "";
	const send = t.mock.method(session, "sendCustomMessage", async () => {});
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				select: async (_title, _options, opts) => {
					assert.ok(opts?.signal !== undefined);
					opened.resolve(opts.signal);
					return choice.promise;
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const call = async (args: Record<string, unknown>) => {
			const runner = session.extensionRunner;
			const tool = runner.getToolDefinition("ask_question");
			assert.ok(tool?.prepareArguments !== undefined);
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
			assert.ok(command !== undefined);
			await command.handler("", runner.createCommandContext());
		};

		const first = await queue("First?");
		const second = await queue("Second?");
		const original = journal.getLeafId();
		assert.ok(original !== null);

		const invalidDismissArgs: readonly Record<string, unknown>[] = [
			{ dismissId: first, question: "New?" },
			{ dismissId: first, questions: [] },
			{ dismissId: first, delivery: "wait" },
			{ dismissId: first, handoff: false },
			{ dismissId: first, options: [] },
			{ dismissId: first, multiSelect: false },
			{ dismissId: "  " },
		];
		for (const args of invalidDismissArgs) {
			await assert.rejects(call(args), /dismissId/);
		}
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

await test("RPC /answer resumes partial answers after a blocking question and reports a queued reply", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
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
		assert.ok(tool !== undefined && answerCmd !== undefined);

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
