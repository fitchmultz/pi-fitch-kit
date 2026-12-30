import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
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
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const queued = requireRecord(
			(
				await tool.execute(
					"edit-pending",
					{ delivery: "steer", question: "Keep after edit?", options: ["Yes", "No"] },
					undefined,
					undefined,
					session.extensionRunner.createToolContext("edit-pending", undefined),
				)
			).details,
			"queued question",
		);
		const id = jsonString(queued["id"], "pending id");
		assert.match(widget, /Keep after edit\?/);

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
	for (const [entries, expected] of [
		[
			[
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
			/Still open\?/,
		],
		[
			[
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
			/^$/,
		],
	] as const) {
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

await test("pending questions reopen and remain answerable after native agent_before_settle context_edit", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	let replyId: string | undefined;
	let editedOnce = false;
	const { session } = await makeSession(
		cwd,
		journal,
		["ask-question"],
		[
			(pi) => {
				pi.registerProvider(faux.provider);
				pi.on("agent_before_settle", () => {
					if (editedOnce || replyId === undefined) {
						return;
					}
					editedOnce = true;
					return { entries: [{ type: "context_edit", targetId: replyId, replacement: null }] };
				});
			},
		],
	);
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
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const queued = requireRecord(
			(
				await tool.execute(
					"settle-edit",
					{ delivery: "steer", question: "Reopened after settle?", options: ["Yes", "No"] },
					undefined,
					undefined,
					session.extensionRunner.createToolContext("settle-edit", undefined),
				)
			).details,
			"queued question",
		);
		const id = jsonString(queued["id"], "pending id");
		replyId = journal.appendCustomMessageEntry(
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
		assert.ok(answerCmd);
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
	const { session } = await makeSession(
		cwd,
		journal,
		["ask-question"],
		[
			(pi) => {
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
			},
		],
	);
	let widget = "";
	let dialogAborted = false;
	let resolveDialog: ((value: string | undefined) => void) | undefined;
	const dialogOpened = Promise.withResolvers<undefined>();
	let sendCount = 0;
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
		const originalSend = session.sendCustomMessage.bind(session);
		session.sendCustomMessage = async (message, options) => {
			sendCount += 1;
			return originalSend(message, options);
		};
		await session.setModel(faux.getModel());
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const queued = requireRecord(
			(
				await tool.execute(
					"restore-edit",
					{ delivery: "steer", question: "Still pending?", options: ["Yes", "No"] },
					undefined,
					undefined,
					session.extensionRunner.createToolContext("restore-edit", undefined),
				)
			).details,
			"queued question",
		);
		const id = jsonString(queued["id"], "pending id");
		replyId = journal.appendCustomMessageEntry(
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

		faux.setResponses([fauxAssistantMessage("Removed."), fauxAssistantMessage("Restored.")]);
		await session.prompt("Remove reply");
		await session.waitForIdle();
		assert.equal(settlePhase, 1);

		const answerCmd = session.extensionRunner.getCommand("answer");
		assert.ok(answerCmd);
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
		assert.equal(sendCount, 0, "aborted dialog must never attempt to send a discarded answer");
		assert.equal(widget, "", "restoring the reply must clear the pending widget");
	} finally {
		await disposeSession(session);
	}
});
