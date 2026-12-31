import assert from "node:assert/strict";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/compat";
import { fitClaudeRequest, ImageGuardCache } from "../extensions/anthropic-image-guard.ts";
import fastMode from "../extensions/fast-mode.ts";
import { claudeModel, screenshot } from "./support/anthropic-image.test-support.ts";
import {
	jsonList,
	loadFactory,
	makeStoredPng,
	requireRecord,
} from "./support/test-harness.test-support.ts";

type NativeStream = ReturnType<typeof anthropicMessagesApi>["streamSimple"];

await test("the native Anthropic serializer stays under 32 MB after caller payload replacement, with Fast on or off", async (t) => {
	await using dir = await mkdtempDisposable(join(tmpdir(), "pi-image-wire-"));
	// This file runs in its own node:test process, including Pi's provider registration.
	process.env["PI_CODING_AGENT_DIR"] = dir.path;
	delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	const { runtime } = await loadFactory(dir.path, fastMode);
	const fast = runtime.pendingProviderRegistrations.find(({ name }) => name === "anthropic")?.config
		.streamSimple;
	assert.ok(fast);
	const data = makeStoredPng(600, 600);
	const messages = Array.from({ length: 2 }, (_, i) => screenshot(data, i));
	const context = normalizeContext({
		messages,
		systemPrompt: `${"Unicode overhead: 🐎 漢字 ".repeat(1000)}${"x".repeat(29_000_000)}`,
		tools: [
			{
				name: "inspect",
				description: "tool schema overhead ".repeat(10_000),
				parameters: { type: "object", properties: {} },
			},
		],
	});
	const capture = async (stream: NativeStream, options?: SimpleStreamOptions) => {
		let request: RequestInit["body"];
		await stream(claudeModel, structuredClone(context), {
			apiKey: "offline-fixture",
			maxRetries: 0,
			...options,
			fetch: async (_url, init) => {
				request = init?.body;
				throw new Error("offline request capture");
			},
		}).result();
		assert.ok(typeof request === "string", "the SDK must send a serialized request");
		return {
			bytes: Buffer.byteLength(request),
			body: requireRecord(JSON.parse(request), "request"),
		};
	};
	const native = anthropicMessagesApi();
	const stream = native.streamSimple.bind(native);
	const baseline = await capture(stream);
	assert.ok(baseline.bytes > 32_000_000, "the unguarded SDK request must overflow");
	const metadata = { user_id: "x".repeat(50_000) };
	for (const enabled of [false, true]) {
		await writeFile(join(dir.path, "anthropic-fast.json"), JSON.stringify({ enabled }));
		const result = await capture(fast, {
			onPayload: (payload) => ({ ...requireRecord(payload, "onPayload"), metadata }),
		});
		assert.ok(result.bytes <= 32_000_000, `Fast=${enabled} uses ${result.bytes} bytes`);
		const images = jsonList(result.body["messages"], "messages")
			.flatMap((message) => jsonList(requireRecord(message, "message")["content"], "content"))
			.filter((part) => requireRecord(part, "content part")["type"] === "image");
		assert.equal(
			images.length,
			messages.length,
			"resize usable captures rather than dropping them",
		);
		assert.equal(result.body["speed"], enabled ? "fast" : undefined);
		assert.deepEqual(result.body["metadata"], metadata);
		assert.deepEqual(result.body["system"], baseline.body["system"]);
		assert.deepEqual(result.body["tools"], baseline.body["tools"]);
	}

	// The same callback the writer uses also works without the fast-mode override.
	const cache = new ImageGuardCache();
	const writer = { onPayload: (payload: unknown) => fitClaudeRequest(claudeModel, payload, cache) };
	const first = await capture(stream, writer);
	assert.ok(first.bytes <= 32_000_000);
	const dispatch = t.mock.method(Worker.prototype, "postMessage");
	const retry = await capture(stream, writer);
	assert.equal(dispatch.mock.callCount(), 0, "an unchanged request reuses its fitted captures");
	assert.deepEqual(retry.body, first.body);
	assert.deepEqual(messages, [screenshot(data, 0), screenshot(data, 1)]);
});
