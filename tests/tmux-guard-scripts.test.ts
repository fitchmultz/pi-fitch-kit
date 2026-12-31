import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TmuxGuardEnv } from "../extensions/tmux-guard-inspect.ts";
import { createNodeTmuxGuardEnv } from "../extensions/tmux-guard-node.ts";
import { inspectShellCommand, inspectTriggeredShellAsync } from "../extensions/tmux-guard.ts";

await test("follows scripts from the effective shell directory, including symlinks and executable shebangs", async () => {
	using workspace = mkdtempDisposableSync(join(tmpdir(), "tmux-guard-scripts-"));
	const cwd = workspace.path;
	const scripts = join(cwd, "scripts");
	mkdirSync(scripts);
	writeFileSync(join(cwd, "cleanup.sh"), "tmux kill-server\n");
	writeFileSync(join(scripts, "moved.sh"), "tmux kill-server\n");
	writeFileSync(join(scripts, "outer.sh"), "bash cleanup.sh\n");
	writeFileSync(
		join(scripts, "outer.mjs"),
		`import { execSync } from 'node:child_process';\nexecSync('echo "tmux kill-server"; bash cleanup.sh');\n`,
	);
	writeFileSync(join(cwd, "no-extension"), "tmux kill-server\n", { mode: 0o700 });
	writeFileSync(join(cwd, "shell-with-js-extension.mjs"), "#!/bin/sh\ntmux kill-server\n");
	writeFileSync(
		join(cwd, "node-without-extension"),
		"#!/usr/bin/env node\nBun.spawnSync(['tmux','kill-server']);\n",
	);
	writeFileSync(join(cwd, "safe.sh"), "echo safe\n");
	for (const command of [
		"./no-extension",
		"./shell-with-js-extension.mjs",
		"./node-without-extension",
		"if true; then . cleanup.sh; fi",
		"bash scripts/outer.sh",
		"node scripts/outer.mjs",
		"env --chdir=scripts bash moved.sh",
		"sudo -D scripts ./moved.sh",
		"cd scripts && ./moved.sh",
		"cd ./missing-subdir; bash cleanup.sh",
		"bash --rcfile /dev/null < cleanup.sh",
	]) {
		assert.match(
			(await inspectShellCommand(command, cwd)) ?? "",
			/unisolated tmux kill-server/,
			command,
		);
	}
	assert.equal(await inspectShellCommand("bash safe.sh < cleanup.sh", cwd), undefined);
	if (process.platform !== "win32") {
		symlinkSync(join(cwd, "cleanup.sh"), join(cwd, "linked.sh"));
		assert.match(
			(await inspectShellCommand("bash linked.sh", cwd)) ?? "",
			/unisolated tmux kill-server/,
		);
	}
});

await test("inspects shell code written or piped during the call without mistaking saved text for execution", async () => {
	for (const command of [
		"cat <<'EOF' > cleanup.sh\ntmux kill-server\nEOF\nbash cleanup.sh",
		"printf '%s %s' tmux kill-server > cleanup.sh && bash cleanup.sh",
		"printf 'tmux kill-server\\n' | tee cleanup.sh && bash cleanup.sh",
		"sed '' <<'EOF' > cleanup.sh\ntmux kill-server\nEOF\nbash cleanup.sh",
		"{ cat <<'EOF'\ntmux kill-server\nEOF\n} | bash",
		"bash <<< 'tmux kill-server'",
		"cat <<'EOF' | tee cleanup.mjs >/dev/null\nBun.spawnSync(['tmux','kill-server']);\nEOF\nnode < cleanup.mjs",
	]) {
		assert.match(
			(await inspectTriggeredShellAsync(command)) ?? "",
			/unisolated tmux kill-server/,
			command,
		);
	}
	for (const command of [
		"cat <<'EOF' > doc.md\ntmux kill-server\nEOF",
		"printf 'tmux kill-server\\n' | sh -c 'cat'",
	]) {
		assert.equal(await inspectTriggeredShellAsync(command), undefined, command);
	}
});

await test("detects literal subprocess calls without treating non-executed strings as commands", async () => {
	const exec = "import { execSync } from 'node:child_process'; execSync('tmux kill-server');";
	for (const command of [
		`node -pe ${JSON.stringify(exec)}`,
		`deno --quiet eval ${JSON.stringify(exec)}`,
		"node -e \"require('node:child_process').spawnSync('pkill', ['tmux'])\"",
		'bun -e \'Bun.spawn({ cmd: ["tmux", "kill-server"] })\'',
		'python3 -c\'import subprocess; subprocess.run(args=["tmux", "kill-server"])\'',
		"python3 -X utf8 - <<'EOF'\nimport os\nos.system('tmux kill-server')\nEOF",
		"perl -we 'system(\"tmux kill-server\")'",
		"ruby -e'system(\"tmux kill-server\")'",
	]) {
		assert.match((await inspectTriggeredShellAsync(command)) ?? "", /^Blocked/, command);
	}
	for (const script of [
		"require('node:child_process').spawnSync('echo', ['tmux', 'kill-server'])",
		"require('node:child_process').execSync('tmux -S \"/tmp/pi-qa.sock\" kill-server')",
		"const re = /tmux/; re.exec('tmux kill-server');",
	]) {
		const command = `node -e '${script.replaceAll("'", "'\\''")}'`;
		assert.equal(await inspectTriggeredShellAsync(command), undefined, script);
	}
});

await test("Node runner options distinguish executed preloads and reporters from script arguments and input data", async () => {
	using workspace = mkdtempDisposableSync(join(tmpdir(), "tmux-guard-runner-"));
	const cwd = workspace.path;
	writeFileSync(
		join(cwd, "danger.mjs"),
		"import { execSync } from 'node:child_process'; execSync('kill $(pgrep tmux)');\n",
	);
	writeFileSync(join(cwd, "safe.mjs"), "console.log('safe');\n");
	writeFileSync(
		join(cwd, "data.json"),
		JSON.stringify({ example: "execSync('tmux kill-server')" }),
	);
	for (const command of [
		"node --openssl-config ./safe.mjs - arg < danger.mjs",
		"node --disable-warning DEP0040 - < danger.mjs",
		"node --test --test-reporter ./danger.mjs safe.mjs",
		"node --test --test-reporter=./danger.mjs safe.mjs",
		"node --require ./danger.mjs -e 'console.log(1)'",
	]) {
		assert.match(
			(await inspectShellCommand(command, cwd)) ?? "",
			/kill via pgrep targeting tmux/,
			command,
		);
	}
	for (const command of [
		"node --enable-source-maps safe.mjs data.json",
		"node safe.mjs - < data.json",
	]) {
		assert.equal(await inspectShellCommand(command, cwd), undefined, command);
	}
});

await test("portable inspection follows remote working directories and keeps pre-existing content on append", async () => {
	const cwd = "/remote/workspace";
	const script = `${cwd}/scripts/cleanup.sh`;
	const env: TmuxGuardEnv = {
		cwd,
		isDirectory: async (path) => path === `${cwd}/scripts`,
		readScript: async (path) => {
			assert.equal(path, script, "lookup must not fall back to the local host or its home");
			return "tmux kill-server\n";
		},
	};
	for (const command of [
		"cd scripts && bash cleanup.sh",
		"printf 'echo safe\\n' | tee -a scripts/cleanup.sh >/dev/null && bash scripts/cleanup.sh",
		"printf 'echo safe\\n' >> scripts/cleanup.sh && bash scripts/cleanup.sh",
	]) {
		assert.match(
			(await inspectTriggeredShellAsync(command, { env })) ?? "",
			/unisolated tmux kill-server/,
			command,
		);
	}
	assert.equal(await inspectTriggeredShellAsync("cd && bash ~/cleanup.sh", { env }), undefined);
});

await test("portable inspection uses Windows drive and UNC paths without requiring a Windows host", async () => {
	const cwd = "C:\\project";
	const targets = new Set([
		"C:\\scripts\\cleanup.sh",
		"\\\\server\\share\\cleanup.sh",
		"C:\\Users\\fixture\\cleanup.sh",
	]);
	const env: TmuxGuardEnv = {
		cwd,
		homeDir: "C:\\Users\\fixture",
		isDirectory: () => false,
		readScript: (target) => (targets.has(target) ? "tmux kill-server\n" : undefined),
	};
	for (const command of [
		"bash /scripts/cleanup.sh",
		"bash '//server/share/cleanup.sh'",
		"bash ~/cleanup.sh",
	]) {
		assert.match(
			(await inspectTriggeredShellAsync(command, { env })) ?? "",
			/unisolated tmux kill-server/,
			command,
		);
	}
});

await test("the local script reader caps bytes and ignores non-files", async () => {
	using workspace = mkdtempDisposableSync(join(tmpdir(), "tmux-guard-reader-"));
	const { readScript } = createNodeTmuxGuardEnv(workspace.path);
	const contents = "echo café\n";
	const maxBytes = Buffer.byteLength(contents);
	const script = join(workspace.path, "cleanup.sh");
	writeFileSync(script, contents);
	assert.equal(await readScript(script, maxBytes), contents);
	assert.equal(await readScript(script, maxBytes - 1), undefined);
	assert.equal(await readScript(workspace.path, maxBytes), undefined);
});

await test(
	"inspecting a named pipe does not hold up the shell guard",
	{ skip: process.platform === "win32" },
	() => {
		using workspace = mkdtempDisposableSync(join(tmpdir(), "tmux-guard-fifo-"));
		execFileSync("mkfifo", [join(workspace.path, "cleanup.sh")]);
		const guard = new URL("../extensions/tmux-guard.ts", import.meta.url).href;
		// A blocking FIFO open must fail the test rather than hang the runner.
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
		import assert from 'node:assert/strict';
		const { inspectShellCommand } = await import(${JSON.stringify(guard)});
		assert.equal(await inspectShellCommand('bash cleanup.sh', process.argv[1]), undefined);
	`,
				workspace.path,
			],
			{ timeout: 5_000 },
		);
	},
);
