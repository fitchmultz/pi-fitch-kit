import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { shellGuardSession } from "./support/shell-guard-boundary.test-support.ts";
import { isRecord } from "./support/test-harness.test-support.ts";

const reportExecutionCwd =
	(result: (cwd: string) => { cwd: string } | { error: string }): ExtensionFactory =>
	(pi) => {
		pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request: unknown) => {
			if (isRecord(request) && typeof request["cwd"] === "string") {
				request["result"] = result(request["cwd"]);
			}
		});
	};

await test("Pi refuses direct and Codemode tmux calls before running any part of the shell command", async (t) => {
	const { call, cwd } = await shellGuardSession(t, "tmux-guard");
	// Every executable is a relative fixture path: no regression can reach the host's real tmux.
	writeFileSync(join(cwd, "tmux"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> tmux-calls\n", {
		mode: 0o700,
	});
	const command = "touch direct-ran; ./tmux kill-server";
	const direct = await call("bash", { command });
	assert.match(direct, /Blocked: unisolated tmux kill-server/);
	assert.match(direct, /Nothing ran/);
	assert.match(direct, /-L .* or -S /);
	assert.ok(!existsSync(join(cwd, "direct-ran")));

	const nested = await call("codemode", {
		code: `return await tools.bash({command: "touch nested-ran; ./tmux kill-server"});`,
	});
	assert.match(nested, /Blocked: unisolated tmux kill-server/);
	assert.ok(!existsSync(join(cwd, "nested-ran")));
	assert.ok(!existsSync(join(cwd, "tmux-calls")));

	await call("bash", {
		command: "./tmux -L isolated-fixture kill-server && ./tmux kill-session -t =disposable",
	});
	assert.equal(
		readFileSync(join(cwd, "tmux-calls"), "utf8"),
		"-L isolated-fixture kill-server\nkill-session -t =disposable\n",
	);
});

await test("a local Node script cannot bypass the guard by setting TMUX_TMPDIR before spawning tmux", async (t) => {
	const { call, cwd } = await shellGuardSession(t, "tmux-guard");
	writeFileSync(
		join(cwd, "browser-check.mjs"),
		`import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
writeFileSync('script-ran', 'yes');
process.env.TMUX_TMPDIR = 'fixture-tmp';
spawnSync('./tmux', ['kill-server']);
`,
	);
	const result = await call("bash", { command: "node browser-check.mjs" });
	assert.match(result, /unisolated tmux kill-server/);
	assert.ok(!existsSync(join(cwd, "script-ran")));
});

await test("bash and detached launches inspect scripts from their effective working directory", async (t) => {
	const { call, cwd, hasBackground } = await shellGuardSession(t, "tmux-guard", [
		reportExecutionCwd((root) => ({ cwd: join(root, "moved") })),
	]);
	const moved = join(cwd, "moved");
	const child = join(moved, "child");
	const absolute = join(cwd, "absolute");
	for (const dir of [child, absolute]) {
		mkdirSync(dir, { recursive: true });
	}
	for (const [dir, script] of [
		[moved, "moved.sh"],
		[child, "child.sh"],
		[absolute, "absolute.sh"],
	] as const) {
		writeFileSync(join(dir, script), "./tmux kill-server\n");
	}
	const foreground = await call("bash", { command: "touch foreground-ran; bash moved.sh" });
	assert.match(foreground, /Blocked:.*tmux kill-server/);
	for (const [dir, override, script] of [
		[moved, {}, "moved.sh"],
		[child, { cwd: "child" }, "child.sh"],
		[absolute, { cwd: absolute }, "absolute.sh"],
	] as const) {
		await t.test(`detached launch of ${script}`, { skip: !hasBackground }, async () => {
			const marker = `ran-${script}`;
			const result = await call("background_command", {
				action: "start",
				...override,
				command: `touch ${marker}; bash ${script}`,
			});
			assert.match(result, /Blocked:.*tmux kill-server/);
			assert.ok(!existsSync(join(dir, marker)));
		});
	}
	assert.ok(!existsSync(join(moved, "foreground-ran")));
});

await test("unavailable execution cwd blocks relative inspection and explains how to recover", async (t) => {
	const { session } = await shellGuardSession(t, "tmux-guard", [
		reportExecutionCwd(() => ({ error: "Restored working directory is missing" })),
	]);
	const check = (command: string) =>
		session.extensionRunner.emitToolCall({
			type: "tool_call",
			toolName: "bash",
			toolCallId: "inspect-restored-directory",
			input: { command },
		});
	const result = await check("bash relative.sh");
	assert.equal(result?.block, true);
	assert.match(
		result.reason ?? "",
		/Restored working directory is missing.*Nothing ran.*Use an absolute path or restore the working directory/,
	);
	assert.equal(await check("node -e 'console.log(1)'"), undefined);
});
