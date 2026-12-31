import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
	FAST_MODE_EXT_PATH,
	GATEWAY_GOOGLE,
	GOOGLE_CARBON,
	GOOGLE_NEON,
	INTERACTION_PAYLOAD,
	loadNativeModels,
	MODELS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, soleExtension } from "./support/test-harness.test-support.ts";

await test("Google Generative AI and Interactions tiers serialize over native SDK, persist shared state, and scope strictly to google provider", async (t) => {
	const h = await useFastModeHarness(t);

	assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);
	assert.equal(await h.requestPayload(GOOGLE_NEON, INTERACTION_PAYLOAD), undefined);
	await commandFor(h.commands, "google-tier").handler("", h.uiCtx(GATEWAY_GOOGLE));
	assert.match(h.notices.at(-1) ?? "", /Google shared requests: standard/);
	assert.equal(fs.existsSync(h.googleStatePath), false, "status must not opt in or create state");
	for (const tier of ["priority", "flex", "standard"]) {
		await commandFor(h.commands, "google-tier").handler(tier, h.uiCtx(GATEWAY_GOOGLE));
		assert.deepEqual(JSON.parse(readFileSync(h.googleStatePath, "utf8")), { tier });
		for (const model of [GOOGLE_CARBON, GATEWAY_GOOGLE]) {
			const payload = await h.googleWireRequest(model);
			assert.equal(payload["serviceTier"], tier, "the SDK must serialize the chosen Google tier");
			assert.equal(payload["service_tier"], undefined, "Google must not receive OpenAI fields");
			assert.deepEqual(payload["contents"], [{ parts: [{ text: "test" }], role: "user" }]);
		}
		const expectedFooter = tier === "standard" ? undefined : `accent:Google ${tier}`;
		assert.equal(h.status.get("google-tier"), expectedFooter);
		assert.deepEqual(
			await h.requestPayload(GOOGLE_NEON, INTERACTION_PAYLOAD),
			{ ...INTERACTION_PAYLOAD, service_tier: tier },
			"Interactions must send the selected tier as a top-level service_tier field",
		);
		await h.runHandlers("model_select", {}, h.uiCtx(GOOGLE_NEON));
		assert.equal(h.status.get("google-tier"), expectedFooter);
		await commandFor(h.commands, "google-tier").handler("status", h.uiCtx(GOOGLE_NEON));
		assert.equal(h.notices.at(-1)?.startsWith(`Google shared requests: ${tier}.`), true);
		const saved = readFileSync(h.googleStatePath, "utf8");
		for (const args of ["", "status", "batch", "priority flex", "on", "flex --session"]) {
			await commandFor(h.commands, "google-tier").handler(args, h.uiCtx(GATEWAY_GOOGLE));
			assert.equal(readFileSync(h.googleStatePath, "utf8"), saved);
		}
	}

	await commandFor(h.commands, "google-tier").handler("flex", h.uiCtx(GATEWAY_GOOGLE));
	for (const model of [
		MODELS.openai,
		{ ...GOOGLE_CARBON, provider: "google-vertex", api: "google-vertex" },
		{ ...GOOGLE_CARBON, provider: "custom-google-proxy" },
	]) {
		assert.equal(await h.requestPayload(model, { model: GOOGLE_CARBON.id, config: {} }), undefined);
		await h.runHandlers("model_select", {}, h.uiCtx(model));
		assert.equal(h.status.get("google-tier"), undefined);
	}
	assert.equal(
		await h.requestPayload(
			{ ...GOOGLE_NEON, provider: "custom-google-proxy" },
			INTERACTION_PAYLOAD,
		),
		undefined,
		"Interactions tier requests must stay scoped to the google provider",
	);
	await h.runHandlers("model_select", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(h.status.get("google-tier"), "accent:Google flex");
	await commandFor(h.commands, "google-tier").handler("status", h.uiCtx(MODELS.openai));
	assert.match(h.notices.at(-1) ?? "", /inactive on this model/);
	const anotherFactory = await discoverAndLoadExtensions(
		[FAST_MODE_EXT_PATH],
		h.agentDir,
		h.agentDir,
	);
	assert.deepEqual(anotherFactory.errors, []);
	await commandFor(soleExtension(anotherFactory).commands, "google-tier").handler(
		"status",
		h.uiCtx(GATEWAY_GOOGLE),
	);
	assert.match(h.notices.at(-1) ?? "", /Google shared requests: flex/);
	writeFileSync(h.googleStatePath, JSON.stringify({ tier: "priority" }));
	assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], "priority");
	for (const content of ['{"tier":"batch"}', "null", "{broken"]) {
		writeFileSync(h.googleStatePath, content);
		assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);
	}
	rmSync(h.googleStatePath);
	mkdirSync(h.googleStatePath);
	try {
		await assert.rejects(
			commandFor(h.commands, "google-tier").handler("priority", h.uiCtx(GATEWAY_GOOGLE)),
			/EISDIR/,
		);
		assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);
	} finally {
		rmSync(h.googleStatePath, { recursive: true });
	}
});

await test("Gemini 4 serializes Flex and Priority using the host's native Google route", async (t) => {
	const { googleInteractions, googleProviderModels } = await loadNativeModels();
	const h = await useFastModeHarness(t);
	const catalogModels = googleProviderModels();
	for (const id of [
		"gemini-4-neon",
		"gemini-4-carbon",
		"gemini-4-hydrogen",
		"gemini-4-argon",
	] as const) {
		const model = catalogModels.find((entry) => entry.id === id);
		assert.ok(model, `expected ${id} in googleProvider().getModels()`);
		const interactions = googleInteractions !== undefined;
		assert.equal(model.api, interactions ? "google-interactions" : "google-generative-ai");
		for (const tier of ["flex", "priority"]) {
			await commandFor(h.commands, "google-tier").handler(tier, h.uiCtx(model));
			const payload = await h.googleWireRequest(model, googleInteractions);
			if (interactions) {
				assert.equal(payload["model"], model.id);
			} else {
				assert.deepEqual(payload["contents"], [{ parts: [{ text: "test" }], role: "user" }]);
			}
			assert.equal(payload["service_tier"], interactions ? tier : undefined);
			assert.equal(payload["serviceTier"], interactions ? undefined : tier);
			assert.equal(payload["config"], undefined);
		}
	}
});
