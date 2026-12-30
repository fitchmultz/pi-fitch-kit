import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import {
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Model,
} from "@earendil-works/pi-ai";
import type { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import type {
	Extension,
	LoadExtensionsResult,
	ProviderConfig,
	SessionManager as SessionManagerType,
} from "@earendil-works/pi-coding-agent";
import {
	drivenHandlers,
	requireRecord,
	soleExtension,
	type DrivenHandler,
} from "./test-harness.test-support.ts";

// Keep one pass-through spy for the loaded extension's lifetime: Jiti may
// capture a builtin import, rather than follow later replacement functions.
const realWatch = fs.watch.bind(fs);
export const openStateWatchers: Set<fs.FSWatcher> = new Set<fs.FSWatcher>();
const stateDirWatches = mock.method(
	fs,
	"watch",
	(
		filename: fs.PathLike,
		options?: fs.WatchOptions | BufferEncoding | null,
		listener?: fs.WatchListener<string>,
	): fs.FSWatcher => {
		assert(typeof options === "object" && options !== null && listener !== undefined);
		const watcher = realWatch(filename, options, (eventType, changed) => {
			listener(eventType, typeof changed === "string" ? changed : (changed?.toString() ?? null));
		});
		openStateWatchers.add(watcher);
		const realClose = watcher.close.bind(watcher);
		watcher.close = (): void => {
			openStateWatchers.delete(watcher);
			realClose();
		};
		return watcher;
	},
);
export const realReadFileSync: typeof fs.readFileSync = fs.readFileSync;
export const realRenameSync: typeof fs.renameSync = fs.renameSync.bind(fs);
const toggleFileReads = mock.method(fs, "readFileSync");
const toggleFileStats = mock.method(fs, "statSync");
export const stateFileRenames: Array<{ from: string; to: string }> = [];
let renameFailure: Error | undefined;
const stateRenames = mock.method(
	fs,
	"renameSync",
	(oldPath: fs.PathLike, newPath: fs.PathLike): void => {
		if (renameFailure !== undefined) {
			const error = renameFailure;
			renameFailure = undefined;
			throw error;
		}
		stateFileRenames.push({ from: String(oldPath), to: String(newPath) });
		realRenameSync(oldPath, newPath);
	},
);
syncBuiltinESMExports();
process.on("exit", () => {
	stateDirWatches.mock.restore();
	toggleFileReads.mock.restore();
	toggleFileStats.mock.restore();
	stateRenames.mock.restore();
	syncBuiltinESMExports();
});

export function setRenameFailure(error: Error | undefined): void {
	renameFailure = error;
}

export function getToggleReadCallCount(): number {
	return toggleFileReads.mock.callCount();
}

export function getToggleReadCallsSince(
	index: number,
): readonly { arguments: readonly unknown[] }[] {
	return toggleFileReads.mock.calls.slice(index);
}

export function getToggleStatCallCount(): number {
	return toggleFileStats.mock.callCount();
}

export function getLastStateDirWatchTarget(): unknown {
	return stateDirWatches.mock.calls.at(-1)?.arguments[0];
}

export const FAST_MODE_EXT_PATH: string = join(
	import.meta.dirname,
	"../../extensions/fast-mode.ts",
);

export const GATEWAY_PLACEHOLDER_URL =
	"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/anthropic";

export const GATEWAY_ENV: {
	readonly CLOUDFLARE_ACCOUNT_ID: string;
	readonly CLOUDFLARE_GATEWAY_ID: string;
} = {
	CLOUDFLARE_ACCOUNT_ID: "acct-123",
	CLOUDFLARE_GATEWAY_ID: "gw-456",
};

export const MODELS: {
	readonly openai: {
		readonly provider: "openai";
		readonly id: "gpt-5.6-sol";
		readonly api: "openai-responses";
	};
	readonly codex: {
		readonly provider: "openai-codex";
		readonly id: "gpt-5.6-sol";
		readonly api: "openai-codex-responses";
	};
	readonly xai: {
		readonly provider: "xai";
		readonly id: "grok-4.6";
		readonly api: "openai-completions";
	};
	readonly gatewayGpt: {
		readonly provider: "cloudflare-ai-gateway";
		readonly id: "gpt-5.6-sol";
		readonly api: "openai-responses";
	};
	readonly gatewayGrok: {
		readonly provider: "cloudflare-ai-gateway";
		readonly id: "grok-4.6";
		readonly api: "openai-responses";
	};
	readonly anthropicOpus: {
		readonly provider: "anthropic";
		readonly id: "claude-opus-5";
		readonly api: "anthropic-messages";
	};
	readonly copilotOpus: {
		readonly provider: "github-copilot";
		readonly id: "claude-opus-5";
		readonly api: "anthropic-messages";
	};
} = {
	openai: { provider: "openai", id: "gpt-5.6-sol", api: "openai-responses" },
	codex: { provider: "openai-codex", id: "gpt-5.6-sol", api: "openai-codex-responses" },
	xai: { provider: "xai", id: "grok-4.6", api: "openai-completions" },
	gatewayGpt: { provider: "cloudflare-ai-gateway", id: "gpt-5.6-sol", api: "openai-responses" },
	gatewayGrok: { provider: "cloudflare-ai-gateway", id: "grok-4.6", api: "openai-responses" },
	anthropicOpus: { provider: "anthropic", id: "claude-opus-5", api: "anthropic-messages" },
	copilotOpus: { provider: "github-copilot", id: "claude-opus-5", api: "anthropic-messages" },
};

export const GATEWAY_OPUS: {
	readonly provider: "cloudflare-ai-gateway";
	readonly id: "claude-opus-5";
	readonly api: "anthropic-messages";
} = {
	provider: "cloudflare-ai-gateway",
	id: "claude-opus-5",
	api: "anthropic-messages",
};

export const SUPPORTED_GATEWAY_IDS: readonly string[] = [
	"o3",
	"o3-2025-04-16",
	"o4-mini",
	"o4-mini-2025-04-16",
];

export const UNSUPPORTED_GATEWAY_IDS: readonly string[] = [
	"o1",
	"o1-pro",
	"o3-mini",
	"o3-pro",
	"o4-mini-deep-research",
	"o3-2025-04-16-extra",
	"o4-mini-2026-01-01",
	"workers-ai/@cf/openai/gpt-oss-120b",
	"workers-ai/@cf/openai/o3",
];

export const GOOGLE_CARBON: Model<"google-generative-ai"> = {
	id: "gemini-4-carbon",
	name: "Gemini 4 Carbon",
	provider: "google",
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: true,
	input: ["text"],
	contextWindow: 400_000,
	maxTokens: 32768,
	cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
};

export const GATEWAY_GOOGLE: Model<"google-generative-ai"> = {
	...GOOGLE_CARBON,
	baseUrl: "https://gateway.ai.cloudflare.com/v1/acct-123/gw-456/google-ai-studio/v1beta",
};

export const GOOGLE_NEON: {
	readonly provider: "google";
	readonly api: "google-interactions";
	readonly id: "gemini-4-neon";
} = {
	provider: "google",
	api: "google-interactions",
	id: "gemini-4-neon",
};

export const INTERACTION_PAYLOAD: {
	readonly model: string;
	readonly input: string;
	readonly stream: boolean;
} = {
	model: GOOGLE_NEON.id,
	input: "test",
	stream: true,
};

export type StreamEntry = {
	api: string;
	streamSimple: NonNullable<ProviderConfig["streamSimple"]>;
};

export type FastRequestResult = {
	payload: Record<string, unknown> | undefined;
	beta: string[];
	message: AssistantMessage;
};

export type FastModeUiCtx = {
	hasUI: boolean;
	isIdle: () => boolean;
	model: unknown;
	sessionManager: SessionManagerType;
	ui: {
		notify: (message: string) => number;
		setStatus: (key: string, value: string | undefined) => Map<string, string | undefined>;
		theme: { fg: (color: string, text: string) => string };
	};
};

export function statWatchers(): number {
	return process.getActiveResourcesInfo().filter((resource) => resource === "StatWatcher").length;
}

export async function waitFor(condition: () => boolean, description: string): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (!condition()) {
		assert.ok(performance.now() < deadline, `timed out waiting for ${description}`);
		await delay(15);
	}
}

export async function withPlatform(
	platform: NodeJS.Platform,
	fn: () => Promise<void>,
): Promise<void> {
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	assert.ok(originalPlatform);
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	try {
		await fn();
	} finally {
		Object.defineProperty(process, "platform", originalPlatform);
	}
}

type GoogleSimpleStream = {
	streamSimple: (
		model: Model<Api>,
		context: ReturnType<typeof normalizeContext>,
		options?: Record<string, unknown>,
	) => AsyncIterable<{ type: string; error?: { errorMessage?: string } }>;
};

type GatewayProviderInstance = ReturnType<typeof cloudflareAIGatewayProvider>;
type GatewayModelEntry = ReturnType<GatewayProviderInstance["getModels"]>[number];

export type NativeModels = {
	nativeOpus: Model<Api>;
	nativeSonnet: Model<Api>;
	gatewayProvider: GatewayProviderInstance;
	gatewaySonnet: Model<Api>;
	nativeOpus55: Model<Api>;
	gatewayFable: Model<Api>;
	gatewayFastBase: GatewayModelEntry;
	gatewayModel: (id: string) => GatewayModelEntry;
	astra: Model<Api>;
	codexAstra: Model<Api>;
	rotatedCodexAstra: Model<Api>;
	codexSol62: Model<Api>;
	rotatedCodexSol62: Model<Api>;
	rotatingSol: Model<Api>;
	googleApi: GoogleSimpleStream;
	googleInteractions: GoogleSimpleStream | undefined;
	googleProviderModels: () => readonly Model<Api>[];
};

let cachedNativeModels: Promise<NativeModels> | undefined;

export function loadNativeModels(): Promise<NativeModels> {
	if (cachedNativeModels !== undefined) {
		return cachedNativeModels;
	}
	const pending: Promise<NativeModels> = (async () => {
		const [
			{ anthropicProvider },
			{ cloudflareAIGatewayProvider },
			{ openaiProvider },
			{ openaiCodexProvider },
			{ googleProvider },
			compat,
		] = await Promise.all([
			import("@earendil-works/pi-ai/providers/anthropic"),
			import("@earendil-works/pi-ai/providers/cloudflare-ai-gateway"),
			import("@earendil-works/pi-ai/providers/openai"),
			import("@earendil-works/pi-ai/providers/openai-codex"),
			import("@earendil-works/pi-ai/providers/google"),
			import("@earendil-works/pi-ai/compat"),
		]);
		const nativeOpus = anthropicProvider()
			.getModels()
			.find((model) => model.id === "claude-opus-4-8");
		assert.ok(nativeOpus);
		const nativeSonnet = anthropicProvider()
			.getModels()
			.find((model) => model.id === "claude-sonnet-4-6");
		assert.ok(nativeSonnet);
		const gatewayProvider = cloudflareAIGatewayProvider();
		const gatewaySonnet = gatewayProvider
			.getModels()
			.find((model) => ["claude-sonnet-4.6", "claude-sonnet-4-6"].includes(model.id));
		assert.ok(gatewaySonnet);
		const nativeOpus55 = anthropicProvider()
			.getModels()
			.find((model) => model.id === "claude-opus-5-5");
		const gatewayFable = gatewayProvider
			.getModels()
			.find((model) => model.id === "claude-fable-5-2");
		assert.ok(nativeOpus55 && gatewayFable);
		const gatewayFastBase =
			gatewayProvider.getModels().find(({ id }) => id === "o3") ??
			gatewayProvider.getModels().find(({ id }) => id === "o4-mini") ??
			gatewayProvider
				.getModels()
				.find(({ api, baseUrl }) => api === "openai-responses" && baseUrl.endsWith("/openai"));
		assert.ok(gatewayFastBase, "the native gateway catalog must include an OpenAI Responses model");
		const gatewayModel = (id: string): GatewayModelEntry =>
			gatewayProvider.getModels().find((model) => model.id === id) ?? { ...gatewayFastBase, id };

		const astra = openaiProvider()
			.getModels()
			.find((model) => model.id === "gpt-6-astra");
		const codexAstra = openaiCodexProvider()
			.getModels()
			.find((model) => model.id === "gpt-6-astra");
		assert.ok(astra);
		assert.ok(codexAstra);
		const rotatedCodexAstra = { ...codexAstra, provider: "chatgpt-rotate" };
		const codexSol62 = { ...codexAstra, id: "gpt-6.2-sol" };
		const rotatedCodexSol62 = { ...codexSol62, provider: "chatgpt-rotate" };
		const rotatingSol = { ...astra, provider: "chatgpt-rotate", id: "gpt-6.1-sol" };

		const googleApi = compat.googleGenerativeAIApi();
		const googleInteractions = googleProvider()
			.getModels()
			.some((entry: { api: string }) => entry.api === "google-interactions")
			? compat.getApiProvider("google-interactions")
			: undefined;

		return {
			nativeOpus,
			nativeSonnet,
			gatewayProvider,
			gatewaySonnet,
			nativeOpus55,
			gatewayFable,
			gatewayFastBase,
			gatewayModel,
			astra,
			codexAstra,
			rotatedCodexAstra,
			codexSol62,
			rotatedCodexSol62,
			rotatingSol,
			googleApi,
			googleInteractions,
			googleProviderModels: () => googleProvider().getModels(),
		};
	})();
	cachedNativeModels = pending;
	return pending;
}

export type FastModeHarness = {
	agentDir: string;
	statePath: string;
	anthropicStatePath: string;
	xaiStatePath: string;
	googleStatePath: string;
	loaded: LoadExtensionsResult;
	extension: Extension;
	handlers: Record<string, DrivenHandler[]>;
	commands: Extension["commands"];
	providers: Map<string, StreamEntry>;
	flags: Map<string, boolean | string>;
	defaultSession: SessionManagerType;
	notices: string[];
	status: Map<string, string | undefined>;
	uiCtx: (model: unknown, sessionManager?: SessionManagerType) => FastModeUiCtx;
	runHandlers: (event: string, ...args: unknown[]) => Promise<void>;
	requestPayload: (
		model: unknown,
		payload?: unknown,
		sessionManager?: SessionManagerType,
		hasUI?: boolean,
	) => Promise<unknown>;
	countToggleReads: (
		request: () => Promise<FastRequestResult>,
	) => Promise<{ result: FastRequestResult; reads: number }>;
	fastRequest: (
		provider: string,
		id: string,
		beta?: string,
		extraOptions?: Record<string, unknown>,
		modelOverride?: Model<Api>,
	) => Promise<FastRequestResult>;
	gatewayPriorityRequest: (id: string) => Promise<Record<string, unknown>>;
	openaiWireRequest: (
		model: Model<Api>,
		selectedModel?: Model<Api>,
		sessionManager?: SessionManagerType,
		rejection?: { code: string; message: string },
	) => Promise<Record<string, unknown>>;
	googleWireRequest: (
		model: Model<Api>,
		api?: GoogleSimpleStream,
	) => Promise<Record<string, unknown>>;
	cleanup: () => Promise<void>;
};

function assertFastRequestResult(
	extraOptions: Record<string, unknown>,
	payload: Record<string, unknown> | undefined,
	url: string | undefined,
	gateway: boolean,
	modelOverride?: Model<Api>,
): void {
	// A prebuilt client never reaches the wrapped fetch, which is the point of that case.
	if (extraOptions["client"] !== undefined) {
		return;
	}
	if (payload === undefined) {
		throw new Error("an Anthropic request must be issued");
	}
	if (modelOverride?.api === "openai-completions") {
		assert.match(url ?? "", /\/chat\/completions$/);
	}
	if (gateway) {
		if (url === undefined) {
			assert.fail("gateway endpoint placeholders must resolve for every request");
		}
		assert.ok(
			url.startsWith("https://gateway.ai.cloudflare.com/v1/acct-123/gw-456/anthropic"),
			`gateway endpoint placeholders must resolve for every request, got ${url}`,
		);
	}
}

export async function createFastModeHarness(): Promise<FastModeHarness> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-fast-mode-"));
	const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
	const previousParentSession = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	stateFileRenames.length = 0;
	renameFailure = undefined;

	const { discoverAndLoadExtensions, SessionManager } =
		await import("@earendil-works/pi-coding-agent");
	const defaultSession = SessionManager.inMemory(agentDir);
	const loaded = await discoverAndLoadExtensions([FAST_MODE_EXT_PATH], agentDir, agentDir);
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.extensions.length, 1);

	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	const commands = extension.commands;
	const providers = new Map<string, StreamEntry>();
	for (const { name, config } of loaded.runtime.pendingProviderRegistrations) {
		if (typeof config.api !== "string" || typeof config.streamSimple !== "function") {
			throw new Error(`incomplete provider registration: ${name}`);
		}
		providers.set(name, { api: config.api, streamSimple: config.streamSimple });
	}
	const flags = loaded.runtime.flagValues;
	const notices: string[] = [];
	const status = new Map<string, string | undefined>();

	const statePath = join(agentDir, "openai-codex-fast.json");
	const anthropicStatePath = join(agentDir, "anthropic-fast.json");
	const xaiStatePath = join(agentDir, "xai-fast.json");
	const googleStatePath = join(agentDir, "google-tier.json");

	const uiCtx = (model: unknown, sessionManager = defaultSession): FastModeUiCtx => {
		// Mirror AgentSession's append binding for driven handlers on the loaded factory.
		loaded.runtime.appendEntry = (type, data) => {
			sessionManager.appendCustomEntry(type, data);
		};
		return {
			hasUI: true,
			isIdle: () => false,
			model,
			sessionManager,
			ui: {
				notify: (message: string) => notices.push(message),
				setStatus: (key: string, value: string | undefined) => status.set(key, value),
				theme: { fg: (color: string, text: string) => `${color}:${text}` },
			},
		};
	};

	const runHandlers = async (event: string, ...args: unknown[]): Promise<void> => {
		for (const handler of handlers[event] ?? []) {
			await handler(...args);
		}
	};

	const requestPayload = async (
		model: unknown,
		payload: unknown = { model: "m" },
		sessionManager = defaultSession,
		hasUI = true,
	): Promise<unknown> => {
		let current = payload;
		let changed = false;
		for (const handler of handlers["before_provider_request"] ?? []) {
			const next = await handler(
				{ payload: current },
				{ model, sessionManager, hasUI, isIdle: () => false },
			);
			if (next !== undefined) {
				current = next;
				changed = true;
			}
		}
		return changed ? current : undefined;
	};

	const countToggleReads = async (
		request: () => Promise<FastRequestResult>,
	): Promise<{ result: FastRequestResult; reads: number }> => {
		const before = toggleFileReads.mock.callCount();
		const result = await request();
		return {
			result,
			reads: toggleFileReads.mock.calls
				.slice(before)
				.filter(({ arguments: [path] }) => path === anthropicStatePath).length,
		};
	};

	const fastRequest = async (
		provider: string,
		id: string,
		beta = "pi-existing-beta",
		extraOptions: Record<string, unknown> = {},
		modelOverride?: Model<Api>,
	): Promise<FastRequestResult> => {
		let payload: Record<string, unknown> | undefined;
		let headers = new Headers();
		let url: string | undefined;
		const gateway = provider === "cloudflare-ai-gateway";
		const provider_ = providers.get(provider);
		if (provider_ === undefined) {
			throw new Error(`no registered provider: ${provider}`);
		}
		const stream = provider_.streamSimple(
			modelOverride ?? {
				id,
				name: id,
				api: "anthropic-messages",
				provider,
				baseUrl: gateway ? GATEWAY_PLACEHOLDER_URL : "https://example.invalid",
				headers: { "anthropic-beta": beta },
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 300_000,
				maxTokens: 4096,
			},
			normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
			{
				apiKey: "test",
				maxRetries: 0,
				...(gateway ? { env: GATEWAY_ENV } : {}),
				...extraOptions,
				fetch: async (
					input: unknown,
					init: { headers?: RequestInit["headers"]; body?: unknown } = {},
				) => {
					url = String(input);
					headers = new Headers(init.headers);
					const raw = init.body;
					if (typeof raw === "string") {
						const parsed: unknown = JSON.parse(raw);
						payload = requireRecord(parsed, "captured payload");
					}
					const events = [
						{
							type: "message_start",
							message: {
								id: "msg_test",
								model: id,
								usage: { input_tokens: 1, cache_creation_input_tokens: 4096 },
							},
						},
						{
							type: "message_delta",
							delta: { stop_reason: "end_turn" },
							usage: { output_tokens: 1 },
						},
						{ type: "message_stop" },
					];
					return new Response(
						events
							.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
							.join(""),
						{ headers: { "Content-Type": "text/event-stream" } },
					);
				},
			},
		);
		for await (const _event of stream) {
			// Drain the provider stream as the agent loop does.
		}
		const message = await stream.result();
		assertFastRequestResult(extraOptions, payload, url, gateway, modelOverride);
		return { payload, beta: (headers.get("anthropic-beta") ?? "").split(","), message };
	};

	const gatewayPriorityRequest = async (id: string): Promise<Record<string, unknown>> => {
		const { gatewayProvider, gatewayModel } = await loadNativeModels();
		const model = gatewayModel(id);
		let payload: Record<string, unknown> | undefined;
		let url = "";
		const stream = gatewayProvider.streamSimple(
			model,
			normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
			{
				apiKey: "test",
				maxRetries: 0,
				env: GATEWAY_ENV,
				onPayload: (body) => requestPayload(model, body),
				fetch: async (input, init) => {
					if (typeof input === "string") {
						url = input;
					} else if (input instanceof URL) {
						url = input.href;
					}
					const raw = init?.body;
					if (typeof raw === "string") {
						const parsed: unknown = JSON.parse(raw);
						payload = requireRecord(parsed, "captured payload");
					}
					throw new Error("payload captured");
				},
			},
		);
		for await (const _event of stream) {
			/* Drain the capture abort. */
		}
		assert.ok(payload, `${id} must reach real provider serialization`);
		const endpoint =
			model.api === "openai-completions" ? "compat/chat/completions" : "openai/responses";
		assert.equal(url, `https://gateway.ai.cloudflare.com/v1/acct-123/gw-456/${endpoint}`);
		assert.equal(payload["model"], id);
		return payload;
	};

	const openaiWireRequest = async (
		model: Model<Api>,
		selectedModel: Model<Api> = model,
		sessionManager: SessionManagerType = defaultSession,
		rejection?: { code: string; message: string },
	): Promise<Record<string, unknown>> => {
		const { openAIResponsesApi, openAICodexResponsesApi, openAICompletionsApi } =
			await import("@earendil-works/pi-ai/compat");
		let payload: Record<string, unknown> | undefined;
		let api: ReturnType<typeof openAIResponsesApi>;
		if (model.api === "openai-codex-responses") {
			api = openAICodexResponsesApi();
		} else if (model.api === "openai-completions") {
			api = openAICompletionsApi();
		} else {
			api = openAIResponsesApi();
		}
		const stream = api.streamSimple(
			model,
			normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
			{
				apiKey: `synthetic.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } })).toString("base64")}.synthetic`,
				transport: "sse",
				maxRetries: 0,
				onPayload: (body) => requestPayload(selectedModel, body, sessionManager),
				fetch: async (_input, init) => {
					const raw = init?.body;
					let body: string | undefined;
					if (
						new Headers(init?.headers).get("content-encoding") === "zstd" &&
						raw instanceof Uint8Array
					) {
						body = zstdDecompressSync(raw).toString("utf8");
					} else if (typeof raw === "string") {
						body = raw;
					}
					// Fitch may retry a rejected request at Standard. Assert the original wire tier.
					if (payload === undefined && body !== undefined) {
						const parsed: unknown = JSON.parse(body);
						payload = requireRecord(parsed, "captured payload");
					}
					if (rejection !== undefined) {
						return new Response(`data: ${JSON.stringify({ type: "error", ...rejection })}\n\n`, {
							headers: { "Content-Type": "text/event-stream" },
						});
					}
					throw new Error("payload captured");
				},
			},
		);
		for await (const _event of stream) {
			/* Drain the capture abort. */
		}
		assert.ok(payload, `${model.provider}/${model.id} must reach its native serializer`);
		if (rejection !== undefined) {
			const message = await stream.result();
			assert.equal(message.stopReason, "error");
			assert.equal(message.errorMessage?.includes(rejection.message), true, message.errorMessage);
			await runHandlers("message_end", { message }, uiCtx(selectedModel, sessionManager));
		}
		return payload;
	};

	const googleWireRequest = async (
		model: Model<Api>,
		api?: GoogleSimpleStream,
	): Promise<Record<string, unknown>> => {
		const { googleApi } = await loadNativeModels();
		const targetApi = api ?? googleApi;
		let payload: Record<string, unknown> | undefined;
		let errorMessage: string | undefined;
		const stream = targetApi.streamSimple(
			model,
			normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
			{
				apiKey: "test",
				maxRetries: 0,
				onPayload: (body: unknown) => requestPayload(model, body),
				fetch: async (input: string | URL | Request, init?: RequestInit) => {
					payload = requireRecord(await new Request(input, init).json(), "Google wire payload");
					throw new Error("payload captured");
				},
			},
		);
		for await (const event of stream) {
			if (event.type === "error") {
				errorMessage = event.error?.errorMessage;
			}
		}
		assert.ok(
			payload,
			`Google request must reach its native serializer: ${errorMessage ?? "unknown"}`,
		);
		return payload;
	};

	let cleaned = false;
	const cleanup = async (): Promise<void> => {
		if (cleaned) {
			return;
		}
		cleaned = true;
		try {
			await runHandlers("session_shutdown", { reason: "quit" }, uiCtx(GATEWAY_OPUS));
		} finally {
			for (const watcher of openStateWatchers) {
				watcher.close();
			}
			renameFailure = undefined;
			stateFileRenames.length = 0;
			if (previousAgentDir === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
			}
			if (previousParentSession === undefined) {
				delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
			} else {
				process.env["PI_INTERCOM_PARENT_SESSION_ID"] = previousParentSession;
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	};

	return {
		agentDir,
		statePath,
		anthropicStatePath,
		xaiStatePath,
		googleStatePath,
		loaded,
		extension,
		handlers,
		commands,
		providers,
		flags,
		defaultSession,
		notices,
		status,
		uiCtx,
		runHandlers,
		requestPayload,
		countToggleReads,
		fastRequest,
		gatewayPriorityRequest,
		openaiWireRequest,
		googleWireRequest,
		cleanup,
	};
}

export async function useFastModeHarness(t: TestContext): Promise<FastModeHarness> {
	const harness = await createFastModeHarness();
	t.after(async () => {
		await harness.cleanup();
	});
	return harness;
}
