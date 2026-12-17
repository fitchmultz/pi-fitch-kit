import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	checkClientVideoMediaSize,
	probeClientVideo,
	readClientVideo,
} from "../extensions/watch-video-decode.ts";
import { resolveClientVideoRoute } from "../extensions/watch-video-routes.ts";
import { injectOpenAIClientVideo } from "../extensions/watch-video-wire-apply.ts";

const direct = {
	api: "openai-responses",
	provider: "openai",
	id: "gpt-6.3-astra",
	baseUrl: "https://api.openai.com/v1",
};
const gateway = {
	...direct,
	provider: "cloudflare-ai-gateway",
	id: "openai/gpt-6.3-astra",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gateway/openai",
};
const apiKey = { ok: true as const, apiKey: "sk-test" };
const MiB = 1024 * 1024;

await test("Astra video_read requires a verified Responses endpoint and API-key auth", () => {
	assert.equal(resolveClientVideoRoute(direct, apiKey, false)?.wire, "openai-responses-video-read");
	assert.equal(resolveClientVideoRoute(gateway, apiKey, false)?.maxRequestBytes, 32 * MiB);
	assert.equal(
		resolveClientVideoRoute(
			gateway,
			{
				ok: true,
				headers: { "CF-AIG-Authorization": "Bearer gateway-token", Authorization: null },
			},
			false,
		)?.wire,
		"openai-responses-video-read",
	);
	assert.equal(
		resolveClientVideoRoute({ ...gateway, inputLimits: { maxRequestBytes: 1024 } }, apiKey, false)
			?.maxRequestBytes,
		1024,
	);
	assert.equal(resolveClientVideoRoute(direct, apiKey, true), undefined);
	assert.equal(
		resolveClientVideoRoute({ ...gateway, provider: "azure" }, apiKey, false),
		undefined,
	);
	assert.equal(
		resolveClientVideoRoute(direct, { ok: true, apiKey: "eyJ.token.oauth" }, false),
		undefined,
	);
	assert.equal(
		resolveClientVideoRoute(gateway, { ok: true, apiKey: "eyJ.token.oauth" }, false),
		undefined,
	);
	assert.equal(
		resolveClientVideoRoute(
			direct,
			{ ok: true, headers: { Authorization: "Bearer eyJ.token.oauth" }, apiKey: "sk-test" },
			false,
		),
		undefined,
	);
	assert.equal(
		resolveClientVideoRoute(direct, { ok: false, error: "unavailable" }, false),
		undefined,
	);
	assert.equal(resolveClientVideoRoute(direct, { ok: true }, false), undefined);
	assert.equal(
		resolveClientVideoRoute(
			direct,
			{ ...apiKey, baseUrl: "https://chatgpt.com/backend-api" },
			false,
		),
		undefined,
	);
	for (const override of [
		{ provider: "openai-codex" },
		{ provider: "chatgpt-rotate" },
		{ provider: "azure-openai-responses" },
		{ api: "openai-codex-responses" },
		{ api: "openai-completions" },
		{ id: "gpt-6.2-astra" },
		{ baseUrl: "https://tenant.openai.azure.com/openai/v1" },
		{ baseUrl: "https://api.openai.com:123/v1" },
		{ baseUrl: `${gateway.baseUrl}/anthropic` },
		{ baseUrl: "https://api.openai.com.evil.test/v1" },
	]) {
		assert.equal(resolveClientVideoRoute({ ...direct, ...override }, apiKey, false), undefined);
	}
});

await test("Responses injection places references after their tool outputs and rehydrates bounded read results", async () => {
	const attach = { type: "function_call_output", call_id: "watch", output: "Attached" };
	const read = {
		type: "video_read_call_output",
		call_id: "read",
		status: "completed",
		output: "Shorter, please.",
	};
	const ordinary = { type: "function", name: "watch_video" };
	const tool = { type: "video_read", execution: "client" };
	const payload = { input: [attach, read], tools: [ordinary, tool, tool] };
	const output = {
		frames: [{ timestamp_seconds: 0, image_url: `data:image/png;base64,${"x".repeat(512)}` }],
	};
	const references = new Map([["watch", "video_opaque"]]);
	const reads = new Map([
		["read", { output, bytes: Buffer.byteLength(JSON.stringify(output)), audioBytes: 30 }],
	]);
	const injected = await injectOpenAIClientVideo(payload, references, reads, {
		bytes: 2048,
		audio: 64,
	});
	assert.deepEqual(injected?.tools, [ordinary, tool]);
	assert.deepEqual(injected.input, [
		attach,
		{
			role: "user",
			content: [
				{ type: "input_text", text: "Attached video video_opaque" },
				{ type: "input_video_reference", execution: "client", video_id: "video_opaque" },
			],
		},
		{ ...read, output },
	]);
	assert.deepEqual(payload.input, [attach, read]);
	const tileNotice = "Partial video read: inspect the remaining crop.";
	const tiled = new Map([
		[
			"read",
			{ output, bytes: Buffer.byteLength(JSON.stringify(output)), audioBytes: 0, tileNotice },
		],
	]);
	const withTile = await injectOpenAIClientVideo(payload, references, tiled, {
		bytes: 2048,
		audio: 64,
	});
	assert.ok(Array.isArray(withTile?.input));
	assert.deepEqual(withTile.input.slice(-2), [
		{ ...read, output },
		{ role: "user", content: tileNotice },
	]);
	const exact = Buffer.byteLength(JSON.stringify(withTile));
	assert.deepEqual(
		await injectOpenAIClientVideo(payload, references, tiled, { bytes: exact, audio: 64 }),
		withTile,
	);
	const tooSmall = await injectOpenAIClientVideo(payload, references, tiled, {
		bytes: exact - 1,
		audio: 64,
	});
	assert.ok(Array.isArray(tooSmall?.input));
	assert.deepEqual(tooSmall.input.at(-1), read, "Never show an unlabeled partial frame");
	const limited = await injectOpenAIClientVideo(payload, references, reads, {
		bytes: 500,
		audio: 64,
	});
	assert.ok(Array.isArray(limited?.input));
	assert.deepEqual(limited.input.at(-1), read);
	const freshFailure = await injectOpenAIClientVideo(
		payload,
		references,
		reads,
		{ bytes: 500, audio: 64 },
		new Map([["read", () => Promise.resolve("Too many frames. Request a shorter interval.")]]),
	);
	assert.ok(Array.isArray(freshFailure?.input));
	assert.deepEqual(freshFailure.input.at(-1), {
		...read,
		output: "Too many frames. Request a shorter interval.",
	});
	assert.ok(Buffer.byteLength(JSON.stringify(freshFailure)) <= 500);
	const evicted = {
		...read,
		call_id: "earlier",
		output: "Use observations from this earlier tile.".repeat(3),
	};
	const batched = await injectOpenAIClientVideo(
		{ ...payload, input: [attach, evicted, read] },
		references,
		reads,
		{ bytes: 2048, audio: 64 },
		new Map(
			["earlier", "read"].map((id) => [id, () => assert.fail("No re-decode for evicted reads")]),
		),
	);
	assert.ok(Array.isArray(batched?.input));
	assert.match(JSON.stringify(batched.input.at(-2)), /Retry this read alone/u);
	assert.deepEqual(batched.input.at(-1), { ...read, output });
	const audioLimited = await injectOpenAIClientVideo(payload, references, reads, {
		bytes: 2048,
		audio: 29,
	});
	assert.ok(Array.isArray(audioLimited?.input));
	assert.deepEqual(audioLimited.input.at(-1), read);
	assert.equal(
		await injectOpenAIClientVideo(payload, new Map(), reads, { bytes: 2048, audio: 64 }),
		undefined,
	);
});

await test("Responses reports an omitted attachment when its reference and tool exceed the cap", async () => {
	const attach = {
		type: "function_call_output",
		call_id: "watch",
		output: "Attached video video_opaque for native video inspection.",
	};
	const unrelated = { ...attach, call_id: "other", output: "Other result." };
	const ordinary = { type: "function", name: "watch_video" };
	const payload = { input: [unrelated, attach], tools: [ordinary] };
	const budget = Buffer.byteLength(JSON.stringify(payload));
	const rewritten = await injectOpenAIClientVideo(
		payload,
		new Map([["watch", "video_opaque"]]),
		new Map(),
		{ bytes: budget, audio: 64 },
	);
	assert.deepEqual(rewritten, {
		tools: [ordinary],
		input: [unrelated, { ...attach, output: "[Video attachment omitted: request cap exceeded.]" }],
	});
	assert.ok(Buffer.byteLength(JSON.stringify(rewritten)) <= budget);
	assert.deepEqual(payload.input, [unrelated, attach]);
});

await test("Astra measures images in raw bytes and audio in data-URL bytes within the request budget", () => {
	const limit = 50 * MiB;
	const imageBytes = "data:image/png;base64,".length + 4 * Math.ceil(limit / 3);
	assert.doesNotThrow(() => checkClientVideoMediaSize("image", limit, imageBytes));
	assert.throws(
		() => checkClientVideoMediaSize("image", limit, imageBytes - 1),
		/shorter interval/u,
	);
	assert.throws(
		() => checkClientVideoMediaSize("image", limit + 1, imageBytes + 4),
		/shorter interval/u,
	);
	const maxAudio = Math.floor((limit - "data:audio/wav;base64,".length) / 4) * 3;
	assert.doesNotThrow(() => checkClientVideoMediaSize("audio", maxAudio, 511 * MiB));
	assert.throws(
		() => checkClientVideoMediaSize("audio", maxAudio + 1, 511 * MiB),
		/shorter interval/u,
	);
});

const runFFmpeg = (...args: string[]) =>
	execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args]);
const hasFFmpeg = ["ffmpeg", "ffprobe"].every(
	(program) => spawnSync(program, ["-version"]).status === 0,
);
await test(
	"Astra probes real local video and decodes cropped timestamped PNG frames and WAV",
	{ skip: !hasFFmpeg },
	async () => {
		const folder = await mkdtemp(join(tmpdir(), "pi-video-decode-"));
		try {
			const path = join(folder, "with-audio.mp4");
			runFFmpeg(
				"-f",
				"lavfi",
				"-i",
				"color=red:s=160x96:r=8:d=1,drawbox=x=80:y=0:w=80:h=96:color=blue:t=fill",
				"-f",
				"lavfi",
				"-i",
				"sine=f=440:d=1",
				"-c:v",
				"mpeg4",
				"-c:a",
				"aac",
				"-shortest",
				path,
			);
			const source = await probeClientVideo(path, undefined);
			assert.match(source.videoId, /^video_[a-f0-9]{32}$/u);
			assert.equal((await probeClientVideo(path, undefined)).videoId, source.videoId);
			assert.deepEqual(source.metadata, {
				duration_seconds: 1,
				width: 160,
				height: 96,
				source_fps: 8,
				has_audio: true,
			});
			const params = {
				video_id: source.videoId,
				start_seconds: 0.25,
				end_seconds: 0.75,
				modalities: ["frames", "audio"] as const,
			};
			const slice = {
				...params,
				modalities: [...params.modalities],
				frames: {
					fps: 4,
					crop: { x: 80, y: 0, width: 80, height: 96 },
					size: { width: 40, height: 30 },
				},
				compression: 0.05,
			};
			const read = await readClientVideo(source, slice, MiB, undefined);
			assert.ok(read);
			const pinned = await probeClientVideo(path, undefined, 120);
			assert.notEqual(pinned.videoId, source.videoId);
			assert.notEqual(pinned.videoId, (await probeClientVideo(path, undefined, 60)).videoId);
			const fullRate = await readClientVideo(
				pinned,
				{ ...slice, video_id: pinned.videoId },
				MiB,
				undefined,
			);
			assert.deepEqual(
				fullRate?.output.frames.map((frame) => frame.timestamp_seconds),
				[0.25, 0.375, 0.5, 0.625],
			);
			const { output, bytes, audioBytes } = read;
			assert.deepEqual(
				await readClientVideo(source, { ...slice, compression: 1 }, MiB, undefined),
				read,
			);
			assert.deepEqual(
				output.frames.map((frame) => frame.timestamp_seconds),
				[0.25, 0.5],
			);
			for (const frame of output.frames) {
				const png = Buffer.from(frame.image_url.replace("data:image/png;base64,", ""), "base64");
				assert.ok(png.length < 512, "solid-color PNG must use normal compression");
				assert.equal(png.readUInt32BE(16), 40);
				assert.equal(png.readUInt32BE(20), 30);
				const rgb = execFileSync(
					"ffmpeg",
					[
						"-v",
						"error",
						"-i",
						"pipe:0",
						"-f",
						"rawvideo",
						"-pix_fmt",
						"rgb24",
						"-threads",
						"1",
						"pipe:1",
					],
					{ input: png },
				);
				assert.ok(
					(rgb[2] ?? 0) > 200 && (rgb[0] ?? 0) < 30,
					"crop must select blue pixels before resizing",
				);
			}
			assert.equal(output.audio?.start_seconds, 0.25);
			const audio = Buffer.from(
				output.audio.audio_url.replace("data:audio/wav;base64,", ""),
				"base64",
			);
			assert.equal(audio.toString("ascii", 0, 4), "RIFF");
			assert.equal(audio.readUInt32LE(40), audioBytes);
			assert.ok(audioBytes >= 1200);
			assert.equal(bytes, Buffer.byteLength(JSON.stringify(output)));
			const short = await readClientVideo(
				source,
				{ ...params, end_seconds: 0.251, modalities: ["audio"] },
				MiB,
				undefined,
			);
			assert.ok(short?.output.audio);
			assert.equal(short.audioBytes, 1200);
			const shortPcm = Buffer.from(
				short.output.audio.audio_url.split(",")[1] ?? "",
				"base64",
			).subarray(44);
			const end = 24 * 4; // 1 ms at 24 kHz, two 16-bit channels.
			assert.ok(shortPcm.subarray(0, end).some((byte) => byte !== 0));
			assert.ok(
				shortPcm.subarray(end).every((byte) => byte === 0),
				"only silence after end_seconds",
			);
			for (const size of [
				{ width: 1_000_000, height: 1 },
				{ width: 8192, height: 8192 },
			]) {
				await assert.rejects(
					readClientVideo(
						source,
						{ ...params, modalities: ["audio", "frames"], frames: { size } },
						MiB,
						undefined,
					),
					/shorter interval/u,
				);
			}
			await assert.rejects(
				readClientVideo(source, { ...params, modalities: ["frames", "audio"] }, 4096, undefined),
				/shorter interval/u,
			);
			await assert.rejects(
				readClientVideo(
					source,
					{
						...params,
						modalities: ["frames"],
						frames: { crop: { x: 159, y: 0, width: 10, height: 10 } },
					},
					MiB,
					undefined,
				),
				/outside the source/u,
			);
			await writeFile(path, "broken");
			await assert.rejects(
				readClientVideo(source, { ...params, modalities: ["frames"] }, MiB, undefined),
				/local video changed/u,
			);
			await assert.rejects(
				probeClientVideo(path, undefined),
				(error: Error) => !error.message.includes(folder),
			);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
);

await test(
	"Astra samples high-rate streams across seeks, audio offsets and variable-rate bursts",
	{ skip: !hasFFmpeg },
	async () => {
		const folder = await mkdtemp(join(tmpdir(), "pi-video-rate-"));
		try {
			const silentPath = join(folder, "silent.mkv");
			// Matroska rounds timestamps to milliseconds, so adjacent source frames can share a bucket.
			runFFmpeg("-f", "lavfi", "-i", "color=blue:s=80x48:r=120:d=1", "-c:v", "mpeg4", silentPath);
			const silent = await probeClientVideo(silentPath, undefined, 120);
			assert.equal(silent.metadata.source_fps, 120);
			const offsetPath = join(folder, "audio-first.mkv");
			runFFmpeg(
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=48000:d=1.008",
				"-itsoffset",
				"0.008",
				"-i",
				silentPath,
				"-map",
				"1:v",
				"-map",
				"0:a",
				"-c:v",
				"copy",
				"-c:a",
				"pcm_s16le",
				offsetPath,
			);
			const offset = await probeClientVideo(offsetPath, undefined, 120);
			const delayed = await readClientVideo(
				offset,
				{
					video_id: offset.videoId,
					start_seconds: 0.008,
					end_seconds: 1.008,
					modalities: ["frames"],
				},
				MiB,
				undefined,
			);
			assert.ok(delayed);
			assert.equal(delayed.output.frames.length, 120);
			assert.equal(delayed.output.frames[0]?.timestamp_seconds, 0.008);
			const silentParams = { video_id: silent.videoId, start_seconds: 0, end_seconds: 3 };
			const silentRead = await readClientVideo(
				silent,
				{ ...silentParams, modalities: ["frames", "audio"] },
				MiB,
				undefined,
			);
			assert.ok(silentRead);
			assert.equal(silentRead.output.audio, undefined);
			assert.equal(silentRead.output.frames.length, 120);
			assert.ok(silentRead.output.frames.every((frame) => frame.timestamp_seconds < 1));
			const seek = await readClientVideo(
				silent,
				{
					video_id: silent.videoId,
					start_seconds: 0.009,
					end_seconds: 0.909,
					modalities: ["frames"],
				},
				MiB,
				undefined,
			);
			assert.ok(seek);
			assert.deepEqual(
				seek.output.frames,
				silentRead.output.frames.filter(
					({ timestamp_seconds }) => timestamp_seconds >= 0.009 && timestamp_seconds < 0.909,
				),
			);
			// Simulate a large variable-rate source with a 120-frame burst but a low clip-wide average.
			const burst = {
				...silent,
				metadata: { ...silent.metadata, width: 1920, height: 1440, source_fps: 12 },
			};
			await assert.rejects(
				readClientVideo(burst, { ...silentParams, modalities: ["frames"] }, MiB, undefined),
				/shorter interval/u,
			);
			const halfRate = await probeClientVideo(silentPath, undefined, 60);
			const sampled = await readClientVideo(
				{ ...halfRate, metadata: burst.metadata },
				{ ...silentParams, video_id: halfRate.videoId, modalities: ["frames"] },
				MiB,
				undefined,
			);
			assert.ok(sampled);
			assert.equal(sampled.output.frames.length, 60);
			assert.equal(
				await readClientVideo(silent, { ...silentParams, modalities: ["audio"] }, MiB, undefined),
				undefined,
			);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
);

await test(
	"Oversized native frames keep full-resolution pixels across the tile seam",
	{ skip: !hasFFmpeg },
	async () => {
		const folder = await mkdtemp(join(tmpdir(), "pi-video-tiles-"));
		try {
			const path = join(folder, "tiles.mkv");
			runFFmpeg(
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=324x162:r=1:d=1,noise=alls=40:allf=u,format=yuv420p10le,crop=323:161:0:0:exact=1",
				"-c:v",
				"ffv1",
				path,
			);
			const source = await probeClientVideo(path, undefined, 120);
			const params = { video_id: source.videoId, start_seconds: 0, end_seconds: 1 };
			const next = { x: 161, y: 0, width: 162, height: 161 };
			const read = async (budget: number, crop?: typeof next) => {
				const result = await readClientVideo(
					source,
					{
						...params,
						modalities: ["frames"],
						frames: crop === undefined ? {} : { crop },
					},
					budget,
					undefined,
				);
				assert.ok(result);
				assert.ok(result.bytes <= budget);
				const [frame] = result.output.frames;
				assert.ok(frame);
				assert.equal(frame.timestamp_seconds, 0);
				const png = Buffer.from(frame.image_url.split(",")[1] ?? "", "base64");
				assert.equal(png[24], 16);
				const pixels = execFileSync(
					"ffmpeg",
					["-v", "error", "-i", "pipe:0", "-pix_fmt", "rgb48be", "-f", "rawvideo", "pipe:1"],
					{ input: png },
				);
				return { ...result, pixels };
			};
			const full = await read(MiB);
			assert.equal(full.tileNotice, undefined);
			const budget = Math.floor(full.bytes * 0.8);
			const first = await read(budget);
			assert.equal(first.tileNotice?.includes(JSON.stringify(next)), true);
			const second = await read(budget, next);
			assert.equal(second.tileNotice, undefined);
			const nested = await read(Math.floor(second.bytes * 0.8), next);
			assert.equal(
				nested.tileNotice?.includes(`within the requested crop ${JSON.stringify(next)}`),
				true,
			);
			for (let row = 0; row < 161; row++) {
				const left = row * 161 * 6;
				const right = row * 162 * 6;
				const stitched = Buffer.concat([
					first.pixels.subarray(left, left + 161 * 6),
					second.pixels.subarray(right, right + 162 * 6),
				]);
				assert.deepEqual(stitched, full.pixels.subarray(row * 323 * 6, (row + 1) * 323 * 6));
			}
			// A tile that fits by itself may not fit alongside the conversation and its label.
			const limit = first.bytes + 200;
			const fitted = await injectOpenAIClientVideo(
				{
					previous_response_id: "prior",
					input: [{ type: "video_read_call_output", call_id: "latest", output: "pending" }],
				},
				new Map([["watch", source.videoId]]),
				new Map([["latest", first]]),
				{ bytes: limit, audio: 0 },
				new Map([["latest", async (available: number) => await read(available)]]),
			);
			assert.ok(Array.isArray(fitted?.input));
			assert.match(JSON.stringify(fitted.input), /Partial video read/u);
			assert.match(JSON.stringify(fitted.input), /data:image\/png/u);
			assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= limit);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
);

await test(
	"Astra preserves source frames across fractional starts and sub-microsecond ticks",
	{ skip: !hasFFmpeg },
	async () => {
		const folder = await mkdtemp(join(tmpdir(), "pi-video-ticks-"));
		try {
			// Start audio just below and above half a millisecond, with video at 25 ms.
			for (const [audioSamples, firstUs, seek, timescale] of [
				[19, 24_604, 0.0262, 1000],
				[29, 24_396, 0.0268, 1000],
				[19, 24_604, 0.0262, 10_000_000],
			] as const) {
				const path = join(folder, `${audioSamples}-${timescale}.mov`);
				runFFmpeg(
					"-f",
					"lavfi",
					"-i",
					"color=blue:s=80x48:r=120:d=1",
					"-f",
					"lavfi",
					"-i",
					"anullsrc=r=48000:d=1",
					"-vf",
					"setpts=PTS+3",
					"-af",
					`asetpts=PTS+${audioSamples}`,
					"-c:v",
					"mpeg4",
					"-c:a",
					"pcm_s16le",
					"-video_track_timescale",
					String(timescale),
					"-movie_timescale",
					"48000",
					path,
				);
				const source = await probeClientVideo(path, undefined, 120);
				const timestamps = async (start_seconds: number, end_seconds: number) => {
					const slice = await readClientVideo(
						source,
						{ video_id: source.videoId, start_seconds, end_seconds, modalities: ["frames"] },
						MiB,
						undefined,
					);
					return slice?.output.frames.map((frame) => frame.timestamp_seconds);
				};
				// Frame times round to milliseconds on the coarse track and microseconds on the fine one.
				const unitUs = timescale === 1000 ? 1000 : 1;
				const expected = Array.from(
					{ length: 120 },
					(_, i) => (firstUs + Math.round((i * 1e6) / (120 * unitUs)) * unitUs) / 1e6,
				);
				assert.deepEqual(await timestamps(0, 2), expected);
				assert.deepEqual(await timestamps(seek, 0.7262), expected.slice(1, 85));
				assert.deepEqual(
					await timestamps(0.0242, 0.03261),
					expected.filter((t) => t < 0.03261),
				);
			}
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
);

await test(
	"Astra hard-kills decoders that ignore SIGTERM on cancellation and at the deadline",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async () => {
		const folder = await mkdtemp(join(tmpdir(), "pi-video-deadline-"));
		const originalPath = process.env.PATH;
		try {
			await writeFile(
				join(folder, "ffprobe"),
				`#!${process.execPath}
const { renameSync, writeFileSync } = require("node:fs");
const input = process.argv.at(-1);
process.on("SIGTERM", () => writeFileSync(input + ".sigterm", "sent"));
const pidPath = input + ".pid";
const pidTmp = pidPath + ".tmp";
writeFileSync(pidTmp, String(process.pid));
renameSync(pidTmp, pidPath);
setInterval(() => {}, 60_000);
`,
				{ mode: 0o755 },
			);
			process.env.PATH = `${folder}:${originalPath ?? ""}`;
			const deadline = join(folder, "deadline.mp4");
			const canceled = join(folder, "canceled.mp4");
			await Promise.all([writeFile(deadline, ""), writeFile(canceled, "")]);
			const controller = new AbortController();
			const deadlineFailure = assert.rejects(
				probeClientVideo(deadline, undefined, undefined, 1_500),
				{
					message: /^Video decoding timed out\./u,
				},
			);
			const canceledFailure = assert.rejects(probeClientVideo(canceled, controller.signal), {
				name: "AbortError",
			});
			const waitForPid = async () => {
				for (let attempt = 0; attempt < 100; attempt++) {
					try {
						const raw = await readFile(`${canceled}.pid`, "utf8");
						const pid = Number(raw.trim());
						if (Number.isInteger(pid) && pid > 0) {
							return;
						}
					} catch (error) {
						if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
							throw error;
						}
					}
					await delay(20);
				}
				assert.fail("ffprobe did not publish a valid PID after 100 attempts");
			};
			const assertKilled = async (path: string) => {
				const pid = Number(await readFile(`${path}.pid`, "utf8"));
				assert.ok(Number.isInteger(pid) && pid > 0);
				assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			};
			try {
				await waitForPid();
			} finally {
				controller.abort();
				await canceledFailure;
			}
			await assertKilled(canceled);
			await assert.rejects(readFile(`${canceled}.sigterm`), { code: "ENOENT" });
			await deadlineFailure;
			await assertKilled(deadline);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			await rm(folder, { recursive: true, force: true });
		}
	},
);
