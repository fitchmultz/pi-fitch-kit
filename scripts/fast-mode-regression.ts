import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { mock, test } from "node:test";
import {
	fauxAssistantMessage,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Model,
} from "@earendil-works/pi-ai";

const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-fast-mode-"));
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_INTERCOM_PARENT_SESSION_ID;

// Keep one pass-through spy for the loaded extension's lifetime: Jiti may
// capture a builtin import, rather than follow later replacement functions.
const realWatch = fs.watch.bind(fs);
const openStateWatchers = new Set<fs.FSWatcher>();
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
const realReadFileSync = fs.readFileSync;
const realRenameSync = fs.renameSync.bind(fs);
const toggleFileReads = mock.method(fs, "readFileSync");
const toggleFileStats = mock.method(fs, "statSync");
const stateFileRenames: Array<{ from: string; to: string }> = [];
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

const { createStateWatcher, fastRates, restoreSessionOpenAIMode, SESSION_MODE_ENTRY } =
	await import("../extensions/fast-mode-policy.ts");
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	requireRecord,
	soleExtension,
} from "./test-harness.ts";
const {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	discoverAndLoadExtensions,
	SessionManager,
	SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
import type { ProviderConfig, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
const defaultSession = SessionManager.inMemory(agentDir);
const loaded = await discoverAndLoadExtensions(
	[join(import.meta.dirname, "../extensions/fast-mode.ts")],
	agentDir,
	agentDir,
);
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 1);

const extension = soleExtension(loaded);
const handlers = drivenHandlers(extension);
const commands = extension.commands;
/** The provider stream entry the wire capture drives. */
type StreamEntry = {
	api: string;
	streamSimple: NonNullable<ProviderConfig["streamSimple"]>;
};
const providers = new Map<string, StreamEntry>();
for (const { name, config } of loaded.runtime.pendingProviderRegistrations) {
	if (typeof config.api !== "string" || typeof config.streamSimple !== "function") {
		throw new Error(`incomplete provider registration: ${name}`);
	}
	providers.set(name, { api: config.api, streamSimple: config.streamSimple });
}
const flags = loaded.runtime.flagValues;

// The mandatory beta header can only survive pi-ai's last-write-wins client
// assembly via a fetch-time append, so Anthropic fast mode must be a scoped
// provider override, never a before_provider_headers write.
assert.equal(
	handlers.before_provider_headers,
	undefined,
	"the headers hook cannot preserve OAuth beta markers",
);
assert.deepEqual([...providers.keys()].sort(), ["anthropic", "cloudflare-ai-gateway"]);
for (const provider of providers.values()) {
	assert.equal(provider.api, "anthropic-messages");
	assert.equal(typeof provider.streamSimple, "function");
}
assert.equal(typeof handlerFor(handlers, "before_provider_request"), "function");
assert.deepEqual([...commands.keys()].sort(), [
	"anthropic-fast",
	"codex-fast",
	"fast",
	"google-tier",
	"ultrafast",
	"xai-fast",
]);
assert.equal(flags.get("fast"), false, "--fast must default off");
assert.equal(flags.get("ultrafast"), false, "--ultrafast must default off");
assert.match(
	extension.flags.get("fast")?.description ?? "",
	/shared OpenAI priority\/fast mode.*persists across sessions/,
);
assert.match(
	extension.flags.get("ultrafast")?.description ?? "",
	/shared Ultrafast requests.*persists across sessions/,
);

assert.deepEqual(
	fastRates({ input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }),
	{ input: 30, output: 150, cacheRead: 3, cacheWrite: 37.5 },
	"fast mode bills double, so reported rates must double",
);

const notices: string[] = [];
const status = new Map<string, string | undefined>();
const uiCtx = (model: unknown, sessionManager = defaultSession) => {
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

// Wire-level capture through real pi-ai serialization: the registered override
// streams against a fake fetch, proving what an actual request would carry.
// Gateway fixtures use the real placeholder baseUrl shape plus resolved env,
// because the override replaces the wrapper that would otherwise resolve it.
const GATEWAY_PLACEHOLDER_URL =
	"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/anthropic";
const GATEWAY_ENV = { CLOUDFLARE_ACCOUNT_ID: "acct-123", CLOUDFLARE_GATEWAY_ID: "gw-456" };
async function countToggleReads(
	request: () => Promise<FastRequestResult>,
): Promise<{ result: FastRequestResult; reads: number }> {
	const before = toggleFileReads.mock.callCount();
	const result = await request();
	return {
		result,
		reads: toggleFileReads.mock.calls
			.slice(before)
			.filter(({ arguments: [path] }) => path === join(agentDir, "anthropic-fast.json")).length,
	};
}

type FastRequestResult = {
	payload: Record<string, unknown> | undefined;
	beta: string[];
	message: AssistantMessage;
};

async function fastRequest(
	provider: string,
	id: string,
	beta = "pi-existing-beta",
	extraOptions: Record<string, unknown> = {},
	modelOverride?: Model<Api>,
): Promise<FastRequestResult> {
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
			fetch: async (input: unknown, init: { headers?: HeadersInit; body?: unknown } = {}) => {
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
	// A prebuilt client never reaches the wrapped fetch, which is the point of that case.
	if (extraOptions.client === undefined) {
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
	return { payload, beta: (headers.get("anthropic-beta") ?? "").split(","), message };
}

const anthropicOpusCtx = uiCtx({
	provider: "anthropic",
	id: "claude-opus-5",
	api: "anthropic-messages",
});
const { result: offOpus, reads: defaultOffReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5"),
);
assert.equal(
	defaultOffReads,
	1,
	"an eligible request reads the missing toggle once and defaults off",
);
assert.equal(offOpus.payload?.speed, undefined);
assert.deepEqual(offOpus.beta, ["pi-existing-beta"], "no fast beta while disabled");
const { reads: cachedOffReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5"),
);
assert.equal(cachedOffReads, 0, "unchanged missing toggle state stays cached");
{
	const { openAIMode } = await import("../extensions/fast-mode-policy.ts");
	const openaiStatePath = join(agentDir, "openai-codex-fast.json");
	const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "readFileSync");
	assert.ok(originalDescriptor);
	writeFileSync(openaiStatePath, JSON.stringify({ enabled: true, tier: "priority" }));
	Object.defineProperty(fs, "readFileSync", {
		configurable: true,
		enumerable: originalDescriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			if (path === openaiStatePath) {
				throw Object.assign(new Error("Too many open files"), { code: "EMFILE" });
			}
			const result: unknown = Reflect.apply(realReadFileSync, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	try {
		assert.equal(openAIMode(), "off", "a transient read failure falls back off without caching");
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
		assert.equal(openAIMode(), "priority", "EMFILE recovery observes the toggle immediately");
	} finally {
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
		rmSync(openaiStatePath, { force: true });
		assert.equal(openAIMode(), "off", "removing the toggle falls back off");
	}
}

const { anthropicProvider } = await import("@earendil-works/pi-ai/providers/anthropic");
const nativeOpus = anthropicProvider()
	.getModels()
	.find((model) => model.id === "claude-opus-4-8");
assert.ok(nativeOpus);
const nativeSonnet = anthropicProvider()
	.getModels()
	.find((model) => model.id === "claude-sonnet-4-6");
assert.ok(nativeSonnet);
const { cloudflareAIGatewayProvider } =
	await import("@earendil-works/pi-ai/providers/cloudflare-ai-gateway");
const gatewayProvider = cloudflareAIGatewayProvider();
const gatewaySonnet = gatewayProvider
	.getModels()
	.find((model) => ["claude-sonnet-4.6", "claude-sonnet-4-6"].includes(model.id));
assert.ok(gatewaySonnet);
const nativeOpus55 = anthropicProvider()
	.getModels()
	.find((model) => model.id === "claude-opus-5-5");
const gatewayFable = gatewayProvider.getModels().find((model) => model.id === "claude-fable-5-2");
assert.ok(nativeOpus55 && gatewayFable);
const effortModels: Model<Api>[] = [nativeOpus55, gatewayFable];
for (const enabled of [false, true]) {
	writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled }));
	// Hidden thinking changes presentation, not the effort requested by a Pi session.
	for (const model of effortModels) {
		for (const reasoning of ["medium", "xhigh"]) {
			const { payload } = await fastRequest(
				model.provider,
				model.id,
				"pi-existing-beta",
				{ reasoning, thinkingDisplay: "omitted" },
				model,
			);
			assert.ok(payload);
			if (process.env.PI_COMPAT_HOST === "fork") {
				assert.equal(requireRecord(payload.thinking, "thinking").display, "omitted");
			}
			// The host catalog decides whether effort is per-message or top-level.
			let config = payload.output_config;
			if (requireRecord(model.compat, "Claude compat").supportsMidConvoEffort === true) {
				assert.ok(Array.isArray(payload.messages));
				const marker = requireRecord(payload.messages.at(-1), "effort marker");
				assert.equal(marker.role, "system");
				config = marker.output_config;
			}
			assert.equal(
				requireRecord(config, "output_config").effort,
				reasoning,
				`${model.provider}/${model.id}, fast=${enabled}`,
			);
		}
	}
	for (const model of [nativeSonnet, gatewaySonnet]) {
		const { result, reads } = await countToggleReads(() =>
			fastRequest(
				model.provider,
				model.id,
				"pi-existing-beta",
				{},
				{ ...model, headers: { "anthropic-beta": "pi-existing-beta" } },
			),
		);
		console.log(
			JSON.stringify({ provider: model.provider, model: model.id, enabled, toggleReads: reads }),
		);
		assert.equal(reads, 0, "ineligible native Sonnet requests must not read the toggle");
		assert.equal(result.payload?.speed, undefined);
		assert.deepEqual(result.beta, ["pi-existing-beta"]);
	}
}
rmSync(join(agentDir, "anthropic-fast.json"));
const reasonedNoTools = await fastRequest(
	"anthropic",
	nativeOpus.id,
	"pi-existing-beta",
	{ reasoning: "high", toolChoice: "none" },
	nativeOpus,
);
assert.deepEqual(
	reasonedNoTools.payload?.thinking,
	{ type: "adaptive", display: "summarized" },
	"toolChoice must not suppress reasoning",
);
const ordinaryConfig = reasonedNoTools.payload.output_config;
assert.equal(
	typeof ordinaryConfig === "object" && ordinaryConfig !== null && "effort" in ordinaryConfig
		? ordinaryConfig.effort
		: undefined,
	"high",
);
assert.deepEqual(reasonedNoTools.payload.tool_choice, { type: "none" });

await commandFor(commands, "anthropic-fast").handler("on", anthropicOpusCtx);
assert.equal(
	requireRecord(
		JSON.parse(readFileSync(join(agentDir, "anthropic-fast.json"), "utf8")),
		"anthropic-fast state",
	).enabled,
	true,
);
assert.equal(notices.at(-1), "Anthropic fast mode ON");
{
	const tombstoneModel = { ...nativeOpus };
	// Pi model headers may carry null tombstones at runtime even though the catalog type is string-only.
	Reflect.set(tombstoneModel, "headers", { "Anthropic-Beta": null });
	const tombstoned = await fastRequest(
		"anthropic",
		"claude-opus-5",
		"pi-existing-beta",
		{},
		tombstoneModel,
	);
	assert.equal(
		tombstoned.payload?.speed,
		undefined,
		"an explicit case-insensitive anthropic-beta tombstone disables fast mode",
	);
	assert.equal(
		tombstoned.beta.includes("fast-mode-2026-02-01"),
		false,
		"a tombstoned beta header must not receive the fast beta marker",
	);
	const optionTombstoned = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		headers: { "anthropic-beta": null },
	});
	assert.equal(
		optionTombstoned.payload?.speed,
		undefined,
		"an options tombstone overrides a model anthropic-beta string and suppresses fast mode",
	);
	assert.equal(
		optionTombstoned.beta.includes("fast-mode-2026-02-01"),
		false,
		"an options tombstone must not receive the fast beta marker",
	);
	const optionOverridden = await fastRequest(
		"anthropic",
		"claude-opus-5",
		"pi-existing-beta",
		{ headers: { "Anthropic-Beta": "pi-existing-beta" } },
		tombstoneModel,
	);
	assert.equal(
		optionOverridden.payload?.speed,
		"fast",
		"a later options anthropic-beta string overrides a model null tombstone",
	);
	assert.ok(
		optionOverridden.beta.includes("fast-mode-2026-02-01"),
		"an overridden model tombstone must allow the fast beta marker",
	);
}
const fastReasoned = await fastRequest(
	"anthropic",
	nativeOpus.id,
	"pi-existing-beta",
	{ reasoning: "high", toolChoice: "none" },
	nativeOpus,
);
const ordinaryReasoned = reasonedNoTools.payload;
assert.deepEqual(
	fastReasoned.payload,
	Object.assign({}, ordinaryReasoned, { speed: "fast" }),
	"fast must preserve the ordinary native payload except speed",
);
const fastConfig = fastReasoned.payload.output_config;
assert.equal(
	typeof fastConfig === "object" && fastConfig !== null && "effort" in fastConfig
		? fastConfig.effort
		: undefined,
	"high",
);
assert.deepEqual(fastReasoned.payload.tool_choice, { type: "none" });
// Direct route and gateway route get identical fast treatment.
// Unchanged shared toggle files reuse their cached snapshot.
for (const provider of ["anthropic", "cloudflare-ai-gateway"]) {
	for (const id of ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"]) {
		const { result: fast, reads } = await countToggleReads(() => fastRequest(provider, id));
		assert.equal(reads, 0, "unchanged toggle state must stay cached across requests");
		assert.equal(fast.payload?.speed, "fast", `${provider}/${id} must request fast mode`);
		assert.deepEqual(
			fast.beta,
			["pi-existing-beta", "fast-mode-2026-02-01"],
			`${provider}/${id} must append the beta without dropping Pi's own markers`,
		);
	}
}
writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: true }));
const { result: reloadedFast, reads: reloadedReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5"),
);
assert.equal(reloadedReads, 1, "external toggle edit reloads one current snapshot");
assert.equal(reloadedFast.payload?.speed, "fast");
const { reads: recachedReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5"),
);
assert.equal(recachedReads, 0, "unchanged toggle snapshot stays cached after reload");
const preBeta = await fastRequest(
	"anthropic",
	"claude-opus-5",
	"pi-existing-beta,fast-mode-2026-02-01",
);
assert.deepEqual(preBeta.beta, ["pi-existing-beta", "fast-mode-2026-02-01"], "no duplicate beta");
const { result: unsupported, reads: unsupportedReads } = await countToggleReads(() =>
	fastRequest("cloudflare-ai-gateway", "claude-fable-5"),
);
assert.equal(unsupportedReads, 0, "ineligible gateway requests must not read the toggle");
assert.equal(unsupported.payload?.speed, undefined);
assert.deepEqual(
	unsupported.beta,
	["pi-existing-beta"],
	"no fast beta on models fast mode ignores",
);

await test("shared options alone preserve streamSimple defaults; full-only options keep native control", async () => {
	for (const options of [
		{ toolChoice: "auto" },
		{ toolChoice: "none" },
		{ thinkingDisplay: "omitted" },
	]) {
		const simple = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", options);
		assert.deepEqual(simple.payload?.thinking, { type: "disabled" });
		if (options.toolChoice !== undefined) {
			assert.deepEqual(simple.payload.tool_choice, { type: options.toolChoice });
		}
		assert.equal(simple.payload.speed, "fast");
		assert.ok(simple.beta.includes("fast-mode-2026-02-01"));
	}
	const full = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		thinkingEnabled: true,
		thinkingBudgetTokens: 1024,
	});
	assert.equal(requireRecord(full.payload?.thinking, "thinking").type, "enabled");
});

await test("custom Anthropic models on another wire API stay on that API at standard speed", async () => {
	const model = { ...nativeOpus, api: "openai-completions" };
	await handlerFor(handlers, "model_select")({}, uiCtx(model));
	assert.equal(status.get("anthropic-fast"), undefined);
	const result = await fastRequest(model.provider, model.id, "pi-existing-beta", {}, model);
	assert.equal(result.payload?.speed, undefined);
	assert.equal(result.beta.includes("fast-mode-2026-02-01"), false);
	assert.equal(result.payload?.model, model.id);
});

// The selected Pi host owns this SDK; it need not be hoisted into the kit.
const apiRequire = createRequire(import.meta.resolve("@earendil-works/pi-ai/compat"));
/** The host-selected Anthropic SDK constructor surface this regression uses. */
type AnthropicCtor = new (options: {
	apiKey: string;
	fetch: (input: unknown, init: { body?: unknown } | undefined) => Promise<never>;
}) => unknown;
const isAnthropicCtor = (module: unknown): module is { default: AnthropicCtor } =>
	typeof module === "object" &&
	module !== null &&
	"default" in module &&
	typeof module.default === "function";
const anthropicModule: unknown = await import(
	pathToFileURL(apiRequire.resolve("@anthropic-ai/sdk")).href
);
if (!isAnthropicCtor(anthropicModule)) {
	throw new Error("host Anthropic SDK did not expose a constructor");
}
const { default: Anthropic } = anthropicModule;
let clientPayload: Record<string, unknown> | undefined;
const { result: prebuilt, reads: clientReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		client: new Anthropic({
			apiKey: "test",
			fetch: async (_input: unknown, init: { body?: unknown } | undefined) => {
				const raw = init?.body;
				if (typeof raw === "string") {
					const parsed: unknown = JSON.parse(raw);
					clientPayload = requireRecord(parsed, "client payload");
				}
				throw new Error("prebuilt client used");
			},
		}),
	}),
);
assert.equal(clientReads, 0, "a supplied client must not read the toggle");
assert.equal(prebuilt.payload, undefined, "a prebuilt client bypasses the wrapped fetch");
assert.ok(clientPayload, "the supplied client must actually receive the request");
assert.equal(
	clientPayload.speed,
	undefined,
	"never request fast mode when the beta header cannot be attached",
);

await commandFor(commands, "anthropic-fast").handler("off", anthropicOpusCtx);
assert.equal(notices.at(-1), "Anthropic fast mode OFF");
const { result: freshOff, reads: freshOffReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5"),
);
assert.equal(
	freshOffReads,
	1,
	"the next eligible request must read current off state, not cache on",
);
assert.equal(freshOff.payload?.speed, undefined);
assert.deepEqual(freshOff.beta, ["pi-existing-beta"]);

// A toggle changed by the caller's payload hook only affects the next request.
writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: true }));
const { result: snapshot, reads: snapshotReads } = await countToggleReads(() =>
	fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		onPayload: () => {
			writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: false }));
		},
	}),
);
assert.equal(snapshotReads, 1);
assert.equal(snapshot.payload?.speed, "fast");
assert.deepEqual(snapshot.beta, ["pi-existing-beta", "fast-mode-2026-02-01"]);
assert.equal((await fastRequest("anthropic", "claude-opus-5")).payload?.speed, undefined);

const gatewayFastBase =
	gatewayProvider.getModels().find(({ id }) => id === "o3") ??
	gatewayProvider.getModels().find(({ id }) => id === "o4-mini") ??
	gatewayProvider
		.getModels()
		.find(({ api, baseUrl }) => api === "openai-responses" && baseUrl.endsWith("/openai"));
assert.ok(gatewayFastBase, "the native gateway catalog must include an OpenAI Responses model");
const supportedGatewayIds = ["o3", "o3-2025-04-16", "o4-mini", "o4-mini-2025-04-16"];
const unsupportedGatewayIds = [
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
// Aliases use the native catalog when present. Snapshot/negative IDs (and aliases
// temporarily dropped by models.dev) exercise custom models rather than invented
// catalog entries. No request leaves the fake fetch boundary.
const gatewayModel = (id: string) =>
	gatewayProvider.getModels().find((model) => model.id === id) ?? { ...gatewayFastBase, id };
async function gatewayPriorityRequest(id: string) {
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
	assert.equal(payload.model, id);
	return payload;
}

// OpenAI priority mode is provider-gated payload injection via the stock hook.
const requestPayload = async (
	model: unknown,
	payload: unknown = { model: "m" },
	sessionManager = defaultSession,
	hasUI = true,
) => {
	let current = payload;
	let changed = false;
	for (const handler of handlers.before_provider_request ?? []) {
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
const MODELS = {
	openai: { provider: "openai", id: "gpt-5.6-sol", api: "openai-responses" },
	codex: { provider: "openai-codex", id: "gpt-5.6-sol", api: "openai-codex-responses" },
	xai: { provider: "xai", id: "grok-4.6", api: "openai-completions" },
	gatewayGpt: { provider: "cloudflare-ai-gateway", id: "gpt-5.6-sol", api: "openai-responses" },
	gatewayGrok: { provider: "cloudflare-ai-gateway", id: "grok-4.6", api: "openai-responses" },
	anthropicOpus: { provider: "anthropic", id: "claude-opus-5", api: "anthropic-messages" },
	copilotOpus: { provider: "github-copilot", id: "claude-opus-5", api: "anthropic-messages" },
} as const;
for (const model of Object.values(MODELS)) {
	assert.equal(await requestPayload(model), undefined, "all payloads pass through while off");
}
await commandFor(commands, "codex-fast").handler("on", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "OpenAI priority requests ON");
for (const model of [MODELS.openai, MODELS.codex, MODELS.gatewayGpt]) {
	const fast = requireRecord(await requestPayload(model), "captured payload");
	assert.equal(
		fast.service_tier,
		"priority",
		`${model.provider}/${model.id} must request priority`,
	);
	assert.equal(fast.model, "m", "payload fields must survive");
}
assert.equal(
	await requestPayload(MODELS.anthropicOpus),
	undefined,
	"codex toggle must not touch Anthropic requests",
);
assert.equal(
	await requestPayload(MODELS.xai),
	undefined,
	"codex toggle must not touch xAI requests",
);
assert.equal(
	await requestPayload(MODELS.gatewayGrok),
	undefined,
	"codex toggle must not touch gateway Grok",
);
assert.equal(
	await requestPayload({
		provider: "cloudflare-ai-gateway",
		id: "workers-ai/@cf/openai/gpt-oss-120b",
		api: "openai-completions",
	}),
	undefined,
	"codex toggle must not touch namespaced workers-ai ids",
);
// The loaded hook, real gateway/Responses serializer, and footer must agree.
for (const enabled of [false, true]) {
	await commandFor(commands, "codex-fast").handler(enabled ? "on" : "off", uiCtx(MODELS.openai));
	for (const id of [...supportedGatewayIds, ...unsupportedGatewayIds]) {
		const priority = enabled && supportedGatewayIds.includes(id);
		const payload = await gatewayPriorityRequest(id);
		await handlerFor(handlers, "model_select")({}, uiCtx(gatewayModel(id)));
		assert.deepEqual(
			{ tier: payload.service_tier, footer: status.get("codex-fast") },
			{
				tier: priority ? "priority" : undefined,
				footer: priority ? "accent:priority enabled" : undefined,
			},
			`${id}, enabled=${enabled}`,
		);
		assert.equal(status.get("xai-fast"), undefined);
		assert.equal(status.get("anthropic-fast"), undefined);
	}
}
// Preserve the existing direct-provider gate, including models not enabled above.
for (const provider of ["openai", "openai-codex"]) {
	for (const id of ["o1", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini"]) {
		const model = {
			provider,
			id,
			api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
		};
		const payload = requireRecord(await requestPayload(model), "captured payload");
		assert.equal(payload.service_tier, "priority", `${provider}/${id} retains direct behavior`);
		await handlerFor(handlers, "model_select")({}, uiCtx(model));
		assert.equal(status.get("codex-fast"), "accent:priority enabled");
	}
}
for (const route of [MODELS.openai, MODELS.codex, MODELS.gatewayGpt]) {
	const model = { ...route, api: "anthropic-messages" };
	assert.equal(await requestPayload(model), undefined);
	await handlerFor(handlers, "model_select")({}, uiCtx(model));
	assert.equal(status.get("codex-fast"), undefined);
}
for (const payload of [null, [], "raw"]) {
	assert.equal(
		await requestPayload(MODELS.openai, payload),
		undefined,
		"non-object payloads pass through",
	);
}
await commandFor(commands, "codex-fast").handler("off", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "OpenAI priority requests OFF");
await commandFor(commands, "fast").handler("", uiCtx(MODELS.openai));
assert.equal(
	notices.at(-1),
	"OpenAI priority requests ON",
	"/fast with no verb must retain toggle behavior",
);
await commandFor(commands, "fast").handler("off", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "OpenAI priority requests OFF");

await commandFor(commands, "xai-fast").handler("on", uiCtx(MODELS.xai));
assert.equal(notices.at(-1), "xAI fast mode ON");
const xaiFast = requireRecord(await requestPayload(MODELS.xai), "captured payload");
assert.equal(xaiFast.service_tier, "priority", "xai must request priority");
assert.equal(xaiFast.model, "m", "payload fields must survive");
const gatewayGrokFast = requireRecord(await requestPayload(MODELS.gatewayGrok), "captured payload");
assert.equal(gatewayGrokFast.service_tier, "priority", "gateway grok must request priority");
for (const route of [MODELS.xai, MODELS.gatewayGrok]) {
	const model = { ...route, api: "google-generative-ai" };
	assert.equal(await requestPayload(model), undefined);
	await handlerFor(handlers, "model_select")({}, uiCtx(model));
	assert.equal(status.get("xai-fast"), undefined);
}
assert.equal(
	await requestPayload(MODELS.openai),
	undefined,
	"xai toggle must not touch OpenAI requests",
);
assert.equal(
	await requestPayload(MODELS.gatewayGpt),
	undefined,
	"xai toggle must not touch gateway GPT",
);
for (const id of supportedGatewayIds) {
	assert.equal(
		(await gatewayPriorityRequest(id)).service_tier,
		undefined,
		"xai toggle must not touch gateway o-series",
	);
	await handlerFor(handlers, "model_select")({}, uiCtx(gatewayModel(id)));
	assert.equal(status.get("codex-fast"), undefined);
	assert.equal(status.get("xai-fast"), undefined);
}
await commandFor(commands, "xai-fast").handler("off", uiCtx(MODELS.xai));

// Command verbs: toggle flips, status reports, invalid warns without a write.
await commandFor(commands, "codex-fast").handler("toggle", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "OpenAI priority requests ON");
await commandFor(commands, "codex-fast").handler("toggle", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "OpenAI priority requests OFF");
await commandFor(commands, "codex-fast").handler("status", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "OpenAI shared: off; session: inherit; effective: off.");
const codexState = readFileSync(join(agentDir, "openai-codex-fast.json"), "utf8");
await commandFor(commands, "codex-fast").handler("bogus", uiCtx(MODELS.openai));
assert.equal(notices.at(-1), "Usage: /codex-fast [on|off|toggle|status|ultrafast]");
assert.equal(readFileSync(join(agentDir, "openai-codex-fast.json"), "utf8"), codexState);

// A failed real file write is not an adopted memory-only toggle. The provider and
// status continue to read the file (including the existing off fallback on errors).
const statePath = join(agentDir, "openai-codex-fast.json");
renameSync(statePath, `${statePath}.saved`);
mkdirSync(statePath);
try {
	await assert.rejects(
		commandFor(commands, "codex-fast").handler("on", uiCtx(MODELS.openai)),
		/EISDIR/,
	);
	assert.equal(await requestPayload(MODELS.openai), undefined);
} finally {
	rmSync(statePath, { recursive: true });
	renameSync(`${statePath}.saved`, statePath);
}

// Footer: request policy only while enabled on an eligible model family, cleared while
// off and on models fast mode ignores, including non-overridden Opus proxies.
const statWatchers = () =>
	process.getActiveResourcesInfo().filter((resource) => resource === "StatWatcher").length;
const watcherBaseline = statWatchers();
const runHandlers = async (event: string, ...args: unknown[]): Promise<void> => {
	for (const handler of handlers[event] ?? []) {
		await handler(...args);
	}
};

const { openaiProvider } = await import("@earendil-works/pi-ai/providers/openai");
const { openaiCodexProvider } = await import("@earendil-works/pi-ai/providers/openai-codex");
const { openAIResponsesApi, openAICodexResponsesApi, openAICompletionsApi } =
	await import("@earendil-works/pi-ai/compat");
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

async function openaiWireRequest(
	model: Model<Api>,
	selectedModel = model,
	sessionManager = defaultSession,
	rejection?: { code: string; message: string },
) {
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
}

const rotatingSol = { ...astra, provider: "chatgpt-rotate", id: "gpt-6.1-sol" };
for (const enabled of [false, true]) {
	await commandFor(commands, "codex-fast").handler(enabled ? "on" : "off", uiCtx(rotatingSol));
	// The rotation provider delegates to native OpenAI while the session keeps its own provider ID.
	const payload = await openaiWireRequest({ ...rotatingSol, provider: "openai" }, rotatingSol);
	assert.equal(payload.service_tier, enabled ? "priority" : undefined);
	assert.equal(payload.model, "gpt-6.1-sol");
	assert.equal(status.get("codex-fast"), enabled ? "accent:priority enabled" : undefined);
}

// One mode in the existing file: legacy ON stays priority; explicit Ultrafast
// reaches real Responses/Codex serialization without adding a provider override.
writeFileSync(statePath, JSON.stringify({ enabled: true }));
assert.equal((await openaiWireRequest(astra)).service_tier, "priority");
const legacyState = readFileSync(statePath, "utf8");
await commandFor(commands, "codex-fast").handler("ultrafast", uiCtx(MODELS.openai));
assert.equal(
	readFileSync(statePath, "utf8"),
	legacyState,
	"unsupported activation must preserve the selected mode",
);
assert.match(notices.at(-1) ?? "", /No mode was changed/);
await commandFor(commands, "codex-fast").handler("ultrafast", uiCtx(astra));
assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { enabled: true, tier: "ultrafast" });
assert.match(notices.at(-1) ?? "", /6x API\/credit price; 8x Codex included usage/);
assert.match(
	notices.at(-1) ?? "",
	/gpt-6\.2-astra\/gpt-6\.2-sol: 3x API\/credit price.*Pro \$200 for gpt-6\.2-sol/,
);
const selectedUltraState = readFileSync(statePath, "utf8");
await commandFor(commands, "codex-fast").handler("", uiCtx(astra));
assert.equal(
	readFileSync(statePath, "utf8"),
	selectedUltraState,
	"blank /codex-fast remains a status query",
);
const nativeUltrafast = [
	astra,
	{ ...astra, baseUrl: "https://us.api.openai.com/v1/" },
	{ ...astra, id: "gpt-6.2-astra" },
	{ ...astra, id: "gpt-6.2-sol" },
	{ ...astra, id: "gpt-6.2-sol", baseUrl: "https://us.api.openai.com/v1/" },
	{ ...astra, id: "gpt-6.1-sol" },
	{ ...astra, id: "gpt-6.1-sol", baseUrl: "https://eu.api.openai.com/v1" },
];
for (const { model, selected } of [
	...nativeUltrafast.map((native) => ({ model: native, selected: native })),
	{ model: { ...rotatingSol, provider: "openai" }, selected: rotatingSol },
	{ model: codexSol62, selected: rotatedCodexSol62 },
]) {
	const payload = await openaiWireRequest(model, selected);
	assert.equal(payload.service_tier, "ultrafast");
	assert.equal(payload.model, model.id);
	await runHandlers("model_select", {}, uiCtx(selected));
	assert.equal(status.get("codex-fast"), "accent:ultrafast requested");
}
for (const model of [
	{ ...astra, id: "gpt-5.6-sol" },
	{ ...astra, id: "gpt-6-astra-extra" },
	{ ...astra, id: "gpt-6.2-astra-extra" },
	{ ...astra, id: "gpt-6.2-sol-extra" },
	{ ...astra, id: "gpt-6.3-astra" },
	{ ...rotatingSol, id: "gpt-6.3-astra" },
	{ ...codexAstra, id: "gpt-6.3-astra" },
	{ ...astra, api: "openai-completions" as const },
	{ ...astra, provider: "cloudflare-ai-gateway" },
	{ ...astra, id: "gpt-6.2-sol", provider: "cloudflare-ai-gateway" },
	{ ...astra, provider: "opencode" },
	codexAstra,
	codexSol62,
	{ ...rotatingSol, baseUrl: "https://proxy.invalid/v1" },
	{ ...astra, baseUrl: "https://eu.api.openai.com/v1" },
	{ ...astra, baseUrl: "https://proxy.invalid/v1" },
]) {
	assert.equal(
		(await openaiWireRequest(model)).service_tier,
		undefined,
		"unsupported routes must not fall back to priority",
	);
	await runHandlers("model_select", {}, uiCtx(model));
	assert.equal(status.get("codex-fast"), undefined, "ineligible routes clear the Ultrafast footer");
}
await commandFor(commands, "ultrafast").handler("on", uiCtx(codexAstra));
assert.match(notices.at(-1) ?? "", /No mode was changed/);
assert.equal(readFileSync(statePath, "utf8"), selectedUltraState);

const rotationStatus = () =>
	commandFor(commands, "ultrafast").handler("status", uiCtx(rotatingSol));
const rotationReply = (type: string, service_tier?: string) =>
	runHandlers(
		"provider_stream_event",
		{
			provider: rotatingSol.provider,
			api: rotatingSol.api,
			model: rotatingSol.id,
			data: { type, response: { service_tier } },
		},
		uiCtx(rotatingSol),
	);
const rotationMessage = {
	...fauxAssistantMessage("reply"),
	model: rotatingSol.id,
	provider: rotatingSol.provider,
	api: rotatingSol.api,
};
const rotationPayload = { model: rotatingSol.id };
await requestPayload(rotatingSol, rotationPayload);
await rotationReply("response.created", "ultrafast");
await rotationStatus();
assert.match(notices.at(-1) ?? "", /No reply observed/);
for (const [tier, summary] of [
	["default", /Last reply: OpenAI reported Standard/],
	["ultrafast", /Last reply: OpenAI confirmed Ultrafast/],
	[undefined, /Last reply: OpenAI did not confirm Ultrafast/],
] as const) {
	await requestPayload(rotatingSol, rotationPayload);
	await rotationReply("response.completed", tier);
	await runHandlers("message_end", { message: rotationMessage }, uiCtx(rotatingSol));
	await rotationStatus();
	assert.match(notices.at(-1) ?? "", summary);
	assert.equal(
		status.get("codex-fast"),
		"accent:ultrafast requested",
		"footer only reports the request",
	);
}
await test("cache warming and unmatched terminal events cannot replace the last reply or arm a pause", async () => {
	const ctx = uiCtx(rotatingSol);
	const rejected = {
		...rotationMessage,
		stopReason: "error",
		errorMessage: "service_tier_not_allowed",
	};
	const terminal = {
		model: rotatingSol.id,
		provider: rotatingSol.provider,
		api: rotatingSol.api,
		data: { type: "response.completed", response: { service_tier: "default" } },
	};
	await requestPayload(rotatingSol, rotationPayload);
	await rotationReply("response.completed", "ultrafast");
	for (const kind of ["event", "payload", "idle"]) {
		const replay = { ...ctx, isIdle: () => kind === "idle" };
		const marker = kind === "event" ? { cacheWarm: true } : {};
		const payloadFlags = kind === "payload" ? { cacheWarm: true } : {};
		await runHandlers(
			"before_provider_request",
			{ ...marker, payload: { ...rotationPayload, ...payloadFlags } },
			replay,
		);
		await runHandlers(
			"provider_stream_event",
			{ ...terminal, ...marker, data: { ...terminal.data, ...payloadFlags } },
			replay,
		);
	}
	await runHandlers("message_end", { message: rotationMessage }, ctx);
	await requestPayload(rotatingSol, rotationPayload);
	await rotationReply("response.completed", "default");
	await runHandlers("agent_end", {}, ctx);
	await runHandlers(
		"before_provider_request",
		{ payload: rotationPayload },
		{ ...ctx, isIdle: () => true },
	);
	await rotationReply("response.completed", "default");
	await runHandlers("message_end", { message: rejected }, ctx);
	await rotationStatus();
	assert.match(notices.at(-1) ?? "", /Last reply: OpenAI confirmed Ultrafast/);
});
await commandFor(commands, "ultrafast").handler("status", uiCtx(astra));
assert.match(notices.at(-1) ?? "", /No reply observed/);
await runHandlers("model_select", {}, uiCtx(MODELS.anthropicOpus));
assert.equal(status.get("codex-fast"), undefined);
await runHandlers("model_select", {}, uiCtx({ ...astra, id: "gpt-6.2-sol" }));
assert.equal(status.get("codex-fast"), "accent:ultrafast requested");
assert.equal(
	(await openaiWireRequest({ ...astra, id: "gpt-5.6-sol" }, astra)).service_tier,
	undefined,
	"serialized model must match, even when the selected model is Astra",
);
assert.equal(
	(await openaiWireRequest({ ...astra, id: "gpt-6.2-astra" }, astra)).service_tier,
	undefined,
	"serialized model must be the selected model, even when both are eligible",
);
assert.equal(
	(await openaiWireRequest({ ...astra, id: "gpt-6.2-sol" }, { ...astra, id: "gpt-6.2-astra" }))
		.service_tier,
	undefined,
	"serialized model must be the selected gpt-6.2 model, even when both are eligible",
);
for (const payload of [null, [], "raw", { model: "gpt-6-astra-extra" }]) {
	assert.equal(await requestPayload(astra, payload), undefined);
}
await commandFor(commands, "fast").handler("", uiCtx(astra));
assert.equal(notices.at(-1), "OpenAI ultrafast requests OFF");
assert.equal((await openaiWireRequest(astra)).service_tier, undefined);
await commandFor(commands, "fast").handler("", uiCtx(astra));
assert.equal(
	(await openaiWireRequest(astra)).service_tier,
	"priority",
	"/fast must never implicitly enable Ultrafast",
);
await commandFor(commands, "codex-fast").handler("ultrafast", uiCtx(astra));
await commandFor(commands, "codex-fast").handler("on", uiCtx(astra));
assert.equal(
	(await openaiWireRequest(astra)).service_tier,
	"priority",
	"on explicitly returns to priority",
);
for (const content of ['{"enabled":true,"tier":"unknown"}', "null", "{broken"]) {
	writeFileSync(statePath, content);
	assert.equal((await openaiWireRequest(astra)).service_tier, undefined);
	await commandFor(commands, "codex-fast").handler("status", uiCtx(astra));
	assert.equal(notices.at(-1), "OpenAI shared: off; session: inherit; effective: off.");
}

// Real native session storage owns overrides; shared commands never clear them.
// Existing persisted sessions are used because Pi defers a new session's first
// disk flush until it has an assistant message.
const sessionA = SessionManager.create(agentDir, join(agentDir, "sessions"));
sessionA.appendMessage({
	role: "assistant",
	content: [{ type: "text", text: "offline fixture" }],
	api: astra.api,
	provider: astra.provider,
	model: astra.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
});
const sessionB = SessionManager.inMemory(agentDir);
const localCommand = async (args: string, sessionManager = sessionA, model: unknown = astra) => {
	await commandFor(commands, "ultrafast").handler(args, uiCtx(model, sessionManager));
};
await commandFor(commands, "codex-fast").handler("on", uiCtx(astra));
const sharedPriority = readFileSync(statePath, "utf8");
await localCommand("on --session");
assert.equal(
	readFileSync(statePath, "utf8"),
	sharedPriority,
	"session activation must not write shared state",
);
assert.equal((await openaiWireRequest(astra, astra, sessionA)).service_tier, "ultrafast");
assert.equal(
	(await openaiWireRequest(astra, astra, sessionB)).service_tier,
	"priority",
	"another session keeps the shared tier",
);
assert.equal(status.get("codex-fast"), "accent:session ultrafast requested");
const tierNotice = notices.at(-1);
assert.ok(tierNotice !== undefined, "expected a tier status notice");
assert.match(tierNotice, /shared: priority; session: ultrafast; effective: ultrafast/);
const sessionFile = sessionA.getSessionFile();
assert.ok(sessionFile !== undefined && sessionFile !== "", "expected a session file");
const resumed = SessionManager.open(sessionFile);
assert.equal(
	(await openaiWireRequest(codexAstra, rotatedCodexAstra, resumed)).service_tier,
	"ultrafast",
	"same-ID resume restores the override",
);
const reloaded = await discoverAndLoadExtensions(
	[join(import.meta.dirname, "../extensions/fast-mode.ts")],
	agentDir,
	agentDir,
);
assert.deepEqual(reloaded.errors, []);
const reloadedHook = handlerFor(drivenHandlers(soleExtension(reloaded)), "before_provider_request");
assert.equal(
	requireRecord(
		await reloadedHook(
			{ type: "before_provider_request", payload: { model: astra.id } },
			uiCtx(astra, resumed),
		),
		"tier payload",
	).service_tier,
	"ultrafast",
	"a fresh factory reads persisted metadata",
);
const forked = SessionManager.forkFrom(sessionFile, agentDir, join(agentDir, "sessions"));
assert.notEqual(forked.getSessionId(), sessionA.getSessionId());
assert.equal(
	(await openaiWireRequest(astra, astra, forked)).service_tier,
	"priority",
	"copied fork entries do not copy the override",
);
assert.equal(
	sessionA.buildSessionContext().messages.length,
	1,
	"policy metadata stays out of model context",
);
const firstEntry = sessionA.getEntries()[0];
assert.ok(firstEntry);
sessionA.branch(firstEntry.id);
assert.equal(
	(await openaiWireRequest(astra, astra, sessionA)).service_tier,
	"ultrafast",
	"/tree cannot silently retier the same session",
);
await commandFor(commands, "fast").handler("off", uiCtx(astra, sessionA));
assert.equal(
	(await openaiWireRequest(astra, astra, sessionA)).service_tier,
	"ultrafast",
	"global off preserves explicit session on",
);
assert.equal((await openaiWireRequest(astra, astra, sessionB)).service_tier, undefined);
assert.match(notices.at(-1) ?? "", /shared: off; session: ultrafast; effective: ultrafast/);
await localCommand("off --session");
assert.equal(status.get("codex-fast"), "muted:session OpenAI tiers off");
for (const model of [MODELS.anthropicOpus, MODELS.xai]) {
	await runHandlers("model_select", {}, uiCtx(model, sessionA));
	assert.equal(
		status.get("codex-fast"),
		undefined,
		"local OpenAI off must not label other providers as off",
	);
}
await commandFor(commands, "ultrafast").handler("", uiCtx(astra));
assert.equal(
	(await openaiWireRequest(astra, astra, sessionA)).service_tier,
	undefined,
	"session off wins over shared Ultrafast",
);
assert.equal(
	(await openaiWireRequest(astra, astra, sessionB)).service_tier,
	"ultrafast",
	"blank /ultrafast changes shared mode",
);
await localCommand("status --session");
assert.match(notices.at(-1) ?? "", /shared: ultrafast; session: off; effective: off/);
await localCommand("reset --session", sessionA, MODELS.openai);
assert.equal(
	(await openaiWireRequest(astra, astra, sessionA)).service_tier,
	"ultrafast",
	"reset resumes the current shared tier even from an unsupported route",
);
await localCommand("--session");
assert.equal(
	(await openaiWireRequest(astra, astra, sessionA)).service_tier,
	undefined,
	"session toggle disables inherited Ultrafast",
);
await commandFor(commands, "codex-fast").handler("on", uiCtx(astra));
assert.equal(
	(await openaiWireRequest(astra, astra, sessionA)).service_tier,
	undefined,
	"session off also suppresses kit priority",
);
await localCommand("toggle --session");
assert.equal((await openaiWireRequest(astra, astra, sessionA)).service_tier, "ultrafast");
await localCommand("off --session", sessionA, rotatedCodexSol62);
await localCommand("on --session", sessionA, rotatedCodexSol62);
assert.equal(
	(await openaiWireRequest(codexSol62, rotatedCodexSol62, sessionA)).service_tier,
	"ultrafast",
	"session activation succeeds on gpt-6.2-sol",
);
await runHandlers("model_select", {}, uiCtx(codexSol62, sessionA));
assert.equal(status.get("codex-fast"), undefined);
await runHandlers("model_select", {}, uiCtx(rotatedCodexSol62, sessionA));
assert.equal(status.get("codex-fast"), "accent:session ultrafast requested");
const beforeInvalid = readFileSync(sessionFile, "utf8");
const beforeInvalidShared = readFileSync(statePath, "utf8");
for (const args of ["reset", "on off", "on --session --session", "on --unknown"]) {
	await localCommand(args);
	assert.match(notices.at(-1) ?? "", /^Usage:/);
}
await localCommand("on --session", sessionA, MODELS.openai);
assert.match(notices.at(-1) ?? "", /No mode was changed/);
assert.equal(
	readFileSync(sessionFile, "utf8"),
	beforeInvalid,
	"invalid activation cannot persist an override",
);
assert.equal(readFileSync(statePath, "utf8"), beforeInvalidShared);
await localCommand("reset --session");
await commandFor(commands, "ultrafast").handler("toggle", uiCtx(astra));
assert.equal(
	(await openaiWireRequest(astra)).service_tier,
	"ultrafast",
	"global toggle from priority selects Ultrafast",
);
await commandFor(commands, "ultrafast").handler("toggle", uiCtx(astra));
assert.equal((await openaiWireRequest(astra)).service_tier, undefined);

// An invalid launch blocks only interactive OpenAI input in the affected session.
await commandFor(commands, "codex-fast").handler("ultrafast", uiCtx(astra));
const ultraState = readFileSync(statePath, "utf8");
const restoredStartup = { reason: "startup", restoredFromWorkingSession: true };
const startupInput = handlerFor(handlers, "input");
flags.set("fast", true);
flags.set("ultrafast", true);
await runHandlers("session_start", { reason: "startup" }, uiCtx(astra));
assert.equal(readFileSync(statePath, "utf8"), ultraState);
assert.match(notices.at(-1) ?? "", /Use either --fast or --ultrafast, not both/);
assert.deepEqual(await startupInput({}, uiCtx(astra)), { action: "handled" });
assert.equal(
	await startupInput({ source: "extension" }, uiCtx(astra)),
	undefined,
	"startup recovery must not swallow intercom or extension-delivered input",
);
for (const model of [MODELS.anthropicOpus, MODELS.gatewayGrok, MODELS.xai]) {
	assert.equal(await startupInput({ source: "interactive" }, uiCtx(model)), undefined);
}
assert.deepEqual(await startupInput({}, uiCtx(MODELS.gatewayGpt)), { action: "handled" });

// Historical working sessions can contain both flags set to true. Neither a
// restore nor another SDK session may inherit or resolve this launch's error.
const subsequentStarts = [
	restoredStartup,
	{ reason: "new" },
	{ reason: "resume" },
	{ reason: "fork" },
	{ reason: "reload" },
];
for (const event of subsequentStarts) {
	const fresh = await discoverAndLoadExtensions(
		[join(import.meta.dirname, "../extensions/fast-mode.ts")],
		agentDir,
		agentDir,
	);
	assert.deepEqual(fresh.errors, []);
	for (const [name, value] of flags) {
		fresh.runtime.flagValues.set(name, value);
	}
	const freshExtension = soleExtension(fresh);
	const freshHandlers = drivenHandlers(freshExtension);
	const isReload = event.reason === "reload";
	const manager = isReload ? defaultSession : SessionManager.inMemory(agentDir);
	fresh.runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	if (isReload) {
		await runHandlers("session_shutdown", event, uiCtx(astra));
	}
	const freshInput = handlerFor(freshHandlers, "input");
	const ctx = uiCtx(astra, manager);
	await handlerFor(freshHandlers, "session_start")(event, ctx);
	assert.deepEqual(
		await freshInput({ source: "interactive" }, ctx),
		isReload ? { action: "handled" } : undefined,
	);
	assert.equal(
		await freshInput({ source: "interactive" }, uiCtx(MODELS.anthropicOpus, manager)),
		undefined,
	);
	assert.equal(readFileSync(statePath, "utf8"), ultraState);
	await commandFor(freshExtension.commands, "ultrafast").handler("off --session", ctx);
	assert.equal(await freshInput({}, ctx), undefined);
	assert.equal(
		await handlerFor(freshHandlers, "before_provider_request")(
			{ payload: { model: astra.id } },
			ctx,
		),
		undefined,
	);
	if (!isReload) {
		assert.deepEqual(await startupInput({}, uiCtx(astra)), { action: "handled" });
	}
	await handlerFor(freshHandlers, "session_shutdown")({ reason: "quit" }, ctx);
}
await commandFor(commands, "ultrafast").handler("reset --session", uiCtx(astra));
await commandFor(commands, "codex-fast").handler("off", uiCtx(astra));
flags.set("fast", false);
const offState = readFileSync(statePath, "utf8");
for (const model of [MODELS.openai, codexAstra]) {
	await runHandlers("session_start", { reason: "startup" }, uiCtx(model));
	assert.equal(readFileSync(statePath, "utf8"), offState);
	assert.deepEqual(await handlerFor(handlers, "input")({}, uiCtx(model)), {
		action: "handled",
	});
	await commandFor(commands, "codex-fast").handler("off", uiCtx(model));
}
await runHandlers("session_start", { reason: "startup" }, uiCtx(rotatedCodexSol62));
assert.equal(
	(await openaiWireRequest(codexSol62, rotatedCodexSol62)).service_tier,
	"ultrafast",
	"--ultrafast must select the explicit shared tier",
);
assert.equal(
	await handlerFor(handlers, "input")({ source: "interactive" }, uiCtx(rotatedCodexSol62)),
	undefined,
	"--ultrafast must allow interactive input on gpt-6.2-sol",
);
assert.match(
	notices.at(-1) ?? "",
	/6x API\/credit price; 8x Codex included usage/,
	"startup activation must show billing and entitlement",
);
for (const reason of ["reload", "resume"]) {
	await runHandlers("session_start", { reason }, uiCtx(astra));
	assert.match(
		notices.at(-1) ?? "",
		/6x API\/credit price; 8x Codex included usage/,
		`${reason} must announce restored Ultrafast policy`,
	);
}
await localCommand("off --session");
const noticeCount = notices.length;
await runHandlers("session_start", { reason: "startup" }, uiCtx(astra, sessionA));
assert.equal(
	notices.length,
	noticeCount + 1,
	"shared startup activation must warn even when this session is off",
);
assert.match(
	notices.at(-1) ?? "",
	/shared: ultrafast; session: off; effective: off.*6x API\/credit price/,
);
await localCommand("reset --session");
await commandFor(commands, "codex-fast").handler("off", uiCtx(astra));
for (const event of subsequentStarts) {
	await runHandlers("session_start", event, uiCtx(astra));
	assert.equal(
		(await openaiWireRequest(astra)).service_tier,
		undefined,
		`${event.reason} must not reapply --ultrafast`,
	);
}
// The restored model need not be the one that originally accepted --ultrafast.
await runHandlers("session_start", restoredStartup, uiCtx(codexAstra));
assert.equal(await handlerFor(handlers, "input")({}, uiCtx(codexAstra)), undefined);
flags.set("ultrafast", false);

const gatewayOpus = {
	provider: "cloudflare-ai-gateway",
	id: "claude-opus-5",
	api: "anthropic-messages",
};
flags.set("fast", true);
const fastStartupNotices = notices.length;
await runHandlers("session_start", { reason: "startup" }, uiCtx(gatewayOpus));
assert.equal(
	notices.length,
	fastStartupNotices + 1,
	"--fast cold startup must confirm shared priority mode",
);
assert.match(
	notices.at(-1) ?? "",
	/shared: priority; session: (?:inherit|off|ultrafast); effective: priority \(unavailable on this route\)/,
);
await runHandlers("session_start", { reason: "reload" }, uiCtx(gatewayOpus));
assert.equal(
	notices.length,
	fastStartupNotices + 1,
	"reload must not repeat the --fast startup notice",
);
await commandFor(commands, "codex-fast").handler("status", uiCtx(gatewayOpus));
assert.match(
	notices.at(-1) ?? "",
	/shared: priority; session: (?:inherit|off|ultrafast); effective: priority \(unavailable on this route\)/,
);
assert.equal(
	requireRecord(
		JSON.parse(readFileSync(join(agentDir, "openai-codex-fast.json"), "utf8")),
		"codex-fast state",
	).enabled,
	true,
	"--fast must enable shared OpenAI fast state",
);
await commandFor(commands, "codex-fast").handler("off", uiCtx(gatewayOpus));
for (const event of subsequentStarts) {
	await runHandlers("session_start", event, uiCtx(MODELS.openai));
	assert.equal(
		requireRecord(JSON.parse(readFileSync(statePath, "utf8")), "fast state").enabled,
		false,
		`${event.reason} must preserve explicit fast off despite --fast`,
	);
	assert.equal(
		await requestPayload(MODELS.openai),
		undefined,
		`${event.reason} must not restore priority requests`,
	);
	assert.equal(
		status.get("codex-fast"),
		undefined,
		`${event.reason} must leave the fast footer off`,
	);
}
flags.set("fast", false);

await test("only requests that inherit OpenAI policy read it, caching unchanged snapshots", async () => {
	const manager = SessionManager.inMemory(agentDir);
	const body = { model: astra.id };
	const reads = async (run: () => Promise<unknown>) => {
		const before = toggleFileReads.mock.callCount();
		await run();
		return toggleFileReads.mock.calls
			.slice(before)
			.filter(({ arguments: [path] }) => path === statePath).length;
	};
	const send = () => requestPayload(astra, body, manager);
	writeFileSync(statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	assert.equal(await reads(send), 1, "a changed shared snapshot is read once");
	assert.equal(await reads(send), 0, "an unchanged shared snapshot stays cached");
	assert.equal(await reads(() => requestPayload(MODELS.copilotOpus, body, manager)), 0);
	for (const mode of ["on", "off"]) {
		await localCommand(mode + " --session", manager);
		assert.equal(await reads(send), 0, mode);
	}
	assert.equal(await reads(() => localCommand("reset --session", manager)), 0);
	assert.equal(
		await reads(() => commandFor(commands, "codex-fast").handler("status", uiCtx(astra, manager))),
		0,
	);
	writeFileSync(statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
	assert.equal(await reads(send), 1, "an external edit reloads the shared snapshot");
	assert.equal(await reads(send), 0);
});

await test("delegated children ignore both shared OpenAI tiers but honor a session override", async (t) => {
	const child = SessionManager.inMemory(agentDir);
	const body = { model: rotatedCodexSol62.id };
	const owner = defaultSession.getSessionId();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	};
	t.mock.property(process, "env", env);
	try {
		for (const tier of ["priority", "ultrafast"]) {
			writeFileSync(statePath, JSON.stringify({ enabled: true, tier }));
			const before = toggleFileReads.mock.callCount();
			assert.equal(
				await requestPayload(rotatedCodexSol62, body, child, false),
				undefined,
				`a delegated child must not inherit shared ${tier}`,
			);
			assert.equal(
				toggleFileReads.mock.calls
					.slice(before)
					.some(({ arguments: [path] }) => path === statePath),
				false,
			);
		}
		await localCommand("on --session", child, rotatedCodexSol62);
		assert.equal(
			requireRecord(await requestPayload(rotatedCodexSol62, body, child, false), "child payload")
				.service_tier,
			"ultrafast",
		);
		await localCommand("reset --session", child, rotatedCodexSol62);
		assert.equal(await requestPayload(rotatedCodexSol62, body, child, false), undefined);
		delete env.PI_INTERCOM_ROOT_SESSION_ID;
		delete env.PI_INTERCOM_PARENT_SESSION_ID;
		const cli = SessionManager.inMemory(agentDir);
		const cliCtx = { ...uiCtx(rotatedCodexSol62, cli), hasUI: false };
		for (const [flag, tier] of [
			["fast", "priority"],
			["ultrafast", "ultrafast"],
		] as const) {
			writeFileSync(statePath, offState);
			flags.set(flag, true);
			await runHandlers("session_start", { reason: "startup" }, cliCtx);
			flags.set(flag, false);
			assert.equal(
				requireRecord(await requestPayload(rotatedCodexSol62, body, cli, false), "CLI payload")
					.service_tier,
				tier,
				`headless --${flag} must still work`,
			);
		}
	} finally {
		flags.set("fast", false);
		flags.set("ultrafast", false);
		writeFileSync(statePath, offState);
	}
});

await test("Codex errors pause only the kit tier actually sent, until a mode change", async () => {
	const manager = SessionManager.inMemory(agentDir);
	const code = "service_tier_not_allowed";
	const reject = (mode: string) => ({
		code,
		message: `${mode} mode isn't available for the selected model in your workspace. Choose Standard speed or another model.`,
	});
	const command = commandFor(commands, "codex-fast").handler;
	const send = (model: Model<Api>, rejection?: { code: string; message: string }) =>
		openaiWireRequest(model, model, manager, rejection);
	try {
		await command("on", uiCtx(codexSol62, manager));
		assert.equal(
			(await send(codexSol62, { code: "other_error", message: "Other error" })).service_tier,
			"priority",
		);
		assert.equal((await send(codexSol62, reject("Fast"))).service_tier, "priority");
		assert.equal((await send(codexSol62)).service_tier, undefined, "priority must not repeat");
		assert.equal(status.get("codex-fast"), "muted:OpenAI priority paused");
		assert.match(notices.at(-1) ?? "", /rejected priority.*this branch/);
		await command("status", uiCtx(codexSol62, manager));
		assert.match(
			notices.at(-1) ?? "",
			/shared: priority; session: inherit; effective: off.*priority rejected/,
		);
		assert.equal((await send(codexSol62)).service_tier, undefined, "status must not reset");
		assert.equal((await send(codexAstra)).service_tier, "priority", "other model is unaffected");
		assert.equal(
			(await send(rotatedCodexSol62)).service_tier,
			"priority",
			"other provider is unaffected",
		);
		await command("on", uiCtx(codexSol62, manager));
		assert.equal((await send(codexSol62)).service_tier, "priority", "explicit on lets me retry");

		await localCommand("on --session", manager, rotatedCodexSol62);
		assert.equal((await send(rotatedCodexSol62, reject("Ultrafast"))).service_tier, "ultrafast");
		assert.equal(
			(await send(rotatedCodexSol62)).service_tier,
			undefined,
			"rejected local Ultrafast must not fall back to shared priority",
		);
		assert.equal(status.get("codex-fast"), "muted:OpenAI ultrafast paused");
		await localCommand("on --session", manager, rotatedCodexSol62);
		assert.equal(
			(await send(rotatedCodexSol62)).service_tier,
			"ultrafast",
			"local on lets me retry",
		);
		assert.equal(
			(await send(rotatedCodexSol62, { code, message: code })).service_tier,
			"ultrafast",
		);
		assert.equal((await send(rotatedCodexSol62)).service_tier, undefined);
	} finally {
		writeFileSync(statePath, offState);
	}
});

await test("a successful Fitch fallback pauses its tier durably on the active branch", async () => {
	const model = rotatedCodexSol62;
	const manager = SessionManager.create(agentDir, join(agentDir, "sessions"));
	const ctx = uiCtx(model, manager);
	const success = {
		...fauxAssistantMessage("Completed at Standard"),
		provider: model.provider,
		model: model.id,
		api: model.api,
	};
	manager.appendMessage(success);
	assert.equal(success.stopReason, "stop");
	const countsBefore = manager.buildSessionContext().messages.length;
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	try {
		await commandFor(commands, "codex-fast").handler("ultrafast", ctx);
		const beforePause = manager.getLeafId();
		assert.ok(beforePause !== null);
		for (const rejectedTier of ["priority", "ultrafast"]) {
			assert.equal(
				(await openaiWireRequest(model, model, manager)).service_tier,
				"ultrafast",
				"a diagnostic about another tier must not pause the one sent",
			);
			await runHandlers(
				"message_end",
				{
					message: {
						...success,
						diagnostics: [
							{
								type: "service_tier_fallback",
								error: { code: "service_tier_not_allowed", message: "Tier not allowed" },
								details: { rejectedTier },
							},
						],
					},
				},
				ctx,
			);
		}
		assert.equal(
			(await openaiWireRequest(model, model, manager)).service_tier,
			undefined,
			"a successful fallback must omit the rejected tier on the next turn",
		);
		assert.equal(
			manager.buildSessionContext().messages.length,
			countsBefore,
			"pauses stay out of model context",
		);
		manager.appendMessage(success);
		const pausedLeaf = manager.getLeafId();
		assert.ok(pausedLeaf !== null);
		await runHandlers("session_shutdown", { reason: "reload" }, ctx);

		const reloadLoad = await discoverAndLoadExtensions(
			[join(import.meta.dirname, "../extensions/fast-mode.ts")],
			agentDir,
			agentDir,
		);
		assert.deepEqual(reloadLoad.errors, []);
		const reopened = SessionManager.open(path);
		const reopenedCtx = uiCtx(model, reopened);
		reloadLoad.runtime.appendEntry = (type, data) => {
			reopened.appendCustomEntry(type, data);
		};
		const reloadHandlers = drivenHandlers(soleExtension(reloadLoad));
		const reloadRequest = () =>
			handlerFor(reloadHandlers, "before_provider_request")(
				{ payload: { model: model.id } },
				reopenedCtx,
			);
		await handlerFor(reloadHandlers, "session_start")({ reason: "reload" }, reopenedCtx);
		try {
			assert.equal(await reloadRequest(), undefined, "reload restores the on-disk pause");
			reopened.branch(beforePause);
			await handlerFor(reloadHandlers, "session_tree")({}, reopenedCtx);
			assert.equal(
				requireRecord(await reloadRequest(), "branch payload").service_tier,
				"ultrafast",
			);
			reopened.branch(pausedLeaf);
			await handlerFor(reloadHandlers, "session_tree")({}, reopenedCtx);
			assert.equal(
				await reloadRequest(),
				undefined,
				"returning to the paused branch restores the pause",
			);

			const fork = SessionManager.forkFrom(path, agentDir, join(agentDir, "sessions"));
			assert.equal(
				(await openaiWireRequest(model, model, fork)).service_tier,
				"ultrafast",
				"a new session made by forking the paused branch must not inherit its pause",
			);
			const reloadCommands = soleExtension(reloadLoad).commands;
			await commandFor(reloadCommands, "codex-fast").handler("ultrafast", reopenedCtx);
			assert.equal(
				requireRecord(await reloadRequest(), "cleared payload").service_tier,
				"ultrafast",
			);
		} finally {
			await handlerFor(reloadHandlers, "session_shutdown")({ reason: "quit" }, reopenedCtx);
		}
		const resumedAfterClear = SessionManager.open(path);
		await runHandlers("session_start", { reason: "resume" }, uiCtx(model, resumedAfterClear));
		assert.equal(
			(await openaiWireRequest(model, model, resumedAfterClear)).service_tier,
			"ultrafast",
			"the clear entry survives resume",
		);
	} finally {
		writeFileSync(statePath, offState);
	}
});

await test("compaction_trigger payloads skip tier injection without clobbering pending rejection tracking", async () => {
	const manager = SessionManager.inMemory(agentDir);
	const model = rotatedCodexSol62;
	const ctx = uiCtx(model, manager);
	const compactionPayload = {
		model: model.id,
		input: [{ role: "user", content: "earlier turn" }, { type: "compaction_trigger" }],
	};
	const normalPayload = {
		model: model.id,
		input: [{ role: "user", content: "normal turn" }],
	};
	const rejectedMessage = {
		...fauxAssistantMessage(""),
		provider: model.provider,
		model: model.id,
		api: model.api,
		stopReason: "error" as const,
		errorMessage: "service_tier_not_allowed",
	};
	try {
		for (const commandArg of ["on", "ultrafast"] as const) {
			const expectedTier = commandArg === "on" ? "priority" : "ultrafast";
			await commandFor(commands, "codex-fast").handler(commandArg, ctx);
			assert.equal(
				await requestPayload(model, compactionPayload, manager),
				undefined,
				`compaction_trigger must skip ${expectedTier} injection`,
			);
			// A compaction_trigger with no prior pending request must not arm rejection tracking.
			await runHandlers("message_end", { message: rejectedMessage }, ctx);
			assert.equal(
				requireRecord(await requestPayload(model, normalPayload, manager), "normal payload")
					.service_tier,
				expectedTier,
				`normal request must still receive ${expectedTier} after an un-pending compaction_trigger`,
			);
			// Now this.pending holds expectedTier from normalPayload. An interleaved compaction_trigger
			// must not inject service_tier and must leave this.pending intact for the upcoming message_end.
			assert.equal(
				await requestPayload(model, compactionPayload, manager),
				undefined,
				`interleaved compaction_trigger must skip ${expectedTier} injection`,
			);
			await runHandlers("message_end", { message: rejectedMessage }, ctx);
			assert.equal(
				await requestPayload(model, normalPayload, manager),
				undefined,
				`${expectedTier} rejection must still pause after an interleaved compaction_trigger`,
			);
		}
	} finally {
		writeFileSync(statePath, offState);
	}
});

assert.equal(status.get("anthropic-fast"), undefined, "no footer while off");
await runHandlers("model_select", {}, uiCtx(MODELS.openai));
assert.equal(status.get("codex-fast"), undefined);
await commandFor(commands, "anthropic-fast").handler("on", uiCtx(gatewayOpus));
assert.equal(status.get("anthropic-fast"), "accent:fast");
await runHandlers("model_select", {}, uiCtx(MODELS.copilotOpus));
assert.equal(
	status.get("anthropic-fast"),
	undefined,
	"no footer on Opus routes the override does not cover",
);
await runHandlers("model_select", {}, uiCtx(MODELS.openai));
assert.equal(status.get("anthropic-fast"), undefined);
assert.equal(status.get("codex-fast"), undefined);
assert.equal(status.get("xai-fast"), undefined);
await runHandlers("model_select", {}, uiCtx(MODELS.xai));
assert.equal(status.get("codex-fast"), undefined);
assert.equal(status.get("xai-fast"), undefined);

// History size must not multiply repeated request/status work, including a missing override.
for (const count of [781, 43_000]) {
	const manager = SessionManager.inMemory(agentDir);
	for (let i = 0; i < count; i++) {
		manager.appendCustomEntry("history-fixture", {});
	}
	const entries = mock.method(manager, "getEntries");
	const branch = mock.method(manager, "getBranch");
	await runHandlers("session_start", { reason: "resume" }, uiCtx(astra, manager));
	assert.equal(entries.mock.callCount(), 1, "Session policy bootstraps once");
	assert.equal(branch.mock.callCount(), 1, "Pauses are restored once from the active branch");
	assert.deepEqual(
		entries.mock.calls[0]?.arguments,
		[{ images: "defer" }],
		"Session policy scan passes { images: 'defer' } to getEntries()",
	);
	assert.deepEqual(
		branch.mock.calls[0]?.arguments,
		[undefined, { images: "defer" }],
		"Pause restoration passes (undefined, { images: 'defer' }) to getBranch()",
	);
	entries.mock.resetCalls();
	branch.mock.resetCalls();
	for (let i = 0; i < 100; i++) {
		await requestPayload(astra, { model: astra.id }, manager);
		await runHandlers("model_select", {}, uiCtx(astra, manager));
	}
	assert.equal(entries.mock.callCount(), 0, "Requests/status retain known-absent session policy");
	assert.equal(branch.mock.callCount(), 0, "Requests/status do not rescan for pauses");
	const before = readFileSync(statePath, "utf8");
	writeFileSync(statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
	assert.equal(
		requireRecord(await requestPayload(astra, { model: astra.id }, manager), "captured payload")
			.service_tier,
		"ultrafast",
		"Shared billing policy is still read on the next request",
	);
	writeFileSync(statePath, before);
	console.log(
		JSON.stringify({
			historyEntries: count,
			bootstrapReads: 1,
			unchangedRequestAndStatusReads: entries.mock.callCount(),
		}),
	);
	entries.mock.restore();
	branch.mock.restore();
}

// Use the host's real SDK serializers for API-key Google models.
const { getApiProvider, googleGenerativeAIApi } = await import("@earendil-works/pi-ai/compat");
const googleApi = googleGenerativeAIApi();
const { googleProvider } = await import("@earendil-works/pi-ai/providers/google");
const googleInteractions = googleProvider()
	.getModels()
	.some((entry: { api: string }) => entry.api === "google-interactions")
	? getApiProvider("google-interactions")
	: undefined;
const googleCarbon: Model<"google-generative-ai"> = {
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
const gatewayGoogle = {
	...googleCarbon,
	baseUrl: "https://gateway.ai.cloudflare.com/v1/acct-123/gw-456/google-ai-studio/v1beta",
};
const googleNeon = { provider: "google", api: "google-interactions", id: "gemini-4-neon" };
const interactionPayload = { model: googleNeon.id, input: "test", stream: true };
const googleStatePath = join(agentDir, "google-tier.json");
async function googleWireRequest(
	model: Model<Api>,
	api: Pick<typeof googleApi, "streamSimple"> = googleApi,
) {
	let payload: Record<string, unknown> | undefined;
	let errorMessage: string | undefined;
	const stream = api.streamSimple(
		model,
		normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
		{
			apiKey: "test",
			maxRetries: 0,
			onPayload: (body) => requestPayload(model, body),
			fetch: async (input, init) => {
				payload = requireRecord(await new Request(input, init).json(), "Google wire payload");
				throw new Error("payload captured");
			},
		},
	);
	for await (const event of stream) {
		if (event.type === "error") {
			errorMessage = event.error.errorMessage;
		}
	}
	assert.ok(
		payload,
		`Google request must reach its native serializer: ${errorMessage ?? "unknown"}`,
	);
	return payload;
}
assert.equal((await googleWireRequest(gatewayGoogle)).serviceTier, undefined);
assert.equal(await requestPayload(googleNeon, interactionPayload), undefined);
await commandFor(commands, "google-tier").handler("", uiCtx(gatewayGoogle));
assert.match(notices.at(-1) ?? "", /Google shared requests: standard/);
assert.equal(fs.existsSync(googleStatePath), false, "status must not opt in or create state");
for (const tier of ["priority", "flex", "standard"]) {
	await commandFor(commands, "google-tier").handler(tier, uiCtx(gatewayGoogle));
	assert.deepEqual(JSON.parse(readFileSync(googleStatePath, "utf8")), { tier });
	for (const model of [googleCarbon, gatewayGoogle]) {
		const payload = await googleWireRequest(model);
		assert.equal(payload.serviceTier, tier, "the SDK must serialize the chosen Google tier");
		assert.equal(payload.service_tier, undefined, "Google must not receive OpenAI fields");
		assert.deepEqual(payload.contents, [{ parts: [{ text: "test" }], role: "user" }]);
	}
	const expectedFooter = tier === "standard" ? undefined : `accent:Google ${tier}`;
	assert.equal(status.get("google-tier"), expectedFooter);
	assert.deepEqual(
		await requestPayload(googleNeon, interactionPayload),
		{ ...interactionPayload, service_tier: tier },
		"Interactions must send the selected tier as a top-level service_tier field",
	);
	await runHandlers("model_select", {}, uiCtx(googleNeon));
	assert.equal(status.get("google-tier"), expectedFooter);
	await commandFor(commands, "google-tier").handler("status", uiCtx(googleNeon));
	assert.equal(notices.at(-1)?.startsWith(`Google shared requests: ${tier}.`), true);
	const saved = readFileSync(googleStatePath, "utf8");
	for (const args of ["", "status", "batch", "priority flex", "on", "flex --session"]) {
		await commandFor(commands, "google-tier").handler(args, uiCtx(gatewayGoogle));
		assert.equal(readFileSync(googleStatePath, "utf8"), saved);
	}
}
await test(
	"Google Interactions SDK serializes Flex and Priority at top-level service_tier",
	{
		skip:
			googleInteractions === undefined &&
			"Pi host has no ordinary Gemini Developer API google-interactions route",
	},
	async () => {
		assert.ok(googleInteractions);
		const catalogModels = googleProvider().getModels();
		for (const id of [
			"gemini-4-neon",
			"gemini-4-carbon",
			"gemini-4-hydrogen",
			"gemini-4-argon",
		] as const) {
			const model = catalogModels.find((entry) => entry.id === id);
			assert.ok(model, `expected ${id} in googleProvider().getModels()`);
			assert.equal(model.api, "google-interactions");
			for (const tier of ["flex", "priority"]) {
				await commandFor(commands, "google-tier").handler(tier, uiCtx(model));
				const payload = await googleWireRequest(model, googleInteractions);
				assert.equal(payload.model, model.id);
				assert.equal(payload.service_tier, tier);
				assert.equal(payload.serviceTier, undefined);
				assert.equal(payload.config, undefined);
			}
		}
	},
);
await commandFor(commands, "google-tier").handler("flex", uiCtx(gatewayGoogle));
for (const model of [
	MODELS.openai,
	{ ...googleCarbon, provider: "google-vertex", api: "google-vertex" },
	{ ...googleCarbon, provider: "custom-google-proxy" },
]) {
	assert.equal(await requestPayload(model, { model: googleCarbon.id, config: {} }), undefined);
	await runHandlers("model_select", {}, uiCtx(model));
	assert.equal(status.get("google-tier"), undefined);
}
assert.equal(
	await requestPayload({ ...googleNeon, provider: "custom-google-proxy" }, interactionPayload),
	undefined,
	"Interactions tier requests must stay scoped to the google provider",
);
await runHandlers("model_select", {}, uiCtx(gatewayGoogle));
assert.equal(status.get("google-tier"), "accent:Google flex");
await commandFor(commands, "google-tier").handler("status", uiCtx(MODELS.openai));
assert.match(notices.at(-1) ?? "", /inactive on this model/);
const anotherFactory = await discoverAndLoadExtensions(
	[join(import.meta.dirname, "../extensions/fast-mode.ts")],
	agentDir,
	agentDir,
);
assert.deepEqual(anotherFactory.errors, []);
await commandFor(soleExtension(anotherFactory).commands, "google-tier").handler(
	"status",
	uiCtx(gatewayGoogle),
);
assert.match(notices.at(-1) ?? "", /Google shared requests: flex/);
writeFileSync(googleStatePath, JSON.stringify({ tier: "priority" }));
assert.equal((await googleWireRequest(gatewayGoogle)).serviceTier, "priority");
for (const content of ['{"tier":"batch"}', "null", "{broken"]) {
	writeFileSync(googleStatePath, content);
	assert.equal((await googleWireRequest(gatewayGoogle)).serviceTier, undefined);
}
rmSync(googleStatePath);
mkdirSync(googleStatePath);
try {
	await assert.rejects(
		commandFor(commands, "google-tier").handler("priority", uiCtx(gatewayGoogle)),
		/EISDIR/,
	);
	assert.equal((await googleWireRequest(gatewayGoogle)).serviceTier, undefined);
} finally {
	rmSync(googleStatePath, { recursive: true });
}

// Event-driven directory watching must use zero StatWatcher pollers while active,
// react to external shared-file edits, ignore unrelated agentDir writes, and stop on shutdown.
const waitFor = async (condition: () => boolean, description: string): Promise<void> => {
	const deadline = performance.now() + 10_000;
	while (!condition()) {
		assert.ok(performance.now() < deadline, `timed out waiting for ${description}`);
		await delay(15);
	}
};
writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: false }));
await runHandlers("session_start", {}, uiCtx(gatewayOpus));
await runHandlers("session_start", {}, uiCtx(gatewayOpus));
assert.equal(
	openStateWatchers.size,
	1,
	"repeated session_start must close the previous FSWatcher instead of stacking handles",
);
assert.equal(statWatchers(), watcherBaseline, "UI sessions must not start StatWatcher pollers");
assert.equal(status.get("anthropic-fast"), undefined);
const [watcher] = openStateWatchers;
assert.ok(watcher);
const unrelated = "auth.json.lock";
let readsBeforeUnrelated: number | undefined;
let readsAfterUnrelated: number | undefined;
let statsBeforeUnrelated: number | undefined;
let statsAfterUnrelated: number | undefined;
watcher.prependListener("change", (_event, filename: unknown) => {
	if (filename === unrelated) {
		readsBeforeUnrelated = toggleFileReads.mock.callCount();
		statsBeforeUnrelated = toggleFileStats.mock.callCount();
	}
});
watcher.on("change", (_event, filename: unknown) => {
	if (filename === unrelated) {
		readsAfterUnrelated = toggleFileReads.mock.callCount();
		statsAfterUnrelated = toggleFileStats.mock.callCount();
	}
});
// macOS can miss writes made immediately after fs.watch() returns. Keep probing
// until an OS event reaches this watcher before replacing either state file.
await waitFor(() => {
	if (readsAfterUnrelated !== undefined) {
		return true;
	}
	writeFileSync(join(agentDir, unrelated), "{}\n");
	return false;
}, "an unrelated directory event");
assert.equal(
	readsAfterUnrelated,
	readsBeforeUnrelated,
	"unrelated agentDir writes (e.g. auth.json.lock) must not re-read shared tier files",
);
assert.equal(
	statsAfterUnrelated,
	statsBeforeUnrelated,
	"unrelated agentDir writes must not stat shared tier files",
);
const externalState = join(agentDir, ".external-state");
writeFileSync(externalState, JSON.stringify({ enabled: true }));
renameSync(externalState, join(agentDir, "anthropic-fast.json"));
await waitFor(() => status.get("anthropic-fast") === "accent:fast", "Anthropic footer refresh");
await runHandlers("model_select", {}, uiCtx(gatewayGoogle));
assert.equal(status.get("google-tier"), undefined);
writeFileSync(externalState, JSON.stringify({ tier: "flex" }));
renameSync(externalState, googleStatePath);
await waitFor(() => status.get("google-tier") === "accent:Google flex", "Google footer refresh");
await runHandlers("session_start", {}, { ...uiCtx(gatewayGoogle), hasUI: false });
assert.equal(openStateWatchers.size, 0, "headless session_start must close open FSWatchers");
await runHandlers("session_start", {}, uiCtx(gatewayGoogle));
assert.equal(openStateWatchers.size, 1, "UI session_start must open one FSWatcher");
await runHandlers("session_shutdown", {}, uiCtx(gatewayOpus));
assert.equal(openStateWatchers.size, 0, "session_shutdown must close the active FSWatcher handle");
assert.equal(statWatchers(), watcherBaseline, "session shutdown must release state-file watchers");

// statSync errors such as ELOOP symlink loops must preserve toggle defaults without throwing,
// including on unnamed watcher callbacks, and recover once valid files replace the broken links.
await test("stat failures (ELOOP) preserve toggle defaults and recover once accessible", async () => {
	const anthropicPath = join(agentDir, "anthropic-fast.json");
	const openaiPath = join(agentDir, "openai-codex-fast.json");
	const brokenPaths = [anthropicPath, openaiPath, googleStatePath];
	const backup = new Map<string, string>();
	for (const file of brokenPaths) {
		try {
			backup.set(file, readFileSync(file, "utf8"));
		} catch {
			// File did not exist before the ELOOP check.
		}
		rmSync(file, { force: true });
		symlinkSync(file, file);
	}
	try {
		await runHandlers("session_start", {}, uiCtx(gatewayOpus));
		const [activeWatcher] = openStateWatchers;
		assert.ok(activeWatcher);
		// Trigger the unnamed-filename watcher path (`filename === null`) while statSync throws ELOOP.
		activeWatcher.emit("change", "change", null);
		assert.equal((await fastRequest("anthropic", "claude-opus-5")).payload?.speed, undefined);
		assert.equal(
			await requestPayload(MODELS.openai, { model: MODELS.openai.id }, defaultSession),
			undefined,
		);
		assert.equal((await googleWireRequest(gatewayGoogle)).serviceTier, undefined);

		// Replacing broken symlinks with valid JSON must recover on the next read without restart.
		for (const file of brokenPaths) {
			rmSync(file, { force: true });
		}
		writeFileSync(anthropicPath, JSON.stringify({ enabled: true }));
		writeFileSync(openaiPath, JSON.stringify({ enabled: true }));
		writeFileSync(googleStatePath, JSON.stringify({ tier: "flex" }));
		assert.equal((await fastRequest("anthropic", "claude-opus-5")).payload?.speed, "fast");
		assert.equal(
			requireRecord(
				await requestPayload(MODELS.openai, { model: MODELS.openai.id }, defaultSession),
				"recovered openai payload",
			).service_tier,
			"priority",
		);
		assert.equal((await googleWireRequest(gatewayGoogle)).serviceTier, "flex");
	} finally {
		await runHandlers("session_shutdown", {}, uiCtx(gatewayOpus));
		for (const file of brokenPaths) {
			rmSync(file, { force: true });
			const prior = backup.get(file);
			if (prior !== undefined) {
				writeFileSync(file, prior);
			}
		}
	}
});

await test("gpt-6.3-astra supports Fast (priority) but not Ultrafast", async () => {
	const manager = SessionManager.inMemory(agentDir);
	const routes = [
		{ ...astra, id: "gpt-6.3-astra" },
		{ ...codexAstra, id: "gpt-6.3-astra" },
		{ ...rotatingSol, id: "gpt-6.3-astra" },
		{ ...astra, id: "gpt-6.3-astra", provider: "cloudflare-ai-gateway" },
	];
	try {
		await commandFor(commands, "fast").handler("on", uiCtx(routes[0], manager));
		for (const route of routes) {
			assert.equal(
				requireRecord(
					await requestPayload(route, { model: route.id }, manager),
					`priority payload for ${route.provider}/${route.id}`,
				).service_tier,
				"priority",
				`${route.provider}/${route.id} must receive priority under /fast on`,
			);
			await runHandlers("model_select", {}, uiCtx(route, manager));
			assert.equal(status.get("codex-fast"), "accent:priority enabled");
		}

		// Refusing /ultrafast on must leave state unchanged on gpt-6.3-astra.
		const before = readFileSync(statePath, "utf8");
		for (const route of routes) {
			await commandFor(commands, "ultrafast").handler("on", uiCtx(route, manager));
			assert.match(notices.at(-1) ?? "", /No mode was changed/);
			assert.equal(readFileSync(statePath, "utf8"), before);
		}

		// Even when shared Ultrafast is already enabled, gpt-6.3-astra must not send ultrafast or fall back to priority.
		await commandFor(commands, "ultrafast").handler("on", uiCtx(astra, manager));
		for (const route of routes) {
			assert.equal(
				await requestPayload(route, { model: route.id }, manager),
				undefined,
				`${route.provider}/${route.id} must not receive ultrafast`,
			);
			await runHandlers("model_select", {}, uiCtx(route, manager));
			assert.equal(status.get("codex-fast"), undefined);
		}
	} finally {
		writeFileSync(statePath, offState);
	}
});

await test("fixed-option commands provide accurate argument completions", async () => {
	const complete = async (name: string, prefix: string) => {
		const completions = commandFor(commands, name).getArgumentCompletions;
		if (completions === undefined) {
			throw new Error(`/${name} must define getArgumentCompletions`);
		}
		return await completions(prefix);
	};
	const values = async (name: string, prefix: string) =>
		(await complete(name, prefix))?.map((item) => item.value) ?? null;

	for (const name of ["anthropic-fast", "xai-fast"]) {
		const all = await complete(name, "");
		assert.ok(all !== null);
		assert.deepEqual(
			all.map((item) => item.value),
			["on", "off", "toggle", "status"],
		);
		assert.ok(
			all.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
		);
		assert.deepEqual(await values(name, "o"), ["on", "off", "toggle"]);
		assert.deepEqual(await values(name, "STS"), ["status"]);
		assert.equal(await complete(name, "ultrafast"), null);
		assert.equal(await complete(name, "on "), null);
		assert.equal(await complete(name, "on extra"), null);
	}

	for (const name of ["codex-fast", "fast"]) {
		const all = await complete(name, "");
		assert.ok(all !== null);
		assert.deepEqual(
			all.map((item) => item.value),
			["on", "off", "toggle", "status", "ultrafast"],
		);
		assert.ok(
			all.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
		);
		assert.deepEqual(await values(name, "ult"), ["ultrafast"]);
		assert.deepEqual(await values(name, "utf"), ["ultrafast"]);
		assert.equal(await complete(name, "nope"), null);
		assert.equal(await complete(name, "on "), null);
		assert.equal(await complete(name, "on --session"), null);
	}

	const googleAll = await complete("google-tier", "");
	assert.ok(googleAll !== null);
	assert.deepEqual(
		googleAll.map((item) => item.value),
		["standard", "flex", "priority", "status"],
	);
	assert.ok(
		googleAll.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
	);
	assert.deepEqual(await values("google-tier", "f"), ["flex"]);
	assert.deepEqual(await values("google-tier", "flx"), ["flex"]);
	assert.deepEqual(await values("google-tier", "ST"), ["standard", "status"]);
	assert.equal(await complete("google-tier", "batch"), null);
	assert.equal(await complete("google-tier", "flex "), null);
	assert.equal(await complete("google-tier", "flex extra"), null);

	const ultrafastAll = await complete("ultrafast", "");
	assert.ok(ultrafastAll !== null);
	assert.deepEqual(
		ultrafastAll.map((item) => item.value),
		["on", "off", "toggle", "status", "reset --session", "--session"],
	);
	assert.ok(ultrafastAll.every((item) => (item.description?.length ?? 0) > 0));
	assert.deepEqual(await values("ultrafast", "on"), ["on", "--session", "reset --session"]);
	assert.deepEqual(await values("ultrafast", "rst"), ["reset --session"]);
	assert.deepEqual(await values("ultrafast", "--"), ["--session", "reset --session"]);
	assert.deepEqual(await values("ultrafast", "on "), ["on --session"]);
	assert.deepEqual(await values("ultrafast", "on --s"), ["on --session"]);
	assert.deepEqual(await values("ultrafast", "on --ssn"), ["on --session"]);
	assert.deepEqual(await values("ultrafast", "reset "), ["reset --session"]);
	assert.deepEqual(await values("ultrafast", "--session "), [
		"--session on",
		"--session off",
		"--session toggle",
		"--session status",
		"--session reset",
	]);
	assert.deepEqual(await values("ultrafast", "--session rst"), ["--session reset"]);
	assert.equal(await complete("ultrafast", "nope"), null);
	assert.equal(await complete("ultrafast", "nope "), null);
	assert.equal(await complete("ultrafast", "on extra"), null);
	assert.equal(await complete("ultrafast", "--session --session"), null);
	assert.equal(await complete("ultrafast", "on --session "), null);
	assert.equal(await complete("ultrafast", "on --session extra"), null);
	assert.equal(await complete("ultrafast", "--session on "), null);
});

await test("headless delegated children suppress Anthropic fast, xAI priority, and Google tiers while interactive panes keep them", async (t) => {
	const child = SessionManager.inMemory(agentDir);
	const owner = defaultSession.getSessionId();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	};
	t.mock.property(process, "env", env);
	writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: true }));
	writeFileSync(join(agentDir, "xai-fast.json"), JSON.stringify({ enabled: true }));
	writeFileSync(googleStatePath, JSON.stringify({ tier: "priority" }));
	try {
		await runHandlers(
			"session_start",
			{ reason: "startup" },
			{
				...uiCtx(MODELS.anthropicOpus, child),
				hasUI: false,
			},
		);
		const { result: childAnthropic, reads } = await countToggleReads(() =>
			fastRequest("anthropic", "claude-opus-5"),
		);
		assert.equal(reads, 0);
		assert.equal(childAnthropic.payload?.speed, undefined, "headless child omits Anthropic speed");
		assert.deepEqual(childAnthropic.beta, ["pi-existing-beta"], "headless child omits fast beta");
		assert.equal(
			await requestPayload(MODELS.xai, { model: "grok-4.6" }, child, false),
			undefined,
			"headless child omits xAI priority",
		);
		assert.equal(
			await requestPayload(MODELS.gatewayGrok, { model: "grok-4.6" }, child, false),
			undefined,
			"headless child omits gateway Grok priority",
		);
		assert.equal(
			await requestPayload(googleCarbon, { config: {} }, child, false),
			undefined,
			"headless child omits Google Generative AI serviceTier",
		);
		assert.equal(
			await requestPayload(googleNeon, interactionPayload, child, false),
			undefined,
			"headless child omits Google Interactions service_tier",
		);

		// Interactive child panes (hasUI: true) remain user-visible and inherit shared toggles.
		await runHandlers("session_start", { reason: "startup" }, uiCtx(MODELS.anthropicOpus, child));
		const paneAnthropic = await fastRequest("anthropic", "claude-opus-5");
		assert.equal(paneAnthropic.payload?.speed, "fast");
		assert.ok(paneAnthropic.beta.includes("fast-mode-2026-02-01"));
		assert.equal(
			requireRecord(await requestPayload(MODELS.xai, { model: "grok-4.6" }, child, true), "xai")
				.service_tier,
			"priority",
		);
		assert.deepEqual(
			requireRecord(await requestPayload(googleCarbon, { config: {} }, child, true), "google")
				.config,
			{ serviceTier: "priority" },
		);
	} finally {
		writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: false }));
		writeFileSync(join(agentDir, "xai-fast.json"), JSON.stringify({ enabled: false }));
		rmSync(googleStatePath, { force: true });
		await runHandlers("session_start", { reason: "startup" }, uiCtx(MODELS.openai));
	}
});

await test("same-model cache-sharing forks preserve Anthropic fast on cache-ID hosts while keeping official-Pi forks, cross-model forks, and non-Anthropic tiers suppressed", async (t) => {
	const makeFork = (message: AssistantMessage, exposeCacheSessionId = true) => {
		const parent = SessionManager.create(agentDir, join(agentDir, "parents"));
		parent.appendModelChange(message.provider, message.model);
		parent.appendMessage({ role: "user", content: "warm parent turn", timestamp: Date.now() });
		parent.appendMessage(message);
		const parentPath = parent.getSessionFile();
		assert.ok(parentPath !== undefined);
		const manager = SessionManager.forkFrom(parentPath, agentDir, join(agentDir, "children"));
		// Exercise native cache routing on Fitch Pi and simulate just that capability on official Pi.
		if (!exposeCacheSessionId || !("getCacheSessionId" in manager)) {
			Object.defineProperty(manager, "getCacheSessionId", {
				value: exposeCacheSessionId ? () => parent.getSessionId() : undefined,
			});
		}
		return { parent, manager };
	};

	const fastPath = join(agentDir, "anthropic-fast.json");
	writeFileSync(fastPath, JSON.stringify({ enabled: false }));
	const standard = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		onPayload: () => writeFileSync(fastPath, JSON.stringify({ enabled: true })),
	});
	assert.equal(standard.payload?.speed, undefined);
	assert.equal(standard.message.stopReason, "stop");
	assert.equal(snapshot.message.stopReason, "stop");
	const parentSummary = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
		providerSummary: {},
	});
	assert.equal(parentSummary.payload?.speed, undefined);
	assert.ok(!parentSummary.beta.includes("fast-mode-2026-02-01"));
	const standardFork = makeFork(standard.message);
	assert.equal(snapshot.message.usage.cacheWrite, 4096);
	const anthropicFork = makeFork(snapshot.message);
	const uncachedFork = makeFork({
		...snapshot.message,
		usage: { ...snapshot.message.usage, cacheWrite: 0 },
	});
	const readOnlyFork = makeFork({
		...snapshot.message,
		usage: { ...snapshot.message.usage, cacheWrite: 0, cacheRead: 4096 },
	});
	const aged = { ...snapshot.message, timestamp: Date.now() - 6 * 60_000 };
	const expiredFork = makeFork(aged);
	const extendedFork = makeFork({ ...aged, usage: { ...aged.usage, cacheWrite1h: 4096 } });
	const officialAnthropicFork = makeFork(snapshot.message, false);
	const crossModelFork = makeFork({ ...snapshot.message, model: "claude-opus-4-8" });
	const fallbackFork = makeFork({ ...snapshot.message, responseModel: "claude-opus-4-8" });
	const ephemeralFork = makeFork(snapshot.message);
	// pi-subagents copies an in-memory parent's cache ID and branch, but has no file to link.
	const header = ephemeralFork.manager.getHeader();
	assert.ok(header);
	delete header.parentSession;
	const otherFork = (model: { id: string; provider: string }) =>
		makeFork({ ...fauxAssistantMessage("parent"), provider: model.provider, model: model.id });
	const openaiFork = otherFork(rotatedCodexSol62);
	const xaiFork = otherFork(MODELS.xai);
	const googleCarbonFork = otherFork(googleCarbon);
	const googleNeonFork = otherFork(googleNeon);

	const owner = anthropicFork.parent.getSessionId();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_INTERCOM_ROOT_SESSION_ID: owner,
		PI_INTERCOM_PARENT_SESSION_ID: owner,
	};
	t.mock.property(process, "env", env);
	writeFileSync(statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: true }));
	writeFileSync(join(agentDir, "xai-fast.json"), JSON.stringify({ enabled: true }));
	writeFileSync(googleStatePath, JSON.stringify({ tier: "priority" }));
	try {
		const forkRequest = async ({ parent, manager }: typeof anthropicFork) => {
			await runHandlers(
				"session_start",
				{ reason: "startup" },
				{ ...uiCtx(MODELS.anthropicOpus, manager), hasUI: false },
			);
			return fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
				sessionId: parent.getSessionId(),
			});
		};

		for (const [reason, fork] of [
			["host without cache ID support", officialAnthropicFork],
			["standard parent with Fast enabled mid-request", standardFork],
			["Fast parent without cache reads or writes", uncachedFork],
			["Fast parent whose cache expired during the turn", expiredFork],
			["Fast parent on another Opus model", crossModelFork],
			["Fast parent answered by a fallback model", fallbackFork],
		] as const) {
			const result = await forkRequest(fork);
			assert.equal(result.payload?.speed, undefined, reason);
			assert.ok(!result.beta.includes("fast-mode-2026-02-01"), reason);
		}

		assert.equal((await forkRequest(extendedFork)).payload?.speed, "fast");
		extendedFork.manager.appendMessage(standard.message);
		assert.equal(
			(await forkRequest(extendedFork)).payload?.speed,
			undefined,
			"a continued fork must not look past its latest standard reply",
		);
		assert.equal((await forkRequest(readOnlyFork)).payload?.speed, "fast");
		assert.equal((await forkRequest(ephemeralFork)).payload?.speed, "fast");
		const forkedAnthropic = await forkRequest(anthropicFork);
		assert.equal(
			forkedAnthropic.payload?.speed,
			"fast",
			"same-model cache-sharing fork preserves Anthropic fast speed",
		);
		assert.ok(
			forkedAnthropic.beta.includes("fast-mode-2026-02-01"),
			"same-model cache-sharing fork preserves Anthropic fast beta header",
		);
		// Fitch Pi replays an earlier turn for a summary using the normal session cache ID.
		const summary = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
			sessionId: owner,
			providerSummary: {},
		});
		assert.equal(summary.payload?.speed, undefined);
		assert.ok(!summary.beta.includes("fast-mode-2026-02-01"));
		const compactionAnthropic = await fastRequest(
			"anthropic",
			"claude-opus-5",
			"pi-existing-beta",
			{
				sessionId: "compaction-fresh-session",
				cacheRetention: "none",
			},
		);
		assert.equal(
			compactionAnthropic.payload?.speed,
			undefined,
			"standalone compaction inside a qualifying fork must keep Anthropic fast suppressed",
		);
		const noCacheAnthropic = await fastRequest("anthropic", "claude-opus-5", "pi-existing-beta", {
			sessionId: anthropicFork.parent.getSessionId(),
			cacheRetention: "none",
		});
		assert.equal(
			noCacheAnthropic.payload?.speed,
			undefined,
			"cacheRetention: none request inside a qualifying fork must keep Anthropic fast suppressed",
		);
		anthropicFork.manager.appendCompaction("new context", null, 4096);
		assert.equal(
			(await forkRequest(anthropicFork)).payload?.speed,
			undefined,
			"the first regular turn after compaction must not inherit the old prompt's Fast tier",
		);

		// OpenAI priority/ultrafast, xAI priority, and Google tiers do not split prompt caches:
		// keep them suppressed even on same-model cache-sharing forks.
		assert.equal(
			await requestPayload(
				rotatedCodexSol62,
				{ model: rotatedCodexSol62.id },
				openaiFork.manager,
				false,
			),
			undefined,
			"OpenAI priority stays suppressed on headless forks",
		);
		writeFileSync(statePath, JSON.stringify({ enabled: true, tier: "ultrafast" }));
		assert.equal(
			await requestPayload(
				rotatedCodexSol62,
				{ model: rotatedCodexSol62.id },
				openaiFork.manager,
				false,
			),
			undefined,
			"OpenAI ultrafast stays suppressed on headless forks",
		);
		assert.equal(
			await requestPayload(MODELS.xai, { model: "grok-4.6" }, xaiFork.manager, false),
			undefined,
			"xAI priority stays suppressed on headless forks",
		);
		assert.equal(
			await requestPayload(googleCarbon, { config: {} }, googleCarbonFork.manager, false),
			undefined,
			"Google Generative AI tier stays suppressed on headless forks",
		);
		assert.equal(
			await requestPayload(googleNeon, interactionPayload, googleNeonFork.manager, false),
			undefined,
			"Google Interactions tier stays suppressed on headless forks",
		);
	} finally {
		writeFileSync(statePath, JSON.stringify({ enabled: false, tier: "priority" }));
		writeFileSync(join(agentDir, "anthropic-fast.json"), JSON.stringify({ enabled: false }));
		writeFileSync(join(agentDir, "xai-fast.json"), JSON.stringify({ enabled: false }));
		rmSync(googleStatePath, { force: true });
		await runHandlers("session_start", { reason: "startup" }, uiCtx(MODELS.openai));
	}
});

await test("fast-mode startup defers @earendil-works/pi-ai and compat under DefaultResourceLoader, snapshots options, and writes state atomically", async (t) => {
	const checkout = join(import.meta.dirname, "..");
	const probeScript = [
		"import assert from 'node:assert/strict';",
		"import { mkdtempSync, rmSync } from 'node:fs';",
		"import { registerHooks } from 'node:module';",
		"import { tmpdir } from 'node:os';",
		"import { join } from 'node:path';",
		"const checkout = process.cwd();",
		"const piAiResolutions = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (specifier.includes('pi-ai') && context.parentURL?.includes(checkout) && !context.parentURL.includes('/node_modules/')) {",
		"      piAiResolutions.push(specifier);",
		"    }",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const { DefaultResourceLoader, SettingsManager } = await import('@earendil-works/pi-coding-agent');",
		"const dir = mkdtempSync(join(tmpdir(), 'pi-fast-loader-'));",
		"try {",
		"  const loader = new DefaultResourceLoader({",
		"    cwd: dir,",
		"    agentDir: dir,",
		"    settingsManager: SettingsManager.inMemory({}),",
		"    additionalExtensionPaths: [join(checkout, 'dist/extensions/fast-mode.js')],",
		"    noExtensions: true,",
		"    noSkills: true,",
		"    noContextFiles: true,",
		"    noPromptTemplates: true,",
		"    noThemes: true,",
		"  });",
		"  await loader.reload();",
		"  assert.deepEqual(loader.getExtensions().errors, []);",
		"  assert.equal(loader.getExtensions().extensions.length, 1);",
		"  console.log(JSON.stringify(piAiResolutions));",
		"} finally {",
		"  rmSync(dir, { recursive: true, force: true });",
		"}",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: checkout,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(
		JSON.parse(probe.stdout.trim()),
		[],
		"DefaultResourceLoader.reload() must not resolve @earendil-works/pi-ai or compat from fast-mode",
	);

	// Mutating caller options right after fastStream() returns must not alter the request.
	const { ANTHROPIC_TOGGLE, OPENAI_TOGGLE, XAI_TOGGLE, fastStream, writeEnabled } =
		await import("../extensions/fast-mode-policy.ts");
	let capturedPayload: Record<string, unknown> | undefined;
	let capturedUrl: string | undefined;
	const mutableEnv = { CLOUDFLARE_ACCOUNT_ID: "orig-acct", CLOUDFLARE_GATEWAY_ID: "orig-gw" };
	const mutableHeaders = { "x-caller-marker": "original" };
	const mutableBudgets = { high: 1234 };
	const mutableToolChoice = { type: "tool", name: "orig_tool" };
	const mutableOptions: Record<string, unknown> = {
		apiKey: "test",
		maxRetries: 0,
		reasoning: "high",
		thinkingBudgets: mutableBudgets,
		toolChoice: mutableToolChoice,
		env: mutableEnv,
		headers: mutableHeaders,
		onPayload: (body: unknown) => {
			if (typeof body === "object" && body !== null) {
				return { ...body, metadata: { tag: "original" } };
			}
			return body;
		},
		fetch: async (input: unknown, init: { body?: unknown; headers?: HeadersInit } = {}) => {
			capturedUrl = String(input);
			const headers = new Headers(init.headers);
			assert.equal(headers.get("x-caller-marker"), "original");
			if (typeof init.body === "string") {
				capturedPayload = requireRecord(JSON.parse(init.body), "snapshotted payload");
			}
			const events = [
				{
					type: "message_start",
					message: { id: "msg_snap", model: "claude-sonnet-4-6", usage: { input_tokens: 1 } },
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
		},
	};
	const snapshottedStream = fastStream(
		{
			id: "claude-sonnet-4-6",
			name: "claude-sonnet-4-6",
			api: "anthropic-messages",
			provider: "cloudflare-ai-gateway",
			baseUrl: GATEWAY_PLACEHOLDER_URL,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		},
		normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
		mutableOptions,
	);
	assert.equal(typeof snapshottedStream.push, "function");
	assert.equal(typeof snapshottedStream.end, "function");
	assert.equal(typeof snapshottedStream.result, "function");
	assert.equal(typeof snapshottedStream[Symbol.asyncIterator], "function");
	mutableEnv.CLOUDFLARE_ACCOUNT_ID = "mutated-acct";
	mutableHeaders["x-caller-marker"] = "mutated";
	mutableBudgets.high = 9999;
	mutableToolChoice.name = "mutated_tool";
	mutableOptions.onPayload = (body: unknown) => ({
		...(typeof body === "object" && body !== null ? body : {}),
		metadata: { tag: "mutated" },
	});
	mutableOptions.thinkingEnabled = true;
	mutableOptions.thinkingBudgetTokens = 1024;
	for await (const _event of snapshottedStream) {
		// Drain stream.
	}
	await snapshottedStream.result();
	assert.ok(capturedUrl !== undefined && capturedPayload !== undefined);
	assert.ok(
		capturedUrl.includes("/orig-acct/orig-gw/"),
		`expected original gateway URL, got ${capturedUrl}`,
	);
	assert.deepEqual(capturedPayload.metadata, { tag: "original" });
	assert.deepEqual(
		capturedPayload.thinking,
		{ type: "enabled", budget_tokens: 1234, display: "summarized" },
		"mutated thinkingBudgets or thinkingEnabled must not alter the dispatched request",
	);
	assert.deepEqual(
		capturedPayload.tool_choice,
		{ type: "tool", name: "orig_tool" },
		"mutated toolChoice must not alter the dispatched request",
	);

	const { googleTierStatePath } = await import("../extensions/google-tier.ts");
	const altDir = mkdtempSync(join(tmpdir(), "pi-kit-agent-alt-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	t.after(() => {
		if (previousDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousDir;
		}
		rmSync(altDir, { recursive: true, force: true });
	});
	process.env.PI_CODING_AGENT_DIR = altDir;
	assert.equal(ANTHROPIC_TOGGLE.statePath(), join(altDir, "anthropic-fast.json"));
	assert.equal(OPENAI_TOGGLE.statePath(), join(altDir, "openai-codex-fast.json"));
	assert.equal(XAI_TOGGLE.statePath(), join(altDir, "xai-fast.json"));
	assert.equal(googleTierStatePath(), join(altDir, "google-tier.json"));

	stateFileRenames.length = 0;
	writeEnabled(ANTHROPIC_TOGGLE.statePath(), true);
	await commandFor(commands, "google-tier").handler("priority", uiCtx(gatewayGoogle));
	assert.equal(
		stateFileRenames.length,
		2,
		"both writeEnabled and google-tier must commit via renameSync",
	);
	const [firstRename, secondRename] = stateFileRenames;
	assert.ok(firstRename !== undefined && secondRename !== undefined);
	assert.equal(firstRename.to, join(altDir, "anthropic-fast.json"));
	assert.match(firstRename.from, /\.tmp$/);
	assert.equal(secondRename.to, join(altDir, "google-tier.json"));
	assert.match(secondRename.from, /\.tmp$/);
	assert.deepEqual(readdirSync(altDir).sort(), ["anthropic-fast.json", "google-tier.json"]);
	if (process.platform !== "win32") {
		assert.equal(statSync(join(altDir, "anthropic-fast.json")).mode & 0o777, 0o600);
		assert.equal(statSync(join(altDir, "google-tier.json")).mode & 0o777, 0o600);
	}

	const prior = readFileSync(join(altDir, "anthropic-fast.json"), "utf8");
	renameFailure = Object.assign(new Error("simulated rename failure"), { code: "EXDEV" });
	assert.throws(() => writeEnabled(ANTHROPIC_TOGGLE.statePath(), false), { code: "EXDEV" });
	assert.equal(readFileSync(join(altDir, "anthropic-fast.json"), "utf8"), prior);
	assert.deepEqual(readdirSync(altDir).sort(), ["anthropic-fast.json", "google-tier.json"]);

	// The state watcher must rebind cleanly and refresh footer immediately when
	// PI_CODING_AGENT_DIR changes without requiring a new session_start.
	process.env.PI_CODING_AGENT_DIR = previousDir;
	writeFileSync(join(agentDir, "google-tier.json"), JSON.stringify({ tier: "standard" }));
	await runHandlers("session_start", {}, uiCtx(gatewayGoogle));
	assert.equal(openStateWatchers.size, 1);
	assert.equal(status.get("google-tier"), undefined);
	process.env.PI_CODING_AGENT_DIR = altDir;
	writeFileSync(join(altDir, "google-tier.json"), JSON.stringify({ tier: "priority" }));
	await runHandlers("before_provider_request", { payload: { config: {} } }, uiCtx(gatewayGoogle));
	assert.equal(openStateWatchers.size, 1, "rebound watcher must replace the prior handle");
	assert.equal(
		status.get("google-tier"),
		"accent:Google priority",
		"rebinding on PI_CODING_AGENT_DIR switch must update footer immediately",
	);
	const altProbe = ".watcher-probe";
	let altReady = false;
	for (const altWatcher of openStateWatchers) {
		altWatcher.on("change", (_event, filename: unknown) => {
			if (filename === altProbe) {
				altReady = true;
			}
		});
	}
	await waitFor(() => {
		if (altReady) {
			return true;
		}
		writeFileSync(join(altDir, altProbe), "{}\n");
		return false;
	}, "rebound altDir watcher readiness");
	const altExternal = join(altDir, ".external-google-tier");
	writeFileSync(altExternal, JSON.stringify({ tier: "flex" }));
	realRenameSync(altExternal, join(altDir, "google-tier.json"));
	await waitFor(
		() => status.get("google-tier") === "accent:Google flex",
		"rebound Google watcher refresh in altDir",
	);
	const oldExternal = join(agentDir, ".external-google-tier");
	writeFileSync(oldExternal, JSON.stringify({ tier: "priority" }));
	realRenameSync(oldExternal, join(agentDir, "google-tier.json"));
	await delay(80);
	assert.equal(
		status.get("google-tier"),
		"accent:Google flex",
		"writes to old agentDir after rebind must not overwrite active footer",
	);
	await runHandlers("session_shutdown", {}, uiCtx(gatewayGoogle));
	assert.equal(openStateWatchers.size, 0);
});

await test("session agentDir isolates every command, request, and watcher from the process default", async (t) => {
	const first = mkdtempSync(join(agentDir, "sdk-a-"));
	const second = mkdtempSync(join(agentDir, "sdk-b-"));
	const manager = SessionManager.inMemory(first);
	const scoped = (model: unknown, dir = first) => ({ ...uiCtx(model, manager), agentDir: dir });
	const send = async (model: unknown, dir: string) => {
		for (const handler of handlers.before_provider_request ?? []) {
			const result = await handler({ payload: { model: astra.id } }, scoped(model, dir));
			if (result !== undefined) {
				return requireRecord(result, "tier payload").service_tier;
			}
		}
		return;
	};
	t.after(async () => {
		flags.set("fast", false);
		await runHandlers("session_shutdown", {}, scoped(astra));
	});
	flags.set("fast", true);
	await runHandlers("session_start", { reason: "startup" }, scoped(astra));
	flags.set("fast", false);
	assert.equal(await send(astra, first), "priority");
	await commandFor(commands, "ultrafast").handler("on", scoped(astra));
	await commandFor(commands, "xai-fast").handler("on", scoped(MODELS.xai));
	await commandFor(commands, "google-tier").handler("flex", scoped(googleNeon));
	await commandFor(commands, "anthropic-fast").handler("on", scoped(nativeOpus));
	assert.deepEqual(readdirSync(first).sort(), [
		"anthropic-fast.json",
		"google-tier.json",
		"openai-codex-fast.json",
		"xai-fast.json",
	]);
	const fast = await fastRequest(nativeOpus.provider, nativeOpus.id);
	assert.equal(fast.payload?.speed, "fast");
	assert.ok(fast.beta.includes("fast-mode-2026-02-01"));
	for (const [model, tier] of [
		[astra, "ultrafast"],
		[MODELS.xai, "priority"],
		[googleNeon, "flex"],
	] as const) {
		assert.equal(await send(model, first), tier);
		assert.equal(await send(model, second), undefined);
	}
	assert.equal(openStateWatchers.size, 1);
	assert.equal(stateDirWatches.mock.calls.at(-1)?.arguments[0], second);
	assert.equal(status.get("google-tier"), undefined);
	await runHandlers("session_start", { reason: "resume" }, scoped(nativeOpus, second));
	assert.equal((await fastRequest(nativeOpus.provider, nativeOpus.id)).payload?.speed, undefined);
	assert.equal(status.get("anthropic-fast"), undefined);
	await runHandlers("session_start", { reason: "resume" }, scoped(googleNeon));
	assert.equal(status.get("google-tier"), "accent:Google flex");
	assert.equal(stateDirWatches.mock.calls.at(-1)?.arguments[0], first);
	assert.deepEqual(readdirSync(second), []);
});

await test("portable tier transforms preserve untouched inputs and share native wire gates", async () => {
	const { applyOpenAiOrXaiTierToPayload: apply, applyGoogleTierToPayload: google } =
		await import("../extensions/fast-mode-payload.ts");
	const payload = Object.freeze({ model: astra.id, config: Object.freeze({ temperature: 0 }) });
	assert.deepEqual(apply(payload, astra, "ultrafast"), { ...payload, service_tier: "ultrafast" });
	assert.deepEqual(apply(payload, MODELS.xai, "priority"), {
		...payload,
		service_tier: "priority",
	});
	assert.equal(apply(payload, MODELS.anthropicOpus, "priority"), payload);
	assert.equal(apply(payload, { ...astra, api: "anthropic-messages" }, "priority"), payload);
	assert.equal(apply(payload, astra, undefined), payload);
	assert.equal(apply(payload, astra, "fast"), payload);
	assert.deepEqual(google(payload, googleNeon, "flex"), { ...payload, service_tier: "flex" });
	assert.deepEqual(google(payload, googleCarbon, "priority"), {
		...payload,
		config: { temperature: 0, serviceTier: "priority" },
	});
	assert.equal(google(payload, MODELS.openai, "priority"), payload);
	assert.equal(google(payload, googleCarbon, undefined), payload);
});

await test("inactive route notices explain why simple toggles do not apply", async (t) => {
	const dir = mkdtempSync(join(agentDir, "inactive-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scoped = (model: unknown) => ({
		...uiCtx(model, SessionManager.inMemory(dir)),
		agentDir: dir,
	});
	await commandFor(commands, "anthropic-fast").handler("on", scoped(MODELS.copilotOpus));
	assert.equal(notices.at(-1), "Anthropic fast mode ON (inactive on this model)");
	await commandFor(commands, "xai-fast").handler("on", scoped(MODELS.openai));
	assert.equal(notices.at(-1), "xAI fast mode ON (inactive on this model)");
	await commandFor(commands, "codex-fast").handler("on", scoped(MODELS.anthropicOpus));
	assert.equal(notices.at(-1), "OpenAI priority requests ON (inactive on this model)");
	await commandFor(commands, "codex-fast").handler("status", scoped(MODELS.anthropicOpus));
	assert.match(
		notices.at(-1) ?? "",
		/shared: priority; session: inherit; effective: priority \(unavailable on this route\)/,
	);
	await commandFor(commands, "anthropic-fast").handler("off", scoped(MODELS.copilotOpus));
	assert.equal(notices.at(-1), "Anthropic fast mode OFF");
	await commandFor(commands, "xai-fast").handler("off", scoped(MODELS.openai));
	assert.equal(notices.at(-1), "xAI fast mode OFF");
	await commandFor(commands, "codex-fast").handler("off", scoped(MODELS.anthropicOpus));
	assert.equal(notices.at(-1), "OpenAI priority requests OFF");
	await commandFor(commands, "anthropic-fast").handler("off", scoped(nativeOpus));
	assert.equal(notices.at(-1), "Anthropic fast mode OFF");
	await commandFor(commands, "xai-fast").handler("off", scoped(MODELS.xai));
	assert.equal(notices.at(-1), "xAI fast mode OFF");
	await commandFor(commands, "codex-fast").handler("off", scoped(MODELS.openai));
	assert.equal(notices.at(-1), "OpenAI priority requests OFF");
});

await test("invalid headless startup flags block input on non-OpenAI routes", async () => {
	const fresh = await discoverAndLoadExtensions(
		[join(import.meta.dirname, "../extensions/fast-mode.ts")],
		agentDir,
		agentDir,
	);
	assert.deepEqual(fresh.errors, []);
	const freshHandlers = drivenHandlers(soleExtension(fresh));
	fresh.runtime.flagValues.set("ultrafast", true);
	let shutdowns = 0;
	const ctx = {
		...uiCtx(gatewayOpus, SessionManager.inMemory(agentDir)),
		hasUI: false,
		shutdown: () => {
			shutdowns += 1;
		},
	};
	const errors: string[] = [];
	const originalError = console.error;
	const initialExitCode = process.exitCode;
	console.error = (...args: unknown[]) => {
		errors.push(args.join(" "));
	};
	try {
		await handlerFor(freshHandlers, "session_start")({ reason: "startup" }, ctx);
		assert.equal(shutdowns, 1);
		assert.equal(process.exitCode, 1);
		assert.deepEqual(
			await handlerFor(freshHandlers, "input")({}, ctx),
			{ action: "handled" },
			"headless startup errors must block non-OpenAI routes too",
		);
		assert.match(errors.join("\n"), /Ultrafast requires/);
		assert.equal(
			await handlerFor(freshHandlers, "input")({ source: "extension" }, ctx),
			undefined,
			"extension-sourced input stays untouched",
		);
	} finally {
		console.error = originalError;
		process.exitCode = initialExitCode;
		await handlerFor(freshHandlers, "session_shutdown")({ reason: "quit" }, ctx);
	}
});

await test("createStateWatcher stop({ abandon: true }) detaches and unrefs without calling close()", (t) => {
	const dir = mkdtempSync(join(agentDir, "abandon-watcher-"));
	let changes = 0;
	const sw = createStateWatcher(
		() => [join(dir, "state.json")],
		() => {
			changes += 1;
		},
	);
	sw.start(true);
	assert.equal(openStateWatchers.size, 1);
	const [abandoned] = openStateWatchers;
	assert.ok(abandoned);
	const closeSpy = t.mock.method(abandoned, "close");
	const removeAllSpy = t.mock.method(abandoned, "removeAllListeners");
	const unrefSpy = t.mock.method(abandoned, "unref");
	try {
		sw.stop({ abandon: true });
		assert.equal(closeSpy.mock.callCount(), 0, "abandon must not call FSWatcher.close()");
		assert.equal(openStateWatchers.has(abandoned), true);
		assert.equal(removeAllSpy.mock.callCount(), 1, "abandon must remove all watcher listeners");
		assert.equal(unrefSpy.mock.callCount(), 1, "abandon must unref the watcher");
		assert.equal(abandoned.listenerCount("change"), 0);
		assert.equal(abandoned.listenerCount("error"), 1);
		assert.doesNotThrow(
			() => abandoned.emit("error", new Error("EIO")),
			"abandoned watcher must swallow subsequent error events",
		);
		abandoned.emit("change", "change", "state.json");
		assert.equal(changes, 0, "abandoned watcher must not invoke onChange");
	} finally {
		abandoned.close();
	}

	for (const stopArg of [undefined, { abandon: false }] as const) {
		sw.start(true);
		const [closedWatcher] = openStateWatchers;
		assert.ok(closedWatcher);
		const closedSpy = t.mock.method(closedWatcher, "close");
		sw.stop(stopArg);
		assert.equal(closedSpy.mock.callCount(), 1, "non-abandon stop must call FSWatcher.close()");
		assert.equal(openStateWatchers.size, 0);
	}
});

async function withPlatform(platform: NodeJS.Platform, fn: () => Promise<void>): Promise<void> {
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	assert.ok(originalPlatform);
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	try {
		await fn();
	} finally {
		Object.defineProperty(process, "platform", originalPlatform);
	}
}

await test("session_shutdown closes FSWatcher for unmarked or non-darwin teardown", async () => {
	await withPlatform("darwin", async () => {
		for (const event of [
			{ reason: "quit", processExiting: false },
			{ reason: "reload" },
			{ reason: "new" },
			{ reason: "resume" },
			{ reason: "fork" },
		] as const) {
			await runHandlers("session_start", { reason: "startup" }, uiCtx(gatewayOpus));
			assert.equal(openStateWatchers.size, 1);
			await runHandlers("session_shutdown", event, uiCtx(gatewayOpus));
			assert.equal(
				openStateWatchers.size,
				0,
				`darwin shutdown (${JSON.stringify(event)}) must close the FSWatcher`,
			);
		}
	});

	await withPlatform("linux", async () => {
		await runHandlers("session_start", { reason: "startup" }, uiCtx(gatewayOpus));
		assert.equal(openStateWatchers.size, 1);
		await runHandlers(
			"session_shutdown",
			{ reason: "quit", processExiting: true },
			uiCtx(gatewayOpus),
		);
		assert.equal(
			openStateWatchers.size,
			0,
			"non-darwin processExiting quit must still close the FSWatcher",
		);
	});
});

for (const [name, cliExit] of [
	["SDK disposal", false],
	["CLI-style disposal", true],
] as const) {
	await test(`AgentSessionRuntime ${name} releases fast-mode's darwin FSWatcher`, async (t) => {
		const shutdownEvents: SessionShutdownEvent[] = [];
		const runtime = await createAgentSessionRuntime(
			async ({ cwd, agentDir: runtimeAgentDir, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd,
					agentDir: runtimeAgentDir,
					settingsManager: SettingsManager.inMemory(),
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						additionalExtensionPaths: [join(import.meta.dirname, "../extensions/fast-mode.ts")],
						extensionFactories: [
							(pi) => {
								pi.on("session_shutdown", (event) => {
									shutdownEvents.push(event);
								});
							},
						],
					},
				});
				return {
					...(await createAgentSessionFromServices({ services, sessionManager })),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd: agentDir, agentDir, sessionManager: SessionManager.inMemory(agentDir) },
		);
		let disposalStarted = false;
		t.after(async () => {
			if (!disposalStarted) {
				await runtime.dispose();
			}
		});
		try {
			await runtime.session.bindExtensions({
				mode: "tui",
				uiContext: runtime.session.extensionRunner.createContext().ui,
				onError: ({ error }) => assert.fail(error),
			});
			assert.equal(openStateWatchers.size, 1);
			const [runtimeWatcher] = openStateWatchers;
			assert.ok(runtimeWatcher);
			const close = t.mock.method(runtimeWatcher, "close");
			const unref = t.mock.method(runtimeWatcher, "unref");
			const detach = t.mock.method(runtimeWatcher, "removeAllListeners");
			await withPlatform("darwin", async () => {
				disposalStarted = true;
				if (cliExit) {
					// Fitch Pi's unmanaged CLI passes a disposition callback and the exit marker.
					// Official Pi declares no parameters and ignores the extra options at runtime.
					const dispose: (options: {
						disposition: () => undefined;
						processExiting: true;
					}) => Promise<void> = runtime.dispose.bind(runtime);
					await dispose({ disposition: () => undefined, processExiting: true });
				} else {
					await runtime.dispose();
				}
			});

			assert.equal(shutdownEvents.length, 1);
			const [observed] = shutdownEvents;
			assert.ok(observed);
			assert.equal(observed.reason, "quit");
			const marker: unknown = "processExiting" in observed ? observed.processExiting : undefined;
			const processExiting = marker === true;
			if (!cliExit) {
				assert.equal(processExiting, false, "SDK disposal must not mark process exit");
			} else if (process.env.PI_COMPAT_HOST === "fork") {
				assert.equal(processExiting, true, "Fitch Pi must emit the process exit marker");
			}

			if (processExiting) {
				assert.equal(close.mock.callCount(), 0, "process exit must not close the darwin watcher");
				assert.equal(unref.mock.callCount(), 1);
				assert.equal(detach.mock.callCount(), 1);
				assert.equal(runtimeWatcher.listenerCount("change"), 0);
				assert.equal(runtimeWatcher.listenerCount("error"), 1);
				assert.doesNotThrow(() => runtimeWatcher.emit("error", new Error("EIO")));
			} else {
				assert.equal(close.mock.callCount(), 1, "unmarked disposal must close the watcher");
				assert.equal(openStateWatchers.size, 0);
			}
		} finally {
			for (const remainingWatcher of openStateWatchers) {
				remainingWatcher.close();
			}
		}
	});
}

await test("restoreSessionOpenAIMode scans entries in reverse without allocating via toReversed()", (t) => {
	const manager = SessionManager.inMemory(agentDir);
	const sessionId = manager.getSessionId();
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "ultrafast" });
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId: "foreign-session", mode: "off" });
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "off" });
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "ultrafast" });
	manager.appendCustomEntry("unrelated-entry", { ok: true });

	let toReversedCalls = 0;
	const realGetEntries = manager.getEntries.bind(manager);
	t.mock.method(manager, "getEntries", (...args: Parameters<typeof manager.getEntries>) => {
		const entries = realGetEntries(...args);
		Object.defineProperty(entries, "toReversed", {
			configurable: true,
			value() {
				toReversedCalls += 1;
				return [...entries].reverse();
			},
		});
		return entries;
	});

	assert.equal(restoreSessionOpenAIMode({ sessionManager: manager }), "ultrafast");
	assert.equal(toReversedCalls, 0);

	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: null });
	assert.equal(restoreSessionOpenAIMode({ sessionManager: manager }), undefined);
	assert.equal(toReversedCalls, 0);

	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "off" });
	assert.equal(restoreSessionOpenAIMode({ sessionManager: manager }), "off");
	assert.equal(toReversedCalls, 0);
});

console.log(
	JSON.stringify({
		ok: true,
		anthropicFast: "wire-verified on direct+gateway opus",
		betaHeader: "fetch-time append preserves existing markers",
		prebuiltClient: "stays standard speed",
		openaiFast:
			"native registered hook + gateway Responses wire: supported o3/o4-mini aliases/snapshots only",
		openaiUltrafast:
			"native OpenAI and rotation wire; no direct Codex Ultrafast; returned tier status; shared and session overrides; resume/reload/tree/fork isolation; explicit startup policy",
		xaiFast: "provider-gated priority",
		googleTiers: "native Google SDK wire on direct and gateway routes; persisted shared state",
		footer: "eligibility-scoped incl. proxy exclusion",
		watchers: "released",
	}),
);
