import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	type Model,
} from "@earendil-works/pi-ai";
import {
	discoverAndLoadExtensions,
	type ModelRegistry,
	type ExtensionToolContext,
	SessionManager,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { soleExtension, offlineToolContext } from "./test-harness.ts";
import { checkVideoBudget, injectVideo } from "../extensions/watch-video-parts.ts";
import { resolveVideoRoute } from "../extensions/watch-video-routes.ts";
import {
	buildGenerateContentVideoPart,
	buildInteractionsVideoPart,
	collectContextVideos,
	injectToolResultVideos,
	MAX_VIDEO_CACHE_BYTES,
	rankFallbackCandidate,
	resolveExplicitModelCandidates,
	toolResultVideoEnvelopeBytes,
	toolResultWirePayload,
	VideoContextCache,
} from "../extensions/watch-video-context.ts";
import {
	applyRouteVideoDefaults,
	assertRouteSupportsVideoOptions,
	formatIngestionSummary,
	normalizeVideoIngestionOptions,
	parseTimestampSeconds,
	RouteCapabilityError,
} from "../extensions/watch-video-options.ts";
import { UploadedVideoCache, uploadVideoToFilesApi } from "../extensions/watch-video-files.ts";

const google = "https://generativelanguage.googleapis.com/v1beta";
const vertex = "https://{location}-aiplatform.googleapis.com";
const gateway = "https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/google-ai-studio/v1beta";
const vertexGateway = "https://gateway.ai.cloudflare.com/v1/account/gateway/google-vertex-ai";
const bedrock = "https://bedrock-runtime.us-east-1.amazonaws.com";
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
	["openai-completions", "https://api.openai.com/v1", "gpt-4o"],
	["openai-responses", "https://api.openai.com/v1", "gpt-5"],
	["openai-responses", "https://api.openai.com/v1", "gpt-6"],
	["openai-codex-responses", "https://chatgpt.com/backend-api", "gpt-5.3-codex"],
	["anthropic-messages", "https://api.anthropic.com", "claude-opus-4-8"],
	["openai-completions", "https://api.x.ai/v1", "grok-4"],
	["openai-completions", "https://api.mistral.ai/v1", "pixtral-large-latest"],
	["openai-completions", "http://127.0.0.1:11434/v1", "google/gemini-4-neon"],
	["openai-completions", alibaba, "qwen3-omni-flash-realtime"],
	["openai-completions", moonshot, "kimi-k2.5"],
	["openai-completions", zai, "glm-5.3"],
	["openai-responses", "https://api.z.ai/api/v1", "glm-5.3-flash"],
	["anthropic-messages", minimax, "MiniMax-M2.7"],
] as const;

function resultStream(result: ReturnType<ModelRegistry["streamSimple"]>["result"]) {
	const stream = createAssistantMessageEventStream();
	stream.result = result;
	return stream;
}

async function videoContext({
	cwd,
	model,
	modelRegistry,
	sessionManager,
}: {
	cwd: string;
	model: ExtensionToolContext["model"];
	modelRegistry?: Pick<ModelRegistry, "getAvailable" | "streamSimple">;
	sessionManager?: SessionManager;
}): Promise<ExtensionToolContext> {
	const context = await offlineToolContext(cwd, "watch", sessionManager);
	if (modelRegistry !== undefined) {
		context.modelRegistry.getAvailable = modelRegistry.getAvailable;
		context.modelRegistry.streamSimple = modelRegistry.streamSimple;
	}
	return { ...context, model };
}

await test("watch_video records completed usage and never retries an abort or journal failure", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-usage-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const path = join(cwd, "clip.mp4");
	await writeFile(path, Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex"));
	const loaded = await discoverAndLoadExtensions(
		[join(import.meta.dirname, "../extensions/watch-video.ts")],
		cwd,
		cwd,
	);
	assert.deepEqual(loaded.errors, []);
	const tool = soleExtension(loaded).tools.get("watch_video")?.definition;
	assert.ok(tool);
	const records: UsageRecord[] = [];

	const fallbackModel = {
		id: "kimi-k3",
		provider: "moonshot",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.ai/v1",
		name: "Kimi K3",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	const activeNonVideoModel = {
		id: "gpt-4o",
		provider: "openai",
		api: "openai-completions",
		baseUrl: "https://api.openai.com/v1",
		name: "GPT-4o",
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
	const nova = {
		...fallbackModel,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		id: "amazon.nova-lite-v1:0",
		baseUrl: bedrock,
	} satisfies Model<"bedrock-converse-stream">;
	const streamError = "Model stream error: upstream returned 503";
	for (const [scenario, stopReason, expectedAttempts, status, detail, bedrockFailure] of [
		["success", "stop", 1],
		["transient", "error", 2],
		["bad request", "error", 1, undefined, "400 Invalid frame 503"],
		["transport 400", "error", 1, 400],
		["transport 504", "error", 2, 504, "Gateway timeout"],
		["Bedrock upstream 503", "error", 2, 200, streamError, 503],
		["Bedrock upstream 400", "error", 1, 200, streamError, 400],
		["Bedrock exception 503", "error", 2, 200, streamError, { originalStatusCode: 503 }],
		["Bedrock exception 400", "error", 1, 200, streamError, { originalStatusCode: 400 }],
		["Bedrock unstructured 503", "error", 1, 200, streamError, {}],
		["symbolic", "error", 2, undefined, "SERVICE_UNAVAILABLE"],
		["local", "error", 1],
		["provider abort", "aborted", 1],
		["journal", "stop", 1],
		["signal", "aborted", 1],
	] as const) {
		const controller = new AbortController();
		const reason = new Error(detail ?? "503 Service Unavailable");
		let attempts = 0;
		const message = {
			...fauxAssistantMessage("Video answer", { stopReason }),
			...(stopReason === "stop" ? {} : { errorMessage: reason.message }),
			provider: "moonshot",
			model: fallbackModel.id,
			responseModel: "kimi-k3-actual",
			usage,
		};
		const ctx = await videoContext({
			cwd,
			model: activeNonVideoModel,
			modelRegistry: {
				getAvailable: () => [
					bedrockFailure === undefined ? fallbackModel : nova,
					{ ...fallbackModel, provider: "backup" },
				],
				streamSimple: (model, _context, options) =>
					resultStream(async () => {
						attempts += 1;
						if (scenario === "local") {
							throw reason;
						}
						await options?.onPayload?.(
							{ messages: [{ role: "user", content: [{ type: "text", text: "question" }] }] },
							model,
						);
						if (status !== undefined) {
							await options?.onResponse?.({ status, headers: {} }, model);
						}
						if (model.id === nova.id && typeof bedrockFailure === "number") {
							const modelStreamErrorException = {
								originalStatusCode: bedrockFailure,
								message: "upstream returned 503",
							};
							await options?.onProviderStreamEvent?.({ modelStreamErrorException }, model);
						}
						if (model.id === nova.id && typeof bedrockFailure === "object") {
							return {
								...message,
								api: model.api,
								diagnostics: [
									{
										type: "bedrock_response_failure",
										timestamp: Date.now(),
										details: { errorCode: "ModelStreamErrorException", ...bedrockFailure },
									},
								],
							};
						}
						if (scenario === "signal") {
							controller.abort(reason);
							await rm(path); // The caller releases its temporary clip on cancellation.
						}
						return message;
					}),
			},
		});
		loaded.runtime.appendUsage = (record) => {
			if (scenario === "journal") {
				throw new Error("ENOENT: no such file or directory, open '/tmp/issue-503/session.jsonl'");
			}
			records.push(record);
		};
		const answer = tool.execute("watch", { path }, controller.signal, undefined, ctx);
		if (scenario === "signal" || scenario === "local") {
			await assert.rejects(answer, (error: unknown) => error === reason);
		} else if (scenario === "journal") {
			await assert.rejects(answer, /ENOENT/u);
		} else if (scenario === "success") {
			assert.deepEqual((await answer).content, [{ type: "text", text: "Video answer" }]);
		} else {
			await assert.rejects(answer, new RegExp(`\\(${stopReason}\\)`, "u"));
		}
		assert.equal(attempts, expectedAttempts, scenario);
	}

	assert.deepEqual(records, [
		{ kind: "watch_video", provider: "moonshot", model: "kimi-k3-actual", usage },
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

await test("Google AI Ultra is not treated as an API-key Interactions video route", () => {
	const model = {
		provider: "google-ai-ultra",
		api: "google-interactions",
		baseUrl: google,
		id: "gemini-4-neon",
	};
	assert.equal(resolveVideoRoute(model), undefined);
	assert.equal(resolveVideoRoute({ ...model, provider: "google" })?.wire, "interactions");
});

await test("Vertex uses its inline part budget and keeps the Cloudflare gateway ceiling", () => {
	const model = { api: "google-vertex", baseUrl: vertex, id: "gemini-3.1-pro-preview" };
	assert.equal(resolveVideoRoute(model)?.maxRequestBytes, 256_000_000);
	assert.equal(resolveVideoRoute({ ...model, baseUrl: vertexGateway })?.supportsFilesApi, false);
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

await test("Google Interactions supports inline static video and configurable request byte ceilings", () => {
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
		applyRouteVideoDefaults(route, model.id, { processing: "static" }),
	);
	assert.equal(payload.store, false);
	assert.deepEqual(payload.input, [
		{
			type: "user_input",
			content: [
				{ type: "text", text: "Summarize" },
				{
					type: "video",
					mime_type: "video/mp4",
					data: bytes.toString("base64"),
					resolution: "high",
					processing: "static",
				},
			],
		},
	]);
});

await test("injectToolResultVideos attaches videos across all five provider wire formats and admits newest clips within budget", () => {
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

	// 4. MiniMax Anthropic-compatible: tool_result.content[].video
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

	// 5. Newest-first budget admission drops older clips when cumulative encoded size exceeds maxRequestBytes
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
	// returns an updated payload with an explicit omission notice instead of returning undefined,
	// without enlarging an already-over-cap payload.
	const noneFitBase = {
		messages: [
			{ role: "tool", tool_call_id: "call_1", content: "Attached video clip.mp4" },
			{ role: "user", content: "x".repeat(900) },
		],
	};
	const noneFitBaseBytes = Buffer.byteLength(JSON.stringify(noneFitBase));
	const noneFitOut = injectToolResultVideos(
		noneFitBase,
		{ wire: "completions", maxRequestBytes: 950, formats: ["mp4"] },
		"google/gemini-4-neon",
		prepared,
	);
	assert.ok(
		noneFitOut !== undefined,
		"must not silently return undefined when newest clip is omitted",
	);
	assert.match(JSON.stringify(noneFitOut), /Video (?:attachment )?omitted/u);
	assert.ok(
		Buffer.byteLength(JSON.stringify(noneFitOut)) <= noneFitBaseBytes,
		"omitting on an already-over-cap payload must not enlarge it",
	);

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
	// ISO BMFF 3GP container (ftyp3gp4).
	const threeGpBytes = Buffer.from("0000001466747970336770340000020069736f6d", "hex");
	const threeGpPath = join(cwd, "clip.3gp");
	await writeFile(threeGpPath, threeGpBytes);

	const loaded = await discoverAndLoadExtensions(
		[join(import.meta.dirname, "../extensions/watch-video.ts")],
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
	const nativeMoonshot = {
		id: "kimi-k3",
		provider: "moonshot",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.ai/v1",
		name: "Kimi K3",
		input: ["text", "image"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<"openai-completions">;
	const smallSession = SessionManager.inMemory(cwd);
	smallSession.appendMessage({ role: "user", content: "short turn", timestamp: 1 });
	const smallCtx = await videoContext({
		cwd,
		model: nativeMoonshot,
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
	const screenshotCtx = await videoContext({
		cwd,
		model: nativeMoonshot,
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
	const tightNativeCtx = await videoContext({
		cwd,
		model: { ...nativeMoonshot, inputLimits: { maxRequestBytes: 250 } },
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
		{ modelId: "kimi-k3", wire: "completions", maxRequestBytes: 10_000_000, formats: ["mp4"] },
		async () => undefined,
	);
	assert.equal(unsupportedCollected.videos.length, 0);
	assert.match(JSON.stringify(unsupportedCollected.messages), /does not accept \.3gp inline/u);

	const missingCollected = await collectContextVideos(
		[threeGpToolResult],
		"watch_video",
		(fmt): fmt is "mp4" | "3gp" => fmt === "mp4" || fmt === "3gp",
		{
			modelId: "MiniMax-M3",
			wire: "minimax",
			maxRequestBytes: 64_000_000,
			formats: ["mp4", "3gp"],
		},
		async () => undefined,
	);
	assert.equal(missingCollected.videos.length, 0);
	assert.match(JSON.stringify(missingCollected.messages), /could not be reloaded from disk/u);

	// C. Delegated fallback skips Gemini's unsupported MKV and succeeds on MiniMax.
	const mkvPath = join(cwd, "clip.mkv");
	await writeFile(mkvPath, Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"));
	const activeNonVideo = {
		...nativeMoonshot,
		id: "gpt-4o",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		name: "GPT-4o",
	};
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
	const delegatedCtx = await videoContext({
		cwd,
		model: activeNonVideo,
		modelRegistry: {
			getAvailable: () => [
				googleCandidate,
				{
					...nativeMoonshot,
					id: "MiniMax-M3",
					provider: "minimax",
					api: "anthropic-messages",
					baseUrl: minimax,
				},
			],
			streamSimple: (chosen, _context, options) =>
				resultStream(async () => {
					assert.equal(chosen.id, "MiniMax-M3");
					await options?.onPayload?.(
						{ messages: [{ role: "user", content: [{ type: "text", text: "question" }] }] },
						chosen,
					);
					return {
						...fauxAssistantMessage("MKV analyzed via MiniMax fallback"),
						provider: "minimax",
						model: "MiniMax-M3",
					};
				}),
		},
	});
	const mkvAnswer = await tool.execute(
		"call-fallback",
		{ path: mkvPath },
		undefined,
		undefined,
		delegatedCtx,
	);
	assert.deepEqual(mkvAnswer.content, [
		{ type: "text", text: "MKV analyzed via MiniMax fallback" },
	]);
	assert.equal(fallbackUsage.length, 1);
});

await test("exhausted video fallback keeps Vertex Hydrogen's size limit when Robotics rejects layers", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-oversize-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const path = join(cwd, "clip.mp4");
	await writeFile(path, Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex"));
	await truncate(path, 26 * 1024 * 1024);
	const loaded = await discoverAndLoadExtensions(
		[join(import.meta.dirname, "../extensions/watch-video.ts")],
		cwd,
		cwd,
	);
	assert.deepEqual(loaded.errors, []);
	const tool = soleExtension(loaded).tools.get("watch_video")?.definition;
	assert.ok(tool);

	const baseModel = fauxProvider().getModel();
	const hydrogen = {
		...baseModel,
		provider: "cloudflare-ai-gateway",
		api: "google-vertex",
		baseUrl: vertexGateway,
		id: "google/gemini-4-hydrogen",
	};
	const robotics = {
		...baseModel,
		provider: "google",
		api: "google-generative-ai",
		baseUrl: google,
		id: "gemini-robotics-er-2-preview",
	};
	const streamSimple = t.mock.fn(() =>
		assert.fail("Rejected video options must not start a stream"),
	);
	const ctx = await videoContext({
		cwd,
		model: { ...baseModel, provider: "openai", api: "openai-completions", id: "gpt-4o" },
		modelRegistry: { getAvailable: () => [robotics, hydrogen], streamSimple },
	});
	const params = { path, fps: 24, resolution: "high", layers: ["frames"] };
	const watch = (model?: string) =>
		tool.execute("watch", { ...params, model }, undefined, undefined, ctx);
	const sizeLimit = /can fit at most [\d,]+ file bytes inline/u;
	await assert.rejects(watch(robotics.id), /layers.*gemini-robotics/u);
	await assert.rejects(watch("gemini-4-hydrogen"), sizeLimit);
	await assert.rejects(watch(), sizeLimit);
	assert.equal(streamSimple.mock.callCount(), 0);
});

await test("rankFallbackCandidate prefers google/gemini-4-hydrogen, delegated completeVideo defaults to reasoning: medium (overridable via thinking), and native Gemini 4 Carbon/Hydrogen/Neon stay in-context", async (t) => {
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-hydrogen" }), 0);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-neon" }), 1);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-carbon" }), 2);
	assert.equal(rankFallbackCandidate({ provider: "google", id: "gemini-4-argon" }), 2);
	assert.equal(
		rankFallbackCandidate({ provider: "cloudflare-ai-gateway", id: "google/gemini-4-hydrogen" }),
		3,
	);
	assert.equal(
		rankFallbackCandidate({ provider: "cloudflare-ai-gateway", id: "google/gemini-4-neon" }),
		4,
	);
	assert.equal(
		rankFallbackCandidate({ provider: "cloudflare-ai-gateway", id: "google/gemini-4-carbon" }),
		5,
	);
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
		[join(import.meta.dirname, "../extensions/watch-video.ts")],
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
		const ctx = await videoContext({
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
		const res = await tool.execute(
			"call-native",
			{ path: mp4Path, processing: "static" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(delegatedCalls, 0);
		assert.equal(
			typeof res.details === "object" && res.details !== null && Reflect.get(res.details, "mode"),
			"native",
		);
	}

	// Non-video route picks google/gemini-4-hydrogen over Neon and Carbon.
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
		const delegatedCtx = await videoContext({
			cwd,
			model: nonVideo,
			modelRegistry: {
				getAvailable: () => [carbon, neonDirect, hydrogenCandidate],
				streamSimple: (chosen, _context, options) =>
					resultStream(async () => {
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
					}),
			},
		});
		const delegatedResult = await tool.execute(
			"call-hydrogen",
			{ path: mp4Path, processing: "static" },
			undefined,
			undefined,
			delegatedCtx,
		);
		assert.equal(selectedProvider, "google");
		assert.equal(selectedId, "gemini-4-hydrogen");
		assert.equal(selectedReasoning, "medium");
		assert.deepEqual(delegatedResult.content, [{ type: "text", text: "Hydrogen analysis" }]);

		await tool.execute(
			"call-hydrogen-low",
			{ path: mp4Path, processing: "static", thinking: "low" },
			undefined,
			undefined,
			delegatedCtx,
		);
		assert.equal(selectedReasoning, "low");

		await tool.execute(
			"call-hydrogen-high",
			{ path: mp4Path, processing: "static", thinking: "high" },
			undefined,
			undefined,
			delegatedCtx,
		);
		assert.equal(selectedReasoning, "high");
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

await test("Gemini video defaults follow model and route capabilities without changing explicit options", () => {
	const high = { resolution: "high" };
	const automatic = { ...high, processing: "auto" };
	for (const [api, baseUrl, id, expected] of [
		["google-generative-ai", google, "gemini-2.5-flash", undefined],
		["google-generative-ai", google, "gemini-3.1-pro-preview", high],
		// Robotics ER 2 builds on Gemini 3.5 Flash: https://ai.google.dev/gemini-api/docs/robotics-overview
		["google-generative-ai", google, "gemini-robotics-er-2-preview", high],
		["google-generative-ai", google, "gemini-3.5-flash-lite", automatic],
		["google-interactions", gateway, "google/gemini-4-neon", automatic],
		["google-vertex", vertex, "gemini-4-hydrogen", high],
		["bedrock-converse-stream", bedrock, "amazon.nova-lite-v1:0", undefined],
	] as const) {
		const route = resolveVideoRoute({ api, baseUrl, id });
		assert.ok(route);
		assert.deepEqual(applyRouteVideoDefaults(route, id, undefined), expected, id);
	}
	const id = "gemini-4-hydrogen";
	const route = resolveVideoRoute({ api: "google-generative-ai", baseUrl: google, id });
	assert.ok(route);
	assert.deepEqual(applyRouteVideoDefaults(route, id, { resolution: "low" }), {
		resolution: "low",
		processing: "auto",
	});
	for (const options of [
		{ startSec: 0 },
		{ endSec: 1 },
		{ fps: 1 },
		{ layers: ["frames"] },
		{ processing: "static" },
		{ processing: "agentic" },
	] as const) {
		assert.deepEqual(applyRouteVideoDefaults(route, id, Object.freeze(options)), {
			...high,
			...options,
		});
	}
});

await test("timestamp parsing, video ingestion option validation, and route capability assertions reject invalid or unsupported combinations", () => {
	assert.equal(parseTimestampSeconds(0, "start"), 0);
	assert.equal(parseTimestampSeconds(12.5, "start"), 12.5);
	assert.equal(parseTimestampSeconds("84", "start"), 84);
	assert.equal(parseTimestampSeconds("12.5s", "end"), 12.5);
	assert.equal(parseTimestampSeconds("01:24", "start"), 84);
	assert.equal(parseTimestampSeconds("99:59.25", "end"), 5999.25);
	assert.equal(parseTimestampSeconds("1:02:03.5", "end"), 3723.5);
	for (const bad of [
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		"",
		"abc",
		"01:60",
		"1:60:00",
		"-5s",
	]) {
		assert.throws(() => parseTimestampSeconds(bad, "start"), /Invalid start timestamp/u);
	}

	assert.equal(normalizeVideoIngestionOptions({}), undefined);
	const normalized = normalizeVideoIngestionOptions({
		start: "0:14",
		end: "0:22.5",
		fps: 4,
		resolution: "high",
		layers: ["frames", "audio", "frames"],
	});
	assert.deepEqual(normalized, {
		startSec: 14,
		endSec: 22.5,
		fps: 4,
		resolution: "high",
		layers: ["frames", "audio"],
	});
	assert.equal(formatIngestionSummary(normalized), "0:14–0:22.5, 4 fps, high res, frames+audio");

	assert.deepEqual(normalizeVideoIngestionOptions({ processing: "agentic", resolution: "high" }), {
		processing: "agentic",
		resolution: "high",
	});
	assert.throws(
		() => normalizeVideoIngestionOptions({ start: "0:20", end: "0:10" }),
		/must be earlier than end/u,
	);
	assert.throws(
		() => normalizeVideoIngestionOptions({ start: 10, end: 10 }),
		/must be earlier than end/u,
	);
	assert.throws(() => normalizeVideoIngestionOptions({ fps: 0 }), /Invalid fps/u);
	assert.throws(() => normalizeVideoIngestionOptions({ fps: Infinity }), /Invalid fps/u);
	assert.throws(() => normalizeVideoIngestionOptions({ layers: [] }), /Invalid layers/u);
	for (const processing of ["auto", "agentic"] as const) {
		for (const option of [{ start: 0 }, { end: 5 }, { fps: 2 }, { layers: ["frames"] }] as const) {
			assert.throws(
				() => normalizeVideoIngestionOptions({ processing, ...option }),
				/cannot be combined with static options/u,
			);
		}
	}

	const geminiDirect = resolveVideoRoute({
		api: "google-interactions",
		baseUrl: google,
		id: "gemini-4-hydrogen",
	});
	const geminiVertex = resolveVideoRoute({
		api: "google-vertex",
		baseUrl: vertex,
		id: "gemini-4-neon",
	});
	const geminiGateway = resolveVideoRoute({
		api: "google-interactions",
		baseUrl: gateway,
		id: "google/gemini-4-neon",
	});
	const bedrockRoute = resolveVideoRoute({
		api: "bedrock-converse-stream",
		baseUrl: bedrock,
		id: "amazon.nova-pro-v1:0",
	});
	assert.ok(geminiDirect !== undefined);
	assert.ok(geminiVertex !== undefined);
	assert.ok(geminiGateway !== undefined);
	assert.ok(bedrockRoute !== undefined);
	assert.equal(geminiDirect.supportsFilesApi, true);
	assert.equal(geminiVertex.supportsFilesApi, false);
	assert.equal(geminiVertex.isVertex, true);
	assert.equal(geminiGateway.supportsFilesApi, true);
	for (const context of ["native", "delegated"] as const) {
		assertRouteSupportsVideoOptions(geminiDirect, "gemini-4-hydrogen", { fps: 24 }, context);
		assert.throws(
			() =>
				assertRouteSupportsVideoOptions(
					geminiDirect,
					"gemini-4-hydrogen",
					normalizeVideoIngestionOptions({ fps: 24.0000001 }),
					context,
				),
			/at most 24 fps/u,
		);
	}

	assert.doesNotThrow(() =>
		assertRouteSupportsVideoOptions(geminiDirect, "gemini-4-hydrogen", normalized, "native"),
	);
	assert.doesNotThrow(() =>
		assertRouteSupportsVideoOptions(
			geminiDirect,
			"gemini-4-hydrogen",
			{ processing: "agentic", resolution: "high" },
			"native",
		),
	);
	assert.throws(
		() =>
			assertRouteSupportsVideoOptions(bedrockRoute, "amazon.nova-pro-v1:0", normalized, "native"),
		RouteCapabilityError,
	);
	assert.throws(
		() =>
			assertRouteSupportsVideoOptions(
				geminiDirect,
				"gemini-2.5-flash",
				{ resolution: "high" },
				"delegated",
			),
		RouteCapabilityError,
	);
	assert.throws(
		() =>
			assertRouteSupportsVideoOptions(
				geminiDirect,
				"gemini-3.1-pro-preview",
				{ layers: ["transcript"] },
				"delegated",
			),
		RouteCapabilityError,
	);
	for (const processing of ["auto", "agentic"] as const) {
		const options = { processing };
		assertRouteSupportsVideoOptions(geminiDirect, "gemini-4-neon", options, "native");
		assert.throws(
			() =>
				assertRouteSupportsVideoOptions(
					geminiDirect,
					"gemini-4-neon",
					{ ...options, startSec: 0 },
					"native",
				),
			/cannot be combined with static options/u,
		);
		assertRouteSupportsVideoOptions(geminiVertex, "gemini-4-neon", options, "delegated");
		assertRouteSupportsVideoOptions(
			{ wire: "openai-responses-video-read", maxRequestBytes: 1000, formats: ["mp4"] },
			"gpt-6.3-astra",
			options,
			"native",
		);
		assert.throws(
			() => assertRouteSupportsVideoOptions(geminiVertex, "gemini-4-neon", options, "native"),
			/Vertex AI tool-result parts/u,
		);
		assert.throws(
			() => assertRouteSupportsVideoOptions(geminiDirect, "gemini-3.1-pro", options, "delegated"),
			/requires a Gemini 4/u,
		);
	}
});

await test("wire builders serialize Gemini static/agentic options and Files API URIs across Interactions and GenerateContent without base64 budgeting", () => {
	const staticOptions = {
		startSec: 14,
		endSec: 22.5,
		fps: 4,
		resolution: "high" as const,
		layers: ["frames" as const, "transcript" as const],
	};
	assert.deepEqual(
		buildInteractionsVideoPart(
			"video/mp4",
			{ kind: "file_uri", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc" },
			staticOptions,
		),
		{
			type: "video",
			mime_type: "video/mp4",
			uri: "https://generativelanguage.googleapis.com/v1beta/files/abc",
			resolution: "high",
			processing: {
				type: "static",
				start_offset: "14s",
				end_offset: "22.5s",
				fps: 4,
				content_layers: ["frames", "transcript"],
			},
		},
	);
	assert.deepEqual(
		buildInteractionsVideoPart(
			"video/mp4",
			{ kind: "inline", data: "AAAA" },
			{ processing: "agentic", resolution: "low" },
		),
		{
			type: "video",
			mime_type: "video/mp4",
			data: "AAAA",
			resolution: "low",
			processing: "agentic",
		},
	);
	assert.deepEqual(
		buildGenerateContentVideoPart(
			"video/mp4",
			{ kind: "file_uri", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc" },
			staticOptions,
		),
		{
			fileData: {
				fileUri: "https://generativelanguage.googleapis.com/v1beta/files/abc",
				mimeType: "video/mp4",
			},
			mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" },
			videoMetadata: {
				startOffset: "14s",
				endOffset: "22.5s",
				fps: 4,
				contentLayers: ["FRAMES", "TRANSCRIPT"],
			},
		},
	);
	assert.deepEqual(
		buildGenerateContentVideoPart(
			"video/mp4",
			{ kind: "inline", data: "AAAA" },
			{ processing: "agentic" },
		),
		{
			inlineData: { mimeType: "video/mp4", data: "AAAA" },
			mediaProcessing: "AGENTIC",
		},
	);

	// A 500 MB file_uri clip fits comfortably inside a tiny 4 KB request budget because no base64 is attached.
	const tinyRoute = {
		wire: "interactions" as const,
		maxRequestBytes: 4096,
		formats: ["mp4" as const],
		supportsFilesApi: true,
	};
	const injected = injectToolResultVideos(
		{
			model: "gemini-4-hydrogen",
			input: [
				{
					type: "function_result",
					call_id: "call_big",
					name: "watch_video",
					result: "Attached big clip",
				},
			],
		},
		tinyRoute,
		"gemini-4-hydrogen",
		[
			{
				toolCallId: "call_big",
				ordinal: 0,
				source: {
					kind: "file_uri",
					uri: "https://generativelanguage.googleapis.com/v1beta/files/big500mb",
					format: "mp4",
					mimeType: "video/mp4",
					bytes: 500_000_000,
				},
				options: staticOptions,
			},
		],
	);
	assert.ok(injected !== undefined);
	assert.match(JSON.stringify(injected), /files\/big500mb/u);
	assert.match(JSON.stringify(injected), /"start_offset":"14s"/u);
});

await test("resolveExplicitModelCandidates resolves bare Gemini IDs preferring direct google, pins exact provider/id, and reports helpful errors", () => {
	const mkModel = (
		provider: string,
		api: "google-interactions" | "google-generative-ai" | "openai-completions",
		baseUrl: string,
		id: string,
	) =>
		({
			id,
			provider,
			api,
			baseUrl,
			name: id,
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1_000_000,
			maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}) satisfies Model<typeof api>;

	const directNeon = mkModel("google", "google-interactions", google, "gemini-4-neon");
	const gatewayNeon = mkModel(
		"cloudflare-ai-gateway",
		"google-interactions",
		gateway,
		"google/gemini-4-neon",
	);
	const nonVideo = mkModel("openai", "openai-completions", "https://api.openai.com/v1", "gpt-5");
	const fakeRegistry = {
		getAvailable: () => [gatewayNeon, directNeon, nonVideo],
	};

	const bare = resolveExplicitModelCandidates(fakeRegistry, "gemini-4-neon");
	assert.deepEqual(
		bare.map(({ model }) => `${model.provider}/${model.id}`),
		["google/gemini-4-neon", "cloudflare-ai-gateway/google/gemini-4-neon"],
	);

	const pinned = resolveExplicitModelCandidates(
		fakeRegistry,
		"cloudflare-ai-gateway/google/gemini-4-neon",
	);
	assert.deepEqual(
		pinned.map(({ model }) => `${model.provider}/${model.id}`),
		["cloudflare-ai-gateway/google/gemini-4-neon"],
	);

	// Provider-qualified override must not silently fall back to another provider with a matching model ID.
	const withoutDirectGoogle = {
		getAvailable: () => [gatewayNeon, nonVideo],
	};
	assert.throws(
		() => resolveExplicitModelCandidates(withoutDirectGoogle, "google/gemini-4-neon"),
		/not configured or available/u,
	);

	assert.throws(
		() => resolveExplicitModelCandidates(fakeRegistry, "openai/gpt-5"),
		/does not support native video analysis/u,
	);
	assert.throws(
		() => resolveExplicitModelCandidates(fakeRegistry, "gemini-4-missing"),
		/not configured or available.*Available video routes: google\/gemini-4-neon/u,
	);
});

await test("injectVideo and injectToolResultVideos enforce maxRequestBytes for file_uri payloads and account for omission-notice bytes", () => {
	const tightRoute = {
		wire: "interactions" as const,
		maxRequestBytes: 1000,
		formats: ["mp4" as const],
		supportsFilesApi: true,
	};
	// Delegated file_uri request exceeding 1,000 bytes must be rejected by injectVideo.
	const nearLimitUserPayload = {
		model: "gemini-4-hydrogen",
		input: [{ type: "user_input", content: [{ type: "text", text: "x".repeat(860) }] }],
	};
	assert.throws(
		() =>
			injectVideo(nearLimitUserPayload, tightRoute, {
				kind: "file_uri",
				uri: "https://generativelanguage.googleapis.com/v1beta/files/oversized_uri_envelope",
				format: "mp4",
				mimeType: "video/mp4",
				bytes: 500_000_000,
			}),
		RouteCapabilityError,
	);

	// Native file_uri clip exceeding remaining budget must be omitted rather than overflowing maxRequestBytes.
	const nearLimitNativePayload = {
		model: "gemini-4-hydrogen",
		input: [
			{
				type: "function_result",
				call_id: "call_uri",
				name: "watch_video",
				result: "x".repeat(840),
			},
		],
	};
	const uriOmitted = injectToolResultVideos(
		nearLimitNativePayload,
		tightRoute,
		"gemini-4-hydrogen",
		[
			{
				toolCallId: "call_uri",
				ordinal: 0,
				source: {
					kind: "file_uri",
					uri: "https://generativelanguage.googleapis.com/v1beta/files/too_tight",
					format: "mp4",
					mimeType: "video/mp4",
					bytes: 500_000_000,
				},
			},
		],
	);
	assert.ok(uriOmitted !== undefined);
	assert.doesNotMatch(JSON.stringify(uriOmitted), /files\/too_tight/u);
	assert.match(JSON.stringify(uriOmitted), /Video attachment omitted/u);

	// Two 500-byte inline clips under a 1,000-byte cap: omission notice cost must be budgeted so
	// the resulting payload never exceeds 1,000 bytes (demoting the newer clip too if needed).
	const clip500 = { bytes: Buffer.alloc(500, 0x33), format: "mp4" as const, mimeType: "video/mp4" };
	const twoClipPayload = {
		model: "gemini-4-hydrogen",
		input: [
			{ type: "function_result", call_id: "call_1", name: "watch_video", result: "Clip 1" },
			{ type: "function_result", call_id: "call_2", name: "watch_video", result: "Clip 2" },
		],
	};
	const budgeted = injectToolResultVideos(twoClipPayload, tightRoute, "gemini-4-hydrogen", [
		{ toolCallId: "call_1", ordinal: 0, video: clip500 },
		{ toolCallId: "call_2", ordinal: 1, video: clip500 },
	]);
	assert.ok(budgeted !== undefined);
	assert.ok(
		Buffer.byteLength(JSON.stringify(budgeted)) <= tightRoute.maxRequestBytes,
		`expected payload <= 1000 bytes, got ${String(Buffer.byteLength(JSON.stringify(budgeted)))}`,
	);

	// Baseline within 1 byte of maxRequestBytes with normal attachment text:
	// replace-mode omission must keep the emitted payload strictly <= maxRequestBytes.
	const oneByteHeadroomPayload = {
		model: "gemini-4-hydrogen",
		input: [
			{
				type: "function_result",
				call_id: "call_1b",
				name: "watch_video",
				result:
					"Attached video clip.mp4 (video/mp4, 1,000 bytes; 0:00-0:10, 1 fps) for native video inspection.",
			},
		],
	};
	const oneByteCap = Buffer.byteLength(JSON.stringify(oneByteHeadroomPayload)) + 1;
	const oneByteOut = injectToolResultVideos(
		oneByteHeadroomPayload,
		{ wire: "interactions", maxRequestBytes: oneByteCap, formats: ["mp4"] },
		"gemini-4-hydrogen",
		[{ toolCallId: "call_1b", ordinal: 0, video: clip500 }],
	);
	assert.ok(oneByteOut !== undefined);
	assert.ok(
		Buffer.byteLength(JSON.stringify(oneByteOut)) <= oneByteCap,
		`expected payload <= ${String(oneByteCap)} bytes, got ${String(Buffer.byteLength(JSON.stringify(oneByteOut)))}`,
	);
	assert.match(JSON.stringify(oneByteOut), /Video (?:attachment )?omitted/u);

	// Baseline within 1 byte of maxRequestBytes where even the shortest replacement marker cannot fit:
	// must fail locally with RouteCapabilityError instead of emitting an oversized payload.
	const tinyTextPayload = {
		model: "gemini-4-hydrogen",
		input: [{ type: "function_result", call_id: "call_tiny", name: "watch_video", result: "x" }],
	};
	const tinyCap = Buffer.byteLength(JSON.stringify(tinyTextPayload)) + 1;
	assert.throws(
		() =>
			injectToolResultVideos(
				tinyTextPayload,
				{ wire: "interactions", maxRequestBytes: tinyCap, formats: ["mp4"] },
				"gemini-4-hydrogen",
				[{ toolCallId: "call_tiny", ordinal: 0, video: clip500 }],
			),
		RouteCapabilityError,
	);

	// Already-over-cap payload where existing tool text is too tiny to replace without enlarging:
	// must fail locally rather than enlarging an already-oversized request.
	const overCapTinyPayload = {
		messages: [
			{ role: "tool", tool_call_id: "call_over", content: "x" },
			{ role: "user", content: "y".repeat(900) },
		],
	};
	assert.throws(
		() =>
			injectToolResultVideos(
				overCapTinyPayload,
				{ wire: "completions", maxRequestBytes: 500, formats: ["mp4"] },
				"google/gemini-4-neon",
				[{ toolCallId: "call_over", ordinal: 0, video: clip500 }],
			),
		RouteCapabilityError,
	);

	// Converse budget measurement must never invoke Buffer.toJSON() on admitted binary clips.
	const guardedBuffer = Buffer.alloc(1024, 0x44);
	Object.defineProperty(guardedBuffer, "toJSON", {
		value: () => {
			throw new Error("Converse budget check must not serialize Buffer via toJSON()");
		},
	});
	const converseInjected = injectToolResultVideos(
		{
			messages: [
				{
					role: "user",
					content: [{ toolResult: { toolUseId: "call_conv", content: [{ text: "Attached" }] } }],
				},
			],
		},
		{ wire: "converse", maxRequestBytes: 1_000_000, formats: ["mp4"] },
		"amazon.nova-pro-v1:0",
		[
			{
				toolCallId: "call_conv",
				ordinal: 0,
				video: { bytes: guardedBuffer, format: "mp4", mimeType: "video/mp4" },
			},
		],
	);
	assert.ok(converseInjected !== undefined);
});

await test("uploadVideoToFilesApi does not start a remote upload if the caller aborts while awaiting auth", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-wv-abort-auth-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const videoPath = join(dir, "clip.mp4");
	await writeFile(videoPath, Buffer.alloc(64, 0x22));

	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", () => {
		fetchCalls += 1;
		return Promise.reject(new Error("fetch must not run after abort during auth"));
	});

	const controller = new AbortController();
	const fakeRegistry = {
		getApiKeyAndHeaders: async () => {
			await Promise.resolve();
			controller.abort(new Error("caller canceled during auth"));
			return { ok: true as const, apiKey: "test-key" };
		},
	};
	const googleModel: Model<"google-generative-ai"> = {
		id: "gemini-4-hydrogen",
		name: "gemini-4-hydrogen",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: google,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};

	await assert.rejects(
		uploadVideoToFilesApi({
			path: videoPath,
			size: 64,
			mtimeMs: 1234,
			format: "mp4",
			mimeType: "video/mp4",
			wireMime: "video/mp4",
			model: googleModel,
			registry: fakeRegistry,
			cache: new UploadedVideoCache(),
			signal: controller.signal,
		}),
		/caller canceled during auth/u,
	);
	assert.equal(fetchCalls, 0);
});
