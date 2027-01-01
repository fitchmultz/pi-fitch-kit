import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import {
	createWriterBoundary,
	png,
	writerReply,
} from "./support/write-prompt-boundary.test-support.ts";
import { expectedReframeMessage } from "./support/write-prompt-harness.test-support.ts";

await test("native writer fallback adapts images and accounts only the winning route", async (t) => {
	const f = await createWriterBoundary(t, "openai-responses");
	const template = f.writerModels[0];
	assert.ok(template);
	const neon = "gemini-4-neon";
	const opus = "claude-opus-5-5";
	for (const [provider, id, input] of [
		["google", neon, ["text"]],
		["anthropic", opus, ["text", "image"]],
	] as const) {
		f.registry.registerProvider(provider, {
			...f.providerConfig,
			models: [{ ...template, id, name: id, input: [...input] }],
		});
	}
	const manager = f.sdk.SessionManager.inMemory(f.cwd);
	manager.appendMessage({
		role: "user",
		timestamp: 1,
		content: [
			{ type: "text", text: "IMAGE_CONTEXT" },
			{ type: "image", data: png, mimeType: "image/png" },
		],
	});
	const session = await f.open(manager);
	f.failingModelIds.add(neon);
	f.failingModelIds.add(opus);
	const before = manager.getEntries().length;
	f.actions.push("Deny");
	await session.prompt("/draft FALLBACK_SOURCE");
	assert.deepEqual(
		f.requests.map((body) => body["model"]),
		[neon, opus, "writer"],
	);
	for (const [index, body] of f.requests.entries()) {
		const wire = JSON.stringify(body);
		assert.match(wire, /IMAGE_CONTEXT.*FALLBACK_SOURCE/);
		assert.equal(wire.includes(png), index !== 0, "retry adapts image handling to the candidate");
		assert.equal(f.effortOf(body), "high");
	}
	const added = manager.getEntries().slice(before);
	assert.equal(added.length, 1);
	assert.partialDeepStrictEqual(added[0], {
		type: "usage",
		kind: "write_prompt",
		provider: "writer-boundary",
	});
	assert.equal(f.notices.filter(({ level }) => level === "warning").length, 2);

	f.failingModelIds.delete(opus);
	f.replies.push(
		"FIRST_BRIEF",
		"FIRST_DRAFT",
		"SECOND_BRIEF",
		"SECOND_DRAFT",
		"FINAL_BRIEF",
		"FINAL_DRAFT",
	);
	f.revisionNotes.push("OMIT_PRICE", "SHORTEN");
	f.actions.push("Tweak", "Tweak", "Deny");
	const start = f.requests.length;
	const previewStart = f.previews.length;
	await session.prompt("/xqc PRICE_SOURCE");
	const rounds = f.requests.slice(start);
	assert.deepEqual(
		rounds.map((body) => body["model"]),
		[neon, opus, opus, neon, opus, opus, neon, opus, opus],
	);
	assert.deepEqual(f.previews.slice(previewStart), ["FIRST_DRAFT", "SECOND_DRAFT", "FINAL_DRAFT"]);
	for (const [offset, brief] of [
		[2, "FIRST_BRIEF"],
		[5, "SECOND_BRIEF"],
		[8, "FINAL_BRIEF"],
	] as const) {
		assert.ok(f.wireTask(start + offset).includes(brief));
		assert.doesNotMatch(
			JSON.stringify(rounds[offset]),
			/PRICE_SOURCE|OMIT_PRICE|SHORTEN|FIRST_DRAFT|SECOND_DRAFT|IMAGE_CONTEXT|data:image/,
		);
	}
	assert.match(f.wireTask(start + 7), /PRICE_SOURCE.*SECOND_DRAFT.*OMIT_PRICE.*SHORTEN/s);
});

await test("configured writer endpoint and thinking are serialized without changing the active model; reframe and reframe-ambitious bypass them", async (t) => {
	const f = await createWriterBoundary(t, "openai-codex-responses");
	const session = await f.open();
	const control = await f.runtime.completeSimple(f.model, {
		messages: [{ role: "user", content: "off control", timestamp: 0 }],
	});
	assert.equal(control.stopReason, "stop");
	const nativeOff = f.effortOf(f.request());
	writeFileSync(
		f.configPath,
		JSON.stringify({ provider: "alternate-writer", model: "override", thinkingLevel: "off" }),
	);
	f.actions.push("Deny", "Deny", "Deny", "Deny");
	await session.prompt("/draft CONFIGURED_SOURCE");
	assert.equal(f.origins.at(-1), "alternate-writer.invalid");
	assert.equal(f.request()["model"], "override");
	assert.equal(f.effortOf(f.request()), nativeOff);
	await session.prompt("/ambitious AMBITIOUS_SOURCE");
	assert.equal(f.origins.at(-1), "alternate-writer.invalid");
	assert.equal(f.request()["model"], "override");
	assert.equal(f.effortOf(f.request()), nativeOff);
	assert.equal(f.previews.at(-1), writerReply);
	await session.prompt("/reframe SESSION_SOURCE");
	assert.equal(f.origins.at(-1), "writer.invalid");
	assert.equal(f.request()["model"], "writer");
	assert.equal(f.effortOf(f.request()), "high");
	await session.prompt("/reframe-ambitious SESSION_AMBITIOUS_SOURCE");
	assert.equal(f.origins.at(-1), "writer.invalid");
	assert.equal(f.request()["model"], "writer");
	assert.equal(f.effortOf(f.request()), "high");
	assert.equal(session.model?.provider, "writer-boundary");
	assert.equal(session.thinkingLevel, "high");
});

await test("long drafts reach review and Tweak intact without generated frame; side-question only reviews its answers", async (t) => {
	const f = await createWriterBoundary(t, "openai-responses");
	const session = await f.open();
	const draft = `${"x".repeat(2500)} Do not deploy.`;
	f.replies.push(
		draft,
		"UPDATED_DRAFT",
		"AMBITIOUS_DRAFT",
		"UPDATED_AMBITIOUS_DRAFT",
		"INITIAL_ANSWER",
		"FOLLOWUP_ANSWER",
	);
	f.actions.push("Tweak", "Deny", "Tweak", "Deny", "Ask again", "Dismiss");
	f.revisionNotes.push("DRAFT_REVISION", "AMBITIOUS_REVISION", "QUESTION_FOLLOWUP");
	await session.prompt("/reframe ORIGINAL_SOURCE");
	assert.equal(f.requests.length, 2);
	const reframeTweakTask = f.wireTask();
	assert.ok(reframeTweakTask.includes(draft));
	assert.match(reframeTweakTask, /ORIGINAL_SOURCE.*DRAFT_REVISION/s);
	assert.doesNotMatch(
		reframeTweakTask,
		/Reframed prompt \(AI interpretation\)|My original prompt \(verbatim, authoritative\):/,
	);
	await session.prompt("/reframe-ambitious AMBITIOUS_SOURCE");
	assert.equal(f.requests.length, 4);
	const ambitiousTweakTask = f.wireTask();
	assert.match(ambitiousTweakTask, /AMBITIOUS_SOURCE.*AMBITIOUS_DRAFT.*AMBITIOUS_REVISION/s);
	assert.doesNotMatch(
		ambitiousTweakTask,
		/Reframed prompt \(AI interpretation\)|My original prompt \(verbatim, authoritative\):/,
	);
	await session.prompt("/side-question INITIAL_QUESTION");
	assert.equal(f.requests.length, 6);
	assert.match(JSON.stringify(f.request()), /INITIAL_QUESTION.*INITIAL_ANSWER.*QUESTION_FOLLOWUP/);
	assert.deepEqual(f.previews, [
		expectedReframeMessage("ORIGINAL_SOURCE", draft),
		expectedReframeMessage("ORIGINAL_SOURCE", "UPDATED_DRAFT"),
		expectedReframeMessage("AMBITIOUS_SOURCE", "AMBITIOUS_DRAFT"),
		expectedReframeMessage("AMBITIOUS_SOURCE", "UPDATED_AMBITIOUS_DRAFT"),
		"INITIAL_ANSWER",
		"FOLLOWUP_ANSWER",
	]);
	assert.deepEqual(session.sessionManager.buildSessionContext().messages, []);
});

await test("only side-question includes old history in a large native wire request", async (t) => {
	const f = await createWriterBoundary(t, "openai-responses");
	const manager = f.sdk.SessionManager.inMemory(f.cwd);
	manager.appendMessage({
		role: "user",
		content: "EARLY_SENTINEL see .pi/notes/perf-2x.md",
		timestamp: 1,
	});
	for (let index = 0; index < 45; index++) {
		manager.appendMessage({
			role: "user",
			content: `BULK_U_${index} ${"u".repeat(2500)}`,
			timestamp: 2 + 2 * index,
		});
		manager.appendMessage(f.ai.fauxAssistantMessage(`BULK_A_${index} ${"a".repeat(2500)}`));
	}
	manager.appendMessage({ role: "user", content: "RECENT_SENTINEL", timestamp: 100 });
	const session = await f.open(manager);
	f.actions.push("Deny", "Deny", "Dismiss");
	await session.prompt("/draft DRAFT_SOURCE");
	await session.prompt("/xqc XQC_SOURCE");
	await session.prompt("/side-question QUESTION_SOURCE");
	assert.equal(f.requests.length, 4);
	const full = JSON.stringify(f.request());
	assert.match(full, /EARLY_SENTINEL.*RECENT_SENTINEL/);
	for (const index of [0, 1]) {
		const bounded = JSON.stringify(f.request(index));
		assert.match(bounded, /\.pi\/notes\/perf-2x\.md.*RECENT_SENTINEL/);
		assert.doesNotMatch(bounded, /EARLY_SENTINEL/);
		assert.ok(bounded.length < full.length / 2);
	}
	assert.equal(f.previews.at(-1), writerReply);
});
