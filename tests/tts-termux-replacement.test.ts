import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { playWavBuffer } from "../extensions/tts-player.ts";
import {
	installPlayer,
	overridePlatform,
	sampleWav,
	temp,
} from "./support/tts-harness.test-support.ts";

function setupReplacement(t: TestContext) {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const dir = temp(t);
	const eventsFile = join(dir, "events.log");
	const stateFile = join(dir, "state.json");
	const releaseFile = join(dir, "release-second");
	const holdStopFile = join(dir, "hold-stop");
	const holdFirstPlayFile = join(dir, "hold-first-play");
	const holdSecondPlayFile = join(dir, "hold-second-play");
	const hangSecondPlayFile = join(dir, "hang-second-play");
	const failSecondPlayFile = join(dir, "fail-second-play");
	installPlayer(
		t,
		dir,
		"termux-media-player",
		`const fs = require("node:fs");
const path = require("node:path");
const eventsFile = ${JSON.stringify(eventsFile)};
const stateFile = ${JSON.stringify(stateFile)};
const releaseFile = ${JSON.stringify(releaseFile)};
const holdStopFile = ${JSON.stringify(holdStopFile)};
const holdFirstPlayFile = ${JSON.stringify(holdFirstPlayFile)};
const holdSecondPlayFile = ${JSON.stringify(holdSecondPlayFile)};
const hangSecondPlayFile = ${JSON.stringify(hangSecondPlayFile)};
const failSecondPlayFile = ${JSON.stringify(failSecondPlayFile)};
setTimeout(() => process.exit(1), 20_000);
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
  const finish = () => {
    log("stop:done");
    if (activeTrack) log("stopped:" + activeTrack);
    process.exit(0);
  };
  if (fs.existsSync(holdStopFile)) {
    const timer = setInterval(() => {
      if (!fs.existsSync(holdStopFile)) {
        clearInterval(timer);
        finish();
      }
    }, 10);
    return;
  }
  finish();
}`,
	);
	const start = () => {
		const controller = new AbortController();
		const promise = playWavBuffer(sampleWav, 1, controller.signal);
		const settled = Promise.allSettled([promise]);
		cleanup.defer(async () => {
			controller.abort();
			rmSync(holdStopFile, { force: true });
			rmSync(holdFirstPlayFile, { force: true });
			rmSync(holdSecondPlayFile, { force: true });
			await settled;
		});
		return { controller, promise };
	};
	const readEvents = () =>
		existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").trim().split("\n") : [];
	return {
		start,
		readEvents,
		releaseFile,
		holdStopFile,
		holdFirstPlayFile,
		holdSecondPlayFile,
		hangSecondPlayFile,
		failSecondPlayFile,
	};
}

await test(
	"Termux replacement serializes stop before play and preserves cleanup ownership",
	{ skip: process.platform === "win32", timeout: 20_000 },
	async (t) => {
		overridePlatform(t, "linux");

		await t.test("waits for an in-flight stop before starting the replacement", async (st) => {
			const env = setupReplacement(st);
			writeFileSync(env.holdStopFile, "hold");
			const first = env.start();
			await st.waitFor(
				() => assert.ok(env.readEvents().some((line) => line.startsWith("info:1:1"))),
				{
					timeout: 5_000,
				},
			);
			first.controller.abort();
			await st.waitFor(() => assert.ok(env.readEvents().includes("stop:start")), {
				timeout: 5_000,
			});
			const second = env.start();
			await setImmediate();
			rmSync(env.holdStopFile);
			await assert.rejects(first.promise, { name: "AbortError" });
			writeFileSync(env.releaseFile, "go");
			await second.promise;
			const events = env.readEvents();
			const stopDoneIdx = events.indexOf("stop:done");
			const play2Idx = events.findIndex((line) => line.startsWith("play:2:"));
			assert.ok(stopDoneIdx >= 0 && play2Idx >= 0, events.join(","));
			assert.ok(
				stopDoneIdx < play2Idx,
				`stale stop must complete before replacement play starts: ${events.join(", ")}`,
			);
		});

		await t.test(
			"directly superseding an active utterance skips the old utterance stop",
			async (st) => {
				const env = setupReplacement(st);
				const first = env.start();
				await st.waitFor(
					() => assert.ok(env.readEvents().some((line) => line.startsWith("info:1:1"))),
					{
						timeout: 5_000,
					},
				);
				first.controller.abort();
				const second = env.start();
				await assert.rejects(first.promise, { name: "AbortError" });
				await st.waitFor(
					() => assert.ok(env.readEvents().some((line) => line.startsWith("play:2:"))),
					{
						timeout: 5_000,
					},
				);
				writeFileSync(env.releaseFile, "go");
				await second.promise;
				const events = env.readEvents();
				const play2Idx = events.findIndex((line) => line.startsWith("play:2:"));
				assert.ok(play2Idx >= 0, events.join(","));
				assert.equal(
					events.slice(play2Idx).includes("stop:start"),
					false,
					`superseded utterance must not stop replacement track: ${events.join(", ")}`,
				);
			},
		);

		await t.test("canceled queued replacement leaves cleanup ownership on track 1", async (st) => {
			const env = setupReplacement(st);
			writeFileSync(env.holdFirstPlayFile, "hold");
			const first = env.start();
			await st.waitFor(
				() => assert.ok(env.readEvents().some((line) => line.startsWith("play:1:"))),
				{
					timeout: 5_000,
				},
			);
			let secondSettled = false;
			const second = env.start();
			const secondTracked = second.promise.finally(() => {
				secondSettled = true;
			});
			const secondRejected = assert.rejects(secondTracked, { name: "AbortError" });
			second.controller.abort();
			await setImmediate();
			assert.equal(
				secondSettled,
				false,
				"queued replacement must stay queued behind track 1 until track 1 releases",
			);
			first.controller.abort();
			rmSync(env.holdFirstPlayFile);
			await Promise.all([secondRejected, assert.rejects(first.promise, { name: "AbortError" })]);
			const events = env.readEvents();
			assert.equal(
				events.some((line) => line.startsWith("play:2:")),
				false,
				`canceled queued replacement must not start: ${events.join(", ")}`,
			);
			assert.ok(
				events.includes("stop:done"),
				`track 1 must still be stopped after a queued replacement is canceled: ${events.join(", ")}`,
			);
		});

		await t.test("failed replacement launch leaves cleanup ownership on track 1", async (st) => {
			const env = setupReplacement(st);
			writeFileSync(env.failSecondPlayFile, "fail");
			const first = env.start();
			await st.waitFor(
				() => assert.ok(env.readEvents().some((line) => line.startsWith("info:1:1"))),
				{
					timeout: 5_000,
				},
			);
			await assert.rejects(env.start().promise, /Termux could not start audio playback/);
			first.controller.abort();
			await assert.rejects(first.promise, { name: "AbortError" });
			const events = env.readEvents();
			assert.ok(events.includes("play:2:failed"), events.join(","));
			assert.ok(
				events.includes("stop:done"),
				`track 1 must still be stopped after a failed replacement launch: ${events.join(", ")}`,
			);
		});

		await t.test("aborting replacement after Android started it stops only track 2", async (st) => {
			const env = setupReplacement(st);
			writeFileSync(env.holdSecondPlayFile, "hold");
			const first = env.start();
			await st.waitFor(
				() => assert.ok(env.readEvents().some((line) => line.startsWith("info:1:1"))),
				{
					timeout: 5_000,
				},
			);
			const second = env.start();
			await st.waitFor(
				() => assert.ok(env.readEvents().some((line) => line.startsWith("play:2:"))),
				{
					timeout: 5_000,
				},
			);
			second.controller.abort();
			first.controller.abort();
			rmSync(env.holdSecondPlayFile);
			await Promise.all([
				assert.rejects(second.promise, { name: "AbortError" }),
				assert.rejects(first.promise, { name: "AbortError" }),
			]);
			const events = env.readEvents();
			const play2Line = events.find((line) => line.startsWith("play:2:"));
			assert.ok(play2Line !== undefined, events.join(","));
			const track2 = play2Line.slice("play:2:".length);
			assert.equal(
				events.filter((line) => line.startsWith("stopped:")).join(","),
				`stopped:${track2}`,
				`only track 2 should be stopped after Android started it before abort: ${events.join(", ")}`,
			);
		});

		await t.test(
			"hung replacement play times out so aborted track 1 cleanup still completes",
			async (st) => {
				const env = setupReplacement(st);
				writeFileSync(env.hangSecondPlayFile, "hang");
				const first = env.start();
				const firstCheck = assert.rejects(first.promise, { name: "AbortError" });
				await Promise.race([
					st.waitFor(
						() => assert.ok(env.readEvents().some((line) => line.startsWith("info:1:1"))),
						{
							timeout: 5_000,
						},
					),
					firstCheck,
				]);
				first.controller.abort();
				const second = env.start();
				const secondCheck = assert.rejects(
					second.promise,
					/Termux audio playback timed out while starting/,
				);
				await Promise.all([
					secondCheck,
					(async () => {
						await st.waitFor(() => assert.ok(env.readEvents().includes("play:2:hung")), {
							timeout: 5_000,
						});
						await firstCheck;
						const events = env.readEvents();
						const play1Line = events.find((line) => line.startsWith("play:1:"));
						assert.ok(play1Line !== undefined, events.join(","));
						const track1 = play1Line.slice("play:1:".length);
						assert.ok(
							events.includes(`stopped:${track1}`),
							`aborted utterance must still stop track 1 after hung replacement play times out: ${events.join(", ")}`,
						);
					})(),
				]);
			},
		);
	},
);
