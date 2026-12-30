import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	GATEWAY_OPUS,
	loadNativeModels,
	MODELS,
	SUPPORTED_GATEWAY_IDS,
	UNSUPPORTED_GATEWAY_IDS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, handlerFor, requireRecord } from "./support/test-harness.test-support.ts";

await test("OpenAI priority mode gates providers, gateway o-series models, xAI priority, command verbs, and write failures", async (t) => {
	const h = await useFastModeHarness(t);
	const { gatewayModel } = await loadNativeModels();

	for (const model of Object.values(MODELS)) {
		assert.equal(await h.requestPayload(model), undefined, "all payloads pass through while off");
	}
	await commandFor(h.commands, "codex-fast").handler("on", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests ON");
	for (const model of [MODELS.openai, MODELS.codex, MODELS.gatewayGpt]) {
		const fast = requireRecord(await h.requestPayload(model), "captured payload");
		assert.equal(
			fast["service_tier"],
			"priority",
			`${model.provider}/${model.id} must request priority`,
		);
		assert.equal(fast["model"], "m", "payload fields must survive");
	}
	assert.equal(
		await h.requestPayload(MODELS.anthropicOpus),
		undefined,
		"codex toggle must not touch Anthropic requests",
	);
	assert.equal(
		await h.requestPayload(MODELS.xai),
		undefined,
		"codex toggle must not touch xAI requests",
	);
	assert.equal(
		await h.requestPayload(MODELS.gatewayGrok),
		undefined,
		"codex toggle must not touch gateway Grok",
	);
	assert.equal(
		await h.requestPayload({
			provider: "cloudflare-ai-gateway",
			id: "workers-ai/@cf/openai/gpt-oss-120b",
			api: "openai-completions",
		}),
		undefined,
		"codex toggle must not touch namespaced workers-ai ids",
	);
	// The loaded hook, real gateway/Responses serializer, and footer must agree.
	for (const enabled of [false, true]) {
		await commandFor(h.commands, "codex-fast").handler(
			enabled ? "on" : "off",
			h.uiCtx(MODELS.openai),
		);
		for (const id of [...SUPPORTED_GATEWAY_IDS, ...UNSUPPORTED_GATEWAY_IDS]) {
			const priority = enabled && SUPPORTED_GATEWAY_IDS.includes(id);
			const payload = await h.gatewayPriorityRequest(id);
			await handlerFor(h.handlers, "model_select")({}, h.uiCtx(gatewayModel(id)));
			assert.deepEqual(
				{ tier: payload["service_tier"], footer: h.status.get("codex-fast") },
				{
					tier: priority ? "priority" : undefined,
					footer: priority ? "accent:priority enabled" : undefined,
				},
				`${id}, enabled=${enabled}`,
			);
			assert.equal(h.status.get("xai-fast"), undefined);
			assert.equal(h.status.get("anthropic-fast"), undefined);
		}
	}
	// Preserve the existing direct-provider gate, including models not enabled above.
	for (const provider of ["openai", "openai-codex"]) {
		for (const id of ["o1", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini"]) {
			const model = {
				provider,
				id,
				api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
			};
			const payload = requireRecord(await h.requestPayload(model), "captured payload");
			assert.equal(
				payload["service_tier"],
				"priority",
				`${provider}/${id} retains direct behavior`,
			);
			await handlerFor(h.handlers, "model_select")({}, h.uiCtx(model));
			assert.equal(h.status.get("codex-fast"), "accent:priority enabled");
		}
	}
	for (const route of [MODELS.openai, MODELS.codex, MODELS.gatewayGpt]) {
		const model = { ...route, api: "anthropic-messages" };
		assert.equal(await h.requestPayload(model), undefined);
		await handlerFor(h.handlers, "model_select")({}, h.uiCtx(model));
		assert.equal(h.status.get("codex-fast"), undefined);
	}
	for (const payload of [null, [], "raw"]) {
		assert.equal(
			await h.requestPayload(MODELS.openai, payload),
			undefined,
			"non-object payloads pass through",
		);
	}
	await commandFor(h.commands, "codex-fast").handler("off", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
	await commandFor(h.commands, "fast").handler("", h.uiCtx(MODELS.openai));
	assert.equal(
		h.notices.at(-1),
		"OpenAI priority requests ON",
		"/fast with no verb must retain toggle behavior",
	);
	await commandFor(h.commands, "fast").handler("off", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");

	await commandFor(h.commands, "xai-fast").handler("on", h.uiCtx(MODELS.xai));
	assert.equal(h.notices.at(-1), "xAI fast mode ON");
	const xaiFast = requireRecord(await h.requestPayload(MODELS.xai), "captured payload");
	assert.equal(xaiFast["service_tier"], "priority", "xai must request priority");
	assert.equal(xaiFast["model"], "m", "payload fields must survive");
	const gatewayGrokFast = requireRecord(
		await h.requestPayload(MODELS.gatewayGrok),
		"captured payload",
	);
	assert.equal(gatewayGrokFast["service_tier"], "priority", "gateway grok must request priority");
	for (const route of [MODELS.xai, MODELS.gatewayGrok]) {
		const model = { ...route, api: "google-generative-ai" };
		assert.equal(await h.requestPayload(model), undefined);
		await handlerFor(h.handlers, "model_select")({}, h.uiCtx(model));
		assert.equal(h.status.get("xai-fast"), undefined);
	}
	assert.equal(
		await h.requestPayload(MODELS.openai),
		undefined,
		"xai toggle must not touch OpenAI requests",
	);
	assert.equal(
		await h.requestPayload(MODELS.gatewayGpt),
		undefined,
		"xai toggle must not touch gateway GPT",
	);
	for (const id of SUPPORTED_GATEWAY_IDS) {
		assert.equal(
			(await h.gatewayPriorityRequest(id))["service_tier"],
			undefined,
			"xai toggle must not touch gateway o-series",
		);
		await handlerFor(h.handlers, "model_select")({}, h.uiCtx(gatewayModel(id)));
		assert.equal(h.status.get("codex-fast"), undefined);
		assert.equal(h.status.get("xai-fast"), undefined);
	}
	await commandFor(h.commands, "xai-fast").handler("off", h.uiCtx(MODELS.xai));

	// Command verbs: toggle flips, status reports, invalid warns without a write.
	await commandFor(h.commands, "codex-fast").handler("toggle", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests ON");
	await commandFor(h.commands, "codex-fast").handler("toggle", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
	await commandFor(h.commands, "codex-fast").handler("status", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI shared: off; session: inherit; effective: off.");
	const codexState = readFileSync(h.statePath, "utf8");
	await commandFor(h.commands, "codex-fast").handler("bogus", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "Usage: /codex-fast [on|off|toggle|status|ultrafast]");
	assert.equal(readFileSync(h.statePath, "utf8"), codexState);

	// A failed real file write is not an adopted memory-only toggle. The provider and
	// status continue to read the file (including the existing off fallback on errors).
	renameSync(h.statePath, `${h.statePath}.saved`);
	mkdirSync(h.statePath);
	try {
		await assert.rejects(
			commandFor(h.commands, "codex-fast").handler("on", h.uiCtx(MODELS.openai)),
			/EISDIR/,
		);
		assert.equal(await h.requestPayload(MODELS.openai), undefined);
	} finally {
		rmSync(h.statePath, { recursive: true });
		renameSync(`${h.statePath}.saved`, h.statePath);
	}
});

await test("OpenAI Ultrafast wire serialization, rotation provider, model gates, and footer policy", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, codexSol62, rotatedCodexSol62, rotatingSol } =
		await loadNativeModels();

	for (const enabled of [false, true]) {
		await commandFor(h.commands, "codex-fast").handler(
			enabled ? "on" : "off",
			h.uiCtx(rotatingSol),
		);
		// The rotation provider delegates to native OpenAI while the session keeps its own provider ID.
		const payload = await h.openaiWireRequest({ ...rotatingSol, provider: "openai" }, rotatingSol);
		assert.equal(payload["service_tier"], enabled ? "priority" : undefined);
		assert.equal(payload["model"], "gpt-6.1-sol");
		assert.equal(h.status.get("codex-fast"), enabled ? "accent:priority enabled" : undefined);
	}

	// One mode in the existing file: legacy ON stays priority; explicit Ultrafast
	// reaches real Responses/Codex serialization without adding a provider override.
	writeFileSync(h.statePath, JSON.stringify({ enabled: true }));
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], "priority");
	const legacyState = readFileSync(h.statePath, "utf8");
	await commandFor(h.commands, "codex-fast").handler("ultrafast", h.uiCtx(MODELS.openai));
	assert.equal(
		readFileSync(h.statePath, "utf8"),
		legacyState,
		"unsupported activation must preserve the selected mode",
	);
	assert.match(h.notices.at(-1) ?? "", /No mode was changed/);
	await commandFor(h.commands, "codex-fast").handler("ultrafast", h.uiCtx(astra));
	assert.deepEqual(JSON.parse(readFileSync(h.statePath, "utf8")), {
		enabled: true,
		tier: "ultrafast",
	});
	assert.match(h.notices.at(-1) ?? "", /6x API\/credit price; 8x Codex included usage/);
	assert.match(
		h.notices.at(-1) ?? "",
		/gpt-6\.2-astra\/gpt-6\.2-sol: 3x API\/credit price.*Pro \$200 for gpt-6\.2-sol/,
	);
	const selectedUltraState = readFileSync(h.statePath, "utf8");
	await commandFor(h.commands, "codex-fast").handler("", h.uiCtx(astra));
	assert.equal(
		readFileSync(h.statePath, "utf8"),
		selectedUltraState,
		"blank /codex-fast remains a status query",
	);
	const nativeUltrafast = [
		astra,
		{ ...astra, baseUrl: "https://us.api.openai.com/v1/" },
		{ ...astra, id: "gpt-6.2-astra" },
		{ ...astra, id: "gpt-6.2-sol" },
		{ ...astra, id: "gpt-6.2-sol", baseUrl: "https://us.api.openai.com/v1/" },
		{ ...astra, id: "gpt-6.1-sol" },
		{ ...astra, id: "gpt-6.1-sol", baseUrl: "https://eu.api.openai.com/v1" },
	];
	for (const { model, selected } of [
		...nativeUltrafast.map((native) => ({ model: native, selected: native })),
		{ model: { ...rotatingSol, provider: "openai" }, selected: rotatingSol },
		{ model: codexSol62, selected: rotatedCodexSol62 },
	]) {
		const payload = await h.openaiWireRequest(model, selected);
		assert.equal(payload["service_tier"], "ultrafast");
		assert.equal(payload["model"], model.id);
		await h.runHandlers("model_select", {}, h.uiCtx(selected));
		assert.equal(h.status.get("codex-fast"), "accent:ultrafast requested");
	}
	for (const model of [
		{ ...astra, id: "gpt-5.6-sol" },
		{ ...astra, id: "gpt-6-astra-extra" },
		{ ...astra, id: "gpt-6.2-astra-extra" },
		{ ...astra, id: "gpt-6.2-sol-extra" },
		{ ...astra, id: "gpt-6.3-astra" },
		{ ...rotatingSol, id: "gpt-6.3-astra" },
		{ ...codexAstra, id: "gpt-6.3-astra" },
		{ ...astra, api: "openai-completions" as const },
		{ ...astra, provider: "cloudflare-ai-gateway" },
		{ ...astra, id: "gpt-6.2-sol", provider: "cloudflare-ai-gateway" },
		{ ...astra, provider: "opencode" },
		codexAstra,
		codexSol62,
		{ ...rotatingSol, baseUrl: "https://proxy.invalid/v1" },
		{ ...astra, baseUrl: "https://eu.api.openai.com/v1" },
		{ ...astra, baseUrl: "https://proxy.invalid/v1" },
	]) {
		assert.equal(
			(await h.openaiWireRequest(model))["service_tier"],
			undefined,
			"unsupported routes must not fall back to priority",
		);
		await h.runHandlers("model_select", {}, h.uiCtx(model));
		assert.equal(
			h.status.get("codex-fast"),
			undefined,
			"ineligible routes clear the Ultrafast footer",
		);
	}
	await commandFor(h.commands, "ultrafast").handler("on", h.uiCtx(codexAstra));
	assert.match(h.notices.at(-1) ?? "", /No mode was changed/);
	assert.equal(readFileSync(h.statePath, "utf8"), selectedUltraState);

	await commandFor(h.commands, "ultrafast").handler("status", h.uiCtx(astra));
	assert.match(h.notices.at(-1) ?? "", /No reply observed/);
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.anthropicOpus));
	assert.equal(h.status.get("codex-fast"), undefined);
	await h.runHandlers("model_select", {}, h.uiCtx({ ...astra, id: "gpt-6.2-sol" }));
	assert.equal(h.status.get("codex-fast"), "accent:ultrafast requested");
	assert.equal(
		(await h.openaiWireRequest({ ...astra, id: "gpt-5.6-sol" }, astra))["service_tier"],
		undefined,
		"serialized model must match, even when the selected model is Astra",
	);
	assert.equal(
		(await h.openaiWireRequest({ ...astra, id: "gpt-6.2-astra" }, astra))["service_tier"],
		undefined,
		"serialized model must be the selected model, even when both are eligible",
	);
	assert.equal(
		(await h.openaiWireRequest({ ...astra, id: "gpt-6.2-sol" }, { ...astra, id: "gpt-6.2-astra" }))[
			"service_tier"
		],
		undefined,
		"serialized model must be the selected gpt-6.2 model, even when both are eligible",
	);
	for (const payload of [null, [], "raw", { model: "gpt-6-astra-extra" }]) {
		assert.equal(await h.requestPayload(astra, payload), undefined);
	}
	await commandFor(h.commands, "fast").handler("", h.uiCtx(astra));
	assert.equal(h.notices.at(-1), "OpenAI ultrafast requests OFF");
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
	await commandFor(h.commands, "fast").handler("", h.uiCtx(astra));
	assert.equal(
		(await h.openaiWireRequest(astra))["service_tier"],
		"priority",
		"/fast must never implicitly enable Ultrafast",
	);
	await commandFor(h.commands, "codex-fast").handler("ultrafast", h.uiCtx(astra));
	await commandFor(h.commands, "codex-fast").handler("on", h.uiCtx(astra));
	assert.equal(
		(await h.openaiWireRequest(astra))["service_tier"],
		"priority",
		"on explicitly returns to priority",
	);
	for (const content of ['{"enabled":true,"tier":"unknown"}', "null", "{broken"]) {
		writeFileSync(h.statePath, content);
		assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
		await commandFor(h.commands, "codex-fast").handler("status", h.uiCtx(astra));
		assert.equal(h.notices.at(-1), "OpenAI shared: off; session: inherit; effective: off.");
	}

	// Footer: request policy only while enabled on an eligible model family, cleared while
	// off and on models fast mode ignores, including non-overridden Opus proxies.
	assert.equal(h.status.get("anthropic-fast"), undefined, "no footer while off");
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.openai));
	assert.equal(h.status.get("codex-fast"), undefined);
	await commandFor(h.commands, "anthropic-fast").handler("on", h.uiCtx(GATEWAY_OPUS));
	assert.equal(h.status.get("anthropic-fast"), "accent:fast");
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.copilotOpus));
	assert.equal(
		h.status.get("anthropic-fast"),
		undefined,
		"no footer on Opus routes the override does not cover",
	);
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.openai));
	assert.equal(h.status.get("anthropic-fast"), undefined);
	assert.equal(h.status.get("codex-fast"), undefined);
	assert.equal(h.status.get("xai-fast"), undefined);
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.xai));
	assert.equal(h.status.get("codex-fast"), undefined);
	assert.equal(h.status.get("xai-fast"), undefined);
});

await test("OpenAI Ultrafast response tier observation and cache-warming isolation", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, rotatingSol } = await loadNativeModels();
	await commandFor(h.commands, "codex-fast").handler("ultrafast", h.uiCtx(astra));
	await h.runHandlers("model_select", {}, h.uiCtx(rotatingSol));

	const rotationStatus = () =>
		commandFor(h.commands, "ultrafast").handler("status", h.uiCtx(rotatingSol));
	const rotationReply = (type: string, service_tier?: string) =>
		h.runHandlers(
			"provider_stream_event",
			{
				provider: rotatingSol.provider,
				api: rotatingSol.api,
				model: rotatingSol.id,
				data: { type, response: { service_tier } },
			},
			h.uiCtx(rotatingSol),
		);
	const rotationMessage = {
		...fauxAssistantMessage("reply"),
		model: rotatingSol.id,
		provider: rotatingSol.provider,
		api: rotatingSol.api,
	};
	const rotationPayload = { model: rotatingSol.id };
	await h.requestPayload(rotatingSol, rotationPayload);
	await rotationReply("response.created", "ultrafast");
	await rotationStatus();
	assert.match(h.notices.at(-1) ?? "", /No reply observed/);
	for (const [tier, summary] of [
		["default", /Last reply: OpenAI reported Standard/],
		["ultrafast", /Last reply: OpenAI confirmed Ultrafast/],
		[undefined, /Last reply: OpenAI did not confirm Ultrafast/],
	] as const) {
		await h.requestPayload(rotatingSol, rotationPayload);
		await rotationReply("response.completed", tier);
		await h.runHandlers("message_end", { message: rotationMessage }, h.uiCtx(rotatingSol));
		await rotationStatus();
		assert.match(h.notices.at(-1) ?? "", summary);
		assert.equal(
			h.status.get("codex-fast"),
			"accent:ultrafast requested",
			"footer only reports the request",
		);
	}

	// Cache warming and unmatched terminal events cannot replace the last reply or arm a pause.
	const ctx = h.uiCtx(rotatingSol);
	const rejected = {
		...rotationMessage,
		stopReason: "error",
		errorMessage: "service_tier_not_allowed",
	};
	const terminal = {
		model: rotatingSol.id,
		provider: rotatingSol.provider,
		api: rotatingSol.api,
		data: { type: "response.completed", response: { service_tier: "default" } },
	};
	await h.requestPayload(rotatingSol, rotationPayload);
	await rotationReply("response.completed", "ultrafast");
	for (const kind of ["event", "payload", "idle"]) {
		const replay = { ...ctx, isIdle: () => kind === "idle" };
		const marker = kind === "event" ? { cacheWarm: true } : {};
		const payloadFlags = kind === "payload" ? { cacheWarm: true } : {};
		await h.runHandlers(
			"before_provider_request",
			{ ...marker, payload: { ...rotationPayload, ...payloadFlags } },
			replay,
		);
		await h.runHandlers(
			"provider_stream_event",
			{ ...terminal, ...marker, data: { ...terminal.data, ...payloadFlags } },
			replay,
		);
	}
	await h.runHandlers("message_end", { message: rotationMessage }, ctx);
	await h.requestPayload(rotatingSol, rotationPayload);
	await rotationReply("response.completed", "default");
	await h.runHandlers("agent_end", {}, ctx);
	await h.runHandlers(
		"before_provider_request",
		{ payload: rotationPayload },
		{ ...ctx, isIdle: () => true },
	);
	await rotationReply("response.completed", "default");
	await h.runHandlers("message_end", { message: rejected }, ctx);
	await rotationStatus();
	assert.match(h.notices.at(-1) ?? "", /Last reply: OpenAI confirmed Ultrafast/);
});

await test("gpt-6.3-astra supports Fast (priority) but not Ultrafast", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, rotatingSol } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const routes = [
		{ ...astra, id: "gpt-6.3-astra" },
		{ ...codexAstra, id: "gpt-6.3-astra" },
		{ ...rotatingSol, id: "gpt-6.3-astra" },
		{ ...astra, id: "gpt-6.3-astra", provider: "cloudflare-ai-gateway" },
	];
	await commandFor(h.commands, "fast").handler("on", h.uiCtx(routes[0], manager));
	for (const route of routes) {
		assert.equal(
			requireRecord(
				await h.requestPayload(route, { model: route.id }, manager),
				`priority payload for ${route.provider}/${route.id}`,
			)["service_tier"],
			"priority",
			`${route.provider}/${route.id} must receive priority under /fast on`,
		);
		await h.runHandlers("model_select", {}, h.uiCtx(route, manager));
		assert.equal(h.status.get("codex-fast"), "accent:priority enabled");
	}

	// Refusing /ultrafast on must leave state unchanged on gpt-6.3-astra.
	const before = readFileSync(h.statePath, "utf8");
	for (const route of routes) {
		await commandFor(h.commands, "ultrafast").handler("on", h.uiCtx(route, manager));
		assert.match(h.notices.at(-1) ?? "", /No mode was changed/);
		assert.equal(readFileSync(h.statePath, "utf8"), before);
	}

	// Even when shared Ultrafast is already enabled, gpt-6.3-astra must not send ultrafast or fall back to priority.
	await commandFor(h.commands, "ultrafast").handler("on", h.uiCtx(astra, manager));
	for (const route of routes) {
		assert.equal(
			await h.requestPayload(route, { model: route.id }, manager),
			undefined,
			`${route.provider}/${route.id} must not receive ultrafast`,
		);
		await h.runHandlers("model_select", {}, h.uiCtx(route, manager));
		assert.equal(h.status.get("codex-fast"), undefined);
	}
});
