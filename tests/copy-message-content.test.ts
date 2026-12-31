import assert from "node:assert/strict";
import { test } from "node:test";
import {
	collectCopyableMessages,
	collectProjectedMessages,
	latestCopyableMessage,
} from "../extensions/copy-message-content.ts";
import { invisibleReplies } from "./support/test-harness.test-support.ts";

const chatEntry = (id: string, role: "user" | "assistant", content: string) => ({
	id,
	type: "message",
	message: { role, content },
});

await test("copyable history omits private entries and invisible replies, preserving visible text verbatim", () => {
	const visible = " \u200b\x1b[32mDone 👩‍💻\x1b[0m\n";
	const entries = [
		chatEntry("visible", "assistant", visible),
		...invisibleReplies.map((text, index) => chatEntry(`invisible-${index}`, "assistant", text)),
		{ type: "message", message: { role: "system", content: "private prompt" } },
		{ type: "custom_message", display: false, content: "private notice" },
		{ type: "custom_message", display: true, content: "visible notice" },
	];
	assert.deepEqual(
		collectCopyableMessages({ sessionManager: { getBranch: () => entries } }).map(
			({ text }) => text,
		),
		[visible, "visible notice"],
	);
});

await test("active context replaces edited text and drops removed replies and superseded compactions", () => {
	const entries = [
		chatEntry("old", "user", "old user"),
		chatEntry("keep", "user", "kept user"),
		{ type: "compaction", summary: "superseded", firstKeptEntryId: "old" },
		{ id: "notice", type: "custom_message", display: true, content: "original notice" },
		chatEntry("remove", "assistant", "deleted reply"),
		{ type: "compaction", summary: "latest summary", firstKeptEntryId: "keep" },
		{ type: "context_edit", targetId: "notice", replacement: { content: "edited notice" } },
		{ type: "context_edit", targetId: "remove", replacement: null },
		chatEntry("final", "assistant", "final reply"),
	];
	assert.deepEqual(
		collectProjectedMessages({ sessionManager: { getBranch: () => entries } }).map(
			({ text }) => text,
		),
		["latest summary", "kept user", "edited notice", "final reply"],
	);
});

await test("latest uses Fitch Pi summary-block order only when both the provider block and system message exist", () => {
	const block = { type: "compaction", content: "opaque" };
	const systemMessage = { role: "system", content: "instructions" };
	for (const [metadata, expected] of [
		[{ systemMessage, providerSummary: { block } }, "summary"],
		[{ systemMessage, providerSummary: { provider: "openai", scope: "prefix" } }, "kept reply"],
		[{ providerSummary: { block } }, "kept reply"],
	] as const) {
		const getBranch = () => [
			chatEntry("old", "user", "earlier user"),
			chatEntry("keep", "assistant", "kept reply"),
			{ type: "compaction", summary: "summary", firstKeptEntryId: "keep", ...metadata },
		];
		const messages = collectProjectedMessages({ sessionManager: { getBranch } });
		assert.equal(latestCopyableMessage(messages, true)?.text, expected);
		assert.equal(latestCopyableMessage(messages, false)?.text, "kept reply");
	}
});
