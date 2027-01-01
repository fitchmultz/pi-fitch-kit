import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import sessionName from "../extensions/session-name.ts";
import {
	metadataType,
	nameContent,
	nameTool,
} from "./support/session-name-harness.test-support.ts";
import {
	drivenHandlers,
	handlerFor,
	loadFactory,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("unchanged naming metadata does not rewalk old branch entries or force a turn projection", async (t) => {
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(cwd);
	const loaded = await loadFactory(cwd, sessionName);
	const handlers = drivenHandlers(soleExtension(loaded));
	const before = handlerFor(handlers, "before_agent_start");
	const turnEnd = handlerFor(handlers, "turn_end");
	const context = handlerFor(handlers, "context_with_system");
	t.mock.property(process, "env", { ...process.env, PI_INTERCOM_PARENT_SESSION_ID: "" });
	loaded.runtime.getActiveTools = () => [nameTool];
	loaded.runtime.getSessionName = () => "existing-name";
	manager.appendCustomMessageEntry(metadataType, nameContent("existing-name"), false);
	assert.equal(await before({}, { sessionManager: manager }), undefined);

	const entry = t.mock.method(manager, "getEntry");
	const branch = t.mock.method(manager, "getBranch");
	const projection = t.mock.method(manager, "buildSessionProjection");
	const ctx = { sessionManager: manager };
	const event = {
		entries: [{ type: "custom", customType: "sibling-receipt", data: {} }],
		context: {
			pendingMessages: [],
			get contextMessages(): never {
				return assert.fail("an unrelated draft must not force the lazy context projection");
			},
		},
	};
	const newEntry = manager.appendMessage({ role: "user", content: "A follow-up", timestamp: 1 });
	assert.equal(await before({}, ctx), undefined);
	assert.equal(await turnEnd(event, ctx), undefined);
	assert.equal(await context({ messages: [{ role: "assistant" }] }, ctx), undefined);
	assert.equal(branch.mock.callCount(), 0);
	assert.equal(projection.mock.callCount(), 0);
	assert.ok(
		entry.mock.calls.every(({ arguments: [id] }) => id === newEntry),
		"only the new branch link may be visited",
	);
});

await test("compaction retaining a native custom message does not duplicate its name metadata", async (t) => {
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(cwd);
	const loaded = await loadFactory(cwd, sessionName);
	const { runtime } = loaded;
	const handlers = drivenHandlers(soleExtension(loaded));
	t.mock.property(process, "env", { ...process.env, PI_INTERCOM_PARENT_SESSION_ID: "" });
	runtime.getActiveTools = () => [nameTool];
	runtime.getSessionName = () => "retained-name";
	const kept = manager.appendMessage({
		role: "custom",
		customType: metadataType,
		content: nameContent("retained-name"),
		display: false,
		timestamp: 1,
	});
	const id = manager.appendCompaction("Summary with retained metadata", kept, 10);
	const ctx = { sessionManager: manager };
	const sent = t.mock.method(runtime, "sendMessage", () => {});
	assert.equal(await handlerFor(handlers, "before_agent_start")({}, ctx), undefined);
	await handlerFor(handlers, "session_compact")(
		{
			compactionEntry: manager.getEntry(id),
			reason: "manual",
			willRetry: false,
		},
		ctx,
	);
	assert.equal(sent.mock.callCount(), 0);
});

await test("the same content from another extension cannot stand in for a saved name", async (t) => {
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(cwd);
	const loaded = await loadFactory(cwd, sessionName);
	const before = handlerFor(drivenHandlers(soleExtension(loaded)), "before_agent_start");
	t.mock.property(process, "env", { ...process.env, PI_INTERCOM_PARENT_SESSION_ID: "" });
	loaded.runtime.getActiveTools = () => [nameTool];
	loaded.runtime.getSessionName = () => "actual-name";
	const content = nameContent("actual-name");
	manager.appendCustomMessageEntry("another-extension", content, false);
	assert.deepEqual(await before({}, { sessionManager: manager }), {
		message: {
			customType: metadataType,
			content,
			display: false,
			origin: { kind: "extension", name: "session-name" },
		},
	});
	const turnEnd = handlerFor(drivenHandlers(soleExtension(loaded)), "turn_end");
	assert.deepEqual(
		await turnEnd(
			{
				entries: [],
				context: { contextMessages: [], pendingMessages: [] },
			},
			{ sessionManager: manager },
		),
		{
			entries: [
				{
					type: "custom_message",
					customType: metadataType,
					content,
					display: false,
					origin: { kind: "extension", name: "session-name" },
				},
			],
		},
	);
});

await test("delegation hides naming only while an unnamed child has no inherited declaration", async (t) => {
	const cases = [
		{ label: "fresh unnamed child", name: undefined, inherited: false, active: false },
		{
			label: "unnamed fork with an inherited declaration",
			name: undefined,
			inherited: true,
			active: true,
		},
		{ label: "child assigned a name", name: "subagent-1", inherited: false, active: true },
	];
	for (const { label, name, inherited, active } of cases) {
		await t.test(label, async (subtest) => {
			subtest.mock.property(process, "env", {
				...process.env,
				PI_INTERCOM_PARENT_SESSION_ID: "fixture-parent",
			});
			const cwd = process.cwd();
			const manager = SessionManager.inMemory(cwd);
			const loaded = await loadFactory(cwd, sessionName);
			const { runtime } = loaded;
			const handlers = drivenHandlers(soleExtension(loaded));
			let activeTools = ["bash", nameTool];
			runtime.getActiveTools = () => activeTools;
			runtime.setActiveTools = (tools) => {
				activeTools = [...tools];
			};
			runtime.getSessionName = () => name;
			if (inherited) {
				const declaration = { name: nameTool, description: "Inherited tool", parameters: {} };
				manager.appendMessage({
					role: "system",
					content: "Inherited system prompt",
					toolsRemoved: [declaration],
					toolsAdded: [declaration],
					timestamp: 1,
				});
			}
			const ctx = { hasUI: false, sessionManager: manager };
			const result = await handlerFor(handlers, "before_agent_start")({}, ctx);
			assert.deepEqual(activeTools, active ? ["bash", nameTool] : ["bash"]);
			if (name === undefined) {
				assert.equal(result, undefined);
				assert.equal(
					await handlerFor(handlers, "turn_end")(
						{
							entries: [],
							context: { contextMessages: [], pendingMessages: [] },
						},
						ctx,
					),
					undefined,
				);
			} else {
				assert.deepEqual(result, {
					message: {
						customType: metadataType,
						content: nameContent(name),
						display: false,
						origin: { kind: "extension", name: "session-name" },
					},
				});
			}
		});
	}
});
