import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	type Api,
	type AssistantMessage,
	type Model,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fastMode from "../extensions/fast-mode.ts";
import {
	loadNativeModels,
	MODELS,
	spyToggleReads,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("session-scoped Ultrafast overrides isolate sessions, survive resume/reload/tree, and exclude forks", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, rotatedCodexAstra, codexSol62, rotatedCodexSol62 } =
		await loadNativeModels();

	// Persisted session: Pi defers a new session's disk flush until an assistant message exists.
	const sessionA = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
	sessionA.appendMessage({
		...fauxAssistantMessage("offline fixture"),
		api: astra.api,
		provider: astra.provider,
		model: astra.id,
	});
	const sessionB = SessionManager.inMemory(h.agentDir);
	const localCommand = (args: string, sessionManager = sessionA, model: unknown = astra) =>
		h.cmd("ultrafast", args, h.uiCtx(model, sessionManager));

	await h.cmd("codex-fast", "on", h.uiCtx(astra));
	const sharedPriority = readFileSync(h.statePath, "utf8");
	await localCommand("on --session");
	assert.equal(readFileSync(h.statePath, "utf8"), sharedPriority);
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");
	assert.equal((await h.openaiWireRequest(astra, astra, sessionB))["service_tier"], "priority");
	assert.equal(h.status.get("codex-fast"), "accent:session ultrafast requested");
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: ultrafast; effective: ultrafast/,
	);

	const sessionFile = sessionA.getSessionFile();
	assert.ok(sessionFile !== undefined && sessionFile !== "");
	const resumed = SessionManager.open(sessionFile);
	assert.equal(
		(await h.openaiWireRequest(codexAstra, rotatedCodexAstra, resumed))["service_tier"],
		"ultrafast",
	);
	const reloaded = await loadFactory(h.agentDir, fastMode);
	const reloadedHook = handlerFor(
		drivenHandlers(soleExtension(reloaded)),
		"before_provider_request",
	);
	assert.equal(
		requireRecord(
			await reloadedHook(
				{ type: "before_provider_request", payload: { model: astra.id } },
				h.uiCtx(astra, resumed),
			),
			"tier payload",
		)["service_tier"],
		"ultrafast",
	);

	const forked = SessionManager.forkFrom(sessionFile, h.agentDir, join(h.agentDir, "sessions"));
	assert.notEqual(forked.getSessionId(), sessionA.getSessionId());
	assert.equal((await h.openaiWireRequest(astra, astra, forked))["service_tier"], "priority");
	assert.equal(sessionA.buildSessionContext().messages.length, 1);

	const firstEntry = sessionA.getEntries()[0];
	assert.ok(firstEntry);
	sessionA.branch(firstEntry.id);
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");

	await h.cmd("fast", "off", h.uiCtx(astra, sessionA));
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");
	assert.equal((await h.openaiWireRequest(astra, astra, sessionB))["service_tier"], undefined);
	assert.match(h.notices.at(-1) ?? "", /shared: off; session: ultrafast; effective: ultrafast/);

	await localCommand("off --session");
	assert.equal(h.status.get("codex-fast"), "muted:session OpenAI tiers off");
	for (const model of [MODELS.anthropicOpus, MODELS.xai]) {
		await h.runHandlers("model_select", {}, h.uiCtx(model, sessionA));
		assert.equal(h.status.get("codex-fast"), undefined);
	}

	await h.cmd("ultrafast", "", h.uiCtx(astra));
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], undefined);
	assert.equal((await h.openaiWireRequest(astra, astra, sessionB))["service_tier"], "ultrafast");
	await localCommand("status --session");
	assert.match(h.notices.at(-1) ?? "", /shared: ultrafast; session: off; effective: off/);

	await localCommand("reset --session", sessionA, MODELS.openai);
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");
	await localCommand("--session");
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], undefined);
	await h.cmd("codex-fast", "on", h.uiCtx(astra));
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], undefined);
	await localCommand("toggle --session");
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");

	await localCommand("off --session", sessionA, rotatedCodexSol62);
	await localCommand("on --session", sessionA, rotatedCodexSol62);
	assert.equal(
		(await h.openaiWireRequest(codexSol62, rotatedCodexSol62, sessionA))["service_tier"],
		"ultrafast",
	);
	await h.runHandlers("model_select", {}, h.uiCtx(codexSol62, sessionA));
	assert.equal(h.status.get("codex-fast"), undefined);
	await h.runHandlers("model_select", {}, h.uiCtx(rotatedCodexSol62, sessionA));
	assert.equal(h.status.get("codex-fast"), "accent:session ultrafast requested");

	const beforeInvalid = readFileSync(sessionFile, "utf8");
	const beforeInvalidShared = readFileSync(h.statePath, "utf8");
	for (const args of ["reset", "on off", "on --session --session", "on --unknown"]) {
		await localCommand(args);
		assert.match(h.notices.at(-1) ?? "", /^Usage:/);
	}
	await localCommand("on --session", sessionA, MODELS.openai);
	assert.match(h.notices.at(-1) ?? "", /No mode was changed/);
	assert.equal(readFileSync(sessionFile, "utf8"), beforeInvalid);
	assert.equal(readFileSync(h.statePath, "utf8"), beforeInvalidShared);

	await localCommand("reset --session");
	await h.cmd("ultrafast", "toggle", h.uiCtx(astra));
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], "ultrafast");
	await h.cmd("ultrafast", "toggle", h.uiCtx(astra));
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
});

await test("only requests that inherit OpenAI policy read shared state, caching unchanged snapshots", async (t) => {
	const h = await useFastModeHarness(t);
	const toggleReads = spyToggleReads(t);
	const { astra } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const body = { model: astra.id };
	const reads = async (run: () => Promise<unknown>) =>
		(await toggleReads.countFor(h.statePath, run)).reads;
	const send = () => h.requestPayload(astra, body, manager);

	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	assert.equal(await reads(send), 1);
	assert.equal(await reads(send), 0);
	assert.equal(await reads(() => h.requestPayload(MODELS.copilotOpus, body, manager)), 0);
	for (const mode of ["on", "off"]) {
		await h.cmd("ultrafast", `${mode} --session`, h.uiCtx(astra, manager));
		assert.equal(await reads(send), 0, mode);
	}
	assert.equal(
		await reads(() => h.cmd("ultrafast", "reset --session", h.uiCtx(astra, manager))),
		0,
	);
	assert.equal(await reads(() => h.cmd("codex-fast", "status", h.uiCtx(astra, manager))), 0);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
	assert.equal(await reads(send), 1);
	assert.equal(await reads(send), 0);
});

await test("Codex errors pause only the kit tier sent, until a mode change", async (t) => {
	const h = await useFastModeHarness(t);
	const { codexAstra, codexSol62, rotatedCodexSol62 } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const code = "service_tier_not_allowed";
	const reject = (mode: string) => ({
		code,
		message: `${mode} mode isn't available for the selected model in your workspace. Choose Standard speed or another model.`,
	});
	const send = (model: Model<Api>, rejection?: { code: string; message: string }) =>
		h.openaiWireRequest(model, model, manager, rejection);

	await h.cmd("codex-fast", "on", h.uiCtx(codexSol62, manager));
	assert.equal(
		(await send(codexSol62, { code: "other_error", message: "Other error" }))["service_tier"],
		"priority",
	);
	assert.equal((await send(codexSol62, reject("Fast")))["service_tier"], "priority");
	assert.equal((await send(codexSol62))["service_tier"], undefined);
	assert.equal(h.status.get("codex-fast"), "muted:OpenAI priority paused");
	assert.match(h.notices.at(-1) ?? "", /rejected priority.*this branch/);
	await h.cmd("codex-fast", "status", h.uiCtx(codexSol62, manager));
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: inherit; effective: off.*priority rejected/,
	);
	assert.equal((await send(codexSol62))["service_tier"], undefined);
	assert.equal((await send(codexAstra))["service_tier"], "priority");
	assert.equal((await send(rotatedCodexSol62))["service_tier"], "priority");
	await h.cmd("codex-fast", "on", h.uiCtx(codexSol62, manager));
	assert.equal((await send(codexSol62))["service_tier"], "priority");

	await h.cmd("ultrafast", "on --session", h.uiCtx(rotatedCodexSol62, manager));
	assert.equal((await send(rotatedCodexSol62, reject("Ultrafast")))["service_tier"], "ultrafast");
	assert.equal((await send(rotatedCodexSol62))["service_tier"], undefined);
	assert.equal(h.status.get("codex-fast"), "muted:OpenAI ultrafast paused");
	await h.cmd("ultrafast", "on --session", h.uiCtx(rotatedCodexSol62, manager));
	assert.equal((await send(rotatedCodexSol62))["service_tier"], "ultrafast");
	assert.equal(
		(await send(rotatedCodexSol62, { code, message: code }))["service_tier"],
		"ultrafast",
	);
	assert.equal((await send(rotatedCodexSol62))["service_tier"], undefined);
});

await test("a successful Fitch fallback pauses its tier durably on the active branch", async (t) => {
	const h = await useFastModeHarness(t);
	const { rotatedCodexSol62: model } = await loadNativeModels();
	const manager = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
	const ctx = h.uiCtx(model, manager);
	const success = {
		...fauxAssistantMessage("Completed at Standard"),
		provider: model.provider,
		model: model.id,
		api: model.api,
	};
	manager.appendMessage(success);
	const countsBefore = manager.buildSessionContext().messages.length;
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);

	await h.cmd("codex-fast", "ultrafast", ctx);
	const beforePause = manager.getLeafId();
	assert.ok(beforePause !== null);
	for (const rejectedTier of ["priority", "ultrafast"]) {
		assert.equal((await h.openaiWireRequest(model, model, manager))["service_tier"], "ultrafast");
		await h.runHandlers(
			"message_end",
			{
				message: {
					...success,
					diagnostics: [
						{
							type: "service_tier_fallback",
							error: { code: "service_tier_not_allowed", message: "Tier not allowed" },
							details: { rejectedTier },
						},
					],
				},
			},
			ctx,
		);
	}
	assert.equal((await h.openaiWireRequest(model, model, manager))["service_tier"], undefined);
	assert.equal(manager.buildSessionContext().messages.length, countsBefore);
	manager.appendMessage(success);
	const pausedLeaf = manager.getLeafId();
	assert.ok(pausedLeaf !== null);
	await h.runHandlers("session_shutdown", { reason: "reload" }, ctx);

	const reloadLoad = await loadFactory(h.agentDir, fastMode);
	const reopened = SessionManager.open(path);
	const reopenedCtx = h.uiCtx(model, reopened);
	reloadLoad.runtime.appendEntry = (type, data) => {
		reopened.appendCustomEntry(type, data);
	};
	const reloadHandlers = drivenHandlers(soleExtension(reloadLoad));
	const reloadRequest = () =>
		handlerFor(reloadHandlers, "before_provider_request")(
			{ payload: { model: model.id } },
			reopenedCtx,
		);
	await handlerFor(reloadHandlers, "session_start")({ reason: "reload" }, reopenedCtx);
	try {
		assert.equal(await reloadRequest(), undefined);
		reopened.branch(beforePause);
		await handlerFor(reloadHandlers, "session_tree")({}, reopenedCtx);
		assert.equal(
			requireRecord(await reloadRequest(), "branch payload")["service_tier"],
			"ultrafast",
		);
		reopened.branch(pausedLeaf);
		await handlerFor(reloadHandlers, "session_tree")({}, reopenedCtx);
		assert.equal(await reloadRequest(), undefined);

		const fork = SessionManager.forkFrom(path, h.agentDir, join(h.agentDir, "sessions"));
		assert.equal((await h.openaiWireRequest(model, model, fork))["service_tier"], "ultrafast");
		await commandFor(soleExtension(reloadLoad).commands, "codex-fast").handler(
			"ultrafast",
			reopenedCtx,
		);
		assert.equal(
			requireRecord(await reloadRequest(), "cleared payload")["service_tier"],
			"ultrafast",
		);
	} finally {
		await handlerFor(reloadHandlers, "session_shutdown")({ reason: "quit" }, reopenedCtx);
	}
	const resumedAfterClear = SessionManager.open(path);
	await h.runHandlers("session_start", { reason: "resume" }, h.uiCtx(model, resumedAfterClear));
	assert.equal(
		(await h.openaiWireRequest(model, model, resumedAfterClear))["service_tier"],
		"ultrafast",
	);
});

await test("compaction_trigger payloads skip tier injection without clobbering pending rejection tracking", async (t) => {
	const h = await useFastModeHarness(t);
	const { rotatedCodexSol62: model } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const ctx = h.uiCtx(model, manager);
	const compactionPayload = {
		model: model.id,
		input: [{ role: "user", content: "earlier turn" }, { type: "compaction_trigger" }],
	};
	const normalPayload = { model: model.id, input: [{ role: "user", content: "normal turn" }] };
	const rejectedMessage: AssistantMessage = {
		...fauxAssistantMessage(""),
		provider: model.provider,
		model: model.id,
		api: model.api,
		stopReason: "error",
		errorMessage: "service_tier_not_allowed",
	};
	for (const [commandArg, expectedTier] of [
		["on", "priority"],
		["ultrafast", "ultrafast"],
	] as const) {
		await h.cmd("codex-fast", commandArg, ctx);
		assert.equal(await h.requestPayload(model, compactionPayload, manager), undefined);
		await h.runHandlers("message_end", { message: rejectedMessage }, ctx);
		assert.equal(
			requireRecord(await h.requestPayload(model, normalPayload, manager), "normal payload")[
				"service_tier"
			],
			expectedTier,
		);
		assert.equal(await h.requestPayload(model, compactionPayload, manager), undefined);
		await h.runHandlers("message_end", { message: rejectedMessage }, ctx);
		assert.equal(await h.requestPayload(model, normalPayload, manager), undefined);
	}
});

await test("session history scans policy and pauses once on start with deferred images", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra } = await loadNativeModels();
	writeFileSync(h.statePath, JSON.stringify({ enabled: false }));
	const manager = SessionManager.inMemory(h.agentDir);
	for (let i = 0; i < 50; i++) {
		manager.appendCustomEntry("history-fixture", {});
	}
	const entries = t.mock.method(manager, "getEntries");
	const branch = t.mock.method(manager, "getBranch");
	await h.runHandlers("session_start", { reason: "resume" }, h.uiCtx(astra, manager));
	assert.equal(entries.mock.callCount(), 1);
	assert.equal(branch.mock.callCount(), 1);
	assert.deepEqual(entries.mock.calls[0]?.arguments, [{ images: "defer" }]);
	assert.deepEqual(branch.mock.calls[0]?.arguments, [undefined, { images: "defer" }]);
	entries.mock.resetCalls();
	branch.mock.resetCalls();
	for (let i = 0; i < 5; i++) {
		await h.requestPayload(astra, { model: astra.id }, manager);
		await h.runHandlers("model_select", {}, h.uiCtx(astra, manager));
	}
	assert.equal(entries.mock.callCount(), 0);
	assert.equal(branch.mock.callCount(), 0);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
	assert.equal(
		requireRecord(await h.requestPayload(astra, { model: astra.id }, manager), "captured payload")[
			"service_tier"
		],
		"ultrafast",
	);
});
