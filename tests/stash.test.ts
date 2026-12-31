import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXECUTION_CWD_CHANGED_EVENT } from "../extensions/execution-cwd.ts";
import { readStoredDrafts, stashHarness, stashPath } from "./support/stash-harness.test-support.ts";

await test("stash loads trimmed shortcuts, supports disabling a shortcut, and uses the session agent directory", async (t) => {
	const { cwd, configDir, editor, extension, file, makeCtx } = await stashHarness(t, {
		config: JSON.stringify({ shortcuts: { stash: " ctrl+s ", restore: false } }),
	});
	assert.deepEqual([...extension.shortcuts.keys()], ["ctrl+s"]);
	const shortcut = extension.shortcuts.get("ctrl+s");
	assert.ok(shortcut);
	editor.text = "session draft";
	await shortcut.handler(makeCtx());
	assert.equal(editor.text, "");
	assert.deepEqual(readStoredDrafts(file), ["session draft"]);
	assert.equal(existsSync(stashPath(configDir, cwd)), false);
});

await test("stash falls back to default shortcuts and warns once for corrupt configuration", async (t) => {
	const { emit, extension, file, makeCtx, notices, stashCmd } = await stashHarness(t, {
		config: "{broken",
	});
	assert.deepEqual([...extension.shortcuts.keys()].sort(), ["ctrl+shift+r", "ctrl+shift+s"]);
	await emit("session_start");
	assert.deepEqual(
		notices.map(({ level }) => level),
		["warning"],
	);
	assert.match(notices[0]?.message ?? "", /pi-stash\.json.*default stash shortcuts/);
	await stashCmd.handler("saved despite bad configuration", makeCtx());
	assert.deepEqual(readStoredDrafts(file), ["saved despite bad configuration"]);
});

await test("stash status follows execution-directory changes without polling or scanning messages", async (t) => {
	let resolved: { cwd: string } | { error: string } | undefined;
	let announceChange = (): void => assert.fail("missing execution cwd event emitter");
	const { agentDir, cwd, emit, file, manager, makeCtx, statuses, stashCmd } = await stashHarness(
		t,
		{
			configure: (pi) => {
				announceChange = () => pi.events.emit(EXECUTION_CWD_CHANGED_EVENT, {});
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request: unknown) => {
					if (resolved !== undefined && typeof request === "object" && request !== null) {
						Reflect.set(request, "result", resolved);
					}
				});
			},
		},
	);
	const branch = t.mock.method(manager, "getBranch");
	const interval = t.mock.method(globalThis, "setInterval");
	try {
		await emit("session_start");
		assert.equal(branch.mock.callCount(), 0);
		assert.equal(interval.mock.callCount(), 0);
	} finally {
		interval.mock.restore();
	}
	const status = (): string | undefined => statuses.get("pi-stash");
	await stashCmd.handler("first project draft", makeCtx());
	assert.match(status() ?? "", /1 draft/);

	const other = join(cwd, "other-project");
	resolved = { cwd: other };
	announceChange();
	assert.equal(status(), undefined);
	for (const draft of ["first other draft", "second other draft"]) {
		await stashCmd.handler(draft, makeCtx());
	}
	assert.match(status() ?? "", /2 drafts/);
	assert.deepEqual(readStoredDrafts(stashPath(agentDir, other)), [
		"second other draft",
		"first other draft",
	]);
	assert.deepEqual(readStoredDrafts(file), ["first project draft"]);
	resolved = { cwd };
	await emit("tool_execution_end", { toolName: "change_dir" });
	assert.match(status() ?? "", /1 draft/);
	resolved = { cwd: other };
	await emit("before_agent_start");
	assert.match(status() ?? "", /2 drafts/);

	resolved = { error: "directory owner unavailable" };
	await assert.rejects(stashCmd.handler("do not save", makeCtx()), /directory owner unavailable/);
	assert.deepEqual(readStoredDrafts(file), ["first project draft"]);
	await emit("session_shutdown");
	resolved = { cwd };
	announceChange();
	assert.equal(status(), undefined);
});

await test("clearing a stash after confirmation still targets the originally selected directory", async (t) => {
	let virtualCwd: string | undefined;
	const { agentDir, cwd, file, makeCtx, stashCmd, stashListCmd } = await stashHarness(t, {
		configure: (pi) => {
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request: unknown) => {
				if (virtualCwd !== undefined && typeof request === "object" && request !== null) {
					Reflect.set(request, "result", { cwd: virtualCwd });
				}
			});
		},
	});
	await stashCmd.handler("original directory", makeCtx());
	const other = join(cwd, "other-project");
	virtualCwd = other;
	await stashCmd.handler("other directory", makeCtx());
	await stashListCmd.handler(
		"clear",
		makeCtx({
			ui: {
				confirm: async () => {
					virtualCwd = cwd;
					return true;
				},
			},
		}),
	);
	assert.deepEqual(readStoredDrafts(file), ["original directory"]);
	assert.deepEqual(readStoredDrafts(stashPath(agentDir, other)), []);
});

await test("stash-list selects drafts by latest-first number and TUI restore merges with unsent text", async (t) => {
	const { editor, file, makeCtx, notices, stashCmd, stashListCmd } = await stashHarness(t);
	const ctx = makeCtx();
	await stashCmd.handler("older draft", ctx);
	await stashCmd.handler("newer draft", ctx);
	await stashListCmd.handler("restore 3", ctx);
	assert.match(notices.at(-1)?.message ?? "", /No stashed draft #3 \(found 2\)/);
	assert.deepEqual(readStoredDrafts(file), ["newer draft", "older draft"]);
	await stashListCmd.handler("restore 2", ctx);
	assert.equal(editor.text, "older draft");
	assert.deepEqual(readStoredDrafts(file), ["newer draft"]);
	editor.text = "existing\n";
	await stashListCmd.handler("restore", ctx);
	assert.equal(editor.text, "existing\nnewer draft");
	assert.deepEqual(readStoredDrafts(file), []);
});

await test("RPC lists and deletes drafts without a picker and asks before clearing a nonempty stash", async (t) => {
	const { editor, file, makeCtx, notices, stashCmd, stashListCmd } = await stashHarness(t);
	const confirm = t.mock.fn(async () => true);
	const rpc = makeCtx({ mode: "rpc", ui: { confirm } });
	editor.text = "unsent RPC text";
	await stashCmd.handler("", rpc);
	assert.match(notices.at(-1)?.message ?? "", /RPC mode cannot read the editor.*\/stash <text>/);
	assert.equal(editor.text, "unsent RPC text");
	for (const draft of ["older", "newer"]) {
		await stashCmd.handler(draft, rpc);
	}
	await stashListCmd.handler("", rpc);
	assert.match(notices.at(-1)?.message ?? "", /project \(latest first\):\n1\. newer\n2\. older/);
	await stashListCmd.handler("delete 2", rpc);
	assert.equal(confirm.mock.callCount(), 0);
	assert.deepEqual(readStoredDrafts(file), ["newer"]);
	await stashListCmd.handler("clear", rpc);
	assert.deepEqual(readStoredDrafts(file), []);
	await stashListCmd.handler("clear", rpc);
	assert.equal(confirm.mock.callCount(), 1);
	assert.match(notices.at(-1)?.message ?? "", /No stashed drafts in project/);
});

await test("headless stash commands report to stderr and cannot restore or clear", async (t) => {
	const { file, makeCtx, stashCmd, stashListCmd } = await stashHarness(t);
	const ctx = makeCtx({ hasUI: false, mode: "print" });
	const stderr: string[] = [];
	t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	await stashCmd.handler("headless draft", ctx);
	for (const [command, args, message] of [
		[stashCmd, "", /Headless mode cannot read the editor/],
		[stashListCmd, "", /project \(latest first\):\n1\. headless draft/],
		[stashListCmd, "bogus", /Unknown \/stash-list action/],
		[stashListCmd, "restore 1", /Restore requires an interactive editor/],
		[stashListCmd, "clear", /Clear requires an interactive UI/],
	] as const) {
		await command.handler(args, ctx);
		assert.match(stderr.at(-1) ?? "", message);
		assert.deepEqual(readStoredDrafts(file), ["headless draft"]);
	}
	await stashListCmd.handler("delete 1", ctx);
	assert.match(stderr.at(-1) ?? "", /Deleted stashed draft: headless draft/);
	assert.deepEqual(readStoredDrafts(file), []);
});
