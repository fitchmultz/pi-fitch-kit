import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
	discoverAndLoadExtensions,
	type ModelRegistry,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { soleExtension, toolContextFrom } from "./test-harness.ts";
import { checkVideoBudget, injectVideo, resolveVideoRoute } from "../extensions/watch-video.ts";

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
	["google-generative-ai", google, "gemini-4-hydrogen", "generate-content"],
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

	const model = {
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
			model: model.id,
			responseModel: "google/gemini-4-neon-actual",
			usage,
		};
		const ctx = toolContextFrom({
			cwd,
			model,
			modelRegistry: {
				streamSimple: (
					_model: unknown,
					_context: unknown,
					options: Parameters<ModelRegistry["streamSimple"]>[2],
				) => ({
					result: async () => {
						await options?.onPayload?.(
							{ messages: [{ role: "user", content: [{ type: "text", text: "question" }] }] },
							model,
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
