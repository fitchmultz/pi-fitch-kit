import assert from "node:assert/strict";
import { test } from "node:test";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import sessionName from "../extensions/session-name.ts";
import {
	assertPrefix,
	inputText,
	lastRequest,
	metadataType,
	namingHarness,
	projectedNames,
	requestNames,
} from "./support/session-name-harness.test-support.ts";

// Only replace the summarizer; exercise Pi's native compaction and overflow recovery.
const offlineSummary: ExtensionFactory = (pi) => {
	pi.on("session_before_compact", (event) => ({
		compaction: {
			summary: "OFFLINE_SUMMARY",
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: 10,
		},
	}));
};

await test("manual compaction and its first overflow retry restore exactly one name", async (t) => {
	const f = await namingHarness(t);
	const session = await f.open({ factories: [sessionName, offlineSummary] });
	session.setSessionName("manual-compact");
	await f.prompt(session, "Make history that can be compacted");
	await session.compact();
	const compacted = lastRequest(await f.prompt(session, "Continue after manual compaction"));
	assert.deepEqual(requestNames(compacted), ["manual-compact"]);
	assert.equal(projectedNames(session).length, 1);

	await f.prompt(session, "Make another turn that can be compacted");
	session.setAutoCompactionEnabled(true);
	const retry = await f.prompt(session, "Overflow and retry", "overflow");
	assert.equal(retry.length, 2);
	assert.deepEqual(requestNames(lastRequest(retry)), ["manual-compact"]);
	assert.equal(projectedNames(session).length, 1);
});

await test("threshold compaction restores the name before the first resumed request and after the reply", async (t) => {
	const f = await namingHarness(t);
	const session = await f.open({
		factories: [sessionName, offlineSummary],
		manager: SessionManager.create(f.cwd, f.agentDir),
	});
	session.setSessionName("threshold");
	await f.prompt(session, "Start the session");
	await f.prompt(session, "Fill the context window", 99_500);
	let abort: Promise<void> | undefined;
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "assistant") {
			abort = session.abort();
		}
	});
	try {
		await f.prompt(session, "Interrupt before finishing");
	} finally {
		unsubscribe();
		await abort;
	}
	assert.equal(
		session.messages.findLast((message) => message.role === "assistant")?.stopReason,
		"aborted",
	);
	session.setAutoCompactionEnabled(true);
	const resumed = lastRequest(await f.prompt(session, "Resume after interruption"));
	assert.match(inputText(resumed.input).join("\n"), /OFFLINE_SUMMARY/);
	assert.deepEqual(requestNames(resumed), ["threshold"]);
	const file = session.sessionManager.getSessionFile();
	assert.ok(file !== undefined);
	const saved = SessionManager.open(file, f.agentDir).getBranch();
	const boundary = saved.findLastIndex((entry) => entry.type === "compaction");
	assert.ok(boundary >= 0);
	assert.equal(
		saved
			.slice(boundary + 1)
			.filter((entry) => entry.type === "custom_message" && entry.customType === metadataType)
			.length,
		1,
	);

	const postReply = await f.prompt(session, "Compact after the reply", 99_500);
	assert.equal(
		postReply.length,
		1,
		"after the reply, restoring the name must not open another turn",
	);
	assertPrefix(resumed, lastRequest(postReply));
	assert.equal(
		session.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length,
		2,
	);
	assert.equal(projectedNames(session).length, 1);
});

await test("the first request after a summary-free cut restores the name without an extra model turn", async (t) => {
	let cutNext = false;
	const cut: ExtensionFactory = (pi) => {
		pi.on("turn_end", (event) => {
			if (cutNext) {
				cutNext = false;
				return {
					entries: [...event.entries, { type: "compaction", summary: "", firstKeptEntryId: null }],
				};
			}
			return;
		});
	};
	const f = await namingHarness(t);
	const session = await f.open({ factories: [sessionName, cut] });
	session.setSessionName("retain-none");
	await f.prompt(session, "Set up the session");
	cutNext = true;
	await f.prompt(session, "Discard this turn");
	assert.equal(projectedNames(session).length, 0);
	const requests = await f.prompt(session, "Continue after a clean cut");
	assert.equal(requests.length, 1);
	const restored = lastRequest(requests);
	assert.deepEqual(requestNames(restored), ["retain-none"]);
	assert.doesNotMatch(inputText(restored.input).join("\n"), /Discard this turn|Set up the session/);
	assert.equal(projectedNames(session).length, 1);
	const followup = lastRequest(await f.prompt(session, "Continue without a rename"));
	assertPrefix(restored, followup);
	assert.deepEqual(requestNames(followup), ["retain-none"]);
});
