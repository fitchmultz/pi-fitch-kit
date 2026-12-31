import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { shellGuardSession } from "./support/shell-guard-boundary.test-support.ts";

await test("Pi refuses backtick expansions before bash, Codemode, or detached launch can write files", async (t) => {
	const { call, cwd, hasBackground } = await shellGuardSession(t, "backtick-guard");
	for (const tool of ["bash", "codemode", "background_command"] as const) {
		await t.test(tool, { skip: tool === "background_command" && !hasBackground }, async () => {
			const marker = `${tool}-expanded`;
			const output = `${tool}-output`;
			const command = `printf '%s' "Run the check \`touch ${marker}\` first" > ${output}`;
			const args = {
				bash: { command },
				codemode: { code: `return await tools.bash(${JSON.stringify({ command })});` },
				background_command: { action: "start", command },
			};
			const result = await call(tool, args[tool]);
			assert.match(result, /Blocked: backtick command substitution/);
			assert.match(result, /Nothing ran/);
			assert.ok(!existsSync(join(cwd, marker)), "the command substitution must not run");
			assert.ok(!existsSync(join(cwd, output)), "the enclosing command must not run");
		});
	}
});

await test("a later shell syntax error cannot let an earlier line run unchecked", async (t) => {
	const { call, cwd } = await shellGuardSession(t, "backtick-guard");
	const result = await call("bash", { command: "touch before-syntax-error\necho 'it`s" });
	assert.match(result, /Blocked: unreadable command with a backtick/);
	assert.ok(!existsSync(join(cwd, "before-syntax-error")));
});

await test("a quoted heredoc inside a modern substitution writes literal backticks", async (t) => {
	const { call, cwd } = await shellGuardSession(t, "backtick-guard");
	const literal = "Run the check `touch heredoc-expanded` first";
	await call("bash", {
		command: `printf '%s' "$(cat <<'EOF'\n${literal}\nEOF\n)" > output`,
	});
	assert.equal(readFileSync(join(cwd, "output"), "utf8"), literal);
	assert.ok(!existsSync(join(cwd, "heredoc-expanded")));
});
