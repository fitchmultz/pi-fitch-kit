import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { readStoredDrafts, stashHarness } from "./support/stash-harness.test-support.ts";

await test("stash retains its durable copy when editor delivery fails", async (t) => {
	const { editor, file, makeCtx, stashCmd, stashListCmd } = await stashHarness(t);
	editor.text = "existing draft";
	await stashCmd.handler("saved draft", makeCtx());
	await assert.rejects(
		stashListCmd.handler(
			"restore",
			makeCtx({
				ui: {
					pasteToEditor: () => {
						throw new Error("editor delivery failed");
					},
				},
			}),
		),
		/editor delivery failed/,
	);
	assert.equal(editor.text, "existing draft");
	assert.deepEqual(readStoredDrafts(file), ["saved draft"]);
});

for (const rollbackFails of [false, true]) {
	await test(`stash keeps the durable copy when saving fails${rollbackFails ? " and warns if editor rollback fails" : " and rolls back the editor"}`, async (t) => {
		const { editor, file, makeCtx, notices, stashCmd, stashListCmd } = await stashHarness(t);
		editor.text = "existing draft\n";
		await stashCmd.handler("saved draft", makeCtx());
		const renameSync = fs.renameSync;
		const fault = t.mock.method(fs, "renameSync", (from: string, to: string) => {
			if (to === file) {
				throw new Error("ENOSPC");
			}
			renameSync(from, to);
		});
		syncBuiltinESMExports();
		try {
			const ctx = rollbackFails
				? makeCtx({
						ui: {
							setEditorText: () => {
								throw new Error("editor rollback failed");
							},
						},
					})
				: makeCtx();
			await assert.rejects(stashListCmd.handler("restore", ctx), /ENOSPC/);
		} finally {
			fault.mock.restore();
			syncBuiltinESMExports();
		}
		assert.deepEqual(readStoredDrafts(file), ["saved draft"]);
		assert.equal(editor.text, rollbackFails ? "existing draft\nsaved draft" : "existing draft\n");
		if (rollbackFails) {
			assert.equal(notices.at(-1)?.level, "warning");
			assert.match(notices.at(-1)?.message ?? "", /kept in stash/);
		}
	});
}

await test("RPC restore shortcut keeps the durable copy after replacing the client editor", async (t) => {
	const { editor, extension, file, makeCtx, notices, stashCmd } = await stashHarness(t);
	const restore = extension.shortcuts.get("ctrl+shift+r");
	assert.ok(restore);
	await stashCmd.handler("saved draft", makeCtx());
	editor.text = "unsent client text";
	const confirm = t.mock.fn(async () => true);
	await restore.handler(makeCtx({ mode: "rpc", ui: { confirm } }));
	assert.equal(confirm.mock.callCount(), 1);
	assert.equal(editor.text, "saved draft");
	assert.deepEqual(readStoredDrafts(file), ["saved draft"]);
	assert.match(notices.at(-1)?.message ?? "", /kept it in stash.*unacknowledged/i);
});

for (const mode of ["tui", "rpc"] as const) {
	await test(`${mode} restore leaves the editor untouched if another session deletes the selected draft`, async (t) => {
		const { editor, file, makeCtx, notices, stashCmd, stashListCmd } = await stashHarness(t);
		const other = await stashHarness(t);
		await stashCmd.handler("selected draft", makeCtx());
		editor.text = "unsent text";
		const otherCtx = { ...other.makeCtx(), cwd: makeCtx().cwd, agentDir: makeCtx().agentDir };
		const competingDelete = async (): Promise<void> => {
			await other.stashListCmd.handler("delete 1", otherCtx);
		};
		const ctx = makeCtx({
			mode,
			ui: {
				custom: async () => {
					await competingDelete();
					return { action: "restore", index: 0 };
				},
				confirm: async () => {
					await competingDelete();
					return true;
				},
			},
		});
		await stashListCmd.handler(mode === "tui" ? "" : "restore 1", ctx);
		assert.equal(editor.text, "unsent text");
		assert.deepEqual(readStoredDrafts(file), []);
		assert.match(notices.at(-1)?.message ?? "", /no longer in stash/i);
	});
}
