import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createWavHeader, parsePcmAudioFormat, streamSpeech } from "../extensions/tts-speech.ts";
import { invisibleReplies } from "./support/test-harness.test-support.ts";
import {
	audioEvent,
	audioPart,
	audioResponse,
	samples,
	temp,
} from "./support/tts-harness.test-support.ts";

const request = {
	text: "Hello",
	voice: "Sulafat",
	style: "Warm",
	route: {
		url: "https://example.test",
		headers: { "x-goog-api-key": "fixture-key", "cf-aig-authorization": "Bearer gateway-key" },
	},
	signal: new AbortController().signal,
};

await test("The built ./tts export prepares and streams speech with no Pi installation", (t) => {
	const cwd = temp(t);
	const checkout = join(import.meta.dirname, "..");
	const kit = join(cwd, "node_modules/@fitchmultz/pi-fitch-kit");
	mkdirSync(kit, { recursive: true });
	cpSync(join(checkout, "package.json"), join(kit, "package.json"));
	cpSync(join(checkout, "dist"), join(kit, "dist"), { recursive: true });
	for (const name of ["marked", "entities", "eventsource-parser"]) {
		cpSync(join(checkout, "node_modules", name), join(cwd, "node_modules", name), {
			recursive: true,
		});
	}
	const hookPath = join(cwd, "tui-probe-hook.mjs");
	writeFileSync(
		hookPath,
		[
			'import { registerHooks } from "node:module";',
			"globalThis.__tuiRequests = 0;",
			"registerHooks({",
			"  resolve(specifier, context, nextResolve) {",
			'    if (specifier === "@earendil-works/pi-tui") globalThis.__tuiRequests += 1;',
			"    return nextResolve(specifier, context);",
			"  },",
			"});",
			"",
		].join("\n"),
	);
	const resolveProbePath = join(cwd, "resolve-probe.mjs");
	writeFileSync(resolveProbePath, 'import "@earendil-works/pi-tui";\n');
	const probe = spawnSync(
		process.execPath,
		["--import", pathToFileURL(hookPath).href, "--input-type=module"],
		{
			cwd,
			encoding: "utf8",
			timeout: 10_000,
			input: `
			import assert from "node:assert/strict";
			const tuiRequests = () => globalThis.__tuiRequests;
			const tts = await import("@fitchmultz/pi-fitch-kit/tts");
			assert.equal(tuiRequests(), 0, "standalone TTS must not resolve pi-tui");
			assert.throws(() => import.meta.resolve("@earendil-works/pi-coding-agent"), {code: "ERR_MODULE_NOT_FOUND"});
			assert.equal(tts.prepareSpeechText("**Pi** &amp; PocketMux"), "Pie & Pocket Mucks");
			assert.equal(tts.prepareSpeechText("\\u065F"), "\\u065F");
			assert.equal(tts.prepareSpeechText("\\u1734"), "");
			for (const text of ${JSON.stringify(invisibleReplies)}) {
				assert.equal(tts.prepareSpeechText(text), "");
				assert.deepEqual(tts.splitSpeechChunks(text), []);
			}
			const beforeControl = tuiRequests();
			await assert.rejects(import(${JSON.stringify(pathToFileURL(resolveProbePath).href)}), {code: "ERR_MODULE_NOT_FOUND"});
			assert.equal(tuiRequests(), beforeControl + 1, "resolution probe observes missing pi-tui imports");
			assert.equal(tts.DEFAULT_TTS_CONFIG.rate, 1.25);
			assert.equal(tts.DEFAULT_TTS_CONFIG.voice, "Sulafat");
			assert.equal(tts.DEFAULT_TTS_BASE_URL, "https://generativelanguage.googleapis.com/v1beta");
			assert.equal(tts.buildAtempoFilter(3), "atempo=2,atempo=1.5");
			const audio = tts.streamSpeech({
				...tts.DEFAULT_TTS_CONFIG,
				text: "Hello",
				route: {url: "https://example.test", headers: {}},
				signal: new AbortController().signal,
				fetchImpl: async () => new Response(${JSON.stringify(audioEvent(audioPart("audio/pcm", samples)))}),
			});
			assert.deepEqual(await Array.fromAsync(audio), [
				{data: Buffer.from([1, 2, 3, 4]), format: {sampleRate: 24000, channels: 1}},
			]);
		`,
		},
	);
	assert.equal(probe.status, 0, probe.stderr);
});

await test("Streaming synthesis sends Gemini speech metadata and reads all inline audio parts", async () => {
	const audio = streamSpeech({
		...request,
		fetchImpl: async (url, init) => {
			assert.equal(url, request.route.url);
			assert.equal(init?.method, "POST");
			assert.equal(init.signal, request.signal);
			assert.deepEqual(init.headers, request.route.headers);
			assert.ok(typeof init.body === "string");
			assert.deepEqual(JSON.parse(init.body), {
				contents: [{ role: "user", parts: [{ text: "Hello", speechMetadata: { style: "Warm" } }] }],
				generationConfig: {
					responseModalities: ["AUDIO"],
					speechConfig: { voiceConfig: { voice: "Sulafat" } },
				},
			});
			return new Response(
				audioEvent(
					{ text: "metadata" },
					audioPart("audio/L16;codec=pcm;rate=16000; channels=2", samples),
					audioPart("audio/pcm", samples),
				),
			);
		},
	});
	assert.deepEqual(await collectAudio(audio), [
		{ format: { sampleRate: 16000, channels: 2 }, data: samples },
		{ format: { sampleRate: 24000, channels: 1 }, data: samples },
	]);
});

async function collectAudio(audio: ReturnType<typeof streamSpeech>) {
	const chunks = [];
	for await (const chunk of audio) {
		chunks.push(chunk);
	}
	return chunks;
}

function readAudio(response: Response) {
	return collectAudio(streamSpeech({ ...request, fetchImpl: async () => response }));
}

await test("SSE handles byte-split UTF-8, CRLF and multiple data lines, discarding incomplete events at EOF", async () => {
	const part = audioPart("audio/l16; rate=24000; channels=1", samples);
	const event = audioEvent({ text: "🌍" }, part).replace('"parts":', '"parts":\ndata: ');
	const bytes = Buffer.from(
		`: keep-alive\nevent: message\n${event}${event}${event.trimEnd()}`.replaceAll("\n", "\r\n"),
	);
	const response = new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) {
					controller.enqueue(Uint8Array.of(byte));
				}
				controller.close();
			},
		}),
	);
	const expected = { format: { sampleRate: 24000, channels: 1 }, data: samples };
	assert.deepEqual(await readAudio(response), [expected, expected]);
});

await test("SSE accepts bare CR, skips whitespace and stops at [DONE]", async () => {
	const event = audioEvent(audioPart("audio/pcm", samples)).replaceAll("\n", "\r");
	const response = new Response(`data:  \t\r\r${event}data: [DONE]\r\r${event}`);
	assert.deepEqual(await readAudio(response), [
		{ format: { sampleRate: 24000, channels: 1 }, data: samples },
	]);
});

function partialAudio(event: unknown) {
	const first = audioEvent(audioPart("audio/pcm", samples));
	return streamSpeech({
		...request,
		fetchImpl: async () => new Response(`${first}data: ${JSON.stringify(event)}\n\n`),
	});
}

await test("A service error after the first audio chunk fails the stream without exposing credentials", async () => {
	const audio = partialAudio({ error: { message: "invalid fixture-key or gateway-key" } });
	assert.equal((await audio.next()).done, false);
	await assert.rejects(
		audio.next(),
		/Google TTS stream error: invalid \[redacted\] or \[redacted\]$/,
	);
});

await test("Truncated speech reports the finish reason and redacted message after partial audio", async () => {
	const audio = partialAudio({
		candidates: [{ finishReason: "MAX_TOKENS", finishMessage: "limit for fixture-key" }],
	});
	assert.equal((await audio.next()).done, false);
	await assert.rejects(audio.next(), /MAX_TOKENS.*limit for \[redacted\]$/);
	await assert.rejects(
		collectAudio(
			partialAudio({ candidates: [{ finishReason: "STOP" }, { finishReason: "SAFETY" }] }),
		),
		/SAFETY$/,
	);
	for (const finishReason of ["STOP", "FINISH_REASON_UNSPECIFIED"]) {
		assert.equal((await collectAudio(partialAudio({ candidates: [{ finishReason }] }))).length, 1);
	}
});

await test("Streaming WAV headers use open lengths and WAV events supply their own format", async () => {
	assert.deepEqual(parsePcmAudioFormat("audio/L16;rate=16000;channels=2"), {
		sampleRate: 16000,
		channels: 2,
	});
	assert.equal(parsePcmAudioFormat("audio/mpeg"), undefined);
	const header = createWavHeader({ sampleRate: 16000, channels: 2 });
	assert.equal(header.length, 44);
	assert.equal(header.toString("ascii", 0, 4), "RIFF");
	assert.equal(header.readUInt32LE(4), 0xffffffff);
	assert.equal(header.toString("ascii", 8, 16), "WAVEfmt ");
	assert.equal(header.readUInt16LE(22), 2);
	assert.equal(header.readUInt32LE(24), 16000);
	assert.equal(header.readUInt32LE(28), 64000);
	assert.equal(header.readUInt16LE(32), 4);
	assert.equal(header.readUInt16LE(34), 16);
	assert.equal(header.readUInt32LE(40), 0xffffffff);
	header.writeUInt32LE(40, 4);
	header.writeUInt32LE(4, 40);
	const wav = Buffer.concat([header, samples]);
	for (const mime of ["audio/wav", "audio/x-wav", "application/octet-stream"]) {
		assert.deepEqual(await readAudio(audioResponse(mime, wav)), [
			{ format: { sampleRate: 16000, channels: 2 }, data: samples },
		]);
	}
});

await test("Embedded WAVs strip padded metadata, headers and trailing data in each event", async () => {
	const format = { sampleRate: 24000, channels: 1 };
	const header = createWavHeader(format, samples.length);
	const junk = Buffer.from("JUNK\x01\x00\x00\x00a\x00");
	const wav = Buffer.concat([header.subarray(0, 36), junk, header.subarray(36), samples, junk]);
	wav.writeUInt32LE(wav.length - 8, 4);
	const event = audioEvent(audioPart("audio/pcm", wav));
	assert.deepEqual(await readAudio(new Response(event.repeat(2))), [
		{ data: samples, format },
		{ data: samples, format },
	]);
});

await test("Streaming honors cancellation before fetch and redacts transport failures", async () => {
	let called = false;
	const fetchImpl = async (): Promise<Response> => {
		called = true;
		throw new Error("Denied fixture-key with Bearer gateway-key");
	};
	const signal = AbortSignal.abort();
	await assert.rejects(collectAudio(streamSpeech({ ...request, signal, fetchImpl })), {
		name: "AbortError",
	});
	assert.equal(called, false);
	await assert.rejects(collectAudio(streamSpeech({ ...request, fetchImpl })), {
		message: "Denied [redacted] with Bearer [redacted]",
	});
	const offline = async (): Promise<Response> => {
		throw new TypeError("fetch failed", {
			cause: Object.assign(new Error("getaddrinfo ENOTFOUND fixture-key"), {
				code: "ENOTFOUND",
			}),
		});
	};
	await assert.rejects(collectAudio(streamSpeech({ ...request, fetchImpl: offline })), {
		message: "fetch failed (ENOTFOUND)",
	});
});

await test("Synthesis rejects missing audio and reports service errors without keys or raw non-JSON bodies", async () => {
	for (const response of [
		new Response(null),
		new Response("data: {}\n\ndata: [DONE]\n\n"),
		audioResponse("audio/pcm", Buffer.alloc(0)),
		audioResponse("audio/mpeg", samples),
	]) {
		await assert.rejects(readAudio(response), /Google TTS returned no supported audio/);
	}
	await assert.rejects(
		readAudio(Response.json({ error: { message: "bad fixture-key" } }, { status: 400 })),
		/400: bad \[redacted\]$/,
	);
	await assert.rejects(readAudio(new Response("secret", { status: 502 })), /HTTP 502$/);
});
