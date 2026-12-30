import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { invisibleReplies } from "./support/test-harness.test-support.ts";
import {
	audioResponse,
	fixture,
	gateway,
	google,
	installPlayer,
	pendingResponse,
	requestBody,
	samples,
	viaGoogle,
} from "./support/tts-harness.test-support.ts";

await test("TTS auto follows the active branch, not a fork or a new session", async (t) => {
	const f = await fixture(t);
	const id = f.manager.getSessionId();
	await f.run("on");
	const entry = f.manager.getLeafEntry();
	assert.ok(entry?.type === "custom");
	assert.equal(entry.customType, "fitch-kit-tts-auto");
	assert.deepEqual(entry.data, { sessionId: id, enabled: true });
	await f.run("auto status");
	assert.equal(f.manager.getLeafId(), entry.id);
	await f.run("off");
	assert.equal(f.statuses.at(-1), undefined);
	f.manager.branch(entry.id);
	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), "tts: auto");
	await f.emit("session_shutdown");
	assert.equal(f.statuses.at(-1), undefined);
	await f.emit("session_start", { reason: "resume" });
	assert.equal(f.statuses.at(-1), "tts: auto");
	f.manager.newSession();
	f.manager.appendCustomEntry(entry.customType, entry.data);
	await f.emit("session_start", { reason: "fork" });
	assert.equal(f.statuses.at(-1), undefined);
	await f.run("auto");
	assert.equal(f.notices.at(-1)?.message, "TTS auto-readout: on");
	f.manager.newSession();
	await f.emit("session_start", { reason: "new" });
	assert.equal(f.statuses.at(-1), undefined);
});

await test("Manual playback uses deferred history, de-duplicates response snapshots and aborts stale synthesis", async (t) => {
	const f = await fixture(t);
	const reads = t.mock.method(f.manager, "getBranch");
	f.manager.appendMessage(fauxAssistantMessage("Older"));
	f.manager.appendMessage(
		fauxAssistantMessage("Partial", { responseId: "same", stopReason: "pending" }),
	);
	f.manager.appendMessage(fauxAssistantMessage("Earlier snapshot", { responseId: "same" }));
	f.manager.appendMessage(
		fauxAssistantMessage([fauxText("Lat"), fauxThinking("hidden"), fauxText("est Pi")], {
			responseId: "same",
		}),
	);
	for (const stopReason of ["pending", "deferred", "aborted", "error"] as const) {
		f.manager.appendMessage(fauxAssistantMessage(`Skip ${stopReason}`, { stopReason }));
	}
	f.manager.appendMessage(
		fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" }),
	);
	f.manager.appendMessage(fauxAssistantMessage("  "));
	f.manager.appendMessage(fauxAssistantMessage("\u200b \u200b"));
	f.manager.appendMessage(fauxAssistantMessage(fauxThinking("hidden")));
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	await shortcut.handler(f.ctx);
	await t.waitFor(() => assert.equal(requests.length, 1));
	assert.match(requestBody(requests[0]), /"text":"Latest Pie"/);
	assert.deepEqual(reads.mock.calls[0]?.arguments, [undefined, { images: "defer" }]);
	await f.run("play 2");
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.equal(requests[0]?.signal?.aborted, true);
	assert.match(requestBody(requests[1]), /"text":"Older"/);
	assert.equal(f.statuses.at(-1), "tts: synthesizing");
	await f.run("");
	assert.equal(requests[1]?.signal?.aborted, true);
	assert.equal(f.notices.at(-1)?.message, "TTS: stopped");
	await f.run("stop");
	assert.equal(f.notices.at(-1)?.message, "TTS: idle");
	await f.run("");
	await t.waitFor(() => assert.equal(requests.length, 3));
	await shortcut.handler(f.ctx);
	assert.equal(requests[2]?.signal?.aborted, true);
	assert.equal(f.statuses.at(-1), undefined);
	assert.equal(
		f.notices.some((item) => item.level === "error"),
		false,
	);
});

await test("Missing reply warning omits index for default /tts and names requested N > 1", async (t) => {
	const f = await fixture(t);
	await f.run("");
	await t.waitFor(() =>
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: no assistant reply to speak",
			level: "warning",
		}),
	);
	f.manager.appendMessage(fauxAssistantMessage("Only reply"));
	await f.run("play 3");
	await t.waitFor(() =>
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: no assistant reply 3 to speak",
			level: "warning",
		}),
	);
});

await test("Automatic readout skips headless, failed, aborted, blank and repeated replies and recovers from HTTP errors", async (t) => {
	const f = await fixture(t);
	// A synthesis error must not send the same text to the other available destinations.
	f.ctx.modelRegistry.getAll = () => [viaGoogle, gateway, google];
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(requestBody(init));
		return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
	});
	const event = {
		messages: [
			fauxAssistantMessage("New", { responseId: "one" }),
			fauxAssistantMessage(fauxThinking("hidden")),
		],
	};
	await f.emit("agent_end", event);
	await f.run("auto on");
	await f.emit("agent_end", event, { ...f.ctx, hasUI: false });
	for (const message of [
		fauxAssistantMessage("Oops", { stopReason: "error" }),
		fauxAssistantMessage("Stop", { stopReason: "aborted" }),
		fauxAssistantMessage("   "),
		...invisibleReplies.map((text) => fauxAssistantMessage(text)),
	]) {
		await f.emit("agent_end", { messages: [message] });
	}
	assert.equal(f.statuses.includes("tts: synthesizing"), false);
	await f.emit("agent_end", event);
	await t.waitFor(() => assert.equal(f.statuses.at(-1), "tts: auto"));
	await f.emit("agent_end", event);
	assert.equal(f.statuses.at(-1), "tts: auto");
	assert.equal(requests.length, 1);
	assert.match(requests[0] ?? "", /"text":"New"/);
	assert.deepEqual(
		f.notices.filter((item) => item.level === "error"),
		[{ level: "error", message: "TTS: Google TTS HTTP 503: Unavailable" }],
	);
});

await test("TTS guards async readout completion against a disposed UI context", async (t) => {
	const f = await fixture(t);
	f.manager.appendMessage(fauxAssistantMessage("Reply"));
	const rejected = Promise.withResolvers<null>();
	t.mock.method(globalThis, "fetch", async () => {
		queueMicrotask(() => rejected.resolve(null));
		return Response.json({ error: { message: "boom" } }, { status: 503 });
	});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));
	const disposedCtx: ExtensionContext = {
		...f.ctx,
		ui: {
			...f.ctx.ui,
			setStatus: () => {
				throw new Error("session disposed");
			},
			notify: () => {
				throw new Error("session disposed");
			},
		},
	};
	await f.command.handler("play", disposedCtx);
	await rejected.promise;
	await new Promise((resolve) => {
		setTimeout(resolve, 50);
	});
	assert.deepEqual(unhandled, []);
});

await test(
	"TTS session_shutdown awaits bounded Termux teardown before returning",
	{ skip: process.platform === "win32", timeout: 15_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const runTermuxCase = async (st: TestContext, hangStop: boolean) => {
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
			t.mock.method(globalThis, "fetch", async () => audioResponse("audio/pcm", samples));
			f.manager.appendMessage(fauxAssistantMessage("Termux shutdown"));
			await f.run("play");
			await st.waitFor(() => assert.ok(existsSync(polledFile)), { timeout: 5_000 });
			const start = performance.now();
			await f.emit("session_shutdown");
			return { elapsed: performance.now() - start, stoppedFile };
		};

		await t.test("awaits completed stop before returning", async (st) => {
			const result = await runTermuxCase(st, false);
			assert.equal(existsSync(result.stoppedFile), true);
		});
		await t.test("bounds hung stop teardown", async (st) => {
			const result = await runTermuxCase(st, true);
			assert.equal(readFileSync(result.stoppedFile, "utf8"), "SIGTERM");
			assert.ok(result.elapsed < 6_000, `session_shutdown took ${result.elapsed.toFixed(0)}ms`);
		});
	},
);

await test("TTS reverse scans restore auto state and pick replies without allocating via toReversed()", async (t) => {
	const f = await fixture(t);
	const id = f.manager.getSessionId();
	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: true });
	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: false });
	f.manager.appendCustomEntry("fitch-kit-tts-auto", {
		sessionId: "foreign-session",
		enabled: false,
	});
	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: true });
	f.manager.appendCustomEntry("unrelated-entry", { ok: true });
	f.manager.appendMessage(fauxAssistantMessage("First reply"));
	f.manager.appendMessage(fauxAssistantMessage("Earlier snapshot", { responseId: "resp-2" }));
	f.manager.appendMessage(fauxAssistantMessage("Second reply", { responseId: "resp-2" }));
	f.manager.appendMessage(fauxAssistantMessage("Ignored error", { stopReason: "error" }));
	f.manager.appendMessage(fauxAssistantMessage("   "));

	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});

	let toReversedCalls = 0;
	const spyToReversed = <T>(items: T[]): T[] => {
		Object.defineProperty(items, "toReversed", {
			configurable: true,
			value() {
				toReversedCalls += 1;
				return [...items].reverse();
			},
		});
		return items;
	};
	const realGetBranch = f.manager.getBranch.bind(f.manager);
	t.mock.method(f.manager, "getBranch", (...args: Parameters<typeof f.manager.getBranch>) =>
		spyToReversed(realGetBranch(...args)),
	);

	await f.emit("session_start", { reason: "resume" });
	assert.equal(f.statuses.at(-1), "tts: auto");
	assert.equal(toReversedCalls, 0);

	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), "tts: auto");
	assert.equal(toReversedCalls, 0);

	const turnMessages = spyToReversed([
		fauxAssistantMessage("Turn earlier"),
		fauxAssistantMessage("Turn latest"),
		fauxAssistantMessage("   "),
	]);
	await f.emit("agent_end", { messages: turnMessages });
	await t.waitFor(() => assert.equal(requests.length, 1));
	assert.match(requestBody(requests[0]), /"text":"Turn latest"/);
	assert.equal(toReversedCalls, 0);

	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: false });
	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), undefined);
	assert.equal(toReversedCalls, 0);

	await f.run("play");
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.match(requestBody(requests[1]), /"text":"Second reply"/);
	assert.equal(toReversedCalls, 0);

	await f.run("play 2");
	await t.waitFor(() => assert.equal(requests.length, 3));
	assert.match(requestBody(requests[2]), /"text":"First reply"/);
	assert.equal(toReversedCalls, 0);
	await f.emit("session_shutdown");
});
