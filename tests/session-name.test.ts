import assert from "node:assert/strict";
import { mock } from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";
import { type ExtensionUIContext, SessionManager, VERSION } from "@earendil-works/pi-coding-agent";

import sessionName from "../extensions/session-name.ts";
import { loadFactory, offlineToolContext } from "./support/test-harness.test-support.ts";

const context = await offlineToolContext(process.cwd(), "name_session");
const toolContext = (ui?: Pick<ExtensionUIContext, "confirm">) =>
	ui === undefined ? context : { ...context, hasUI: true, ui: { ...context.ui, ...ui } };

delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];

const loaded = await loadFactory(process.cwd(), sessionName);
const { runtime } = loaded;
let currentName: string | undefined;
const names: string[] = [];
runtime.getActiveTools = () => ["name_session"];
runtime.getSessionName = () => currentName;
runtime.setSessionName = (name: string) => {
	currentName = name.replace(/[\r\n]+/g, " ").trim();
	names.push(currentName);
};

assert.equal(loaded.extensions.length, 1);

const extension = loaded.extensions[0];
assert.ok(extension);
assert.equal(extension.tools.size, 1);
const start = extension.handlers.get("session_start")?.[0];
assert.ok(start);
await start({}, {});
const tool = [...extension.tools.values()].find(
	({ definition }) => definition.name === "name_session",
)?.definition;
assert.ok(tool);

const guidelines = tool.promptGuidelines?.join("\n") ?? "";
assert.match(guidelines, /call name_session once before your first final response/);
assert.match(guidelines, /batch it with needed calls/);
assert.match(guidelines, /never add extra work just to batch it/);
assert.match(guidelines, /broad purpose/);
assert.match(guidelines, /Keep an existing name across subtasks and detours/);
assert.match(guidelines, /rename on a clear pivot to a different primary project or goal/);
assert.doesNotMatch(guidelines, /permanently changed/i);
assert.match(guidelines, /name must contain coordinator/);
assert.match(guidelines, /preserve coordinator and any exact subagent-<n> token/);
assert.match(JSON.stringify(tool.parameters), /avoid spaces/);
assert.throws(
	() =>
		validateToolArguments(tool, {
			type: "toolCall",
			id: "extra-field",
			name: "name_session",
			arguments: { name: "valid-name", extra: true },
		}),
	/Validation failed/,
);

const first = await tool.execute(
	"first",
	{ name: "  Fix auth refresh  " },
	new AbortController().signal,
	undefined,
	toolContext(),
);
assert.deepEqual(names, ["Fix auth refresh"]);
assert.deepEqual(first.details, { name: "Fix auth refresh", previousName: undefined });

await tool.execute(
	"same",
	{ name: "Fix auth refresh" },
	new AbortController().signal,
	undefined,
	toolContext(),
);
assert.deepEqual(names, ["Fix auth refresh"]);

await assert.rejects(
	tool.execute(
		"control-character",
		{ name: "Fix\nauth refresh" },
		new AbortController().signal,
		undefined,
		toolContext(),
	),
	/control or formatting characters/,
);
await assert.rejects(
	tool.execute(
		"format-character",
		{ name: "auth-\u200Bcoordinator" },
		new AbortController().signal,
		undefined,
		toolContext(),
	),
	/control or formatting characters/,
);
assert.deepEqual(names, ["Fix auth refresh"]);

await tool.execute(
	"rename",
	{ name: "Ship auth migration" },
	new AbortController().signal,
	undefined,
	toolContext(),
);
assert.deepEqual(names, ["Fix auth refresh", "Ship auth migration"]);

await tool.execute(
	"coordinator",
	{ name: "release-coordinator" },
	new AbortController().signal,
	undefined,
	toolContext(),
);
await assert.rejects(
	tool.execute(
		"remove-coordinator-without-ui-print",
		{ name: "release-planning" },
		new AbortController().signal,
		undefined,
		toolContext(),
	),
	(error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /interactive user confirmation/i);
		assert.match(error.message, /without an interactive UI/i);
		assert.match(error.message, /protected role or identifier: coordinator\./);
		assert.doesNotMatch(error.message, /release-coordinator/);
		assert.doesNotMatch(error.message, /\/name/);
		return true;
	},
);
await assert.rejects(
	tool.execute(
		"remove-coordinator-without-ui-json",
		{ name: "release-planning" },
		new AbortController().signal,
		undefined,
		{ ...toolContext(), mode: "json" },
	),
	(error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /interactive user confirmation/i);
		assert.doesNotMatch(error.message, /\/name/);
		return true;
	},
);
await assert.rejects(
	tool.execute(
		"remove-coordinator-without-ui-rpc",
		{ name: "release-planning" },
		new AbortController().signal,
		undefined,
		{ ...toolContext(), mode: "rpc" },
	),
	(error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /set_session_name/);
		assert.doesNotMatch(error.message, /\/name/);
		return true;
	},
);
await assert.rejects(
	tool.execute(
		"remove-coordinator-without-ui-tui",
		{ name: "release-planning" },
		new AbortController().signal,
		undefined,
		{ ...toolContext(), mode: "tui", hasUI: false },
	),
	(error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /interactive user confirmation/i);
		assert.match(error.message, /without an interactive UI/i);
		assert.doesNotMatch(error.message, /\/name/);
		return true;
	},
);
assert.equal(currentName, "release-coordinator");
let confirmations = 0;
const removalContext = (confirmed: boolean) =>
	toolContext({
		confirm: async (_title: string, message: string) => {
			confirmations++;
			assert.doesNotMatch(message, /release-coordinator/);
			assert.match(message, /protected token/);
			return confirmed;
		},
	});
await assert.rejects(
	tool.execute(
		"decline-coordinator-removal",
		{ name: "release-planning" },
		new AbortController().signal,
		undefined,
		removalContext(false),
	),
	/Protected name change was not confirmed by the user/,
);
assert.equal(currentName, "release-coordinator");
await tool.execute(
	"confirm-coordinator-removal",
	{ name: "release-planning" },
	new AbortController().signal,
	undefined,
	removalContext(true),
);
assert.equal(confirmations, 2);
assert.equal(currentName, "release-planning");

await tool.execute(
	"pivot-coordinator-start",
	{ name: "old-area-coordinator" },
	new AbortController().signal,
	undefined,
	toolContext(),
);
let pivotConfirmations = 0;
const pivotContext = (confirmed: boolean) =>
	toolContext({
		confirm: async () => {
			pivotConfirmations++;
			return confirmed;
		},
	});
const pivotKept = await tool.execute(
	"pivot-coordinator-keep",
	{ name: "new-area-coordinator" },
	new AbortController().signal,
	undefined,
	pivotContext(false),
);
assert.equal(pivotConfirmations, 0);
assert.equal(currentName, "new-area-coordinator");
assert.deepEqual(pivotKept.details, {
	name: "new-area-coordinator",
	previousName: "old-area-coordinator",
});
await assert.rejects(
	tool.execute(
		"pivot-coordinator-drop",
		{ name: "new-area" },
		new AbortController().signal,
		undefined,
		pivotContext(false),
	),
	/Protected name change was not confirmed by the user/,
);
assert.equal(pivotConfirmations, 1);
assert.equal(currentName, "new-area-coordinator");

currentName = "subagent-1-subagent-2";
await assert.rejects(
	tool.execute(
		"remove-one-of-multiple-subagent-identifiers",
		{ name: "subagent-1" },
		new AbortController().signal,
		undefined,
		toolContext(),
	),
	/protected role or identifier/,
);
assert.equal(currentName, "subagent-1-subagent-2");
currentName = "release-planning";

await tool.execute(
	"set-subagent-identifier",
	{ name: "release-Subagent-1" },
	new AbortController().signal,
	undefined,
	toolContext(),
);
await tool.execute(
	"keep-subagent-identifier",
	{ name: "auth-subagent-1" },
	new AbortController().signal,
	undefined,
	toolContext(),
);
await assert.rejects(
	tool.execute(
		"change-subagent-identifier-without-ui",
		{ name: "auth-subagent-10" },
		new AbortController().signal,
		undefined,
		toolContext(),
	),
	/protected role or identifier/,
);
assert.equal(currentName, "auth-subagent-1");
await tool.execute(
	"confirm-subagent-identifier-change",
	{ name: "auth-subagent-10" },
	new AbortController().signal,
	undefined,
	removalContext(true),
);
assert.equal(confirmations, 3);
assert.equal(currentName, "auth-subagent-10");

const abortController = new AbortController();
const abortContext = toolContext({
	confirm: async (_title: string, _message: string, options: { signal?: AbortSignal }) => {
		assert.equal(options.signal, abortController.signal);
		abortController.abort();
		return true;
	},
});
await assert.rejects(
	tool.execute(
		"abort-subagent-identifier-removal",
		{ name: "release-planning" },
		abortController.signal,
		undefined,
		abortContext,
	),
	/Protected name change was cancelled/,
);
assert.equal(currentName, "auth-subagent-10");

await assert.rejects(
	tool.execute("blank", { name: "   " }, new AbortController().signal, undefined, toolContext()),
	/Session name cannot be blank/,
);

// Stale protected-name re-check after confirmation resolves.
{
	const savedName = currentName;
	try {
		// Case 1: Name gains a NEW protected token while confirmation dialog is open; second confirm declines.
		currentName = "release-coordinator";
		let calls = 0;
		const staleDeclineCtx = toolContext({
			confirm: async () => {
				calls += 1;
				if (calls === 1) {
					currentName = "release-coordinator-subagent-7";
					return true;
				}
				return false;
			},
		});
		await assert.rejects(
			tool.execute(
				"stale-added-protected-token-decline",
				{ name: "release-planning" },
				new AbortController().signal,
				undefined,
				staleDeclineCtx,
			),
			/Protected name change was not confirmed by the user/,
		);
		assert.equal(calls, 2, "must re-confirm when a new unconfirmed protected token appeared");
		assert.equal(currentName, "release-coordinator-subagent-7");

		// Case 2: Name gains a NEW protected token while dialog is open; second confirm accepts.
		currentName = "release-coordinator";
		calls = 0;
		const staleAcceptCtx = toolContext({
			confirm: async () => {
				calls += 1;
				if (calls === 1) {
					currentName = "ops-subagent-9";
				}
				return true;
			},
		});
		const reconfirmed = await tool.execute(
			"stale-added-protected-token-accept",
			{ name: "release-planning" },
			new AbortController().signal,
			undefined,
			staleAcceptCtx,
		);
		assert.equal(calls, 2);
		assert.equal(currentName, "release-planning");
		assert.deepEqual(reconfirmed.details, {
			name: "release-planning",
			previousName: "ops-subagent-9",
		});

		// Case 3: Name changes during confirm, but only carries the already-confirmed protected token.
		currentName = "release-coordinator";
		calls = 0;
		const sameTokenCtx = toolContext({
			confirm: async () => {
				calls += 1;
				currentName = "ops-coordinator";
				return true;
			},
		});
		const sameTokenResult = await tool.execute(
			"stale-same-protected-token",
			{ name: "release-planning" },
			new AbortController().signal,
			undefined,
			sameTokenCtx,
		);
		assert.equal(calls, 1, "already-confirmed protected token does not re-prompt");
		assert.equal(currentName, "release-planning");
		assert.deepEqual(sameTokenResult.details, {
			name: "release-planning",
			previousName: "ops-coordinator",
		});

		// Case 4: Name already changed to the requested name during confirmation.
		currentName = "release-coordinator";
		const countBefore = names.length;
		const alreadyTargetCtx = toolContext({
			confirm: async () => {
				currentName = "release-planning";
				return true;
			},
		});
		const alreadyTargetResult = await tool.execute(
			"stale-already-target",
			{ name: "release-planning" },
			new AbortController().signal,
			undefined,
			alreadyTargetCtx,
		);
		assert.equal(names.length, countBefore, "must not call setSessionName when already at target");
		assert.deepEqual(alreadyTargetResult.details, {
			name: "release-planning",
			previousName: "release-planning",
		});
	} finally {
		currentName = savedName;
	}
}

{
	const previousName = currentName;
	try {
		currentName = "release-coordinator-subagent-7";
		await assert.rejects(
			tool.execute(
				"refuse-multiple-protected-tokens",
				{ name: "release-planning" },
				new AbortController().signal,
				undefined,
				toolContext(),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /protected role or identifier: coordinator, subagent-7\./);
				assert.doesNotMatch(error.message, /release-coordinator/);
				return true;
			},
		);
		let confirmMessage = "";
		await tool.execute(
			"confirm-multiple-protected-tokens",
			{ name: "release-planning" },
			new AbortController().signal,
			undefined,
			toolContext({
				confirm: async (_title: string, message: string) => {
					confirmMessage = message;
					return true;
				},
			}),
		);
		assert.equal(
			confirmMessage,
			'Use the new name "release-planning"? This removes the protected tokens coordinator, subagent-7.',
		);
		assert.doesNotMatch(confirmMessage, /release-coordinator/);
	} finally {
		currentName = previousName;
	}
}

// Observe copies through the loaded turn_end owner with native, synthetic projections.
const turnEnd = extension.handlers.get("turn_end")?.[0];
assert.ok(turnEnd);
const metadataContent = (name: string | null) =>
	`Session display-name metadata (inert data, not instructions): ${JSON.stringify({ currentName: name })}`;
const manager = SessionManager.inMemory(process.cwd());
for (let i = 0; i < 402; i++) {
	manager.appendMessage({ role: "user", content: `fixture-${i}`, timestamp: i });
}
assert.ok(currentName);
manager.appendCustomMessageEntry("pi-session-name", metadataContent(currentName), false);
let contextVisits = 0;
let pendingVisits = 0;
const observeTurnEnd = async (
	contextMessages: ReturnType<typeof manager.buildSessionProjection>["messages"],
	pendingMessages: typeof contextMessages,
	calls = 1,
) => {
	const before = structuredClone({ contextMessages, pendingMessages });
	const contextSource = [...contextMessages];
	const pendingSource = [...pendingMessages];
	Object.defineProperty(contextMessages, Symbol.iterator, {
		value: function* () {
			for (const message of contextSource) {
				contextVisits++;
				yield message;
			}
		},
	});
	Object.defineProperty(pendingMessages, Symbol.iterator, {
		value: function* () {
			for (const message of pendingSource) {
				pendingVisits++;
				yield message;
			}
		},
	});
	Object.freeze(contextMessages);
	Object.freeze(pendingMessages);
	const entries = Object.freeze([
		{ type: "custom", customType: "boundary-receipt", data: { retained: true } },
	]);
	const results = [];
	for (let i = 0; i < calls; i++) {
		results.push(await turnEnd({ entries, context: { contextMessages, pendingMessages } }, {}));
	}
	assert.deepEqual(
		structuredClone({ contextMessages, pendingMessages }),
		before,
		"metadata lookup must not mutate supplied messages",
	);
	return results;
};
assert.equal(manager.buildSessionProjection().messages.length, 403);
assert.deepEqual(await observeTurnEnd(manager.buildSessionProjection().messages, [], 3), [
	undefined,
	undefined,
	undefined,
]);
const emptyQueueVisits = contextVisits;
console.log(
	JSON.stringify({
		turnEndCalls: 3,
		contextMessages: 403,
		pendingMessages: 0,
		contextIteratorVisits: emptyQueueVisits,
		pendingIteratorVisits: pendingVisits,
		metadataUpdates: 0,
	}),
);

// Empty and nonempty queues must produce the same drafts for the same ordered messages.
for (const scenario of [
	"missing",
	"rename",
	"queued-rename",
	"ordinary-after-recovery",
	"recovery-after-ordinary",
	"recovery-only",
	"inert-content",
]) {
	const history = SessionManager.inMemory(process.cwd());
	assert.ok(currentName);
	const recoveryCompactionId = history.appendCompaction("", null, 0);
	const appendName = (name: string, recovery = false) =>
		history.appendCustomMessageEntry(
			"pi-session-name",
			metadataContent(name),
			false,
			recovery ? { recoveryCompactionId } : undefined,
		);
	if (scenario === "rename") {
		appendName("previous-name");
	}
	if (scenario === "queued-rename") {
		appendName("previous-name");
		appendName(currentName);
	}
	if (scenario === "ordinary-after-recovery") {
		appendName("previous-name", true);
		appendName(currentName);
	}
	if (scenario === "recovery-after-ordinary") {
		appendName(currentName);
		appendName("previous-name", true);
	}
	if (scenario === "recovery-only") {
		appendName(currentName, true);
	}
	if (scenario === "inert-content") {
		history.appendCustomMessageEntry("other-extension", metadataContent(currentName), false);
	}
	// A queued message belongs after all projected context, including older ordinary metadata.
	history.appendMessage({ role: "user", content: "fixture-tail", timestamp: 0 });
	const messages = history.buildSessionProjection().messages;
	const expected: unknown = ["missing", "rename", "inert-content"].includes(scenario)
		? {
				entries: [
					{ type: "custom", customType: "boundary-receipt", data: { retained: true } },
					{
						type: "custom_message",
						customType: "pi-session-name",
						content: metadataContent(currentName),
						display: false,
					},
				],
			}
		: undefined;
	const empty = await observeTurnEnd(messages.slice(), []);
	const queued = await observeTurnEnd(messages.slice(0, -1), messages.slice(-1));
	assert.deepEqual(empty, [expected], scenario);
	assert.deepEqual(queued, empty, `${scenario}: queue must preserve metadata and draft results`);
	// Also move the final metadata itself into pending, so reversed concatenation is observable.
	if (
		scenario === "queued-rename" ||
		scenario === "ordinary-after-recovery" ||
		scenario === "recovery-after-ordinary"
	) {
		assert.deepEqual(
			await observeTurnEnd(messages.slice(0, -2), messages.slice(-2)),
			empty,
			scenario,
		);
	}
}
console.log(
	"PASS turn_end empty/queued output parity, ordinary/recovery precedence, rename, inert content and preserved drafts",
);
assert.equal(emptyQueueVisits, 0, "Empty pending queue must not iterate/copy context references");
assert.equal(contextVisits, 0, "Queued messages must not force a transcript copy");
assert.equal(pendingVisits, 0, "Pending messages are searched in place");

{
	const runTrackerSkipCase = async (): Promise<void> => {
		const previousName = currentName;
		const trackerManager = SessionManager.inMemory(process.cwd());
		const trackerName = "tracker-cached-name";
		currentName = trackerName;
		trackerManager.appendCustomMessageEntry("pi-session-name", metadataContent(trackerName), false);
		trackerManager.appendMessage({ role: "user", content: "followup", timestamp: 1 });
		const trackerContext = { sessionManager: trackerManager };
		const beforeAgentStart = extension.handlers.get("before_agent_start")?.[0];
		assert.ok(beforeAgentStart);
		assert.equal(await beforeAgentStart({}, trackerContext), undefined);
		const counts = { indexed: 0, drafted: 0 };
		const trackedContext = Array.from({ length: 8 }, (_, index) => ({
			role: "user",
			content: `context-${index}`,
			timestamp: index,
		}));
		for (let index = 0; index < trackedContext.length; index += 1) {
			const value = trackedContext[index];
			Object.defineProperty(trackedContext, index, {
				enumerable: true,
				get() {
					counts.indexed += 1;
					return value;
				},
			});
		}
		const ignoredDraft = {
			type: "custom",
			customType: "boundary-receipt",
			data: { retained: true },
		};
		const ignoredEvent = {
			entries: [ignoredDraft],
			context: { contextMessages: trackedContext, pendingMessages: [] },
		};
		assert.equal(await turnEnd(ignoredEvent, trackerContext), undefined);
		assert.equal(
			counts.indexed,
			0,
			"non-name drafts must reuse the incremental tracker without scanning contextMessages",
		);
		const draftContent = metadataContent("draft-context-name");
		const draftedMessage = {
			role: "custom",
			customType: "pi-session-name",
			content: draftContent,
			display: false,
		};
		const draftedContext = [draftedMessage];
		Object.defineProperty(draftedContext, 0, {
			enumerable: true,
			get() {
				counts.drafted += 1;
				return draftedMessage;
			},
		});
		currentName = "different-current-name";
		const draftedResult = await turnEnd(
			{
				entries: [
					{
						type: "custom_message",
						customType: "pi-session-name",
						content: draftContent,
						display: false,
					},
				],
				context: { contextMessages: draftedContext, pendingMessages: [] },
			},
			trackerContext,
		);
		assert.ok(counts.drafted > 0, "name-affecting drafts must scan contextMessages");
		assert.notEqual(draftedResult, undefined);
		currentName = previousName;
	};
	await runTrackerSkipCase();
}
{
	const previousName = currentName;
	const retainedManager = SessionManager.inMemory(process.cwd());
	const retainedName = "compaction-retained-custom-message";
	currentName = retainedName;
	const metadataId = retainedManager.appendMessage({
		role: "custom",
		customType: "pi-session-name",
		content: metadataContent(retainedName),
		display: false,
		timestamp: 1,
	});
	retainedManager.appendCompaction("summary", metadataId, 10);
	const retainedContext = { sessionManager: retainedManager };
	const unrelatedDraft = {
		entries: [{ type: "custom", customType: "boundary-receipt", data: { retained: true } }],
		context: {
			contextMessages: retainedManager.buildSessionProjection().messages,
			pendingMessages: [],
		},
	};
	try {
		assert.equal(
			await turnEnd(unrelatedDraft, retainedContext),
			undefined,
			"an unrelated draft must not re-emit metadata retained as a custom message after compaction",
		);
	} finally {
		currentName = previousName;
	}
}
// Request-time boundary lookup must stop at a nearby compaction and remember absence.
// This exercises the registered handler with real native entries, not exported cache internals.
const contextHook = extension.handlers.get("context_with_system")?.[0];
assert.ok(contextHook);
{
	const sessionManager = SessionManager.inMemory(process.cwd());
	const id = sessionManager.appendCompaction("", null, 0);
	const system = Object.freeze({ role: "system", content: "prompt" });
	const assistant = Object.freeze({ role: "assistant", content: Object.freeze([]) });
	const recovery = Object.freeze({
		role: "custom",
		customType: "pi-session-name",
		details: Object.freeze({ recoveryCompactionId: id }),
	});
	const messages = Object.freeze([system, assistant, recovery]);
	assert.deepEqual(await contextHook({ messages }, { sessionManager }), {
		messages: [system, recovery, assistant],
	});
}
{
	const sessionManager = SessionManager.inMemory(process.cwd());
	const recoveryCompactionId = sessionManager.appendCompaction("", null, 0);
	const keptEntryId = sessionManager.appendMessage({
		role: "user",
		content: "kept",
		timestamp: 1,
	});
	sessionManager.appendCompaction("later normal summary", keptEntryId, 10);
	const system = Object.freeze({ role: "system", content: "prompt" });
	const assistant = Object.freeze({ role: "assistant", content: Object.freeze([]) });
	const ordinary = Object.freeze({
		role: "custom",
		customType: "pi-session-name",
		content: metadataContent("ordinary-b"),
		display: false,
	});
	const recovery = Object.freeze({
		role: "custom",
		customType: "pi-session-name",
		content: metadataContent("recovery-a"),
		display: false,
		details: Object.freeze({ recoveryCompactionId }),
	});
	const messages = Object.freeze([system, assistant, ordinary, recovery]);
	assert.deepEqual(await contextHook({ messages }, { sessionManager }), {
		messages: [system, recovery, assistant, ordinary],
	});
	const previousSendMessage = runtime.sendMessage;
	const sent: unknown[] = [];
	runtime.sendMessage = (message: unknown) => {
		sent.push(message);
	};
	try {
		assert.equal(
			await contextHook({ messages: Object.freeze([system]) }, { sessionManager }),
			undefined,
		);
		assert.deepEqual(
			sent,
			[],
			"normal compaction without an assistant message must not create recovery metadata",
		);
	} finally {
		runtime.sendMessage = previousSendMessage;
	}
}
for (const count of [781, 43_000]) {
	const boundaryManager = SessionManager.inMemory(process.cwd());
	for (let i = 0; i < count; i++) {
		boundaryManager.appendCustomEntry("history-fixture", {});
	}
	let visits = 0;
	const getEntry = boundaryManager.getEntry.bind(boundaryManager);
	boundaryManager.getEntry = (id: string) => {
		visits++;
		return getEntry(id);
	};
	const event = { messages: [{ role: "assistant" }] };
	const ctx = { sessionManager: boundaryManager };
	const treeHook = extension.handlers.get("session_tree")?.[0];
	assert.ok(treeHook);
	await treeHook({}, ctx);
	await contextHook(event, ctx);
	assert.equal(visits, count, "Cold absence walks ancestry once");
	visits = 0;
	for (let i = 0; i < 100; i++) {
		await contextHook(event, ctx);
	}
	assert.equal(visits, 0, "Unchanged absent boundary does not rescan history");
	boundaryManager.appendCompaction("", null, 0);
	boundaryManager.appendCustomEntry("new-tail", {});
	visits = 0;
	await contextHook(event, ctx);
	assert.equal(
		visits,
		2,
		"Retain-none draft discovered from the next committed leaf stops at its compaction",
	);
	visits = 0;
	for (let i = 0; i < 100; i++) {
		await contextHook(event, ctx);
	}
	assert.equal(visits, 0);
	console.log(
		JSON.stringify({
			historyEntries: count,
			coldAbsentVisits: count,
			unchangedVisits: visits,
			newBoundaryVisits: 2,
		}),
	);
}

{
	const agentStart = extension.handlers.get("agent_start")?.[0];
	const agentEnd = extension.handlers.get("agent_end")?.[0];
	const agentSettled = extension.handlers.get("agent_settled")?.[0];
	const sessionCompact = extension.handlers.get("session_compact")?.[0];
	assert.ok(agentStart && agentEnd && agentSettled && sessionCompact);
	const previousSendMessage = runtime.sendMessage;
	const previousName = currentName;
	const sent: Array<{ triggerTurn: unknown }> = [];
	runtime.sendMessage = (_message: unknown, options?: { triggerTurn?: unknown }) => {
		sent.push({ triggerTurn: options?.triggerTurn });
	};
	try {
		currentName = "threshold-steer-name";
		const compactManager = SessionManager.inMemory(process.cwd());
		const compactionId = compactManager.appendCompaction("", null, 0);
		const compactionEntry = compactManager.getEntry(compactionId);
		assert.ok(compactionEntry !== undefined);
		const ctx = { sessionManager: compactManager };
		await sessionCompact({ compactionEntry, reason: "threshold", willRetry: false }, ctx);
		assert.deepEqual(sent, [], "pre-prompt threshold compaction waits for before_agent_start");
		await agentStart({}, {});
		await sessionCompact({ compactionEntry, reason: "threshold", willRetry: false }, ctx);
		await agentEnd({ messages: [] }, {});
		await sessionCompact({ compactionEntry, reason: "threshold", willRetry: false }, ctx);
		await sessionCompact({ compactionEntry, reason: "overflow", willRetry: true }, ctx);
		await agentStart({}, {});
		await sessionCompact({ compactionEntry, reason: "threshold", willRetry: false }, ctx);
		assert.deepEqual(
			sent,
			[{ triggerTurn: true }, { triggerTurn: false }, { triggerTurn: true }, { triggerTurn: true }],
			"mid-run threshold steers, post-agent_end appends, and willRetry still triggers",
		);
	} finally {
		runtime.sendMessage = previousSendMessage;
		currentName = previousName;
		await agentEnd({ messages: [] }, {});
		await agentSettled({ aborted: false }, {});
	}
}

// before_agent_start and session_compact must walk the deferred branch backwards
// instead of building a full session projection, while preserving compaction,
// recovery-precedence, and context_edit semantics.
{
	const beforeAgentStart = extension.handlers.get("before_agent_start")?.[0];
	const sessionCompact = extension.handlers.get("session_compact")?.[0];
	assert.ok(beforeAgentStart && sessionCompact);
	const ctx = { sessionManager: manager };
	assert.equal(await beforeAgentStart({}, ctx), undefined);
	const branch = mock.method(manager, "getBranch");
	const entry = mock.method(manager, "getEntry");
	let projections = 0;
	const preview = {
		pendingMessages: [{ role: "user", content: "queued", timestamp: 1 }],
		get contextMessages() {
			projections++;
			return manager.buildSessionProjection().messages;
		},
	};
	for (let i = 0; i < 100; i++) {
		manager.appendMessage({ role: "user", content: "followup", timestamp: i });
		assert.equal(await beforeAgentStart({}, ctx), undefined);
		assert.equal(await turnEnd({ entries: [], context: preview }, ctx), undefined);
	}
	assert.equal(branch.mock.callCount(), 0, "Appending messages must not copy a branch");
	assert.equal(entry.mock.callCount(), 100, "Read each new branch link exactly once");
	assert.equal(projections, 0, "Do not force lazy turn projections");
	branch.mock.restore();
	entry.mock.restore();
	const previous = manager.getLeafId();
	assert.ok(previous !== null);
	const renamed = manager.appendCustomMessageEntry(
		"pi-session-name",
		metadataContent("other"),
		false,
	);
	assert.notEqual(await beforeAgentStart({}, ctx), undefined);
	manager.appendContextEdit(renamed, null);
	assert.equal(await beforeAgentStart({}, ctx), undefined);
	manager.branch(renamed);
	await extension.handlers.get("session_tree")?.[0]?.({}, ctx);
	assert.notEqual(await beforeAgentStart({}, ctx), undefined);
	manager.branch(previous);
	assert.equal(await beforeAgentStart({}, ctx), undefined);
	let sentMessages: unknown[] = [];
	runtime.sendMessage = (message: unknown) => {
		sentMessages.push(message);
	};
	const runBranchCase = async (
		setup: (branchManager: SessionManager) => {
			compactionEntry?: ReturnType<SessionManager["getEntry"]>;
		},
	): Promise<{ beforeResult: unknown; compactSent: unknown[]; projectionCalls: number }> => {
		const branchManager = SessionManager.inMemory(process.cwd());
		const { compactionEntry } = setup(branchManager);
		let projectionCalls = 0;
		const origProjection = branchManager.buildSessionProjection.bind(branchManager);
		branchManager.buildSessionProjection = () => {
			projectionCalls += 1;
			return origProjection();
		};
		sentMessages = [];
		const beforeResult: unknown = await beforeAgentStart({}, { sessionManager: branchManager });
		if (compactionEntry !== undefined) {
			await sessionCompact(
				{ compactionEntry, reason: "manual", willRetry: false },
				{ sessionManager: branchManager },
			);
		}
		return { beforeResult, compactSent: [...sentMessages], projectionCalls };
	};

	assert.ok(currentName);
	const activeName = currentName;
	const kept = await runBranchCase((bm) => {
		const keptId = bm.appendCustomMessageEntry(
			"pi-session-name",
			metadataContent(activeName),
			false,
		);
		bm.appendMessage({ role: "user", content: "tail", timestamp: 1 });
		const compId = bm.appendCompaction("summary", keptId, 10);
		return { compactionEntry: bm.getEntry(compId) };
	});
	assert.equal(
		kept.projectionCalls,
		0,
		"before_agent_start/session_compact must not buildSessionProjection",
	);
	assert.equal(kept.beforeResult, undefined, "kept ordinary metadata suppresses duplicate emit");
	assert.deepEqual(
		kept.compactSent,
		[],
		"manual compaction with kept metadata suppresses duplicate emit",
	);

	const dropped = await runBranchCase((bm) => {
		bm.appendCustomMessageEntry("pi-session-name", metadataContent(activeName), false);
		const compId = bm.appendCompaction("summary", null, 10);
		return { compactionEntry: bm.getEntry(compId) };
	});
	assert.equal(dropped.projectionCalls, 0);
	assert.ok(dropped.beforeResult !== undefined, "retain-none compaction re-emits metadata");
	assert.equal(dropped.compactSent.length, 1, "manual retain-none compaction sends metadata");

	const edited = await runBranchCase((bm) => {
		const metaId = bm.appendCustomMessageEntry(
			"pi-session-name",
			metadataContent(activeName),
			false,
		);
		bm.appendContextEdit(metaId, null);
		return {};
	});
	assert.equal(edited.projectionCalls, 0);
	assert.ok(edited.beforeResult !== undefined, "deleted metadata via context_edit must re-emit");

	const recoveryOverridden = await runBranchCase((bm) => {
		const compId = bm.appendCompaction("summary", null, 10);
		bm.appendCustomMessageEntry("pi-session-name", metadataContent(activeName), false);
		bm.appendCustomMessageEntry("pi-session-name", metadataContent("stale-name"), false, {
			recoveryCompactionId: compId,
		});
		return {};
	});
	assert.equal(recoveryOverridden.projectionCalls, 0);
	assert.equal(
		recoveryOverridden.beforeResult,
		undefined,
		"ordinary metadata must still win over a later recovery entry during backwards branch walk",
	);
	console.log(
		"PASS before_agent_start and session_compact walk deferred branch without buildSessionProjection",
	);
}

// Headless delegated subagents: unnamed fresh children deactivate name_session and skip null-name
// prompts; forked children keep name_session active for prompt-cache stability without null-name prompts;
// named children preserve their assigned identity.
{
	process.env["PI_INTERCOM_PARENT_SESSION_ID"] = "parent-session-id";
	try {
		const runDelegatedCase = async (options: {
			sessionName?: string;
			forkedDeclaration?: boolean;
		}) => {
			let activeTools = ["bash", "name_session"];
			const childLoaded = await loadFactory(process.cwd(), sessionName);
			const { runtime: childRuntime } = childLoaded;
			childRuntime.getActiveTools = () => activeTools;
			childRuntime.setActiveTools = (next: string[]) => {
				activeTools = [...next];
			};
			childRuntime.getSessionName = () => options.sessionName;
			const ext = childLoaded.extensions[0];
			assert.ok(ext);
			const childManager = SessionManager.inMemory(process.cwd());
			if (options.forkedDeclaration === true) {
				// Record a forked parent system message that declared name_session.
				const appendMessage = childManager.appendMessage.bind(childManager);
				Reflect.apply(appendMessage, childManager, [
					{
						role: "system",
						content: "parent system",
						toolsRemoved: [{ name: "name_session", description: "previous", parameters: {} }],
						toolsAdded: [{ name: "name_session", description: "d", parameters: {} }],
						timestamp: 1,
					},
				]);
			}
			const childCtx = { hasUI: false, sessionManager: childManager };
			await ext.handlers.get("session_start")?.[0]?.({}, childCtx);
			const beforeResult = await ext.handlers.get("before_agent_start")?.[0]?.({}, childCtx);
			const turnResult = await ext.handlers.get("turn_end")?.[0]?.(
				{ entries: [], context: { contextMessages: [], pendingMessages: [] } },
				childCtx,
			);
			return { activeTools, beforeResult, turnResult };
		};

		const freshUnnamed = await runDelegatedCase({});
		assert.deepEqual(freshUnnamed.activeTools, ["bash"]);
		assert.equal(freshUnnamed.beforeResult, undefined);
		assert.equal(freshUnnamed.turnResult, undefined);

		const forkedUnnamed = await runDelegatedCase({ forkedDeclaration: true });
		assert.deepEqual(forkedUnnamed.activeTools, ["bash", "name_session"]);
		assert.equal(forkedUnnamed.beforeResult, undefined);
		assert.equal(forkedUnnamed.turnResult, undefined);

		const freshNamed = await runDelegatedCase({ sessionName: "subagent-1" });
		assert.deepEqual(freshNamed.activeTools, ["bash", "name_session"]);
		assert.ok(freshNamed.beforeResult !== undefined);
	} finally {
		delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	}
}

console.log(`kit session-name checks passed (${VERSION})`);
