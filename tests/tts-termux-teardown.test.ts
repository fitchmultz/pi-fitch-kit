import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	audioResponse,
	fixture,
	installPlayer,
	overridePlatform,
	runTermuxSubcase,
	samples,
} from "./support/tts-harness.test-support.ts";

await test(
	"Termux teardown bounds hung stop, kills process groups and awaits session_shutdown",
	{ skip: process.platform === "win32", timeout: 20_000 },
	async (t) => {
		overridePlatform(t, "linux");

		await t.test("hung stop is bounded", async (st) => {
			const stopHang = await runTermuxSubcase(st, "stop-hang", true);
			const start = performance.now();
			await assert.rejects(stopHang.playback, { name: "AbortError" });
			const elapsed = performance.now() - start;
			assert.equal(existsSync(stopHang.cleanupStartedFile), true);
			assert.ok(elapsed < 6_000, `hung stop took ${elapsed.toFixed(0)}ms`);
		});

		await t.test("cleanup timeout kills the entire Termux process group", async (st) => {
			const groupKill = await runTermuxSubcase(st, "group-kill", true);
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
				existsSync(groupKill.helperFiredFile),
				false,
				"killed process-group helper must never run its delayed effect",
			);
		});

		const runShutdownCase = async (st: TestContext, hangStop: boolean) => {
			const f = await fixture(st, '{"speed":1}');
			const stateFile = join(f.dir, "state.json");
			const polledFile = join(f.dir, "polled");
			const stoppedFile = join(f.dir, "stopped");
			installPlayer(
				st,
				f.dir,
				"termux-media-player",
				`const fs = require("node:fs");
const path = require("node:path");
setTimeout(() => process.exit(1), 20_000);
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ track }));
  process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
  process.exit(0);
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
  fs.writeFileSync(${JSON.stringify(polledFile)}, state.track);
  process.stdout.write("Track: " + state.track + "\\n");
  process.exit(0);
}
if (cmd === "stop") {
  if (${JSON.stringify(hangStop)}) {
    process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(stoppedFile)}, "SIGTERM"));
    setInterval(() => {}, 1000);
    return;
  }
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(stoppedFile)}, "stopped");
    process.exit(0);
  }, 150);
}`,
			);
			st.mock.method(globalThis, "fetch", async () => audioResponse("audio/pcm", samples));
			f.manager.appendMessage(fauxAssistantMessage("Termux shutdown"));
			await f.run("play");
			await st.waitFor(() => assert.ok(existsSync(polledFile)), { timeout: 5_000 });
			const start = performance.now();
			await f.emit("session_shutdown");
			return { elapsed: performance.now() - start, stoppedFile };
		};

		await t.test("session_shutdown awaits completed stop before returning", async (st) => {
			const result = await runShutdownCase(st, false);
			assert.equal(existsSync(result.stoppedFile), true);
		});

		await t.test("session_shutdown bounds hung stop teardown", async (st) => {
			const result = await runShutdownCase(st, true);
			assert.equal(readFileSync(result.stoppedFile, "utf8"), "SIGTERM");
			assert.ok(result.elapsed < 6_000, `session_shutdown took ${result.elapsed.toFixed(0)}ms`);
		});
	},
);
