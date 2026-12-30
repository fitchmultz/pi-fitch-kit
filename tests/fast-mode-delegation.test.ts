import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	getToggleReadCallCount,
	getToggleReadCallsSince,
	GOOGLE_CARBON,
	GOOGLE_NEON,
	INTERACTION_PAYLOAD,
	loadNativeModels,
	MODELS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, requireRecord } from "./support/test-harness.test-support.ts";

await test("delegated children ignore both shared OpenAI tiers but honor a session override", async (t) => {
	const h = await useFastModeHarness(t);
	const { rotatedCodexSol62 } = await loadNativeModels();
	const child = SessionManager.inMemory(h.agentDir);
	const body = { model: rotatedCodexSol62.id };
	const owner = h.defaultSession.getSessionId();
	const offState = JSON.stringify({ enabled: false });
	const localCommand = (args: string) =>
		commandFor(h.commands, "ultrafast").handler(args, h.uiCtx(rotatedCodexSol62, child));

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	};
	t.mock.property(process, "env", env);
	try {
		for (const tier of ["priority", "ultrafast"]) {
			writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier }));
			const before = getToggleReadCallCount();
			assert.equal(
				await h.requestPayload(rotatedCodexSol62, body, child, false),
				undefined,
				`a delegated child must not inherit shared ${tier}`,
			);
			assert.equal(
				getToggleReadCallsSince(before).some(({ arguments: [path] }) => path === h.statePath),
				false,
			);
		}
		await localCommand("on --session");
		assert.equal(
			requireRecord(await h.requestPayload(rotatedCodexSol62, body, child, false), "child payload")[
				"service_tier"
			],
			"ultrafast",
		);
		await localCommand("reset --session");
		assert.equal(await h.requestPayload(rotatedCodexSol62, body, child, false), undefined);
		delete env["PI_INTERCOM_ROOT_SESSION_ID"];
		delete env["PI_INTERCOM_PARENT_SESSION_ID"];
		const cli = SessionManager.inMemory(h.agentDir);
		const cliCtx = { ...h.uiCtx(rotatedCodexSol62, cli), hasUI: false };
		for (const [flag, tier] of [
			["fast", "priority"],
			["ultrafast", "ultrafast"],
		] as const) {
			writeFileSync(h.statePath, offState);
			h.flags.set(flag, true);
			await h.runHandlers("session_start", { reason: "startup" }, cliCtx);
			h.flags.set(flag, false);
			assert.equal(
				requireRecord(await h.requestPayload(rotatedCodexSol62, body, cli, false), "CLI payload")[
					"service_tier"
				],
				tier,
				`headless --${flag} must still work`,
			);
		}
	} finally {
		h.flags.set("fast", false);
		h.flags.set("ultrafast", false);
	}
});

await test("headless delegated children suppress Anthropic fast, xAI priority, and Google tiers while interactive panes keep them", async (t) => {
	const h = await useFastModeHarness(t);
	const child = SessionManager.inMemory(h.agentDir);
	const owner = h.defaultSession.getSessionId();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	};
	t.mock.property(process, "env", env);
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.xaiStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.googleStatePath, JSON.stringify({ tier: "priority" }));

	await h.runHandlers(
		"session_start",
		{ reason: "startup" },
		{
			...h.uiCtx(MODELS.anthropicOpus, child),
			hasUI: false,
		},
	);
	const { result: childAnthropic, reads } = await h.countToggleReads(() =>
		h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(reads, 0);
	assert.equal(
		childAnthropic.payload?.["speed"],
		undefined,
		"headless child omits Anthropic speed",
	);
	assert.deepEqual(childAnthropic.beta, ["pi-existing-beta"], "headless child omits fast beta");
	assert.equal(
		await h.requestPayload(MODELS.xai, { model: "grok-4.6" }, child, false),
		undefined,
		"headless child omits xAI priority",
	);
	assert.equal(
		await h.requestPayload(MODELS.gatewayGrok, { model: "grok-4.6" }, child, false),
		undefined,
		"headless child omits gateway Grok priority",
	);
	assert.equal(
		await h.requestPayload(GOOGLE_CARBON, { config: {} }, child, false),
		undefined,
		"headless child omits Google Generative AI serviceTier",
	);
	assert.equal(
		await h.requestPayload(GOOGLE_NEON, INTERACTION_PAYLOAD, child, false),
		undefined,
		"headless child omits Google Interactions service_tier",
	);

	// Interactive child panes (hasUI: true) remain user-visible and inherit shared toggles.
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(MODELS.anthropicOpus, child));
	const paneAnthropic = await h.fastRequest("anthropic", "claude-opus-5");
	assert.equal(paneAnthropic.payload?.["speed"], "fast");
	assert.ok(paneAnthropic.beta.includes("fast-mode-2026-02-01"));
	assert.equal(
		requireRecord(await h.requestPayload(MODELS.xai, { model: "grok-4.6" }, child, true), "xai")[
			"service_tier"
		],
		"priority",
	);
	assert.deepEqual(
		requireRecord(await h.requestPayload(GOOGLE_CARBON, { config: {} }, child, true), "google")[
			"config"
		],
		{ serviceTier: "priority" },
	);
});

await test("same-model cache-sharing forks preserve Anthropic fast on cache-ID hosts while keeping official-Pi forks, cross-model forks, and non-Anthropic tiers suppressed", async (t) => {
	const h = await useFastModeHarness(t);
	const { rotatedCodexSol62 } = await loadNativeModels();
	const makeFork = (message: AssistantMessage, exposeCacheSessionId = true) => {
		const parent = SessionManager.create(h.agentDir, join(h.agentDir, "parents"));
		parent.appendModelChange(message.provider, message.model);
		parent.appendMessage({ role: "user", content: "warm parent turn", timestamp: Date.now() });
		parent.appendMessage(message);
		const parentPath = parent.getSessionFile();
		assert.ok(parentPath !== undefined);
		const manager = SessionManager.forkFrom(parentPath, h.agentDir, join(h.agentDir, "children"));
		// Exercise native cache routing on Fitch Pi and simulate just that capability on official Pi.
		if (!exposeCacheSessionId || !("getCacheSessionId" in manager)) {
			Object.defineProperty(manager, "getCacheSessionId", {
				value: exposeCacheSessionId ? () => parent.getSessionId() : undefined,
			});
		}
		return { parent, manager };
	};

	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	const snapshot = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		onPayload: () => writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: false })),
	});
	assert.equal(snapshot.payload?.["speed"], "fast");
	const standard = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		onPayload: () => writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true })),
	});
	assert.equal(standard.payload?.["speed"], undefined);
	assert.equal(standard.message.stopReason, "stop");
	assert.equal(snapshot.message.stopReason, "stop");
	const parentSummary = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		providerSummary: {},
	});
	assert.equal(parentSummary.payload?.["speed"], undefined);
	assert.ok(!parentSummary.beta.includes("fast-mode-2026-02-01"));
	const standardFork = makeFork(standard.message);
	assert.equal(snapshot.message.usage.cacheWrite, 4096);
	const anthropicFork = makeFork(snapshot.message);
	const uncachedFork = makeFork({
		...snapshot.message,
		usage: { ...snapshot.message.usage, cacheWrite: 0 },
	});
	const readOnlyFork = makeFork({
		...snapshot.message,
		usage: { ...snapshot.message.usage, cacheWrite: 0, cacheRead: 4096 },
	});
	const aged = { ...snapshot.message, timestamp: Date.now() - 6 * 60_000 };
	const expiredFork = makeFork(aged);
	const extendedFork = makeFork({ ...aged, usage: { ...aged.usage, cacheWrite1h: 4096 } });
	const officialAnthropicFork = makeFork(snapshot.message, false);
	const crossModelFork = makeFork({ ...snapshot.message, model: "claude-opus-4-8" });
	const fallbackFork = makeFork({ ...snapshot.message, responseModel: "claude-opus-4-8" });
	const ephemeralFork = makeFork(snapshot.message);
	// pi-subagents copies an in-memory parent's cache ID and branch, but has no file to link.
	const header = ephemeralFork.manager.getHeader();
	assert.ok(header);
	delete header.parentSession;
	const otherFork = (model: { id: string; provider: string }) =>
		makeFork({ ...fauxAssistantMessage("parent"), provider: model.provider, model: model.id });
	const openaiFork = otherFork(rotatedCodexSol62);
	const xaiFork = otherFork(MODELS.xai);
	const googleCarbonFork = otherFork(GOOGLE_CARBON);
	const googleNeonFork = otherFork(GOOGLE_NEON);

	const owner = anthropicFork.parent.getSessionId();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	};
	t.mock.property(process, "env", env);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.xaiStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.googleStatePath, JSON.stringify({ tier: "priority" }));

	const forkRequest = async ({ parent, manager }: typeof anthropicFork) => {
		await h.runHandlers(
			"session_start",
			{ reason: "startup" },
			{ ...h.uiCtx(MODELS.anthropicOpus, manager), hasUI: false },
		);
		return h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
			sessionId: parent.getSessionId(),
		});
	};

	for (const [reason, fork] of [
		["host without cache ID support", officialAnthropicFork],
		["standard parent with Fast enabled mid-request", standardFork],
		["Fast parent without cache reads or writes", uncachedFork],
		["Fast parent whose cache expired during the turn", expiredFork],
		["Fast parent on another Opus model", crossModelFork],
		["Fast parent answered by a fallback model", fallbackFork],
	] as const) {
		const result = await forkRequest(fork);
		assert.equal(result.payload?.["speed"], undefined, reason);
		assert.ok(!result.beta.includes("fast-mode-2026-02-01"), reason);
	}

	assert.equal((await forkRequest(extendedFork)).payload?.["speed"], "fast");
	extendedFork.manager.appendMessage(standard.message);
	assert.equal(
		(await forkRequest(extendedFork)).payload?.["speed"],
		undefined,
		"a continued fork must not look past its latest standard reply",
	);
	assert.equal((await forkRequest(readOnlyFork)).payload?.["speed"], "fast");
	assert.equal((await forkRequest(ephemeralFork)).payload?.["speed"], "fast");
	const forkedAnthropic = await forkRequest(anthropicFork);
	assert.equal(
		forkedAnthropic.payload?.["speed"],
		"fast",
		"same-model cache-sharing fork preserves Anthropic fast speed",
	);
	assert.ok(
		forkedAnthropic.beta.includes("fast-mode-2026-02-01"),
		"same-model cache-sharing fork preserves Anthropic fast beta header",
	);
	// Fitch Pi replays an earlier turn for a summary using the normal session cache ID.
	const summary = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		sessionId: owner,
		providerSummary: {},
	});
	assert.equal(summary.payload?.["speed"], undefined);
	assert.ok(!summary.beta.includes("fast-mode-2026-02-01"));
	const compactionAnthropic = await h.fastRequest(
		"anthropic",
		"claude-opus-5",
		"pi-existing-beta",
		{
			sessionId: "compaction-fresh-session",
			cacheRetention: "none",
		},
	);
	assert.equal(
		compactionAnthropic.payload?.["speed"],
		undefined,
		"standalone compaction inside a qualifying fork must keep Anthropic fast suppressed",
	);
	const noCacheAnthropic = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		sessionId: anthropicFork.parent.getSessionId(),
		cacheRetention: "none",
	});
	assert.equal(
		noCacheAnthropic.payload?.["speed"],
		undefined,
		"cacheRetention: none request inside a qualifying fork must keep Anthropic fast suppressed",
	);
	anthropicFork.manager.appendCompaction("new context", null, 4096);
	assert.equal(
		(await forkRequest(anthropicFork)).payload?.["speed"],
		undefined,
		"the first regular turn after compaction must not inherit the old prompt's Fast tier",
	);

	// OpenAI priority/ultrafast, xAI priority, and Google tiers do not split prompt caches:
	// keep them suppressed even on same-model cache-sharing forks.
	assert.equal(
		await h.requestPayload(
			rotatedCodexSol62,
			{ model: rotatedCodexSol62.id },
			openaiFork.manager,
			false,
		),
		undefined,
		"OpenAI priority stays suppressed on headless forks",
	);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
	assert.equal(
		await h.requestPayload(
			rotatedCodexSol62,
			{ model: rotatedCodexSol62.id },
			openaiFork.manager,
			false,
		),
		undefined,
		"OpenAI ultrafast stays suppressed on headless forks",
	);
	assert.equal(
		await h.requestPayload(MODELS.xai, { model: "grok-4.6" }, xaiFork.manager, false),
		undefined,
		"xAI priority stays suppressed on headless forks",
	);
	assert.equal(
		await h.requestPayload(GOOGLE_CARBON, { config: {} }, googleCarbonFork.manager, false),
		undefined,
		"Google Generative AI tier stays suppressed on headless forks",
	);
	assert.equal(
		await h.requestPayload(GOOGLE_NEON, INTERACTION_PAYLOAD, googleNeonFork.manager, false),
		undefined,
		"Google Interactions tier stays suppressed on headless forks",
	);
});
