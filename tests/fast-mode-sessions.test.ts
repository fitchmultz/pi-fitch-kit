import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	FAST_MODE_EXT_PATH,
	getToggleReadCallCount,
	getToggleReadCallsSince,
	loadNativeModels,
	MODELS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("session-scoped Ultrafast overrides isolate sessions, survive resume/reload/tree, and exclude forks", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, rotatedCodexAstra, codexSol62, rotatedCodexSol62 } =
		await loadNativeModels();

	// Real native session storage owns overrides; shared commands never clear them.
	// Existing persisted sessions are used because Pi defers a new session's first
	// disk flush until it has an assistant message.
	const sessionA = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
	sessionA.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "offline fixture" }],
		api: astra.api,
		provider: astra.provider,
		model: astra.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	});
	const sessionB = SessionManager.inMemory(h.agentDir);
	const localCommand = async (args: string, sessionManager = sessionA, model: unknown = astra) => {
		await commandFor(h.commands, "ultrafast").handler(args, h.uiCtx(model, sessionManager));
	};
	await commandFor(h.commands, "codex-fast").handler("on", h.uiCtx(astra));
	const sharedPriority = readFileSync(h.statePath, "utf8");
	await localCommand("on --session");
	assert.equal(
		readFileSync(h.statePath, "utf8"),
		sharedPriority,
		"session activation must not write shared state",
	);
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionB))["service_tier"],
		"priority",
		"another session keeps the shared tier",
	);
	assert.equal(h.status.get("codex-fast"), "accent:session ultrafast requested");
	const tierNotice = h.notices.at(-1);
	assert.ok(tierNotice !== undefined, "expected a tier status notice");
	assert.match(tierNotice, /shared: priority; session: ultrafast; effective: ultrafast/);
	const sessionFile = sessionA.getSessionFile();
	assert.ok(sessionFile !== undefined && sessionFile !== "", "expected a session file");
	const resumed = SessionManager.open(sessionFile);
	assert.equal(
		(await h.openaiWireRequest(codexAstra, rotatedCodexAstra, resumed))["service_tier"],
		"ultrafast",
		"same-ID resume restores the override",
	);
	const reloaded = await discoverAndLoadExtensions([FAST_MODE_EXT_PATH], h.agentDir, h.agentDir);
	assert.deepEqual(reloaded.errors, []);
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
		"a fresh factory reads persisted metadata",
	);
	const forked = SessionManager.forkFrom(sessionFile, h.agentDir, join(h.agentDir, "sessions"));
	assert.notEqual(forked.getSessionId(), sessionA.getSessionId());
	assert.equal(
		(await h.openaiWireRequest(astra, astra, forked))["service_tier"],
		"priority",
		"copied fork entries do not copy the override",
	);
	assert.equal(
		sessionA.buildSessionContext().messages.length,
		1,
		"policy metadata stays out of model context",
	);
	const firstEntry = sessionA.getEntries()[0];
	assert.ok(firstEntry);
	sessionA.branch(firstEntry.id);
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionA))["service_tier"],
		"ultrafast",
		"/tree cannot silently retier the same session",
	);
	await commandFor(h.commands, "fast").handler("off", h.uiCtx(astra, sessionA));
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionA))["service_tier"],
		"ultrafast",
		"global off preserves explicit session on",
	);
	assert.equal((await h.openaiWireRequest(astra, astra, sessionB))["service_tier"], undefined);
	assert.match(h.notices.at(-1) ?? "", /shared: off; session: ultrafast; effective: ultrafast/);
	await localCommand("off --session");
	assert.equal(h.status.get("codex-fast"), "muted:session OpenAI tiers off");
	for (const model of [MODELS.anthropicOpus, MODELS.xai]) {
		await h.runHandlers("model_select", {}, h.uiCtx(model, sessionA));
		assert.equal(
			h.status.get("codex-fast"),
			undefined,
			"local OpenAI off must not label other providers as off",
		);
	}
	await commandFor(h.commands, "ultrafast").handler("", h.uiCtx(astra));
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionA))["service_tier"],
		undefined,
		"session off wins over shared Ultrafast",
	);
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionB))["service_tier"],
		"ultrafast",
		"blank /ultrafast changes shared mode",
	);
	await localCommand("status --session");
	assert.match(h.notices.at(-1) ?? "", /shared: ultrafast; session: off; effective: off/);
	await localCommand("reset --session", sessionA, MODELS.openai);
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionA))["service_tier"],
		"ultrafast",
		"reset resumes the current shared tier even from an unsupported route",
	);
	await localCommand("--session");
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionA))["service_tier"],
		undefined,
		"session toggle disables inherited Ultrafast",
	);
	await commandFor(h.commands, "codex-fast").handler("on", h.uiCtx(astra));
	assert.equal(
		(await h.openaiWireRequest(astra, astra, sessionA))["service_tier"],
		undefined,
		"session off also suppresses kit priority",
	);
	await localCommand("toggle --session");
	assert.equal((await h.openaiWireRequest(astra, astra, sessionA))["service_tier"], "ultrafast");
	await localCommand("off --session", sessionA, rotatedCodexSol62);
	await localCommand("on --session", sessionA, rotatedCodexSol62);
	assert.equal(
		(await h.openaiWireRequest(codexSol62, rotatedCodexSol62, sessionA))["service_tier"],
		"ultrafast",
		"session activation succeeds on gpt-6.2-sol",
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
	assert.equal(
		readFileSync(sessionFile, "utf8"),
		beforeInvalid,
		"invalid activation cannot persist an override",
	);
	assert.equal(readFileSync(h.statePath, "utf8"), beforeInvalidShared);
	await localCommand("reset --session");
	await commandFor(h.commands, "ultrafast").handler("toggle", h.uiCtx(astra));
	assert.equal(
		(await h.openaiWireRequest(astra))["service_tier"],
		"ultrafast",
		"global toggle from priority selects Ultrafast",
	);
	await commandFor(h.commands, "ultrafast").handler("toggle", h.uiCtx(astra));
	assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
});

await test("only requests that inherit OpenAI policy read it, caching unchanged snapshots", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const body = { model: astra.id };
	const localCommand = (args: string) =>
		commandFor(h.commands, "ultrafast").handler(args, h.uiCtx(astra, manager));
	const reads = async (run: () => Promise<unknown>) => {
		const before = getToggleReadCallCount();
		await run();
		return getToggleReadCallsSince(before).filter(({ arguments: [path] }) => path === h.statePath)
			.length;
	};
	const send = () => h.requestPayload(astra, body, manager);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	assert.equal(await reads(send), 1, "a changed shared snapshot is read once");
	assert.equal(await reads(send), 0, "an unchanged shared snapshot stays cached");
	assert.equal(await reads(() => h.requestPayload(MODELS.copilotOpus, body, manager)), 0);
	for (const mode of ["on", "off"]) {
		await localCommand(`${mode} --session`);
		assert.equal(await reads(send), 0, mode);
	}
	assert.equal(await reads(() => localCommand("reset --session")), 0);
	assert.equal(
		await reads(() =>
			commandFor(h.commands, "codex-fast").handler("status", h.uiCtx(astra, manager)),
		),
		0,
	);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
	assert.equal(await reads(send), 1, "an external edit reloads the shared snapshot");
	assert.equal(await reads(send), 0);
});

await test("Codex errors pause only the kit tier actually sent, until a mode change", async (t) => {
	const h = await useFastModeHarness(t);
	const { codexAstra, codexSol62, rotatedCodexSol62 } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const code = "service_tier_not_allowed";
	const reject = (mode: string) => ({
		code,
		message: `${mode} mode isn't available for the selected model in your workspace. Choose Standard speed or another model.`,
	});
	const command = commandFor(h.commands, "codex-fast").handler;
	const localCommand = (args: string, model: Model<Api>) =>
		commandFor(h.commands, "ultrafast").handler(args, h.uiCtx(model, manager));
	const send = (model: Model<Api>, rejection?: { code: string; message: string }) =>
		h.openaiWireRequest(model, model, manager, rejection);

	await command("on", h.uiCtx(codexSol62, manager));
	assert.equal(
		(await send(codexSol62, { code: "other_error", message: "Other error" }))["service_tier"],
		"priority",
	);
	assert.equal((await send(codexSol62, reject("Fast")))["service_tier"], "priority");
	assert.equal((await send(codexSol62))["service_tier"], undefined, "priority must not repeat");
	assert.equal(h.status.get("codex-fast"), "muted:OpenAI priority paused");
	assert.match(h.notices.at(-1) ?? "", /rejected priority.*this branch/);
	await command("status", h.uiCtx(codexSol62, manager));
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: inherit; effective: off.*priority rejected/,
	);
	assert.equal((await send(codexSol62))["service_tier"], undefined, "status must not reset");
	assert.equal((await send(codexAstra))["service_tier"], "priority", "other model is unaffected");
	assert.equal(
		(await send(rotatedCodexSol62))["service_tier"],
		"priority",
		"other provider is unaffected",
	);
	await command("on", h.uiCtx(codexSol62, manager));
	assert.equal((await send(codexSol62))["service_tier"], "priority", "explicit on lets me retry");

	await localCommand("on --session", rotatedCodexSol62);
	assert.equal((await send(rotatedCodexSol62, reject("Ultrafast")))["service_tier"], "ultrafast");
	assert.equal(
		(await send(rotatedCodexSol62))["service_tier"],
		undefined,
		"rejected local Ultrafast must not fall back to shared priority",
	);
	assert.equal(h.status.get("codex-fast"), "muted:OpenAI ultrafast paused");
	await localCommand("on --session", rotatedCodexSol62);
	assert.equal(
		(await send(rotatedCodexSol62))["service_tier"],
		"ultrafast",
		"local on lets me retry",
	);
	assert.equal(
		(await send(rotatedCodexSol62, { code, message: code }))["service_tier"],
		"ultrafast",
	);
	assert.equal((await send(rotatedCodexSol62))["service_tier"], undefined);
});

await test("a successful Fitch fallback pauses its tier durably on the active branch", async (t) => {
	const h = await useFastModeHarness(t);
	const { rotatedCodexSol62 } = await loadNativeModels();
	const model = rotatedCodexSol62;
	const manager = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
	const ctx = h.uiCtx(model, manager);
	const success = {
		...fauxAssistantMessage("Completed at Standard"),
		provider: model.provider,
		model: model.id,
		api: model.api,
	};
	manager.appendMessage(success);
	assert.equal(success.stopReason, "stop");
	const countsBefore = manager.buildSessionContext().messages.length;
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);

	await commandFor(h.commands, "codex-fast").handler("ultrafast", ctx);
	const beforePause = manager.getLeafId();
	assert.ok(beforePause !== null);
	for (const rejectedTier of ["priority", "ultrafast"]) {
		assert.equal(
			(await h.openaiWireRequest(model, model, manager))["service_tier"],
			"ultrafast",
			"a diagnostic about another tier must not pause the one sent",
		);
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
	assert.equal(
		(await h.openaiWireRequest(model, model, manager))["service_tier"],
		undefined,
		"a successful fallback must omit the rejected tier on the next turn",
	);
	assert.equal(
		manager.buildSessionContext().messages.length,
		countsBefore,
		"pauses stay out of model context",
	);
	manager.appendMessage(success);
	const pausedLeaf = manager.getLeafId();
	assert.ok(pausedLeaf !== null);
	await h.runHandlers("session_shutdown", { reason: "reload" }, ctx);

	const reloadLoad = await discoverAndLoadExtensions([FAST_MODE_EXT_PATH], h.agentDir, h.agentDir);
	assert.deepEqual(reloadLoad.errors, []);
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
		assert.equal(await reloadRequest(), undefined, "reload restores the on-disk pause");
		reopened.branch(beforePause);
		await handlerFor(reloadHandlers, "session_tree")({}, reopenedCtx);
		assert.equal(
			requireRecord(await reloadRequest(), "branch payload")["service_tier"],
			"ultrafast",
		);
		reopened.branch(pausedLeaf);
		await handlerFor(reloadHandlers, "session_tree")({}, reopenedCtx);
		assert.equal(
			await reloadRequest(),
			undefined,
			"returning to the paused branch restores the pause",
		);

		const fork = SessionManager.forkFrom(path, h.agentDir, join(h.agentDir, "sessions"));
		assert.equal(
			(await h.openaiWireRequest(model, model, fork))["service_tier"],
			"ultrafast",
			"a new session made by forking the paused branch must not inherit its pause",
		);
		const reloadCommands = soleExtension(reloadLoad).commands;
		await commandFor(reloadCommands, "codex-fast").handler("ultrafast", reopenedCtx);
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
		"the clear entry survives resume",
	);
});

await test("compaction_trigger payloads skip tier injection without clobbering pending rejection tracking", async (t) => {
	const h = await useFastModeHarness(t);
	const { rotatedCodexSol62 } = await loadNativeModels();
	const manager = SessionManager.inMemory(h.agentDir);
	const model = rotatedCodexSol62;
	const ctx = h.uiCtx(model, manager);
	const compactionPayload = {
		model: model.id,
		input: [{ role: "user", content: "earlier turn" }, { type: "compaction_trigger" }],
	};
	const normalPayload = {
		model: model.id,
		input: [{ role: "user", content: "normal turn" }],
	};
	const rejectedMessage = {
		...fauxAssistantMessage(""),
		provider: model.provider,
		model: model.id,
		api: model.api,
		stopReason: "error" as const,
		errorMessage: "service_tier_not_allowed",
	};
	for (const commandArg of ["on", "ultrafast"] as const) {
		const expectedTier = commandArg === "on" ? "priority" : "ultrafast";
		await commandFor(h.commands, "codex-fast").handler(commandArg, ctx);
		assert.equal(
			await h.requestPayload(model, compactionPayload, manager),
			undefined,
			`compaction_trigger must skip ${expectedTier} injection`,
		);
		// A compaction_trigger with no prior pending request must not arm rejection tracking.
		await h.runHandlers("message_end", { message: rejectedMessage }, ctx);
		assert.equal(
			requireRecord(await h.requestPayload(model, normalPayload, manager), "normal payload")[
				"service_tier"
			],
			expectedTier,
			`normal request must still receive ${expectedTier} after an un-pending compaction_trigger`,
		);
		// Now this.pending holds expectedTier from normalPayload. An interleaved compaction_trigger
		// must not inject service_tier and must leave this.pending intact for the upcoming message_end.
		assert.equal(
			await h.requestPayload(model, compactionPayload, manager),
			undefined,
			`interleaved compaction_trigger must skip ${expectedTier} injection`,
		);
		await h.runHandlers("message_end", { message: rejectedMessage }, ctx);
		assert.equal(
			await h.requestPayload(model, normalPayload, manager),
			undefined,
			`${expectedTier} rejection must still pause after an interleaved compaction_trigger`,
		);
	}
});

await test("large session history scans policy and pauses once with deferred images", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra } = await loadNativeModels();
	writeFileSync(h.statePath, JSON.stringify({ enabled: false }));
	// History size must not multiply repeated request/status work, including a missing override.
	for (const count of [781, 43_000]) {
		const manager = SessionManager.inMemory(h.agentDir);
		for (let i = 0; i < count; i++) {
			manager.appendCustomEntry("history-fixture", {});
		}
		const entries = t.mock.method(manager, "getEntries");
		const branch = t.mock.method(manager, "getBranch");
		await h.runHandlers("session_start", { reason: "resume" }, h.uiCtx(astra, manager));
		assert.equal(entries.mock.callCount(), 1, "Session policy bootstraps once");
		assert.equal(branch.mock.callCount(), 1, "Pauses are restored once from the active branch");
		assert.deepEqual(
			entries.mock.calls[0]?.arguments,
			[{ images: "defer" }],
			"Session policy scan passes { images: 'defer' } to getEntries()",
		);
		assert.deepEqual(
			branch.mock.calls[0]?.arguments,
			[undefined, { images: "defer" }],
			"Pause restoration passes (undefined, { images: 'defer' }) to getBranch()",
		);
		entries.mock.resetCalls();
		branch.mock.resetCalls();
		for (let i = 0; i < 100; i++) {
			await h.requestPayload(astra, { model: astra.id }, manager);
			await h.runHandlers("model_select", {}, h.uiCtx(astra, manager));
		}
		assert.equal(entries.mock.callCount(), 0, "Requests/status retain known-absent session policy");
		assert.equal(branch.mock.callCount(), 0, "Requests/status do not rescan for pauses");
		const before = readFileSync(h.statePath, "utf8");
		writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
		assert.equal(
			requireRecord(
				await h.requestPayload(astra, { model: astra.id }, manager),
				"captured payload",
			)["service_tier"],
			"ultrafast",
			"Shared billing policy is still read on the next request",
		);
		writeFileSync(h.statePath, before);
		entries.mock.restore();
		branch.mock.restore();
	}
});
