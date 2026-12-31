import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { cacheReply, footerSession } from "./support/clean-footer.test-support.ts";

await test("/clean-footer reports the terminal requirement through RPC and print", async (t) => {
	const footer = await footerSession(t);
	await footer.start("rpc");
	const runner = footer.session.extensionRunner;
	const command = runner.getCommand("clean-footer");
	assert.ok(command);
	const ctx = runner.createCommandContext();
	await command.handler("", ctx);
	assert.deepEqual(
		footer.notify.mock.calls.map((call) => call.arguments),
		[["Clean footer requires interactive mode", "warning"]],
	);
	const stderr = t.mock.method(process.stderr, "write", () => true);
	try {
		await command.handler("", { ...ctx, hasUI: false, mode: "print" });
	} finally {
		stderr.mock.restore();
	}
	assert.deepEqual(
		stderr.mock.calls.map((call) => call.arguments),
		[["Clean footer requires interactive mode\n"]],
	);
	assert.equal(footer.notify.mock.callCount(), 1);
	assert.equal(footer.installed(), false);
});

await test("/clean-footer skips history work while disabled, catches up on enable, and resets on reload", async (t) => {
	const footer = await footerSession(t);
	const { session, journal } = footer;
	await footer.start();
	assert.ok(footer.installed());
	await session.prompt("/clean-footer");
	assert.equal(footer.installed(), false);

	const entries = t.mock.method(journal, "getEntries");
	session.setSessionName("Renamed while disabled");
	const previous = journal.getLeafId();
	const reply = cacheReply(10, 90);
	await session.extensionRunner.emitMessageEnd({ type: "message_end", message: reply });
	const latest = journal.appendMessage(reply);
	await session.extensionRunner.emit({
		type: "session_tree",
		oldLeafId: previous,
		newLeafId: latest,
	});
	await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
	assert.equal(entries.mock.callCount(), 0);
	assert.equal(footer.installed(), false);

	await session.prompt("/clean-footer");
	assert.equal(entries.mock.callCount(), 1);
	assert.match(footer.render(), /Renamed while disabled.*CH90\.0%/);
	await session.prompt("/clean-footer");
	assert.equal(footer.installed(), false);
	await session.reload();
	assert.match(footer.render(), /Renamed while disabled.*CH90\.0%/);
});

await test("startup reads file-wide cache facts without loading abandoned image bodies or rescanning on redraw", async (t) => {
	const footer = await footerSession(t, {
		journal(cwd) {
			const saved = SessionManager.inMemory(cwd);
			const original = saved.appendSessionInfo("Original");
			saved.appendMessage({
				role: "user",
				content: [
					{ type: "image", mimeType: "image/png", data: Buffer.alloc(12_000).toString("base64") },
				],
				timestamp: 1,
			});
			saved.appendMessage(cacheReply(20, 80));
			saved.branch(original);
			saved.appendMessage(cacheReply(100, 0));
			const path = join(dirname(cwd), "footer.jsonl");
			fs.writeFileSync(
				path,
				`${[saved.getHeader(), ...saved.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);
			return SessionManager.open(path);
		},
	});
	const entries = t.mock.method(footer.journal, "getEntries");
	const reads = t.mock.method(fs, "readSync");
	syncBuiltinESMExports();
	try {
		await footer.start();
		assert.equal(entries.mock.callCount(), 1);
		assert.match(footer.render(), /Original.*CH0\.0%/);
		assert.equal(
			reads.mock.calls.reduce(
				(bytes, { result }) => bytes + (typeof result === "number" ? result : 0),
				0,
			),
			0,
			"archived image bodies are not hydrated",
		);
	} finally {
		reads.mock.restore();
		syncBuiltinESMExports();
	}
	entries.mock.resetCalls();
	const usage = t.mock.method(footer.session, "getContextUsage");
	const before = footer.render();
	footer.component().invalidate();
	assert.equal(footer.render(), before);
	footer.statuses.set("work", "Working");
	assert.match(footer.render(36), /Working/);
	footer.location.branch = "new-branch";
	assert.match(footer.render(), /project@new-branch/);
	assert.equal(usage.mock.callCount(), 0);
	assert.equal(entries.mock.callCount(), 0);
});

await test("tree navigation and compaction reconcile session facts; a fresh journal drops them", async (t) => {
	let earlier = "";
	const footer = await footerSession(t, {
		journal(cwd) {
			const journal = SessionManager.inMemory(cwd);
			journal.appendSessionInfo("Original");
			earlier = journal.appendMessage(cacheReply(20, 80));
			journal.appendMessage(cacheReply(100, 0));
			return journal;
		},
	});
	const { session, journal } = footer;
	await footer.start();
	assert.match(footer.render(), /Original.*CH0\.0%/);
	journal.appendSessionInfo("Renamed\nelsewhere");
	await session.navigateTree(earlier);
	assert.match(footer.render(), /Renamed elsewhere.*CH0\.0%/);

	journal.appendSessionInfo(" \n ");
	journal.appendMessage(cacheReply(0, 0));
	const id = journal.appendCompaction("Earlier context", earlier, 100);
	const compactionEntry = journal.getEntry(id);
	assert.ok(compactionEntry?.type === "compaction");
	await session.extensionRunner.emit({
		type: "session_compact",
		compactionEntry,
		fromExtension: false,
		reason: "manual",
		willRetry: false,
	});
	assert.doesNotMatch(footer.render(), /Renamed|Original|CH\d/);

	journal.createBranchedSession(earlier);
	assert.match(footer.render(), /Original.*CH80\.0%/);
	journal.newSession();
	session.refreshContext();
	assert.doesNotMatch(footer.render(), /Original|CH\d/);
});

await test("reloading a rewritten journal refreshes the footer even when its path and IDs are unchanged", async (t) => {
	const footer = await footerSession(t, {
		journal(cwd) {
			const journal = SessionManager.create(cwd, dirname(cwd));
			journal.appendSessionInfo("Original");
			journal.appendMessage(cacheReply(20, 80));
			return journal;
		},
	});
	const { journal, session } = footer;
	await footer.start();
	assert.match(footer.render(), /Original.*CH80\.0%/);

	const path = journal.getSessionFile();
	assert.ok(path !== undefined);
	const sessionId = journal.getSessionId();
	const leafId = journal.getLeafId();
	const replacement = journal.getEntries().map((entry) => {
		if (entry.type === "session_info") {
			return { ...entry, name: "Rewritten" };
		}
		if (entry.type === "message" && entry.message.role === "assistant") {
			return { ...entry, message: { ...entry.message, usage: cacheReply(50, 150).usage } };
		}
		return entry;
	});
	fs.writeFileSync(
		path,
		`${[journal.getHeader(), ...replacement].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	);
	journal.setSessionFile(path);
	assert.equal(journal.getSessionId(), sessionId);
	assert.equal(journal.getLeafId(), leafId);
	await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	assert.match(footer.render(), /Rewritten.*CH75\.0%/);
});

await test("the native turn publishes finalized cache usage without copying the whole journal", async (t) => {
	const pending: { readFooter?: () => string; observed?: string } = {};
	const footer = await footerSession(t, {
		turns: true,
		extensions: [
			(pi) => {
				pi.on("message_end", (event) => {
					if (event.message.role !== "assistant") {
						return;
					}
					// An unrelated append can advance the journal before Pi persists the reply.
					pi.appendEntry("footer-finalization-marker", null);
					const read = pending.readFooter;
					assert.ok(read);
					pending.observed = read();
					return { message: { ...event.message, usage: cacheReply(1, 999).usage } };
				});
			},
		],
	});
	const { session, journal, faux, model } = footer;
	await footer.start();
	const entries = t.mock.method(journal, "getEntries");
	pending.readFooter = () => {
		const beforePersist = footer.render();
		entries.mock.resetCalls();
		assert.equal(footer.render(), beforePersist);
		assert.equal(entries.mock.callCount(), 0, "pending redraws do not copy the journal");
		return beforePersist;
	};
	const response = {
		...cacheReply(25, 75),
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
	faux.setResponses([response]);
	await session.prompt("Check finalized footer usage");
	await session.waitForIdle();
	assert.equal(faux.state.callCount, 1);
	assert.ok(pending.observed !== undefined);
	assert.doesNotMatch(pending.observed, /CH\d/);
	assert.equal(entries.mock.callCount(), 0, "normal turns do not copy the whole journal");
	const assistant = journal
		.getBranch()
		.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
	assert.ok(assistant?.type === "message" && assistant.message.role === "assistant");
	assert.equal(assistant.message.usage.cacheRead, 999);
	const percent = session.getContextUsage()?.percent;
	assert.ok(typeof percent === "number");
	const rendered = footer.render();
	assert.match(rendered, /CH99\.9%/);
	assert.ok(rendered.includes(`${percent.toFixed(1)}%/200k`));
	entries.mock.resetCalls();
	assert.equal(footer.render(), rendered);
	assert.equal(entries.mock.callCount(), 0);
});
