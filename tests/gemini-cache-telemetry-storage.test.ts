import assert from "node:assert/strict";
import fs, { mkdir, mkdtempDisposable, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import telemetry from "../extensions/gemini-cache-telemetry.ts";
import {
	assistant,
	generateContent,
	mockGoogle,
	openSession,
	override,
	rowsAt,
	secretPrompt,
	setEnv,
} from "./support/gemini-telemetry.test-support.ts";
import {
	drivenHandlers,
	gate,
	handlerFor,
	loadFactory,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("a failed append does not fail the turn or prevent subsequent logging", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const badPath = join(cwd, "directory-instead-of-file");
	await mkdir(badPath);
	setEnv(t, override, badPath);
	mockGoogle(t, () => generateContent(0));
	await session.prompt(secretPrompt);
	const failedWriteTurn = session.messages.at(-1);
	assert.ok(failedWriteTurn?.role === "assistant" && failedWriteTurn.stopReason === "stop");
	const path = join(cwd, "recovered.jsonl");
	process.env[override] = path;
	await session.prompt("Next turn.");
	await close();
	const message = session.messages.at(-1);
	assert.ok(message?.role === "assistant");
	assert.equal(message.stopReason, "stop");
	const rows = await rowsAt(path);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.["prevPromptTokens"], 150);
});

await test("telemetry uses the session agent directory unless an explicit path wins", async (t) => {
	await using dir = await mkdtempDisposable(join(tmpdir(), "pi-telemetry-dir-"));
	const cwd = dir.path;
	setEnv(t, "PI_CODING_AGENT_DIR", cwd);
	setEnv(t, override);
	const handlers = drivenHandlers(soleExtension(await loadFactory(cwd, telemetry)));
	const agentDir = join(cwd, "session");
	const ctx = { agentDir, sessionManager: SessionManager.inMemory(cwd) };
	const log = (prompt: number) =>
		handlerFor(handlers, "message_end")({ message: assistant(prompt) }, ctx);
	await log(12);
	const explicit = join(cwd, "override.jsonl");
	process.env[override] = explicit;
	await log(23);
	await handlerFor(handlers, "session_shutdown")({});
	const rows = await rowsAt(join(agentDir, "telemetry", "gemini-cache-telemetry.jsonl"));
	assert.deepEqual(
		rows.map((row) => row["promptTokens"]),
		[12],
	);
	assert.deepEqual(
		(await rowsAt(explicit)).map((row) => row["promptTokens"]),
		[23],
	);
});

await test("telemetry resumes appending after its output directory is removed", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const dir = join(cwd, "nested");
	const path = join(dir, "rows.jsonl");
	setEnv(t, override, path);
	const emit = (prompt: number) =>
		session.extensionRunner.emitMessageEnd({ type: "message_end", message: assistant(prompt) });
	await emit(1);
	await emit(2);
	await close();
	assert.equal((await rowsAt(path)).length, 2);
	await rm(dir, { recursive: true });
	await emit(3);
	await emit(4);
	await close();
	assert.deepEqual(
		(await rowsAt(path)).map((row) => row["promptTokens"]),
		[3, 4],
	);
});

await test("stalled appends leave shutdown bounded, accept late messages, and cap the backlog", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const path = join(cwd, "telemetry.jsonl");
	setEnv(t, override, path);
	const entered = gate();
	const release = gate();
	const appendFile = fs.appendFile;
	const mock = t.mock.method(fs, "appendFile", async (...args: Parameters<typeof appendFile>) => {
		entered.open();
		await release.promise;
		return appendFile(...args);
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
	const runner = session.extensionRunner;
	const emit = (prompt: number) =>
		runner.emitMessageEnd({ type: "message_end", message: assistant(prompt) });
	const watchdog = new AbortController();
	try {
		await emit(1);
		await entered.promise;
		const shutdown = runner.emit({ type: "session_shutdown", reason: "resume" });
		for (let prompt = 2; prompt <= 40; prompt++) {
			await emit(prompt);
		}
		await Promise.race([
			shutdown,
			delay(2_000, undefined, { signal: watchdog.signal }).then(() =>
				assert.fail("shutdown waited on the stalled write"),
			),
		]);
	} finally {
		watchdog.abort();
		release.open();
		await close();
	}
	const rows = await rowsAt(path);
	assert.deepEqual(
		rows.map((row) => row["promptTokens"]),
		Array.from({ length: 32 }, (_, index) => index + 1),
	);
});
