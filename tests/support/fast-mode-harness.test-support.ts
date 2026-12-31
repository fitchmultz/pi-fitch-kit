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
	ProviderConfig,
	SessionManager as SessionManagerType,
} from "@earendil-works/pi-coding-agent";
import fastMode from "../../extensions/fast-mode.ts";
import { invalidateToggleState } from "../../extensions/fast-mode-policy.ts";
import {
	commandFor,
	drivenHandlers,
	loadFactory,
	requireRecord,
	soleExtension,
	type DrivenHandler,
} from "./test-harness.test-support.ts";

export type ToggleReadSpy = {
	count: () => number;
	countFor: <T>(targetPath: string, run: () => Promise<T>) => Promise<{ result: T; reads: number }>;
};

export function spyToggleReads(t: TestContext): ToggleReadSpy {
	const spy = mock.method(fs, "readFileSync");
	syncBuiltinESMExports();
	t.after(() => {
		spy.mock.restore();
		syncBuiltinESMExports();
	});
	return {
		count: () => spy.mock.callCount(),
		countFor: async <T>(
			targetPath: string,
			run: () => Promise<T>,
		): Promise<{ result: T; reads: number }> => {
			const before = spy.mock.callCount();
			const result = await run();
			const reads = spy.mock.calls
				.slice(before)
				.filter(({ arguments: [path] }) => path === targetPath).length;
			return { result, reads };
		},
	};
}

export function spyToggleStats(t: TestContext): { count: () => number } {
	const spy = mock.method(fs, "statSync");
	syncBuiltinESMExports();
	t.after(() => {
		spy.mock.restore();
		syncBuiltinESMExports();
	});
	return { count: () => spy.mock.callCount() };
}

export type StateWatcherSpy = {
	open: ReadonlyMap<fs.FSWatcher, string>;
	targets: () => string[];
};

export function spyStateWatchers(
	t: TestContext,
	beforeOpen?: (path: string) => void,
): StateWatcherSpy {
	const realWatch = fs.watch.bind(fs);
	const open = new Map<fs.FSWatcher, string>();
	const spy = mock.method(
		fs,
		"watch",
		(
			filename: fs.PathLike,
			options?: fs.WatchOptions | BufferEncoding | null,
			listener?: fs.WatchListener<string>,
		): fs.FSWatcher => {
			assert(typeof options === "object" && options !== null && listener !== undefined);
			beforeOpen?.(String(filename));
			const watcher = realWatch(filename, options, (eventType, changed) => {
				listener(eventType, typeof changed === "string" ? changed : (changed?.toString() ?? null));
			});
			open.set(watcher, String(filename));
			const realClose = watcher.close.bind(watcher);
			watcher.close = (): void => {
				open.delete(watcher);
				realClose();
			};
			return watcher;
		},
	);
	syncBuiltinESMExports();
	t.after(() => {
		for (const watcher of open.keys()) {
			watcher.close();
		}
		spy.mock.restore();
		syncBuiltinESMExports();
	});
	return {
		open,
		targets: () => spy.mock.calls.map(({ arguments: [target] }) => String(target)),
	};
}

export type StateRenameSpy = {
	renames: Array<{ from: string; to: string }>;
	failNext: (error: Error | undefined) => void;
};

export function spyStateRenames(t: TestContext): StateRenameSpy {
	const realRenameSync = fs.renameSync.bind(fs);
	const renames: Array<{ from: string; to: string }> = [];
	let failure: Error | undefined;
	const spy = mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
		if (failure !== undefined) {
			const error = failure;
			failure = undefined;
			throw error;
		}
		renames.push({ from: String(oldPath), to: String(newPath) });
		realRenameSync(oldPath, newPath);
	});
	syncBuiltinESMExports();
	t.after(() => {
		failure = undefined;
		spy.mock.restore();
		syncBuiltinESMExports();
	});
	return {
		renames,
		failNext: (error: Error | undefined) => {
			failure = error;
		},
	};
}

export function anthropicSseResponse(id: string, cacheWrite = 4096): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_test",
				model: id,
				usage: {
					input_tokens: 1,
					...(cacheWrite > 0 ? { cache_creation_input_tokens: cacheWrite } : {}),
				},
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
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

const TEST_CONTEXT = normalizeContext({
	messages: [{ role: "user", content: "test", timestamp: 0 }],
});

export const GATEWAY_PLACEHOLDER_URL =
	"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/anthropic";

export const GATEWAY_ENV = {
	CLOUDFLARE_ACCOUNT_ID: "acct-123",
	CLOUDFLARE_GATEWAY_ID: "gw-456",
} as const;

export const MODELS = {
	openai: { provider: "openai", id: "gpt-5.6-sol", api: "openai-responses" },
	codex: { provider: "openai-codex", id: "gpt-5.6-sol", api: "openai-codex-responses" },
	xai: { provider: "xai", id: "grok-4.6", api: "openai-completions" },
	gatewayGpt: { provider: "cloudflare-ai-gateway", id: "gpt-5.6-sol", api: "openai-responses" },
	gatewayGrok: { provider: "cloudflare-ai-gateway", id: "grok-4.6", api: "openai-responses" },
	anthropicOpus: { provider: "anthropic", id: "claude-opus-5", api: "anthropic-messages" },
	gatewayOpus: {
		provider: "cloudflare-ai-gateway",
		id: "claude-opus-5",
		api: "anthropic-messages",
	},
	copilotOpus: { provider: "github-copilot", id: "claude-opus-5", api: "anthropic-messages" },
} as const;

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

export const GOOGLE_NEON = {
	provider: "google",
	api: "google-interactions",
	id: "gemini-4-neon",
} as const;

export const INTERACTION_PAYLOAD = {
	model: GOOGLE_NEON.id,
	input: "test",
	stream: true,
} as const;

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
	agentDir?: string;
	ui: {
		notify: (message: string) => void;
		setStatus: (key: string, value: string | undefined) => void;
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

export async function loadNativeModels(): Promise<NativeModels> {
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
	const anthropicModels = anthropicProvider().getModels();
	const nativeOpus = anthropicModels.find((m) => m.id === "claude-opus-4-8");
	const nativeSonnet = anthropicModels.find((m) => m.id === "claude-sonnet-4-6");
	const nativeOpus55 = anthropicModels.find((m) => m.id === "claude-opus-5-5");
	assert.ok(nativeOpus);
	assert.ok(nativeSonnet);
	assert.ok(nativeOpus55);
	const gatewayProvider = cloudflareAIGatewayProvider();
	const gatewayModels = gatewayProvider.getModels();
	const gatewaySonnet = gatewayModels.find((m) =>
		["claude-sonnet-4.6", "claude-sonnet-4-6"].includes(m.id),
	);
	const gatewayFable = gatewayModels.find((m) => m.id === "claude-fable-5-2");
	const gatewayFastBase =
		gatewayModels.find(({ id }) => id === "o3") ??
		gatewayModels.find(({ id }) => id === "o4-mini") ??
		gatewayModels.find(
			({ api, baseUrl }) => api === "openai-responses" && baseUrl.endsWith("/openai"),
		);
	assert.ok(gatewaySonnet);
	assert.ok(gatewayFable);
	assert.ok(gatewayFastBase, "native gateway catalog must include an OpenAI Responses model");
	const gatewayModel = (id: string): GatewayModelEntry =>
		gatewayModels.find((m) => m.id === id) ?? { ...gatewayFastBase, id };

	const astra = openaiProvider()
		.getModels()
		.find((m) => m.id === "gpt-6-astra");
	const codexAstra = openaiCodexProvider()
		.getModels()
		.find((m) => m.id === "gpt-6-astra");
	assert.ok(astra);
	assert.ok(codexAstra);
	const codexSol62 = { ...codexAstra, id: "gpt-6.2-sol" };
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
		gatewayModel,
		astra,
		codexAstra,
		rotatedCodexAstra: { ...codexAstra, provider: "chatgpt-rotate" },
		codexSol62,
		rotatedCodexSol62: { ...codexSol62, provider: "chatgpt-rotate" },
		rotatingSol: { ...astra, provider: "chatgpt-rotate", id: "gpt-6.1-sol" },
		googleApi: compat.googleGenerativeAIApi(),
		googleInteractions,
		googleProviderModels: () => googleProvider().getModels(),
	};
}

export type FastModeHarness = {
	agentDir: string;
	statePath: string;
	anthropicStatePath: string;
	xaiStatePath: string;
	googleStatePath: string;
	handlers: Record<string, DrivenHandler[]>;
	commands: Extension["commands"];
	providers: Map<string, StreamEntry>;
	flags: Map<string, boolean | string>;
	defaultSession: SessionManagerType;
	notices: string[];
	status: Map<string, string | undefined>;
	uiCtx: (model: unknown, sessionManager?: SessionManagerType) => FastModeUiCtx;
	cmd: (name: string, args: string, ctx: FastModeUiCtx) => Promise<void>;
	runHandlers: (event: string, ...args: unknown[]) => Promise<void>;
	requestPayload: (
		model: unknown,
		payload?: unknown,
		sessionManager?: SessionManagerType,
		hasUI?: boolean,
	) => Promise<unknown>;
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
		assert.ok(
			url !== undefined &&
				url.startsWith("https://gateway.ai.cloudflare.com/v1/acct-123/gw-456/anthropic"),
			`gateway endpoint placeholders must resolve for every request, got ${url ?? "undefined"}`,
		);
	}
}

export async function createFastModeHarness(): Promise<FastModeHarness> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-fast-mode-"));
	const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
	const previousParentSession = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	invalidateToggleState();

	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const defaultSession = SessionManager.inMemory(agentDir);
	const loaded = await loadFactory(agentDir, fastMode);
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
		loaded.runtime.appendEntry = (type, data) => {
			sessionManager.appendCustomEntry(type, data);
		};
		return {
			hasUI: true,
			isIdle: () => false,
			model,
			sessionManager,
			ui: {
				notify: (message: string) => {
					notices.push(message);
				},
				setStatus: (key: string, value: string | undefined) => {
					status.set(key, value);
				},
				theme: { fg: (color: string, text: string) => `${color}:${text}` },
			},
		};
	};

	const cmd = (name: string, args: string, ctx: FastModeUiCtx): Promise<void> =>
		commandFor(commands, name).handler(args, ctx);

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
		const registered = providers.get(provider);
		if (registered === undefined) {
			throw new Error(`no registered provider: ${provider}`);
		}
		const stream = registered.streamSimple(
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
			TEST_CONTEXT,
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
					if (typeof init.body === "string") {
						payload = requireRecord(JSON.parse(init.body), "captured payload");
					}
					return anthropicSseResponse(id);
				},
			},
		);
		for await (const _event of stream) {
			// Drain stream as the agent loop does.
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
		const stream = gatewayProvider.streamSimple(model, TEST_CONTEXT, {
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
				if (typeof init?.body === "string") {
					payload = requireRecord(JSON.parse(init.body), "captured payload");
				}
				throw new Error("payload captured");
			},
		});
		for await (const _event of stream) {
			// Drain the capture abort.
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
		const stream = api.streamSimple(model, TEST_CONTEXT, {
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
					payload = requireRecord(JSON.parse(body), "captured payload");
				}
				if (rejection !== undefined) {
					return new Response(`data: ${JSON.stringify({ type: "error", ...rejection })}\n\n`, {
						headers: { "Content-Type": "text/event-stream" },
					});
				}
				throw new Error("payload captured");
			},
		});
		for await (const _event of stream) {
			// Drain the capture abort.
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
		const stream = targetApi.streamSimple(model, TEST_CONTEXT, {
			apiKey: "test",
			maxRetries: 0,
			onPayload: (body: unknown) => requestPayload(model, body),
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				payload = requireRecord(await new Request(input, init).json(), "Google wire payload");
				throw new Error("payload captured");
			},
		});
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
			await runHandlers("session_shutdown", { reason: "quit" }, uiCtx(MODELS.gatewayOpus));
		} finally {
			invalidateToggleState();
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
		handlers,
		commands,
		providers,
		flags,
		defaultSession,
		notices,
		status,
		uiCtx,
		cmd,
		runHandlers,
		requestPayload,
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
