import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	loadNativeModels,
	MODELS,
	SUPPORTED_GATEWAY_IDS,
	UNSUPPORTED_GATEWAY_IDS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { handlerFor, requireRecord } from "./support/test-harness.test-support.ts";

await test("Codex Ultrafast checks the current model after waiting to write shared settings", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra } = await loadNativeModels();
	const ctx = h.uiCtx(astra);
	let pending: Promise<void>;
	{
		using lock = new DatabaseSync(`${h.statePath}.lock`);
		lock.exec("BEGIN IMMEDIATE");
		pending = h.cmd("codex-fast", "ultrafast", ctx);
		await delay(50);
		ctx.model = MODELS.anthropicOpus;
	}
	await pending;
	assert.equal(existsSync(h.statePath), false);
	assert.match(h.notices.at(-1) ?? "", /Ultrafast requires.*No mode was changed/);
});

await test("OpenAI priority gates providers, gateway o-series models, and non-object payloads", async (t) => {
	const h = await useFastModeHarness(t);
	const { gatewayModel } = await loadNativeModels();

	for (const model of Object.values(MODELS)) {
		assert.equal(await h.requestPayload(model), undefined);
	}
	await h.cmd("codex-fast", "on", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests ON");
	for (const model of [MODELS.openai, MODELS.codex, MODELS.gatewayGpt]) {
		const fast = requireRecord(await h.requestPayload(model), "captured payload");
		assert.equal(fast["service_tier"], "priority");
		assert.equal(fast["model"], "m");
	}
	for (const untouched of [
		MODELS.anthropicOpus,
		MODELS.xai,
		MODELS.gatewayGrok,
		{
			provider: "cloudflare-ai-gateway",
			id: "workers-ai/@cf/openai/gpt-oss-120b",
			api: "openai-completions",
		},
	]) {
		assert.equal(await h.requestPayload(untouched), undefined);
	}

	for (const enabled of [false, true]) {
		await h.cmd("codex-fast", enabled ? "on" : "off", h.uiCtx(MODELS.openai));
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

	// Preserve the direct-provider gate, including o-series models excluded on gateway.
	for (const provider of ["openai", "openai-codex"] as const) {
		for (const id of ["o1", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini"]) {
			const model = {
				provider,
				id,
				api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
			};
			assert.equal(
				requireRecord(await h.requestPayload(model), "captured payload")["service_tier"],
				"priority",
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
		assert.equal(await h.requestPayload(MODELS.openai, payload), undefined);
	}

	await h.cmd("codex-fast", "off", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
	await h.cmd("fast", "", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests ON");
	await h.cmd("fast", "off", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
});

await test("xAI priority isolation, OpenAI command verbs, and state write failures", async (t) => {
	const h = await useFastModeHarness(t);
	const { gatewayModel } = await loadNativeModels();

	await h.cmd("xai-fast", "on", h.uiCtx(MODELS.xai));
	assert.equal(h.notices.at(-1), "xAI fast mode ON");
	for (const model of [MODELS.xai, MODELS.gatewayGrok]) {
		const fast = requireRecord(await h.requestPayload(model), "captured payload");
		assert.equal(fast["service_tier"], "priority");
		assert.equal(fast["model"], "m");
		const wrongWire = { ...model, api: "google-generative-ai" };
		assert.equal(await h.requestPayload(wrongWire), undefined);
		await handlerFor(h.handlers, "model_select")({}, h.uiCtx(wrongWire));
		assert.equal(h.status.get("xai-fast"), undefined);
	}
	assert.equal(await h.requestPayload(MODELS.openai), undefined);
	assert.equal(await h.requestPayload(MODELS.gatewayGpt), undefined);
	for (const id of SUPPORTED_GATEWAY_IDS) {
		assert.equal((await h.gatewayPriorityRequest(id))["service_tier"], undefined);
		await handlerFor(h.handlers, "model_select")({}, h.uiCtx(gatewayModel(id)));
		assert.equal(h.status.get("codex-fast"), undefined);
		assert.equal(h.status.get("xai-fast"), undefined);
	}
	await h.cmd("xai-fast", "off", h.uiCtx(MODELS.xai));

	await h.cmd("codex-fast", "toggle", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests ON");
	await h.cmd("codex-fast", "toggle", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
	await h.cmd("codex-fast", "status", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI shared: off; session: inherit; effective: off.");
	const codexState = readFileSync(h.statePath, "utf8");
	await h.cmd("codex-fast", "bogus", h.uiCtx(MODELS.openai));
	assert.equal(h.notices.at(-1), "Usage: /codex-fast [on|off|toggle|status|ultrafast]");
	assert.equal(readFileSync(h.statePath, "utf8"), codexState);

	renameSync(h.statePath, `${h.statePath}.saved`);
	mkdirSync(h.statePath);
	try {
		await assert.rejects(h.cmd("codex-fast", "on", h.uiCtx(MODELS.openai)), /EISDIR/);
		assert.equal(await h.requestPayload(MODELS.openai), undefined);
	} finally {
		rmSync(h.statePath, { recursive: true });
		renameSync(`${h.statePath}.saved`, h.statePath);
	}
});

await test("OpenAI Ultrafast wire serialization, rotation provider, model gates, and footer scoping", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, codexSol62, rotatedCodexSol62, rotatingSol } =
		await loadNativeModels();

	for (const enabled of [false, true]) {
		await h.cmd("codex-fast", enabled ? "on" : "off", h.uiCtx(rotatingSol));
		const payload = await h.openaiWireRequest({ ...rotatingSol, provider: "openai" }, rotatingSol);
		assert.equal(payload["service_tier"], enabled ? "priority" : undefined);
		assert.equal(payload["model"], "gpt-6.1-sol");
		assert.equal(h.status.get("codex-fast"), enabled ? "accent:priority enabled" : undefined);
	}

	writeFileSync(h.statePath, JSON.stringify({ enabled: true }));
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], "priority");
	const legacyState = readFileSync(h.statePath, "utf8");
	await h.cmd("codex-fast", "ultrafast", h.uiCtx(MODELS.openai));
	assert.equal(readFileSync(h.statePath, "utf8"), legacyState);
	assert.match(h.notices.at(-1) ?? "", /No mode was changed/);

	await h.cmd("codex-fast", "ultrafast", h.uiCtx(astra));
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
	await h.cmd("codex-fast", "", h.uiCtx(astra));
	assert.equal(readFileSync(h.statePath, "utf8"), selectedUltraState);

	const nativeUltrafast: readonly Model<Api>[] = [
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

	const unsupportedUltrafast: readonly Model<Api>[] = [
		{ ...astra, id: "gpt-5.6-sol" },
		{ ...astra, id: "gpt-6-astra-extra" },
		{ ...astra, id: "gpt-6.2-astra-extra" },
		{ ...astra, id: "gpt-6.2-sol-extra" },
		{ ...astra, api: "openai-completions" },
		{ ...astra, provider: "cloudflare-ai-gateway" },
		{ ...astra, id: "gpt-6.2-sol", provider: "cloudflare-ai-gateway" },
		{ ...astra, provider: "opencode" },
		codexAstra,
		codexSol62,
		{ ...rotatingSol, baseUrl: "https://proxy.invalid/v1" },
		{ ...astra, baseUrl: "https://eu.api.openai.com/v1" },
		{ ...astra, baseUrl: "https://proxy.invalid/v1" },
	];
	for (const model of unsupportedUltrafast) {
		assert.equal((await h.openaiWireRequest(model))["service_tier"], undefined);
		await h.runHandlers("model_select", {}, h.uiCtx(model));
		assert.equal(h.status.get("codex-fast"), undefined);
	}

	await h.cmd("ultrafast", "on", h.uiCtx(codexAstra));
	assert.match(h.notices.at(-1) ?? "", /No mode was changed/);
	assert.equal(readFileSync(h.statePath, "utf8"), selectedUltraState);
	await h.cmd("ultrafast", "status", h.uiCtx(astra));
	assert.match(h.notices.at(-1) ?? "", /No reply observed/);

	// Serialized payload model must match the selected model, even when both are Ultrafast-eligible.
	for (const [wireModel, selected] of [
		[{ ...astra, id: "gpt-5.6-sol" }, astra],
		[{ ...astra, id: "gpt-6.2-astra" }, astra],
		[
			{ ...astra, id: "gpt-6.2-sol" },
			{ ...astra, id: "gpt-6.2-astra" },
		],
	] as const) {
		assert.equal((await h.openaiWireRequest(wireModel, selected))["service_tier"], undefined);
	}
	for (const payload of [null, [], "raw", { model: "gpt-6-astra-extra" }]) {
		assert.equal(await h.requestPayload(astra, payload), undefined);
	}

	await h.cmd("fast", "", h.uiCtx(astra));
	assert.equal(h.notices.at(-1), "OpenAI ultrafast requests OFF");
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
	await h.cmd("fast", "", h.uiCtx(astra));
	assert.equal(
		(await h.openaiWireRequest(astra))["service_tier"],
		"priority",
		"/fast must never implicitly enable Ultrafast",
	);
	await h.cmd("codex-fast", "ultrafast", h.uiCtx(astra));
	await h.cmd("codex-fast", "on", h.uiCtx(astra));
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], "priority");

	for (const content of ['{"enabled":true,"tier":"unknown"}', "null", "{broken"]) {
		writeFileSync(h.statePath, content);
		assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
		await h.cmd("codex-fast", "status", h.uiCtx(astra));
		assert.equal(h.notices.at(-1), "OpenAI shared: off; session: inherit; effective: off.");
	}

	assert.equal(h.status.get("anthropic-fast"), undefined);
	await h.cmd("anthropic-fast", "on", h.uiCtx(MODELS.gatewayOpus));
	assert.equal(h.status.get("anthropic-fast"), "accent:fast");
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.copilotOpus));
	assert.equal(h.status.get("anthropic-fast"), undefined);
	await h.runHandlers("model_select", {}, h.uiCtx(MODELS.xai));
	assert.equal(h.status.get("codex-fast"), undefined);
	assert.equal(h.status.get("xai-fast"), undefined);
});

await test("OpenAI Ultrafast response tier observation and cache-warming isolation", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, rotatingSol } = await loadNativeModels();
	await h.cmd("codex-fast", "ultrafast", h.uiCtx(astra));
	await h.runHandlers("model_select", {}, h.uiCtx(rotatingSol));

	const rotationStatus = () => h.cmd("ultrafast", "status", h.uiCtx(rotatingSol));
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
		assert.equal(h.status.get("codex-fast"), "accent:ultrafast requested");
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
	const routes: readonly Model<Api>[] = [
		{ ...astra, id: "gpt-6.3-astra" },
		{ ...codexAstra, id: "gpt-6.3-astra" },
		{ ...rotatingSol, id: "gpt-6.3-astra" },
		{ ...astra, id: "gpt-6.3-astra", provider: "cloudflare-ai-gateway" },
	];
	await h.cmd("fast", "on", h.uiCtx(routes[0], manager));
	for (const route of routes) {
		assert.equal(
			requireRecord(await h.requestPayload(route, { model: route.id }, manager), "priority")[
				"service_tier"
			],
			"priority",
		);
		await h.runHandlers("model_select", {}, h.uiCtx(route, manager));
		assert.equal(h.status.get("codex-fast"), "accent:priority enabled");
	}
	const before = readFileSync(h.statePath, "utf8");
	for (const route of routes) {
		await h.cmd("ultrafast", "on", h.uiCtx(route, manager));
		assert.match(h.notices.at(-1) ?? "", /No mode was changed/);
		assert.equal(readFileSync(h.statePath, "utf8"), before);
	}
	await h.cmd("ultrafast", "on", h.uiCtx(astra, manager));
	for (const route of routes) {
		assert.equal(await h.requestPayload(route, { model: route.id }, manager), undefined);
		await h.runHandlers("model_select", {}, h.uiCtx(route, manager));
		assert.equal(h.status.get("codex-fast"), undefined);
	}
});
