import assert from "node:assert/strict";
import fs, { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	loadNativeModels,
	realReadFileSync,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, handlerFor, requireRecord } from "./support/test-harness.test-support.ts";

await test("Anthropic fast defaults off, caches missing state, and recovers from transient EMFILE reads", async (t) => {
	const h = await useFastModeHarness(t);
	const { result: offOpus, reads: defaultOffReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(
		defaultOffReads,
		1,
		"an eligible request reads the missing toggle once and defaults off",
	);
	assert.equal(offOpus.payload?.["speed"], undefined);
	assert.deepEqual(offOpus.beta, ["pi-existing-beta"], "no fast beta while disabled");
	const { reads: cachedOffReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(cachedOffReads, 0, "unchanged missing toggle state stays cached");

	const { openAIMode } = await import("../extensions/fast-mode-policy.ts");
	const openaiStatePath = join(h.agentDir, "openai-codex-fast.json");
	const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "readFileSync");
	assert.ok(originalDescriptor);
	writeFileSync(openaiStatePath, JSON.stringify({ enabled: true, tier: "priority" }));
	Object.defineProperty(fs, "readFileSync", {
		configurable: true,
		enumerable: originalDescriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			if (path === openaiStatePath) {
				throw Object.assign(new Error("Too many open files"), { code: "EMFILE" });
			}
			const result: unknown = Reflect.apply(realReadFileSync, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	try {
		assert.equal(openAIMode(), "off", "a transient read failure falls back off without caching");
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
		assert.equal(openAIMode(), "priority", "EMFILE recovery observes the toggle immediately");
	} finally {
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
		rmSync(openaiStatePath, { force: true });
		assert.equal(openAIMode(), "off", "removing the toggle falls back off");
	}
});

await test("Anthropic effort models preserve reasoning display and skip ineligible Sonnet toggle reads", async (t) => {
	const h = await useFastModeHarness(t);
	const { nativeSonnet, gatewaySonnet, nativeOpus55, gatewayFable } = await loadNativeModels();
	const effortModels: Model<Api>[] = [nativeOpus55, gatewayFable];
	for (const enabled of [false, true]) {
		writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled }));
		// Hidden thinking changes presentation, not the effort requested by a Pi session.
		for (const model of effortModels) {
			for (const reasoning of ["medium", "xhigh"]) {
				const { payload } = await h.fastRequest(
					model.provider,
					model.id,
					"pi-existing-beta",
					{ reasoning, thinkingDisplay: "omitted" },
					model,
				);
				assert.ok(payload);
				if (process.env["PI_COMPAT_HOST"] === "fork") {
					assert.equal(requireRecord(payload["thinking"], "thinking")["display"], "omitted");
				}
				// The host catalog decides whether effort is per-message or top-level.
				let config = payload["output_config"];
				if (requireRecord(model.compat, "Claude compat")["supportsMidConvoEffort"] === true) {
					assert.ok(Array.isArray(payload["messages"]));
					const marker = requireRecord(payload["messages"].at(-1), "effort marker");
					assert.equal(marker["role"], "system");
					config = marker["output_config"];
				}
				assert.equal(
					requireRecord(config, "output_config")["effort"],
					reasoning,
					`${model.provider}/${model.id}, fast=${enabled}`,
				);
			}
		}
		for (const model of [nativeSonnet, gatewaySonnet]) {
			const { result, reads } = await h.countToggleReads(() =>
				h.fastRequest(
					model.provider,
					model.id,
					"pi-existing-beta",
					{},
					{ ...model, headers: { "anthropic-beta": "pi-existing-beta" } },
				),
			);
			assert.equal(reads, 0, "ineligible native Sonnet requests must not read the toggle");
			assert.equal(result.payload?.["speed"], undefined);
			assert.deepEqual(result.beta, ["pi-existing-beta"]);
		}
	}
});

await test("Anthropic fast enables wire speed and beta header, respects tombstones, and preserves reasoned payload", async (t) => {
	const h = await useFastModeHarness(t);
	const { nativeOpus } = await loadNativeModels();
	const anthropicOpusCtx = h.uiCtx({
		provider: "anthropic",
		id: "claude-opus-5",
		api: "anthropic-messages",
	});

	const reasonedNoTools = await h.fastRequest(
		"anthropic",
		nativeOpus.id,
		"pi-existing-beta",
		{ reasoning: "high", toolChoice: "none" },
		nativeOpus,
	);
	assert.deepEqual(
		reasonedNoTools.payload?.["thinking"],
		{ type: "adaptive", display: "summarized" },
		"toolChoice must not suppress reasoning",
	);
	const ordinaryConfig = reasonedNoTools.payload["output_config"];
	assert.equal(
		typeof ordinaryConfig === "object" && ordinaryConfig !== null && "effort" in ordinaryConfig
			? ordinaryConfig.effort
			: undefined,
		"high",
	);
	assert.deepEqual(reasonedNoTools.payload["tool_choice"], { type: "none" });

	await commandFor(h.commands, "anthropic-fast").handler("on", anthropicOpusCtx);
	assert.equal(
		requireRecord(JSON.parse(readFileSync(h.anthropicStatePath, "utf8")), "anthropic-fast state")[
			"enabled"
		],
		true,
	);
	assert.equal(h.notices.at(-1), "Anthropic fast mode ON");

	const tombstoneModel = { ...nativeOpus };
	// Pi model headers may carry null tombstones at runtime even though the catalog type is string-only.
	Object.assign(tombstoneModel, { headers: { "Anthropic-Beta": null } });
	const tombstoned = await h.fastRequest(
		"anthropic",
		"claude-opus-5",
		"pi-existing-beta",
		{},
		tombstoneModel,
	);
	assert.equal(
		tombstoned.payload?.["speed"],
		undefined,
		"an explicit case-insensitive anthropic-beta tombstone disables fast mode",
	);
	assert.equal(
		tombstoned.beta.includes("fast-mode-2026-02-01"),
		false,
		"a tombstoned beta header must not receive the fast beta marker",
	);
	const optionTombstoned = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		headers: { "anthropic-beta": null },
	});
	assert.equal(
		optionTombstoned.payload?.["speed"],
		undefined,
		"an options tombstone overrides a model anthropic-beta string and suppresses fast mode",
	);
	assert.equal(
		optionTombstoned.beta.includes("fast-mode-2026-02-01"),
		false,
		"an options tombstone must not receive the fast beta marker",
	);
	const optionOverridden = await h.fastRequest(
		"anthropic",
		"claude-opus-5",
		"pi-existing-beta",
		{ headers: { "Anthropic-Beta": "pi-existing-beta" } },
		tombstoneModel,
	);
	assert.equal(
		optionOverridden.payload?.["speed"],
		"fast",
		"a later options anthropic-beta string overrides a model null tombstone",
	);
	assert.ok(
		optionOverridden.beta.includes("fast-mode-2026-02-01"),
		"an overridden model tombstone must allow the fast beta marker",
	);

	const fastReasoned = await h.fastRequest(
		"anthropic",
		nativeOpus.id,
		"pi-existing-beta",
		{ reasoning: "high", toolChoice: "none" },
		nativeOpus,
	);
	const ordinaryReasoned = reasonedNoTools.payload;
	assert.deepEqual(
		fastReasoned.payload,
		Object.assign({}, ordinaryReasoned, { speed: "fast" }),
		"fast must preserve the ordinary native payload except speed",
	);
	const fastConfig = fastReasoned.payload["output_config"];
	assert.equal(
		typeof fastConfig === "object" && fastConfig !== null && "effort" in fastConfig
			? fastConfig.effort
			: undefined,
		"high",
	);
	assert.deepEqual(fastReasoned.payload["tool_choice"], { type: "none" });
});

await test("Anthropic fast caches snapshots across routes, isolates prebuilt clients, and snapshots toggle mid-request", async (t) => {
	const h = await useFastModeHarness(t);
	const anthropicOpusCtx = h.uiCtx({
		provider: "anthropic",
		id: "claude-opus-5",
		api: "anthropic-messages",
	});
	await commandFor(h.commands, "anthropic-fast").handler("on", anthropicOpusCtx);
	const { result: initialFast, reads: initialReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(initialReads, 1, "first eligible request after toggle-on reads the state once");
	assert.equal(initialFast.payload?.["speed"], "fast");
	// Direct route and gateway route get identical fast treatment.
	// Unchanged shared toggle files reuse their cached snapshot.
	for (const provider of ["anthropic", "cloudflare-ai-gateway"]) {
		for (const id of ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"]) {
			const { result: fast, reads } = await h.countToggleReads(() => h.fastRequest(provider, id));
			assert.equal(reads, 0, "unchanged toggle state must stay cached across requests");
			assert.equal(fast.payload?.["speed"], "fast", `${provider}/${id} must request fast mode`);
			assert.deepEqual(
				fast.beta,
				["pi-existing-beta", "fast-mode-2026-02-01"],
				`${provider}/${id} must append the beta without dropping Pi's own markers`,
			);
		}
	}
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	const { result: reloadedFast, reads: reloadedReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(reloadedReads, 1, "external toggle edit reloads one current snapshot");
	assert.equal(reloadedFast.payload?.["speed"], "fast");
	const { reads: recachedReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(recachedReads, 0, "unchanged toggle snapshot stays cached after reload");
	const preBeta = await h.fastRequest(
		"anthropic",
		"claude-opus-5",
		"pi-existing-beta,fast-mode-2026-02-01",
	);
	assert.deepEqual(preBeta.beta, ["pi-existing-beta", "fast-mode-2026-02-01"], "no duplicate beta");
	const { result: unsupported, reads: unsupportedReads } = await h.countToggleReads(() =>
		h.fastRequest("cloudflare-ai-gateway", "claude-fable-5"),
	);
	assert.equal(unsupportedReads, 0, "ineligible gateway requests must not read the toggle");
	assert.equal(unsupported.payload?.["speed"], undefined);
	assert.deepEqual(
		unsupported.beta,
		["pi-existing-beta"],
		"no fast beta on models fast mode ignores",
	);

	// The selected Pi host owns this SDK; it need not be hoisted into the kit.
	const apiRequire = createRequire(import.meta.resolve("@earendil-works/pi-ai/compat"));
	/** The host-selected Anthropic SDK constructor surface this regression uses. */
	type AnthropicCtor = new (options: {
		apiKey: string;
		fetch: (input: unknown, init: { body?: unknown } | undefined) => Promise<never>;
	}) => unknown;
	const isAnthropicCtor = (module: unknown): module is { default: AnthropicCtor } =>
		typeof module === "object" &&
		module !== null &&
		"default" in module &&
		typeof module.default === "function";
	const anthropicModule: unknown = await import(
		pathToFileURL(apiRequire.resolve("@anthropic-ai/sdk")).href
	);
	if (!isAnthropicCtor(anthropicModule)) {
		throw new Error("host Anthropic SDK did not expose a constructor");
	}
	const { default: Anthropic } = anthropicModule;
	let clientPayload: Record<string, unknown> | undefined;
	const { result: prebuilt, reads: clientReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
			client: new Anthropic({
				apiKey: "test",
				fetch: async (_input: unknown, init: { body?: unknown } | undefined) => {
					const raw = init?.body;
					if (typeof raw === "string") {
						const parsed: unknown = JSON.parse(raw);
						clientPayload = requireRecord(parsed, "client payload");
					}
					throw new Error("prebuilt client used");
				},
			}),
		}),
	);
	assert.equal(clientReads, 0, "a supplied client must not read the toggle");
	assert.equal(prebuilt.payload, undefined, "a prebuilt client bypasses the wrapped fetch");
	assert.ok(clientPayload, "the supplied client must actually receive the request");
	assert.equal(
		clientPayload["speed"],
		undefined,
		"never request fast mode when the beta header cannot be attached",
	);

	await commandFor(h.commands, "anthropic-fast").handler("off", anthropicOpusCtx);
	assert.equal(h.notices.at(-1), "Anthropic fast mode OFF");
	const { result: freshOff, reads: freshOffReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(
		freshOffReads,
		1,
		"the next eligible request must read current off state, not cache on",
	);
	assert.equal(freshOff.payload?.["speed"], undefined);
	assert.deepEqual(freshOff.beta, ["pi-existing-beta"]);

	// A toggle changed by the caller's payload hook only affects the next request.
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	const { result: snapshot, reads: snapshotReads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
			onPayload: () => {
				writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: false }));
			},
		}),
	);
	assert.equal(snapshotReads, 1);
	assert.equal(snapshot.payload?.["speed"], "fast");
	assert.deepEqual(snapshot.beta, ["pi-existing-beta", "fast-mode-2026-02-01"]);
	assert.equal((await h.fastRequest("anthropic", "claude-opus-5")).payload?.["speed"], undefined);
});

await test("shared options alone preserve streamSimple defaults; full-only options keep native control", async (t) => {
	const h = await useFastModeHarness(t);
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	for (const options of [
		{ toolChoice: "auto" },
		{ toolChoice: "none" },
		{ thinkingDisplay: "omitted" },
	]) {
		const simple = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", options);
		assert.deepEqual(simple.payload?.["thinking"], { type: "disabled" });
		if (options.toolChoice !== undefined) {
			assert.deepEqual(simple.payload["tool_choice"], { type: options.toolChoice });
		}
		assert.equal(simple.payload["speed"], "fast");
		assert.ok(simple.beta.includes("fast-mode-2026-02-01"));
	}
	const full = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		thinkingEnabled: true,
		thinkingBudgetTokens: 1024,
	});
	assert.equal(requireRecord(full.payload?.["thinking"], "thinking")["type"], "enabled");
});

await test("custom Anthropic models on another wire API stay on that API at standard speed", async (t) => {
	const h = await useFastModeHarness(t);
	const { nativeOpus } = await loadNativeModels();
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	const model = { ...nativeOpus, api: "openai-completions" };
	await handlerFor(h.handlers, "model_select")({}, h.uiCtx(model));
	assert.equal(h.status.get("anthropic-fast"), undefined);
	const result = await h.fastRequest(model.provider, model.id, "pi-existing-beta", {}, model);
	assert.equal(result.payload?.["speed"], undefined);
	assert.equal(result.beta.includes("fast-mode-2026-02-01"), false);
	assert.equal(result.payload?.["model"], model.id);
});
