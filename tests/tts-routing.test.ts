import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PI_TTS_CONFIG } from "../extensions/tts-config.ts";
import { playSpeech, resolveGoogleTtsRoute } from "../extensions/tts-speech.ts";
import { gate } from "./support/test-harness.test-support.ts";
import { fixture, gateway, google, root, viaGoogle } from "./support/tts-harness.test-support.ts";

const gatewayHeaders = {
	"cf-aig-authorization": "Bearer gateway-fixture",
	Authorization: null,
	"x-api-key": null,
};

function registry(
	models: ReturnType<ModelRegistry["getAll"]>,
	getApiKeyAndHeaders: ModelRegistry["getApiKeyAndHeaders"],
) {
	return { modelRegistry: { getAll: () => models, getApiKeyAndHeaders } };
}

await test("TTS playback cancelled before start does not read the catalog or credentials", async (t) => {
	const { ctx } = await fixture(t);
	const catalog = t.mock.method(ctx.modelRegistry, "getAll");
	const auth = t.mock.method(ctx.modelRegistry, "getApiKeyAndHeaders");
	const reason = new Error("playback stopped");
	await assert.rejects(
		playSpeech(["First"], {
			ctx,
			config: DEFAULT_PI_TTS_CONFIG,
			signal: AbortSignal.abort(reason),
			phase: () => assert.fail("playback started"),
		}),
		(error) => error === reason,
	);
	assert.equal(catalog.mock.callCount(), 0);
	assert.equal(auth.mock.callCount(), 0);
});

await test("TTS playback cancelled during credential lookup waits for it and skips fallback auth", async (t) => {
	const { ctx } = await fixture(t);
	for (const models of [
		[viaGoogle, gateway, google],
		[gateway, google],
	]) {
		const controller = new AbortController();
		const reason = new Error("playback stopped");
		const started = gate();
		const lookup = gate();
		const attempts: ReturnType<ModelRegistry["getAll"]> = [];
		ctx.modelRegistry.getAll = () => models;
		ctx.modelRegistry.getApiKeyAndHeaders = async (model) => {
			attempts.push(model);
			started.open();
			await lookup.promise;
			return { ok: false, error: "unavailable" };
		};
		const playback = playSpeech(["First"], {
			ctx,
			config: DEFAULT_PI_TTS_CONFIG,
			signal: controller.signal,
			phase: () => assert.fail("playback started"),
		});
		await started.promise;
		controller.abort(reason);
		const settledBeforeLookup = await Promise.race([
			playback.then(
				() => true,
				() => true,
			),
			setImmediate(false),
		]);
		lookup.open();
		await assert.rejects(playback, (error) => error === reason);
		assert.equal(settledBeforeLookup, false);
		assert.deepEqual(attempts, models.slice(0, 1));
	}
});

await test("Pi's native Cloudflare catalog supplies endpoint placeholders through resolved auth", async () => {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("cloudflare-ai-gateway", async () => ({
		type: "api_key",
		key: "test-only",
		env: { CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "gateway" },
	}));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const modelRegistry = new ModelRegistry(runtime);
	const route = await resolveGoogleTtsRoute({ modelRegistry }, { model: "audio" });
	assert.ok(route.ok);
	assert.equal(
		route.url,
		`${root}/google-ai-studio/v1beta/models/audio:streamGenerateContent?alt=sse`,
	);
	assert.equal(route.headers["cf-aig-authorization"], "Bearer test-only");
});

await test("TTS prefers a Google gateway model and respects case-insensitive header tombstones", async () => {
	const ctx = registry(
		[google, gateway, { ...viaGoogle, api: "other" }, viaGoogle],
		async (model) => {
			assert.equal(model, viaGoogle);
			return {
				ok: true,
				headers: { ...gatewayHeaders, "X-Goog-Api-Key": null },
				apiKey: "deleted",
			};
		},
	);
	assert.deepEqual(await resolveGoogleTtsRoute(ctx, { model: "audio/test" }), {
		ok: true,
		url: `${root}/google-ai-studio/v1beta/models/audio%2Ftest:streamGenerateContent?alt=sse`,
		headers: {
			"cf-aig-authorization": "Bearer gateway-fixture",
			"content-type": "application/json",
		},
	});
});

await test("Automatic routing skips unusable Google gateway models before trying Cloudflare and direct Google", async () => {
	const placeholder = {
		...viaGoogle,
		baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/gw/google-ai-studio",
	};
	const alternative = { ...viaGoogle, api: "other" };
	for (const available of [alternative, gateway, google]) {
		const attempts: string[] = [];
		const ctx = registry([google, gateway, alternative, viaGoogle, placeholder], async (model) => {
			attempts.push(model.baseUrl);
			if (model === placeholder) {
				return { ok: true, apiKey: "unresolved" };
			}
			if (model !== available) {
				return { ok: false, error: "unavailable" };
			}
			return model === gateway
				? { ok: true, headers: gatewayHeaders }
				: { ok: true, apiKey: "usable" };
		});
		const route = await resolveGoogleTtsRoute(ctx, { model: "speech" });
		assert.ok(route.ok);
		const ordered = [viaGoogle, placeholder, alternative, gateway, google];
		assert.deepEqual(
			attempts,
			ordered.slice(0, ordered.indexOf(available) + 1).map((model) => model.baseUrl),
		);
		const base = available === google ? google.baseUrl : `${root}/google-ai-studio`;
		assert.equal(route.url, `${base}/v1beta/models/speech:streamGenerateContent?alt=sse`);
	}
});

await test("Explicit TTS routing tries only Google credentials and never replaces the configured destination", async () => {
	const models = [viaGoogle, gateway, google];
	const config = { model: "speech", baseUrl: "https://override.example/v1" };
	const ctx = registry(models, async (model) => {
		assert.equal(model.provider, "google");
		return model === google
			? { ok: true, apiKey: "direct", baseUrl: "https://auth.example" }
			: { ok: false, error: "missing" };
	});
	const route = await resolveGoogleTtsRoute(ctx, config);
	assert.ok(route.ok);
	assert.equal(
		route.url,
		"https://override.example/v1/models/speech:streamGenerateContent?alt=sse",
	);
	const unavailable = registry(models, async (model) => {
		assert.equal(model.provider, "google");
		return { ok: false, error: "missing" };
	});
	assert.equal((await resolveGoogleTtsRoute(unavailable, config)).ok, false);
});

await test("Gateway BYOK fallback requires valid auth; explicit route overrides registry auth and model URLs", async () => {
	const ctx = registry([google, gateway], async (model) =>
		model === gateway
			? { ok: true, headers: gatewayHeaders }
			: { ok: true, apiKey: "fixture", baseUrl: "https://auth.example/v1" },
	);
	const fallback = await resolveGoogleTtsRoute(ctx, { model: "m" });
	assert.ok(fallback.ok);
	assert.equal(
		fallback.url,
		`${root}/google-ai-studio/v1beta/models/m:streamGenerateContent?alt=sse`,
	);
	assert.equal(fallback.headers["cf-aig-authorization"], "Bearer gateway-fixture");
	const override = await resolveGoogleTtsRoute(ctx, {
		model: "m",
		baseUrl: "https://custom.example/beta///",
	});
	assert.ok(override.ok);
	assert.equal(override.url, "https://custom.example/beta/models/m:streamGenerateContent?alt=sse");
	assert.equal(override.headers["x-goog-api-key"], "fixture");
	const authorized = await resolveGoogleTtsRoute(
		registry([google], ctx.modelRegistry.getApiKeyAndHeaders),
		{ model: "m" },
	);
	assert.ok(authorized.ok);
	assert.equal(authorized.url, "https://auth.example/v1/models/m:streamGenerateContent?alt=sse");
	const direct = await resolveGoogleTtsRoute(
		registry([gateway, google], async (model) =>
			model === google
				? { ok: true, apiKey: "discard", headers: { "X-Goog-Api-Key": "kept" } }
				: { ok: false, error: "missing" },
		),
		{ model: "m" },
	);
	assert.ok(direct.ok);
	assert.equal(direct.url, `${google.baseUrl}/v1beta/models/m:streamGenerateContent?alt=sse`);
	assert.equal(direct.headers["x-goog-api-key"], "kept");
	for (const models of [[], [google], [gateway]]) {
		const missing = registry(models, async () => ({
			ok: true,
			headers: { "x-goog-api-key": null },
			apiKey: "deleted",
		}));
		assert.deepEqual(await resolveGoogleTtsRoute(missing, { model: "m" }), {
			ok: false,
			error:
				"No Google or Cloudflare AI Gateway credentials configured. Configure Google or Cloudflare AI Gateway credentials in Pi.",
		});
	}
});

await test("Unresolved Cloudflare gateway placeholders return a distinct actionable error", async () => {
	const placeholder = {
		...viaGoogle,
		baseUrl:
			"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/google-ai-studio",
	};
	const ctx = registry([placeholder], async () => ({ ok: true, apiKey: "unresolved" }));
	const route = await resolveGoogleTtsRoute(ctx, { model: "speech" });
	if (route.ok) {
		assert.fail("expected unresolved gateway error");
	}
	assert.match(route.error, /\{CLOUDFLARE_ACCOUNT_ID\}/);
	assert.match(route.error, /\{CLOUDFLARE_GATEWAY_ID\}/);
	assert.doesNotMatch(route.error, /No Google or Cloudflare AI Gateway credentials/);
});
