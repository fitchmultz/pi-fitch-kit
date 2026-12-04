import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
	discoverAndLoadExtensions,
	type ModelRegistry,
	SessionManager,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { soleExtension, toolContextFrom } from "./test-harness.ts";
import { checkVideoBudget, injectVideo, resolveVideoRoute } from "../extensions/watch-video.ts";
import {
	collectContextVideos,
	injectToolResultVideos,
	MAX_VIDEO_CACHE_BYTES,
	rankFallbackCandidate,
	toolResultVideoEnvelopeBytes,
	toolResultWirePayload,
	VideoContextCache,
} from "../extensions/watch-video-context.ts";

const google = "https://generativelanguage.googleapis.com/v1beta";
const vertex = "https://{location}-aiplatform.googleapis.com";
const gateway = "https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/google-ai-studio/v1beta";
const bedrock = "https://bedrock-runtime.us-east-1.amazonaws.com";
const openRouter = "https://openrouter.ai/api/v1";
const alibaba = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
const moonshot = "https://api.moonshot.ai/v1";
const zai = "https://api.z.ai/api/paas/v4";
const fireworks = "https://api.fireworks.ai/inference/v1";
const minimax = "https://api.minimax.io/anthropic";

const routes = [
	["google-generative-ai", google, "gemini-2.5-flash", "generate-content"],
	["google-generative-ai", google, "gemini-2.5-flash-lite", "generate-content"],
	["google-vertex", vertex, "gemini-2.5-pro", "generate-content"],
	["google-generative-ai", google, "gemini-3-flash-preview", "generate-content"],
	["google-generative-ai", google, "gemini-3.1-flash-lite-preview", "generate-content"],
	["google-vertex", vertex, "publishers/google/models/gemini-3.1-pro-preview", "generate-content"],
	["google-vertex", vertex, "gemini-4-argon", "generate-content"],
	["google-generative-ai", gateway, "google/gemini-4-carbon", "generate-content"],
	["google-interactions", gateway, "google/gemini-4-carbon", "interactions"],
	["google-generative-ai", google, "gemini-4-hydrogen", "generate-content"],
	["google-interactions", google, "gemini-4-hydrogen", "interactions"],
	["google-interactions", gateway, "google/gemini-4-neon", "interactions"],
	["google-interactions", google, "gemini-pro-latest", "interactions"],
	["google-generative-ai", google, "gemini-robotics-er-2-preview", "generate-content"],
	["bedrock-converse-stream", bedrock, "us.amazon.nova-lite-v1:0", "converse"],
	["bedrock-converse-stream", bedrock, "amazon.nova-pro-v1:0", "converse"],
	["bedrock-converse-stream", bedrock, "amazon.nova-premier-v1:0", "converse"],
	["bedrock-converse-stream", bedrock, "global.amazon.nova-2-lite-v1:0", "converse"],
	["openai-completions", openRouter, "google/gemini-4-neon", "completions"],
	["openai-responses", openRouter, "google/gemini-2.5-pro", "responses"],
	["openai-responses", openRouter, "amazon/nova-2-lite-v1", "responses"],
	["openai-completions", openRouter, "stepfun/step-5-preview", "completions"],
	["openai-completions", openRouter, "google/gemma-4-31b-it", "completions"],
	["openai-completions", openRouter, "xiaomi/mimo-v2.6-flash", "completions"],
	["openai-completions", openRouter, "z-ai/glm-5v-turbo", "completions"],
	["openai-responses", openRouter, "qwen/qwen3.5-397b-a17b", "responses"],
	["openai-completions", alibaba, "qwen2.5-vl-72b-instruct", "completions"],
	["openai-completions", alibaba, "qwen3-omni-flash", "completions"],
	["openai-completions", alibaba, "qwen3.5-omni-plus-2026-03-15", "completions"],
	[
		"openai-completions",
		"https://workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
		"qwen3.8-omni-flash",
		"completions",
	],
	["openai-completions", moonshot, "kimi-k3", "completions"],
	["openai-completions", moonshot, "kimi-k3.1-pro", "completions"],
	["openai-completions", zai, "glm-5.3-flashx", "completions"],
	["openai-completions", zai, "glm-4.5v", "completions"],
	["openai-completions", fireworks, "accounts/fireworks/models/glm-5p3-flash", "completions"],
	["anthropic-messages", minimax, "MiniMax-M3", "minimax"],
	["anthropic-messages", minimax, "MiniMax-M3.1-Flash", "minimax"],
] as const;

const hidden = [
	["google-generative-ai", google, "gemini-2.5-computer-use-preview-10-2025"],
	["google-generative-ai", google, "gemini-3-pro-image"],
	["google-generative-ai", google, "gemini-3.1-flash-lite-image"],
	["google-generative-ai", google, "gemini-2.5-flash-preview-tts"],
	["google-interactions", google, "gemini-embedding-2-preview"],
	["google-interactions", google, "gemini-decision-1"],
	["google-interactions", "https://localhost/v1beta", "gemini-4-neon"],
	[
		"google-interactions",
		"https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
		"gemini-4-neon",
	],
	["bedrock-converse-stream", bedrock, "amazon.nova-micro-v1:0"],
	["openai-completions", openRouter, "google/gemini-4-neon:batch"],
	["openai-responses", openRouter, "openrouter/auto"],
	["openai-completions", openRouter, "openrouter/auto-code"],
	["openai-completions", openRouter, "amazon/nova-pro-v1"],
	["openai-completions", openRouter, "qwen/qwen2.5-vl-72b-instruct"],
	["openai-completions", openRouter, "z-ai/glm-4.5v"],
	["openai-completions", openRouter, "openai/gpt-4o"],
	["openai-completions", "https://api.openai.com/v1", "gpt-4o"],
	["openai-responses", "https://api.openai.com/v1", "gpt-5"],
	["openai-responses", "https://api.openai.com/v1", "gpt-6"],
	["openai-codex-responses", "https://chatgpt.com/backend-api", "gpt-5.3-codex"],
	["anthropic-messages", "https://api.anthropic.com", "claude-opus-4-8"],
	["openai-completions", "https://api.x.ai/v1", "grok-4"],
	["openai-completions", "https://api.mistral.ai/v1", "pixtral-large-latest"],
	["openai-completions", "http://127.0.0.1:11434/v1", "google/gemini-4-neon"],
	["openai-completions", "https://openrouter.ai.localhost/api/v1", "google/gemini-4-neon"],
	["openai-completions", alibaba, "qwen3-omni-flash-realtime"],
	["openai-completions", moonshot, "kimi-k2.5"],
	["openai-completions", zai, "glm-5.3"],
	["openai-responses", "https://api.z.ai/api/v1", "glm-5.3-flash"],
	["anthropic-messages", minimax, "MiniMax-M2.7"],
] as const;

await test("watch_video records completed provider usage but skips error and abort", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-usage-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const path = join(cwd, "clip.mp4");
	await writeFile(path, Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex"));
	const loaded = await discoverAndLoadExtensions(
		[fileURLToPath(new URL("../extensions/watch-video.ts", import.meta.url))],
		cwd,
		cwd,
	);
	assert.deepEqual(loaded.errors, []);
	const tool = soleExtension(loaded).tools.get("watch_video")?.definition;
	assert.ok(tool);
	const records: UsageRecord[] = [];
	loaded.runtime.appendUsage = (record) => {
		records.push(record);
	};

	const fallbackModel = {
		id: "google/gemini-4-neon",
		provider: "openrouter",
		api: "openai-completions",
		baseUrl: openRouter,
		name: "Gemini 4 Neon",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	const activeNonVideoModel = {
		id: "anthropic/claude-sonnet-4-6",
		provider: "openrouter",
		api: "openai-completions",
		baseUrl: openRouter,
		name: "Claude Sonnet 4.6",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	const usage = {
		input: 100,
		output: 20,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 120,
		cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
	};
	for (const stopReason of ["stop", "error", "aborted"] as const) {
		const message = {
			...fauxAssistantMessage("Video answer", { stopReason }),
			provider: "openrouter",
			model: fallbackModel.id,
			responseModel: "google/gemini-4-neon-actual",
			usage,
		};
		const ctx = toolContextFrom({
			cwd,
			model: activeNonVideoModel,
			modelRegistry: {
				getAvailable: () => [fallbackModel],
				streamSimple: (
					_model: unknown,
					_context: unknown,
					options: Parameters<ModelRegistry["streamSimple"]>[2],
				) => ({
					result: async () => {
						await options?.onPayload?.(
							{ messages: [{ role: "user", content: [{ type: "text", text: "question" }] }] },
							fallbackModel,
						);
						return message;
					},
				}),
			},
		});
		const answer = tool.execute("watch", { path }, undefined, undefined, ctx);
		if (stopReason === "stop") {
			assert.deepEqual((await answer).content, [{ type: "text", text: "Video answer" }]);
		} else {
			await assert.rejects(answer, new RegExp(`\\(${stopReason}\\)`, "u"));
		}
	}

	assert.deepEqual(records, [
		{ kind: "watch_video", provider: "openrouter", model: "google/gemini-4-neon-actual", usage },
	]);
});

await test("only documented native video model and endpoint pairs qualify", () => {
	for (const [api, baseUrl, id, wire] of routes) {
		assert.equal(resolveVideoRoute({ api, baseUrl, id })?.wire, wire, `${api} ${baseUrl} ${id}`);
	}
	for (const [api, baseUrl, id] of hidden) {
		const model = { api, baseUrl, id, input: ["text", "image"] };
		assert.equal(resolveVideoRoute(model), undefined, `${api} ${baseUrl} ${id}`);
	}
});

await test("Vertex uses its inline part budget and keeps the Cloudflare gateway ceiling", () => {
	const model = { api: "google-vertex", baseUrl: vertex, id: "gemini-3.1-pro-preview" };
	assert.equal(resolveVideoRoute(model)?.maxRequestBytes, 256_000_000);
	const vertexGateway = "https://gateway.ai.cloudflare.com/v1/account/gateway/google-vertex-ai";
	assert.equal(
		resolveVideoRoute({ ...model, baseUrl: vertexGateway })?.maxRequestBytes,
		32 * 1024 * 1024,
	);
});

await test("Fireworks rejects clips that would exceed Node's string limit before encoding", () => {
	const model = {
		api: "openai-completions",
		baseUrl: fireworks,
		id: "accounts/fireworks/models/glm-5p3-flash",
	};
	const route = resolveVideoRoute(model);
	assert.ok(route);
	const overhead = Buffer.byteLength(JSON.stringify("What happens in this video?"));
	const maxVideoBytes = Math.floor((constants.MAX_STRING_LENGTH - overhead) / 4) * 3;
	checkVideoBudget(maxVideoBytes, overhead, route.maxRequestBytes);
	assert.throws(
		() => checkVideoBudget(maxVideoBytes + 1, overhead, route.maxRequestBytes),
		/the selected route can fit at most .* file bytes inline/u,
	);
	assert.equal(
		resolveVideoRoute({ ...model, inputLimits: { maxRequestBytes: 25_000_000 } })?.maxRequestBytes,
		25_000_000,
	);
	assert.equal(
		resolveVideoRoute({
			...model,
			inputLimits: { maxRequestBytes: constants.MAX_STRING_LENGTH + 1 },
		})?.maxRequestBytes,
		constants.MAX_STRING_LENGTH,
	);
});

await test("Google Interactions uses default video processing and honors configurable request byte ceilings", () => {
	const model = { api: "google-interactions", baseUrl: gateway, id: "google/gemini-4-neon" };
	const route = resolveVideoRoute(model);
	assert.ok(route);
	assert.equal(route.wire, "interactions");
	assert.equal(route.maxRequestBytes, 32 * 1024 * 1024);
	assert.equal(
		resolveVideoRoute({ ...model, inputLimits: { maxRequestBytes: 600 } })?.maxRequestBytes,
		600,
	);
	const bytes = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
	const payload = injectVideo(
		{
			model: "gemini-4-neon",
			input: [{ type: "user_input", content: [{ type: "text", text: "Summarize" }] }],
		},
		route,
		{ bytes, format: "mp4", mimeType: "video/mp4" },
	);
	assert.equal(payload.store, false);
	assert.deepEqual(payload.input, [
		{
			type: "user_input",
			content: [
				{ type: "text", text: "Summarize" },
				{ type: "video", mime_type: "video/mp4", data: bytes.toString("base64") },
			],
		},
	]);
});

await test("OpenRouter uses its configured request ceiling instead of the 10 MB fallback", () => {
	const model = { api: "openai-responses", baseUrl: openRouter, id: "google/gemini-4-neon" };
	assert.equal(resolveVideoRoute(model)?.maxRequestBytes, 10_000_000);
	for (const maxRequestBytes of [600, 25_000_000]) {
		assert.equal(
			resolveVideoRoute({ ...model, inputLimits: { maxRequestBytes } })?.maxRequestBytes,
			maxRequestBytes,
		);
	}
});

await test("injectToolResultVideos attaches videos across all six provider wire formats and admits newest clips within budget", () => {
	const bytes = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
	const b64 = bytes.toString("base64");
	const video = { bytes, format: "mp4" as const, mimeType: "video/mp4" };
	const prepared = [{ toolCallId: "call_1|item_1", ordinal: 0, video }];

	// 1. Google Interactions: function_result.result content array
	const interactionsBase = toolResultWirePayload(
		"interactions",
		"gemini-4-neon",
		"call_1",
		"Attached",
	);
	const interactionsOut = injectToolResultVideos(
		interactionsBase,
		{ wire: "interactions", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"google/gemini-4-neon",
		prepared,
	);
	assert.deepEqual(interactionsOut, {
		model: "gemini-4-neon",
		store: false,
		input: [
			{
				type: "function_result",
				call_id: "call_1",
				name: "watch_video",
				result: [
					{ type: "text", text: "Attached" },
					{ type: "video", mime_type: "video/mp4", data: b64 },
				],
			},
		],
	});
	assert.equal(
		Buffer.byteLength(JSON.stringify(interactionsOut)),
		Buffer.byteLength(JSON.stringify(interactionsBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("interactions", "google/gemini-4-neon", video),
	);

	// 2a. Google GenerateContent (Gemini 3/4): functionResponse.parts
	const genBase = toolResultWirePayload(
		"generate-content",
		"google/gemini-4-carbon",
		"call_1",
		"ok",
	);
	const gen4Out = injectToolResultVideos(
		genBase,
		{ wire: "generate-content", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"google/gemini-4-carbon",
		prepared,
	);
	assert.deepEqual(gen4Out, {
		contents: [
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							id: "call_1",
							name: "watch_video",
							response: { output: "ok" },
							parts: [{ inlineData: { mimeType: "video/mp4", data: b64 } }],
						},
					},
				],
			},
		],
	});
	assert.equal(
		Buffer.byteLength(JSON.stringify(gen4Out)),
		Buffer.byteLength(JSON.stringify(genBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("generate-content", "google/gemini-4-carbon", video),
	);

	// 2b. Google GenerateContent (Gemini 2.5): synthetic user turn with inlineData
	const gen25Out = injectToolResultVideos(
		genBase,
		{ wire: "generate-content", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"gemini-2.5-flash",
		prepared,
	);
	assert.ok(gen25Out !== undefined && Array.isArray(gen25Out.contents));
	assert.equal(gen25Out.contents.length, 2);
	assert.equal(
		Buffer.byteLength(JSON.stringify(gen25Out)),
		Buffer.byteLength(JSON.stringify(genBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("generate-content", "gemini-2.5-flash", video),
	);

	// 3. Bedrock Converse: toolResult.content[].video
	const converseBase = toolResultWirePayload(
		"converse",
		"amazon.nova-pro-v1:0",
		"call_1",
		"Attached",
	);
	const converseOut = injectToolResultVideos(
		converseBase,
		{ wire: "converse", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"amazon.nova-pro-v1:0",
		prepared,
	);
	assert.deepEqual(converseOut, {
		messages: [
			{
				role: "user",
				content: [
					{
						toolResult: {
							toolUseId: "call_1",
							content: [{ text: "Attached" }, { video: { format: "mp4", source: { bytes } } }],
						},
					},
				],
			},
		],
	});
	const converseWire = {
		messages: [
			{
				role: "user",
				content: [
					{
						toolResult: {
							toolUseId: "call_1",
							content: [{ text: "Attached" }, { video: { format: "mp4", source: { bytes: b64 } } }],
						},
					},
				],
			},
		],
	};
	assert.equal(
		Buffer.byteLength(JSON.stringify(converseWire)),
		Buffer.byteLength(JSON.stringify(converseBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("converse", "amazon.nova-pro-v1:0", video),
	);

	// 3b. OpenAI Chat Completions: synthetic user message after tool result
	const completionsBase = toolResultWirePayload(
		"completions",
		"google/gemini-4-neon",
		"call_1",
		"Attached",
	);
	const completionsOut = injectToolResultVideos(
		completionsBase,
		{ wire: "completions", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"google/gemini-4-neon",
		prepared,
	);
	assert.equal(
		Buffer.byteLength(JSON.stringify(completionsOut)),
		Buffer.byteLength(JSON.stringify(completionsBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("completions", "google/gemini-4-neon", video),
	);

	// 4. OpenAI Responses: synthetic user message after function_call_output
	const responsesBase = toolResultWirePayload(
		"responses",
		"google/gemini-4-neon",
		"call_1",
		"Attached",
	);
	const responsesOut = injectToolResultVideos(
		responsesBase,
		{ wire: "responses", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"google/gemini-4-neon",
		prepared,
	);
	assert.deepEqual(responsesOut, {
		model: "google/gemini-4-neon",
		store: false,
		input: [
			{ type: "function_call_output", call_id: "call_1", output: "Attached" },
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Attached video from watch_video:" },
					{ type: "input_video", video_url: `data:video/mp4;base64,${b64}` },
				],
			},
		],
	});
	assert.equal(
		Buffer.byteLength(JSON.stringify(responsesOut)),
		Buffer.byteLength(JSON.stringify(responsesBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("responses", "google/gemini-4-neon", video),
	);

	// 5. MiniMax Anthropic-compatible: tool_result.content[].video
	const minimaxBase = toolResultWirePayload("minimax", "MiniMax-M3", "call_1", "Attached");
	const minimaxOut = injectToolResultVideos(
		minimaxBase,
		{ wire: "minimax", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"MiniMax-M3",
		prepared,
	);
	assert.deepEqual(minimaxOut, {
		model: "MiniMax-M3",
		messages: [
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "call_1", content: "Attached" },
					{ type: "video", source: { type: "base64", media_type: "video/mp4", data: b64 } },
				],
			},
		],
	});
	assert.equal(
		Buffer.byteLength(JSON.stringify(minimaxOut)),
		Buffer.byteLength(JSON.stringify(minimaxBase)) +
			b64.length +
			toolResultVideoEnvelopeBytes("minimax", "MiniMax-M3", video),
	);

	// 6. Newest-first budget admission drops older clips when cumulative encoded size exceeds maxRequestBytes
	const twoClips = [
		{ toolCallId: "call_old", ordinal: 0, video },
		{ toolCallId: "call_new", ordinal: 1, video },
	];
	const tightOut = injectToolResultVideos(
		{
			input: [
				{ type: "function_result", call_id: "call_old", name: "watch_video", result: "Old" },
				{ type: "function_result", call_id: "call_new", name: "watch_video", result: "New" },
			],
		},
		{ wire: "interactions", maxRequestBytes: 350, formats: ["mp4"] },
		"google/gemini-4-neon",
		twoClips,
	);
	const tightInput: unknown = tightOut?.input;
	assert.ok(Array.isArray(tightInput) && tightInput.length === 2);
	const firstTight: unknown = tightInput[0];
	const secondTight: unknown = tightInput[1];
	assert.ok(
		typeof firstTight === "object" &&
			firstTight !== null &&
			JSON.stringify(firstTight).includes("Video attachment omitted"),
	);
	assert.ok(
		typeof secondTight === "object" &&
			secondTight !== null &&
			"result" in secondTight &&
			Array.isArray(Reflect.get(secondTight, "result")),
	);

	// 6b. When even the newest clip exceeds remaining request budget, injectToolResultVideos
	// returns an updated payload with an explicit omission notice instead of returning undefined.
	const noneFitOut = injectToolResultVideos(
		{
			messages: [
				{ role: "tool", tool_call_id: "call_1", content: "Attached video clip.mp4" },
				{ role: "user", content: "x".repeat(900) },
			],
		},
		{ wire: "completions", maxRequestBytes: 950, formats: ["mp4"] },
		"google/gemini-4-neon",
		prepared,
	);
	assert.ok(
		noneFitOut !== undefined,
		"must not silently return undefined when newest clip is omitted",
	);
	assert.match(JSON.stringify(noneFitOut), /Video attachment omitted/u);

	// 7. LRU cache validates byte length and clears cleanly
	assert.equal(MAX_VIDEO_CACHE_BYTES, 256_000_000);
	const cache = new VideoContextCache();
	cache.set("/tmp/clip.mp4", video);
	assert.equal(cache.get("/tmp/clip.mp4", bytes.length)?.mimeType, "video/mp4");
	assert.equal(cache.get("/tmp/clip.mp4", bytes.length + 1), undefined);
	cache.clear();
	assert.equal(cache.get("/tmp/clip.mp4", bytes.length), undefined);
});

await test("native execute rejects upfront on full context, context rewrites missing/unsupported clips, and delegated fallback advances past route-capability rejections", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-omission-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const mp4Path = join(cwd, "clip.mp4");
	await writeFile(mp4Path, Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex"));
	// ISO BMFF 3GP container (ftyp3gp4) — OpenRouter Gemini rejects .3gp while MiniMax M3 accepts it.
	const threeGpBytes = Buffer.from("0000001466747970336770340000020069736f6d", "hex");
	const threeGpPath = join(cwd, "clip.3gp");
	await writeFile(threeGpPath, threeGpBytes);

	const loaded = await discoverAndLoadExtensions(
		[fileURLToPath(new URL("../extensions/watch-video.ts", import.meta.url))],
		cwd,
		cwd,
	);
	assert.deepEqual(loaded.errors, []);
	const tool = soleExtension(loaded).tools.get("watch_video")?.definition;
	assert.ok(tool);
	const fallbackUsage: UsageRecord[] = [];
	loaded.runtime.appendUsage = (record) => {
		fallbackUsage.push(record);
	};

	// A. Native execute rejects only when the clip's own turn exceeds route.maxRequestBytes;
	// large prior session screenshots/context never trigger a false pre-flight rejection.
	const nativeOpenRouter = {
		id: "google/gemini-4-neon",
		provider: "openrouter",
		api: "openai-completions",
		baseUrl: openRouter,
		name: "Gemini 4 Neon",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	const smallSession = SessionManager.inMemory(cwd);
	smallSession.appendMessage({ role: "user", content: "short turn", timestamp: 1 });
	const smallCtx = toolContextFrom({
		cwd,
		model: nativeOpenRouter,
		sessionManager: smallSession,
	});
	const okNative = await tool.execute("call-ok", { path: mp4Path }, undefined, undefined, smallCtx);
	assert.match(JSON.stringify(okNative.content), /Attached video/u);

	const screenshotSession = SessionManager.inMemory(cwd);
	screenshotSession.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "Inspect this screenshot first" },
			{ type: "image", mimeType: "image/png", data: "A".repeat(10_500_000) },
		],
		timestamp: 1,
	});
	const screenshotCtx = toolContextFrom({
		cwd,
		model: nativeOpenRouter,
		sessionManager: screenshotSession,
	});
	const screenshotTurnOk = await tool.execute(
		"call-with-screenshots",
		{ path: mp4Path },
		undefined,
		undefined,
		screenshotCtx,
	);
	assert.equal(
		typeof screenshotTurnOk.details === "object" &&
			screenshotTurnOk.details !== null &&
			Reflect.get(screenshotTurnOk.details, "mode"),
		"native",
		"large prior session screenshots must not block small watch_video calls upfront",
	);

	// Oversized clip on its own turn still rejects upfront in execute()
	const tightNativeCtx = toolContextFrom({
		cwd,
		model: { ...nativeOpenRouter, inputLimits: { maxRequestBytes: 250 } },
		sessionManager: smallSession,
	});
	await assert.rejects(
		tool.execute("call-oversize", { path: mp4Path }, undefined, undefined, tightNativeCtx),
		/can fit at most 0 file bytes inline/u,
	);

	// B. collectContextVideos rewrites toolResult when format is unsupported or file cannot reload
	const threeGpToolResult = {
		role: "toolResult" as const,
		toolCallId: "call-3gp",
		toolName: "watch_video",
		content: [{ type: "text" as const, text: "Attached video clip.3gp" }],
		details: {
			mode: "native",
			path: threeGpPath,
			format: "3gp",
			mimeType: "video/3gpp",
			bytes: threeGpBytes.length,
			model: "minimax/MiniMax-M3",
		},
		isError: false,
		timestamp: 1,
	};
	const unsupportedCollected = await collectContextVideos(
		[threeGpToolResult],
		"watch_video",
		(fmt): fmt is "mp4" | "3gp" => fmt === "mp4" || fmt === "3gp",
		{ wire: "completions", maxRequestBytes: 10_000_000, formats: ["mp4"] },
		async () => undefined,
	);
	assert.equal(unsupportedCollected.videos.length, 0);
	assert.match(JSON.stringify(unsupportedCollected.messages), /does not accept \.3gp inline/u);

	const missingCollected = await collectContextVideos(
		[threeGpToolResult],
		"watch_video",
		(fmt): fmt is "mp4" | "3gp" => fmt === "mp4" || fmt === "3gp",
		{ wire: "minimax", maxRequestBytes: 64_000_000, formats: ["mp4", "3gp"] },
		async () => undefined,
	);
	assert.equal(missingCollected.videos.length, 0);
	assert.match(JSON.stringify(missingCollected.messages), /could not be reloaded from disk/u);

	// C. Delegated fallback advances past a candidate that rejects .3gp (OpenRouter) and succeeds on Gemini API
	const activeNonVideo = {
		id: "anthropic/claude-sonnet-4-6",
		provider: "openrouter",
		api: "openai-completions",
		baseUrl: openRouter,
		name: "Claude Sonnet 4.6",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	const googleCandidate = {
		id: "gemini-3-flash-preview",
		provider: "google",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		name: "Gemini 3 Flash Preview",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"google-generative-ai">;
	const delegatedCtx = toolContextFrom({
		cwd,
		model: activeNonVideo,
		modelRegistry: {
			getAvailable: () => [nativeOpenRouter, googleCandidate],
			streamSimple: (
				chosen: Model<never>,
				_context: unknown,
				options: Parameters<ModelRegistry["streamSimple"]>[2],
			) => ({
				result: async () => {
					assert.equal(chosen.id, "gemini-3-flash-preview");
					await options?.onPayload?.(
						{ contents: [{ role: "user", parts: [{ text: "question" }] }] },
						chosen,
					);
					return {
						...fauxAssistantMessage("3GP analyzed via Gemini API fallback"),
						provider: "google",
						model: "gemini-3-flash-preview",
					};
				},
			}),
		},
	});
	const threeGpAnswer = await tool.execute(
		"call-fallback",
		{ path: threeGpPath },
		undefined,
		undefined,
		delegatedCtx,
	);
	assert.deepEqual(threeGpAnswer.content, [
		{ type: "text", text: "3GP analyzed via Gemini API fallback" },
	]);
	assert.equal(fallbackUsage.length, 1);
});

await test("rankFallbackCandidate prefers google/gemini-4-hydrogen, delegated completeVideo passes reasoning: high, and native Gemini 4 Carbon/Hydrogen/Neon stay in-context", async (t) => {
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-hydrogen" }), 0);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-neon" }), 1);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-carbon" }), 2);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-argon" }), 2);
	assert.equal(
		rankFallbackCandidate({ provider: "openrouter", id: "google/gemini-4-hydrogen" }),
		3,
	);
	assert.equal(
		rankFallbackCandidate({ provider: "cloudflare-ai-gateway", id: "google/gemini-4-hydrogen" }),
		3,
	);
	assert.equal(rankFallbackCandidate({ provider: "openrouter", id: "google/gemini-4-neon" }), 4);
	assert.equal(rankFallbackCandidate({ provider: "openrouter", id: "google/gemini-4-carbon" }), 5);
	assert.equal(
		rankFallbackCandidate({ provider: "amazon-bedrock", id: "amazon.nova-pro-v1:0" }),
		6,
	);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-3-flash-preview" }), 6);

	const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-rank-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const mp4Path = join(cwd, "clip.mp4");
	await writeFile(mp4Path, Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex"));
	const loaded = await discoverAndLoadExtensions(
		[fileURLToPath(new URL("../extensions/watch-video.ts", import.meta.url))],
		cwd,
		cwd,
	);
	assert.deepEqual(loaded.errors, []);
	loaded.runtime.appendUsage = () => {
		return;
	};
	const tool = soleExtension(loaded).tools.get("watch_video")?.definition;
	assert.ok(tool);

	const nonVideo = {
		id: "claude-opus-4-8",
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		name: "Claude Opus",
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"anthropic-messages">;
	const googleDirect = (
		id: string,
		api: "google-generative-ai" | "google-interactions" = "google-generative-ai",
	) =>
		({
			id,
			provider: "google",
			api,
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			name: id,
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1_000_000,
			maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}) satisfies Model<"google-generative-ai" | "google-interactions">;
	const openRouterHydrogen = {
		id: "google/gemini-4-hydrogen",
		provider: "openrouter",
		api: "openai-completions",
		baseUrl: openRouter,
		name: "OpenRouter Hydrogen",
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;

	const carbon = googleDirect("gemini-4-carbon");
	const carbonInteractions = googleDirect("gemini-4-carbon", "google-interactions");
	const neonDirect = googleDirect("gemini-4-neon", "google-interactions");
	const hydrogen = googleDirect("gemini-4-hydrogen");
	const hydrogenInteractions = googleDirect("gemini-4-hydrogen", "google-interactions");

	// Active Carbon / Neon / Hydrogen stay native and do not delegate.
	for (const activeNative of [
		carbon,
		carbonInteractions,
		neonDirect,
		hydrogen,
		hydrogenInteractions,
	]) {
		let delegatedCalls = 0;
		const session = SessionManager.inMemory(cwd);
		const ctx = toolContextFrom({
			cwd,
			model: activeNative,
			sessionManager: session,
			modelRegistry: {
				getAvailable: () => [carbon, neonDirect, hydrogen],
				streamSimple: () => {
					delegatedCalls += 1;
					throw new Error("Native video routes must not delegate");
				},
			},
		});
		const res = await tool.execute("call-native", { path: mp4Path }, undefined, undefined, ctx);
		assert.equal(delegatedCalls, 0);
		assert.equal(
			typeof res.details === "object" && res.details !== null && Reflect.get(res.details, "mode"),
			"native",
		);
	}

	// Non-video route picks google/gemini-4-hydrogen over Neon/Carbon/OpenRouter and sends reasoning: "high".
	for (const [hydrogenCandidate, wireDraft] of [
		[hydrogen, { contents: [{ role: "user", parts: [{ text: "question" }] }] }],
		[
			hydrogenInteractions,
			{ input: [{ type: "user_input", content: [{ type: "text", text: "question" }] }] },
		],
	] as const) {
		let selectedId: string | undefined;
		let selectedProvider: string | undefined;
		let selectedReasoning: unknown;
		const delegatedCtx = toolContextFrom({
			cwd,
			model: nonVideo,
			modelRegistry: {
				getAvailable: () => [carbon, openRouterHydrogen, neonDirect, hydrogenCandidate],
				streamSimple: (
					chosen: Model<never>,
					_context: unknown,
					options: Parameters<ModelRegistry["streamSimple"]>[2],
				) => ({
					result: async () => {
						selectedId = chosen.id;
						selectedProvider = chosen.provider;
						selectedReasoning = options?.reasoning;
						const mutated = await options?.onPayload?.(wireDraft, chosen);
						if (hydrogenCandidate.api === "google-interactions") {
							assert.equal(
								typeof mutated === "object" && mutated !== null && Reflect.get(mutated, "store"),
								false,
							);
						}
						return {
							...fauxAssistantMessage("Hydrogen analysis"),
							provider: chosen.provider,
							model: chosen.id,
						};
					},
				}),
			},
		});
		const delegatedResult = await tool.execute(
			"call-hydrogen",
			{ path: mp4Path },
			undefined,
			undefined,
			delegatedCtx,
		);
		assert.equal(selectedProvider, "google");
		assert.equal(selectedId, "gemini-4-hydrogen");
		assert.equal(selectedReasoning, "high");
		assert.deepEqual(delegatedResult.content, [{ type: "text", text: "Hydrogen analysis" }]);
	}
});

await test("injectToolResultVideos filters Interactions delta payloads before budgeting and base64-encoding while budgeting full replays newest-first", () => {
	const route = {
		wire: "interactions" as const,
		maxRequestBytes: 32 * 1024 * 1024,
		formats: ["mp4" as const],
	};
	const video1Bytes = Buffer.alloc(18 * 1024 * 1024, 0x11);
	const video2Bytes = Buffer.alloc(18 * 1024 * 1024, 0x22);
	const video1 = { bytes: video1Bytes, format: "mp4" as const, mimeType: "video/mp4" };
	const video2 = { bytes: video2Bytes, format: "mp4" as const, mimeType: "video/mp4" };
	const cand1 = { toolCallId: "call_1", ordinal: 0, video: video1 };
	const cand2 = { toolCallId: "call_2", ordinal: 1, video: video2 };
	const candidates = [cand1, cand2];

	const spy1 = mock.method(video1Bytes, "toString");
	const spy2 = mock.method(video2Bytes, "toString");

	// Turn 3 Interactions delta: only user_input is in payload.input -> immediate undefined, zero encoding.
	const turn3Delta = injectToolResultVideos(
		{
			model: "gemini-4-neon",
			previous_interaction_id: "inter-1",
			input: [{ type: "user_input", content: [{ type: "text", text: "What happened next?" }] }],
		},
		route,
		"google/gemini-4-neon",
		[cand1],
	);
	assert.equal(turn3Delta, undefined);
	assert.equal(spy1.mock.callCount(), 0, "Turn 3 delta must not base64-encode Turn 2's video");

	// Turn 5 Interactions delta: only call_2 is in payload.input -> call_2 gets the full 32 MiB delta budget
	// and call_1 is never base64-encoded or budgeted.
	const turn5Delta = injectToolResultVideos(
		{
			model: "gemini-4-neon",
			previous_interaction_id: "inter-2",
			input: [
				{
					type: "function_result",
					call_id: "call_2",
					name: "watch_video",
					result: "Attached clip 2",
				},
			],
		},
		route,
		"google/gemini-4-neon",
		candidates,
	);
	assert.equal(spy1.mock.callCount(), 0, "Turn 5 delta must not touch Turn 2's video");
	assert.equal(spy2.mock.callCount(), 1, "Turn 5 delta encodes only Turn 5's video");
	assert.ok(turn5Delta !== undefined);
	const turn5Json = JSON.stringify(turn5Delta);
	assert.doesNotMatch(turn5Json, /Video attachment omitted/u);
	assert.match(turn5Json, /"type":"video"/u);

	spy1.mock.resetCalls();
	spy2.mock.resetCalls();

	// Full-replay fallback (e.g. rejected previous_interaction_id): both call_1 and call_2 are in payload.input,
	// so both share the 32 MiB cap newest-first (call_2 attached, call_1 omitted).
	const fullReplay = injectToolResultVideos(
		{
			model: "gemini-4-neon",
			store: false,
			input: [
				{
					type: "function_result",
					call_id: "call_1",
					name: "watch_video",
					result: "Attached clip 1",
				},
				{
					type: "function_result",
					call_id: "call_2",
					name: "watch_video",
					result: "Attached clip 2",
				},
			],
		},
		route,
		"google/gemini-4-neon",
		candidates,
	);
	assert.ok(fullReplay !== undefined);
	assert.equal(spy2.mock.callCount(), 1);
	assert.equal(spy1.mock.callCount(), 0, "Omitted older clip in full replay is not base64-encoded");
	const fullInput = fullReplay.input;
	assert.ok(Array.isArray(fullInput) && fullInput.length === 2);
	assert.match(JSON.stringify(fullInput[0]), /Video attachment omitted/u);
	assert.match(JSON.stringify(fullInput[1]), /"type":"video"/u);

	// Full-history wires without a matching tool message in the payload return undefined.
	assert.equal(
		injectToolResultVideos(
			{ model: "google/gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
			{ wire: "completions", maxRequestBytes: 32 * 1024 * 1024, formats: ["mp4"] },
			"google/gemini-4-neon",
			candidates,
		),
		undefined,
	);
});
