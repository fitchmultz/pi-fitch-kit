import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import telemetry from "../extensions/gemini-cache-telemetry.ts";
import {
	assistant,
	openSession,
	override,
	rowsAt,
	secretAnswer,
	secretPrompt,
	secretSystem,
	setEnv,
} from "./support/gemini-telemetry.test-support.ts";
import {
	drivenHandlers,
	handlerFor,
	loadFactory,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("in-place changes to reused provider objects update prefix fingerprints", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const path = join(cwd, "rows.jsonl");
	setEnv(t, override, path);
	const config = {
		systemInstruction: { text: secretSystem },
		tools: [{ functionDeclarations: [{ name: "first" }] }],
		temperature: 0,
	};
	const payload = { model: "gemini-live-4-neon", contents: [secretPrompt], config };
	const runner = session.extensionRunner;
	for (const value of [0, 1]) {
		config.systemInstruction.text = secretSystem + String(value);
		config.tools.push({ functionDeclarations: [{ name: String(value) }] });
		config.temperature = value;
		await runner.emitBeforeProviderRequest(payload);
		await runner.emitMessageEnd({ type: "message_end", message: assistant(100) });
	}
	await close();
	const [, next] = await rowsAt(path);
	assert.equal(next?.["systemHashChanged"], true);
	assert.equal(next["toolsHashChanged"], true);
	assert.equal(next["genConfigHashChanged"], true);
});

await test("frozen wrappers do not hide nested prefix changes, including non-enumerable tool indices", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const path = join(cwd, "rows.jsonl");
	setEnv(t, override, path);
	const systemText = { value: secretSystem };
	const declaration = { name: "first" };
	const tools: unknown[] = [];
	Object.defineProperty(tools, 0, {
		value: { functionDeclarations: [declaration] },
		enumerable: false,
	});
	const thinkingConfig = { thinkingLevel: "low" };
	const payload = {
		model: "gemini-live-4-neon",
		contents: [secretPrompt],
		system_instruction: Object.freeze({ text: systemText }),
		tools: Object.freeze(tools),
		generationConfig: Object.freeze({ thinkingConfig }),
	};
	const runner = session.extensionRunner;
	for (const value of [0, 1]) {
		systemText.value = secretSystem + String(value);
		declaration.name = String(value);
		thinkingConfig.thinkingLevel = value === 0 ? "low" : "high";
		await runner.emitBeforeProviderRequest(payload);
		await runner.emitMessageEnd({ type: "message_end", message: assistant(100) });
	}
	await close();
	const [, next] = await rowsAt(path);
	assert.equal(next?.["systemHashChanged"], true);
	assert.equal(next["toolsHashChanged"], true);
	assert.equal(next["genConfigHashChanged"], true);
});

await test("native hooks observe namespaced physical routes behind a virtual selection, even without a matching request", async (t) => {
	const { cwd, session, close } = await openSession(t, "openai-completions", "virtual-router");
	const path = join(cwd, "telemetry.jsonl");
	setEnv(t, override, path);
	const runner = session.extensionRunner;
	const message = assistant(150, 100);
	const payload = Object.freeze({
		model: "gemini-live-4-neon",
		contents: [secretPrompt],
		config: {
			tools: [
				{ functionDeclarations: [{ name: "first" }, { name: "second" }] },
				{ googleSearch: {} },
			],
		},
	});
	assert.equal(await runner.emitBeforeProviderRequest(payload), payload);
	await runner.emit({ type: "after_provider_response", status: 200, headers: {} });
	await runner.emitMessageEnd({ type: "message_end", message });

	// The physical stream still carries useful usage when no payload hook matched.
	await runner.emit({
		type: "provider_stream_event",
		api: message.api,
		model: message.model,
		provider: message.provider,
		data: {
			usageMetadata: { promptTokenCount: 150, cachedContentTokenCount: 100 },
			streamTiming: { terminal: "error", firstResponseMs: 123 },
		},
	});
	await runner.emitMessageEnd({ type: "message_end", message });

	const interactions = {
		...assistant(5_100, 0),
		api: "google-interactions",
	} satisfies AssistantMessage;
	await runner.emitBeforeProviderRequest({
		model: interactions.model,
		previous_interaction_id: "interaction-0001-not-for-log",
		input: [secretPrompt],
	});
	await runner.emitMessageEnd({ type: "message_end", message: interactions });
	await close();

	const rows = await rowsAt(path);
	assert.equal(rows[1]?.["streamTiming"], undefined);
	for (const [field, expected] of [
		["attemptCount", [1, 0, 1]],
		["inputShape", ["full", "other", "delta"]],
		["httpStatuses", [[200], [], []]],
		["toolCount", [3, 0, 0]],
		["rawTotalCachedTokens", [null, 100, null]],
		["prevPromptTokens", [0, 150, 0]],
		["estMissedTokens", [0, 0, 0]],
	] as const) {
		assert.deepEqual(
			rows.map((row) => row[field]),
			expected,
			field,
		);
	}
	const [, , switched] = rows;
	assert.ok(switched !== undefined);
	assert.equal(switched["gapMs"], null);
	assert.equal(switched["systemHashChanged"], false);
	assert.equal(switched["toolsHashChanged"], false);
	assert.equal(switched["genConfigHashChanged"], false);
});

await test("missing request samples never emit false hash-change markers", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const path = join(cwd, "rows.jsonl");
	setEnv(t, override, path);
	const runner = session.extensionRunner;
	const payload = {
		model: "gemini-live-4-neon",
		contents: [secretPrompt],
		system_instruction: { text: secretSystem },
		config: {
			temperature: 0,
			tools: [{ functionDeclarations: [{ name: "first" }] }],
		},
	};
	const emit = () => runner.emitMessageEnd({ type: "message_end", message: assistant(100) });
	await runner.emitBeforeProviderRequest(payload);
	await emit();
	await emit();
	await runner.emitBeforeProviderRequest(payload);
	await emit();
	await runner.emitBeforeProviderRequest({
		...payload,
		config: { ...payload.config, temperature: 1 },
	});
	await emit();
	await close();
	const rows = await rowsAt(path);
	assert.equal(rows.length, 4);
	for (const row of rows) {
		assert.equal(row["systemHashChanged"], false);
		assert.equal(row["toolsHashChanged"], false);
	}
	assert.deepEqual(
		rows.map((row) => row["genConfigHashChanged"]),
		[false, false, false, true],
		"unobserved turns must neither report nor poison prefix hash comparisons",
	);
});

await test("telemetry normalizes thinkingLevel to lowercase from payload and session context", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const path = join(cwd, "rows.jsonl");
	setEnv(t, override, path);
	const runner = session.extensionRunner;
	for (const generationConfig of [
		{ thinking_level: "HIGH" },
		{ thinkingConfig: { thinkingLevel: "MEDIUM" } },
	]) {
		await runner.emitBeforeProviderRequest({
			model: "gemini-live-4-neon",
			contents: [secretPrompt],
			generationConfig,
		});
		await runner.emitMessageEnd({ type: "message_end", message: assistant(150) });
	}
	await close();
	const rows = await rowsAt(path);
	assert.deepEqual(
		rows.map((row) => row["thinkingLevel"]),
		["high", "medium"],
	);

	const fallbackPath = join(cwd, "fallback.jsonl");
	process.env[override] = fallbackPath;
	const handlers = drivenHandlers(soleExtension(await loadFactory(cwd, telemetry)));
	const ctx = {
		agentDir: cwd,
		sessionManager: SessionManager.inMemory(cwd),
		thinkingLevel: "LOW",
	};
	await handlerFor(handlers, "message_end")({ message: assistant(12) }, ctx);
	await handlerFor(handlers, "session_shutdown")({});
	const fallbackRows = await rowsAt(fallbackPath);
	assert.equal(fallbackRows[0]?.["thinkingLevel"], "low");
});

await test("failed, aborted, and zero-usage turns preserve the baseline; compaction and tree navigation clear it", async (t) => {
	const { cwd, session, close } = await openSession(t);
	const path = join(cwd, "telemetry.jsonl");
	setEnv(t, override, path);
	const runner = session.extensionRunner;
	const end = (message: AssistantMessage) =>
		runner.emitMessageEnd({ type: "message_end", message });
	await end(assistant(5_000));
	await end(
		Object.assign(assistant(200, 0, "error"), {
			durationMs: 450,
			streamTiming: { firstResponseMs: 0, retryCount: 1, terminal: "eof", raw: secretAnswer },
		}),
	);
	await end(
		Object.assign(assistant(100, 0, "aborted"), {
			durationMs: -1,
			streamTiming: { retryDelayMs: -1 },
		}),
	);
	await end(assistant(0));
	await end(assistant(5_010, 500)); // 4,500 overlap miss less the 2,050 trailing window.
	await end(assistant(7_060, 500)); // At exactly 2,050 growth, there is no deduction.
	await runner.emit({
		type: "session_compact",
		compactionEntry: {
			type: "compaction",
			id: "compaction",
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: secretPrompt,
			firstKeptEntryId: "kept",
			tokensBefore: 7_060,
		},
		fromExtension: false,
		reason: "manual",
		willRetry: false,
	});
	await end(assistant(250));
	await runner.emit({ type: "session_tree", oldLeafId: "compaction", newLeafId: "kept" });
	await end(assistant(500));
	await close();

	const rows = await rowsAt(path);
	assert.equal(rows[0]?.["durationMs"], undefined);
	assert.equal(rows[0]?.["streamTiming"], undefined);
	assert.equal(rows[1]?.["durationMs"], 450);
	assert.deepEqual(rows[1]["streamTiming"], { firstResponseMs: 0, retryCount: 1, terminal: "eof" });
	assert.equal(rows[2]?.["durationMs"], undefined);
	assert.equal(rows[2]?.["streamTiming"], undefined);
	assert.deepEqual(
		rows.map((row) => row["stopReason"]),
		["stop", "error", "aborted", "stop", "stop", "stop", "stop", "stop"],
	);
	assert.deepEqual(
		rows.map((row) => row["prevPromptTokens"]),
		[0, 5_000, 5_000, 5_000, 5_000, 5_010, 0, 0],
	);
	assert.deepEqual(
		rows.map((row) => row["estMissedTokens"]),
		[0, 200, 100, 0, 2_450, 4_510, 0, 0],
	);
	assert.deepEqual(
		rows.slice(-2).map((row) => row["gapMs"]),
		[null, null],
	);
});
