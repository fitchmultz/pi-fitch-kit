import assert from "node:assert/strict";
import { test } from "node:test";
import { createAnthropicImageGuardHook, type PayloadHook } from "../durable/index.ts";
import {
	collectImages,
	type ImageBlock,
	MAX_REQUEST_BYTES,
	omittedImageBlock,
	payloadBytes,
} from "../extensions/anthropic-images.ts";
import { makeStoredPng } from "./support/test-harness.test-support.ts";

const api = { conversationId: 7, taskId: 19 };
const claude = { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet" };
const gpt = {
	provider: "openai",
	api: "openai-responses",
	id: "gpt-6.2-astra",
	baseUrl: "https://api.openai.com/v1",
};

const image = (data: string, media_type = "image/png"): ImageBlock => ({
	type: "image",
	source: { type: "base64", data, media_type },
});
const markedImage = (data: string) => ({
	...image(data),
	cache_control: { type: "ephemeral" },
});
const oversized = (...blocks: object[]) => ({
	messages: [
		{
			role: "user",
			content: [{ type: "text", text: "x".repeat(MAX_REQUEST_BYTES - 2000) }, ...blocks],
		},
	],
});
const textFillerFor = (probeBlocks: readonly object[], delta = 0) => {
	const probe = {
		messages: [{ role: "user", content: [{ type: "text", text: "" }, ...probeBlocks] }],
	};
	return { type: "text", text: "x".repeat(MAX_REQUEST_BYTES + delta - payloadBytes(probe)) };
};
const contentOf = (payload: object): unknown[] => {
	if (!("messages" in payload) || !Array.isArray(payload.messages)) {
		throw new Error("expected messages");
	}
	const message: unknown = payload.messages[0];
	if (
		typeof message !== "object" ||
		message === null ||
		!("content" in message) ||
		!Array.isArray(message.content)
	) {
		throw new Error("expected message content");
	}
	return message.content;
};
const omittedBlocks = (content: unknown[]): unknown[] =>
	content.filter(
		(block) =>
			typeof block === "object" &&
			block !== null &&
			"text" in block &&
			typeof block.text === "string" &&
			block.text.includes("Image omitted"),
	);
const carriesCacheControl = (block: unknown): boolean =>
	typeof block === "object" && block !== null && "cache_control" in block;

async function fitted(hook: PayloadHook, payload: object): Promise<object> {
	const changed = await hook.handlers.beforeProviderRequest({ model: claude, payload }, api);
	assert.ok(typeof changed?.payload === "object" && changed.payload !== null);
	assert.notEqual(changed.payload, payload);
	assert.ok(payloadBytes(changed.payload) <= MAX_REQUEST_BYTES);
	return changed.payload;
}

await test("image processing is Claude-only and bypassed for small or irreducible bodies", async () => {
	let attempts = 0;
	const { beforeProviderRequest } = createAnthropicImageGuardHook({
		fitImage: async (part) => {
			attempts++;
			return part;
		},
	}).handlers;
	const payload = oversized(image("A".repeat(3000)));
	for (const model of [gpt, { ...claude, id: "other" }, { ...claude, api: "other" }]) {
		assert.equal(await beforeProviderRequest({ model, payload }, api), undefined);
	}
	for (const body of [
		{ messages: [{ content: [image("AAAA")] }] },
		oversized({ type: "text", text: "x".repeat(3000) }, image("A".repeat(3000))),
	]) {
		assert.equal(await beforeProviderRequest({ model: claude, payload: body }, api), undefined);
	}
	assert.equal(attempts, 0);
});

await test("oversized nested captures are fitted through a host processor without editing history", async () => {
	const payload = oversized({ type: "tool_result", content: [image("A".repeat(3000))] });
	const calls: number[] = [];
	const copy = await fitted(
		createAnthropicImageGuardHook({
			processor: {
				async prepare(bytes, mimeType, limits) {
					calls.push(bytes.byteLength);
					assert.ok(limits.maxBytes < 3000 && limits.maxBytes > 0);
					return { data: "AAAA", mimeType };
				},
			},
		}),
		payload,
	);
	assert.deepEqual(calls, [2250]);
	assert.equal(collectImages(copy)[0]?.image.source.data, "AAAA");
	assert.equal(collectImages(payload)[0]?.image.source.data.length, 3000);
});

await test("no processor validates base64 without atob and omits malformed newer captures first", async (t) => {
	const older = makeStoredPng(14, 14);
	const newer = makeStoredPng(15, 15);
	const decoder = t.mock.method(globalThis, "atob");
	const original = oversized(image(older), image(newer));
	const copy = await fitted(createAnthropicImageGuardHook(), original);
	assert.equal(decoder.mock.callCount(), 0);
	assert.deepEqual(
		collectImages(copy).map(({ image: block }) => block.source.data),
		[newer],
	);
	assert.equal(collectImages(original).length, 2);

	const malformed = "!".repeat(newer.length);
	const withMalformed = await fitted(
		createAnthropicImageGuardHook(),
		oversized(image(older), image(malformed)),
	);
	assert.equal(decoder.mock.callCount(), 0);
	assert.deepEqual(
		collectImages(withMalformed).map(({ image: block }) => block.source.data),
		[older],
	);
});

await test("processor failures omit failed captures first, short-circuit once fitting, and grow remaining budget", async () => {
	const older = "A".repeat(1200);
	const newer = "B".repeat(1200);
	const guarded = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part) => {
				if (part.data === newer) {
					throw new Error("decoder failure");
				}
				return part;
			},
		}),
		oversized(image(older), image(newer)),
	);
	assert.deepEqual(
		collectImages(guarded).map(({ image: block }) => block.source.data),
		[older],
	);

	let calls = 0;
	const shortCircuited = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part) => {
				calls++;
				if (part.data.startsWith("!")) {
					throw new Error("decode failed");
				}
				return { ...part, data: "AAAA" };
			},
		}),
		oversized(image("!".repeat(1200)), image(older)),
	);
	assert.equal(calls, 1);
	assert.equal(collectImages(shortCircuited)[0]?.image.source.data, older);

	const budgets: number[] = [];
	const regrown = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part, budget) => {
				budgets.push(budget);
				if (part.data.startsWith("!")) {
					throw new Error("decode failed");
				}
				return { ...part, data: "AAAA" };
			},
		}),
		oversized(image("!".repeat(2400)), image("A".repeat(2400))),
	);
	const [first, second] = budgets;
	assert.ok(first !== undefined && second !== undefined && second > first);
	assert.equal(collectImages(regrown).length, 1);
});

await test("marked images preserve cache_control across omission, multi-image trims, and preflight", async () => {
	const marked = markedImage("A".repeat(3000));
	const single = await fitted(createAnthropicImageGuardHook(), oversized(marked));
	assert.equal(collectImages(single).length, 0);
	assert.deepEqual(contentOf(single).at(-1), {
		...marked,
		type: "text",
		source: undefined,
		text: "[Image omitted: Anthropic request size limit.]",
	});

	const first = markedImage("A".repeat(1200));
	const second = markedImage("B".repeat(1200));
	const tight = await fitted(createAnthropicImageGuardHook(), {
		messages: [
			{
				role: "user",
				content: [textFillerFor([omittedImageBlock(first), second], 1), first, second],
			},
		],
	});
	assert.equal(collectImages(tight).length, 0);
	const tightOmissions = omittedBlocks(contentOf(tight));
	assert.equal(tightOmissions.length, 2);
	assert.equal(tightOmissions.filter(carriesCacheControl).length, 2);

	const third = image("C".repeat(1200));
	const multi = await fitted(createAnthropicImageGuardHook(), oversized(first, second, third));
	assert.deepEqual(
		collectImages(multi).map(({ image: block }) => block.source.data),
		[third.source.data],
	);
	const multiOmissions = omittedBlocks(contentOf(multi));
	assert.equal(multiOmissions.length, 2);
	assert.equal(multiOmissions.filter(carriesCacheControl).length, 2);

	const irreducible = {
		messages: [{ role: "user", content: [textFillerFor([]), markedImage("A".repeat(1200))] }],
	};
	assert.equal(
		await createAnthropicImageGuardHook().handlers.beforeProviderRequest(
			{ model: claude, payload: irreducible },
			api,
		),
		undefined,
	);
});

await test("resize notes attach after resized images, count toward bytes, and disappear when omitted", async () => {
	const hook = createAnthropicImageGuardHook({
		processor: {
			async prepare() {
				return {
					data: "AAAA",
					mimeType: "image/png",
					resized: {
						from: { width: 4000, height: 3000 },
						to: { width: 1000, height: 750 },
					},
				};
			},
		},
	});
	const resized = await fitted(hook, oversized(image("A".repeat(3000))));
	const content = contentOf(resized);
	const capture = collectImages(resized)[0];
	assert.ok(capture);
	const index = content.indexOf(capture.image);
	assert.ok(index >= 0);
	assert.equal(content.length, index + 2);
	assert.deepEqual(content[index + 1], {
		type: "text",
		text: "[Additional request-size resize: [Image: original 4000x3000, displayed at 1000x750. Multiply coordinates by 4.00 to map to original image.] Apply this coordinate mapping before any earlier mapping for this image.]",
	});

	const omitted = await fitted(hook, {
		messages: [
			{ role: "user", content: [textFillerFor([image("AAAA")]), image("A".repeat(4000))] },
		],
	});
	const omittedContent = contentOf(omitted);
	assert.equal(collectImages(omitted).length, 0);
	assert.equal(omittedBlocks(omittedContent).length, 1);
	assert.ok(
		!omittedContent.some(
			(block) =>
				typeof block === "object" &&
				block !== null &&
				"text" in block &&
				typeof block.text === "string" &&
				block.text.includes("Additional request-size resize"),
		),
	);
});

await test("trimming unmarked omission notices spares healthy captures, preserves unrelated blocks, and stays within ceiling", async () => {
	const failed = "!".repeat(1200);
	const healthy = "A".repeat(1200);
	const failedImage = image(failed);
	const healthyImage = image(healthy);
	const failingHook = createAnthropicImageGuardHook({
		fitImage: async (part) => {
			if (part.data === failed) {
				throw new Error("decode failed");
			}
			return part;
		},
	});

	const spared = await fitted(failingHook, {
		messages: [
			{
				role: "user",
				content: [
					textFillerFor([omittedImageBlock(failedImage), healthyImage], 1),
					failedImage,
					healthyImage,
				],
			},
		],
	});
	assert.deepEqual(
		collectImages(spared).map(({ image: block }) => block.source.data),
		[healthy],
	);

	const trailing = { type: "text", text: "keep" };
	const lead = textFillerFor([trailing], -10);
	const trimmed = await fitted(failingHook, {
		messages: [{ role: "user", content: [lead, image(failed), image(healthy), trailing] }],
	});
	assert.deepEqual(contentOf(trimmed), [lead, trailing]);

	const exact = await fitted(createAnthropicImageGuardHook(), {
		messages: [{ role: "user", content: [textFillerFor([]), image("A".repeat(1200))] }],
	});
	assert.equal(payloadBytes(exact), MAX_REQUEST_BYTES);
	assert.equal(collectImages(exact).length, 0);
});

await test("empty images are removed without growing the request or passing a nonfinite budget", async () => {
	const budgets: number[] = [];
	const payload = oversized(...Array.from({ length: 32 }, () => image("", "")));
	const copy = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part, budget) => {
				budgets.push(budget);
				return part;
			},
		}),
		payload,
	);
	assert.ok(budgets.length > 0 && budgets.every(Number.isFinite));
	assert.equal(collectImages(copy).length, 32 - budgets.length);
});
