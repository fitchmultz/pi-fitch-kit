import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyGoogleTierToPayload,
	applyOpenAiOrXaiTierToPayload,
} from "../extensions/fast-mode-payload.ts";
import { fastRates } from "../extensions/fast-mode-policy.ts";
import {
	GOOGLE_CARBON,
	GOOGLE_NEON,
	loadNativeModels,
	MODELS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, handlerFor } from "./support/test-harness.test-support.ts";

await test("fast-mode registration surface, defaults, rates, portable transforms, and inactive-route notices", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, nativeOpus } = await loadNativeModels();

	// The mandatory beta header can only survive pi-ai's last-write-wins client
	// assembly via a fetch-time append, never via before_provider_headers.
	assert.equal(h.handlers["before_provider_headers"], undefined);
	assert.deepEqual([...h.providers.keys()].sort(), ["anthropic", "cloudflare-ai-gateway"]);
	for (const provider of h.providers.values()) {
		assert.equal(provider.api, "anthropic-messages");
		assert.equal(typeof provider.streamSimple, "function");
	}
	assert.equal(typeof handlerFor(h.handlers, "before_provider_request"), "function");
	assert.deepEqual([...h.commands.keys()].sort(), [
		"anthropic-fast",
		"codex-fast",
		"fast",
		"google-tier",
		"ultrafast",
		"xai-fast",
	]);
	assert.equal(h.flags.get("fast"), false);
	assert.equal(h.flags.get("ultrafast"), false);
	assert.deepEqual(fastRates({ input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }), {
		input: 30,
		output: 150,
		cacheRead: 3,
		cacheWrite: 37.5,
	});

	const payload = Object.freeze({ model: astra.id, config: Object.freeze({ temperature: 0 }) });
	assert.deepEqual(applyOpenAiOrXaiTierToPayload(payload, astra, "ultrafast"), {
		...payload,
		service_tier: "ultrafast",
	});
	assert.deepEqual(applyOpenAiOrXaiTierToPayload(payload, MODELS.xai, "priority"), {
		...payload,
		service_tier: "priority",
	});
	for (const [model, tier] of [
		[MODELS.anthropicOpus, "priority"],
		[{ ...astra, api: "anthropic-messages" }, "priority"],
		[astra, undefined],
		[astra, "fast"],
	] as const) {
		assert.equal(applyOpenAiOrXaiTierToPayload(payload, model, tier), payload);
	}
	assert.deepEqual(applyGoogleTierToPayload(payload, GOOGLE_NEON, "flex"), {
		...payload,
		service_tier: "flex",
	});
	assert.deepEqual(applyGoogleTierToPayload(payload, GOOGLE_CARBON, "priority"), {
		...payload,
		config: { temperature: 0, serviceTier: "priority" },
	});
	assert.equal(applyGoogleTierToPayload(payload, MODELS.openai, "priority"), payload);
	assert.equal(applyGoogleTierToPayload(payload, GOOGLE_CARBON, undefined), payload);

	for (const [cmdName, verb, model, expected] of [
		["anthropic-fast", "on", MODELS.copilotOpus, "Anthropic fast mode ON (inactive on this model)"],
		["xai-fast", "on", MODELS.openai, "xAI fast mode ON (inactive on this model)"],
		[
			"codex-fast",
			"on",
			MODELS.anthropicOpus,
			"OpenAI priority requests ON (inactive on this model)",
		],
		["anthropic-fast", "off", MODELS.copilotOpus, "Anthropic fast mode OFF"],
		["xai-fast", "off", MODELS.openai, "xAI fast mode OFF"],
		["codex-fast", "off", MODELS.anthropicOpus, "OpenAI priority requests OFF"],
		["anthropic-fast", "off", nativeOpus, "Anthropic fast mode OFF"],
		["xai-fast", "off", MODELS.xai, "xAI fast mode OFF"],
		["codex-fast", "off", MODELS.openai, "OpenAI priority requests OFF"],
	] as const) {
		await h.cmd(cmdName, verb, h.uiCtx(model));
		assert.equal(h.notices.at(-1), expected);
	}
	await h.cmd("codex-fast", "on", h.uiCtx(MODELS.anthropicOpus));
	await h.cmd("codex-fast", "status", h.uiCtx(MODELS.anthropicOpus));
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: inherit; effective: priority \(unavailable on this route\)/,
	);
});

await test("fixed-option commands provide accurate argument completions", async (t) => {
	const h = await useFastModeHarness(t);
	const complete = async (name: string, prefix: string) => {
		const fn = commandFor(h.commands, name).getArgumentCompletions;
		assert.ok(fn !== undefined, `/${name} must define getArgumentCompletions`);
		return await fn(prefix);
	};
	const values = async (name: string, prefix: string) =>
		(await complete(name, prefix))?.map((item) => item.value) ?? null;

	const singleTokenCases: readonly {
		names: readonly string[];
		all: readonly string[];
		matches: readonly (readonly [string, readonly string[] | null])[];
	}[] = [
		{
			names: ["anthropic-fast", "xai-fast"],
			all: ["on", "off", "toggle", "status"],
			matches: [
				["o", ["on", "off", "toggle"]],
				["STS", ["status"]],
				["ultrafast", null],
				["on ", null],
				["on extra", null],
			],
		},
		{
			names: ["codex-fast", "fast"],
			all: ["on", "off", "toggle", "status", "ultrafast"],
			matches: [
				["ult", ["ultrafast"]],
				["utf", ["ultrafast"]],
				["nope", null],
				["on ", null],
				["on --session", null],
			],
		},
		{
			names: ["google-tier"],
			all: ["standard", "flex", "priority", "status"],
			matches: [
				["f", ["flex"]],
				["flx", ["flex"]],
				["ST", ["standard", "status"]],
				["batch", null],
				["flex ", null],
				["flex extra", null],
			],
		},
	];

	for (const group of singleTokenCases) {
		for (const name of group.names) {
			const all = await complete(name, "");
			assert.ok(all !== null);
			assert.deepEqual(
				all.map((item) => item.value),
				group.all,
			);
			assert.ok(
				all.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
			);
			for (const [prefix, expected] of group.matches) {
				assert.deepEqual(await values(name, prefix), expected, `${name} ${JSON.stringify(prefix)}`);
			}
		}
	}

	const ultrafastAll = await complete("ultrafast", "");
	assert.ok(ultrafastAll !== null);
	assert.deepEqual(
		ultrafastAll.map((item) => item.value),
		["on", "off", "toggle", "status", "reset --session", "--session"],
	);
	assert.ok(ultrafastAll.every((item) => (item.description?.length ?? 0) > 0));
	for (const [prefix, expected] of [
		["on", ["on", "--session", "reset --session"]],
		["rst", ["reset --session"]],
		["--", ["--session", "reset --session"]],
		["on ", ["on --session"]],
		["on --s", ["on --session"]],
		["on --ssn", ["on --session"]],
		["reset ", ["reset --session"]],
		[
			"--session ",
			["--session on", "--session off", "--session toggle", "--session status", "--session reset"],
		],
		["--session rst", ["--session reset"]],
		["nope", null],
		["nope ", null],
		["on extra", null],
		["--session --session", null],
		["on --session ", null],
		["on --session extra", null],
		["--session on ", null],
	] as const) {
		assert.deepEqual(
			await values("ultrafast", prefix),
			expected,
			`ultrafast ${JSON.stringify(prefix)}`,
		);
	}
});
