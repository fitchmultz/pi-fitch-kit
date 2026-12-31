import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import fastMode from "../extensions/fast-mode.ts";
import {
	GATEWAY_GOOGLE,
	GOOGLE_CARBON,
	GOOGLE_NEON,
	INTERACTION_PAYLOAD,
	loadNativeModels,
	MODELS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, loadFactory, soleExtension } from "./support/test-harness.test-support.ts";

await test("Google Generative AI and Interactions tiers serialize over native SDK, persist shared state, and scope strictly to google", async (t) => {
	const h = await useFastModeHarness(t);

	assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);
	assert.equal(await h.requestPayload(GOOGLE_NEON, INTERACTION_PAYLOAD), undefined);
	await h.cmd("google-tier", "", h.uiCtx(GATEWAY_GOOGLE));
	assert.match(h.notices.at(-1) ?? "", /Google shared requests: standard/);
	assert.equal(existsSync(h.googleStatePath), false, "status must not opt in or create state");

	for (const tier of ["priority", "flex", "standard"]) {
		await h.cmd("google-tier", tier, h.uiCtx(GATEWAY_GOOGLE));
		assert.deepEqual(JSON.parse(readFileSync(h.googleStatePath, "utf8")), { tier });
		for (const model of [GOOGLE_CARBON, GATEWAY_GOOGLE]) {
			const payload = await h.googleWireRequest(model);
			assert.equal(payload["serviceTier"], tier);
			assert.equal(payload["service_tier"], undefined);
			assert.deepEqual(payload["contents"], [{ parts: [{ text: "test" }], role: "user" }]);
		}
		const expectedFooter = tier === "standard" ? undefined : `accent:Google ${tier}`;
		assert.equal(h.status.get("google-tier"), expectedFooter);
		assert.deepEqual(await h.requestPayload(GOOGLE_NEON, INTERACTION_PAYLOAD), {
			...INTERACTION_PAYLOAD,
			service_tier: tier,
		});
		await h.runHandlers("model_select", {}, h.uiCtx(GOOGLE_NEON));
		assert.equal(h.status.get("google-tier"), expectedFooter);
		await h.cmd("google-tier", "status", h.uiCtx(GOOGLE_NEON));
		assert.equal(h.notices.at(-1)?.startsWith(`Google shared requests: ${tier}.`), true);
	}

	await h.cmd("google-tier", "flex", h.uiCtx(GATEWAY_GOOGLE));
	const saved = readFileSync(h.googleStatePath, "utf8");
	for (const args of ["", "status", "batch", "priority flex", "on", "flex --session"]) {
		await h.cmd("google-tier", args, h.uiCtx(GATEWAY_GOOGLE));
		assert.equal(readFileSync(h.googleStatePath, "utf8"), saved);
	}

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
	);
	await h.runHandlers("model_select", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(h.status.get("google-tier"), "accent:Google flex");
	await h.cmd("google-tier", "status", h.uiCtx(MODELS.openai));
	assert.match(h.notices.at(-1) ?? "", /inactive on this model/);

	const anotherFactory = await loadFactory(h.agentDir, fastMode);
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
		await assert.rejects(h.cmd("google-tier", "priority", h.uiCtx(GATEWAY_GOOGLE)), /EISDIR/);
		assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);
	} finally {
		rmSync(h.googleStatePath, { recursive: true });
	}
});

await test("Gemini 4 serializes Flex and Priority using the host's native Google route", async (t) => {
	const { googleInteractions, googleProviderModels } = await loadNativeModels();
	const h = await useFastModeHarness(t);
	const catalogModels = googleProviderModels();
	const interactions = googleInteractions !== undefined;
	for (const id of [
		"gemini-4-neon",
		"gemini-4-carbon",
		"gemini-4-hydrogen",
		"gemini-4-argon",
	] as const) {
		const model = catalogModels.find((entry) => entry.id === id);
		assert.ok(model, `expected ${id} in googleProvider().getModels()`);
		assert.equal(model.api, interactions ? "google-interactions" : "google-generative-ai");
		for (const tier of ["flex", "priority"]) {
			await h.cmd("google-tier", tier, h.uiCtx(model));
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
