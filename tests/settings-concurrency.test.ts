import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runSettingCommand } from "./support/settings-process-fixture.test-support.ts";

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
