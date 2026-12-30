import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";

import { DEFAULT_PI_TTS_CONFIG, saveTtsConfig } from "../extensions/tts-config.ts";
import { planPlayback, planStreamPlayback, playWavBuffer } from "../extensions/tts-player.ts";
import { buildAtempoFilter, createWavHeader, playSpeech } from "../extensions/tts-speech.ts";
import {
	audioEvent,
	audioPart,
	audioResponse,
	fixture,
	installLongRunningPlayer,
	installPlayer,
	pendingResponse,
	samples,
	temp,
} from "./support/tts-harness.test-support.ts";

await test("Streaming players prefer mpv, keep ffplay headless and fall back by platform and rate", () => {
	const plan = (platform: NodeJS.Platform, speed: number, ...tools: string[]) =>
		planStreamPlayback(speed, platform, (name) => tools.includes(name));
	for (const platform of ["darwin", "linux", "win32"] as const) {
		assert.deepEqual(plan(platform, 1.5, "ffplay", "mpv"), {
			command: "mpv",
			args: ["--no-video", "--really-quiet", "--speed=1.5", "-"],
		});
		assert.deepEqual(plan(platform, 2.5, "ffplay", "play"), {
			command: "ffplay",
			args: [
				"-f",
				"wav",
				"-nodisp",
				"-autoexit",
				"-loglevel",
				"error",
				"-af",
				"atempo=2,atempo=1.25",
				"-i",
				"pipe:0",
			],
			env: { SDL_VIDEODRIVER: "dummy" },
		});
		assert.equal(plan(platform, 1, "ffplay")?.args.includes("-af"), false);
	}
	assert.deepEqual(plan("linux", 1.2, "play"), {
		command: "play",
		args: ["-q", "-t", "wav", "-", "tempo", "1.2"],
	});
	assert.deepEqual(plan("darwin", 1, "play")?.args, ["-q", "-t", "wav", "-"]);
	assert.deepEqual(plan("linux", 1, "paplay", "pw-play", "aplay"), { command: "paplay", args: [] });
	assert.deepEqual(plan("linux", 1, "pw-play", "aplay"), { command: "pw-play", args: ["-"] });
	assert.deepEqual(plan("linux", 1, "aplay"), { command: "aplay", args: ["-q", "-"] });
	assert.equal(plan("linux", 1.25, "paplay", "ffmpeg"), undefined);
	assert.equal(plan("android", 1, "termux-media-player"), undefined);
	assert.equal(plan("win32", 1, "powershell", "play", "paplay"), undefined);
	assert.equal(plan("darwin", 1, "afplay"), undefined);
});

await test("Player planning chooses native rate control, chained atempo and platform fallbacks", () => {
	const plan = (platform: NodeJS.Platform, speed: number, ...tools: string[]) =>
		planPlayback("my file.wav", speed, platform, (name) => tools.includes(name));
	assert.equal(buildAtempoFilter(0.5), "atempo=0.5");
	assert.equal(buildAtempoFilter(2.5), "atempo=2,atempo=1.25");
	assert.deepEqual(plan("darwin", 1), [{ command: "afplay", args: ["my file.wav"] }]);
	assert.deepEqual(plan("darwin", 1.5)[0]?.args, ["-r", "1.5", "-q", "1", "my file.wav"]);
	assert.deepEqual(plan("linux", 2, "ffplay", "mpv")[0]?.args, [
		"--no-video",
		"--really-quiet",
		"--speed=2",
		"my file.wav",
	]);
	assert.deepEqual(plan("android", 2.5, "ffplay", "play")[0]?.args, [
		"-nodisp",
		"-autoexit",
		"-loglevel",
		"error",
		"-af",
		"atempo=2,atempo=1.25",
		"my file.wav",
	]);
	assert.deepEqual(plan("linux", 1.2, "play")[0]?.args, ["-q", "my file.wav", "tempo", "1.2"]);
	assert.deepEqual(plan("linux", 1, "pw-play", "paplay", "aplay")[0]?.command, "paplay");
	assert.deepEqual(plan("linux", 1, "aplay")[0]?.args, ["-q", "my file.wav"]);
	const steps = plan("android", 3, "ffmpeg", "termux-media-player");
	assert.deepEqual(
		steps.map((item) => item.command),
		["ffmpeg", "termux-media-player"],
	);
	assert.equal(steps[0]?.args.at(-1), steps[1]?.args[1]);
	assert.equal(steps[0]?.args.includes("atempo=2,atempo=1.5"), true);
	assert.throws(() => plan("linux", 1.2, "aplay"), /ffmpeg/);
	assert.throws(() => plan("linux", 1), /player/);
	assert.equal(plan("win32", 1, "mpv", "ffplay")[0]?.command, "ffplay");
	assert.match(plan("win32", 1, "powershell")[0]?.args.at(-1) ?? "", /SoundPlayer/);
});

await test(
	"A player receives one WAV header and all samples in order; errors clear the status",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		const log = join(f.dir, "played");
		installPlayer(
			t,
			f.dir,
			"ffplay",
			`const fs = require("node:fs");
const buffers = [];
process.stdin.on("data", chunk => buffers.push(chunk));
process.stdin.on("end", () => {
  const wav = Buffer.concat(buffers);
  if (process.env.SDL_VIDEODRIVER !== "dummy" || process.env.PI_CODING_AGENT_DIR !== ${JSON.stringify(f.dir)}) process.exit(1);
  fs.appendFileSync(${JSON.stringify(log)}, wav);
  if (wav[44] === 3) process.exitCode = 1;
});`,
		);
		let order = 0;
		t.mock.method(globalThis, "fetch", async () => {
			const data = Buffer.from([++order, 0]);
			return new Response(
				audioEvent(audioPart("audio/pcm", data)) + audioEvent(audioPart("audio/pcm", samples)),
			);
		});
		f.manager.appendMessage(fauxAssistantMessage("One. ".repeat(2400) + "\n\nTwo."));
		await f.run("play");
		await t.waitFor(() => assert.equal(f.statuses.at(-1), undefined), { timeout: 5_000 });
		const header = createWavHeader({ sampleRate: 24000, channels: 1 });
		assert.deepEqual(
			readFileSync(log),
			Buffer.concat([header, Buffer.from([1, 0]), samples, header, Buffer.from([2, 0]), samples]),
		);
		f.manager.appendMessage(fauxAssistantMessage("Three."));
		await f.run("play");
		await t.waitFor(() => assert.equal(f.statuses.at(-1), undefined), { timeout: 5_000 });
		assert.equal(order, 3);
		assert.equal(f.notices.length, 1);
		assert.equal(f.notices[0]?.level, "error");
		assert.match(f.notices[0].message, /failed to play audio/);
	},
);

await test(
	"An early player exit during a backpressured write reports a playback error",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		installPlayer(t, f.dir, "mpv", "process.exit(1);");
		t.mock.method(globalThis, "fetch", async () =>
			audioResponse("audio/pcm", Buffer.alloc(1024 * 1024)),
		);
		f.manager.appendMessage(fauxAssistantMessage("Play"));
		await f.run("play");
		await t.waitFor(() => assert.equal(f.statuses.at(-1), undefined), { timeout: 5_000 });
		assert.deepEqual(f.notices, [{ level: "error", message: "TTS: mpv failed to play audio" }]);
	},
);

async function silentAfterFirstChunk(t: TestContext) {
	let disconnected = false;
	const requests: Array<string | undefined> = [];
	const server = createServer((req, res) => {
		requests.push(req.url);
		req.resume();
		res.on("close", () => {
			disconnected = true;
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(audioEvent(audioPart("audio/l16; rate=24000; channels=1", samples)));
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	assert.ok(address !== null && typeof address !== "string");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		disconnected: () => disconnected,
	};
}

await test(
	"An early player exit aborts the pending SSE read without waiting for session cancellation",
	{ skip: process.platform === "win32", timeout: 5000 },
	async (t) => {
		const f = await fixture(t);
		const server = await silentAfterFirstChunk(t);
		installPlayer(t, f.dir, "mpv", "process.stdin.once('data', () => process.exit(0));");
		const requests = t.mock.method(globalThis, "fetch");
		const signal = AbortSignal.timeout(3000);
		await assert.rejects(
			playSpeech(["First"], {
				ctx: f.ctx,
				config: { ...DEFAULT_PI_TTS_CONFIG, baseUrl: server.baseUrl },
				signal,
				phase: () => undefined,
			}),
			/mpv failed to play audio/,
		);
		assert.equal(signal.aborted, false);
		assert.equal(requests.mock.calls[0]?.arguments[1]?.signal?.aborted, true);
		await t.waitFor(() => assert.ok(server.disconnected()), { timeout: 5_000 });
	},
);

await test(
	"The first SSE chunk starts playback before EOF; shutdown closes the live request and player",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		const { baseUrl, requests, disconnected } = await silentAfterFirstChunk(t);
		saveTtsConfig({ baseUrl }, f.dir);
		await f.run("on");
		try {
			await f.emit("agent_end", {
				messages: [fauxAssistantMessage("First. ".repeat(300) + "\n\nSecond paragraph.")],
			});
			await t.waitFor(() => assert.deepEqual(readFileSync(marker).subarray(44), samples), {
				timeout: 5_000,
			});
			assert.deepEqual(requests, ["/v1/models/gemini-3.8-flash-tts:streamGenerateContent?alt=sse"]);
			assert.equal(disconnected(), false);
			assert.equal(f.statuses.at(-1), "tts: speaking");
			await f.emit("session_shutdown");
			assert.equal(f.statuses.at(-1), undefined);
			await t.waitFor(() => assert.ok(disconnected() && existsSync(stopped)), { timeout: 5_000 });
			assert.equal(
				f.notices.some((item) => item.level === "error"),
				false,
			);
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"Buffered fallback writes a private, sized WAV and cleans it up on stop",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t, '{"speed":1.5}');
		const marker = join(f.dir, "playing");
		if (process.platform !== "darwin") {
			writeFileSync(
				join(f.dir, "ffmpeg"),
				`#!${process.execPath}\nrequire('node:fs').copyFileSync(process.argv[process.argv.indexOf('-i')+1],process.argv.at(-1));\n`,
				{ mode: 0o700 },
			);
		}
		installPlayer(
			t,
			f.dir,
			process.platform === "darwin" ? "afplay" : "aplay",
			`const fs = require('node:fs');
const marker = ${JSON.stringify(marker)};
fs.writeFileSync(marker + '.tmp', process.argv.at(-1));
fs.renameSync(marker + '.tmp', marker);
setInterval(() => {}, 1000);`,
		);
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const writer = writable.getWriter();
		t.mock.method(globalThis, "fetch", async () => new Response(readable));
		f.manager.appendMessage(fauxAssistantMessage("Buffered"));
		try {
			await f.run("play");
			const wav = Buffer.concat([createWavHeader({ sampleRate: 16000, channels: 2 }), samples]);
			await writer.write(Buffer.from(audioEvent(audioPart("audio/wav", wav))));
			await writer.write(
				Buffer.from(audioEvent(audioPart("audio/pcm;rate=16000;channels=2", samples))),
			);
			assert.equal(f.statuses.at(-1), "tts: synthesizing");
			await writer.close();
			await t.waitFor(() => assert.ok(existsSync(marker)), { timeout: 5_000 });
			const path = readFileSync(marker, "utf8");
			assert.equal(f.statuses.at(-1), "tts: speaking");
			assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
			assert.equal(statSync(path).mode & 0o777, 0o600);
			const file = readFileSync(path);
			assert.equal(file.readUInt32LE(4), 44);
			assert.equal(file.readUInt16LE(22), 2);
			assert.equal(file.readUInt32LE(24), 16000);
			assert.equal(file.readUInt32LE(40), 8);
			assert.deepEqual(file.subarray(44), Buffer.concat([samples, samples]));
			await f.run("stop");
			await t.waitFor(() => assert.equal(existsSync(dirname(path)), false), { timeout: 5_000 });
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"Termux playback cleans up on abort and bounds hung info/stop service calls",
	{ skip: process.platform === "win32", timeout: 25_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const wav = Buffer.concat([createWavHeader({ sampleRate: 24000, channels: 1 }, 4), samples]);
		const runSubcase = async (
			st: TestContext,
			mode:
				| "normal"
				| "stop-ok"
				| "stop-hang"
				| "info-hang"
				| "poll-hang"
				| "group-kill"
				| "slow-info-stop-ok",
			abortAfterMs?: number,
		) => {
			const controller = new AbortController();
			const cleanup = new AsyncDisposableStack();
			st.after(() => cleanup.disposeAsync());
			const dir = temp(st);
			const stateFile = join(dir, "state.json");
			const stoppedFile = join(dir, "stopped");
			const startedFile = join(dir, "started");
			const cleanupStartedFile = join(dir, "cleanup-started");
			const helperPidFile = join(dir, "helper.pid");
			installPlayer(
				st,
				dir,
				"termux-media-player",
				`const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const mode = ${JSON.stringify(mode)};
const stateFile = ${JSON.stringify(stateFile)};
const stoppedFile = ${JSON.stringify(stoppedFile)};
const startedFile = ${JSON.stringify(startedFile)};
const cleanupStartedFile = ${JSON.stringify(cleanupStartedFile)};
const helperPidFile = ${JSON.stringify(helperPidFile)};
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  fs.writeFileSync(stateFile, JSON.stringify({ track, polls: 0 }));
  fs.writeFileSync(startedFile, track);
  process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
  process.exit(0);
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.polls += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (mode === "normal" && state.polls >= 2) {
    process.stdout.write("No track playing\\n");
    process.exit(0);
  }
  if (mode === "poll-hang" && state.polls === 1) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "info-hang" && state.polls >= 2) {
    fs.writeFileSync(cleanupStartedFile, "info");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "slow-info-stop-ok") {
    setTimeout(() => {
      process.stdout.write("Track: " + state.track + "\\n");
      process.exit(0);
    }, 1600);
    return;
  }
  process.stdout.write("Track: " + state.track + "\\n");
  fs.writeFileSync(startedFile, "polled:" + state.polls);
  process.exit(0);
}
if (cmd === "stop") {
  if (mode === "group-kill") {
    const helperFiredFile = ${JSON.stringify(join(dir, "helper-fired"))};
    const helper = spawn(process.execPath, ["-e", "const fs = require('node:fs'); process.on('SIGTERM', () => {}); setTimeout(() => fs.writeFileSync(" + JSON.stringify(helperFiredFile) + ", 'fired'), 3000);"], { stdio: "ignore" });
    fs.writeFileSync(helperPidFile, String(helper.pid));
    fs.writeFileSync(cleanupStartedFile, "stop");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "stop-hang") {
    fs.writeFileSync(cleanupStartedFile, "stop");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "slow-info-stop-ok") {
    setTimeout(() => {
      fs.writeFileSync(stoppedFile, "stopped");
      process.exit(0);
    }, 800);
    return;
  }
  fs.writeFileSync(stoppedFile, "stopped");
  process.exit(0);
}`,
			);
			const playback = playWavBuffer(wav, 1, controller.signal);
			const settled = Promise.allSettled([playback]);
			cleanup.defer(async () => {
				controller.abort();
				await settled;
			});
			if (abortAfterMs !== undefined) {
				const ready = () =>
					mode === "info-hang"
						? existsSync(startedFile) && readFileSync(startedFile, "utf8").startsWith("polled:")
						: existsSync(startedFile);
				await st.waitFor(() => assert.ok(ready()), { timeout: 5_000 });
				const timer = setTimeout(() => controller.abort(), mode === "info-hang" ? 0 : abortAfterMs);
				st.after(() => clearTimeout(timer));
			}
			return { playback, stoppedFile, cleanupStartedFile, helperPidFile };
		};

		await t.test("normal completion", async (st) => {
			const normal = await runSubcase(st, "normal");
			await normal.playback;
			assert.equal(existsSync(normal.stoppedFile), false);
		});
		await t.test("stop succeeds on abort", async (st) => {
			const stopOk = await runSubcase(st, "stop-ok", 300);
			await assert.rejects(stopOk.playback, { name: "AbortError" });
			assert.equal(existsSync(stopOk.stoppedFile), true);
		});
		await t.test("cleanup stop keeps its own deadline after slow info", async (st) => {
			const slow = await runSubcase(st, "slow-info-stop-ok", 300);
			await assert.rejects(slow.playback, { name: "AbortError" });
			assert.equal(existsSync(slow.stoppedFile), true);
		});
		await t.test("hung stop is bounded", async (st) => {
			const stopHang = await runSubcase(st, "stop-hang", 300);
			const stopHangStart = performance.now();
			await assert.rejects(stopHang.playback, { name: "AbortError" });
			const stopHangElapsed = performance.now() - stopHangStart;
			assert.equal(existsSync(stopHang.cleanupStartedFile), true);
			assert.ok(stopHangElapsed < 6_000, `hung stop took ${stopHangElapsed.toFixed(0)}ms`);
		});
		await t.test("hung info cleanup is bounded", async (st) => {
			const infoHang = await runSubcase(st, "info-hang", 300);
			const infoHangStart = performance.now();
			await assert.rejects(infoHang.playback, { name: "AbortError" });
			const infoHangElapsed = performance.now() - infoHangStart;
			assert.equal(existsSync(infoHang.cleanupStartedFile), true);
			assert.ok(infoHangElapsed < 6_000, `hung info took ${infoHangElapsed.toFixed(0)}ms`);
		});
		await t.test("hung normal info poll times out and triggers cleanup", async (st) => {
			const pollHang = await runSubcase(st, "poll-hang");
			const pollHangStart = performance.now();
			await assert.rejects(pollHang.playback, /timed out|failed to play audio/i);
			const pollHangElapsed = performance.now() - pollHangStart;
			assert.equal(existsSync(pollHang.stoppedFile), true);
			assert.ok(pollHangElapsed < 6_000, `hung poll took ${pollHangElapsed.toFixed(0)}ms`);
		});
		await t.test("cleanup timeout kills the entire Termux process group", async (st) => {
			const groupKill = await runSubcase(st, "group-kill", 300);
			const helperFiredFile = join(dirname(groupKill.helperPidFile), "helper-fired");
			st.after(() => {
				if (existsSync(groupKill.helperPidFile)) {
					const pid = Number(readFileSync(groupKill.helperPidFile, "utf8"));
					if (Number.isInteger(pid) && pid > 0) {
						try {
							process.kill(pid, "SIGKILL");
						} catch {
							// Already exited.
						}
					}
				}
			});
			await assert.rejects(groupKill.playback, { name: "AbortError" });
			const helperPid = Number(readFileSync(groupKill.helperPidFile, "utf8"));
			assert.ok(Number.isInteger(helperPid) && helperPid > 0);
			await st.waitFor(
				() => {
					assert.throws(() => process.kill(helperPid, 0), { code: "ESRCH" });
				},
				{ timeout: 5_000 },
			);
			assert.equal(
				existsSync(helperFiredFile),
				false,
				"killed process-group helper must never run its delayed effect",
			);
		});
	},
);

await test(
	"Replacing TTS playback ignores stale abort failures and preserves the newer utterance status",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async (t) => {
		const f = await fixture(t);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		let requestNumber = 0;
		const firstAborted = Promise.withResolvers<null>();
		t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
			requestNumber += 1;
			if (requestNumber === 1) {
				init.signal?.addEventListener("abort", () => firstAborted.resolve(null), { once: true });
				return new Response(audioEvent(audioPart("audio/pcm", samples)));
			}
			return pendingResponse(init);
		});
		f.manager.appendMessage(fauxAssistantMessage("Older"));
		f.manager.appendMessage(fauxAssistantMessage("Newer"));
		try {
			await f.run("play 2");
			await t.waitFor(() => assert.ok(existsSync(marker)), { timeout: 5_000 });
			assert.equal(f.statuses.at(-1), "tts: speaking");
			const beforeReplace = f.statuses.length;
			await f.run("play 1");
			await firstAborted.promise;
			await t.waitFor(() => assert.ok(existsSync(stopped)), { timeout: 5_000 });
			assert.equal(f.statuses.at(-1), "tts: synthesizing");
			assert.equal(f.statuses.slice(beforeReplace).includes("tts: speaking"), false);
			assert.equal(f.statuses.slice(beforeReplace).includes(undefined), false);
			assert.deepEqual(
				f.notices.filter((item) => item.level === "error"),
				[],
			);
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"Termux replacement serializes stop before the next play and skips superseded cleanup",
	{ skip: process.platform === "win32", timeout: 30_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const dir = temp(t);
		const eventsFile = join(dir, "events.log");
		const stateFile = join(dir, "state.json");
		const releaseFile = join(dir, "release-second");
		const holdFirstPlayFile = join(dir, "hold-first-play");
		const holdSecondPlayFile = join(dir, "hold-second-play");
		const hangSecondPlayFile = join(dir, "hang-second-play");
		const failSecondPlayFile = join(dir, "fail-second-play");
		const wav = Buffer.concat([createWavHeader({ sampleRate: 24000, channels: 1 }, 4), samples]);
		installPlayer(
			t,
			dir,
			"termux-media-player",
			`const fs = require("node:fs");
const path = require("node:path");
const eventsFile = ${JSON.stringify(eventsFile)};
const stateFile = ${JSON.stringify(stateFile)};
const releaseFile = ${JSON.stringify(releaseFile)};
const holdFirstPlayFile = ${JSON.stringify(holdFirstPlayFile)};
const holdSecondPlayFile = ${JSON.stringify(holdSecondPlayFile)};
const hangSecondPlayFile = ${JSON.stringify(hangSecondPlayFile)};
const failSecondPlayFile = ${JSON.stringify(failSecondPlayFile)};
const log = (line) => fs.appendFileSync(eventsFile, line + "\\n");
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { count: 0 };
  state.count += 1;
  if (state.count === 2 && fs.existsSync(failSecondPlayFile)) {
    fs.writeFileSync(stateFile, JSON.stringify(state));
    log("play:2:failed");
    process.stdout.write("Error\\n");
    process.exit(0);
  }
  if (state.count === 2 && fs.existsSync(hangSecondPlayFile)) {
    log("play:2:hung");
    setInterval(() => {}, 1000);
    return;
  }
  state.track = track;
  state.polls = 0;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  log("play:" + state.count + ":" + track);
  const finish = () => {
    process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
    process.exit(0);
  };
  const holdFile = state.count === 1 ? holdFirstPlayFile : holdSecondPlayFile;
  if (fs.existsSync(holdFile)) {
    const timer = setInterval(() => {
      if (!fs.existsSync(holdFile)) {
        clearInterval(timer);
        finish();
      }
    }, 10);
    return;
  }
  finish();
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.polls += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  log("info:" + state.count + ":" + state.polls);
  if (fs.existsSync(releaseFile) && state.count >= 2 && state.polls >= 2) {
    process.stdout.write("No track playing\\n");
    process.exit(0);
  }
  process.stdout.write("Track: " + state.track + "\\n");
  process.exit(0);
}
if (cmd === "stop") {
  const activeTrack = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")).track : "";
  log("stop:start");
  setTimeout(() => {
    log("stop:done");
    if (activeTrack) log("stopped:" + activeTrack);
    process.exit(0);
  }, 400);
}`,
		);
		const readEvents = () =>
			existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").trim().split("\n") : [];

		// Scenario A: a replacement started while the previous utterance's stop is in flight
		// must wait for stop to finish so the stale stop never silences the replacement track.
		const c1 = new AbortController();
		const p1 = playWavBuffer(wav, 1, c1.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))), {
			timeout: 5_000,
		});
		c1.abort();
		await t.waitFor(() => assert.ok(readEvents().includes("stop:start")), { timeout: 5_000 });
		const c2 = new AbortController();
		const p2 = playWavBuffer(wav, 1, c2.signal);
		await assert.rejects(p1, { name: "AbortError" });
		writeFileSync(releaseFile, "go");
		await p2;
		const eventsA = readEvents();
		const stopDoneIdx = eventsA.indexOf("stop:done");
		const play2Idx = eventsA.findIndex((line) => line.startsWith("play:2:"));
		assert.ok(stopDoneIdx >= 0 && play2Idx >= 0, eventsA.join(","));
		assert.ok(
			stopDoneIdx < play2Idx,
			`stale stop must complete before replacement play starts: ${eventsA.join(", ")}`,
		);

		// Scenario B: directly superseding an active utterance skips the old utterance's stop.
		rmSync(eventsFile);
		rmSync(stateFile);
		rmSync(releaseFile);
		const c3 = new AbortController();
		const p3 = playWavBuffer(wav, 1, c3.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))), {
			timeout: 5_000,
		});
		c3.abort();
		const c4 = new AbortController();
		const p4 = playWavBuffer(wav, 1, c4.signal);
		await assert.rejects(p3, { name: "AbortError" });
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("play:2:"))), {
			timeout: 5_000,
		});
		await new Promise((resolve) => {
			setTimeout(resolve, 300);
		});
		writeFileSync(releaseFile, "go");
		await p4;
		const eventsB = readEvents();
		const play2BIdx = eventsB.findIndex((line) => line.startsWith("play:2:"));
		assert.ok(play2BIdx >= 0, eventsB.join(","));
		assert.equal(
			eventsB.slice(play2BIdx).includes("stop:start"),
			false,
			`superseded utterance must not stop replacement track: ${eventsB.join(", ")}`,
		);

		// Scenario C: a replacement queued behind track 1 and canceled before it starts playing
		// must not strip cleanup ownership from track 1.
		rmSync(eventsFile);
		rmSync(stateFile);
		rmSync(releaseFile);
		writeFileSync(holdFirstPlayFile, "hold");
		const c5 = new AbortController();
		const p5 = playWavBuffer(wav, 1, c5.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("play:1:"))), {
			timeout: 5_000,
		});
		const c6 = new AbortController();
		let p6Settled = false;
		const p6 = playWavBuffer(wav, 1, c6.signal).finally(() => {
			p6Settled = true;
		});
		const p6Rejected = assert.rejects(p6, { name: "AbortError" });
		c6.abort();
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		assert.equal(
			p6Settled,
			false,
			"queued replacement must stay queued behind track 1 until track 1 releases",
		);
		c5.abort();
		rmSync(holdFirstPlayFile);
		await Promise.all([p6Rejected, assert.rejects(p5, { name: "AbortError" })]);
		const eventsC = readEvents();
		assert.equal(
			eventsC.some((line) => line.startsWith("play:2:")),
			false,
			`canceled queued replacement must not start: ${eventsC.join(", ")}`,
		);
		assert.ok(
			eventsC.includes("stop:done"),
			`track 1 must still be stopped after a queued replacement is canceled: ${eventsC.join(", ")}`,
		);

		// Scenario D: a replacement launch that fails without reporting "Now Playing:"
		// must leave cleanup ownership on track 1 so aborting track 1 still stops it.
		rmSync(eventsFile);
		rmSync(stateFile);
		writeFileSync(failSecondPlayFile, "fail");
		const c7 = new AbortController();
		const p7 = playWavBuffer(wav, 1, c7.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))), {
			timeout: 5_000,
		});
		await assert.rejects(
			playWavBuffer(wav, 1, new AbortController().signal),
			/Termux could not start audio playback/,
		);
		c7.abort();
		await assert.rejects(p7, { name: "AbortError" });
		const eventsD = readEvents();
		assert.ok(eventsD.includes("play:2:failed"), eventsD.join(","));
		assert.ok(
			eventsD.includes("stop:done"),
			`track 1 must still be stopped after a failed replacement launch: ${eventsD.join(", ")}`,
		);

		// Scenario E: aborting play for track 2 after Android started track 2 (before "Now Playing:"
		// returned) must still stop track 2 via serialized info.includes(track).
		rmSync(eventsFile);
		rmSync(stateFile);
		rmSync(failSecondPlayFile);
		writeFileSync(holdSecondPlayFile, "hold");
		const c8 = new AbortController();
		const p8 = playWavBuffer(wav, 1, c8.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))), {
			timeout: 5_000,
		});
		const c9 = new AbortController();
		const p9 = playWavBuffer(wav, 1, c9.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("play:2:"))), {
			timeout: 5_000,
		});
		c9.abort();
		c8.abort();
		rmSync(holdSecondPlayFile);
		await Promise.all([
			assert.rejects(p9, { name: "AbortError" }),
			assert.rejects(p8, { name: "AbortError" }),
		]);
		const eventsE = readEvents();
		const play2Line = eventsE.find((line) => line.startsWith("play:2:"));
		assert.ok(play2Line !== undefined, eventsE.join(","));
		const track2 = play2Line.slice("play:2:".length);
		assert.equal(
			eventsE.filter((line) => line.startsWith("stopped:")).join(","),
			`stopped:${track2}`,
			`only track 2 should be stopped after Android started it before abort: ${eventsE.join(", ")}`,
		);

		// Scenario F: a hung replacement play must time out and free the transition queue
		// so the aborted utterance's serialized stop still completes without racing a slow play.
		rmSync(eventsFile);
		rmSync(stateFile);
		writeFileSync(hangSecondPlayFile, "hang");
		const c10 = new AbortController();
		const c11 = new AbortController();
		const p10 = playWavBuffer(wav, 1, c10.signal);
		const p10Check = assert.rejects(p10, { name: "AbortError" });
		let p11Check: Promise<void> | undefined;
		try {
			await Promise.race([
				t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))), {
					timeout: 5_000,
				}),
				p10Check,
			]);
			c10.abort();
			p11Check = assert.rejects(
				playWavBuffer(wav, 1, c11.signal),
				/Termux audio playback timed out while starting/,
			);
			await Promise.all([
				p11Check,
				(async () => {
					await t.waitFor(() => assert.ok(readEvents().includes("play:2:hung")), {
						timeout: 5_000,
					});
					await p10Check;
					const eventsF = readEvents();
					const play1Line = eventsF.find((line) => line.startsWith("play:1:"));
					assert.ok(play1Line !== undefined, eventsF.join(","));
					const track1 = play1Line.slice("play:1:".length);
					assert.ok(
						eventsF.includes(`stopped:${track1}`),
						`aborted utterance must still stop track 1 after hung replacement play times out: ${eventsF.join(", ")}`,
					);
				})(),
			]);
		} finally {
			c10.abort();
			c11.abort();
			await Promise.allSettled([p10Check, p11Check]);
		}
	},
);

await test("Stale phase and completion callbacks from an aborted utterance never clobber the replacement", (t) => {
	const checkout = join(import.meta.dirname, "..");
	const agentDir = temp(t);
	const probeScript = [
		"import assert from 'node:assert/strict';",
		"import { registerHooks } from 'node:module';",
		"const stubUrl = 'data:text/javascript,' + encodeURIComponent(`",
		"  export function prepareSpeechText(text) { return text; }",
		"  export function splitSpeechChunks(text) { return text ? [text] : []; }",
		"  export function playSpeech(chunks, readout) {",
		"    const d = Promise.withResolvers();",
		"    globalThis.__ttsCalls.push({ chunks, readout, resolve: d.resolve, reject: d.reject });",
		"    return d.promise;",
		"  }",
		"`);",
		"globalThis.__ttsCalls = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (specifier === './tts-speech.ts' && context.parentURL?.endsWith('/extensions/tts.ts')) {",
		"      return { url: stubUrl, shortCircuit: true };",
		"    }",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const { default: tts } = await import('./extensions/tts.ts');",
		"let command;",
		"tts({",
		"  on() {},",
		"  registerShortcut() {},",
		"  registerCommand(_name, def) { command = def; },",
		"});",
		"const statuses = [];",
		"const notices = [];",
		"const entries = [",
		"  { type: 'message', message: { role: 'assistant', stopReason: 'stop', timestamp: 1, content: [{ type: 'text', text: 'First' }] } },",
		"  { type: 'message', message: { role: 'assistant', stopReason: 'stop', timestamp: 2, content: [{ type: 'text', text: 'Second' }] } },",
		"];",
		"const ctx = {",
		"  hasUI: true,",
		"  sessionManager: { getSessionId: () => 's1', getBranch: () => entries },",
		"  ui: {",
		"    theme: { fg: (_c, text) => text },",
		"    notify: (message, level) => notices.push({ message, level }),",
		"    setStatus: (_key, value) => statuses.push(value),",
		"  },",
		"};",
		"const waitCalls = async (n) => {",
		"  for (let i = 0; i < 100 && globalThis.__ttsCalls.length < n; i++) {",
		"    await new Promise((r) => setTimeout(r, 5));",
		"  }",
		"  assert.equal(globalThis.__ttsCalls.length, n);",
		"};",
		"await command.handler('play 2', ctx);",
		"await waitCalls(1);",
		"assert.equal(statuses.at(-1), 'tts: synthesizing');",
		"await command.handler('play 1', ctx);",
		"await waitCalls(2);",
		"const [first, second] = globalThis.__ttsCalls;",
		"const beforeFirstStale = statuses.length;",
		"first.readout.phase('speaking');",
		"first.reject(new Error('stale failure'));",
		"await new Promise((r) => setTimeout(r, 20));",
		"assert.deepEqual(statuses.slice(beforeFirstStale), [], 'stale phase must not overwrite replacement status');",
		"assert.deepEqual(notices, [], 'aborted utterance rejection must not emit an error notice');",
		"second.readout.phase('speaking');",
		"assert.equal(statuses.at(-1), 'tts: speaking');",
		"await command.handler('play 2', ctx);",
		"await waitCalls(3);",
		"const third = globalThis.__ttsCalls[2];",
		"third.readout.phase('speaking');",
		"assert.equal(statuses.at(-1), 'tts: speaking');",
		"const beforeSecondStale = statuses.length;",
		"second.readout.phase('synthesizing');",
		"second.resolve();",
		"await new Promise((r) => setTimeout(r, 20));",
		"assert.deepEqual(statuses.slice(beforeSecondStale), [], 'stale phase/completion must not revert replacement status');",
		"await command.handler('stop', ctx);",
		"const afterStop = statuses.length;",
		"third.readout.phase('speaking');",
		"third.resolve();",
		"await new Promise((r) => setTimeout(r, 20));",
		"assert.deepEqual(statuses.slice(afterStop), [], 'stale callbacks after stop must stay idle');",
		"assert.equal(statuses.at(-1), undefined);",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: checkout,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
});

await test(
	"Termux playback does not truncate player stdout beyond 64 KiB",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const dir = temp(t);
		installPlayer(
			t,
			dir,
			"termux-media-player",
			`const cmd = process.argv[2];
if (cmd === "play") {
  process.stdout.end("x".repeat(70 * 1024) + "\\nNow Playing: " + process.argv[3] + "\\n");
} else if (cmd === "info") {
  process.stdout.end("No track playing\\n");
}`,
		);
		const wav = Buffer.concat([createWavHeader({ sampleRate: 24000, channels: 1 }, 4), samples]);
		await playWavBuffer(wav, 1, new AbortController().signal);
	},
);
