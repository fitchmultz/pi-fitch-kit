import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
	createFastModePayloadHook,
	createFitchKitDurableExtension,
	type FastModeTiers,
} from "../durable/index.ts";
import {
	anthropicEligible,
	googleEligible,
	openAIEligible,
	ultrafastEligible,
	xaiEligible,
} from "../extensions/fast-mode-payload.ts";

const api = { conversationId: 7, taskId: 19 };
const gpt = {
	provider: "openai",
	api: "openai-responses",
	id: "gpt-6.2-astra",
	baseUrl: "https://api.openai.com/v1",
};
const grok = { provider: "xai", api: "openai-completions", id: "grok-4" };
const gemini = { provider: "google", api: "google-generative-ai", id: "gemini-4-neon" };
const claude = { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet" };
const opus = { ...claude, id: "claude-opus-5-5" };
const beta = "fast-mode-2026-02-01";
const thingId = "019bc6fb-2f77-798f-aa17-c1cc4103ed7c";

function roamModel(model: typeof gemini) {
	return { ...model, provider: thingId, underlyingProvider: model.provider };
}

await test("Roam Thing IDs resolve underlying providers across all fast-mode routes", async () => {
	const cases = [
		[
			"Anthropic Fast",
			opus,
			anthropicEligible,
			{ anthropicFast: true },
			{},
			{ speed: "fast", betas: [beta] },
		],
		[
			"OpenAI priority",
			gpt,
			openAIEligible,
			{ openaiTier: "priority" },
			{},
			{ service_tier: "priority" },
		],
		[
			"OpenAI Ultrafast",
			gpt,
			ultrafastEligible,
			{ openaiTier: "ultrafast" },
			{ model: gpt.id },
			{ model: gpt.id, service_tier: "ultrafast" },
		],
		["xAI priority", grok, xaiEligible, { xaiTier: "priority" }, {}, { service_tier: "priority" }],
		[
			"Google GenerateContent",
			gemini,
			googleEligible,
			{ googleTier: "flex" },
			{},
			{ config: { serviceTier: "flex" } },
		],
		[
			"Google Interactions",
			{ ...gemini, api: "google-interactions" },
			googleEligible,
			{ googleTier: "flex" },
			{},
			{ service_tier: "flex" },
		],
	] as const;

	for (const [label, native, eligible, options, payload, expected] of cases) {
		const model = Object.freeze(roamModel(native));
		assert.ok(eligible(model), label);
		assert.ok(!eligible({ ...native, underlyingProvider: "other" }), label);
		const hook = createFastModePayloadHook(({ model: resolved }) => {
			assert.equal(resolved?.provider, native.provider, label);
			return options;
		});
		assert.deepEqual(
			await hook.handlers.beforeProviderRequest({ model, payload }, api),
			{ payload: expected },
			label,
		);
	}
});

await test("Durable Anthropic Fast preserves pi-ai betas on the wire and respects tombstones", async (t) => {
	const provider = getApiProvider("anthropic-messages");
	assert.ok(provider);
	const extension = createFitchKitDurableExtension({ fastMode: { anthropicFast: true } });
	const hook = extension.hooks?.find(({ task }) => task === "pi.generation");
	assert.ok(hook && "beforeProviderRequest" in hook.handlers);
	const { beforeProviderRequest } = hook.handlers;
	const requests: Request[] = [];
	t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
		requests.push(new Request(...args));
		return new Response(
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
				'event: message_stop\ndata: {"type":"message_stop"}\n\n',
			{ headers: { "content-type": "text/event-stream" } },
		);
	});

	for (const configured of [undefined, "existing-beta-1", null]) {
		const model = {
			...getBuiltinModel("anthropic", "claude-opus-5-5"),
			baseUrl: "https://example.invalid",
		};
		if (configured !== undefined) {
			// The runtime honors null tombstones even though Model.headers types values as strings.
			Object.assign(model, { headers: { "anthropic-beta": configured } });
		}
		const message = await provider
			.streamSimple(
				model,
				normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
				{
					apiKey: "sk-ant-oat01-test",
					maxRetries: 0,
					onPayload: async (payload, requestModel) =>
						(await beforeProviderRequest({ model: requestModel, payload }, api))?.payload,
				},
			)
			.result();
		assert.equal(message.errorMessage, undefined);
		assert.equal(requests.length, 1);
		const request = requests.pop();
		assert.ok(request);
		const betas =
			request.headers
				.get("anthropic-beta")
				?.split(",")
				.map((value) => value.trim()) ?? [];
		const body: unknown = await request.json();
		assert.ok(typeof body === "object" && body !== null && !("betas" in body));
		if (configured === null) {
			assert.ok(!betas.includes(beta));
			assert.ok(!("speed" in body));
		} else {
			assert.ok("speed" in body && body.speed === "fast");
			assert.ok(betas.includes(beta));
			if (configured === undefined) {
				assert.ok(betas.includes("claude-code-20250219"));
				assert.ok(betas.includes("oauth-2025-04-20"));
			} else {
				assert.ok(betas.includes(configured));
			}
		}
	}
});

await test("Anthropic Fast merges SDK betas atomically, toggles per request, and skips ineligible routes", async () => {
	let enabled = true;
	const { beforeProviderRequest } = createFastModePayloadHook(() => ({
		anthropicFast: enabled,
	})).handlers;
	const payload = Object.freeze({
		speed: "standard",
		betas: Object.freeze(["first", "second", "first"]),
	});
	for (const model of [
		opus,
		{ ...opus, id: "claude-opus-4-8", provider: "cloudflare-ai-gateway" },
	]) {
		assert.deepEqual(await beforeProviderRequest({ model, payload }, api), {
			payload: { speed: "fast", betas: ["first", "second", beta] },
		});
		assert.deepEqual(await beforeProviderRequest({ model, payload: { speed: "fast" } }, api), {
			payload: { speed: "fast", betas: [beta] },
		});
		for (const invalidOrUnchanged of [{ speed: "fast", betas: [beta] }, null, [], "invalid"]) {
			assert.equal(
				await beforeProviderRequest({ model, payload: invalidOrUnchanged }, api),
				undefined,
			);
		}
	}
	for (const model of [
		claude,
		gpt,
		{ ...opus, headers: { "Anthropic-Beta": null } },
		{ ...opus, provider: "github-copilot" },
		{ ...opus, api: "openai-responses" },
		{ ...opus, id: "claude-opus-4-7" },
	]) {
		assert.equal(await beforeProviderRequest({ model, payload: {} }, api), undefined);
	}
	enabled = false;
	assert.equal(await beforeProviderRequest({ model: opus, payload }, api), undefined);
});

await test("pricing is explicit, provider-specific, idempotent, and enforces per-conversation Ultrafast routes", async () => {
	const tiers: FastModeTiers = { openaiTier: "priority", googleTier: "flex" };
	const { beforeProviderRequest } = createFastModePayloadHook(tiers).handlers;
	const payload = Object.freeze({ config: { temperature: 0.5 } });
	assert.deepEqual(await beforeProviderRequest({ model: gpt, payload }, api), {
		payload: { ...payload, service_tier: "priority" },
	});
	assert.deepEqual(await beforeProviderRequest({ model: gemini, payload }, api), {
		payload: { config: { temperature: 0.5, serviceTier: "flex" } },
	});
	assert.deepEqual(
		await beforeProviderRequest({ model: { ...gemini, api: "google-interactions" }, payload }, api),
		{ payload: { ...payload, service_tier: "flex" } },
	);
	for (const model of [claude, grok, { ...gpt, api: "anthropic-messages" }]) {
		assert.equal(await beforeProviderRequest({ model, payload }, api), undefined);
	}
	assert.equal(
		await beforeProviderRequest({ model: gpt, payload: { service_tier: "priority" } }, api),
		undefined,
	);
	assert.equal(
		await beforeProviderRequest(
			{ model: gemini, payload: { config: { serviceTier: "flex" } } },
			api,
		),
		undefined,
	);
	assert.deepEqual(payload, { config: { temperature: 0.5 } });

	const xai = createFastModePayloadHook({ xaiTier: "priority" }).handlers;
	assert.deepEqual(await xai.beforeProviderRequest({ model: grok, payload: {} }, api), {
		payload: { service_tier: "priority" },
	});
	assert.equal(await xai.beforeProviderRequest({ model: gpt, payload: {} }, api), undefined);

	const ultrafast = createFastModePayloadHook(({ conversationId, model }) =>
		conversationId === "7" && model?.id === gpt.id ? { openaiTier: "ultrafast" } : undefined,
	).handlers;
	const request = { model: gpt.id };
	assert.deepEqual(await ultrafast.beforeProviderRequest({ model: gpt, payload: request }, api), {
		payload: { ...request, service_tier: "ultrafast" },
	});
	for (const [model, body, callApi] of [
		[gpt, request, { ...api, conversationId: 8 }],
		[{ ...gpt, baseUrl: "https://example.org" }, request, api],
		[gpt, { model: "other" }, api],
	] as const) {
		assert.equal(
			await ultrafast.beforeProviderRequest({ model, payload: body }, callApi),
			undefined,
		);
	}
});
