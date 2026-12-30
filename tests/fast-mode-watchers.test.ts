import assert from "node:assert/strict";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	type SessionShutdownEvent,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	FAST_MODE_EXT_PATH,
	GATEWAY_GOOGLE,
	GATEWAY_OPUS,
	getLastStateDirWatchTarget,
	getToggleReadCallCount,
	getToggleStatCallCount,
	GOOGLE_NEON,
	loadNativeModels,
	MODELS,
	openStateWatchers,
	statWatchers,
	useFastModeHarness,
	waitFor,
	withPlatform,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, requireRecord } from "./support/test-harness.test-support.ts";

await test("event-driven state watchers react to external edits, ignore unrelated files, and release handles on headless/shutdown", async (t) => {
	const h = await useFastModeHarness(t);
	const watcherBaseline = statWatchers();

	// Event-driven directory watching must use zero StatWatcher pollers while active,
	// react to external shared-file edits, ignore unrelated agentDir writes, and stop on shutdown.
	writeFileSync(h.anthropicStatePath, JSON.stringify({ enabled: false }));
	await h.runHandlers("session_start", {}, h.uiCtx(GATEWAY_OPUS));
	await h.runHandlers("session_start", {}, h.uiCtx(GATEWAY_OPUS));
	assert.equal(
		openStateWatchers.size,
		1,
		"repeated session_start must close the previous FSWatcher instead of stacking handles",
	);
	assert.equal(statWatchers(), watcherBaseline, "UI sessions must not start StatWatcher pollers");
	assert.equal(h.status.get("anthropic-fast"), undefined);
	const [watcher] = openStateWatchers;
	assert.ok(watcher);
	const unrelated = "auth.json.lock";
	let readsBeforeUnrelated: number | undefined;
	let readsAfterUnrelated: number | undefined;
	let statsBeforeUnrelated: number | undefined;
	let statsAfterUnrelated: number | undefined;
	watcher.prependListener("change", (_event, filename: unknown) => {
		if (filename === unrelated) {
			readsBeforeUnrelated = getToggleReadCallCount();
			statsBeforeUnrelated = getToggleStatCallCount();
		}
	});
	watcher.on("change", (_event, filename: unknown) => {
		if (filename === unrelated) {
			readsAfterUnrelated = getToggleReadCallCount();
			statsAfterUnrelated = getToggleStatCallCount();
		}
	});
	// macOS can miss writes made immediately after fs.watch() returns. Keep probing
	// until an OS event reaches this watcher before replacing either state file.
	await waitFor(() => {
		if (readsAfterUnrelated !== undefined) {
			return true;
		}
		writeFileSync(join(h.agentDir, unrelated), "{}\n");
		return false;
	}, "an unrelated directory event");
	assert.equal(
		readsAfterUnrelated,
		readsBeforeUnrelated,
		"unrelated agentDir writes (e.g. auth.json.lock) must not re-read shared tier files",
	);
	assert.equal(
		statsAfterUnrelated,
		statsBeforeUnrelated,
		"unrelated agentDir writes must not stat shared tier files",
	);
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
	await h.runHandlers("session_start", {}, { ...h.uiCtx(GATEWAY_GOOGLE), hasUI: false });
	assert.equal(openStateWatchers.size, 0, "headless session_start must close open FSWatchers");
	await h.runHandlers("session_start", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(openStateWatchers.size, 1, "UI session_start must open one FSWatcher");
	await h.runHandlers("session_shutdown", {}, h.uiCtx(GATEWAY_OPUS));
	assert.equal(
		openStateWatchers.size,
		0,
		"session_shutdown must close the active FSWatcher handle",
	);
	assert.equal(
		statWatchers(),
		watcherBaseline,
		"session shutdown must release state-file watchers",
	);
});

// statSync errors such as ELOOP symlink loops must preserve toggle defaults without throwing,
// including on unnamed watcher callbacks, and recover once valid files replace the broken links.
await test("stat failures (ELOOP) preserve toggle defaults and recover once accessible", async (t) => {
	const h = await useFastModeHarness(t);
	const brokenPaths = [h.anthropicStatePath, h.statePath, h.googleStatePath];
	const backup = new Map<string, string>();
	for (const file of brokenPaths) {
		try {
			backup.set(file, readFileSync(file, "utf8"));
		} catch {
			// File did not exist before the ELOOP check.
		}
		rmSync(file, { force: true });
		symlinkSync(file, file);
	}
	try {
		await h.runHandlers("session_start", {}, h.uiCtx(GATEWAY_OPUS));
		const [activeWatcher] = openStateWatchers;
		assert.ok(activeWatcher);
		// Trigger the unnamed-filename watcher path (`filename === null`) while statSync throws ELOOP.
		activeWatcher.emit("change", "change", null);
		assert.equal((await h.fastRequest("anthropic", "claude-opus-5")).payload?.["speed"], undefined);
		assert.equal(
			await h.requestPayload(MODELS.openai, { model: MODELS.openai.id }, h.defaultSession),
			undefined,
		);
		assert.equal((await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"], undefined);

		// Replacing broken symlinks with valid JSON must recover on the next read without restart.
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
	} finally {
		await h.runHandlers("session_shutdown", {}, h.uiCtx(GATEWAY_OPUS));
		for (const file of brokenPaths) {
			rmSync(file, { force: true });
			const prior = backup.get(file);
			if (prior !== undefined) {
				writeFileSync(file, prior);
			}
		}
	}
});

await test("session agentDir isolates every command, request, and watcher from the process default", async (t) => {
	const h = await useFastModeHarness(t);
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
	t.after(async () => {
		h.flags.set("fast", false);
		await h.runHandlers("session_shutdown", {}, scoped(astra));
	});
	h.flags.set("fast", true);
	await h.runHandlers("session_start", { reason: "startup" }, scoped(astra));
	h.flags.set("fast", false);
	assert.equal(await send(astra, first), "priority");
	await commandFor(h.commands, "ultrafast").handler("on", scoped(astra));
	await commandFor(h.commands, "xai-fast").handler("on", scoped(MODELS.xai));
	await commandFor(h.commands, "google-tier").handler("flex", scoped(GOOGLE_NEON));
	await commandFor(h.commands, "anthropic-fast").handler("on", scoped(nativeOpus));
	assert.deepEqual(readdirSync(first).sort(), [
		"anthropic-fast.json",
		"google-tier.json",
		"openai-codex-fast.json",
		"xai-fast.json",
	]);
	const fast = await h.fastRequest(nativeOpus.provider, nativeOpus.id);
	assert.equal(fast.payload?.["speed"], "fast");
	assert.ok(fast.beta.includes("fast-mode-2026-02-01"));
	for (const [model, tier] of [
		[astra, "ultrafast"],
		[MODELS.xai, "priority"],
		[GOOGLE_NEON, "flex"],
	] as const) {
		assert.equal(await send(model, first), tier);
		assert.equal(await send(model, second), undefined);
	}
	assert.equal(openStateWatchers.size, 1);
	assert.equal(getLastStateDirWatchTarget(), second);
	assert.equal(h.status.get("google-tier"), undefined);
	await h.runHandlers("session_start", { reason: "resume" }, scoped(nativeOpus, second));
	assert.equal(
		(await h.fastRequest(nativeOpus.provider, nativeOpus.id)).payload?.["speed"],
		undefined,
	);
	assert.equal(h.status.get("anthropic-fast"), undefined);
	await h.runHandlers("session_start", { reason: "resume" }, scoped(GOOGLE_NEON));
	assert.equal(h.status.get("google-tier"), "accent:Google flex");
	assert.equal(getLastStateDirWatchTarget(), first);
	assert.deepEqual(readdirSync(second), []);
});

await test("createStateWatcher stop({ abandon: true }) detaches and unrefs without calling close()", async (t) => {
	const h = await useFastModeHarness(t);
	const { createStateWatcher } = await import("../extensions/fast-mode-policy.ts");
	const dir = mkdtempSync(join(h.agentDir, "abandon-watcher-"));
	let changes = 0;
	const sw = createStateWatcher(
		() => [join(dir, "state.json")],
		() => {
			changes += 1;
		},
	);
	sw.start(true);
	assert.equal(openStateWatchers.size, 1);
	const [abandoned] = openStateWatchers;
	assert.ok(abandoned);
	const closeSpy = t.mock.method(abandoned, "close");
	const removeAllSpy = t.mock.method(abandoned, "removeAllListeners");
	const unrefSpy = t.mock.method(abandoned, "unref");
	try {
		sw.stop({ abandon: true });
		assert.equal(closeSpy.mock.callCount(), 0, "abandon must not call FSWatcher.close()");
		assert.equal(openStateWatchers.has(abandoned), true);
		assert.equal(removeAllSpy.mock.callCount(), 1, "abandon must remove all watcher listeners");
		assert.equal(unrefSpy.mock.callCount(), 1, "abandon must unref the watcher");
		assert.equal(abandoned.listenerCount("change"), 0);
		assert.equal(abandoned.listenerCount("error"), 1);
		assert.doesNotThrow(
			() => abandoned.emit("error", new Error("EIO")),
			"abandoned watcher must swallow subsequent error events",
		);
		abandoned.emit("change", "change", "state.json");
		assert.equal(changes, 0, "abandoned watcher must not invoke onChange");
	} finally {
		abandoned.close();
	}

	for (const stopArg of [undefined, { abandon: false }] as const) {
		sw.start(true);
		const [closedWatcher] = openStateWatchers;
		assert.ok(closedWatcher);
		const closedSpy = t.mock.method(closedWatcher, "close");
		sw.stop(stopArg);
		assert.equal(closedSpy.mock.callCount(), 1, "non-abandon stop must call FSWatcher.close()");
		assert.equal(openStateWatchers.size, 0);
	}
});

await test("session_shutdown closes FSWatcher for unmarked or non-darwin teardown", async (t) => {
	const h = await useFastModeHarness(t);
	await withPlatform("darwin", async () => {
		for (const event of [
			{ reason: "quit", processExiting: false },
			{ reason: "reload" },
			{ reason: "new" },
			{ reason: "resume" },
			{ reason: "fork" },
		] as const) {
			await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(GATEWAY_OPUS));
			assert.equal(openStateWatchers.size, 1);
			await h.runHandlers("session_shutdown", event, h.uiCtx(GATEWAY_OPUS));
			assert.equal(
				openStateWatchers.size,
				0,
				`darwin shutdown (${JSON.stringify(event)}) must close the FSWatcher`,
			);
		}
	});

	await withPlatform("linux", async () => {
		await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(GATEWAY_OPUS));
		assert.equal(openStateWatchers.size, 1);
		await h.runHandlers(
			"session_shutdown",
			{ reason: "quit", processExiting: true },
			h.uiCtx(GATEWAY_OPUS),
		);
		assert.equal(
			openStateWatchers.size,
			0,
			"non-darwin processExiting quit must still close the FSWatcher",
		);
	});
});

for (const [name, cliExit] of [
	["SDK disposal", false],
	["CLI-style disposal", true],
] as const) {
	await test(`AgentSessionRuntime ${name} releases fast-mode's darwin FSWatcher`, async (t) => {
		const h = await useFastModeHarness(t);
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
						additionalExtensionPaths: [FAST_MODE_EXT_PATH],
						extensionFactories: [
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
				cwd: h.agentDir,
				agentDir: h.agentDir,
				sessionManager: SessionManager.inMemory(h.agentDir),
			},
		);
		let disposalStarted = false;
		t.after(async () => {
			if (!disposalStarted) {
				await runtime.dispose();
			}
		});
		try {
			await runtime.session.bindExtensions({
				mode: "tui",
				uiContext: runtime.session.extensionRunner.createContext().ui,
				onError: ({ error }) => assert.fail(error),
			});
			assert.equal(openStateWatchers.size, 1);
			const [runtimeWatcher] = openStateWatchers;
			assert.ok(runtimeWatcher);
			const close = t.mock.method(runtimeWatcher, "close");
			const unref = t.mock.method(runtimeWatcher, "unref");
			const detach = t.mock.method(runtimeWatcher, "removeAllListeners");
			await withPlatform("darwin", async () => {
				disposalStarted = true;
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
				assert.equal(close.mock.callCount(), 0, "process exit must not close the darwin watcher");
				assert.equal(unref.mock.callCount(), 1);
				assert.equal(detach.mock.callCount(), 1);
				assert.equal(runtimeWatcher.listenerCount("change"), 0);
				assert.equal(runtimeWatcher.listenerCount("error"), 1);
				assert.doesNotThrow(() => runtimeWatcher.emit("error", new Error("EIO")));
			} else {
				assert.equal(close.mock.callCount(), 1, "unmarked disposal must close the watcher");
				assert.equal(openStateWatchers.size, 0);
			}
		} finally {
			for (const remainingWatcher of openStateWatchers) {
				remainingWatcher.close();
			}
		}
	});
}
