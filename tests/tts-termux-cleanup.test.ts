import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { playWavBuffer } from "../extensions/tts-player.ts";
import {
	installPlayer,
	overridePlatform,
	runTermuxSubcase,
	sampleWav,
	temp,
} from "./support/tts-harness.test-support.ts";

await test(
	"Termux playback handles completion, abort stop, large stdout and info/poll deadlines",
	{ skip: process.platform === "win32", timeout: 20_000 },
	async (t) => {
		overridePlatform(t, "linux");

		await t.test("normal completion resolves without calling stop", async (st) => {
			const normal = await runTermuxSubcase(st, "normal", false);
			await normal.playback;
			assert.equal(existsSync(normal.stoppedFile), false);
		});

		await t.test("abort stops the active track", async (st) => {
			const stopOk = await runTermuxSubcase(st, "stop-ok", true);
			await assert.rejects(stopOk.playback, { name: "AbortError" });
			assert.equal(existsSync(stopOk.stoppedFile), true);
		});

		await t.test("large player stdout beyond 64 KiB is not truncated", async (st) => {
			const dir = temp(st);
			installPlayer(
				st,
				dir,
				"termux-media-player",
				`const cmd = process.argv[2];
if (cmd === "play") {
  process.stdout.end("x".repeat(70 * 1024) + "\\nNow Playing: " + process.argv[3] + "\\n");
} else if (cmd === "info") {
  process.stdout.end("No track playing\\n");
}`,
			);
			await playWavBuffer(sampleWav, 1, new AbortController().signal);
		});

		await t.test("cleanup stop keeps its own deadline after slow info", async (st) => {
			const slow = await runTermuxSubcase(st, "slow-info-stop-ok", true);
			await assert.rejects(slow.playback, { name: "AbortError" });
			assert.equal(existsSync(slow.stoppedFile), true);
		});

		await t.test("hung info cleanup is bounded", async (st) => {
			const infoHang = await runTermuxSubcase(st, "info-hang", true);
			const start = performance.now();
			await assert.rejects(infoHang.playback, { name: "AbortError" });
			const elapsed = performance.now() - start;
			assert.equal(existsSync(infoHang.cleanupStartedFile), true);
			assert.ok(elapsed < 6_000, `hung info took ${elapsed.toFixed(0)}ms`);
		});

		await t.test("hung normal info poll times out and triggers cleanup", async (st) => {
			const pollHang = await runTermuxSubcase(st, "poll-hang", false);
			const start = performance.now();
			await assert.rejects(pollHang.playback, /timed out|failed to play audio/i);
			const elapsed = performance.now() - start;
			assert.equal(existsSync(pollHang.stoppedFile), true);
			assert.ok(elapsed < 6_000, `hung poll took ${elapsed.toFixed(0)}ms`);
		});
	},
);
