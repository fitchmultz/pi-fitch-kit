import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseModelRef, WRITE_PROMPT_FILE } from "../extensions/write-prompt-config.ts";
import {
	claudeWriter,
	createWritePromptHarness,
	googleWriter,
	withWritePromptConfig,
	writerUsage,
	xaiRegistry,
} from "./support/write-prompt-harness.test-support.ts";

await test("parseModelRef parses provider/id refs and rejects malformed strings", () => {
	assert.deepEqual(parseModelRef("anthropic/claude-opus-5"), {
		provider: "anthropic",
		id: "claude-opus-5",
	});
	assert.deepEqual(parseModelRef("openai-codex/gpt-5.6-sol"), {
		provider: "openai-codex",
		id: "gpt-5.6-sol",
	});
	assert.deepEqual(parseModelRef("cloudflare-ai-gateway/anthropic/claude-opus-5"), {
		provider: "cloudflare-ai-gateway",
		id: "anthropic/claude-opus-5",
	});
	assert.equal(parseModelRef("noslash"), undefined);
	assert.equal(parseModelRef("/onlyid"), undefined);
	assert.equal(parseModelRef("provider/"), undefined);
});

await test("records writer and side-question usage across stop, error, and aborted outcomes", async (t) => {
	const harness = await createWritePromptHarness(t);
	harness.usageRecords.length = 0;
	for (const [command, stopReason] of [
		["draft", "stop"],
		["side-question", "stop"],
		["draft", "error"],
		["side-question", "aborted"],
	] as const) {
		await harness.writerCommand(command).handler(
			"Help me plan the release",
			harness.ctx({
				modelRegistry: {
					hasConfiguredAuth: () => true,
					complete: async () => ({
						...piAi.fauxAssistantMessage("Release plan", { stopReason }),
						provider: "xai",
						model: "grok-4.6",
						...(command === "draft" ? { responseModel: "grok-4.6-actual" } : {}),
						usage: writerUsage,
					}),
				},
			}),
		);
	}
	assert.deepEqual(harness.usageRecords, [
		{ kind: "write_prompt", provider: "xai", model: "grok-4.6-actual", usage: writerUsage },
		{ kind: "side_question", provider: "xai", model: "grok-4.6", usage: writerUsage },
		{ kind: "write_prompt", provider: "xai", model: "grok-4.6-actual", usage: writerUsage },
		{ kind: "side_question", provider: "xai", model: "grok-4.6", usage: writerUsage },
	]);
});

await test("inherits unset write-prompt.json fields from session and preserves legacy provider/id", async (t) => {
	const harness = await createWritePromptHarness(t);
	for (const [config, expected] of [
		[undefined, ["xai", "grok-4.6", "high"]],
		[{}, ["xai", "grok-4.6", "high"]],
		[
			{ provider: " alternate ", model: " other ", thinkingLevel: "low" },
			["alternate", "other", "low"],
		],
		[{ provider: "alternate" }, ["alternate", "grok-4.6", "high"]],
		[{ model: "other" }, ["xai", "other", "high"]],
		[{ thinkingLevel: "medium" }, ["xai", "grok-4.6", "medium"]],
		[{ model: "alternate/other" }, ["alternate", "other", "high"]],
		[{ provider: "alternate", model: "vendor/other" }, ["alternate", "vendor/other", "high"]],
		[{ thinkingLevel: "off" }, ["xai", "grok-4.6", undefined]],
		[{ thinkingLevel: "max" }, ["xai", "grok-4.6", "high"]],
	] as const) {
		harness.resetState();
		await withWritePromptConfig(harness.agentDir, config, async () => {
			const calls: unknown[][] = [];
			const context = harness.ctx({
				modelRegistry: {
					find: (provider: string, id: string) =>
						["google", "anthropic"].includes(provider)
							? undefined
							: { provider, id, reasoning: true },
					hasConfiguredAuth: () => true,
					getAvailable: () => [{ provider: expected[0], id: expected[1], reasoning: true }],
					complete: async (
						model: { provider: string; id: string },
						_context: unknown,
						options: { reasoning?: string },
					) => {
						calls.push([model.provider, model.id, options.reasoning]);
						return {
							role: "assistant",
							content: [{ type: "text", text: "configured draft" }],
							stopReason: "stop",
						};
					},
				},
				ui: { ...harness.baseUi, select: async () => "Deny" },
			});
			const originalModel = context.model;
			await harness.writerCommand("draft").handler("configuration test", context);
			assert.deepEqual(calls, [expected], JSON.stringify(config));
			assert.equal(
				context.model,
				originalModel,
				"writer selection must not change the active model",
			);
			assert.equal(
				context.thinkingLevel,
				"high",
				"writer selection must not change session thinking",
			);
			if (config && "thinkingLevel" in config && config.thinkingLevel === "max") {
				assert.ok(
					harness.notices.some((line) => /does not support max thinking; using high/.test(line)),
				);
			}
		});
	}
});

await test("reads session-scoped agentDir settings for /draft and /ambitious while /reframe and /reframe-ambitious ignore write-prompt.json", async (t) => {
	const harness = await createWritePromptHarness(t);
	const sessionDir = mkdtempSync(join(harness.agentDir, "session-"));
	try {
		writeFileSync(join(sessionDir, WRITE_PROMPT_FILE), JSON.stringify({ thinkingLevel: "low" }));
		const levels: unknown[] = [];
		const sessionCtx = harness.ctx({
			agentDir: sessionDir,
			modelRegistry: {
				complete: async (_model, _request, options) => {
					levels.push(options.reasoning);
					return piAi.fauxAssistantMessage("private draft");
				},
			},
		});
		await harness.writerCommand("draft").handler("session settings", sessionCtx);
		await harness.writerCommand("ambitious").handler("ambitious settings", sessionCtx);
		writeFileSync(join(sessionDir, WRITE_PROMPT_FILE), "invalid json");
		await harness.writerCommand("reframe").handler("ignore session settings", sessionCtx);
		await harness
			.writerCommand("reframe-ambitious")
			.handler("ignore session settings ambitious", sessionCtx);
		assert.deepEqual(levels, ["low", "low", "high", "high"]);
	} finally {
		rmSync(sessionDir, { recursive: true, force: true });
	}
});

await test("reports clear diagnostics for invalid write-prompt.json without calling a model", async (t) => {
	const harness = await createWritePromptHarness(t);
	for (const [raw, diagnostic] of [
		["not json", /not valid JSON/],
		["null", /Expected an object/],
		["[]", /Expected an object/],
		['{"provider":false}', /provider must be a non-empty string/],
		['{"provider":2}', /provider must be a non-empty string/],
		['{"model":""}', /model must be a non-empty string/],
		['{"thinkingLevel":"extreme"}', /thinkingLevel must be one of:/],
		['{"thinking":"low"}', /Unknown field: thinking/],
		['{"model":"missing"}', /Unknown model: xai\/missing/],
		['{"provider":"unauthenticated"}', /No auth for unauthenticated\/grok-4\.6/],
	] as const) {
		await withWritePromptConfig(harness.agentDir, raw, async () => {
			harness.resetState();
			let called = false;
			await harness.writerCommand("draft").handler(
				"invalid configuration",
				harness.ctx({
					modelRegistry: {
						find: (provider: string, id: string) =>
							id === "missing" ? undefined : { provider, id, reasoning: true },
						hasConfiguredAuth: (model: { provider: string }) =>
							model.provider !== "unauthenticated",
						complete: async () => {
							called = true;
							throw new Error("must not call a model");
						},
					},
				}),
			);
			assert.equal(called, false, raw);
			assert.match(harness.notices[0] ?? "", /^write-prompt\.json: /);
			assert.match(harness.notices[0] ?? "", diagnostic, raw);
		});
	}
});

await test("no session model is reported without falling back from reframe or reframe-ambitious", async (t) => {
	const harness = await createWritePromptHarness(t);
	for (const command of ["draft", "reframe", "reframe-ambitious"]) {
		const isReframe = command === "reframe" || command === "reframe-ambitious";
		const modelRegistry = {
			getAvailable: () =>
				isReframe ? [{ provider: "google", id: "gemini-4-neon", reasoning: true }] : [],
			complete: async () => assert.fail("no writer call without a selected model"),
		};
		await harness
			.writerCommand(command)
			.handler("no session model", harness.ctx({ model: undefined, modelRegistry }));
		assert.equal(harness.notices.at(-1), "No model selected");
	}
});

await test("routes /ambitious through default writers while /reframe and /reframe-ambitious keep session model and thinking", async (t) => {
	const harness = await createWritePromptHarness(t);
	const calls: Array<[string, string, string | undefined]> = [];
	const context = harness.ctx({
		thinkingLevel: "low",
		modelRegistry: {
			find: (provider: string, id: string) =>
				[googleWriter, claudeWriter].find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => true,
			getAvailable: () => [googleWriter, claudeWriter],
			complete: async (
				model: { provider: string; id: string },
				_request: unknown,
				options: { reasoning?: string },
			) => {
				calls.push([model.provider, model.id, options.reasoning]);
				return piAi.fauxAssistantMessage("route draft");
			},
		},
		ui: { ...harness.baseUi, select: async () => "Deny" },
	});
	for (const command of ["ambitious", "reframe", "reframe-ambitious"]) {
		await harness.writerCommand(command).handler("route check", context);
	}
	assert.deepEqual(calls, [
		["google", "gemini-4-neon", "high"],
		["xai", "grok-4.6", "low"],
		["xai", "grok-4.6", "low"],
	]);
});

await test("emits route announcements and thinking-clamp warnings at most once across Tweak passes", async (t) => {
	const harness = await createWritePromptHarness(t);
	let completions = 0;
	let selections = 0;
	await withWritePromptConfig(
		harness.agentDir,
		{ provider: "xai", model: "grok-4.6", thinkingLevel: "max" },
		async () => {
			await harness.writerCommand("xqc").handler(
				"repeat notices",
				harness.ctx({
					modelRegistry: xaiRegistry(() => {
						completions += 1;
						return { text: `pass ${completions}` };
					}),
					ui: {
						...harness.baseUi,
						editor: async (title: string) => (title === "Tweak notes" ? "shorter" : undefined),
						select: async () => (selections++ === 0 ? "Tweak" : "Deny"),
					},
				}),
			);
		},
	);
	assert.equal(completions, 4, "xqc initial and Tweak passes each run extraction and composition");
	assert.equal(
		harness.notices.filter((note) => note === "Using xai/grok-4.6 (high thinking)").length,
		1,
		"route announcement emits once across composition and Tweak",
	);
	assert.equal(
		harness.notices.filter((note) => /does not support max thinking; using high/.test(note)).length,
		1,
		"thinking-clamp warning emits once across composition and Tweak",
	);
});

await test("blocks explicit overrides and default candidates excluded from getAvailable() and filterModels", async (t) => {
	const harness = await createWritePromptHarness(t);
	const excludedOverride = { provider: "google", id: "gemini-4-neon", reasoning: true };
	const allowedFallback = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true };
	await withWritePromptConfig(
		harness.agentDir,
		{ provider: "google", model: "gemini-4-neon" },
		async () => {
			harness.resetState();
			let called = false;
			await harness.writerCommand("draft").handler(
				"excluded override",
				harness.ctx({
					modelRegistry: {
						find: (provider: string, id: string) =>
							[excludedOverride, allowedFallback].find(
								(m) => m.provider === provider && m.id === id,
							),
						hasConfiguredAuth: () => true,
						getAvailable: () => [allowedFallback],
						complete: async () => {
							called = true;
							throw new Error("unavailable override must not be called");
						},
					},
				}),
			);
			assert.equal(called, false, "override excluded from getAvailable() must not run");
			assert.match(
				harness.notices[0] ?? "",
				/^write-prompt\.json: Model unavailable: google\/gemini-4-neon$/,
			);
		},
	);

	const defaultCalls: string[] = [];
	harness.resetState();
	await harness.writerCommand("draft").handler(
		"excluded default",
		harness.ctx({
			modelRegistry: {
				find: (provider: string, id: string) =>
					[excludedOverride, allowedFallback].find((m) => m.provider === provider && m.id === id),
				hasConfiguredAuth: () => true,
				getAvailable: () => [allowedFallback],
				complete: async (model: { provider: string; id: string }) => {
					defaultCalls.push(`${model.provider}/${model.id}`);
					return {
						...piAi.fauxAssistantMessage("from fallback", { stopReason: "stop" }),
						provider: model.provider,
						model: model.id,
					};
				},
			},
			ui: { ...harness.baseUi, select: async () => "Deny" },
		}),
	);
	assert.deepEqual(
		defaultCalls,
		["anthropic/claude-opus-5-5"],
		"defaultCandidates must skip default writers excluded from getAvailable()",
	);

	// Real ModelRuntime + ModelRegistry with provider.filterModels excluding a known, authed model.
	const credentials = new piAi.InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "synthetic-key" }));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const realRegistry = new ModelRegistry(runtime);
	const modelBase = {
		api: "openai-completions" as const,
		baseUrl: "https://writer.invalid/v1",
		reasoning: true,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1_000,
	};
	realRegistry.registerProvider(
		piAi.createProvider({
			id: "google",
			name: "Google Fixture",
			auth: {
				apiKey: {
					name: "Synthetic Google Key",
					resolve: async ({ credential }) =>
						credential?.key === undefined ? undefined : { auth: { apiKey: credential.key } },
				},
			},
			api: {
				stream: () => {
					throw new Error("unused");
				},
				streamSimple: () => {
					throw new Error("unused");
				},
			},
			models: [
				{ ...modelBase, id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google" },
				{ ...modelBase, id: "gemini-4-other", name: "Gemini 4 Other", provider: "google" },
			],
			filterModels: (models) => models.filter((model) => model.id !== "gemini-4-neon"),
		}),
	);
	await realRegistry.refresh({ allowNetwork: false });
	const filteredOut = realRegistry.find("google", "gemini-4-neon");
	assert.ok(filteredOut !== undefined);
	assert.equal(realRegistry.hasConfiguredAuth(filteredOut), true);
	assert.deepEqual(
		realRegistry
			.getAvailable()
			.filter((model) => model.provider === "google")
			.map((model) => model.id),
		["gemini-4-other"],
	);
	await withWritePromptConfig(
		harness.agentDir,
		{ provider: "google", model: "gemini-4-neon" },
		async () => {
			harness.resetState();
			let realCalled = false;
			await harness.writerCommand("draft").handler(
				"real filterModels override",
				harness.ctx({
					modelRegistry: {
						find: (provider, id) => realRegistry.find(provider, id),
						hasConfiguredAuth: (model) => realRegistry.hasConfiguredAuth(model),
						getAvailable: () => realRegistry.getAvailable(),
						complete: async () => {
							realCalled = true;
							throw new Error("filtered model must not stream");
						},
					},
				}),
			);
			assert.equal(realCalled, false, "real filterModels exclusion must block override");
			assert.match(
				harness.notices[0] ?? "",
				/^write-prompt\.json: Model unavailable: google\/gemini-4-neon$/,
			);
		},
	);
});

await test("resolves an authenticated override available only in the scoped registry", async (t) => {
	const harness = await createWritePromptHarness(t);
	await withWritePromptConfig(
		harness.agentDir,
		`${JSON.stringify({ model: "anthropic/claude-opus-5" })}\n`,
		async () => {
			let found: { provider: string; id: string } | undefined;
			harness.resetState();
			await harness.writerCommand("draft").handler(
				"override me",
				harness.ctx({
					modelRegistry: {
						find: () => undefined,
						hasConfiguredAuth: () => true,
						getAvailable: () => [{ provider: "anthropic", id: "claude-opus-5", reasoning: true }],
						complete: async (model: { provider: string; id: string }) => {
							found = { provider: model.provider, id: model.id };
							return {
								role: "assistant",
								content: [{ type: "text", text: model.id }],
								stopReason: "stop",
							};
						},
					},
					ui: {
						...harness.baseUi,
						select: async () => "Accept",
					},
				}),
			);
			assert.deepEqual(found, { provider: "anthropic", id: "claude-opus-5" });
			assert.equal(harness.notices[0], "Using anthropic/claude-opus-5 (high thinking)");
			assert.equal(harness.getSent(), "claude-opus-5");
		},
	);
});
