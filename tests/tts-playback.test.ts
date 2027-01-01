import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { DEFAULT_PI_TTS_CONFIG, saveTtsConfig } from "../extensions/tts-config.ts";
import { planPlayback, planStreamPlayback } from "../extensions/tts-player.ts";
import { buildAtempoFilter, createWavHeader, playSpeech } from "../extensions/tts-speech.ts";
import { gate } from "./support/test-harness.test-support.ts";
import {
	audioEvent,
	audioPart,
	audioResponse,
	fixture,
	installLongRunningPlayer,
	installPlayer,
	pendingResponse,
	samples,
} from "./support/tts-harness.test-support.ts";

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
		server.listen(0, "127.0.0.1", () => {
			resolve();
		});
	});
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => {
			server.close(() => {
				resolve();
			});
		});
	});
	const address = server.address();
	assert.ok(address !== null && typeof address !== "string");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		disconnected: () => disconnected,
	};
}

await test("Player planning selects streaming and file players by platform, rate and atempo chaining", () => {
	const streamPlan = (platform: NodeJS.Platform, speed: number, ...tools: string[]) =>
		planStreamPlayback(speed, platform, (name) => tools.includes(name));
	for (const platform of ["darwin", "linux", "win32"] as const) {
		assert.deepEqual(streamPlan(platform, 1.5, "ffplay", "mpv"), {
			command: "mpv",
			args: ["--no-video", "--really-quiet", "--speed=1.5", "-"],
		});
		assert.deepEqual(streamPlan(platform, 2.5, "ffplay", "play"), {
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
		assert.equal(streamPlan(platform, 1, "ffplay")?.args.includes("-af"), false);
	}
	const streamCases: ReadonlyArray<
		readonly [
			NodeJS.Platform,
			number,
			readonly string[],
			{ command: string; args: string[] } | undefined,
		]
	> = [
		["linux", 1.2, ["play"], { command: "play", args: ["-q", "-t", "wav", "-", "tempo", "1.2"] }],
		["darwin", 1, ["play"], { command: "play", args: ["-q", "-t", "wav", "-"] }],
		["linux", 1, ["paplay", "pw-play", "aplay"], { command: "paplay", args: [] }],
		["linux", 1, ["pw-play", "aplay"], { command: "pw-play", args: ["-"] }],
		["linux", 1, ["aplay"], { command: "aplay", args: ["-q", "-"] }],
		["linux", 1.25, ["paplay", "ffmpeg"], undefined],
		["android", 1, ["termux-media-player"], undefined],
		["win32", 1, ["powershell", "play", "paplay"], undefined],
		["darwin", 1, ["afplay"], undefined],
	];
	for (const [platform, speed, tools, expected] of streamCases) {
		assert.deepEqual(streamPlan(platform, speed, ...tools), expected, `${platform}@${speed}`);
	}

	assert.equal(buildAtempoFilter(0.5), "atempo=0.5");
	assert.equal(buildAtempoFilter(2.5), "atempo=2,atempo=1.25");
	assert.throws(() => buildAtempoFilter(0.49), RangeError);
	assert.throws(() => buildAtempoFilter(3.01), RangeError);

	const filePlan = (platform: NodeJS.Platform, speed: number, ...tools: string[]) =>
		planPlayback("my file.wav", speed, platform, (name) => tools.includes(name));
	const fileCases: ReadonlyArray<
		readonly [NodeJS.Platform, number, readonly string[], string, readonly string[]]
	> = [
		["darwin", 1, [], "afplay", ["my file.wav"]],
		["darwin", 1.5, [], "afplay", ["-r", "1.5", "-q", "1", "my file.wav"]],
		[
			"linux",
			2,
			["ffplay", "mpv"],
			"mpv",
			["--no-video", "--really-quiet", "--speed=2", "my file.wav"],
		],
		[
			"android",
			2.5,
			["ffplay", "play"],
			"ffplay",
			["-nodisp", "-autoexit", "-loglevel", "error", "-af", "atempo=2,atempo=1.25", "my file.wav"],
		],
		["linux", 1.2, ["play"], "play", ["-q", "my file.wav", "tempo", "1.2"]],
		["linux", 1, ["pw-play", "paplay", "aplay"], "paplay", ["my file.wav"]],
		["linux", 1, ["aplay"], "aplay", ["-q", "my file.wav"]],
	];
	for (const [platform, speed, tools, command, args] of fileCases) {
		assert.deepEqual(filePlan(platform, speed, ...tools), [{ command, args }]);
	}
	const steps = filePlan("android", 3, "ffmpeg", "termux-media-player");
	assert.deepEqual(
		steps.map((item) => item.command),
		["ffmpeg", "termux-media-player"],
	);
	assert.equal(steps[0]?.args.at(-1), steps[1]?.args[1]);
	assert.equal(steps[0]?.args.includes("atempo=2,atempo=1.5"), true);
	assert.throws(() => filePlan("linux", 1.2, "aplay"), /ffmpeg/);
	assert.throws(() => filePlan("linux", 1), /player/);
	assert.equal(filePlan("win32", 1, "mpv", "ffplay")[0]?.command, "ffplay");
	assert.match(filePlan("win32", 1, "powershell")[0]?.args.at(-1) ?? "", /SoundPlayer/);
});

await test(
	"Streaming player receives one WAV header per chunk in order and clears status on error",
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
process.stdin.on("data", (chunk) => buffers.push(chunk));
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
	"Early player exit reports backpressure failure and aborts pending SSE read immediately",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async (t) => {
		await t.test("backpressured write reports playback error", async (st) => {
			const f = await fixture(st);
			installPlayer(st, f.dir, "mpv", "process.exit(1);");
			st.mock.method(globalThis, "fetch", async () =>
				audioResponse("audio/pcm", Buffer.alloc(1024 * 1024)),
			);
			f.manager.appendMessage(fauxAssistantMessage("Play"));
			await f.run("play");
			await st.waitFor(() => assert.equal(f.statuses.at(-1), undefined), { timeout: 5_000 });
			assert.deepEqual(f.notices, [{ level: "error", message: "TTS: mpv failed to play audio" }]);
		});

		await t.test(
			"mid-stream player exit aborts SSE fetch without waiting for session cancel",
			async (st) => {
				const f = await fixture(st);
				const server = await silentAfterFirstChunk(st);
				installPlayer(st, f.dir, "mpv", "process.stdin.once('data', () => process.exit(0));");
				const requests = st.mock.method(globalThis, "fetch");
				const signal = AbortSignal.timeout(3_000);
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
				await st.waitFor(() => assert.ok(server.disconnected()), { timeout: 5_000 });
			},
		);
	},
);

await test(
	"First SSE chunk starts playback before EOF and shutdown closes the live request and player",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		const { baseUrl, requests, disconnected } = await silentAfterFirstChunk(t);
		await saveTtsConfig({ baseUrl }, f.dir);
		await f.run("on");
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
	},
);

await test(
	"Buffered fallback writes a private sized WAV and removes it on stop",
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
setTimeout(() => process.exit(1), 20_000);
setInterval(() => {}, 1000);`,
		);
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const writer = writable.getWriter();
		t.after(() => writer.abort().catch(() => undefined));
		t.mock.method(globalThis, "fetch", async () => new Response(readable));
		f.manager.appendMessage(fauxAssistantMessage("Buffered"));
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
	},
);

await test(
	"Replacing playback ignores stale abort failures and preserves the replacement lifecycle",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async (t) => {
		const f = await fixture(t);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		let requestNumber = 0;
		const firstAborted = gate();
		const secondReady = gate();
		t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
			requestNumber += 1;
			if (requestNumber === 1) {
				init.signal?.addEventListener(
					"abort",
					() => {
						firstAborted.open();
					},
					{ once: true },
				);
				return audioResponse("audio/pcm", samples);
			}
			await Promise.race([secondReady.promise, pendingResponse(init)]);
			return audioResponse("audio/pcm", samples);
		});
		f.manager.appendMessage(fauxAssistantMessage("Older"));
		f.manager.appendMessage(fauxAssistantMessage("Newer"));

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

		rmSync(marker, { force: true });
		rmSync(stopped, { force: true });
		secondReady.open();
		await t.waitFor(() => assert.ok(existsSync(marker)), { timeout: 5_000 });
		assert.equal(f.statuses.at(-1), "tts: speaking");
		await f.run("stop");
		await t.waitFor(() => assert.ok(existsSync(stopped)), { timeout: 5_000 });
		assert.equal(f.statuses.at(-1), undefined);
		assert.deepEqual(
			f.notices.filter((item) => item.level === "error"),
			[],
		);
	},
);
