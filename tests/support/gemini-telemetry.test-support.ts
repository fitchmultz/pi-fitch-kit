import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { InMemoryCredentialStore, type Api, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { disposeSession, requireRecord } from "./test-harness.test-support.ts";

const extension = join(import.meta.dirname, "../../extensions/gemini-cache-telemetry.ts");
export const override = "PI_GEMINI_CACHE_TELEMETRY_PATH";
const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
export const secretPrompt = "unique private prompt for cache evidence";
export const secretSystem = "unique private system instruction for cache evidence";
export const secretAnswer = "unique private assistant response for cache evidence";
const secretKey = "offline-telemetry-api-key";

export function setEnv(t: TestContext, key: string, value?: string): void {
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

type AgentSession = Awaited<ReturnType<typeof createAgentSession>>["session"];

export async function openSession(
	t: TestContext,
	api: Api = "google-generative-ai",
	id = "gemini-4-carbon",
	extra?: ExtensionFactory,
): Promise<{
	cwd: string;
	journal: SessionManager;
	session: AgentSession;
	close: () => Promise<void>;
}> {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const dir = cleanup.use(await mkdtempDisposable(join(tmpdir(), "pi-gemini-telemetry-")));
	const cwd = dir.path;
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
		noThemes: true,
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
	cleanup.defer(() => disposeSession(session));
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

export const sse = (events: unknown[]): Response =>
	new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

export function mockGoogle(t: TestContext, next: () => Response): Record<string, unknown>[] {
	const bodies: Record<string, unknown>[] = [];
	t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
		const request = new Request(...args);
		assert.equal(new URL(request.url).origin, new URL(baseUrl).origin);
		bodies.push(requireRecord(await request.json(), "provider body"));
		return next();
	});
	return bodies;
}

export async function rowsAt(path: string): Promise<Record<string, unknown>[]> {
	const raw = await readFile(path, "utf8");
	for (const secret of [secretPrompt, secretSystem, secretAnswer, secretKey, "not-for-log"]) {
		assert.equal(raw.includes(secret), false, `telemetry exposed ${secret}`);
	}
	return raw
		.trimEnd()
		.split("\n")
		.map((line) => requireRecord(JSON.parse(line), "telemetry row"));
}

export const generateContent = (cachedContentTokenCount: number): Response =>
	sse([
		{
			candidates: [
				{ content: { role: "model", parts: [{ text: secretAnswer }] }, finishReason: "STOP" },
			],
			usageMetadata: { promptTokenCount: 150, cachedContentTokenCount, candidatesTokenCount: 10 },
		},
	]);

export function assistant(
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
