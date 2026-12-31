import assert from "node:assert/strict";
import { test } from "node:test";
import * as host from "@earendil-works/pi-coding-agent";
import { fitClaudeRequest, ImageGuardCache } from "../extensions/anthropic-image-guard.ts";
import { RequestFit } from "../extensions/anthropic-image-resize.ts";
import { collectImages } from "../extensions/anthropic-images.ts";
import { claudeModel, wireImage } from "./support/anthropic-image.test-support.ts";
import { makeStoredPng } from "./support/test-harness.test-support.ts";

const requestLimit = 32_000_000;
const wireBytes = (payload: object): number =>
	Buffer.byteLength(JSON.stringify({ ...payload, stream: true }));

await test("a fit made for a tight branch or smaller dimension does not degrade a later request", async () => {
	const source = makeStoredPng(2400, 24);
	const target = (maxDimension: number) => ({
		...claudeModel,
		inputLimits: { maxRequestBytes: 33_554_432, images: { maxDimension, maxPerRequest: 600 } },
	});
	const fit = async (cache: ImageGuardCache, allowance: number, maxDimension = 8000) => {
		const image = wireImage(source);
		const content = [image];
		const payload = {
			system: "x".repeat(requestLimit - allowance),
			messages: [{ role: "user", content }],
		};
		assert.ok(wireBytes(payload) > requestLimit);
		await fitClaudeRequest(target(maxDimension), payload, cache);
		assert.ok(wireBytes(payload) <= requestLimit);
		assert.ok(content.includes(image));
		return { data: image.source.data, note: content.find((part) => part.type === "text")?.text };
	};
	const cache = new ImageGuardCache();
	const tight = await fit(cache, 10_000);
	const cold = await fit(new ImageGuardCache(), 250_000);
	assert.notEqual(tight.data, cold.data);
	assert.deepEqual(await fit(cache, 250_000), cold);
	const smaller = await fit(cache, 250_000, 1200);
	const sdk: object = host;
	const native =
		("supportsNativeImageBudget" in sdk && sdk.supportsNativeImageBudget === true) ||
		("applyRequestImageBudget" in sdk && typeof sdk.applyRequestImageBudget === "function");
	if (native) {
		assert.notEqual(smaller.data, cold.data);
		assert.match(smaller.note ?? "", /original 2400x24, displayed at 1200x12/);
	} else {
		assert.deepEqual(smaller, cold);
		assert.match(cold.note ?? "", /displayed at 2000x20/);
	}
	assert.deepEqual(await fit(cache, 250_000), cold);
});

await test("a corrupt or oversized new capture cannot evict a healthy older screenshot", async () => {
	for (const [label, data, overhead] of [
		["corrupt", "A".repeat(4096), requestLimit - 2000],
		["oversized", "A".repeat(32 * 1024 * 1024 + 1), 0],
	] as const) {
		const healthy = wireImage(makeStoredPng(10, 10));
		const invalid = wireImage(data);
		const content = [healthy, invalid];
		const payload = { system: "x".repeat(overhead), messages: [{ role: "user", content }] };
		await fitClaudeRequest(claudeModel, payload);
		assert.ok(wireBytes(payload) <= requestLimit, label);
		assert.equal(content[0], healthy);
		assert.ok(content[1]?.type === "text", label);
		assert.match(content[1].text ?? "", /Image omitted/);
	}
});

await test("a decoder failure on a previously resized capture leaves the healthy capture in the request", async () => {
	const older = wireImage(makeStoredPng(10, 10));
	const original = makeStoredPng(20, 20);
	const newest = wireImage(original);
	const content = [older, newest];
	const payload = { system: "", messages: [{ role: "user", content }] };
	const framing = wireBytes(payload) - older.source.data.length - original.length;
	payload.system = "x".repeat(requestLimit - framing - 775);
	let resizedCapture: string | undefined;
	let failed = false;
	await new RequestFit(payload, wireBytes(payload), collectImages(payload), new ImageGuardCache(), {
		resizeImage: async (input, mimeType, options) => {
			const data = Buffer.from(input).toString("base64");
			if (data === resizedCapture) {
				failed = true;
				throw new Error("second pass decoder failure");
			}
			const result = await host.resizeImage(input, mimeType, options);
			if (data === original) {
				resizedCapture = result?.data;
			}
			return result;
		},
	}).reduce();
	assert.ok(failed, "the decoder received the already resized capture");
	assert.deepEqual(
		content.filter((part) => part.type === "image"),
		[older],
	);
	assert.match(content.map(({ text }) => text).join(""), /original 10x10/);
	assert.ok(wireBytes(payload) <= requestLimit);
});

await test("tight budgets resize images within tool results before omitting the oldest", async () => {
	for (const [allowance, keepsOlder] of [
		[775, true],
		[500, false],
	] as const) {
		const older = wireImage(makeStoredPng(10, 10));
		const newest = wireImage(makeStoredPng(20, 20));
		const text = { type: "text", text: "" };
		const content = [text, older, newest];
		const payload = {
			messages: [
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "capture", content }] },
			],
		};
		const framing = wireBytes(payload) - older.source.data.length - newest.source.data.length;
		text.text = "x".repeat(requestLimit - framing - allowance);
		await fitClaudeRequest(claudeModel, payload);
		assert.ok(wireBytes(payload) <= requestLimit);
		assert.deepEqual(
			content.filter((part) => part.type === "image"),
			keepsOlder ? [older, newest] : [newest],
		);
		assert.equal(content[0], text);
		assert.match(
			content.at(-1)?.text ?? "",
			/original 20x20/,
			"repeated resizing preserves the original mapping",
		);
	}
});

await test("the wire fit leaves non-Claude and text-only overflow to the provider", async () => {
	const data = makeStoredPng(10, 10);
	const text = "x".repeat(requestLimit + 1);
	const image = wireImage(data);
	const content = [image];
	const payload = {
		messages: [
			{ role: "user", content: text },
			{ role: "user", content },
		],
	};
	assert.equal(await fitClaudeRequest(claudeModel, payload), payload);
	assert.deepEqual(content, [wireImage(data)]);

	const withRoomForResize = {
		...payload,
		messages: [
			{ role: "user", content: "x".repeat(requestLimit - 500) },
			{ role: "user", content },
		],
	};
	assert.ok(wireBytes(withRoomForResize) > requestLimit);
	await fitClaudeRequest({ ...claudeModel, id: "other-model" }, withRoomForResize);
	assert.deepEqual(content, [wireImage(data)]);
});
