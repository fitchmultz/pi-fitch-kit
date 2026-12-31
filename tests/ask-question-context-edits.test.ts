import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

async function queueAndReplyPending(
	session: Awaited<ReturnType<typeof makeSession>>["session"],
	journal: SessionManager,
	callId: string,
	question: string,
): Promise<{ id: string; replyId: string }> {
	const tool = session.extensionRunner.getToolDefinition("ask_question");
	assert.ok(tool !== undefined);
	const queued = requireRecord(
		(
			await tool.execute(
				callId,
				{ delivery: "steer", question, options: ["Yes", "No"] },
				undefined,
				undefined,
				session.extensionRunner.createToolContext(callId, undefined),
			)
		).details,
		"queued question",
	);
	const id = jsonString(queued["id"], "pending id");
	const replyId = journal.appendCustomMessageEntry(
		"fitch-kit-question-reply",
		"User answered: Yes",
		true,
		{ id, questions: queued["questions"], answers: [], cancelled: false, timedOut: false },
	);
	await session.extensionRunner.emit({
		type: "session_tree",
		oldLeafId: null,
		newLeafId: replyId,
	});
	return { id, replyId };
}

await test("pending questions stay consistent across context_edit removals and replacements", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const { session } = await makeSession(cwd, journal, ["ask-question"]);
	let widget = "";
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const { replyId } = await queueAndReplyPending(
			session,
			journal,
			"edit-pending",
			"Keep after edit?",
		);
		assert.equal(widget, "", "delivered reply closes pending question");

		const deletedReply = journal.appendContextEdit(replyId, null);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: replyId,
			newLeafId: deletedReply,
		});
		assert.match(
			widget,
			/Keep after edit\?/,
			"context_edit omitting the reply must reopen the pending question",
		);

		const restoredReply = journal.appendContextEdit(replyId, {
			content: "User answered: No",
		});
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: deletedReply,
			newLeafId: restoredReply,
		});
		assert.equal(widget, "", "latest non-null context_edit restores the delivered reply");
	} finally {
		await disposeSession(session);
	}

	const sessionId = "synthetic-session";
	const loaded = await loadFactory(cwd, askQuestion);
	const handlers = drivenHandlers(soleExtension(loaded));
	const pendingEntry = {
		type: "custom",
		id: "p1",
		parentId: null,
		timestamp: "2026-12-27T00:00:00.000Z",
		customType: "fitch-kit-pending-question",
		data: {
			sessionId,
			id: "q-1",
			questions: [
				{ id: "question_1", question: "Still open?", options: ["Yes"], multiSelect: false },
			],
		},
	};
	const dismissalEntry = {
		type: "custom",
		id: "d1",
		parentId: "p1",
		timestamp: "2026-12-27T00:00:01.000Z",
		customType: "fitch-kit-question-dismissal",
		data: "q-1",
	};
	const syntheticCases: readonly {
		entries: readonly ({ id: string } & Record<string, unknown>)[];
		expected: RegExp;
	}[] = [
		{
			entries: [
				pendingEntry,
				dismissalEntry,
				{
					type: "context_edit",
					id: "e1",
					parentId: "d1",
					timestamp: "2026-12-27T00:00:02.000Z",
					targetId: "d1",
					replacement: null,
				},
			],
			expected: /Still open\?/,
		},
		{
			entries: [
				pendingEntry,
				{
					type: "context_edit",
					id: "e2",
					parentId: "p1",
					timestamp: "2026-12-27T00:00:02.000Z",
					targetId: "p1",
					replacement: null,
				},
			],
			expected: /^$/,
		},
	];
	for (const { entries, expected } of syntheticCases) {
		let captured = "";
		const ctx = {
			hasUI: true,
			mode: "rpc",
			sessionManager: {
				getSessionId: () => sessionId,
				getLeafId: () => entries.at(-1)?.id ?? null,
				getBranch: () => entries,
			},
			ui: {
				setWidget: (_key: string, content: unknown) => {
					captured = Array.isArray(content) ? content.join("\n") : "";
				},
				setStatus: () => undefined,
				notify: () => undefined,
				theme: { fg: (_color: string, text: string) => text },
			},
		};
		for (const handler of handlers["session_start"] ?? []) {
			await handler({ type: "session_start", reason: "startup" }, ctx);
		}
		assert.match(captured, expected);
	}
});

await test("pending questions reconcile out-of-band dismissal, reply, and pending entries on agent_settled", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const { session } = await makeSession(cwd, journal, ["ask-question"]);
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
		assert.ok(tool !== undefined && answerCmd !== undefined);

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

		journal.appendCustomEntry("fitch-kit-question-dismissal", id1);
		await runner.emit({ type: "agent_settled", aborted: false });
		await answerRun;
		assert.equal(dialogAborted, true, "out-of-band dismissal must abort active answer dialog");
		assert.equal(widget, "", "out-of-band dismissal must clear the pending widget");

		const getBranch = t.mock.method(journal, "getBranch");
		journal.appendCustomEntry("unrelated-note", { ok: true });
		await runner.emit({ type: "agent_settled", aborted: false });
		assert.equal(
			getBranch.mock.callCount(),
			0,
			"unrelated entries must not trigger a full getBranch() scan",
		);
		getBranch.mock.restore();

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
			{ id: id2, questions: queued2["questions"], answers: [], cancelled: false, timedOut: false },
		);
		await runner.emit({ type: "agent_settled", aborted: false });
		assert.equal(widget, "", "out-of-band reply must reconcile and clear the pending widget");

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
});

await test("pending questions reopen and remain answerable after native agent_before_settle context_edit", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	let replyId: string | undefined;
	let editedOnce = false;
	const beforeSettleFixture = (pi: ExtensionAPI) => {
		pi.registerProvider(faux.provider);
		pi.on("agent_before_settle", () => {
			if (editedOnce || replyId === undefined) {
				return;
			}
			editedOnce = true;
			return { entries: [{ type: "context_edit", targetId: replyId, replacement: null }] };
		});
	};
	const { session } = await makeSession(cwd, journal, ["ask-question"], [beforeSettleFixture]);
	let widget = "";
	const notices: string[] = [];
	const dialogs: string[] = [];
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				notify: (message) => {
					notices.push(message);
				},
				select: async (title, options) => {
					dialogs.push(title);
					return options[0];
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		await session.setModel(faux.getModel());
		({ replyId } = await queueAndReplyPending(
			session,
			journal,
			"settle-edit",
			"Reopened after settle?",
		));
		assert.equal(widget, "", "reply initially closes pending question");

		faux.setResponses([fauxAssistantMessage("Done."), fauxAssistantMessage("Acknowledged.")]);
		await session.prompt("Trigger settle");
		await session.waitForIdle();
		assert.equal(editedOnce, true, "native agent_before_settle must have committed context_edit");
		assert.match(
			widget,
			/Reopened after settle\?/,
			"widget must reopen after native agent_before_settle context_edit",
		);

		const answerCmd = session.extensionRunner.getCommand("answer");
		assert.ok(answerCmd !== undefined);
		await answerCmd.handler("", session.extensionRunner.createCommandContext());
		await session.waitForIdle();
		assert.deepEqual(dialogs, ["Reopened after settle?"]);
		assert.equal(notices.includes("No pending question."), false);
	} finally {
		await disposeSession(session);
	}
});

await test("agent_before_settle restoring a reply aborts an open reopened answer dialog", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	let replyId: string | undefined;
	let settlePhase = 0;
	const beforeSettleFixture = (pi: ExtensionAPI) => {
		pi.registerProvider(faux.provider);
		pi.on("agent_before_settle", () => {
			if (replyId === undefined) {
				return;
			}
			if (settlePhase === 0) {
				settlePhase = 1;
				return { entries: [{ type: "context_edit", targetId: replyId, replacement: null }] };
			}
			if (settlePhase === 1) {
				settlePhase = 2;
				const original = journal.getEntry(replyId);
				if (original?.type === "custom_message") {
					return {
						entries: [{ type: "context_edit", targetId: replyId, replacement: original }],
					};
				}
			}
			return;
		});
	};
	const { session } = await makeSession(cwd, journal, ["ask-question"], [beforeSettleFixture]);
	let widget = "";
	let dialogAborted = false;
	let resolveDialog: ((value: string | undefined) => void) | undefined;
	const dialogOpened = Promise.withResolvers<undefined>();
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				notify: (message) => {
					assert.notEqual(message, "");
				},
				select: async (_title, _options, opts) => {
					dialogOpened.resolve(undefined);
					return new Promise<string | undefined>((finishSelect) => {
						resolveDialog = finishSelect;
						opts?.signal?.addEventListener(
							"abort",
							() => {
								dialogAborted = true;
								finishSelect(undefined);
							},
							{ once: true },
						);
					});
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const send = t.mock.method(session, "sendCustomMessage");
		await session.setModel(faux.getModel());
		({ replyId } = await queueAndReplyPending(session, journal, "restore-edit", "Still pending?"));

		faux.setResponses([fauxAssistantMessage("Removed."), fauxAssistantMessage("Restored.")]);
		await session.prompt("Remove reply");
		await session.waitForIdle();
		assert.equal(settlePhase, 1);

		const answerCmd = session.extensionRunner.getCommand("answer");
		assert.ok(answerCmd !== undefined);
		const answerRun = answerCmd.handler("", session.extensionRunner.createCommandContext());
		await dialogOpened.promise;

		await session.prompt("Restore reply");
		await session.waitForIdle();
		assert.equal(settlePhase, 2);
		assert.equal(
			dialogAborted,
			true,
			"restoring the reply must abort the open reopened answer dialog",
		);
		resolveDialog?.("Yes");
		await answerRun;
		assert.equal(
			send.mock.callCount(),
			0,
			"aborted dialog must never attempt to send a discarded answer",
		);
		assert.equal(widget, "", "restoring the reply must clear the pending widget");
	} finally {
		await disposeSession(session);
	}
});
