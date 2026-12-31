import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { gate, invisibleReplies } from "./support/test-harness.test-support.ts";
import {
	fixture,
	gateway,
	google,
	pendingResponse,
	requestBody,
	viaGoogle,
} from "./support/tts-harness.test-support.ts";

await test("TTS auto follows the active branch and ignores foreign or unrelated entries", async (t) => {
	const f = await fixture(t);
	const id = f.manager.getSessionId();
	await f.run("on");
	const entry = f.manager.getLeafEntry();
	assert.ok(entry?.type === "custom");
	assert.equal(entry.customType, "fitch-kit-tts-auto");
	assert.deepEqual(entry.data, { sessionId: id, enabled: true });
	await f.run("auto status");
	assert.equal(f.manager.getLeafId(), entry.id);

	f.manager.appendCustomEntry("fitch-kit-tts-auto", {
		sessionId: "foreign-session",
		enabled: false,
	});
	f.manager.appendCustomEntry("unrelated-entry", { ok: true });
	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), "tts: auto");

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

await test("Manual playback uses deferred history, deduplicates snapshots, toggles and warns when missing", async (t) => {
	const f = await fixture(t);
	await f.run("");
	await t.waitFor(() =>
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: no assistant reply to speak",
			level: "warning",
		}),
	);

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

	await f.run("play 3");
	await t.waitFor(() =>
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: no assistant reply 3 to speak",
			level: "warning",
		}),
	);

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

await test("Automatic readout skips non-speakable replies and recovers from HTTP errors without fallback", async (t) => {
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
	t.mock.method(globalThis, "fetch", async () =>
		Response.json({ error: { message: "boom" } }, { status: 503 }),
	);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));

	let notifyCalls = 0;
	let statusCalls = 0;
	const finished = gate();
	const disposedCtx: ExtensionContext = {
		...f.ctx,
		ui: {
			...f.ctx.ui,
			setStatus: () => {
				statusCalls += 1;
				if (statusCalls >= 2) {
					finished.open();
				}
				throw new Error("session disposed");
			},
			notify: () => {
				notifyCalls += 1;
				throw new Error("session disposed");
			},
		},
	};
	await f.command.handler("play", disposedCtx);
	await finished.promise;
	await f.emit("session_shutdown");
	assert.equal(notifyCalls, 1);
	assert.equal(statusCalls, 2);
	assert.deepEqual(unhandled, []);
});
