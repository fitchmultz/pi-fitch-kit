import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextCheck, setTimeout as delay } from "node:timers/promises";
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

function fixture(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-kit-state-watch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function atomicWrite(path: string, state: object): void {
	const temp = `${path}.tmp`;
	writeFileSync(temp, JSON.stringify(state));
	renameSync(temp, path);
}

for (const platform of ["darwin", "linux"] as const) {
	await test(`${platform}: external saves refresh footers, rebind, and stop with the UI`, async (t) => {
		const h = await useFastModeHarness(t);
		const watches = spyStateWatchers(t);
		const anthropic = h.uiCtx(MODELS.gatewayOpus);
		const google = h.uiCtx(GATEWAY_GOOGLE);
		const nativeFileWatch = platform === "darwin";
		await withPlatform(platform, async () => {
			atomicWrite(h.anthropicStatePath, { enabled: false });
			await h.runHandlers("session_start", {}, anthropic);
			await h.runHandlers("session_start", {}, anthropic);
			assert.deepEqual(watches.targets(), [nativeFileWatch ? h.anthropicStatePath : h.agentDir]);
			assert.equal(h.status.get("anthropic-fast"), undefined);

			if (!nativeFileWatch) {
				// Wait for asynchronous FSEvents registration when exercising the directory path on macOS.
				let unrelated = false;
				const reads = spyToggleReads(t);
				const stats = spyToggleStats(t);
				const [watcher] = watches.open.keys();
				assert.ok(watcher);
				let before: number[] = [];
				watcher.prependListener("change", (_event, name) => {
					if (name === "unrelated") {
						before = [reads.count(), stats.count()];
					}
				});
				watcher.on("change", (_event, name) => {
					if (name === "unrelated") {
						assert.deepEqual([reads.count(), stats.count()], before);
						unrelated = true;
					}
				});
				await waitFor(() => {
					if (!unrelated) {
						writeFileSync(join(h.agentDir, "unrelated"), "");
					}
					return unrelated;
				}, "unrelated directory event");
			}

			atomicWrite(h.anthropicStatePath, { enabled: true });
			await waitFor(() => h.status.get("anthropic-fast") === "accent:fast", "atomic save");
			rmSync(h.anthropicStatePath);
			await waitFor(() => h.status.get("anthropic-fast") === undefined, "removal");
			atomicWrite(h.anthropicStatePath, { enabled: true });
			await waitFor(() => h.status.get("anthropic-fast") === "accent:fast", "recreation");

			await h.runHandlers("model_select", {}, google);
			atomicWrite(h.googleStatePath, { tier: "flex" });
			await waitFor(() => h.status.get("google-tier") === "accent:Google flex", "initial creation");
			writeFileSync(h.googleStatePath, '{"tier":"priority"}');
			await waitFor(
				() => h.status.get("google-tier") === "accent:Google priority",
				"in-place edit",
			);

			const alt = fixture(t);
			const altGoogle = join(alt, "google-tier.json");
			atomicWrite(altGoogle, { tier: "flex" });
			process.env["PI_CODING_AGENT_DIR"] = alt;
			await h.runHandlers("before_provider_request", { payload: { config: {} } }, google);
			assert.deepEqual([...watches.open.values()], [nativeFileWatch ? altGoogle : alt]);
			assert.equal(h.status.get("google-tier"), "accent:Google flex");

			await h.runHandlers("session_start", {}, { ...google, hasUI: false });
			assert.equal(watches.open.size, 0);
			await h.runHandlers("session_start", {}, google);
			await h.runHandlers("session_shutdown", { reason: "reload" }, google);
			assert.equal(watches.open.size, 0);
		});
	});
}

await test("Darwin: idle parent replacement and symlink retarget follow new files, ignore siblings, and stop polling on rebind or shutdown", async (t) => {
	const h = await useFastModeHarness(t);
	const root = fixture(t);
	const watches = spyStateWatchers(t);
	const stat = t.mock.method(fs, "statSync");
	const lstat = t.mock.method(fs, "lstatSync");
	syncBuiltinESMExports();
	t.after(() => {
		stat.mock.restore();
		lstat.mock.restore();
		syncBuiltinESMExports();
	});
	const target = join(h.agentDir, "google-tier.json");
	for (const path of [h.anthropicStatePath, h.statePath, h.xaiStatePath, target]) {
		atomicWrite(path, {});
	}
	const google = h.uiCtx(GATEWAY_GOOGLE);
	const statuses = t.mock.method(google.ui, "setStatus");
	const parentChecks = (path: string) =>
		stat.mock.calls.filter(({ arguments: [arg] }) => arg === path).length;
	const waitForParentTick = async (path: string) => {
		const before = parentChecks(path);
		await waitFor(() => parentChecks(path) > before, "parent stat tick");
	};

	await withPlatform("darwin", async () => {
		const statWatcherBaseline = statWatchers();
		await h.runHandlers("session_start", { reason: "startup" }, google);
		await waitForParentTick(h.agentDir); // Settle the one-time arm checks first.
		const beforeSibling = statuses.mock.callCount();
		const beforeFileStats = lstat.mock.callCount();
		writeFileSync(join(h.agentDir, "unrelated"), "");
		await waitForParentTick(h.agentDir);
		assert.equal(statuses.mock.callCount(), beforeSibling);
		assert.equal(lstat.mock.callCount(), beforeFileStats, "healthy files are not polled");

		renameSync(h.agentDir, join(root, "moved"));
		mkdirSync(h.agentDir);
		atomicWrite(target, { tier: "flex" });
		await waitFor(
			() => h.status.get("google-tier") === "accent:Google flex",
			"idle parent replacement",
		);
		atomicWrite(target, { tier: "priority" });
		await waitFor(
			() => h.status.get("google-tier") === "accent:Google priority",
			"edit after idle replacement",
		);

		const next = join(root, "next");
		mkdirSync(next);
		atomicWrite(join(next, "google-tier.json"), { tier: "flex" });
		renameSync(h.agentDir, join(root, "second"));
		await waitFor(() => h.status.get("google-tier") === undefined, "idle parent removal");
		symlinkSync(next, h.agentDir);
		await waitFor(
			() => h.status.get("google-tier") === "accent:Google flex",
			"idle parent recovery",
		);
		const link = join(root, "link");
		symlinkSync(join(root, "second"), link);
		renameSync(link, h.agentDir);
		await waitFor(
			() => h.status.get("google-tier") === "accent:Google priority",
			"idle symlink retarget",
		);

		process.env["PI_CODING_AGENT_DIR"] = next;
		await h.runHandlers("model_select", {}, google);
		const oldChecks = parentChecks(h.agentDir);
		await waitForParentTick(next);
		assert.equal(parentChecks(h.agentDir), oldChecks, "old parent timer cleared on rebind");
		assert.deepEqual([...watches.open.values()], [join(next, "google-tier.json")]);
		await h.runHandlers("session_shutdown", { reason: "quit" }, google);
		const newChecks = parentChecks(next);
		await delay(550);
		assert.equal(parentChecks(next), newChecks, "timer cleared on shutdown");
		assert.equal(watches.open.size, 0);
		assert.equal(watches.targets().includes(h.agentDir), false);
		assert.equal(watches.targets().includes(next), false);
		assert.equal(statWatchers(), statWatcherBaseline);
	});
});

await test(
	"Darwin: startup and re-arm catch same-turn replacements without another referenced handle",
	{
		skip: process.platform !== "darwin",
	},
	(t) => {
		const path = join(fixture(t), "state.json");
		atomicWrite(path, { step: 0 });
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
		import assert from 'node:assert/strict';
		import { readFileSync, renameSync, writeFileSync } from 'node:fs';
		const { createStateWatcher } = await import(process.argv[1]);
		const path = process.argv[2];
		const seen = [];
		function replace(step) {
			writeFileSync(path + '.tmp', JSON.stringify({ step }));
			renameSync(path + '.tmp', path);
		}
		const watcher = createStateWatcher(() => [path], () => {
			const { step } = JSON.parse(readFileSync(path, 'utf8'));
			seen.push(step);
			if (step === 1) replace(2); // New inode before the re-attached watch arms.
		});
		watcher.start(true);
		replace(1); // New inode before the first watch arms.
		process.once('beforeExit', () => {
			watcher.stop();
			assert.deepEqual([...new Set(seen)], [1, 2]);
		});
	`,
				new URL("../extensions/fast-mode-policy.ts", import.meta.url).href,
				path,
			],
			{ timeout: 5000 },
		);
	},
);

await test("Darwin: rebinding between ticks remembers which parent the file follows", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const dir = fixture(t);
	const agent = join(dir, "agent");
	const original = join(dir, "original");
	const path = join(agent, "state.json");
	mkdirSync(agent);
	writeFileSync(path, "original");
	const observed: string[] = [];
	const watcher = createStateWatcher(
		() => [path],
		() => {
			observed.push(readFileSync(path, "utf8"));
		},
	);
	await withPlatform("darwin", async () => {
		try {
			watcher.start(true);
			renameSync(agent, original);
			mkdirSync(agent);
			writeFileSync(path, "replacement");
			await waitFor(
				() => observed.includes("replacement"),
				"post-arm check before the first timer tick",
			);
			await nextCheck();
			await nextCheck();
			renameSync(agent, join(dir, "replacement"));
			symlinkSync(original, agent);
			t.mock.timers.tick(500);
			assert.equal(observed.at(-1), "original");
		} finally {
			watcher.stop();
		}
	});
});

await test("Darwin: unavailable and symlinked paths recover without watching directories", async (t) => {
	const dir = fixture(t);
	const path = join(dir, "state.json");
	const link = join(dir, "link.json");
	const blocked = join(dir, "blocked.json");
	const targetDir = join(dir, "target");
	mkdirSync(path);
	mkdirSync(targetDir);
	symlinkSync(targetDir, link);
	atomicWrite(blocked, {});
	let attempts = 0;
	let blockedWatch = true;
	const watches = spyStateWatchers(t, (watched) => {
		if (watched === blocked) {
			attempts++;
			if (blockedWatch) {
				const error: NodeJS.ErrnoException = new Error("watch: EACCES");
				error.code = "EACCES";
				throw error;
			}
		}
	});
	let changes = 0;
	const watcher = createStateWatcher(
		() => [path, link, blocked],
		() => {
			changes++;
		},
	);
	await withPlatform("darwin", async () => {
		try {
			watcher.start(true);
			await waitFor(() => attempts >= 2, "retry blocked file");
			assert.equal(changes, 0, "unchanged EACCES path must not refresh");
			assert.deepEqual(new Set(watches.targets()), new Set([blocked]));
			rmSync(path, { recursive: true });
			rmSync(link);
			atomicWrite(path, {});
			symlinkSync(path, link);
			blockedWatch = false;
			await waitFor(() => watches.open.size === 3, "recovery to regular files");
			const beforeRetarget = changes;
			symlinkSync(blocked, `${link}.tmp`);
			renameSync(`${link}.tmp`, link);
			await waitFor(() => changes > beforeRetarget, "state file symlink retarget");
		} finally {
			watcher.stop();
		}
		assert.equal(watches.open.size, 0);
	});
});

await test("ELOOP preserves request defaults and recovers without poisoning state", async (t) => {
	const h = await useFastModeHarness(t);
	const broken = [h.anthropicStatePath, h.statePath, h.googleStatePath];
	for (const path of broken) {
		symlinkSync(path, path);
	}
	await h.runHandlers("session_start", {}, h.uiCtx(MODELS.gatewayOpus));
	const openAI = () =>
		h.requestPayload(MODELS.openai, { model: MODELS.openai.id }, h.defaultSession);
	const anthropic = async () =>
		(await h.fastRequest("anthropic", "claude-opus-5")).payload?.["speed"];
	const google = async () => (await h.googleWireRequest(GATEWAY_GOOGLE))["serviceTier"];
	assert.equal(await anthropic(), undefined);
	assert.equal(await openAI(), undefined);
	assert.equal(await google(), undefined);
	for (const path of broken) {
		rmSync(path);
		atomicWrite(path, { enabled: true, tier: path === h.googleStatePath ? "flex" : "priority" });
	}
	assert.equal(await anthropic(), "fast");
	assert.equal(requireRecord(await openAI(), "recovered policy")["service_tier"], "priority");
	assert.equal(await google(), "flex");
});

await test("SDK agentDir scopes commands, requests, and watches away from the process default", async (t) => {
	const h = await useFastModeHarness(t);
	const watches = spyStateWatchers(t);
	const { astra, nativeOpus } = await loadNativeModels();
	const first = fixture(t);
	const second = fixture(t);
	const manager = SessionManager.inMemory(first);
	const scoped = (model: unknown, agentDir = first) => ({ ...h.uiCtx(model, manager), agentDir });
	const send = async (model: unknown, dir: string) => {
		for (const handler of h.handlers["before_provider_request"] ?? []) {
			const result = await handler({ payload: { model: astra.id } }, scoped(model, dir));
			if (result !== undefined) {
				return requireRecord(result, "tier payload")["service_tier"];
			}
		}
		return;
	};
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
		"anthropic-fast.json.lock",
		"google-tier.json",
		"openai-codex-fast.json",
		"openai-codex-fast.json.lock",
		"xai-fast.json",
		"xai-fast.json.lock",
	]);
	assert.equal(
		(await h.fastRequest(nativeOpus.provider, nativeOpus.id)).payload?.["speed"],
		"fast",
	);
	for (const [model, tier] of [
		[astra, "ultrafast"],
		[MODELS.xai, "priority"],
		[GOOGLE_NEON, "flex"],
	] as const) {
		assert.equal(await send(model, first), tier);
		assert.equal(await send(model, second), undefined);
	}
	assert.deepEqual([...watches.open.values()], process.platform === "darwin" ? [] : [second]);
	await h.runHandlers("session_start", { reason: "resume" }, scoped(nativeOpus, second));
	assert.equal(
		(await h.fastRequest(nativeOpus.provider, nativeOpus.id)).payload?.["speed"],
		undefined,
	);
	await h.runHandlers("session_start", { reason: "resume" }, scoped(GOOGLE_NEON));
	assert.equal(h.status.get("google-tier"), "accent:Google flex");
	assert.deepEqual(readdirSync(second), []);
});

for (const processExiting of [false, true]) {
	await test(`AgentSessionRuntime closes state watches at ${processExiting ? "CLI exit" : "SDK disposal"}`, async (t) => {
		const dir = fixture(t);
		const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
		process.env["PI_CODING_AGENT_DIR"] = dir;
		t.after(() => {
			if (previousAgentDir === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
			}
		});
		const path = join(dir, "anthropic-fast.json");
		atomicWrite(path, { enabled: true });
		const watches = spyStateWatchers(t);
		const events: SessionShutdownEvent[] = [];
		const runtime = await createAgentSessionRuntime(
			async ({ cwd, agentDir, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd,
					agentDir,
					settingsManager: SettingsManager.inMemory(),
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						extensionFactories: [
							fastMode,
							(pi) => {
								pi.on("session_shutdown", (event) => {
									events.push(event);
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
			{ cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) },
		);
		try {
			await runtime.session.bindExtensions({
				mode: "tui",
				uiContext: runtime.session.extensionRunner.createContext().ui,
				onError: ({ error }) => assert.fail(error),
			});
			assert.deepEqual([...watches.open.values()], [process.platform === "darwin" ? path : dir]);
		} finally {
			// Official Pi ignores exit options. Fitch Pi emits its CLI process-exit marker.
			const dispose: (options?: {
				disposition: () => undefined;
				processExiting: true;
			}) => Promise<void> = runtime.dispose.bind(runtime);
			await dispose(
				processExiting ? { disposition: () => undefined, processExiting: true } : undefined,
			);
		}
		assert.equal(watches.open.size, 0);
		assert.equal(events.length, 1);
		assert.equal(events[0]?.reason, "quit");
	});
}
