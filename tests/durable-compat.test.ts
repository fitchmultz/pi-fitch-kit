import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build, transform } from "esbuild";
import {
	createCalculatorTool,
	createFitchKitDurableExtension,
	createGeminiCacheTelemetryHooks,
	createLocalDateSection,
	type GeminiCacheSample,
} from "../durable/index.ts";
import {
	CALCULATOR_DESCRIPTION,
	CALCULATOR_EXPRESSION_DESCRIPTION,
	MAX_EXPRESSION_LENGTH,
} from "../extensions/calculator-eval.ts";
import { formatLocalDateMetadata } from "../extensions/local-date-metadata.ts";
import { requireRecord } from "./support/test-harness.test-support.ts";

await test("Durable bundles as standalone neutral ESM and runs without Node Buffer", async () => {
	const root = join(import.meta.dirname, "..");
	const result = await build({
		absWorkingDir: root,
		stdin: {
			resolveDir: root,
			contents: `export * from "./durable/index.ts";
				export { payloadBytes } from "./extensions/anthropic-image-types.ts";
				export { evaluateExpression } from "./extensions/calculator-eval.ts";`,
		},
		tsconfig: "tsconfig.json",
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		metafile: true,
		write: false,
	});
	const inputs = Object.keys(result.metafile.inputs);
	for (const input of inputs.filter((path) => path.includes("node_modules/"))) {
		assert.match(input, /node_modules\/(?:decimal\.js|expr-eval-fork|unbash)\//);
	}
	assert.equal(result.outputFiles.length, 1);
	assert.deepEqual(
		Object.values(result.metafile.outputs).flatMap(({ imports }) => imports),
		[],
	);
	const bundleText = result.outputFiles[0]?.text ?? "";
	assert.equal(bundleText.match(/["']node:|@earendil-works\//), null);
	// Run in a fresh realm without Buffer, including at module initialization.
	const { code } = await transform(bundleText, { format: "iife", globalName: "kit" });
	const payload = { messages: [{ role: "user", content: "café 世界 🕊️" }] };
	const raw: unknown = runInNewContext(
		`${code}
		(() => {
			let overflow = "";
			try {
				kit.evaluateExpression("[" + "PI,".repeat(1299) + "PI]");
			} catch (error) {
				overflow = error instanceof Error ? error.message : String(error);
			}
			return JSON.stringify({
				bytes: kit.payloadBytes(payload),
				sum: kit.evaluateExpression("0.1 + 0.2").value,
				overflow,
			});
		})()`,
		{ payload, TextEncoder, TextDecoder },
	);
	assert.ok(typeof raw === "string");
	const parsed: unknown = JSON.parse(raw);
	const evaluated = requireRecord(parsed, "vm evaluation");
	assert.equal(
		evaluated["bytes"],
		Buffer.byteLength(JSON.stringify({ ...payload, stream: true }), "utf8"),
	);
	assert.equal(evaluated["sum"], "0.3");
	const overflow = evaluated["overflow"];
	assert.ok(typeof overflow === "string");
	assert.match(overflow, /50 KiB/);
});

await test("only the deferred calculator and shell guards are enabled by default", () => {
	const defaults = createFitchKitDurableExtension();
	assert.equal(defaults.name, "fitch-kit");
	assert.deepEqual(
		defaults.tools?.map(({ name }) => name),
		["calculator"],
	);
	assert.equal(defaults.tools[0]?.deferred, true);
	assert.deepEqual(
		defaults.hooks?.map(({ task }) => task),
		["pi.tool", "pi.tool", "pi.tool"],
	);
	assert.deepEqual(
		defaults.wraps?.map(({ kind, tool }) => [kind, tool]),
		[
			["tool", "bash"],
			["tool", "background_command"],
		],
	);
	assert.ok(!("sections" in defaults));

	assert.deepEqual(
		createFitchKitDurableExtension({
			name: "empty",
			calculator: false,
			backtickGuard: false,
			tmuxGuard: false,
			searchGuard: false,
			fastMode: {},
		}),
		{ name: "empty" },
	);

	const enabled = createFitchKitDurableExtension({
		calculator: { deferred: false, callers: ["tools"] },
		backtickGuard: false,
		tmuxGuard: false,
		searchGuard: false,
		fastMode: { googleTier: "flex" },
		anthropicImageGuard: true,
		localDate: { getDate: () => "2026-12-27" },
		geminiCacheTelemetry: { onSample: () => {} },
	});
	assert.deepEqual(
		enabled.hooks?.map(({ task }) => task),
		["pi.generation", "pi.generation", "pi.generation"],
	);
	assert.ok(!("wraps" in enabled));
	assert.equal(enabled.sections?.[0]?.key, "fitch_kit_local_date");
	assert.equal(enabled.tools?.[0]?.deferred, undefined);
	assert.deepEqual(enabled.tools?.[0]?.callers, ["tools"]);
});

await test("calculator exposes safe replay, bounded schema, exact decimals, and single-diagnostic failures", async () => {
	const calculator = createCalculatorTool();
	assert.equal(calculator.replay, "safe");
	assert.equal(calculator.description, CALCULATOR_DESCRIPTION);
	assert.deepEqual(calculator.parameters, {
		type: "object",
		properties: {
			expression: {
				type: "string",
				minLength: 1,
				maxLength: MAX_EXPRESSION_LENGTH,
				description: CALCULATOR_EXPRESSION_DESCRIPTION,
			},
		},
		required: ["expression"],
		additionalProperties: false,
	});
	assert.partialDeepStrictEqual(calculator.structuredOutputSchema, {
		required: ["expression", "value"],
	});
	for (const [expression, value] of [
		["0.1 + 0.2", "0.3"],
		["[2^8, mean([1,2])]", ["256", "1.5"]],
	] as const) {
		const expected = { expression, value };
		assert.deepEqual(await calculator.execute({ expression }), {
			output: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
			structuredOutput: expected,
			details: expected,
		});
	}
	for (const args of [
		null,
		{},
		{ expression: 1 },
		{ expression: "1", extra: true },
		{ expression: " " },
		{ expression: "1/0" },
		{ expression: "1".repeat(MAX_EXPRESSION_LENGTH + 1) },
	]) {
		const result = await calculator.execute(args);
		assert.ok("isError" in result && result.isError);
		assert.deepEqual(result.output, []);
		assert.equal(result.diagnostics.length, 1);
		const [diagnostic] = result.diagnostics;
		assert.ok(diagnostic);
		assert.equal(diagnostic.severity, "error");
		assert.equal(diagnostic.code, "invalid_expression");
		assert.ok(diagnostic.message !== "");
	}
});

await test("local date section renders only host-committed, conversation-specific dates", async () => {
	const api = { conversationId: 7, taskId: 19 };
	const context = { request: 1 };
	const dates = new Map([[api.conversationId, "2026-12-27"]]);
	const section = createLocalDateSection({
		getDate: async (input, ctx) => {
			assert.equal(ctx, context);
			return dates.get(input.conversationId);
		},
	});
	assert.equal(section.key, "fitch_kit_local_date");
	assert.equal(section.tag, false);
	assert.equal(await section.render(api, context), formatLocalDateMetadata("2026-12-27"));
	assert.equal(await section.render({ conversationId: 8 }, context), undefined);
	dates.set(api.conversationId, "2026-12-28");
	assert.equal(await section.render(api, context), formatLocalDateMetadata("2026-12-28"));
});

await test("Gemini cache telemetry stays content-free across interleaved conversations", async () => {
	const samples: GeminiCacheSample[] = [];
	const { beforeProviderRequest, afterResponse } = createGeminiCacheTelemetryHooks({
		onSample: async (sample) => {
			samples.push(sample);
		},
	}).handlers;
	const api = { conversationId: 7, taskId: 19 };
	const other = { conversationId: 8, taskId: 21 };
	const thingId = "019bc6fb-2f77-798f-aa17-c1cc4103ed7c";
	const gemini = { provider: "google", api: "google-generative-ai", id: "gemini-4-neon" };
	const usage = { input: 4, output: 2, cacheRead: 2, cacheWrite: 1, totalTokens: 9 };
	const response = {
		model: gemini.id,
		provider: gemini.provider,
		api: gemini.api,
		content: "secret",
		usage: { ...usage, extra: "secret" },
	};
	await beforeProviderRequest(
		{
			model: { ...gemini, provider: thingId, underlyingProvider: gemini.provider },
			payload: "secret",
		},
		api,
	);
	await beforeProviderRequest({ model: gemini, payload: "secret" }, other);
	await afterResponse(response, other);
	await afterResponse({ ...response, provider: thingId, underlyingProvider: gemini.provider }, api);
	await beforeProviderRequest({ model: { ...gemini, id: "other" }, payload: {} }, api);
	await afterResponse({ ...response, api: "anthropic-messages" }, api);
	const meta = { model: gemini.id, api: gemini.api, provider: gemini.provider };
	assert.deepEqual(samples, [
		{ ...meta, ...api, phase: "request" },
		{ ...meta, ...other, phase: "request" },
		{ ...meta, ...other, phase: "response", usage },
		{ ...meta, ...api, phase: "response", usage },
	]);
});
