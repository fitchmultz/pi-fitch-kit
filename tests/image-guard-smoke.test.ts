import assert from "node:assert/strict";
import { test } from "node:test";
import * as host from "@earendil-works/pi-coding-agent";
import guard from "../extensions/anthropic-image-guard.ts";
import { claudeModel, imagePart, widePng } from "./support/anthropic-image.test-support.ts";
import {
	drivenHandlers,
	handlerFor,
	jsonList,
	loadFactory,
	makeStoredPng,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

const smallBmp = "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAAD/AA==";
const wide = () => ({ role: "user", content: [imagePart(widePng)] });

async function loadContextHook() {
	const loaded = await loadFactory(import.meta.dirname, guard);
	return handlerFor(drivenHandlers(soleExtension(loaded)), "context_with_system");
}

function contentAt(result: unknown, index = 0): Record<string, unknown>[] {
	const messages = jsonList(requireRecord(result, "context result")["messages"], "messages");
	const message = requireRecord(messages[index], "message");
	return jsonList(message["content"], "content").map((item) => requireRecord(item, "content item"));
}

await test("the loaded guard follows Claude's wire API across direct and gateway routes", async () => {
	const context = await loadContextHook();
	for (const [provider, api, id, guarded] of [
		["anthropic", "anthropic-messages", "claude-opus-5", true],
		["cloudflare-ai-gateway", "anthropic-messages", "claude-fable-5", true],
		["vercel-ai-gateway", "anthropic-messages", "anthropic/claude-opus-5", true],
		["vercel-ai-gateway", "anthropic-messages", "openai/gpt-5.6-sol", false],
		["cloudflare-ai-gateway", "openai-completions", "claude-opus-5", false],
	] as const) {
		const original =
			provider === "cloudflare-ai-gateway"
				? { ...wide(), role: "custom", customType: "capture", display: false }
				: wide();
		const saved = structuredClone(original);
		const result = await context({ messages: [original] }, { model: { provider, api, id } });
		if (guarded) {
			const [note, image] = contentAt(result);
			assert.match(String(note?.["text"]), /original 2001x1, displayed at 2000x1/, provider);
			assert.ok(image?.["type"] === "image");
			assert.notEqual(image["data"], widePng);
		} else {
			assert.equal(result, undefined, `${provider} on ${api}`);
		}
		assert.deepEqual(original, saved);
	}
});

await test("ingestion-only, invalid, and unenforced budgets keep context resizing active", async () => {
	const context = await loadContextHook();
	const sdk: object = host;
	const native =
		("supportsNativeImageBudget" in sdk && sdk.supportsNativeImageBudget === true) ||
		("applyRequestImageBudget" in sdk && typeof sdk.applyRequestImageBudget === "function");
	for (const [label, images, defers] of [
		[
			"ingestion limits",
			{
				maxPerRequest: 600,
				resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
			},
			false,
		],
		["request dimension", { maxDimension: 8000 }, native],
		["request base64 bytes", { maxBase64Bytes: 10_485_760 }, native],
		["nonfinite or nonpositive limits", { maxDimension: Infinity, maxBase64Bytes: 0 }, false],
	] as const) {
		const result = await context(
			{ messages: [wide()] },
			{
				model: { ...claudeModel, inputLimits: { maxRequestBytes: 33_554_432, images } },
			},
		);
		if (defers) {
			assert.equal(result, undefined, label);
		} else {
			assert.match(String(contentAt(result)[0]?.["text"]), /displayed at 2000x1/, label);
		}
	}
});

await test("the guard replaces unusable captures with reasons and keeps adjoining text and images", async () => {
	const context = await loadContextHook();
	const healthy = imagePart(makeStoredPng(1, 1));
	const text = { type: "text", text: "Useful capture context" };
	for (const [part, reason] of [
		[imagePart(smallBmp, "image/bmp"), /does not support this image type/],
		[imagePart("invalid"), /could not be resized/],
		[imagePart("A".repeat(32 * 1024 * 1024 + 1)), /resize safety limit/],
	] as const) {
		const messages = [
			{ role: "compactionSummary", summary: "Summary without image blocks" },
			{ role: "custom", customType: "capture", display: false, content: [text, part, healthy] },
		];
		const [originalText, omission, retained] = contentAt(
			await context({ messages }, { model: claudeModel }),
			1,
		);
		assert.deepEqual(originalText, text);
		assert.ok(omission?.["type"] === "text");
		assert.match(String(omission["text"]), reason);
		assert.deepEqual(retained, healthy);
		assert.deepEqual(messages[1]?.content, [text, part, healthy]);
	}
});

await test("valid in-limit images and malformed parts do not trigger a context rewrite", async () => {
	const context = await loadContextHook();
	const content = [
		imagePart(makeStoredPng(1, 1)),
		{ type: "image", data: 1, mimeType: "image/png" },
		{ type: "image", data: "missing media type" },
	];
	assert.equal(
		await context({ messages: [{ role: "user", content }] }, { model: claudeModel }),
		undefined,
	);
});
