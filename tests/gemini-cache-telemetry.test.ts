import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { InMemoryCredentialStore, type Api, type AssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import telemetry from "../extensions/gemini-cache-telemetry.ts";
import {
	drivenHandlers,
	gate,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

const extension = join(import.meta.dirname, "../extensions/gemini-cache-telemetry.ts");
const override = "PI_GEMINI_CACHE_TELEMETRY_PATH";
const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
const secretPrompt = "unique private prompt for cache evidence";
const secretSystem = "unique private system instruction for cache evidence";
const secretAnswer = "unique private assistant response for cache evidence";
const secretKey = "offline-telemetry-api-key";

function setEnv(t: TestContext, key: string, value?: string): void {
	const previous = process.env[key];
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
	t.after(() => {
		if (previous === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = previous;
		}
	});
}

async function openSession(t: TestContext, api: Api, id: string, extra?: ExtensionFactory) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-gemini-telemetry-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	registry.registerProvider("telemetry-fixture", {
		api,
		baseUrl,
		apiKey: secretKey,
		models: [
			{
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				contextWindow: 128_000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const model = registry.find("telemetry-fixture", id);
	assert.ok(model);
	const settingsManager = SettingsManager.inMemory();
	const journal = SessionManager.create(cwd, join(cwd, "sessions"));
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noSkills: true,
		noContextFiles: true,
		additionalExtensionPaths: [extension],
		extensionFactories: extra === undefined ? [] : [extra],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		model,
		modelRuntime: runtime,
		resourceLoader: loader,
		settingsManager,
		sessionManager: journal,
		tools: ["read", "grep"],
	});
	t.after(() => session.dispose());
	const errors: string[] = [];
	await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error.error) });
	return {
		cwd,
		journal,
		session,
		close: async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			assert.deepEqual(errors, []);
		},
	};
}

const sse = (events: unknown[]): Response =>
	new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

function mockGoogle(t: TestContext, next: () => Response): Record<string, unknown>[] {
	const bodies: Record<string, unknown>[] = [];
	t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
		const request = new Request(...args);
		assert.equal(new URL(request.url).origin, new URL(baseUrl).origin);
		bodies.push(requireRecord(await request.json(), "provider body"));
		return next();
	});
	return bodies;
}

async function rowsAt(path: string): Promise<Record<string, unknown>[]> {
	const raw = await readFile(path, "utf8");
	for (const secret of [secretPrompt, secretSystem, secretAnswer, secretKey, "not-for-log"]) {
		assert.equal(raw.includes(secret), false, `telemetry exposed ${secret}`);
	}
	assert.ok(raw.endsWith("\n"));
	return raw
		.trimEnd()
		.split("\n")
		.map((line) => requireRecord(JSON.parse(line), "telemetry row"));
}

const generateContent = (cachedContentTokenCount: number): Response =>
	sse([
		{
			candidates: [
				{ content: { role: "model", parts: [{ text: secretAnswer }] }, finishReason: "STOP" },
			],
			usageMetadata: { promptTokenCount: 150, cachedContentTokenCount, candidatesTokenCount: 10 },
		},
	]);

await test("GenerateContent records SDK prefix fingerprints, usage, and one private row per turn", async (t) => {
	let changed = false;
	const { cwd, journal, session, close } = await openSession(
		t,
		"google-generative-ai",
		"gemini-4-carbon",
		(pi) => {
			pi.on("before_agent_start", (event) => ({
				systemPrompt: changed ? `${secretSystem} changed` : secretSystem,
				systemPromptOptions: event.systemPromptOptions,
			}));
		},
	);
	setEnv(t, override);
	setEnv(t, "PI_CODING_AGENT_DIR", cwd);
	const bodies = mockGoogle(t, () => generateContent(120));
	session.setActiveToolsByName([]);
	await session.prompt(secretPrompt);
	changed = true;
	session.setActiveToolsByName(["read", "grep"]);
	await session.prompt("Follow up.");
	await close();

	const rows = await rowsAt(join(cwd, "telemetry", "gemini-cache-telemetry.jsonl"));
	assert.equal(rows.length, 2);
	const [first, second] = rows;
	assert.ok(first && second);
	assert.equal(first["sessionId"], journal.getSessionId());
	assert.equal(first["inputShape"], "full");
	assert.equal(first["inputItemCount"], 1);
	assert.equal(first["systemLen"], JSON.stringify(secretSystem).length);
	assert.match(String(first["systemHash"]), /^[0-9a-f]{12}$/u);
	assert.equal(first["toolCount"], 0);
	assert.equal(first["rawCachedKeyPresent"], true);
	assert.equal(first["rawTotalCachedTokens"], 120);
	assert.equal(first["rawTotalInputTokens"], 150);
	assert.equal(first["promptTokens"], 150);
	assert.equal(first["gapMs"], null);
	assert.equal(second["toolCount"], 2);
	assert.equal(second["toolsHashChanged"], true);
	assert.equal(second["genConfigHashChanged"], true);
	assert.equal(second["systemHashChanged"], true);
	assert.equal(second["prevPromptTokens"], 150);
	assert.equal(second["estMissedTokens"], 0);
	assert.ok(typeof second["gapMs"] === "number" && second["gapMs"] >= 0);
	assert.equal(bodies.length, 2);
	assert.ok(JSON.stringify(bodies[0]).includes(secretPrompt));
	assert.ok(JSON.stringify(bodies[0]).includes(secretSystem));
	assert.equal(Object.hasOwn(bodies[0] ?? {}, "systemHash"), false);
	const journalPath = journal.getSessionFile();
	assert.ok(journalPath !== undefined);
	const entries = (await readFile(journalPath, "utf8"))
		.trimEnd()
		.split("\n")
		.map((line) => requireRecord(JSON.parse(line), "journal entry"));
	// Fitch Pi writes its own runtime metadata at startup.
	assert.deepEqual(
		entries.filter((entry) => entry["type"] === "custom" && entry["customType"] !== "pi.runtime"),
		[],
	);
});

const interactionId = (n: number): string => `interaction-000${n}-not-for-log`;

function interaction(n: number, cached?: number): Response {
	return sse([
		{ event_type: "step.start", index: 0, step: { type: "model_output" } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: secretAnswer } },
		{ event_type: "step.stop", index: 0 },
		{
			event_type: "interaction.completed",
			interaction: {
				id: interactionId(n),
				status: "completed",
				usage: {
					total_input_tokens: 100 + n * 10,
					total_output_tokens: 10,
					...(cached === undefined ? {} : { total_cached_tokens: cached }),
				},
			},
		},
	]);
}

const { googleProvider: cacheTelemetryGoogleProvider } =
	await import("@earendil-works/pi-ai/providers/google");
await test(
	"Interactions distinguishes chained hits, omitted and zero counts, and native 400 replay",
	{
		skip:
			(getApiProvider("google-interactions") === undefined ||
				!cacheTelemetryGoogleProvider()
					.getModels()
					.some((entry: { api: string }) => entry.api === "google-interactions")) &&
			"host has no stateful Gemini Developer API Interactions route",
	},
	async (t) => {
		const { cwd, session, close } = await openSession(t, "google-interactions", "gemini-4-neon");
		const path = join(cwd, "telemetry.jsonl");
		setEnv(t, override, path);
		const replies = [
			interaction(1, 0),
			interaction(2, 100),
			interaction(3),
			interaction(4, 0),
			Response.json(
				{
					error: {
						code: 400,
						message: "previous_interaction_id must point to a stored interaction",
					},
				},
				{ status: 400 },
			),
			interaction(5, 5),
		];
		const bodies = mockGoogle(t, () => {
			const reply = replies.shift();
			assert.ok(reply, "unexpected provider request");
			return reply;
		});
		for (const text of [secretPrompt, "Hit", "Omitted", "Zero", "Replay"]) {
			await session.prompt(text);
		}
		await close();
		assert.equal(replies.length, 0);
		assert.deepEqual(
			bodies.map((body) => body["previous_interaction_id"] ?? null),
			[null, interactionId(1), interactionId(2), interactionId(3), interactionId(4), null],
		);
		const rows = await rowsAt(path);
		assert.equal(rows.length, 5);
		assert.deepEqual(
			rows.map((row) => row["attemptCount"]),
			[1, 1, 1, 1, 2],
		);
		assert.deepEqual(
			rows.map((row) => row["httpStatuses"]),
			[[200], [200], [200], [200], [400, 200]],
		);
		assert.deepEqual(
			rows.map((row) => row["inputShape"]),
			["full", "delta", "delta", "delta", "full"],
		);
		assert.deepEqual(
			rows.map((row) => row["hasPreviousInteractionId"]),
			[false, true, true, true, false],
		);
		assert.equal(rows[1]?.["prevInteractionPrefix"], "interaction-0001");
		assert.deepEqual(
			rows.map((row) => row["rawCachedKeyPresent"]),
			[true, true, false, true, true],
		);
		assert.deepEqual(
			rows.map((row) => row["rawTotalCachedTokens"]),
			[0, 100, null, 0, 5],
		);
		assert.deepEqual(
			rows.map((row) => row["rawTotalInputTokens"]),
			[110, 120, 130, 140, 150],
		);
		assert.deepEqual(
			rows.map((row) => row["estMissedTokens"]),
			[0, 0, 120, 130, 0],
		);
		assert.equal(rows[1]["systemHashChanged"], false);
		assert.equal(rows[1]["toolsHashChanged"], false);
		assert.equal(rows[1]["genConfigHashChanged"], false);
		assert.deepEqual(
			rows.map((row) => row["stopReason"]),
			["stop", "stop", "stop", "stop", "stop"],
		);
	},
);

for (const model of [
	"gemini-helium",
	"models/gemini-helium",
	"gemini-4-helium",
	"vendor-gemini-4-neon",
]) {
	await test(`GenerateContent records cache usage for ${model}`, async (t) => {
		const { cwd, session, close } = await openSession(t, "google-generative-ai", model);
		const path = join(cwd, "telemetry.jsonl");
		setEnv(t, override, path);
		const bodies = mockGoogle(t, () => generateContent(120));
		await session.prompt(secretPrompt);
		await close();
		assert.equal(bodies.length, 1);
		const rows = await rowsAt(path);
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.["model"], model);
		assert.equal(rows[0]["inputShape"], "full");
		assert.equal(rows[0]["rawTotalCachedTokens"], 120);
		assert.equal(rows[0]["cacheRead"], 120);
	});
}

await test("Gemini 2.5 turns do not create telemetry", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-2.5-flash");
	const path = join(cwd, "telemetry.jsonl");
	setEnv(t, override, path);
	const bodies = mockGoogle(t, () => generateContent(0));
	await session.prompt(secretPrompt);
	await close();
	assert.equal(bodies.length, 1);
	assert.equal(session.messages.at(-1)?.role, "assistant");
	await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
});

await test("a failed append does not fail the turn or prevent subsequent logging", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
	const badPath = join(cwd, "directory-instead-of-file");
	await mkdir(badPath);
	setEnv(t, override, badPath);
	mockGoogle(t, () => generateContent(0));
	await session.prompt(secretPrompt);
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

function assistant(
	prompt: number,
	cached = 0,
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		api: "google-generative-ai",
		provider: "google-binding",
		model: "models/gemini-live-4-neon",
		content: [],
		stopReason,
		timestamp: Date.now(),
		usage: {
			input: prompt - cached,
			cacheRead: cached,
			cacheWrite: 0,
			output: 0,
			totalTokens: prompt,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

await test("telemetry uses the session agent directory unless an explicit path wins", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-telemetry-dir-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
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

await test("telemetry creates missing directories only once and recovers after removal", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
	const dir = join(cwd, "nested");
	const path = join(dir, "rows.jsonl");
	setEnv(t, override, path);
	const calls = t.mock.method(fs, "mkdir");
	syncBuiltinESMExports();
	t.after(() => {
		calls.mock.restore();
		syncBuiltinESMExports();
	});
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
	assert.equal(calls.mock.calls.filter((call) => call.arguments[0] === dir).length, 2);
});

await test("in-place changes to reused provider objects update prefix fingerprints", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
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

await test("shallow-frozen reused provider objects with mutable nested values update fingerprints", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
	const path = join(cwd, "rows.jsonl");
	setEnv(t, override, path);
	const systemText = { value: secretSystem };
	const declaration = { name: "first" };
	const tool = { functionDeclarations: [declaration] };
	const thinkingConfig = { thinkingLevel: "low" };
	const payload = {
		model: "gemini-live-4-neon",
		contents: [secretPrompt],
		system_instruction: Object.freeze({ text: systemText }),
		tools: Object.freeze([tool]),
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

await test("frozen arrays with non-enumerable mutable indices update fingerprints", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
	const path = join(cwd, "rows.jsonl");
	setEnv(t, override, path);
	const declaration = { name: "first" };
	const tools: unknown[] = [];
	Object.defineProperty(tools, 0, {
		value: { functionDeclarations: [declaration] },
		enumerable: false,
		writable: true,
		configurable: true,
	});
	Object.freeze(tools);
	const payload = { model: "gemini-live-4-neon", contents: [secretPrompt], tools };
	const runner = session.extensionRunner;
	for (const value of [0, 1]) {
		declaration.name = `tool-${value}`;
		await runner.emitBeforeProviderRequest(payload);
		await runner.emitMessageEnd({ type: "message_end", message: assistant(100) });
	}
	await close();
	const [, next] = await rowsAt(path);
	assert.equal(next?.["toolsHashChanged"], true);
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
		previous_interaction_id: interactionId(1),
		input: [secretPrompt],
	});
	await runner.emitMessageEnd({ type: "message_end", message: interactions });
	await close();

	const rows = await rowsAt(path);
	assert.equal(rows[1]?.["streamTiming"], undefined);
	assert.deepEqual(
		rows.map((row) => row["attemptCount"]),
		[1, 0, 1],
	);
	assert.deepEqual(
		rows.map((row) => row["inputShape"]),
		["full", "other", "delta"],
	);
	assert.deepEqual(
		rows.map((row) => row["httpStatuses"]),
		[[200], [], []],
	);
	assert.deepEqual(
		rows.map((row) => row["toolCount"]),
		[3, 0, 0],
	);
	assert.deepEqual(
		rows.map((row) => row["rawTotalCachedTokens"]),
		[null, 100, null],
	);
	assert.deepEqual(
		rows.map((row) => row["prevPromptTokens"]),
		[0, 150, 0],
	);
	assert.deepEqual(
		rows.map((row) => row["estMissedTokens"]),
		[0, 0, 0],
	);
	const [, , switched] = rows;
	assert.ok(switched !== undefined);
	assert.equal(switched["gapMs"], null);
	assert.equal(switched["systemHashChanged"], false);
	assert.equal(switched["toolsHashChanged"], false);
	assert.equal(switched["genConfigHashChanged"], false);
});

await test("missing request samples never emit false hash-change markers", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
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
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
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

	const fallbackDir = await mkdtemp(join(tmpdir(), "pi-telemetry-thinking-"));
	t.after(() => rm(fallbackDir, { recursive: true, force: true }));
	const fallbackPath = join(fallbackDir, "rows.jsonl");
	process.env[override] = fallbackPath;
	const handlers = drivenHandlers(soleExtension(await loadFactory(fallbackDir, telemetry)));
	const ctx = {
		agentDir: fallbackDir,
		sessionManager: SessionManager.inMemory(fallbackDir),
		thinkingLevel: "LOW",
	};
	await handlerFor(handlers, "message_end")({ message: assistant(12) }, ctx);
	await handlerFor(handlers, "session_shutdown")({});
	const fallbackRows = await rowsAt(fallbackPath);
	assert.equal(fallbackRows[0]?.["thinkingLevel"], "low");
});

await test("failed, aborted, and zero-usage turns preserve the baseline; compaction and tree navigation clear it", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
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

await test("stalled appends leave shutdown bounded, accept late messages, and cap the backlog", async (t) => {
	const { cwd, session, close } = await openSession(t, "google-generative-ai", "gemini-4-carbon");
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
		await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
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
