import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import type {
	AgentSession,
	createAgentSession as CreateAgentSessionFn,
	DefaultResourceLoader,
	ExtensionError,
	ExtensionFactory,
	ModelRegistry,
	ModelRuntime,
	ProviderModelConfig,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
	contentText as ContentTextFn,
	fauxAssistantMessage as FauxAssistantMessageFn,
	InMemoryCredentialStore as InMemoryCredentialStoreCtor,
} from "@earendil-works/pi-ai";
import {
	disposeSession,
	gate,
	isRecord,
	jsonList,
	jsonString,
	requireRecord,
} from "./test-harness.test-support.ts";

/** The host-selected Pi SDK surface this writer boundary drives. */
type HostSdk = {
	createAgentSession: typeof CreateAgentSessionFn;
	DefaultResourceLoader: typeof DefaultResourceLoader;
	ModelRegistry: typeof ModelRegistry;
	ModelRuntime: typeof ModelRuntime;
	SessionManager: typeof SessionManager;
	SettingsManager: typeof SettingsManager;
};
const isHostSdk = (module: unknown): module is HostSdk =>
	typeof module === "object" &&
	module !== null &&
	"createAgentSession" in module &&
	typeof module.createAgentSession === "function" &&
	"DefaultResourceLoader" in module &&
	typeof module.DefaultResourceLoader === "function" &&
	"ModelRegistry" in module &&
	typeof module.ModelRegistry === "function" &&
	"ModelRuntime" in module &&
	typeof module.ModelRuntime === "function" &&
	"SessionManager" in module &&
	typeof module.SessionManager === "function" &&
	"SettingsManager" in module &&
	typeof module.SettingsManager === "function";

/** The host-selected pi-ai surface the offline writer needs. */
type HostAi = {
	contentText: typeof ContentTextFn;
	fauxAssistantMessage: typeof FauxAssistantMessageFn;
	InMemoryCredentialStore: typeof InMemoryCredentialStoreCtor;
};
const isHostAi = (module: unknown): module is HostAi =>
	typeof module === "object" &&
	module !== null &&
	"contentText" in module &&
	typeof module.contentText === "function" &&
	"fauxAssistantMessage" in module &&
	typeof module.fauxAssistantMessage === "function" &&
	"InMemoryCredentialStore" in module &&
	typeof module.InMemoryCredentialStore === "function";

/** The chat variant of a registered provider model (the union member with reasoning). */
type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

export const writerApis = [
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
] as const;
type WriterApi = (typeof writerApis)[number];
type HeldRequest = { started: ReturnType<typeof gate>; release: ReturnType<typeof gate> };
type DialogAction = string | (() => string | Promise<string>);
type WireRequest = Record<string, unknown>;
type RegisteredModel = NonNullable<ReturnType<ModelRegistry["find"]>>;

type WriterBoundary = {
	sdk: HostSdk;
	ai: HostAi;
	temp: string;
	cwd: string;
	configPath: string;
	registry: ModelRegistry;
	runtime: ModelRuntime;
	providerConfig: Parameters<ModelRegistry["registerProvider"]>[1];
	writerModels: ChatModelConfig[];
	model: RegisteredModel;
	open: (
		manager?: SessionManager,
		model?: RegisteredModel,
		tools?: string[],
	) => Promise<AgentSession>;
	close: (session: AgentSession) => Promise<void>;
	requests: WireRequest[];
	request: (index?: number) => WireRequest;
	wireMessages: (body: WireRequest) => unknown[];
	wirePrompt: (body: WireRequest) => string;
	wireTask: (index?: number) => string;
	effortOf: (body: WireRequest) => string | undefined;
	origins: string[];
	identities: unknown[];
	holdRequest: () => HeldRequest;
	persist: (manager: SessionManager, name: string) => string;
	failingModelIds: Set<unknown>;
	replies: string[];
	actions: DialogAction[];
	previews: string[];
	revisionNotes: string[];
	notices: Array<{ text: string; level: string | undefined }>;
	expectSendError: () => Promise<ExtensionError>;
	uiState: { editorText: string };
};

export const systemInstructions = "CURRENT_WRITER_INSTRUCTIONS";
export const writerReply = "WRITER_REPLY";
export const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=";

function responsesReply(reply: string): Response {
	const item =
		reply === "CALL_ENABLE_PERSISTENT"
			? {
					type: "function_call",
					id: "fc_enable",
					call_id: "call_enable",
					name: "enable_persistent",
					arguments: "{}",
					status: "completed",
				}
			: {
					id: "msg_writer",
					type: "message",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: reply, annotations: [] }],
				};
	const events = [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, ...(item.type === "message" ? { content: [] } : { arguments: "" }) },
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: "resp_writer",
				status: "completed",
				output: [item],
				usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
			},
		},
	];
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

export async function createWriterBoundary(
	t: TestContext,
	api: WriterApi,
	extensionFactories: ExtensionFactory[] = [],
): Promise<WriterBoundary> {
	const root = resolve(import.meta.dirname, "../..");
	const host = resolve(
		process.argv[2] ??
			dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))),
	);
	const responses = api !== "openai-completions";
	const hostRequire = createRequire(join(host, "package.json"));
	const sdkPath = join(host, "dist/index.js");
	if (process.env["PI_COMPAT_EXPECTED_PACKAGE_DIR"] !== undefined) {
		assert.equal(realpathSync(host), realpathSync(process.env["PI_COMPAT_EXPECTED_PACKAGE_DIR"]));
	}
	if (process.env["PI_HOST_INDEX"] !== undefined) {
		assert.equal(realpathSync(sdkPath), realpathSync(process.env["PI_HOST_INDEX"]));
	}
	if (process.env["PI_COMPAT_EXPECTED_VERSION"] !== undefined) {
		assert.equal(
			requireRecord(
				JSON.parse(readFileSync(join(host, "package.json"), "utf8")),
				"host package.json",
			)["version"],
			process.env["PI_COMPAT_EXPECTED_VERSION"],
		);
	}
	const aiRootBases = hostRequire.resolve.paths("@earendil-works/pi-ai");
	if (aiRootBases === null) {
		throw new Error("could not resolve pi-ai from the host package");
	}
	const aiRoot = aiRootBases
		.map((base) => join(base, "@earendil-works/pi-ai"))
		.find((base) => existsSync(join(base, "package.json")));
	if (aiRoot === undefined) {
		throw new Error("could not locate the host pi-ai package");
	}
	const aiPath = realpathSync(join(aiRoot, "dist/index.js"));
	const temp = mkdtempSync(join(tmpdir(), "pi-writer-boundary-"));
	const agentDir = join(temp, "agent");
	const cwd = join(temp, "project");
	const configPath = join(agentDir, "write-prompt.json");
	const sessions = new Set<AgentSession>();
	const close = async (session: AgentSession): Promise<void> => {
		sessions.delete(session);
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			await disposeSession(session);
		}
	};
	const env = { PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: host, PI_OFFLINE: "1" };
	const previousEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
	t.after(async () => {
		try {
			for (const session of sessions) {
				await close(session);
			}
		} finally {
			for (const [key, value] of previousEnv) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
			rmSync(temp, { recursive: true, force: true });
		}
	});
	mkdirSync(agentDir);
	mkdirSync(cwd);
	Object.assign(process.env, env);
	const sdkModule: unknown = await import(pathToFileURL(sdkPath).href);
	if (!isHostSdk(sdkModule)) {
		throw new Error("host Pi SDK did not expose the expected session surface");
	}
	const sdk = sdkModule;
	const aiModule: unknown = await import(pathToFileURL(aiPath).href);
	if (!isHostAi(aiModule)) {
		throw new Error("host pi-ai did not expose the writer surface");
	}
	const ai = aiModule;
	const requests: Record<string, unknown>[] = [];
	const identities: unknown[] = [];
	const origins: string[] = [];
	const replies: string[] = [];
	const failingModelIds = new Set<unknown>();
	let holdNextRequest: HeldRequest | undefined;
	const actions: DialogAction[] = [];
	const previews: string[] = [];
	const revisionNotes: string[] = [];
	const notices: Array<{ text: string; level: string | undefined }> = [];
	let receiveSendError: ((error: ExtensionError) => void) | undefined;
	const expectSendError = (): Promise<ExtensionError> => {
		assert.equal(receiveSendError, undefined, "a send error is already expected");
		const { promise, resolve: receive } = Promise.withResolvers<ExtensionError>();
		receiveSendError = receive;
		return promise;
	};
	const uiState = { editorText: "" };
	t.mock.property(globalThis, "WebSocket", undefined);
	// Exercise the native serializers without allowing any network request.
	t.mock.method(
		globalThis,
		"fetch",
		async (
			url: Parameters<typeof fetch>[0],
			init?: Parameters<typeof fetch>[1],
		): Promise<Response> => {
			let path: string;
			if (api === "openai-codex-responses") {
				path = "codex/responses";
			} else if (responses) {
				path = "responses";
			} else {
				path = "chat/completions";
			}
			if (typeof url !== "string") {
				throw new Error("fixture expected a string request URL");
			}
			assert.ok(
				["writer.invalid", "alternate-writer.invalid"].some(
					(endpoint) => url === `https://${endpoint}/v1/${path}`,
				),
			);
			origins.push(new URL(url).hostname);
			if (init === undefined) {
				throw new Error("fixture capture lost its request init");
			}
			const headers = new Headers(init.headers);
			let bodyText: string;
			if (headers.get("content-encoding") === "zstd") {
				if (!(init.body instanceof Uint8Array) && !(init.body instanceof ArrayBuffer)) {
					throw new Error("zstd capture expected compressed bytes");
				}
				bodyText = zstdDecompressSync(init.body).toString();
			} else {
				if (typeof init.body !== "string") {
					throw new Error("fixture capture expected a string body");
				}
				bodyText = init.body;
			}
			requests.push(requireRecord(JSON.parse(bodyText), "captured request"));
			// The provider-visible session: OpenAI's cache key, or the Completions affinity header.
			const captured = requests.at(-1);
			if (captured === undefined) {
				throw new Error("captured request missing");
			}
			identities.push(responses ? captured["prompt_cache_key"] : headers.get("x-session-affinity"));
			if (failingModelIds.has(captured["model"])) {
				return new Response("Synthetic writer unavailable", { status: 400 });
			}
			if (holdNextRequest !== undefined) {
				const hold = holdNextRequest;
				holdNextRequest = undefined;
				hold.started.open();
				await hold.release.promise;
			}
			const reply = replies.shift() ?? writerReply;
			if (responses) {
				return responsesReply(reply);
			}
			const chunk = {
				id: "writer-response",
				object: "chat.completion.chunk",
				created: 1,
				model: "writer",
				choices: [
					{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: "stop" },
				],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	);
	const runtime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const registry = new sdk.ModelRegistry(runtime);
	const writerModels: ChatModelConfig[] = ["writer", "override"].map((id) => ({
		id,
		name: id === "override" ? "Override Writer" : id,
		reasoning: true,
		thinkingLevelMap: { off: "none", high: "high" },
		input: ["text", "image"],
		contextWindow: 100000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}));
	if (!responses) {
		for (const entry of writerModels) {
			entry.compat = { sendSessionAffinityHeaders: true };
		}
	}
	const providerConfig: Parameters<ModelRegistry["registerProvider"]>[1] = {
		api,
		baseUrl: "https://writer.invalid/v1",
		apiKey: `synthetic.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } })).toString("base64")}.synthetic`,
		models: writerModels,
	};
	registry.registerProvider("writer-boundary", providerConfig);
	registry.registerProvider("alternate-writer", {
		...providerConfig,
		baseUrl: "https://alternate-writer.invalid/v1",
	});
	const model = registry.find("writer-boundary", "writer");
	assert.ok(model !== undefined, "writer-boundary model missing");
	const settingsManager = sdk.SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
	});
	const open = async (
		sm = sdk.SessionManager.inMemory(cwd),
		selectedModel = model,
		tools: string[] = [],
	): Promise<AgentSession> => {
		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			additionalExtensionPaths: [join(root, "extensions/write-prompt.ts")],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPromptOverride: () => systemInstructions,
			extensionFactories,
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const { session } = await sdk.createAgentSession({
			cwd,
			agentDir,
			model: selectedModel,
			modelRuntime: runtime,
			resourceLoader: loader,
			settingsManager,
			sessionManager: sm,
			tools,
		});
		sessions.add(session);
		session.setThinkingLevel("high");
		const ui = session.extensionRunner.createContext().ui;
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...ui,
				notify: (text, level) => {
					notices.push({ text, level });
				},
				select: async (text) => {
					previews.push(text);
					const action = actions.shift();
					assert.ok(action !== undefined, "unexpected writer dialog");
					return typeof action === "function" ? action() : action;
				},
				editor: async () => revisionNotes.shift() ?? "FOLLOWUP_SENTINEL",
				setEditorText: (text) => {
					uiState.editorText = text;
				},
				getEditorText: () => uiState.editorText,
			},
			onError: (error) => {
				if (error.event === "send_user_message" && receiveSendError !== undefined) {
					const receive = receiveSendError;
					receiveSendError = undefined;
					receive(error);
				} else {
					throw new Error(error.error);
				}
			},
		});
		return session;
	};
	const request = (index = -1) => requireRecord(requests.at(index), "writer request");
	const wireMessages = (body: Record<string, unknown>) =>
		jsonList(responses ? body["input"] : body["messages"], "request messages");
	const wirePrompt = (body: Record<string, unknown>): string => {
		const head = requireRecord(wireMessages(body)[0], "leading instruction message");
		assert.ok(head["role"] === "system" || head["role"] === "developer");
		return jsonString(head["content"], "leading instruction content");
	};
	const wireTask = (index = -1): string => {
		const body = request(index);
		const messages = wireMessages(body);
		const task = requireRecord(messages.at(-1), "last writer message");
		assert.equal(task["role"], "user");
		if (typeof task["content"] === "string") {
			return task["content"];
		}
		const parts = jsonList(task["content"], "writer task content");
		assert.equal(parts.length, 1);
		return jsonString(requireRecord(parts[0], "writer task part")["text"], "writer task text");
	};
	const effortOf = (body: WireRequest): string | undefined => {
		if (responses) {
			const reasoning = body["reasoning"];
			return isRecord(reasoning) && typeof reasoning["effort"] === "string"
				? reasoning["effort"]
				: undefined;
		}
		return typeof body["reasoning_effort"] === "string" ? body["reasoning_effort"] : undefined;
	};
	const holdRequest = (): HeldRequest => {
		const pending = { started: gate(), release: gate() };
		holdNextRequest = pending;
		return pending;
	};
	const persist = (manager: SessionManager, name: string) => {
		const file = join(temp, name);
		writeFileSync(
			file,
			[manager.getHeader(), ...manager.getBranch()]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		return file;
	};
	return {
		sdk,
		ai,
		temp,
		cwd,
		configPath,
		registry,
		runtime,
		providerConfig,
		writerModels,
		model,
		open,
		close,
		requests,
		request,
		wireMessages,
		wirePrompt,
		wireTask,
		effortOf,
		origins,
		identities,
		holdRequest,
		persist,
		failingModelIds,
		replies,
		actions,
		previews,
		revisionNotes,
		notices,
		expectSendError,
		uiState,
	};
}
