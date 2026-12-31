import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	type SessionShutdownEvent,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import fastMode from "../extensions/fast-mode.ts";
import { createStateWatcher } from "../extensions/fast-mode-policy.ts";
import {
	GATEWAY_GOOGLE,
	GOOGLE_NEON,
	loadNativeModels,
	MODELS,
	spyStateWatchers,
	spyToggleReads,
	spyToggleStats,
	statWatchers,
	useFastModeHarness,
	waitFor,
	withPlatform,
} from "./support/fast-mode-harness.test-support.ts";
import { requireRecord } from "./support/test-harness.test-support.ts";

await test("event-driven state watchers react to external edits, ignore unrelated files, rebind on PI_CODING_AGENT_DIR change, and release handles", async (t) => {
	const h = await useFastModeHarness(t);
	const watchers = spyStateWatchers(t);
	const toggleReads = spyToggleReads(t);
	const toggleStats = spyToggleStats(t);
	const watcherBaseline = statWatchers();

	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: false }));
	await h.runHandlers("session_start", {}, h.uiCtx(MODELS.gatewayOpus));
	await h.runHandlers("session_start", {}, h.uiCtx(MODELS.gatewayOpus));
	assert.equal(watchers.open.size, 1);
	assert.equal(statWatchers(), watcherBaseline);
	assert.equal(h.status.get("anthropic-fast"), undefined);

	const [watcher] = watchers.open;
	assert.ok(watcher);
	const unrelated = "auth.json.lock";
	let readsBefore: number | undefined;
	let readsAfter: number | undefined;
	let statsBefore: number | undefined;
	let statsAfter: number | undefined;
	watcher.prependListener("change", (_event, filename: unknown) => {
		if (filename === unrelated) {
			readsBefore = toggleReads.count();
			statsBefore = toggleStats.count();
		}
	});
	watcher.on("change", (_event, filename: unknown) => {
		if (filename === unrelated) {
			readsAfter = toggleReads.count();
			statsAfter = toggleStats.count();
		}
	});
	await waitFor(() => {
		if (readsAfter !== undefined) {
			return true;
		}
		writeFileSync(join(h.agentDir, unrelated), "{}\n");
		return false;
	}, "unrelated directory event");
	assert.equal(readsAfter, readsBefore);
	assert.equal(statsAfter, statsBefore);

	const externalState = join(h.agentDir, ".external-state");
	writeFileSync(externalState, JSON.stringify({ enabled: true }));
	renameSync(externalState, h.anthropicStatePath);
	await waitFor(() => h.status.get("anthropic-fast") === "accent:fast", "Anthropic footer refresh");

	await h.runHandlers("model_select", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(h.status.get("google-tier"), undefined);
	writeFileSync(externalState, JSON.stringify({ tier: "flex" }));
	renameSync(externalState, h.googleStatePath);
	await waitFor(
		() => h.status.get("google-tier") === "accent:Google flex",
		"Google footer refresh",
	);

	// Rebinding on PI_CODING_AGENT_DIR switch replaces the handle and updates footer immediately.
	const altDir = mkdtempSync(join(tmpdir(), "pi-kit-agent-alt-"));
	t.after(() => rmSync(altDir, { recursive: true, force: true }));
	writeFileSync(join(altDir, "google-tier.json"), JSON.stringify({ tier: "priority" }));
	process.env["PI_CODING_AGENT_DIR"] = altDir;
	await h.runHandlers(
		"before_provider_request",
		{ payload: { config: {} } },
		h.uiCtx(GATEWAY_GOOGLE),
	);
	assert.equal(watchers.open.size, 1);
	assert.equal(h.status.get("google-tier"), "accent:Google priority");

	const altProbe = ".watcher-probe";
	let altReady = false;
	for (const altWatcher of watchers.open) {
		altWatcher.on("change", (_event, filename: unknown) => {
			if (filename === altProbe) {
				altReady = true;
			}
		});
	}
	await waitFor(() => {
		if (altReady) {
			return true;
		}
		writeFileSync(join(altDir, altProbe), "{}\n");
		return false;
	}, "rebound altDir watcher readiness");
	const altExternal = join(altDir, ".external-google-tier");
	writeFileSync(altExternal, JSON.stringify({ tier: "flex" }));
	renameSync(altExternal, join(altDir, "google-tier.json"));
	await waitFor(
		() => h.status.get("google-tier") === "accent:Google flex",
		"rebound Google watcher refresh",
	);
	const oldExternal = join(h.agentDir, ".external-google-tier");
	writeFileSync(oldExternal, JSON.stringify({ tier: "priority" }));
	renameSync(oldExternal, join(h.agentDir, "google-tier.json"));
	await delay(80);
	assert.equal(h.status.get("google-tier"), "accent:Google flex");

	await h.runHandlers("session_start", {}, { ...h.uiCtx(GATEWAY_GOOGLE), hasUI: false });
	assert.equal(watchers.open.size, 0);
	await h.runHandlers("session_start", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(watchers.open.size, 1);
	await h.runHandlers("session_shutdown", {}, h.uiCtx(MODELS.gatewayOpus));
	assert.equal(watchers.open.size, 0);
	assert.equal(statWatchers(), watcherBaseline);
});

await test("stat failures (ELOOP) preserve toggle defaults and recover once accessible", async (t) => {
	const h = await useFastModeHarness(t);
	const watchers = spyStateWatchers(t);
	const brokenPaths = [h.anthropicStatePath, h.statePath, h.googleStatePath];
	for (const file of brokenPaths) {
		symlinkSync(file, file);
	}
	await h.runHandlers("session_start", {}, h.uiCtx(MODELS.gatewayOpus));
	const [activeWatcher] = watchers.open;
	assert.ok(activeWatcher);
	activeWatcher.emit("change", "change", null);
	assert.equal((await h.fastRequest("anthropic", "claude-opus-5")).payload?.["speed"], undefined);
	assert.equal(
		await h.requestPayload(MODELS.openai, { model: MODELS.openai.id }, h.defaultSession),
		undefined,
	);
	assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);

	for (const file of brokenPaths) {
		rmSync(file, { force: true });
	}
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.statePath, JSON.stringify({ enabled: true }));
	writeFileSync(h.googleStatePath, JSON.stringify({ tier: "flex" }));
	assert.equal((await h.fastRequest("anthropic", "claude-opus-5")).payload?.["speed"], "fast");
	assert.equal(
		requireRecord(
			await h.requestPayload(MODELS.openai, { model: MODELS.openai.id }, h.defaultSession),
			"recovered openai payload",
		)["service_tier"],
		"priority",
	);
	assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], "flex");
});

await test("session agentDir isolates every command, request, and watcher from the process default", async (t) => {
	const h = await useFastModeHarness(t);
	const watchers = spyStateWatchers(t);
	const { astra, nativeOpus } = await loadNativeModels();
	const first = mkdtempSync(join(h.agentDir, "sdk-a-"));
	const second = mkdtempSync(join(h.agentDir, "sdk-b-"));
	const manager = SessionManager.inMemory(first);
	const scoped = (model: unknown, dir = first) => ({ ...h.uiCtx(model, manager), agentDir: dir });
	const send = async (model: unknown, dir: string) => {
		for (const handler of h.handlers["before_provider_request"] ?? []) {
			const result = await handler({ payload: { model: astra.id } }, scoped(model, dir));
			if (result !== undefined) {
				return requireRecord(result, "tier payload")["service_tier"];
			}
		}
		return;
	};
	t.after(() => {
		h.flags.set("fast", false);
	});
	h.flags.set("fast", true);
	await h.runHandlers("session_start", { reason: "startup" }, scoped(astra));
	h.flags.set("fast", false);
	assert.equal(await send(astra, first), "priority");
	await h.cmd("ultrafast", "on", scoped(astra));
	await h.cmd("xai-fast", "on", scoped(MODELS.xai));
	await h.cmd("google-tier", "flex", scoped(GOOGLE_NEON));
	await h.cmd("anthropic-fast", "on", scoped(nativeOpus));
	assert.deepEqual(readdirSync(first).sort(), [
		"anthropic-fast.json",
		"google-tier.json",
		"openai-codex-fast.json",
		"xai-fast.json",
	]);
	const fast = await h.fastRequest(nativeOpus.provider, nativeOpus.id);
	assert.equal(fast.payload?.["speed"], "fast");
	for (const [model, tier] of [
		[astra, "ultrafast"],
		[MODELS.xai, "priority"],
		[GOOGLE_NEON, "flex"],
	] as const) {
		assert.equal(await send(model, first), tier);
		assert.equal(await send(model, second), undefined);
	}
	assert.equal(watchers.open.size, 1);
	assert.equal(watchers.lastTarget(), second);
	assert.equal(h.status.get("google-tier"), undefined);
	await h.runHandlers("session_start", { reason: "resume" }, scoped(nativeOpus, second));
	assert.equal(
		(await h.fastRequest(nativeOpus.provider, nativeOpus.id)).payload?.["speed"],
		undefined,
	);
	assert.equal(h.status.get("anthropic-fast"), undefined);
	await h.runHandlers("session_start", { reason: "resume" }, scoped(GOOGLE_NEON));
	assert.equal(h.status.get("google-tier"), "accent:Google flex");
	assert.equal(watchers.lastTarget(), first);
	assert.deepEqual(readdirSync(second), []);
});

await test("createStateWatcher stop({ abandon: true }) detaches and unrefs without calling close()", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-kit-abandon-watcher-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const watchers = spyStateWatchers(t);
	let changes = 0;
	const sw = createStateWatcher(
		() => [join(dir, "state.json")],
		() => {
			changes += 1;
		},
	);
	sw.start(true);
	assert.equal(watchers.open.size, 1);
	const [abandoned] = watchers.open;
	assert.ok(abandoned);
	const closeSpy = t.mock.method(abandoned, "close");
	const removeAllSpy = t.mock.method(abandoned, "removeAllListeners");
	const unrefSpy = t.mock.method(abandoned, "unref");
	try {
		sw.stop({ abandon: true });
		assert.equal(closeSpy.mock.callCount(), 0);
		assert.equal(watchers.open.has(abandoned), true);
		assert.equal(removeAllSpy.mock.callCount(), 1);
		assert.equal(unrefSpy.mock.callCount(), 1);
		assert.equal(abandoned.listenerCount("change"), 0);
		assert.equal(abandoned.listenerCount("error"), 1);
		assert.doesNotThrow(() => abandoned.emit("error", new Error("EIO")));
		abandoned.emit("change", "change", "state.json");
		assert.equal(changes, 0);
	} finally {
		abandoned.close();
	}

	for (const stopArg of [undefined, { abandon: false }] as const) {
		sw.start(true);
		const [closedWatcher] = watchers.open;
		assert.ok(closedWatcher);
		const closedSpy = t.mock.method(closedWatcher, "close");
		sw.stop(stopArg);
		assert.equal(closedSpy.mock.callCount(), 1);
		assert.equal(watchers.open.size, 0);
	}
});

await test("session_shutdown closes FSWatcher except on darwin processExiting quit", async (t) => {
	const h = await useFastModeHarness(t);
	const watchers = spyStateWatchers(t);
	await withPlatform("darwin", async () => {
		for (const event of [
			{ reason: "quit", processExiting: false },
			{ reason: "reload" },
			{ reason: "new" },
			{ reason: "resume" },
			{ reason: "fork" },
		] as const) {
			await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(MODELS.gatewayOpus));
			assert.equal(watchers.open.size, 1);
			await h.runHandlers("session_shutdown", event, h.uiCtx(MODELS.gatewayOpus));
			assert.equal(watchers.open.size, 0);
		}
		await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(MODELS.gatewayOpus));
		const [abandoned] = watchers.open;
		assert.ok(abandoned);
		const closeSpy = t.mock.method(abandoned, "close");
		try {
			await h.runHandlers(
				"session_shutdown",
				{ reason: "quit", processExiting: true },
				h.uiCtx(MODELS.gatewayOpus),
			);
			assert.equal(closeSpy.mock.callCount(), 0);
			assert.equal(watchers.open.has(abandoned), true);
		} finally {
			abandoned.close();
		}
	});

	await withPlatform("linux", async () => {
		await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(MODELS.gatewayOpus));
		assert.equal(watchers.open.size, 1);
		await h.runHandlers(
			"session_shutdown",
			{ reason: "quit", processExiting: true },
			h.uiCtx(MODELS.gatewayOpus),
		);
		assert.equal(watchers.open.size, 0);
	});
});

for (const [name, cliExit] of [
	["SDK disposal", false],
	["CLI-style disposal", true],
] as const) {
	await test(`AgentSessionRuntime ${name} releases fast-mode's darwin FSWatcher`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-kit-fast-mode-rt-"));
		const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
		process.env["PI_CODING_AGENT_DIR"] = dir;
		const watchers = spyStateWatchers(t);
		const shutdownEvents: SessionShutdownEvent[] = [];
		const runtime = await createAgentSessionRuntime(
			async ({ cwd, agentDir: runtimeAgentDir, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd,
					agentDir: runtimeAgentDir,
					settingsManager: SettingsManager.inMemory(),
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						extensionFactories: [
							fastMode,
							(pi) => {
								pi.on("session_shutdown", (event) => {
									shutdownEvents.push(event);
								});
							},
						],
					},
				});
				return {
					...(await createAgentSessionFromServices({ services, sessionManager })),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{
				cwd: dir,
				agentDir: dir,
				sessionManager: SessionManager.inMemory(dir),
			},
		);
		let disposalStarted = false;
		try {
			await runtime.session.bindExtensions({
				mode: "tui",
				uiContext: runtime.session.extensionRunner.createContext().ui,
				onError: ({ error }) => assert.fail(error),
			});
			assert.equal(watchers.open.size, 1);
			const [runtimeWatcher] = watchers.open;
			assert.ok(runtimeWatcher);
			const close = t.mock.method(runtimeWatcher, "close");
			const unref = t.mock.method(runtimeWatcher, "unref");
			const detach = t.mock.method(runtimeWatcher, "removeAllListeners");
			disposalStarted = true;
			await withPlatform("darwin", async () => {
				if (cliExit) {
					// Fitch Pi's unmanaged CLI passes a disposition callback and the exit marker.
					// Official Pi declares no parameters and ignores the extra options at runtime.
					const dispose: (options: {
						disposition: () => undefined;
						processExiting: true;
					}) => Promise<void> = runtime.dispose.bind(runtime);
					await dispose({ disposition: () => undefined, processExiting: true });
				} else {
					await runtime.dispose();
				}
			});

			assert.equal(shutdownEvents.length, 1);
			const [observed] = shutdownEvents;
			assert.ok(observed);
			assert.equal(observed.reason, "quit");
			const marker: unknown = "processExiting" in observed ? observed.processExiting : undefined;
			const processExiting = marker === true;
			if (!cliExit) {
				assert.equal(processExiting, false, "SDK disposal must not mark process exit");
			} else if (process.env["PI_COMPAT_HOST"] === "fork") {
				assert.equal(processExiting, true, "Fitch Pi must emit the process exit marker");
			}

			if (processExiting) {
				assert.equal(close.mock.callCount(), 0);
				assert.equal(unref.mock.callCount(), 1);
				assert.equal(detach.mock.callCount(), 1);
				assert.equal(runtimeWatcher.listenerCount("change"), 0);
				assert.equal(runtimeWatcher.listenerCount("error"), 1);
				assert.doesNotThrow(() => runtimeWatcher.emit("error", new Error("EIO")));
			} else {
				assert.equal(close.mock.callCount(), 1);
				assert.equal(watchers.open.size, 0);
			}
		} finally {
			if (!disposalStarted) {
				await runtime.dispose();
			}
			for (const remainingWatcher of watchers.open) {
				remainingWatcher.close();
			}
			if (prevAgentDir === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
