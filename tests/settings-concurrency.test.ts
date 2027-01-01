import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import fastMode from "../extensions/fast-mode.ts";
import { withStateFileLock } from "../extensions/state-file.ts";
import ttsExtension from "../extensions/tts.ts";
import { ttsConfigFile } from "../extensions/tts-config.ts";
import { runSettingCommand } from "./support/settings-process-fixture.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	offlineToolContext,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

function holdLock(lockPath: string): { release: () => void } {
	try {
		closeSync(openSync(lockPath, "wx", 0o600));
	} catch {
		// Lock file already exists.
	}
	const lock = new DatabaseSync(lockPath);
	lock.exec("PRAGMA journal_mode = MEMORY");
	lock.exec("BEGIN IMMEDIATE");
	lock.exec("PRAGMA user_version = 0");
	let open = true;
	return {
		release: () => {
			if (open) {
				open = false;
				lock.close();
			}
		},
	};
}

const astraModel = () => ({
	...fauxProvider({}).getModel(),
	id: "gpt-6-astra",
	provider: "openai",
	api: "openai-responses",
	baseUrl: "https://api.openai.com/v1",
});

const opusModel = () => ({
	...fauxProvider({}).getModel(),
	id: "claude-opus-5-5",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
});

const tts = { style: "keep this", custom: { keep: true } };
const off = { enabled: false };
const cases = [
	{
		first: "tts voice Puck",
		second: "tts speed 1.75",
		filename: "tts.json",
		before: tts,
		after: { ...tts, voice: "Puck", speed: 1.75 },
	},
	{
		first: "anthropic-fast toggle",
		second: "anthropic-fast toggle",
		filename: "anthropic-fast.json",
		before: off,
		after: off,
	},
	{
		first: "ultrafast toggle",
		second: "codex-fast toggle",
		filename: "openai-codex-fast.json",
		before: off,
		after: off,
	},
	{
		first: "tts voice Puck",
		second: "tts speed 1.75",
		filename: "tts.json",
		before: tts,
		after: { ...tts, speed: 1.75 },
		crash: true,
	},
];

for (const { first, second, filename, before, after, crash = false } of cases) {
	const title = crash
		? `${second} can save after a competing writer is killed`
		: `${first} and ${second} serialize across processes`;
	await test(title, { timeout: 15_000 }, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "kit-state-"));
		const file = join(dir, filename);
		t.mock.property(process, "env", {
			...process.env,
			TMUX: "",
			PI_CODING_AGENT_DIR: dir,
			PI_INTERCOM_RUNTIME_DIR: join(dir, "i"),
		});
		writeFileSync(file, JSON.stringify(before));
		const child = spawn(
			process.execPath,
			[
				join(import.meta.dirname, "support/settings-process-fixture.test-support.ts"),
				dir,
				file,
				first,
			],
			{
				cwd: dir,
				env: {
					PATH: process.env["PATH"],
					HOME: dir,
					USERPROFILE: dir,
					PI_CODING_AGENT_DIR: dir,
					PI_INTERCOM_RUNTIME_DIR: join(dir, "i"),
				},
				stdio: ["ignore", "ignore", "inherit"],
			},
		);
		const exit = new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		t.after(async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
			await exit;
			rmSync(dir, { force: true, recursive: true });
		});
		await t.waitFor(() => assert.ok(existsSync(join(dir, "publishing"))), { timeout: 5_000 });
		const { promise: ready, resolve } = Promise.withResolvers<undefined>();
		const competing = runSettingCommand(dir, second, () => resolve(undefined));
		await Promise.race([ready, competing]);
		try {
			// Without a lock, the second command publishes over the paused writer's snapshot.
			const blocked = await Promise.race([competing.then(() => false), delay(300, true)]);
			if (crash) {
				assert.equal(blocked, true, "another writer must wait while the holder is alive");
				assert.equal(child.kill("SIGKILL"), true);
			}
		} finally {
			if (!crash) {
				writeFileSync(join(dir, "release"), "");
			}
		}
		assert.equal(await exit, crash ? null : 0);
		await competing;
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), after);
	});
}

await test("withStateFileLock serializes in-process callers FIFO and aborts middle waiters cleanly", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "kit-lock-fifo-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const statePath = join(dir, "state.json");
	const lock = holdLock(`${statePath}.lock`);
	t.after(() => lock.release());

	const order: string[] = [];
	const middle = new AbortController();
	const first = withStateFileLock(statePath, () => {
		order.push("first");
	});
	const second = withStateFileLock(
		statePath,
		() => {
			order.push("second");
		},
		middle.signal,
	);
	const third = withStateFileLock(statePath, () => {
		order.push("third");
	});

	await delay(40);
	middle.abort();
	await assert.rejects(second, { name: "AbortError" });
	// Third waiter must still wait behind first while the external lock is held.
	assert.deepEqual(order, []);
	lock.release();
	await Promise.all([first, third]);
	assert.deepEqual(order, ["first", "third"]);
});

await test("TTS setting waiting on shared lock cancels on shutdown without writing or forwarding", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "kit-tts-shutdown-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	t.mock.property(process, "env", {
		...process.env,
		TMUX: "/tmp/fake,123,0",
		TMUX_PANE: "%1",
		PI_CODING_AGENT_DIR: dir,
		PI_INTERCOM_RUNTIME_DIR: join(dir, "i"),
	});
	const file = ttsConfigFile(dir);
	writeFileSync(file, JSON.stringify({ voice: "Sulafat", speed: 1.25 }));

	const frames: string[] = [];
	const notices: string[] = [];
	const loaded = await loadFactory(dir, (pi) =>
		ttsExtension(pi, {
			isTTY: true,
			query: async () => "/dev/ttys001\t/dev/ttys001\n/dev/ttys001\t\txterm.js\t100\n",
			write: async (frame) => {
				frames.push(frame);
			},
		}),
	);
	const ext = soleExtension(loaded);
	const handlers = drivenHandlers(ext);
	const manager = SessionManager.inMemory(dir);
	const base = await offlineToolContext(dir, "tts-shutdown", manager);
	const ctx: ExtensionContext & { agentDir: string } = {
		...base,
		agentDir: dir,
		mode: "tui",
		hasUI: true,
		ui: { ...base.ui, notify: (message) => notices.push(message) },
	};
	await handlerFor(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);

	const lock = holdLock(`${file}.lock`);
	t.after(() => lock.release());
	const pending = commandFor(ext.commands, "tts").handler("voice Puck", ctx);
	await delay(50);
	await handlerFor(handlers, "session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
	lock.release();
	await pending;

	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { voice: "Sulafat", speed: 1.25 });
	assert.deepEqual(frames, []);
	assert.deepEqual(notices, []);
});

await test("TTS supersedes same-key updates without PocketMux divergence while preserving distinct settings", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "kit-tts-supersede-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	t.mock.property(process, "env", {
		...process.env,
		TMUX: "/tmp/fake,123,0",
		TMUX_PANE: "%1",
		PI_CODING_AGENT_DIR: dir,
		PI_INTERCOM_RUNTIME_DIR: join(dir, "i"),
	});
	const file = ttsConfigFile(dir);
	writeFileSync(file, JSON.stringify({ voice: "Sulafat", speed: 1.25 }));

	const sentActions: Array<Record<string, unknown>> = [];
	let queryCalls = 0;
	let slowFirstQuery = false;
	let slowFirstWrite = false;
	let writeCalls = 0;
	const firstQueryStarted = Promise.withResolvers<undefined>();
	const releaseFirstQuery = Promise.withResolvers<undefined>();
	const firstWriteStarted = Promise.withResolvers<undefined>();
	const releaseFirstWrite = Promise.withResolvers<undefined>();
	const loaded = await loadFactory(dir, (pi) =>
		ttsExtension(pi, {
			isTTY: true,
			query: async () => {
				const idx = ++queryCalls;
				if (slowFirstQuery && idx === 1) {
					firstQueryStarted.resolve(undefined);
					await releaseFirstQuery.promise;
				}
				return "/dev/ttys001\t/dev/ttys001\n/dev/ttys001\t\txterm.js\t100\n";
			},
			write: async (frame) => {
				const idx = ++writeCalls;
				// Like process.stdout.write, bytes enqueue synchronously on invocation; only drain completion is async.
				const match = /\x1b\]7780;([^\x07]+)\x07/.exec(frame);
				assert.ok(match?.[1] !== undefined);
				sentActions.push(requireRecord(JSON.parse(match[1]), "pocketmux frame"));
				if (slowFirstWrite && idx === 1) {
					firstWriteStarted.resolve(undefined);
					await releaseFirstWrite.promise;
				}
			},
		}),
	);
	const ext = soleExtension(loaded);
	const cmd = commandFor(ext.commands, "tts");
	const manager = SessionManager.inMemory(dir);
	const base = await offlineToolContext(dir, "tts-supersede", manager);
	const notices: string[] = [];
	const ctx: ExtensionContext & { agentDir: string } = {
		...base,
		agentDir: dir,
		mode: "tui",
		hasUI: true,
		ui: { ...base.ui, notify: (message) => notices.push(message) },
	};

	// Distinct settings (voice + speed) waiting behind a shared lock both survive and forward.
	const lock = holdLock(`${file}.lock`);
	t.after(() => lock.release());
	const voicePending = cmd.handler("voice Puck", ctx);
	await delay(10);
	const speedPending = cmd.handler("speed 1.75", ctx);
	await delay(40);
	lock.release();
	await Promise.all([voicePending, speedPending]);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { voice: "Puck", speed: 1.75 });
	assert.deepEqual(
		sentActions.map((entry) => entry["voice"] ?? entry["rate"]),
		["Puck", 1.75],
	);

	// Same-key supersession while waiting on lock cancels Puck and only writes/forwards Aoede.
	sentActions.length = 0;
	notices.length = 0;
	const lock2 = holdLock(`${file}.lock`);
	t.after(() => lock2.release());
	const superseded = cmd.handler("voice Kore", ctx);
	await delay(10);
	const winning = cmd.handler("voice Aoede", ctx);
	await delay(40);
	lock2.release();
	await Promise.all([superseded, winning]);
	assert.equal(requireRecord(JSON.parse(readFileSync(file, "utf8")), "tts")["voice"], "Aoede");
	assert.deepEqual(
		sentActions.map((entry) => entry["voice"]),
		["Aoede"],
	);
	assert.equal(notices.length, 1);
	assert.match(notices[0] ?? "", /Aoede/);

	// Same-key supersession while an earlier PocketMux lookup is slower never sends stale voice.
	sentActions.length = 0;
	queryCalls = 0;
	slowFirstQuery = true;
	const slowForward = cmd.handler("voice Zephyr", ctx);
	await firstQueryStarted.promise;
	const fastForward = cmd.handler("voice Fenrir", ctx);
	await fastForward;
	releaseFirstQuery.resolve(undefined);
	await slowForward;
	assert.equal(requireRecord(JSON.parse(readFileSync(file, "utf8")), "tts")["voice"], "Fenrir");
	assert.deepEqual(
		sentActions.map((entry) => entry["voice"]),
		["Fenrir"],
	);

	// Same-key and distinct-key updates must not freeze on a slow/hung PocketMux write drain callback.
	sentActions.length = 0;
	notices.length = 0;
	slowFirstQuery = false;
	writeCalls = 0;
	slowFirstWrite = true;
	const inFlightWrite = cmd.handler("voice Leda", ctx);
	await firstWriteStarted.promise;
	await cmd.handler("speed 2", ctx);
	await cmd.handler("voice Charon", ctx);
	releaseFirstWrite.resolve(undefined);
	await inFlightWrite;
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { voice: "Charon", speed: 2 });
	assert.deepEqual(
		sentActions.map((entry) => entry["voice"] ?? entry["rate"]),
		["Leda", 2, "Charon"],
	);
	assert.equal(
		notices.some((message) => message.includes("Leda")),
		false,
	);
});

await test("Two sessions sharing agentDir and PocketMux skip stale lookup sends, isolate viewers, preserve distinct keys, and surface read failures", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "kit-tts-cross-session-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	t.mock.property(process, "env", {
		...process.env,
		TMUX: "/tmp/fake,123,0",
		TMUX_PANE: "%1",
		PI_CODING_AGENT_DIR: dir,
		PI_INTERCOM_RUNTIME_DIR: join(dir, "i"),
	});
	const file = ttsConfigFile(dir);
	writeFileSync(file, JSON.stringify({ voice: "Sulafat", speed: 1.25 }));

	const frames: Array<Record<string, unknown>> = [];
	const holdQuery = new Map<string, PromiseWithResolvers<undefined>>();
	const queryHit = new Map<string, PromiseWithResolvers<undefined>>();
	const holdWrite = new Map<string, PromiseWithResolvers<undefined>>();
	const writeHit = new Map<string, PromiseWithResolvers<undefined>>();
	const makeSession = async (tag: string) => {
		const loaded = await loadFactory(dir, (pi) =>
			ttsExtension(pi, {
				isTTY: true,
				query: async () => {
					queryHit.get(tag)?.resolve(undefined);
					const gate = holdQuery.get(tag);
					if (gate !== undefined) {
						holdQuery.delete(tag);
						await gate.promise;
					}
					return "/dev/ttys001\t/dev/ttys001\n/dev/ttys001\t\txterm.js\t100\n";
				},
				write: async (frame) => {
					const match = /\x1b\]7780;([^\x07]+)\x07/.exec(frame);
					assert.ok(match?.[1] !== undefined);
					frames.push(requireRecord(JSON.parse(match[1]), "pocketmux frame"));
					writeHit.get(tag)?.resolve(undefined);
					const gate = holdWrite.get(tag);
					if (gate !== undefined) {
						holdWrite.delete(tag);
						await gate.promise;
					}
				},
			}),
		);
		const ext = soleExtension(loaded);
		const manager = SessionManager.inMemory(dir);
		const base = await offlineToolContext(dir, `tts-${tag}`, manager);
		const notices: Array<{ message: string; level: string | undefined }> = [];
		const ctx: ExtensionContext & { agentDir: string } = {
			...base,
			agentDir: dir,
			mode: "tui",
			hasUI: true,
			ui: { ...base.ui, notify: (message, level) => notices.push({ message, level }) },
		};
		return { cmd: commandFor(ext.commands, "tts"), ctx, notices };
	};
	const sessionA = await makeSession("a");
	const sessionB = await makeSession("b");

	// 1. A saves Puck and waits on target lookup; B saves Aoede and sends first; A must skip stale Puck.
	const qA = Promise.withResolvers<undefined>();
	const qHitA = Promise.withResolvers<undefined>();
	holdQuery.set("a", qA);
	queryHit.set("a", qHitA);
	const aPuck = sessionA.cmd.handler("voice Puck", sessionA.ctx);
	await qHitA.promise;
	await sessionB.cmd.handler("voice Aoede", sessionB.ctx);
	qA.resolve(undefined);
	await aPuck;
	assert.equal(requireRecord(JSON.parse(readFileSync(file, "utf8")), "tts")["voice"], "Aoede");
	assert.deepEqual(
		frames.map((entry) => entry["voice"]),
		["Aoede"],
	);
	assert.equal(sessionA.notices.length, 0);

	// 2. Distinct keys across sessions: A waits on voice lookup while B saves speed; both reach PocketMux.
	frames.length = 0;
	const qA2 = Promise.withResolvers<undefined>();
	const qHitA2 = Promise.withResolvers<undefined>();
	holdQuery.set("a", qA2);
	queryHit.set("a", qHitA2);
	const aZephyr = sessionA.cmd.handler("voice Zephyr", sessionA.ctx);
	await qHitA2.promise;
	await sessionB.cmd.handler("speed 1.75", sessionB.ctx);
	qA2.resolve(undefined);
	await aZephyr;
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { voice: "Zephyr", speed: 1.75 });
	assert.deepEqual(
		frames.map((entry) => entry["voice"] ?? entry["rate"]),
		[1.75, "Zephyr"],
	);

	// 3. Viewer-scoped isolation during lookup and during in-flight write: non-PocketMux updates never replay into A's PocketMux client.
	const ghosttyLoaded = await loadFactory(dir, (pi) =>
		ttsExtension(pi, { isTTY: false, query: async () => "", write: async () => {} }),
	);
	const ghosttyBase = await offlineToolContext(dir, "tts-ghostty", SessionManager.inMemory(dir));
	const ghosttyCmd = commandFor(soleExtension(ghosttyLoaded).commands, "tts");
	const ghosttyCtx: ExtensionContext & { agentDir: string } = {
		...ghosttyBase,
		agentDir: dir,
		hasUI: false,
	};

	frames.length = 0;
	const qA3 = Promise.withResolvers<undefined>();
	const qHitA3 = Promise.withResolvers<undefined>();
	holdQuery.set("a", qA3);
	queryHit.set("a", qHitA3);
	const aCallirrhoe = sessionA.cmd.handler("voice Callirrhoe", sessionA.ctx);
	await qHitA3.promise;
	await ghosttyCmd.handler("voice Umbriel", ghosttyCtx);
	qA3.resolve(undefined);
	await aCallirrhoe;
	assert.equal(requireRecord(JSON.parse(readFileSync(file, "utf8")), "tts")["voice"], "Umbriel");
	assert.deepEqual(frames, []);

	frames.length = 0;
	const wA = Promise.withResolvers<undefined>();
	const wHitA = Promise.withResolvers<undefined>();
	holdWrite.set("a", wA);
	writeHit.set("a", wHitA);
	const aKore = sessionA.cmd.handler("voice Kore", sessionA.ctx);
	await wHitA.promise;
	await ghosttyCmd.handler("voice Umbriel", ghosttyCtx);
	wA.resolve(undefined);
	await aKore;
	assert.equal(requireRecord(JSON.parse(readFileSync(file, "utf8")), "tts")["voice"], "Umbriel");
	assert.deepEqual(
		frames.map((entry) => entry["voice"]),
		["Kore"],
	);

	// 4. Post-save verification read failure surfaces a warning instead of silently dropping PocketMux delivery.
	frames.length = 0;
	sessionA.notices.splice(0);
	const qA4 = Promise.withResolvers<undefined>();
	const qHitA4 = Promise.withResolvers<undefined>();
	holdQuery.set("a", qA4);
	queryHit.set("a", qHitA4);
	const aFenrir = sessionA.cmd.handler("voice Fenrir", sessionA.ctx);
	await qHitA4.promise;
	writeFileSync(file, "{broken");
	qA4.resolve(undefined);
	await aFenrir;
	assert.deepEqual(frames, []);
	assert.equal(sessionA.notices.length, 1);
	const [notice] = sessionA.notices;
	assert.ok(notice !== undefined);
	assert.equal(notice.level, "warning");
	assert.match(notice.message, /saved locally, but could not verify saved config for PocketMux/i);
});

await test("Fast-mode startup and commands cancel on shutdown, keep FIFO order, and skip locks when ineligible", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "kit-fast-concurrent-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	t.mock.property(process, "env", {
		...process.env,
		PI_CODING_AGENT_DIR: dir,
		PI_INTERCOM_RUNTIME_DIR: join(dir, "i"),
	});
	const statePath = join(dir, "openai-codex-fast.json");
	const lockPath = `${statePath}.lock`;

	// 1. Ineligible /codex-fast ultrafast, /ultrafast on, and /ultrafast toggle neither create .lock nor block.
	const loaded = await loadFactory(dir, fastMode);
	const ext = soleExtension(loaded);
	const handlers = drivenHandlers(ext);
	const manager = SessionManager.inMemory(dir);
	loaded.runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const base = await offlineToolContext(dir, "fast-concurrent", manager);
	const notices: string[] = [];
	const statuses: Array<{ key: string; value: string | undefined }> = [];
	let currentModel = opusModel();
	const ctx: ExtensionContext & { agentDir: string } = {
		...base,
		agentDir: dir,
		get model() {
			return currentModel;
		},
		hasUI: true,
		ui: {
			...base.ui,
			notify: (message) => notices.push(message),
			setStatus: (key, value) => statuses.push({ key, value }),
		},
	};

	await commandFor(ext.commands, "codex-fast").handler("ultrafast", ctx);
	await commandFor(ext.commands, "ultrafast").handler("on", ctx);
	await commandFor(ext.commands, "ultrafast").handler("toggle", ctx);
	assert.equal(existsSync(lockPath), false, "ineligible commands must not create .lock");
	assert.equal(existsSync(statePath), false, "ineligible commands must not write state");

	const held = holdLock(lockPath);
	t.after(() => held.release());
	for (const [cmdName, arg] of [
		["codex-fast", "ultrafast"],
		["ultrafast", "on"],
		["ultrafast", "toggle"],
	] as const) {
		const pending = commandFor(ext.commands, cmdName).handler(arg, ctx);
		const blocked = await Promise.race([pending.then(() => false), delay(100, true)]);
		assert.equal(blocked, false, `ineligible /${cmdName} ${arg} must not wait on shared lock`);
	}
	held.release();

	// 2. Startup --ultrafast waiting on lock cancels on session_shutdown without writing or notifying.
	loaded.runtime.flagValues.set("ultrafast", true);
	currentModel = astraModel();
	const heldStartup = holdLock(lockPath);
	t.after(() => heldStartup.release());
	const noticesBeforeShutdown = notices.length;
	const statusesBeforeShutdown = statuses.length;
	const startPending = handlerFor(handlers, "session_start")(
		{ type: "session_start", reason: "startup" },
		ctx,
	);
	await delay(50);
	await handlerFor(handlers, "session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
	heldStartup.release();
	await startPending;
	assert.equal(existsSync(statePath), false, "shutdown must cancel pending startup flag write");
	assert.equal(notices.length, noticesBeforeShutdown);
	assert.equal(statuses.length, statusesBeforeShutdown);

	// 3. Startup --ultrafast re-checks model eligibility inside the lock if model changes while waiting.
	const heldModelSwitch = holdLock(lockPath);
	t.after(() => heldModelSwitch.release());
	const startSwitch = handlerFor(handlers, "session_start")(
		{ type: "session_start", reason: "startup" },
		ctx,
	);
	await delay(50);
	currentModel = opusModel();
	heldModelSwitch.release();
	await startSwitch;
	assert.equal(existsSync(statePath), false, "ineligible model after lock wait must not write");
	assert.match(notices.at(-1) ?? "", /Ultrafast requires/);
	loaded.runtime.flagValues.set("ultrafast", false);

	// 4. Same-session /codex-fast on then /codex-fast off execute FIFO without inversion.
	currentModel = astraModel();
	writeFileSync(statePath, JSON.stringify({ enabled: false }));
	const heldOrder = holdLock(lockPath);
	t.after(() => heldOrder.release());
	const turnOn = commandFor(ext.commands, "codex-fast").handler("on", ctx);
	await delay(5);
	const turnOff = commandFor(ext.commands, "codex-fast").handler("off", ctx);
	await delay(40);
	heldOrder.release();
	await Promise.all([turnOn, turnOff]);
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { enabled: false });

	// 5. /codex-fast on waiting on lock cancels cleanly on session_shutdown.
	const heldCmdShutdown = holdLock(lockPath);
	t.after(() => heldCmdShutdown.release());
	const pendingOn = commandFor(ext.commands, "codex-fast").handler("on", ctx);
	await delay(50);
	await handlerFor(handlers, "session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
	heldCmdShutdown.release();
	await pendingOn;
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { enabled: false });
});
