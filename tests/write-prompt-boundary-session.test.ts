import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { createWriterBoundary, writerReply } from "./support/write-prompt-boundary.test-support.ts";
import { expectedReframeMessage } from "./support/write-prompt-harness.test-support.ts";

await test("writer provider identity survives resume, cwd override and compaction but is isolated from main and forked sessions", async (t) => {
	const f = await createWriterBoundary(t, "openai-responses", [
		(pi) => {
			pi.on("session_before_compact", (event) => {
				const last = event.branchEntries.at(-1);
				assert.ok(last);
				return {
					compaction: {
						summary: "HANDOFF_SENTINEL",
						firstKeptEntryId: last.id,
						tokensBefore: event.preparation.tokensBefore,
					},
				};
			});
		},
	]);
	const { sdk, cwd, temp, identities, actions } = f;
	const otherProject = join(temp, "other-project");
	mkdirSync(otherProject);
	const ask = async (manager: SessionManager): Promise<unknown> => {
		const session = await f.open(manager);
		try {
			actions.push("Dismiss");
			await session.prompt("/side-question QUESTION_SENTINEL");
			const identity = identities.at(-1);
			assert.equal(typeof identity, "string");
			return identity;
		} finally {
			await f.close(session);
		}
	};
	const manager = sdk.SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "OLD_SESSION_HISTORY", timestamp: 1 });
	manager.appendMessage(f.ai.fauxAssistantMessage("Old reply"));
	manager.appendMessage({ role: "user", content: "KEPT_SESSION_HISTORY", timestamp: 3 });
	const initial = await ask(manager);
	const file = f.persist(manager, "resume.jsonl");
	const resumed = sdk.SessionManager.open(file, temp);
	assert.equal(await ask(resumed), initial);
	const compacting = await f.open(resumed);
	await compacting.compact();
	await f.close(compacting);
	assert.equal(await ask(sdk.SessionManager.open(file, temp, otherProject)), initial);
	const compactedWire = JSON.stringify(f.request());
	assert.match(compactedWire, /HANDOFF_SENTINEL/);
	assert.doesNotMatch(compactedWire, /OLD_SESSION_HISTORY/);
	const forked = await ask(sdk.SessionManager.forkFrom(file, cwd, join(temp, "forks")));
	assert.notEqual(forked, initial);

	const sameId = new Set<unknown>();
	for (const project of [cwd, otherProject, cwd]) {
		const active = await f.open(sdk.SessionManager.inMemory(project, { id: "release-review" }));
		actions.push("Dismiss");
		await active.prompt("/side-question SAME_ID_SOURCE");
		const writer = identities.at(-1);
		assert.equal(typeof writer, "string");
		await active.prompt("MAIN_SENTINEL");
		const main = identities.at(-1);
		assert.equal(typeof main, "string");
		assert.notEqual(writer, main);
		sameId.add(writer);
		await f.close(active);
	}
	assert.equal(sameId.size, 3, "custom IDs do not merge unrelated writer sessions");
	assert.ok(!sameId.has(initial) && !sameId.has(forked));
});

await test("Accept delivers once when idle and queues steering during a live turn", async (t) => {
	const forcedPrompt = "FORCED_WRITER_INSTRUCTIONS";
	const inputs: unknown[] = [];
	const f = await createWriterBoundary(t, "openai-responses", [
		(pi) => {
			pi.on("input", (event) => {
				inputs.push(event);
			});
			pi.on("before_agent_start", (event) =>
				event.messageType === "user" && event.prompt === "BUSY_SENTINEL"
					? { systemPrompt: forcedPrompt }
					: undefined,
			);
		},
	]);
	const manager = f.sdk.SessionManager.inMemory(f.cwd);
	const active = await f.open(manager);
	const delivered = (expected: string = writerReply) =>
		manager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					f.ai.contentText(entry.message.content) === expected,
			).length;
	const until = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 5000;
		while (!predicate()) {
			assert.ok(Date.now() < deadline, "native delivery did not reach the expected state");
			await delay(10);
		}
	};
	f.actions.push("Accept");
	await active.prompt("/draft IDLE_ORIGINAL");
	await until(() => delivered() === 1);
	await active.waitForIdle();
	assert.partialDeepStrictEqual(inputs.at(-1), { source: "extension", text: writerReply });
	assert.equal(f.uiState.editorText, "");

	const idleReframe = expectedReframeMessage("IDLE_REFRAME", writerReply);
	f.actions.push("Accept");
	await active.prompt("/reframe IDLE_REFRAME");
	await until(() => delivered(idleReframe) === 1);
	await active.waitForIdle();
	assert.partialDeepStrictEqual(inputs.at(-1), { source: "extension", text: idleReframe });
	assert.equal(f.uiState.editorText, "");

	const busyReframeAmbitious = expectedReframeMessage("BUSY_REFRAME_AMBITIOUS", writerReply);
	const held = f.holdRequest();
	const run = active.prompt("BUSY_SENTINEL");
	try {
		await Promise.race([held.started.promise, run]);
		assert.equal(active.extensionRunner.createContext().isIdle(), false);
		const messages = structuredClone(manager.buildSessionContext().messages);
		const before = f.requests.length;
		f.actions.push("Dismiss");
		await active.prompt("/side-question QUESTION_WHILE_BUSY");
		assert.equal(f.requests.length, before + 1);
		const response = f.request(before);
		assert.equal(f.wirePrompt(response), forcedPrompt);
		assert.match(JSON.stringify(response), /BUSY_SENTINEL.*QUESTION_WHILE_BUSY/);
		assert.deepEqual(manager.buildSessionContext().messages, messages);
		f.actions.push("Accept");
		await active.prompt("/unreasonable BUSY_ORIGINAL");
		await until(() => active.getSteeringMessages().includes(writerReply));
		assert.partialDeepStrictEqual(inputs.at(-1), {
			source: "extension",
			streamingBehavior: "steer",
		});
		f.actions.push("Accept");
		await active.prompt("/reframe-ambitious BUSY_REFRAME_AMBITIOUS");
		await until(() => active.getSteeringMessages().includes(busyReframeAmbitious));
		assert.partialDeepStrictEqual(inputs.at(-1), {
			source: "extension",
			text: busyReframeAmbitious,
			streamingBehavior: "steer",
		});
		assert.equal(delivered(), 1, "busy acceptance does not start a concurrent turn");
		assert.equal(delivered(busyReframeAmbitious), 0);
	} finally {
		held.release.open();
		await run;
	}
	await active.waitForIdle();
	assert.equal(delivered(), 2);
	assert.equal(delivered(busyReframeAmbitious), 1);
});

await test("accepted drafts survive an asynchronous send failure and reopen by command after journal resume", async (t) => {
	const f = await createWriterBoundary(t, "openai-responses");
	const manager = f.sdk.SessionManager.inMemory(f.cwd);
	const session = await f.open(manager);
	f.uiState.editorText = "unrelated editor input";
	const recovery = [
		["draft", "IDLE_ORIGINAL"],
		["unreasonable", "FAILED_ORIGINAL\nsecond line"],
		["ambitious", "AMBITIOUS_ORIGINAL"],
		["ste", "STE_ORIGINAL"],
		["reframe", "REFRAME_ORIGINAL"],
		["reframe-ambitious", "REFRAME_AMBITIOUS_ORIGINAL"],
		["xqc", "XQC_ORIGINAL"],
	] as const;
	for (const [command, source] of recovery) {
		const failed = f.expectSendError();
		f.actions.push(async () => {
			// Revoke auth after writing so Pi's actual send preflight rejects the draft.
			f.registry.unregisterProvider(f.model.provider);
			await f.runtime.refresh({ allowNetwork: false });
			return "Accept";
		});
		await session.prompt(`/${command} ${source}`);
		assert.match((await failed).error, /No API key found/);
		f.registry.registerProvider(f.model.provider, f.providerConfig);
		await f.runtime.refresh({ allowNetwork: false });
	}
	assert.equal(f.uiState.editorText, "unrelated editor input");
	assert.deepEqual(manager.buildSessionContext().messages, []);
	const savedByType = new Map(
		manager
			.getBranch()
			.filter((entry) => entry.type === "custom")
			.map((entry) => [entry.customType, entry.data]),
	);
	for (const [command, source] of [
		["ambitious", "AMBITIOUS_ORIGINAL"],
		["reframe", "REFRAME_ORIGINAL"],
		["reframe-ambitious", "REFRAME_AMBITIOUS_ORIGINAL"],
	] as const) {
		assert.deepEqual(savedByType.get(`fitch-kit.${command}`), { source, draft: writerReply });
	}
	const file = f.persist(manager, "recovery.jsonl");
	await f.close(session);

	const resumed = f.sdk.SessionManager.open(file, f.temp);
	const reopening = await f.open(resumed);
	const before = f.requests.length;
	writeFileSync(f.configPath, "invalid json");
	for (const [command, source] of recovery) {
		const isReframe = command === "reframe" || command === "reframe-ambitious";
		f.actions.push("Restore original");
		await reopening.prompt(`/${command}`);
		assert.equal(
			f.previews.at(-1),
			isReframe ? expectedReframeMessage(source, writerReply) : writerReply,
			command,
		);
		assert.equal(f.uiState.editorText, `/${command} ${source}`);
	}
	assert.equal(
		f.requests.length,
		before,
		"reopening never calls a writer, even with broken config",
	);
	const reopenDeliveries = [
		["unreasonable", writerReply],
		["reframe", expectedReframeMessage("REFRAME_ORIGINAL", writerReply)],
		["reframe-ambitious", expectedReframeMessage("REFRAME_AMBITIOUS_ORIGINAL", writerReply)],
	] as const;
	for (const [index, [command, expectedMessage]] of reopenDeliveries.entries()) {
		const delivery = f.holdRequest();
		f.actions.push("Accept");
		try {
			await reopening.prompt(`/${command}`);
			await delivery.started.promise;
			assert.equal(
				f.requests.length,
				before + index + 1,
				"retry starts the main turn without a new rewrite",
			);
			assert.equal(f.wireTask(), expectedMessage, command);
		} finally {
			delivery.release.open();
			await reopening.waitForIdle();
		}
	}
	// Reopening after an accepted recovery must still wrap once, not twice.
	f.actions.push("Deny");
	await reopening.prompt("/reframe-ambitious");
	assert.equal(
		f.previews.at(-1),
		expectedReframeMessage("REFRAME_AMBITIOUS_ORIGINAL", writerReply),
	);
	const submitted = resumed
		.buildSessionContext()
		.messages.filter((message) => message.role === "user");
	assert.deepEqual(
		submitted.map((message) => f.ai.contentText(message.content)),
		reopenDeliveries.map(([, expectedMessage]) => expectedMessage),
	);
});
