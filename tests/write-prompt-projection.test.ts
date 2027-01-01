import assert from "node:assert/strict";
import { test } from "node:test";
import type * as piAi from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	type SessionEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { deferredSessionPrefixSnapshot } from "../extensions/write-prompt-config.ts";
import {
	assistantBase,
	createWritePromptHarness,
	xaiRegistry,
} from "./support/write-prompt-harness.test-support.ts";

await test("deferred snapshot hydrates edited and custom images on demand", (t) => {
	const manager = SessionManager.inMemory();
	const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });
	const user = manager.appendMessage({
		role: "user",
		timestamp: 1,
		content: [image("original")],
	});
	manager.appendContextEdit(user, { content: [image("replacement")] });
	manager.appendMessage({
		role: "custom",
		customType: "browser",
		display: false,
		timestamp: 2,
		content: [image("custom-image")],
	});
	const nativeProjection = t.mock.method(manager, "buildSessionProjection");
	const commandCtx = { sessionManager: manager };
	const vision = deferredSessionPrefixSnapshot(commandCtx, false);
	assert.equal(nativeProjection.mock.callCount(), 0);
	const hydrated = vision.hydrate(vision.messages, new Set());
	assert.deepEqual(
		hydrated.flatMap((message) =>
			message.role === "user" && Array.isArray(message.content) ? message.content : [],
		),
		[image("replacement"), image("custom-image")],
	);
	const textOnly = deferredSessionPrefixSnapshot(commandCtx, true);
	assert.equal(
		nativeProjection.mock.callCount(),
		0,
		"deferred snapshot avoids eager image hydration through the native projection path",
	);
	assert.equal(textOnly.messages[0]?.role, "user");
	assert.deepEqual(textOnly.messages[0].content, [
		{ type: "text", text: "Image reading is disabled." },
	]);
});

await test("materializes only surviving tail entries for rewriters while /side-question keeps full hydration", async (t) => {
	const harness = await createWritePromptHarness(t);
	const entries: SessionEntry[] = [];
	const hydrated = new Map<string, SessionEntry>();
	let parentId: string | null = null;
	let timestamp = 1;
	const addMessage = (
		id: string,
		message: piAi.Message,
		hydratedMessage: piAi.Message = message,
	): void => {
		const entry: SessionEntry = {
			type: "message",
			id,
			parentId,
			timestamp: new Date(timestamp * 1000).toISOString(),
			message,
		};
		entries.push(entry);
		hydrated.set(id, { ...entry, message: hydratedMessage });
		parentId = id;
		timestamp += 1;
	};
	const imageContent = (data: string) => [{ type: "image" as const, mimeType: "image/png", data }];
	addMessage(
		"early-image",
		{ role: "user", timestamp: 1, content: imageContent("") },
		{ role: "user", timestamp: 1, content: imageContent("early-hydrated-secret") },
	);
	for (let index = 0; index < 25; index += 1) {
		addMessage(`bulk-u-${index}`, {
			role: "user",
			timestamp,
			content: `BULK_USER_${index} ${"u".repeat(2_000)}`,
		});
		addMessage(`bulk-a-${index}`, {
			...assistantBase,
			stopReason: "stop",
			content: [{ type: "text", text: `BULK_ASSISTANT_${index} ${"a".repeat(2_000)}` }],
			timestamp,
		});
	}
	addMessage(
		"recent-image",
		{ role: "user", timestamp, content: imageContent("") },
		{ role: "user", timestamp, content: imageContent("recent-user-hydrated") },
	);
	addMessage(
		"recent-tool-image",
		{
			role: "toolResult",
			toolCallId: "image-call",
			toolName: "browser",
			isError: false,
			timestamp,
			content: [
				{ type: "text", text: "tool result text" },
				{ type: "image", mimeType: "image/png", data: "" },
			],
		},
		{
			role: "toolResult",
			toolCallId: "image-call",
			toolName: "browser",
			isError: false,
			timestamp,
			content: [
				{ type: "text", text: "tool result text" },
				{ type: "image", mimeType: "image/png", data: "recent-tool-hydrated" },
			],
		},
	);
	const customImage = { type: "image" as const, mimeType: "image/png", data: "" };
	const customEntry: SessionEntry = {
		type: "custom_message",
		id: "recent-custom",
		parentId,
		timestamp: new Date(timestamp * 1000).toISOString(),
		customType: "test",
		display: false,
		content: [{ type: "text", text: "custom message" }, customImage],
	};
	entries.push(customEntry);
	hydrated.set("recent-custom", {
		...customEntry,
		content: [
			{ type: "text", text: "custom message" },
			{ type: "image", mimeType: "image/png", data: "custom-hydrated" },
		],
	});
	parentId = "recent-custom";
	timestamp += 1;
	addMessage(
		"edit-target",
		{ role: "user", timestamp, content: imageContent("") },
		{ role: "user", timestamp, content: imageContent("target-old-should-not-leak") },
	);
	const editEntry: SessionEntry = {
		type: "context_edit",
		id: "edit-replacement",
		parentId,
		timestamp: new Date(timestamp * 1000).toISOString(),
		targetId: "edit-target",
		replacement: {
			content: [
				{ type: "text", text: "edited target" },
				{ type: "image", mimeType: "image/png", data: "" },
			],
		},
	};
	entries.push(editEntry);
	hydrated.set("edit-replacement", {
		...editEntry,
		replacement: {
			content: [
				{ type: "text", text: "edited target" },
				{ type: "image", mimeType: "image/png", data: "edit-hydrated" },
			],
		},
	});
	parentId = "edit-replacement";
	timestamp += 1;
	const leafEntry = entries.at(-1);
	assert.ok(leafEntry !== undefined);
	const leafId = leafEntry.id;
	const materialized: string[] = [];
	const fullProjectionCalls: number[] = [];
	const sessionManager = {
		getBranch: () => entries,
		getLeafId: () => leafId,
		getEntry: (id: string) => {
			materialized.push(id);
			return hydrated.get(id);
		},
		buildSessionProjection: () => {
			fullProjectionCalls.push(1);
			const hydratedEntries = entries.map((entry) => hydrated.get(entry.id) ?? entry);
			return buildSessionProjection(hydratedEntries, leafId);
		},
	};

	harness.resetState();
	let draftMessages: piAi.Message[] | undefined;
	await harness.writerCommand("draft").handler(
		"deferred hydration",
		harness.ctx({
			sessionManager,
			modelRegistry: xaiRegistry((_model, context) => {
				draftMessages = context.messages;
				return { text: "ok draft" };
			}),
			ui: { ...harness.baseUi, select: async () => "Deny" },
		}),
	);
	assert.ok(draftMessages !== undefined);
	assert.equal(fullProjectionCalls.length, 0, "bounded rewriter avoids full projection hydration");
	assert.deepEqual(
		[...materialized].sort(),
		["edit-replacement", "recent-custom", "recent-image", "recent-tool-image"],
		"only surviving tail image entries materialize",
	);
	const draftPayload = JSON.stringify(draftMessages);
	assert.ok(draftPayload.includes("recent-user-hydrated"));
	assert.ok(draftPayload.includes("recent-tool-hydrated"));
	assert.ok(draftPayload.includes("custom-hydrated"));
	assert.ok(draftPayload.includes("edit-hydrated"));
	assert.ok(!draftPayload.includes("target-old-should-not-leak"));
	assert.ok(!draftPayload.includes("early-hydrated-secret"));
	assert.ok(!draftPayload.includes("BULK_USER_0"));

	materialized.length = 0;
	let sideMessages: piAi.Message[] | undefined;
	await harness.writerCommand("side-question").handler(
		"full hydration",
		harness.ctx({
			sessionManager,
			modelRegistry: xaiRegistry((_model, context) => {
				sideMessages = context.messages;
				return { text: "ok answer" };
			}),
			ui: { ...harness.baseUi, select: async () => "Dismiss" },
		}),
	);
	assert.ok(sideMessages !== undefined);
	assert.equal(fullProjectionCalls.length, 0, "/side-question avoids full projection hydration");
	assert.deepEqual(
		[...materialized].sort(),
		["early-image", "edit-replacement", "recent-custom", "recent-image", "recent-tool-image"],
		"/side-question hydrates every surviving deferred image",
	);
	const sidePayload = JSON.stringify(sideMessages);
	assert.ok(sidePayload.includes("early-hydrated-secret"));
	assert.ok(sidePayload.includes("recent-user-hydrated"));
	assert.ok(sidePayload.includes("recent-tool-hydrated"));
	assert.ok(sidePayload.includes("custom-hydrated"));
	assert.ok(sidePayload.includes("edit-hydrated"));
	assert.ok(sidePayload.includes("BULK_USER_0"));
});

await test("images.blockImages skips hydration and dedupes consecutive disabled-image placeholders", async (t) => {
	const harness = await createWritePromptHarness(t);
	const blockedEntry: SessionEntry = {
		type: "message",
		id: "blocked-image",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "user",
			timestamp: 1,
			content: [
				{ type: "text", text: "look" },
				{ type: "image", mimeType: "image/png", data: "blocked-image-should-not-reach" },
				{ type: "image", mimeType: "image/png", data: "" },
			],
		},
	};
	const hydrationCalls: string[] = [];
	const sessionManager = {
		getBranch: () => [blockedEntry],
		getLeafId: () => "blocked-image",
		getEntry: (id: string) => {
			hydrationCalls.push(`getEntry:${id}`);
			throw new Error("blockImages must not materialize images");
		},
		buildSessionProjection: () => {
			hydrationCalls.push("buildSessionProjection");
			throw new Error("blockImages must not hydrate the full projection");
		},
	};
	harness.resetState();
	harness.setSettings({ images: { blockImages: true } });
	try {
		for (const command of ["draft", "side-question"] as const) {
			let blockedMessages: piAi.Message[] | undefined;
			await harness.writerCommand(command).handler(
				"blocked image",
				harness.ctx({
					sessionManager,
					modelRegistry: xaiRegistry((_model, context) => {
						blockedMessages = context.messages;
						return { text: "ok" };
					}),
					ui: {
						...harness.baseUi,
						select: async () => (command === "draft" ? "Deny" : "Dismiss"),
					},
				}),
			);
			assert.ok(blockedMessages !== undefined, `${command} reaches the provider`);
			const payload = JSON.stringify(blockedMessages);
			assert.ok(!payload.includes('"type":"image"'), `${command} sends no image blocks`);
			assert.ok(
				!payload.includes("blocked-image-should-not-reach"),
				`${command} never carries image data`,
			);
			assert.equal(
				(payload.match(/Image reading is disabled\./g) ?? []).length,
				1,
				`${command} dedupes consecutive disabled-image placeholders`,
			);
		}
		assert.deepEqual(hydrationCalls, []);
	} finally {
		harness.setSettings({});
	}
});

await test("tags ordinary compactionSummary as pi:compaction across /draft and /side-question", async (t) => {
	const harness = await createWritePromptHarness(t);
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "earlier turn", timestamp: 1 });
	const kept = manager.appendMessage({ role: "user", content: "kept human turn", timestamp: 2 });
	manager.appendCompaction("ORDINARY_COMPACTION_SUMMARY", kept, 100);
	manager.appendMessage({ role: "user", content: "after compaction turn", timestamp: 3 });

	const sessionManager = {
		getBranch: () => manager.getBranch(),
		getLeafId: () => manager.getLeafId(),
		getEntry: (id: string) => manager.getEntry(id),
		buildSessionProjection: () => manager.buildSessionProjection(),
	};

	for (const command of ["draft", "side-question"] as const) {
		harness.resetState();
		let sentMessages: piAi.Message[] | undefined;
		await harness.writerCommand(command).handler(
			"follow up",
			harness.ctx({
				sessionManager,
				modelRegistry: xaiRegistry((_model, context) => {
					sentMessages = context.messages;
					return { text: "ok" };
				}),
				ui: {
					...harness.baseUi,
					select: async () => (command === "draft" ? "Deny" : "Dismiss"),
				},
			}),
		);
		assert.ok(sentMessages !== undefined, `${command} must reach the provider`);
		const summaryMessage = sentMessages.find((message) =>
			JSON.stringify(message).includes("ORDINARY_COMPACTION_SUMMARY"),
		);
		assert.ok(
			summaryMessage !== undefined && "origin" in summaryMessage,
			`${command} must tag ordinary compactionSummary with origin`,
		);
		assert.deepEqual(summaryMessage.origin, { kind: "pi", name: "compaction" });
		const legacyKept = sentMessages.find((message) =>
			JSON.stringify(message).includes("kept human turn"),
		);
		assert.ok(legacyKept !== undefined && !("origin" in legacyKept));
	}
});
