import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { readStoredDrafts, stashHarness, stashPath } from "./support/stash-harness.test-support.ts";
import { jsonStrings, requireRecord } from "./support/test-harness.test-support.ts";

await test(
	"independent stash processes serialize four writers without losing drafts",
	{ timeout: 30_000 },
	async (t) => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-stash-writers-"));
		const cleanup = new AsyncDisposableStack();
		t.after(() => cleanup.disposeAsync());
		cleanup.defer(() => rmSync(agentDir, { recursive: true, force: true }));
		const projects = [join(agentDir, "first-project"), join(agentDir, "second-project")];
		const writerIds = ["writer-a", "writer-b", "writer-c", "writer-d"];
		const writers = writerIds.map((writer) => {
			const child = fork(
				join(import.meta.dirname, "support/stash-process-fixture.test-support.ts"),
				[writer, ...projects],
				{
					execArgv: [],
					env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
					stdio: ["ignore", "inherit", "inherit", "ipc"],
				},
			);
			const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
				child.once("close", (code, signal) => resolve([code, signal]));
			});
			cleanup.defer(async () => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill();
				}
				await closed;
			});
			const ready = Promise.race([once(child, "message", { signal: t.signal }), closed]);
			return { child, ready, closed, writer };
		});
		await Promise.all(
			writers.map(async ({ ready, writer }) => {
				const [message]: readonly unknown[] = await ready;
				assert.equal(message, "ready", `${writer} did not signal readiness`);
			}),
		);
		await Promise.all(
			writers.map(async ({ child }) => {
				await new Promise<void>((resolve, reject) => {
					child.send("write", (error) => {
						if (error !== null) {
							reject(error);
							return;
						}
						resolve();
					});
				});
			}),
		);
		for (const { closed, writer } of writers) {
			assert.deepEqual(await closed, [0, null], `${writer} did not finish stashing`);
		}
		for (const cwd of projects) {
			const expected = writerIds
				.flatMap((writer) => [`${basename(cwd)}-${writer}-1`, `${basename(cwd)}-${writer}-2`])
				.sort();
			const file = stashPath(agentDir, cwd);
			const stored = requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash");
			assert.equal(stored["cwd"], cwd);
			assert.deepEqual(jsonStrings(stored["drafts"], "stored drafts").sort(), expected);
			assert.equal(existsSync(`${file}.lock`), false, "writers must release the shared lock");
		}
	},
);

await test("stash honors a paused standalone writer's lock and preserves the editor and stored draft", async (t) => {
	const { editor, file, stashCmd, makeCtx } = await stashHarness(t);
	await stashCmd.handler("stored draft", makeCtx());
	const lock = `${file}.lock`;
	mkdirSync(lock);
	const old = new Date(Date.now() - 11_000);
	utimesSync(lock, old, old);
	editor.text = "unsent draft";
	await assert.rejects(stashCmd.handler("", makeCtx()), (error) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /close every Pi process/i);
		assert.ok(error.message.includes(lock));
		return true;
	});
	assert.equal(editor.text, "unsent draft");
	assert.deepEqual(readStoredDrafts(file), ["stored draft"]);
	assert.ok(existsSync(lock));

	rmSync(lock, { recursive: true });
	await stashCmd.handler("", makeCtx());
	assert.equal(editor.text, "");
	assert.deepEqual(readStoredDrafts(file), ["unsent draft", "stored draft"]);
});

await test("stash atomically replaces the shared file instead of rewriting an open snapshot", async (t) => {
	const { cwd, file, stashCmd, makeCtx } = await stashHarness(t);
	await stashCmd.handler("first", makeCtx());
	const snapshot = openSync(file, "r");
	try {
		await stashCmd.handler("second", makeCtx());
		assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), { cwd, drafts: ["first"] });
		assert.deepEqual(readStoredDrafts(file), ["second", "first"]);
	} finally {
		closeSync(snapshot);
	}
});

await test("stash rejects corrupt snapshots without overwriting them or touching the RPC editor", async (t) => {
	const { file, editor, stashCmd, stashListCmd, makeCtx } = await stashHarness(t);
	mkdirSync(dirname(file));
	writeFileSync(file, "{corrupt");
	editor.text = "unsent RPC text";
	const rpc = makeCtx({ mode: "rpc" });
	for (const attempt of [
		() => stashListCmd.handler("", rpc),
		() => stashCmd.handler("new draft", rpc),
	]) {
		await assert.rejects(attempt, (error) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(file));
			return true;
		});
	}
	assert.equal(readFileSync(file, "utf8"), "{corrupt");
	assert.equal(editor.text, "unsent RPC text");
	assert.equal(existsSync(`${file}.lock`), false, "a failed write must release its lock");
});

await test("stash retains the ten newest drafts and tells the user which one was dropped", async (t) => {
	const { file, notices, stashCmd, makeCtx } = await stashHarness(t);
	const drafts = Array.from({ length: 11 }, (_, index) => `draft ${index + 1}`);
	for (const draft of drafts) {
		await stashCmd.handler(draft, makeCtx());
	}
	assert.deepEqual(readStoredDrafts(file), drafts.slice(1).reverse());
	assert.match(notices.at(-1)?.message ?? "", /stash full.*draft 11.*dropped oldest: draft 1/i);
});
