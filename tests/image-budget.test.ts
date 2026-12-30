#!/usr/bin/env node
// Offline regressions through the real resizer and Anthropic serializer. No network.
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { anthropicMessagesApi } from "@earendil-works/pi-ai/compat";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	collectImages,
	ImageGuardCache,
	MAX_REQUEST_BYTES,
	payloadBytes,
	utf8ByteLength,
} from "../extensions/anthropic-images.ts";
import {
	loadFactory,
	makeStoredPng,
	requireRecord,
	jsonField,
	jsonList,
	jsonString,
} from "./support/test-harness.test-support.ts";

/** One framed image part for the tight-budget fixtures. */
type WireImage = { type: "image"; source: { type: string; media_type: string; data: string } };
/** One framed wire part for the tight-budget fixtures. */
type WirePart = WireImage | { type: "text"; text: string };

/** The wire stream the native Anthropic API and the fast-mode override share. */
type AnthropicStreamSimple = ReturnType<typeof anthropicMessagesApi>["streamSimple"];

const agentDir = mkdtempSync(join(tmpdir(), "pi-image-budget-"));
process.env["PI_CODING_AGENT_DIR"] = agentDir;
delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
const { prepareClaudeImages, fitClaudeRequest, sharedImageCache } =
	await import("../extensions/anthropic-image-guard.ts");
const { default: fastMode } = await import("../extensions/fast-mode.ts");
const ai = await import("@earendil-works/pi-ai");
const model: Model<"anthropic-messages"> = {
	api: "anthropic-messages",
	id: "claude-opus-5",
	name: "claude-opus-5",
	provider: "anthropic",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 320000,
	maxTokens: 4096,
};
const png = (width: number, height: number): string => makeStoredPng(width, height);
/** A synthetic user turn carrying one full-resolution screenshot. */
type ScreenshotTurn = {
	role: "user";
	timestamp: number;
	content: Array<
		{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }
	>;
};

const messages = (data: string, count: number): ScreenshotTurn[] =>
	Array.from({ length: count }, (_, index) => ({
		role: "user",
		timestamp: index + 1,
		content: [
			{ type: "text", text: `Screenshot ${index + 1}` },
			{ type: "image", mimeType: "image/png", data },
		],
	}));
const selected = process.argv[2];
if (selected === undefined || selected === "source") {
	const cache = sharedImageCache();
	const data = png(2400, 1400);
	const originals = messages(data, 7);
	for (const count of [6, 7]) {
		const outgoing = await prepareClaudeImages(model, originals.slice(0, count), cache);
		assert.ok(outgoing);
		assert.deepEqual(
			outgoing.map((message) => message.timestamp),
			originals.slice(0, count).map((message) => message.timestamp),
		);
		assert.deepEqual(
			outgoing
				.filter((message) => message.content.some((part) => part.type === "image"))
				.map((message) => message.timestamp),
			[count - 2, count - 1, count],
			"source safety budget must admit newest screenshots",
		);
		assert.ok(
			outgoing.every((message) => {
				const first = message.content.at(0);
				return (
					first !== undefined &&
					first.type === "text" &&
					first.text === `Screenshot ${message.timestamp}`
				);
			}),
		);
	}
	assert.ok(
		originals.every((message) => {
			const image = message.content.at(1);
			return image !== undefined && image.type === "image" && image.data === data;
		}),
		"saved sources stay full resolution",
	);
	// Several captures in one tool result must retain their original content ordering too.
	const tool = [{ role: "toolResult", content: originals.flatMap((message) => message.content) }];
	const toolTurn = (await prepareClaudeImages(model, tool, cache))?.at(0);
	if (toolTurn === undefined) {
		throw new Error("tool fixture missing");
	}
	assert.deepEqual(
		toolTurn.content
			.filter((part) => part.type === "text" && part.text.startsWith("Screenshot"))
			.map((part) => {
				if (part.type !== "text") {
					throw new Error("expected a text part");
				}
				return part.text;
			}),
		originals.map((message) => {
			const first = message.content.at(0);
			if (first === undefined || first.type !== "text") {
				throw new Error("fixture message lost its text part");
			}
			return first.text;
		}),
	);
	assert.equal(toolTurn.content.filter((part) => part.type === "image").length, 3);
	console.log(
		"source budget: newest three admitted on repeated requests; chronology and original sources preserved",
	);
}
if (selected === undefined || selected === "wire") {
	await test("serialized accounting is UTF-8 accurate without Node globals", () => {
		const payload = { messages: [{ role: "user", content: "🕊️ 世界 café Ω" }] };
		const expected = Buffer.byteLength(JSON.stringify({ ...payload, stream: true }));
		const samples = [
			"",
			"ascii",
			"café Ω",
			"世界",
			"🕊️🐎",
			"\ud83d",
			"\udd4a",
			"\ud83da",
			"\ud83d\ud83d\udd4a",
		];
		const expectedLengths = samples.map((sample) => Buffer.byteLength(sample, "utf8"));
		const original = globalThis.Buffer;
		try {
			Reflect.deleteProperty(globalThis, "Buffer");
			assert.equal(payloadBytes(payload), expected);
			for (let index = 0; index < samples.length; index += 1) {
				assert.equal(utf8ByteLength(samples[index] ?? ""), expectedLengths[index]);
			}
		} finally {
			globalThis.Buffer = original;
		}
	});

	await test("a loose request after a tight branch matches a cold fit at the model's dimensions", async () => {
		const data = png(2400, 24);
		const imageModel = {
			...model,
			inputLimits: {
				maxRequestBytes: 33_554_432,
				images: { maxDimension: 8000, maxPerRequest: 600 },
			},
		};
		const fit = async (
			cache: ImageGuardCache,
			allowance: number,
			target = imageModel,
		): Promise<string> => {
			const payload = {
				system: "x".repeat(MAX_REQUEST_BYTES - allowance),
				messages: [
					{
						role: "user",
						content: [
							{
								type: "image",
								source: { type: "base64", media_type: "image/png", data },
							},
						],
					},
				],
			};
			assert.ok(payloadBytes(payload) > MAX_REQUEST_BYTES && payloadBytes(payload) < 33_554_432);
			await fitClaudeRequest(target, payload, cache);
			assert.ok(payloadBytes(payload) <= MAX_REQUEST_BYTES);
			const [capture] = collectImages(payload);
			assert.ok(capture);
			return capture.image.source.data;
		};
		const cache = new ImageGuardCache();
		const tight = await fit(cache, 10_000);
		const cold = await fit(new ImageGuardCache(), 250_000);
		assert.notEqual(tight, cold);
		assert.equal(await fit(cache, 250_000), cold);
		const small = await fit(cache, 250_000, {
			...imageModel,
			inputLimits: {
				...imageModel.inputLimits,
				images: { maxDimension: 1200, maxPerRequest: 600 },
			},
		});
		const host: object = await import("@earendil-works/pi-coding-agent");
		const native =
			("supportsNativeImageBudget" in host && host.supportsNativeImageBudget === true) ||
			("applyRequestImageBudget" in host && typeof host.applyRequestImageBudget === "function");
		assert.equal(small !== cold, native);
		const result = await cache.fits.get(data)?.pending;
		assert.equal(result?.width, native ? 1200 : 2000);
		assert.equal(await fit(cache, 250_000), cold);
		assert.equal((await cache.fits.get(data)?.pending)?.width, native ? 2400 : 2000);
	});

	await test("an undecodable largest capture cannot evict a healthy older screenshot", async () => {
		const good = png(10, 10);
		const payload = {
			system: "x".repeat(MAX_REQUEST_BYTES - 2000),
			messages: [
				{
					role: "user",
					content: [good, "A".repeat(4096)].map((data) => ({
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					})),
				},
			],
		};
		await fitClaudeRequest(model, payload);
		assert.deepEqual(
			collectImages(payload).map(({ image }) => image.source.data),
			[good],
		);
		assert.ok(payloadBytes(payload) <= MAX_REQUEST_BYTES);
	});

	await test("an oversized source drops itself without evicting a healthy older image", async () => {
		const { RequestFit } = await import("../extensions/anthropic-image-resize.ts");
		const { resizeImage } = await import("@earendil-works/pi-coding-agent");
		const healthy = png(10, 10);
		const oversized = "A".repeat(32 * 1024 * 1024 + 1);
		const payload = {
			messages: [
				{
					role: "user",
					content: [healthy, oversized].map((data) => ({
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					})),
				},
			],
		};
		const fit = new RequestFit(
			payload,
			payloadBytes(payload),
			collectImages(payload),
			new ImageGuardCache(),
			{ resizeImage },
		);
		await fit.reduce();
		assert.deepEqual(
			collectImages(payload).map(({ image }) => image.source.data),
			[healthy],
		);
		assert.ok(payloadBytes(payload) <= MAX_REQUEST_BYTES);
	});

	await test("failure decoding a previously resized capture omits only that capture", async () => {
		const { RequestFit } = await import("../extensions/anthropic-image-resize.ts");
		const { resizeImage } = await import("@earendil-works/pi-coding-agent");
		const older = png(10, 10);
		const newest = png(20, 20);
		const payload = {
			system: "",
			messages: [
				{
					content: [older, newest].map((data) => ({
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					})),
				},
			],
		};
		const overhead = payloadBytes(payload) - older.length - newest.length;
		// Leave room for both healthy images and each host's coordinate notes.
		payload.system = "x".repeat(MAX_REQUEST_BYTES - overhead - 775);
		let failedData: string | undefined;
		let failed = false;
		const fit = new RequestFit(
			payload,
			payloadBytes(payload),
			collectImages(payload),
			new ImageGuardCache(),
			{
				resizeImage: async (input, mimeType, options) => {
					const data = Buffer.from(input).toString("base64");
					if (data === failedData) {
						failed = true;
						throw new Error("second pass decoder failure");
					}
					const result = await resizeImage(input, mimeType, options);
					if (data === newest) {
						failedData = result?.data;
					}
					return result;
				},
			},
		);
		await fit.reduce();
		assert.ok(failed);
		assert.equal(collectImages(payload).length, 1);
		assert.match(JSON.stringify(payload.messages), /original 10x10/);
		assert.ok(payloadBytes(payload) <= MAX_REQUEST_BYTES);
	});

	await test("same-dimension re-encodes omit a coordinate note", async () => {
		const { resizeContextImages } = await import("../extensions/anthropic-image-resize.ts");
		const original = "b3JpZ2luYWw=";
		const resizedData = "cmVzaXplZA==";
		const outgoing = await resizeContextImages(
			[
				{
					role: "user",
					content: [{ type: "image", mimeType: "image/png", data: original }],
				},
			],
			new ImageGuardCache(),
			{
				resizeImage: async () => ({
					data: resizedData,
					mimeType: "image/png",
					originalWidth: 20,
					originalHeight: 20,
					width: 20,
					height: 20,
					wasResized: true,
				}),
			},
		);
		assert.ok(outgoing);
		assert.deepEqual(outgoing[0]?.content, [
			{ type: "image", data: resizedData, mimeType: "image/png" },
		]);
	});

	const { runtime } = await loadFactory(agentDir, fastMode);
	const anthropicFast = runtime.pendingProviderRegistrations.find(
		({ name }) => name === "anthropic",
	)?.config;
	assert.ok(anthropicFast?.streamSimple, "fast-mode must register an anthropic provider");
	const data = png(600, 600);
	const wireImageCount = 4;
	const originals = messages(data, wireImageCount);
	const outgoing = (await prepareClaudeImages(model, originals)) ?? originals;
	const context = ai.normalizeContext({
		messages: outgoing,
		systemPrompt: `${"Unicode overhead: 🐎 漢字 ".repeat(1_000)}${"x".repeat(25_200_000)}`,
		tools: [
			{
				name: "inspect",
				description: "tool schema overhead ".repeat(10000),
				parameters: { type: "object", properties: {} },
			},
		],
	});
	const capture = async (
		stream: AnthropicStreamSimple,
		options: SimpleStreamOptions = {},
	): Promise<{ bytes: number; body: Record<string, unknown> }> => {
		let body: RequestInit["body"];
		const response = await stream(model, structuredClone(context), {
			apiKey: "synthetic",
			maxRetries: 0,
			...options,
			fetch: async (
				_url: Parameters<typeof fetch>[0],
				init: Parameters<typeof fetch>[1],
			): Promise<Response> => {
				if (init === undefined) {
					throw new Error("offline capture received no request init");
				}
				body = init.body;
				throw new Error("offline capture complete");
			},
		}).result();
		assert.equal(response.stopReason, "error");
		if (typeof body !== "string") {
			throw new Error(response.errorMessage ?? "offline capture lost its body");
		}
		return {
			bytes: Buffer.byteLength(body),
			body: requireRecord(JSON.parse(body), "captured request body"),
		};
	};
	const native = anthropicMessagesApi();
	const nativeStreamSimple = native.streamSimple.bind(native);
	const baseline = await capture(nativeStreamSimple);
	assert.ok(baseline.bytes > 32_000_000, "fixture must reproduce native aggregate overflow");
	assert.ok(jsonList(baseline.body["system"], "body system").length > 0);
	assert.equal(jsonList(baseline.body["tools"], "body tools").length, 1);
	for (const fast of [false, true]) {
		writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: fast }));
		const result = await capture(anthropicFast.streamSimple, {
			// A replacement hook and fast-mode speed are both included in final accounting.
			onPayload: (payload) => ({
				...requireRecord(payload, "onPayload payload"),
				metadata: { user_id: "x".repeat(50000) },
			}),
		});
		assert.ok(result.bytes <= 32_000_000, `final request is ${result.bytes} bytes`);
		assert.equal(
			jsonList(result.body["messages"], "body messages")
				.flatMap((message) => requireRecord(message, "body message")["content"])
				.filter((part) => requireRecord(part, "body part")["type"] === "image").length,
			wireImageCount,
			"resize instead of dropping usable screenshots",
		);
		assert.equal(result.body["speed"], fast ? "fast" : undefined);
		assert.deepEqual(result.body["system"], baseline.body["system"]);
		assert.deepEqual(result.body["tools"], baseline.body["tools"]);
		assert.equal(
			jsonString(jsonField(result.body, "metadata", "body metadata")["user_id"], "user_id").length,
			50000,
		);
	}
	// The writer's native callback also works without the fast-mode provider override.
	const writer = await capture(nativeStreamSimple, {
		onPayload: (payload) => fitClaudeRequest(model, payload),
	});
	assert.ok(writer.bytes <= 32_000_000);
	// Every over-limit turn resends the same captures; the shared cache must spare them native work.
	const repeated: SimpleStreamOptions = {
		onPayload: (payload) => fitClaudeRequest(model, payload, sharedImageCache()),
	};
	const first = await capture(nativeStreamSimple, repeated);
	let workers = 0;
	const workerHook = createHook({
		init(_id: number, type: string) {
			if (type === "WORKER") {
				workers += 1;
			}
		},
	}).enable();
	try {
		const repeat = await capture(nativeStreamSimple, repeated);
		assert.equal(workers, 0, "a repeated over-limit request must reuse its native results");
		assert.deepEqual(repeat.body, first.body, "repeated requests resend identical image bytes");
	} finally {
		workerHook.disable();
	}
	const toolPayload = {
		messages: [
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "capture",
						content: originals
							.flatMap((message) => message.content)
							.map((part) =>
								part.type === "image"
									? {
											type: "image",
											source: { type: "base64", data: part.data, media_type: part.mimeType },
										}
									: part,
							),
					},
				],
			},
		],
	};
	await fitClaudeRequest(model, toolPayload);
	assert.ok(Buffer.byteLength(JSON.stringify(toolPayload)) <= 32_000_000);
	const toolMessage = toolPayload.messages.at(0);
	if (toolMessage === undefined) {
		throw new Error("tool payload lost its message");
	}
	const toolPart = toolMessage.content.at(0);
	if (toolPart === undefined) {
		throw new Error("tool payload lost its tool_result part");
	}
	assert.equal(
		jsonList(toolPart.content, "tool_result content").filter(
			(part) => requireRecord(part, "tool_result part")["type"] === "image",
		).length,
		wireImageCount,
	);
	const textOnly = { messages: [{ role: "user", content: "x".repeat(32_000_001) }] };
	assert.equal(
		await fitClaudeRequest(model, textOnly),
		textOnly,
		"native text overflow remains outside image guard scope",
	);
	const unfixableImage = {
		type: "image",
		source: { type: "base64", media_type: "image/png", data },
	};
	const unfixable = {
		messages: [...textOnly.messages, { role: "user", content: [unfixableImage] }],
	};
	await fitClaudeRequest(model, unfixable);
	const unfixableTurn = unfixable.messages.at(-1);
	if (unfixableTurn === undefined) {
		throw new Error("unfixable payload lost its image turn");
	}
	const unfixablePart = unfixableTurn.content.at(0);
	assert.equal(
		unfixablePart,
		unfixableImage,
		"do not discard images when text alone exceeds the cap",
	);
	assert.equal(unfixableImage.source.data, data);
	const nonClaude = structuredClone(baseline.body);
	assert.equal(await fitClaudeRequest({ ...model, id: "other-model" }, nonClaude), nonClaude);
	assert.deepEqual(
		nonClaude,
		baseline.body,
		"non-Claude requests retain even oversized image payloads",
	);
	assert.ok(
		originals.every((message) => {
			const image = message.content.at(1);
			return image !== undefined && image.type === "image" && image.data === data;
		}),
	);
	console.log(
		`wire budget: native ${baseline.bytes} bytes; guarded main fast on/off and writer under 32 MB, all ${wireImageCount} images retained`,
	);

	// Tight framing/coordinate-note budgets used to drop the largest (newest)
	// image during fallback even when both images could fit after further resizing.
	for (const allowance of [775, 500]) {
		const image = (imageData: string): WireImage => ({
			type: "image",
			source: { type: "base64", media_type: "image/png", data: imageData },
		});
		const old = image(png(10, 10));
		const newest = image(png(20, 20));
		const text: WirePart = { type: "text", text: "" };
		const content: WirePart[] = [text, old, newest];
		const payload = { messages: [{ role: "user", content }] };
		const overhead =
			Buffer.byteLength(JSON.stringify({ ...payload, stream: true })) -
			old.source.data.length -
			newest.source.data.length;
		text.text = "x".repeat(32_000_000 - overhead - allowance);
		await fitClaudeRequest(model, payload);
		assert.ok(Buffer.byteLength(JSON.stringify({ ...payload, stream: true })) <= 32_000_000);
		assert.ok(content.includes(newest), "newest image survives when the budget cannot hold both");
		assert.equal(
			content.includes(old),
			allowance === 775,
			"further resizing preserves both when feasible; otherwise omit oldest",
		);
		assert.equal(content.at(0), text);
		const lastPart = content.at(-1);
		if (lastPart === undefined || lastPart.type !== "text") {
			throw new Error("coordinate note missing after tight-budget fit");
		}
		assert.match(
			lastPart.text,
			/original 20x20/,
			"repeated resizing retains the original coordinate mapping",
		);
	}
	console.log(
		"tight wire budget: further resizing before omission; oldest omitted first; coordinate mapping preserved",
	);
}
