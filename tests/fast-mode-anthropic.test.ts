import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { ANTHROPIC_FAST_BETA } from "../extensions/fast-mode-payload.ts";
import { fastStream } from "../extensions/fast-mode-policy.ts";
import {
	anthropicSseResponse,
	GATEWAY_PLACEHOLDER_URL,
	loadNativeModels,
	MODELS,
	spyToggleReads,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { handlerFor, requireRecord } from "./support/test-harness.test-support.ts";

await test("Anthropic fast defaults off and caches missing toggle state", async (t) => {
	const h = await useFastModeHarness(t);
	const toggleReads = spyToggleReads(t);
	const { result: offOpus, reads: firstReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() => h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(firstReads, 1);
	assert.equal(offOpus.payload?.["speed"], undefined);
	assert.deepEqual(offOpus.beta, ["pi-existing-beta"]);
	const { reads: cachedReads } = await toggleReads.countFor(h.anthropicStatePath, () =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(cachedReads, 0);
});

await test("Anthropic effort models preserve reasoning display and skip ineligible Sonnet toggle reads", async (t) => {
	const h = await useFastModeHarness(t);
	const toggleReads = spyToggleReads(t);
	const { nativeSonnet, gatewaySonnet, nativeOpus55, gatewayFable } = await loadNativeModels();
	const effortModels: Model<Api>[] = [nativeOpus55, gatewayFable];
	for (const enabled of [false, true]) {
		writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled }));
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
			const { result, reads } = await toggleReads.countFor(h.anthropicStatePath, () =>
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

	const reasonedNoTools = await h.fastRequest(
		"anthropic",
		nativeOpus.id,
		"pi-existing-beta",
		{ reasoning: "high", toolChoice: "none" },
		nativeOpus,
	);
	assert.deepEqual(reasonedNoTools.payload?.["thinking"], {
		type: "adaptive",
		display: "summarized",
	});
	assert.equal(
		requireRecord(reasonedNoTools.payload["output_config"], "output_config")["effort"],
		"high",
	);
	assert.deepEqual(reasonedNoTools.payload["tool_choice"], { type: "none" });

	await h.cmd("anthropic-fast", "on", h.uiCtx(MODELS.anthropicOpus));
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
	for (const [label, extraOptions, modelOverride, expectFast] of [
		["case-insensitive model tombstone disables fast", {}, tombstoneModel, false],
		[
			"options tombstone overrides model string",
			{ headers: { "anthropic-beta": null } },
			undefined,
			false,
		],
		[
			"options string overrides model null tombstone",
			{ headers: { "Anthropic-Beta": "pi-existing-beta" } },
			tombstoneModel,
			true,
		],
	] as const) {
		const res = await h.fastRequest(
			"anthropic",
			"claude-opus-5",
			"pi-existing-beta",
			extraOptions,
			modelOverride,
		);
		assert.equal(res.payload?.["speed"], expectFast ? "fast" : undefined, label);
		assert.equal(res.beta.includes(ANTHROPIC_FAST_BETA), expectFast, label);
	}

	const fastReasoned = await h.fastRequest(
		"anthropic",
		nativeOpus.id,
		"pi-existing-beta",
		{ reasoning: "high", toolChoice: "none" },
		nativeOpus,
	);
	assert.deepEqual(
		fastReasoned.payload,
		Object.assign({}, reasonedNoTools.payload, { speed: "fast" }),
		"fast must preserve the ordinary native payload except speed",
	);
});

await test("Anthropic fast caches snapshots across routes, isolates prebuilt clients, and snapshots toggle mid-request", async (t) => {
	const h = await useFastModeHarness(t);
	const toggleReads = spyToggleReads(t);
	const anthropicOpusCtx = h.uiCtx(MODELS.anthropicOpus);
	await h.cmd("anthropic-fast", "on", anthropicOpusCtx);
	const { result: initialFast, reads: initialReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() => h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(initialReads, 1);
	assert.equal(initialFast.payload?.["speed"], "fast");

	for (const provider of ["anthropic", "cloudflare-ai-gateway"]) {
		for (const id of ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"]) {
			const { result: fast, reads } = await toggleReads.countFor(h.anthropicStatePath, () =>
				h.fastRequest(provider, id),
			);
			assert.equal(reads, 0, "unchanged toggle state must stay cached across requests");
			assert.equal(fast.payload?.["speed"], "fast", `${provider}/${id} must request fast mode`);
			assert.deepEqual(fast.beta, ["pi-existing-beta", ANTHROPIC_FAST_BETA]);
		}
	}

	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	assert.equal(
		(
			await toggleReads.countFor(h.anthropicStatePath, () =>
				h.fastRequest("anthropic", "claude-opus-5"),
			)
		).reads,
		1,
	);
	assert.equal(
		(
			await toggleReads.countFor(h.anthropicStatePath, () =>
				h.fastRequest("anthropic", "claude-opus-5"),
			)
		).reads,
		0,
	);

	const preBeta = await h.fastRequest(
		"anthropic",
		"claude-opus-5",
		`pi-existing-beta,${ANTHROPIC_FAST_BETA}`,
	);
	assert.deepEqual(preBeta.beta, ["pi-existing-beta", ANTHROPIC_FAST_BETA], "no duplicate beta");

	const { result: unsupported, reads: unsupportedReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() => h.fastRequest("cloudflare-ai-gateway", "claude-fable-5"),
	);
	assert.equal(unsupportedReads, 0);
	assert.equal(unsupported.payload?.["speed"], undefined);
	assert.deepEqual(unsupported.beta, ["pi-existing-beta"]);

	// The selected Pi host owns this SDK; it need not be hoisted into the kit.
	const apiRequire = createRequire(import.meta.resolve("@earendil-works/pi-ai/compat"));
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
	const { result: prebuilt, reads: clientReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() =>
			h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
				client: new Anthropic({
					apiKey: "test",
					fetch: async (_input: unknown, init: { body?: unknown } | undefined) => {
						if (typeof init?.body === "string") {
							clientPayload = requireRecord(JSON.parse(init.body), "client payload");
						}
						throw new Error("prebuilt client used");
					},
				}),
			}),
	);
	assert.equal(clientReads, 0);
	assert.equal(prebuilt.payload, undefined);
	assert.ok(clientPayload, "the supplied client must receive the request");
	assert.equal(
		clientPayload["speed"],
		undefined,
		"never request fast mode when the beta header cannot be attached",
	);

	await h.cmd("anthropic-fast", "off", anthropicOpusCtx);
	assert.equal(h.notices.at(-1), "Anthropic fast mode OFF");
	const { result: freshOff, reads: freshOffReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() => h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(freshOffReads, 1);
	assert.equal(freshOff.payload?.["speed"], undefined);
	assert.deepEqual(freshOff.beta, ["pi-existing-beta"]);

	// A toggle changed by the caller's payload hook only affects the next request.
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	const { result: snapshot, reads: snapshotReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() =>
			h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
				onPayload: () => {
					writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: false }));
				},
			}),
	);
	assert.equal(snapshotReads, 1);
	assert.equal(snapshot.payload?.["speed"], "fast");
	assert.deepEqual(snapshot.beta, ["pi-existing-beta", ANTHROPIC_FAST_BETA]);
	assert.equal((await h.fastRequest("anthropic", "claude-opus-5")).payload?.["speed"], undefined);
});

await test("fastStream snapshots mutable caller options synchronously before lazy dispatch", async () => {
	let capturedPayload: Record<string, unknown> | undefined;
	let capturedUrl: string | undefined;
	const mutableEnv = { CLOUDFLARE_ACCOUNT_ID: "orig-acct", CLOUDFLARE_GATEWAY_ID: "orig-gw" };
	const mutableHeaders = { "x-caller-marker": "original" };
	const mutableBudgets = { high: 1234 };
	const mutableToolChoice = { type: "tool", name: "orig_tool" };
	const mutableOptions: Record<string, unknown> = {
		apiKey: "test",
		maxRetries: 0,
		reasoning: "high",
		thinkingBudgets: mutableBudgets,
		toolChoice: mutableToolChoice,
		env: mutableEnv,
		headers: mutableHeaders,
		onPayload: (body: unknown) =>
			typeof body === "object" && body !== null ? { ...body, metadata: { tag: "original" } } : body,
		fetch: async (
			input: unknown,
			init: { body?: unknown; headers?: RequestInit["headers"] } = {},
		) => {
			capturedUrl = String(input);
			assert.equal(new Headers(init.headers).get("x-caller-marker"), "original");
			if (typeof init.body === "string") {
				capturedPayload = requireRecord(JSON.parse(init.body), "snapshotted payload");
			}
			return anthropicSseResponse("claude-sonnet-4-6", 0);
		},
	};
	const stream = fastStream(
		{
			id: "claude-sonnet-4-6",
			name: "claude-sonnet-4-6",
			api: "anthropic-messages",
			provider: "cloudflare-ai-gateway",
			baseUrl: GATEWAY_PLACEHOLDER_URL,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		},
		normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
		mutableOptions,
	);
	mutableEnv.CLOUDFLARE_ACCOUNT_ID = "mutated-acct";
	mutableHeaders["x-caller-marker"] = "mutated";
	mutableBudgets.high = 9999;
	mutableToolChoice.name = "mutated_tool";
	mutableOptions["onPayload"] = (body: unknown) => ({
		...(typeof body === "object" && body !== null ? body : {}),
		metadata: { tag: "mutated" },
	});
	mutableOptions["thinkingEnabled"] = true;
	mutableOptions["thinkingBudgetTokens"] = 1024;
	for await (const _event of stream) {
		// Drain stream.
	}
	await stream.result();
	assert.ok(capturedUrl !== undefined && capturedPayload !== undefined);
	assert.ok(capturedUrl.includes("/orig-acct/orig-gw/"), `got ${capturedUrl}`);
	assert.deepEqual(capturedPayload["metadata"], { tag: "original" });
	assert.deepEqual(capturedPayload["thinking"], {
		type: "enabled",
		budget_tokens: 1234,
		display: "summarized",
	});
	assert.deepEqual(capturedPayload["tool_choice"], { type: "tool", name: "orig_tool" });
});

await test("shared options preserve streamSimple defaults, full-only options route to stream, and non-Anthropic wire APIs pass through", async (t) => {
	const h = await useFastModeHarness(t);
	const { nativeOpus } = await loadNativeModels();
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
		assert.ok(simple.beta.includes(ANTHROPIC_FAST_BETA));
	}
	const full = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		thinkingEnabled: true,
		thinkingBudgetTokens: 1024,
	});
	assert.equal(requireRecord(full.payload?.["thinking"], "thinking")["type"], "enabled");

	const customApiModel: Model<Api> = { ...nativeOpus, api: "openai-completions" };
	await handlerFor(h.handlers, "model_select")({}, h.uiCtx(customApiModel));
	assert.equal(h.status.get("anthropic-fast"), undefined);
	const result = await h.fastRequest(
		customApiModel.provider,
		customApiModel.id,
		"pi-existing-beta",
		{},
		customApiModel,
	);
	assert.equal(result.payload?.["speed"], undefined);
	assert.equal(result.beta.includes(ANTHROPIC_FAST_BETA), false);
	assert.equal(result.payload?.["model"], customApiModel.id);
});
