import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ANTHROPIC_FAST_BETA } from "../extensions/fast-mode-payload.ts";
import {
	GOOGLE_CARBON,
	GOOGLE_NEON,
	INTERACTION_PAYLOAD,
	loadNativeModels,
	MODELS,
	spyToggleReads,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { requireRecord } from "./support/test-harness.test-support.ts";

await test("delegated headless children suppress shared tiers while honoring session overrides and interactive panes", async (t) => {
	const h = await useFastModeHarness(t);
	const toggleReads = spyToggleReads(t);
	const { rotatedCodexSol62 } = await loadNativeModels();
	const child = SessionManager.inMemory(h.agentDir);
	const body = { model: rotatedCodexSol62.id };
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

	for (const tier of ["priority", "ultrafast"]) {
		writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier }));
		const { result, reads } = await toggleReads.countFor(h.statePath, () =>
			h.requestPayload(rotatedCodexSol62, body, child, false),
		);
		assert.equal(result, undefined, `delegated child must not inherit shared ${tier}`);
		assert.equal(reads, 0);
	}
	await h.cmd("ultrafast", "on --session", h.uiCtx(rotatedCodexSol62, child));
	assert.equal(
		requireRecord(await h.requestPayload(rotatedCodexSol62, body, child, false), "child payload")[
			"service_tier"
		],
		"ultrafast",
	);
	await h.cmd("ultrafast", "reset --session", h.uiCtx(rotatedCodexSol62, child));
	assert.equal(await h.requestPayload(rotatedCodexSol62, body, child, false), undefined);

	await h.runHandlers(
		"session_start",
		{ reason: "startup" },
		{ ...h.uiCtx(MODELS.anthropicOpus, child), hasUI: false },
	);
	const { result: childAnthropic, reads: anthropicReads } = await toggleReads.countFor(
		h.anthropicStatePath,
		() => h.fastRequest("anthropic", "claude-opus-5"),
	);
	assert.equal(anthropicReads, 0);
	assert.equal(childAnthropic.payload?.["speed"], undefined);
	assert.deepEqual(childAnthropic.beta, ["pi-existing-beta"]);
	for (const [model, payload] of [
		[MODELS.xai, { model: "grok-4.6" }],
		[MODELS.gatewayGrok, { model: "grok-4.6" }],
		[GOOGLE_CARBON, { config: {} }],
		[GOOGLE_NEON, INTERACTION_PAYLOAD],
	] as const) {
		assert.equal(await h.requestPayload(model, payload, child, false), undefined);
	}

	// Interactive child panes (hasUI: true) remain user-visible and inherit shared toggles.
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(MODELS.anthropicOpus, child));
	const paneAnthropic = await h.fastRequest("anthropic", "claude-opus-5");
	assert.equal(paneAnthropic.payload?.["speed"], "fast");
	assert.ok(paneAnthropic.beta.includes(ANTHROPIC_FAST_BETA));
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

	// Ordinary headless CLI sessions (no parent session env) still honor --fast and --ultrafast.
	delete env["PI_INTERCOM_ROOT_SESSION_ID"];
	delete env["PI_INTERCOM_PARENT_SESSION_ID"];
	const cli = SessionManager.inMemory(h.agentDir);
	const cliCtx = { ...h.uiCtx(rotatedCodexSol62, cli), hasUI: false };
	try {
		for (const [flag, tier] of [
			["fast", "priority"],
			["ultrafast", "ultrafast"],
		] as const) {
			writeFileSync(h.statePath, JSON.stringify({ enabled: false }));
			h.flags.set(flag, true);
			await h.runHandlers("session_start", { reason: "startup" }, cliCtx);
			h.flags.set(flag, false);
			assert.equal(
				requireRecord(await h.requestPayload(rotatedCodexSol62, body, cli, false), "CLI payload")[
					"service_tier"
				],
				tier,
			);
		}
	} finally {
		h.flags.set("fast", false);
		h.flags.set("ultrafast", false);
	}
});

await test("same-model cache-sharing forks preserve Anthropic fast on cache-ID hosts while keeping disqualified forks and other providers suppressed", async (t) => {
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
	const standard = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		onPayload: () => writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true })),
	});
	assert.equal(snapshot.payload?.["speed"], "fast");
	assert.equal(standard.payload?.["speed"], undefined);
	assert.equal(snapshot.message.usage.cacheWrite, 4096);

	const parentSummary = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		providerSummary: {},
	});
	assert.equal(parentSummary.payload?.["speed"], undefined);
	assert.equal(parentSummary.beta.includes(ANTHROPIC_FAST_BETA), false);

	const aged = { ...snapshot.message, timestamp: Date.now() - 6 * 60_000 };
	const anthropicFork = makeFork(snapshot.message);
	const extendedFork = makeFork({ ...aged, usage: { ...aged.usage, cacheWrite1h: 4096 } });
	const readOnlyFork = makeFork({
		...snapshot.message,
		usage: { ...snapshot.message.usage, cacheWrite: 0, cacheRead: 4096 },
	});
	const ephemeralFork = makeFork(snapshot.message);
	const header = ephemeralFork.manager.getHeader();
	assert.ok(header);
	delete header.parentSession;

	const disqualified: readonly (readonly [string, ReturnType<typeof makeFork>])[] = [
		["host without cache ID support", makeFork(snapshot.message, false)],
		["standard parent with Fast enabled mid-request", makeFork(standard.message)],
		[
			"Fast parent without cache reads or writes",
			makeFork({ ...snapshot.message, usage: { ...snapshot.message.usage, cacheWrite: 0 } }),
		],
		["Fast parent whose 5-min cache expired", makeFork(aged)],
		[
			"Fast parent on another Opus model",
			makeFork({ ...snapshot.message, model: "claude-opus-4-8" }),
		],
		[
			"Fast parent answered by a fallback model",
			makeFork({ ...snapshot.message, responseModel: "claude-opus-4-8" }),
		],
	];

	const owner = anthropicFork.parent.getSessionId();
	t.mock.property(process, "env", {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	});
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.xaiStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.googleStatePath, JSON.stringify({ tier: "priority" }));

	const forkRequest = async ({ parent, manager }: ReturnType<typeof makeFork>) => {
		await h.runHandlers(
			"session_start",
			{ reason: "startup" },
			{ ...h.uiCtx(MODELS.anthropicOpus, manager), hasUI: false },
		);
		return h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
			sessionId: parent.getSessionId(),
		});
	};

	for (const [reason, fork] of disqualified) {
		const result = await forkRequest(fork);
		assert.equal(result.payload?.["speed"], undefined, reason);
		assert.equal(result.beta.includes(ANTHROPIC_FAST_BETA), false, reason);
	}

	for (const [label, fork] of [
		["extended 1h cache write", extendedFork],
		["read-only cache hit", readOnlyFork],
		["ephemeral --no-session parent", ephemeralFork],
		["same-model cache-sharing fork", anthropicFork],
	] as const) {
		const res = await forkRequest(fork);
		assert.equal(res.payload?.["speed"], "fast", label);
		assert.ok(res.beta.includes(ANTHROPIC_FAST_BETA), label);
	}
	extendedFork.manager.appendMessage(standard.message);
	assert.equal((await forkRequest(extendedFork)).payload?.["speed"], undefined);

	for (const [label, extra] of [
		["providerSummary replay", { sessionId: owner, providerSummary: {} }],
		["standalone compaction", { sessionId: "compaction-fresh-session", cacheRetention: "none" }],
		["cacheRetention none", { sessionId: owner, cacheRetention: "none" }],
	] as const) {
		const res = await h.fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", extra);
		assert.equal(res.payload?.["speed"], undefined, label);
		assert.equal(res.beta.includes(ANTHROPIC_FAST_BETA), false, label);
	}
	anthropicFork.manager.appendCompaction("new context", null, 4096);
	assert.equal((await forkRequest(anthropicFork)).payload?.["speed"], undefined);

	// Non-Anthropic tiers do not split prompt caches and stay suppressed on headless forks.
	const otherFork = (model: { id: string; provider: string }) =>
		makeFork({ ...fauxAssistantMessage("parent"), provider: model.provider, model: model.id })
			.manager;
	const openaiFork = otherFork(rotatedCodexSol62);
	for (const [model, payload, manager, state] of [
		[rotatedCodexSol62, { model: rotatedCodexSol62.id }, openaiFork, "priority"],
		[rotatedCodexSol62, { model: rotatedCodexSol62.id }, openaiFork, "ultrafast"],
		[MODELS.xai, { model: "grok-4.6" }, otherFork(MODELS.xai), undefined],
		[GOOGLE_CARBON, { config: {} }, otherFork(GOOGLE_CARBON), undefined],
		[GOOGLE_NEON, INTERACTION_PAYLOAD, otherFork(GOOGLE_NEON), undefined],
	] as const) {
		if (state !== undefined) {
			writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: state }));
		}
		assert.equal(await h.requestPayload(model, payload, manager, false), undefined);
	}
});
