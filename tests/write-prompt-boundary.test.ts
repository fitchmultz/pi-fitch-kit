#!/usr/bin/env node
// Optional argument: another installed/built pi-coding-agent package root.
// Use the host's native extension loader and completion/HTTP serializer, not a mocked complete().
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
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
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

import type {
	AgentSession,
	createAgentSession as CreateAgentSessionFn,
	DefaultResourceLoader,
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
	TextContent,
	ThinkingContent,
	ToolCall,
} from "@earendil-works/pi-ai";
import {
	disposeSession,
	gate,
	isRecord,
	jsonList,
	jsonString,
	requireRecord,
} from "./support/test-harness.test-support.ts";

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

/** A held request: opened when it starts, released by the test. */
type HeldRequest = { started: ReturnType<typeof gate>; release: ReturnType<typeof gate> };

const root = resolve(import.meta.dirname, "..");
const host =
	process.argv[2] !== undefined
		? resolve(process.argv[2])
		: dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const apis = ["openai-completions", "openai-responses", "openai-codex-responses"];
const api = process.argv[3];
if (api === undefined) {
	// Own the route fixtures here so the parent can clean them up after killing a child.
	const routeTemp = mkdtempSync(join(tmpdir(), "pi-writer-routes-"));
	const children: { child: ChildProcess; closed: Promise<Error | undefined> }[] = [];
	try {
		await Promise.all(
			apis.map(async (route) => {
				const child = spawn(process.execPath, [import.meta.filename, host, route], {
					env: { ...process.env, TMPDIR: routeTemp, TEMP: routeTemp, TMP: routeTemp },
					stdio: "inherit",
					timeout: 60_000,
					killSignal: "SIGKILL",
				});
				const closed = new Promise<Error | undefined>((resolveChild) => {
					let spawnError: Error | undefined;
					child.once("error", (error) => {
						spawnError = error;
					});
					child.once("close", (code, signal) => {
						resolveChild(
							spawnError ??
								(code === 0
									? undefined
									: new Error(
											`write-prompt-boundary failed for ${route}: exit=${String(code)} signal=${String(signal)}`,
										)),
						);
					});
				});
				children.push({ child, closed });
				const error = await closed;
				if (error !== undefined) {
					throw error;
				}
			}),
		);
	} finally {
		for (const { child } of children) {
			if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
		}
		await Promise.all(children.map(({ closed }) => closed));
		rmSync(routeTemp, { recursive: true, force: true });
	}
	process.exit(0);
}
assert.ok(apis.includes(api));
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
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
const agentDir = join(temp, "agent");
const cwd = join(temp, "project");
const otherProject = join(temp, "other-project");
mkdirSync(agentDir);
mkdirSync(cwd);
mkdirSync(otherProject);
process.env["PI_CODING_AGENT_DIR"] = agentDir;
process.env["PI_PACKAGE_DIR"] = host;
process.env["PI_OFFLINE"] = "1";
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
const requests: Array<Record<string, unknown>> = [];
const identities: unknown[] = [];
const requestOrigins: string[] = [];
const replies: string[] = [];
const failingModelIds = new Set<unknown>();
let holdNextRequest: HeldRequest | undefined;
let holdAgentStart: HeldRequest | undefined;
let holdContinuation: HeldRequest | undefined;
let enablePersistent: (() => void) | undefined;
const originalFetch = globalThis.fetch;
// Keep the writer's raw request options unchanged. Native auto transport falls
// back to our fake HTTP endpoint when WebSockets are unavailable.
const socket = mock.property(globalThis, "WebSocket", undefined);
assert.equal(globalThis.WebSocket, undefined);
const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=";
const encrypted = {
	type: "reasoning",
	id: "rs_history",
	summary: [],
	encrypted_content: "SYNTHETIC_ENCRYPTED_REASONING",
};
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
// No request can leave the process. Only the fake endpoint is accepted.
globalThis.fetch = async (
	url: Parameters<typeof fetch>[0],
	init: Parameters<typeof fetch>[1],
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
	requestOrigins.push(new URL(url).hostname);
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
	const reply = replies.shift() ?? "WRITER_REPLY";
	if (responses) {
		return responsesReply(reply);
	}
	const chunk = {
		id: "writer-response",
		object: "chat.completion.chunk",
		created: 1,
		model: "writer",
		choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: "stop" }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
};
let session: AgentSession | undefined;
const close = async (): Promise<void> => {
	const current = session;
	if (current === undefined) {
		throw new Error("no open session");
	}
	session = undefined;
	try {
		await current.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		await disposeSession(current);
	}
};
let loader: DefaultResourceLoader | undefined;
const notices: Array<{ text: string; level: string | undefined }> = [];
const actions: Array<string | (() => string | Promise<string>)> = [];
const revisionNotes: string[] = [];
const lifecycle: string[] = [];
const sendErrors: unknown[] = [];
const inputs: unknown[] = [];
let editorText = "";
let expectedDraft = "WRITER_REPLY";
const sentinel = "CURRENT_WRITER_INSTRUCTIONS";
const systemInstructions = `${sentinel}\nDefault to 1–3 short sentences in chat.`;
const forcedPrompt = "FORCED_WRITER_INSTRUCTIONS";
const quotedPersistent = "Quoted <persistent_mode>example</persistent_mode>";
const simulatedBudget = "Rolling 24h budget. Use clock and background_command.";
const foregroundSection =
	"<model>\nYou are powered by the model writer (provider: writer-boundary).\n</model>";
const overrideSection =
	"<model>\nYou are powered by the model Override Writer (id: override, provider: writer-boundary).\n</model>";
const astraSection =
	"<model>\nYou are powered by the model gpt-6.3-astra (provider: hosted-writer).\n</model>";
const appendInstructions = `ADDED_WRITER_INSTRUCTIONS\n\nExample identity:\n${foregroundSection}\n\n<cwd>\n${cwd.replaceAll("\\", "/")}\n</cwd>`;
const historicalTool = {
	name: "historical_tool",
	description: "OLD_SCHEMA_SENTINEL",
	parameters: { type: "object", properties: {} },
};
let toolExecutions = 0;
try {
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
	// Positive control: this native serializer really exposes supplied schemas.
	const control = await registry.complete(model, {
		systemPrompt: sentinel,
		tools: [historicalTool],
		messages: [{ role: "user", content: "control", timestamp: 0 }],
	});
	assert.equal(control.stopReason, "stop");
	const controlRequest = requests.at(-1);
	if (controlRequest === undefined) {
		throw new Error("control request missing");
	}
	const controlTool = requireRecord(
		jsonList(controlRequest["tools"], "control tools").at(0),
		"control tool",
	);
	assert.equal(
		responses
			? controlTool["name"]
			: requireRecord(controlTool["function"], "control tool function")["name"],
		"historical_tool",
	);
	assert.match(JSON.stringify(requests.at(-1)), /CURRENT_WRITER_INSTRUCTIONS/);
	// Compare the writer to the native simple API, independently of its config.
	const offControl = await runtime.completeSimple(model, {
		messages: [{ role: "user", content: "off control", timestamp: 0 }],
	});
	assert.equal(offControl.stopReason, "stop");
	const effortOf = (request: Record<string, unknown>): string | undefined => {
		if (responses) {
			const reasoning = request["reasoning"];
			return isRecord(reasoning) && typeof reasoning["effort"] === "string"
				? reasoning["effort"]
				: undefined;
		}
		return typeof request["reasoning_effort"] === "string"
			? request["reasoning_effort"]
			: undefined;
	};
	const nativeOffEffort = effortOf(requireRecord(requests.at(-1), "off control request"));
	const summaryControlOptions = {
		reasoning: "high" as const,
		reasoningSummary: null,
	};
	const summaryControl = await runtime.completeSimple(
		model,
		{ messages: [{ role: "user", content: "summary control", timestamp: 0 }] },
		summaryControlOptions,
	);
	assert.equal(summaryControl.stopReason, "stop");
	const summaryControlBody = requireRecord(requests.at(-1), "summary control request");
	const hostSupportsReasoningSummaryNull =
		responses &&
		isRecord(summaryControlBody["reasoning"]) &&
		summaryControlBody["reasoning"]["summary"] === undefined;
	const manager = sdk.SessionManager.inMemory(cwd);
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { preamble: "OLD_INSTRUCTIONS" },
		toolsAdded: [historicalTool],
		timestamp: 1,
	});
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { preamble: sentinel },
		toolsRemoved: [{ name: "historical_tool" }],
		timestamp: 2,
	});
	manager.appendMessage({ role: "user", content: "CONVERSATION_SENTINEL", timestamp: 3 });
	const assistant = {
		...ai.fauxAssistantMessage("HISTORY_REPLY"),
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
	const historyContent: Array<TextContent | ThinkingContent | ToolCall> = [];
	if (responses) {
		historyContent.push({
			type: "thinking",
			thinking: "",
			thinkingSignature: JSON.stringify(encrypted),
		});
	}
	historyContent.push({
		type: "text",
		text: "HISTORY_REPLY",
		...(responses
			? { textSignature: JSON.stringify({ v: 1, id: "msg_history", phase: "commentary" }) }
			: {}),
	});
	historyContent.push({
		type: "toolCall",
		id: "call-1",
		name: "historical_tool",
		arguments: { query: "ARG_SENTINEL" },
	});
	manager.appendMessage({
		...assistant,
		content: historyContent,
		stopReason: "toolUse",
	});
	manager.appendMessage({
		role: "toolResult",
		toolName: "historical_tool",
		toolCallId: "call-1",
		content: [
			{ type: "text", text: "RESULT_SENTINEL" },
			{ type: "image", data: png, mimeType: "image/png" },
			{ type: "text", text: "AFTER_IMAGE" },
		],
		isError: true,
		timestamp: 4,
	});
	manager.appendMessage({
		role: "system",
		content: "",
		toolsAdded: [historicalTool],
		timestamp: 5,
	});
	const branchLeaf = manager.getLeafId();
	if (branchLeaf === null) {
		throw new Error("history branch leaf missing");
	}
	manager.appendMessage({ role: "user", content: "OFF_BRANCH_SENTINEL", timestamp: 6 });
	manager.branch(branchLeaf);
	const settingsManager = sdk.SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
	});
	loader = new sdk.DefaultResourceLoader({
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
		appendSystemPromptOverride: () => [appendInstructions],
		extensionFactories: [
			(pi) => {
				let hideReader = false;
				pi.registerTool({
					...historicalTool,
					label: "Historical tool",
					execute: async () => {
						toolExecutions++;
						throw new Error("Writer must not execute tools");
					},
				});
				pi.on("session_start", (event) => {
					lifecycle.push(event.reason);
				});
				pi.registerTool({
					name: "enable_persistent",
					label: "Enable Persistent",
					description: "Enable Persistent for the next assistant turn",
					parameters: historicalTool.parameters,
					prepareLoadout: () => (hideReader ? { hiddenDeclarations: ["read"] } : undefined),
					execute: async () => {
						assert.ok(enablePersistent);
						hideReader = true;
						enablePersistent();
						return { content: [{ type: "text", text: "Enabled" }], details: {} };
					},
				});
				pi.on("turn_start", async (event) => {
					const hold = holdContinuation;
					if (hold !== undefined && event.turnIndex === 1) {
						hold.started.open();
						await hold.release.promise;
					}
				});
				pi.on("session_shutdown", (event) => {
					lifecycle.push(`shutdown:${event.reason}`);
				});
				pi.on("input", (event) => {
					inputs.push(event);
				});
				pi.on("agent_start", async () => {
					const hold = holdAgentStart;
					if (hold !== undefined) {
						holdAgentStart = undefined;
						hold.started.open();
						await hold.release.promise;
					}
				});
				pi.on("before_agent_start", (event) => {
					if (event.messageType !== "user") {
						return;
					}
					if (event.prompt.startsWith("STYLE_TURN_")) {
						const options = event.systemPromptOptions;
						delete options.customPrompt;
						options.contextFiles.push({ path: "AGENTS.md", content: quotedPersistent });
						if (event.prompt === "STYLE_TURN_2" && !("supportsPersistentMode" in ai)) {
							options.sections["persistent_mode"] = simulatedBudget;
						}
						options.sections["reply_style"] = "Keep terse.";
						if (event.prompt === "STYLE_TURN_TOOL" && !("supportsPersistentMode" in ai)) {
							enablePersistent = () => {
								// Official Pi only exposes the hook renderer, not the updated base mask.
								options.hiddenTools = ["read"];
								options.sections["persistent_mode"] = simulatedBudget;
							};
						}
					}
					return event.prompt === "BUSY_SENTINEL" ? { systemPrompt: forcedPrompt } : undefined;
				});
				pi.on("session_before_compact", (event) => ({
					compaction: {
						summary: "HANDOFF_SENTINEL",
						firstKeptEntryId: (() => {
							const lastEntry = event.branchEntries.at(-1);
							if (lastEntry === undefined) {
								throw new Error("compaction boundary has no entries");
							}
							return lastEntry.id;
						})(),
						tokensBefore: event.preparation.tokensBefore,
					},
				}));
			},
		],
	});
	const open = async (
		sm: SessionManager,
		selectedModel = model,
		tools: string[] = [],
	): Promise<AgentSession> => {
		if (loader === undefined) {
			throw new Error("loader not constructed");
		}
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const created = (
			await sdk.createAgentSession({
				cwd,
				agentDir,
				model: selectedModel,
				modelRuntime: runtime,
				resourceLoader: loader,
				settingsManager,
				sessionManager: sm,
				tools,
			})
		).session;
		session = created;
		created.setThinkingLevel("high");
		const ui = created.extensionRunner.createContext().ui;
		await created.bindExtensions({
			mode: "rpc",
			uiContext: {
				...ui,
				notify: (text, level) => {
					notices.push({ text, level });
				},
				select: async (text, options) => {
					assert.equal(text, expectedDraft, "the complete writer reply reaches the action dialog");
					const action = actions.shift();
					assert.deepEqual(
						options,
						action === "Ask again" || action === "Dismiss"
							? ["Copy answer", "Ask again", "Dismiss"]
							: ["Accept", "Copy prompt", "Tweak", "Restore original", "Deny"],
					);
					return typeof action === "function" ? action() : action;
				},
				editor: async () => revisionNotes.shift() ?? "FOLLOWUP_SENTINEL",
				setEditorText: (text) => {
					editorText = text;
				},
				getEditorText: () => editorText,
			},
			onError: (error) => {
				if (error.event === "send_user_message") {
					sendErrors.push(error);
				} else {
					throw new Error(error.error);
				}
			},
		});
		return created;
	};
	const wirePrompt = (body: Record<string, unknown>): string => {
		const head = requireRecord(
			jsonList(responses ? body["input"] : body["messages"], "request messages")[0],
			"leading instruction message",
		);
		assert.ok(head["role"] === "system" || head["role"] === "developer");
		return jsonString(head["content"], "leading instruction content");
	};
	const wireTask = (index: number): string => {
		const body = requireRecord(requests[index], "writer request");
		const messages = jsonList(responses ? body["input"] : body["messages"], "request messages");
		const task = requireRecord(messages.at(-1), "last writer message");
		assert.equal(task["role"], "user");
		if (typeof task["content"] === "string") {
			return task["content"];
		}
		const parts = jsonList(task["content"], "writer task content");
		assert.equal(parts.length, 1);
		return jsonString(requireRecord(parts[0], "writer task part")["text"], "writer task text");
	};
	const checkWriterContext = (prompt: string, writer: string, sideQuestion: boolean): void => {
		const role = sideQuestion ? "side-question" : "prompt";
		const identity = `You are an off-transcript ${role} writer (${writer}), NOT the session agent. The active session agent being addressed is writer-boundary/writer.`;
		const context = prompt.slice(prompt.lastIndexOf("<writer_context>"));
		const prefix = `<writer_context>\n${identity}\n`;
		assert.ok(context.startsWith(prefix), "writer identity is separate from the session model");
		if (sideQuestion) {
			assert.equal(context, `${prefix}</writer_context>`);
		} else {
			assert.match(
				context.slice(prefix.length),
				/^Follow .*register, syntax and compression; .*do not govern the rewrite\.\n<\/writer_context>$/,
			);
		}
	};
	const check = (
		body: Record<string, unknown>,
		expectedModel: string,
		history: boolean,
		sideQuestion: boolean,
	): void => {
		assert.equal(body["model"], expectedModel, "writer uses the resolved model on the wire");
		const prompt = wirePrompt(body);
		assert.ok(
			prompt.startsWith(`${systemInstructions}\n\n<addendum>\n${appendInstructions}\n</addendum>`),
		);
		const hostMatches = [...prompt.matchAll(/<model>\n[^\n]+\n<\/model>(?=\n\n<cwd>\n)/g)];
		assert.equal(
			hostMatches.at(-1)?.[0],
			foregroundSection,
			"the host's <model> identity always preserves the active session model",
		);
		assert.equal(
			hostMatches[0]?.[0],
			foregroundSection,
			"a quoted <model>+<cwd> example in custom instructions stays verbatim",
		);
		assert.ok(
			!prompt.includes(overrideSection),
			"override writer must never overwrite the session <model> section",
		);
		checkWriterContext(prompt, `writer-boundary/${expectedModel}`, sideQuestion);
		const serialized = JSON.stringify(body);
		assert.equal(
			serialized.split(sentinel).length - 1,
			1,
			"current instructions must occur exactly once at the HTTP boundary",
		);
		assert.equal(
			Array.isArray(body["tools"]) ? body["tools"].length : 0,
			0,
			"writer must not advertise historical tools",
		);
		assert.doesNotMatch(serialized, /OLD_INSTRUCTIONS|OLD_SCHEMA_SENTINEL|OFF_BRANCH_SENTINEL/);
		const messages = jsonList(responses ? body["input"] : body["messages"], "request messages");
		assert.doesNotMatch(
			JSON.stringify(messages),
			/tool_calls|tool_call_id|function_call|additional_tools/,
		);
		assert.ok(
			messages.every((m) => {
				const record = requireRecord(m, "request message");
				return (
					typeof record["role"] === "string" &&
					["system", "developer", "user", "assistant"].includes(record["role"])
				);
			}),
		);
		if (responses) {
			assert.equal(
				body["max_output_tokens"],
				1000,
				"native simple streaming owns the output limit",
			);
			assert.equal(
				isRecord(body["reasoning"]) ? body["reasoning"]["effort"] : undefined,
				"high",
				"writer inherits the session thinking level",
			);
			if (hostSupportsReasoningSummaryNull) {
				assert.equal(
					isRecord(body["reasoning"]) ? body["reasoning"]["summary"] : undefined,
					undefined,
					"writer omits reasoning.summary when the host supports reasoningSummary: null",
				);
			}
			assert.equal(body["temperature"], undefined);
			const reasoning = jsonList(body["input"], "request input").filter(
				(item) => requireRecord(item, "request input item")["type"] === "reasoning",
			);
			assert.deepEqual(
				reasoning,
				[],
				"off-transcript writer must not replay thinking signatures from flattened history",
			);
			assert.doesNotMatch(
				serialized,
				/SYNTHETIC_ENCRYPTED_REASONING|msg_history/,
				"dropped thinking and paired message signatures must not reach the wire",
			);
			if (api === "openai-codex-responses") {
				assert.equal(body["prompt_cache_options"], undefined);
			}
		} else {
			assert.equal(body["reasoning_effort"], "high", "Completions also inherits session thinking");
		}
		if (history) {
			for (const text of [
				"CONVERSATION_SENTINEL",
				"HISTORY_REPLY",
				"called historical_tool",
				"ARG_SENTINEL",
				"historical_tool error",
				"RESULT_SENTINEL",
			]) {
				assert.ok(serialized.includes(text), text);
			}
			assert.ok(
				serialized.includes(`data:image/png;base64,${png}`),
				"tool-result image must reach the native HTTP serializer",
			);
			const result = messages.find((m) => {
				const record = requireRecord(m, "request message");
				return (
					Array.isArray(record["content"]) &&
					record["content"].some(
						(part) => requireRecord(part, "content part")["text"] === "RESULT_SENTINEL",
					)
				);
			});
			if (result === undefined) {
				throw new Error("flattened tool result remains a user message");
			}
			const resultRecord = requireRecord(result, "tool result message");
			assert.equal(resultRecord["role"], "user");
			assert.deepEqual(
				resultRecord["content"],
				responses
					? [
							{ type: "input_text", text: "[historical_tool error]" },
							{ type: "input_text", text: "RESULT_SENTINEL" },
							{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${png}` },
							{ type: "input_text", text: "AFTER_IMAGE" },
						]
					: [
							{ type: "text", text: "[historical_tool error]" },
							{ type: "text", text: "RESULT_SENTINEL" },
							{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
							{ type: "text", text: "AFTER_IMAGE" },
						],
				"tool-result image bytes and text order survive native HTTP serialization",
			);
		}
	};
	const exerciseDraft = async (
		active: AgentSession,
		command: string,
		followup: string,
		dismiss: string,
		label: string,
	) => {
		const start = requests.length;
		const stages = command === "xqc" ? 2 : 1;
		if (command === "xqc") {
			replies.push("FIRST_BRIEF", "WRITER_REPLY", "REVISED_BRIEF", "WRITER_REPLY");
		}
		actions.push(followup, dismiss);
		await active.prompt(`/${command} SOURCE_SENTINEL`);
		assert.equal(
			requests.length - start,
			2 * stages,
			`${label} /${command} must complete and follow up`,
		);
		if (command === "xqc") {
			const extract = JSON.stringify(requests[start]);
			const compose = JSON.stringify(requests[start + 1]);
			const revise = JSON.stringify(requests[start + 2]);
			const recompose = JSON.stringify(requests[start + 3]);
			assert.match(extract, /Extract intent only.*SOURCE_SENTINEL/s);
			assert.match(compose, /one take on an open mic.*FIRST_BRIEF/s);
			assert.match(revise, /SOURCE_SENTINEL.*WRITER_REPLY.*FOLLOWUP_SENTINEL/s);
			assert.match(recompose, /one take on an open mic.*REVISED_BRIEF/s);
			assert.doesNotMatch(recompose, /FIRST_BRIEF/);
			for (const take of [compose, recompose]) {
				assert.doesNotMatch(take, /SOURCE_SENTINEL|FOLLOWUP_SENTINEL|WRITER_REPLY/);
				assert.doesNotMatch(take, /CONVERSATION_SENTINEL|HISTORY_REPLY|RESULT_SENTINEL|data:image/);
			}
		}

		return stages;
	};
	const exercise = async (
		sm: SessionManager,
		label: string,
		expectedModel: "writer" | "override",
		history: boolean = true,
	): Promise<unknown> => {
		const active = session;
		if (active === undefined) {
			throw new Error("no open session");
		}
		const file = sm.getSessionFile();
		const first = requests.length;
		const commandTable: Array<[string, string, string]> = [
			["draft", "Tweak", "Deny"],
			["ambitious", "Tweak", "Deny"],
			["unreasonable", "Tweak", "Deny"],
			["ste", "Tweak", "Deny"],
			["reframe", "Tweak", "Deny"],
			["xqc", "Tweak", "Deny"],
			["side-question", "Ask again", "Dismiss"],
		];
		const modeMarkers: Record<string, string> = {
			draft: "a better coding-agent prompt",
			ambitious: "positive energy",
			unreasonable: "an unreasonably demanding, outcome-driven agent prompt",
			ste: "an ASD-STE100 Issue 9 Simplified Technical English prompt",
			reframe: "terms of art",
		};
		for (const [command, followup, dismiss] of commandTable) {
			const before = structuredClone(sm.getEntries());
			const messages = structuredClone(sm.buildSessionContext().messages);
			const journal = file !== undefined && existsSync(file) ? readFileSync(file) : undefined;
			const start = requests.length;
			const stages = await exerciseDraft(active, command, followup, dismiss, label);
			const marker = modeMarkers[command];
			if (marker !== undefined) {
				const initialTask = wireTask(start);
				const sourceBox = "\n\n<<<\nSOURCE_SENTINEL\n>>>";
				assert.ok(initialTask.endsWith(sourceBox), `${label} /${command} boxed source`);
				const guidance = initialTask.slice(0, -sourceBox.length);
				assert.ok(guidance.includes(marker), `${label} /${command} instruction`);
				assert.match(
					guidance,
					/chat brevity, formatting, and tool rules do not govern the rewrite/,
				);
				const revision = wireTask(start + 1);
				// /draft has its own revision instruction. The other single-pass modes reuse theirs.
				if (command !== "draft") {
					assert.ok(
						revision.startsWith(`${guidance}\nRevise the current draft`),
						`Tweak retains /${command} guidance in the new turn, not just prior history`,
					);
				}
				assert.ok(
					revision.endsWith(
						"\n\n<<<\nOriginal request:\nSOURCE_SENTINEL\n\nCurrent draft:\nWRITER_REPLY\n\nRevision notes:\nFOLLOWUP_SENTINEL\n>>>",
					),
					`/${command} Tweak boxes the original, current draft and notes together`,
				);
			}
			const commandExpectedModel = command === "reframe" ? "writer" : expectedModel;
			requests.slice(start).forEach((body, index) => {
				check(
					body,
					commandExpectedModel,
					history && index % stages === 0,
					command === "side-question",
				);
			});
			assert.match(JSON.stringify(requests[start + stages]), /WRITER_REPLY.*FOLLOWUP_SENTINEL/);
			assert.equal(actions.length, 0);
			const after = sm.getEntries();
			assert.deepEqual(after.slice(0, before.length), before);
			const added = after.slice(before.length);
			assert.equal(added.length, 2 * stages, "one usage entry per completion");
			for (const entry of added) {
				assert.ok(entry.type === "usage", "off-transcript commands only append usage");
				assert.equal(entry.kind, command === "side-question" ? "side_question" : "write_prompt");
				assert.equal(entry.provider, "writer-boundary");
				assert.equal(entry.usage.totalTokens, responses ? 12 : 0);
			}
			assert.deepEqual(sm.buildSessionContext().messages, messages);
			if (journal !== undefined && file !== undefined) {
				const usageLines = added.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
				assert.deepEqual(readFileSync(file), Buffer.concat([journal, Buffer.from(usageLines)]));
			}
			assert.equal(toolExecutions, 0);
		}
		const sessions = new Set(identities.slice(first));
		assert.equal(
			sessions.size,
			1,
			`${label}: every writer command and follow-up shares one provider session`,
		);
		const [identity] = sessions;
		assert.ok(identity !== undefined, `${label}: writer requests carry a provider session`);
		console.log(
			`PASS ${api} ${label}: draft/ambitious/unreasonable/ste/reframe/xqc tweak/deny and side-question/ask-again/dismiss`,
		);
		return identity;
	};
	await open(manager);
	const activeId = await exercise(manager, "active branch", "writer");
	// Persist only our synthetic active branch, then use the native JSONL reader.
	const file = join(temp, "saved.jsonl");
	writeFileSync(
		file,
		[manager.getHeader(), ...manager.getBranch()].map((entry) => JSON.stringify(entry)).join("\n") +
			"\n",
	);
	await close();
	const resumed = sdk.SessionManager.open(file, temp);
	await open(resumed);
	writeFileSync(
		join(agentDir, "write-prompt.json"),
		JSON.stringify({ model: "writer-boundary/override" }),
	);
	const resumedId = await exercise(resumed, "file-backed resume + override", "override");
	assert.equal(resumedId, activeId, "resuming a session keeps its writer provider session");
	// Replace history through public compaction, without a model-generated summary.
	const resumedActive = session;
	if (resumedActive === undefined) {
		throw new Error("no open session");
	}
	await resumedActive.compact();
	assert.equal(await exercise(resumed, "compacted context", "override", false), resumedId);
	assert.match(JSON.stringify(requests.at(-1)), /HANDOFF_SENTINEL/);
	assert.doesNotMatch(
		JSON.stringify(requests.at(-1)),
		/CONVERSATION_SENTINEL|HISTORY_REPLY|RESULT_SENTINEL|ARG_SENTINEL/,
	);
	await close();
	// Native resume can replace a missing project directory with another cwd.
	const cwdOverride = await open(sdk.SessionManager.open(file, temp, otherProject));
	actions.push("Dismiss");
	await cwdOverride.prompt("/side-question CWD_OVERRIDE_SOURCE");
	assert.equal(
		identities.at(-1),
		resumedId,
		"a cwd override at resume keeps the writer provider session",
	);
	await close();
	const forked = sdk.SessionManager.forkFrom(file, cwd, join(temp, "forks"));
	await open(forked);
	const forkedId = await exercise(forked, "forked compacted session", "override", false);
	assert.notEqual(
		forkedId,
		resumedId,
		"a fork with identical history gets its own writer provider session",
	);
	await close();
	const fresh = sdk.SessionManager.inMemory(cwd);
	const freshActive = await open(fresh);
	const freshId = await exercise(fresh, "fresh session", "override", false);
	assert.ok(
		![activeId, forkedId].includes(freshId),
		"a new session gets its own writer provider session",
	);
	assert.doesNotMatch(JSON.stringify(requests.at(-1)), /CONVERSATION_SENTINEL/);
	// Both previews and the Tweak input must retain the entire draft.
	expectedDraft = "x".repeat(2500) + " Do not deploy.";
	for (const command of ["ambitious", "reframe"]) {
		const beforeLong = structuredClone(fresh.getEntries());
		replies.push(expectedDraft, expectedDraft);
		await exerciseDraft(freshActive, command, "Tweak", "Deny", "long draft");
		assert.ok(wireTask(requests.length - 1).includes(`Current draft:\n${expectedDraft}\n`));
		const entries = fresh.getEntries();
		assert.deepEqual(entries.slice(0, beforeLong.length), beforeLong);
		const usage = entries.slice(beforeLong.length);
		assert.equal(usage.length, 2, `one usage entry per /${command} completion`);
		assert.ok(usage.every((entry) => entry.type === "usage" && entry.kind === "write_prompt"));
		assert.equal(replies.length, 0);
		assert.equal(actions.length, 0);
		assert.equal(notices.filter((notice) => notice.level === "error").length, 0);
	}
	expectedDraft = "WRITER_REPLY";
	notices.length = 0;
	console.log(
		`PASS ${api}: ambitious and reframe accept long drafts and Tweak revisions without retry`,
	);
	const configCases: Array<
		[Record<string, unknown> | undefined, string, string, string | undefined]
	> = [
		// The named default routes are not authenticated in this isolated registry.
		[undefined, "writer.invalid", "writer", "high"],
		[
			{ provider: "alternate-writer", model: "override", thinkingLevel: "low" },
			"alternate-writer.invalid",
			"override",
			"low",
		],
		[{ provider: "alternate-writer" }, "alternate-writer.invalid", "writer", "high"],
		[{ model: "override" }, "writer.invalid", "override", "high"],
		[{ thinkingLevel: "medium" }, "writer.invalid", "writer", "medium"],
		[{ thinkingLevel: "off" }, "writer.invalid", "writer", nativeOffEffort],
	];
	for (const [config, origin, id, effort] of configCases) {
		const configPath = join(agentDir, "write-prompt.json");
		if (config === undefined) {
			rmSync(configPath, { force: true });
		} else {
			writeFileSync(configPath, JSON.stringify(config));
		}
		actions.push("Deny");
		await freshActive.prompt("/draft CONFIGURATION_SENTINEL");
		assert.equal(requestOrigins.at(-1), origin);
		const configRequest = requireRecord(requests.at(-1), "config request");
		assert.equal(configRequest["model"], id);
		assert.equal(effortOf(configRequest), effort);
		const configSessionModel = freshActive.model;
		if (configSessionModel === undefined) {
			throw new Error("fresh session lost its model");
		}
		assert.equal(configSessionModel.provider, "writer-boundary");
		assert.equal(configSessionModel.id, "writer");
		assert.equal(freshActive.thinkingLevel, "high");
	}
	rmSync(join(agentDir, "write-prompt.json"));
	console.log(
		`PASS ${api}: native thinking inheritance, full and partial overrides, off, unchanged session`,
	);
	const beforeCancel = fresh.getEntries().length;
	notices.length = 0;
	actions.push(() => {
		throw new DOMException("UI is reloading", "AbortError");
	});
	await freshActive.prompt("/draft CANCEL_DIALOG");
	assert.equal(actions.length, 0, "reached the native dialog");
	assert.equal(notices.at(-1), undefined, "cancelled UI must not report a command error");
	assert.deepEqual(
		fresh
			.getEntries()
			.slice(beforeCancel)
			.map((entry) => entry.type),
		["usage"],
	);
	// Real extension dispatch, native steering queues and async error handling.
	const until = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 5000;
		while (!predicate()) {
			assert.ok(
				Date.now() < deadline,
				`native delivery did not reach the expected state: ${JSON.stringify({ sendErrors, notices, inputs })}`,
			);
			await delay(10);
		}
	};
	const delivered = (sessionManager: SessionManager = fresh) =>
		sessionManager.getBranch().filter((entry) => {
			if (entry.type !== "message" || entry.message.role !== "user") {
				return false;
			}
			return ai.contentText(entry.message.content) === "WRITER_REPLY";
		}).length;
	actions.push("Accept");
	await freshActive.prompt("/draft IDLE_ORIGINAL");
	await until(() => delivered() === 1);
	await freshActive.waitForIdle();
	const idleInput = requireRecord(inputs.at(-1), "idle input event");
	assert.equal(idleInput["source"], "extension");
	assert.equal(idleInput["streamingBehavior"], undefined);
	assert.equal(editorText, "", "successful acceptance must not replace editor input");

	// A different flavor must not reopen the accepted /draft entry.
	for (const command of ["ambitious", "unreasonable", "ste", "reframe", "xqc"]) {
		const before = requests.length;
		await freshActive.prompt(`/${command}`);
		assert.equal(requests.length, before);
		const usageNotice = notices.at(-1);
		if (usageNotice === undefined) {
			throw new Error(`missing usage notice for /${command}`);
		}
		assert.equal(usageNotice.text, `Usage: /${command} <text>`);
	}

	let activeRun: Promise<unknown> | undefined;
	const hold: HeldRequest = { started: gate(), release: gate() };
	actions.push(async () => {
		holdNextRequest = hold;
		activeRun = freshActive.prompt("BUSY_SENTINEL");
		await hold.started.promise;
		assert.equal(freshActive.extensionRunner.createContext().isIdle(), false);
		const configPath = join(agentDir, "write-prompt.json");
		writeFileSync(configPath, JSON.stringify({ model: "writer-boundary/override" }));
		try {
			for (const command of [
				"draft",
				"ambitious",
				"unreasonable",
				"ste",
				"reframe",
				"xqc",
				"side-question",
			]) {
				const before = structuredClone(fresh.getEntries());
				const mainMessages = structuredClone(freshActive.agent.state.messages);
				const start = requests.length;
				actions.push(command === "side-question" ? "Dismiss" : "Deny");
				await freshActive.prompt(`/${command} FORCED_PROMPT_SOURCE`);
				const stages = command === "xqc" ? 2 : 1;
				assert.equal(requests.length, start + stages, `/${command} runs while streaming`);
				const request = requireRecord(requests.at(start), "writer request under forced prompt");
				assert.equal(request["model"], command === "reframe" ? "writer" : "override");
				assert.equal(
					wirePrompt(request),
					forcedPrompt,
					"writer preserves a forced prompt verbatim",
				);
				assert.match(JSON.stringify(request), /BUSY_SENTINEL.*FORCED_PROMPT_SOURCE/);
				const after = fresh.getEntries();
				assert.deepEqual(after.slice(0, before.length), before);
				assert.deepEqual(
					after.slice(before.length).map((entry) => entry.type),
					Array.from({ length: stages }, () => "usage"),
				);
				assert.deepEqual(freshActive.agent.state.messages, mainMessages);
			}
			console.log(
				`PASS ${api}: all writer commands see the in-flight user turn without changing it`,
			);
		} finally {
			rmSync(configPath);
		}
		return "Accept";
	});
	try {
		await freshActive.prompt("/unreasonable BUSY_ORIGINAL");
		await until(() => freshActive.getSteeringMessages().includes("WRITER_REPLY"));
		const steerInput = requireRecord(inputs.at(-1), "steer input event");
		assert.equal(steerInput["source"], "extension");
		assert.equal(steerInput["streamingBehavior"], "steer");
		assert.equal(delivered(), 1, "busy acceptance queues instead of starting a concurrent turn");
	} finally {
		hold.release.open();
		if (activeRun !== undefined) {
			await activeRun;
		}
	}
	await freshActive.waitForIdle();
	assert.equal(delivered(), 2, "queued draft is delivered once");

	// Remove the main model only after writing finishes: sendUserMessage's
	// rejected promise is handled by Pi, never returned to the extension.
	const original = "FAILED_ORIGINAL\nsecond line";
	editorText = "unrelated editor input";
	actions.push(() => {
		// Deliberately corrupt the agent state to force the async failure path.
		(freshActive.agent.state as { model?: unknown }).model = undefined;
		return "Accept";
	});
	await freshActive.prompt(`/unreasonable ${original}`);
	await until(() => sendErrors.length === 1);
	const sendErrorText = requireRecord(sendErrors[0], "send error")["error"];
	if (typeof sendErrorText !== "string") {
		throw new Error("send error message missing");
	}
	assert.match(sendErrorText, /[Nn]o model/);
	assert.equal(delivered(), 2);
	assert.equal(editorText, "unrelated editor input", "failure preserves existing editor input");
	const backup = fresh
		.getBranch()
		.findLast((entry) => entry.type === "custom" && entry.customType === "fitch-kit.unreasonable");
	if (backup === undefined || backup.type !== "custom") {
		throw new Error("unreasonable backup entry missing");
	}
	assert.deepEqual(backup.data, { source: original, draft: "WRITER_REPLY" });
	assert.doesNotMatch(
		JSON.stringify(fresh.buildSessionContext().messages),
		/FAILED_ORIGINAL/,
		"backup stays out of model context",
	);

	// Save/reopen through Pi's native journal to prove recovery is not a mock
	// or a command closure that vanishes after restart.
	const recoveryFile = join(temp, "recovery.jsonl");
	writeFileSync(
		recoveryFile,
		[fresh.getHeader(), ...fresh.getBranch()].map((entry) => JSON.stringify(entry)).join("\n") +
			"\n",
	);
	await close();
	const recovered = sdk.SessionManager.open(recoveryFile, temp);
	const recoveredActive = await open(recovered);
	const beforeRecovery = requests.length;
	actions.push("Restore original");
	await recoveredActive.prompt("/unreasonable");
	assert.equal(editorText, `/unreasonable ${original}`);
	assert.equal(requests.length, beforeRecovery, "recovery does not spend another writer call");
	actions.push("Accept");
	await recoveredActive.prompt("/unreasonable");
	await until(() => delivered(recovered) === 3);
	await recoveredActive.waitForIdle();
	assert.equal(
		requests.length,
		beforeRecovery + 1,
		"retry sends the retained draft without rewriting it",
	);
	assert.equal(sendErrors.length, 1, "retry succeeds");
	// /ambitious delivers through the same native path, saves under its own
	// entry type, and recovers through its own command without a rewrite.
	actions.push("Accept");
	await recoveredActive.prompt("/ambitious AMBITIOUS_ORIGINAL");
	await until(() => delivered(recovered) === 4);
	await recoveredActive.waitForIdle();
	const ambitiousBackup = recovered
		.getBranch()
		.findLast((entry) => entry.type === "custom" && entry.customType === "fitch-kit.ambitious");
	if (ambitiousBackup === undefined || ambitiousBackup.type !== "custom") {
		throw new Error("ambitious backup entry missing");
	}
	assert.deepEqual(ambitiousBackup.data, { source: "AMBITIOUS_ORIGINAL", draft: "WRITER_REPLY" });
	await recoveredActive.prompt("AFTER_AMBITIOUS_SENTINEL");
	const beforeRepeat = requests.length;
	expectedDraft = "NEW_AMBITIOUS_REWRITE";
	replies.push(expectedDraft);
	actions.push("Deny");
	await recoveredActive.prompt("/ambitious REPEAT_AMBITIOUS_SOURCE");
	expectedDraft = "WRITER_REPLY";
	assert.equal(requests.length, beforeRepeat + 1, "explicit args trigger a new /ambitious rewrite");
	const repeat = JSON.stringify(requests.at(-1));
	assert.match(repeat, /WRITER_REPLY.*AFTER_AMBITIOUS_SENTINEL.*REPEAT_AMBITIOUS_SOURCE/);
	assert.ok(wireTask(beforeRepeat).endsWith("\n\n<<<\nREPEAT_AMBITIOUS_SOURCE\n>>>"));
	assert.doesNotMatch(repeat, /Make the prompt standalone|AMBITIOUS_ORIGINAL/);
	console.log(`PASS ${api}: repeated /ambitious uses the latest branch instead of the saved draft`);
	for (const command of ["ste", "reframe", "xqc"]) {
		const source = `${command.toUpperCase()}_ORIGINAL`;
		const before = delivered(recovered);
		actions.push("Accept");
		await recoveredActive.prompt(`/${command} ${source}`);
		await until(() => delivered(recovered) === before + 1);
		await recoveredActive.waitForIdle();
		const savedEntry = recovered
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === `fitch-kit.${command}`);
		assert.ok(savedEntry?.type === "custom", `${command} backup entry missing`);
		assert.deepEqual(savedEntry.data, { source, draft: "WRITER_REPLY" });
	}
	const ambitiousRecoveryFile = join(temp, "ambitious-recovery.jsonl");
	writeFileSync(
		ambitiousRecoveryFile,
		[recovered.getHeader(), ...recovered.getBranch()]
			.map((entry) => JSON.stringify(entry))
			.join("\n") + "\n",
	);
	await close();
	const ambitiousRecovered = sdk.SessionManager.open(ambitiousRecoveryFile, temp);
	const ambitiousActive = await open(ambitiousRecovered);
	const beforeAmbitiousRecovery = requests.length;
	// All namespaces coexist, including a later acceptance by another flavor.
	// Native journal reopening must restore each command's exact original.
	const recoveryCases: Array<[string, string]> = [
		["draft", "IDLE_ORIGINAL"],
		["unreasonable", original],
		["ambitious", "AMBITIOUS_ORIGINAL"],
		["ste", "STE_ORIGINAL"],
		["reframe", "REFRAME_ORIGINAL"],
		["xqc", "XQC_ORIGINAL"],
	];
	for (const [command, source] of recoveryCases) {
		actions.push("Restore original");
		await ambitiousActive.prompt(`/${command}`);
		assert.equal(editorText, `/${command} ${source}`);
		assert.equal(
			requests.length,
			beforeAmbitiousRecovery,
			"per-command recovery does not spend another writer call",
		);
	}
	assert.doesNotMatch(
		JSON.stringify(ambitiousRecovered.buildSessionContext().messages),
		/fitch-kit\.(?:draft|ambitious|unreasonable|ste|reframe|xqc)|FAILED_ORIGINAL|AMBITIOUS_ORIGINAL|STE_ORIGINAL|REFRAME_ORIGINAL|XQC_ORIGINAL/,
		"saved sources never enter model context",
	);
	console.log(
		`PASS ${api}: draft/ambitious/unreasonable/ste/reframe/xqc saved-entry isolation and resumed recovery`,
	);
	console.log(
		`PASS ${api}: native idle send, busy steering, async failure preservation and resumed retry`,
	);
	// One custom ID can name unrelated sessions: one per project (--session-id),
	// and a new one for each in-memory run (--no-session --session-id).
	const sameId: Array<{ writer: unknown; main: unknown }> = [];
	for (const project of [cwd, otherProject, cwd]) {
		await close();
		const sameIdActive = await open(sdk.SessionManager.inMemory(project, { id: "release-review" }));
		actions.push("Dismiss");
		await sameIdActive.prompt("/side-question SAME_ID_SOURCE");
		const writer = identities.at(-1);
		await sameIdActive.prompt("MAIN_SENTINEL");
		sameId.push({ writer, main: identities.at(-1) });
	}
	assert.equal(
		new Set(sameId.map(({ writer }) => writer)).size,
		sameId.length,
		"sessions sharing a custom ID keep separate writer provider sessions",
	);
	for (const { writer, main } of sameId) {
		assert.ok(main !== undefined, "the main agent sends its provider session");
		assert.notEqual(writer, main, "the writer never joins the main agent's provider session");
	}
	console.log(
		`PASS ${api}: one writer provider session per session across resume, cwd override and compaction, separate from forks, new or same-ID sessions, and the main agent`,
	);
	await close();
	const registerAstra = () => {
		const id = "gpt-6.3-astra";
		const template = writerModels[0];
		assert.ok(template);
		const compat = { supportsDeveloperRole: true, supportsPersistentMode: true };
		registry.registerProvider("hosted-writer", {
			...providerConfig,
			models: [{ ...template, id, name: id, compat }],
		});
		const astra = registry.find("hosted-writer", id);
		assert.ok(astra);
		return astra;
	};
	if (api === "openai-responses") {
		const astra = registerAstra();
		const hosted = sdk.SessionManager.inMemory(cwd);
		const reply = {
			...ai.fauxAssistantMessage("HOSTED_HISTORY"),
			api: astra.api,
			provider: astra.provider,
			model: astra.id,
			persistentDeadline: { deadline: "2026-01-02T00:00:00Z", reason: "activated" as const },
			providerThinkingLevel: "persistent",
		};
		hosted.appendMessage(reply);
		// Fitch Pi infers a hosted clock from the reply even with fixed high effort.
		if ("supportsPersistentMode" in ai) {
			const result = await runtime.completeSimple(
				astra,
				{
					messages: [reply, { role: "user", content: "control", timestamp: Date.now() }],
				},
				summaryControlOptions,
			);
			assert.equal(result.stopReason, "stop");
			const raw = requireRecord(requests.at(-1), "hosted control");
			const reasoning = requireRecord(raw["reasoning"], "hosted reasoning");
			assert.ok(
				isRecord(requireRecord(reasoning["experimental"], "experimental reasoning")["persistent"]),
			);
			assert.deepEqual(raw["tools"], [{ type: "clock" }]);
		}
		const active = await open(hosted, astra);
		for (const command of ["draft", "side-question"]) {
			const start = requests.length;
			actions.push(command === "draft" ? "Deny" : "Dismiss");
			await active.prompt(`/${command} HOSTED_SOURCE`);
			assert.equal(requests.length, start + 1);
			const body = requireRecord(requests[start], "hosted writer");
			assert.equal(body["model"], astra.id);
			assert.match(JSON.stringify(body["input"]), /HOSTED_HISTORY/);
			assert.equal(effortOf(body), "high");
			assert.equal(requireRecord(body["reasoning"], "writer reasoning")["experimental"], undefined);
			assert.deepEqual(body["tools"] ?? [], []);
		}
		await close();
	}
	if (api === "openai-codex-responses") {
		const astra = registerAstra();
		// Model guidance first appears on turn 2, before docs in the live prompt
		// but after the existing reply style in the replayed transcript.
		const styledManager = sdk.SessionManager.inMemory(cwd);
		const styled: AgentSession & { setPersistent?: (enabled: boolean) => void } =
			await open(styledManager);
		await styled.prompt("STYLE_TURN_1");
		const first = wirePrompt(requireRecord(requests.at(-1), "first styled turn"));
		assert.ok(first.includes("<reply_style>\nKeep terse.\n</reply_style>"));
		assert.ok(first.includes("<docs>"));
		if ("supportsPersistentMode" in ai) {
			assert.doesNotMatch(first, /<persistent_mode>\n/);
			assert.match(first, /<model_guidance>/);
		} else {
			assert.doesNotMatch(first, /<persistent_mode>\n|<model_guidance>/);
		}
		await styled.setModel(astra);
		if ("supportsPersistentMode" in ai) {
			assert.ok(typeof styled.setPersistent === "function");
			styled.setPersistent(true);
		}
		const startGate = { started: gate(), release: gate() };
		holdAgentStart = startGate;
		const beforeTurn = requests.length;
		const pending: HeldRequest = { started: gate(), release: gate() };
		const turn = styled.prompt("STYLE_TURN_2");
		const config = join(agentDir, "write-prompt.json");
		const ask = async (active: AgentSession) => {
			const start = requests.length;
			actions.push("Dismiss");
			await active.prompt("/side-question BUSY_STYLE_SOURCE");
			assert.equal(requests.length, start + 1);
			const body = requireRecord(requests[start], "busy writer");
			assert.equal(body["model"], "override");
			return wirePrompt(body);
		};
		const assertBeforeBudgetPatch = (sm: SessionManager) => {
			assert.ok(
				!sm
					.getBranch()
					.some(
						(entry) =>
							entry.type === "message" &&
							entry.message.role === "system" &&
							entry.message.sections?.["persistent_mode"] !== undefined,
					),
			);
		};
		const checkStyled = async (active: AgentSession) => {
			const context = active.extensionRunner.createContext();
			assert.equal(context.isIdle(), false);
			const live = context.getSystemPrompt();
			if ("supportsPersistentMode" in ai) {
				assert.match(live, /<model_guidance>.*<docs>.*<host>/s);
			}
			assert.match(live, /<persistent_mode>\n.*24h.*<\/persistent_mode>/s);
			assert.ok(live.includes("<reply_style>"));
			assert.ok(live.includes(quotedPersistent));
			const prompt = await ask(active);
			assert.ok(prompt.includes(quotedPersistent));
			assert.doesNotMatch(prompt, /<persistent_mode>\n|rolling 24h|Use background_command/);
			assert.ok(prompt.includes(astraSection), "preserves active session <model> during busy run");
			assert.ok(!prompt.includes(overrideSection), "never overwrites <model> with writer model");
			assert.match(
				prompt,
				/<writer_context>\nYou are an off-transcript side-question writer \(writer-boundary\/override\), NOT the session agent\. The active session agent being addressed is hosted-writer\/gpt-6\.3-astra\.\n<\/writer_context>$/,
			);
			assert.ok(prompt.includes("<reply_style>\nKeep terse.\n</reply_style>"));
			assert.equal(context.getSystemPrompt(), live);
			return prompt;
		};
		writeFileSync(config, JSON.stringify({ model: "writer-boundary/override" }));
		try {
			await Promise.race([startGate.started.promise, turn]);
			assert.equal(requests.length, beforeTurn);
			assertBeforeBudgetPatch(styledManager);
			await checkStyled(styled);
			holdNextRequest = pending;
			startGate.release.open();
			await Promise.race([pending.started.promise, turn]);
			await checkStyled(styled);
		} finally {
			startGate.release.open();
			pending.release.open();
			await turn;
		}
		const forcedGate = { started: gate(), release: gate() };
		holdAgentStart = forcedGate;
		const forcedTurn = styled.prompt("BUSY_SENTINEL");
		try {
			await Promise.race([forcedGate.started.promise, forcedTurn]);
			assert.equal(styled.extensionRunner.createContext().isIdle(), false);
			assert.equal(await ask(styled), forcedPrompt);
		} finally {
			forcedGate.release.open();
			await forcedTurn;
			await close();
		}
		const continuationManager = sdk.SessionManager.inMemory(cwd);
		const continuation: AgentSession & { setPersistent?: (enabled: boolean) => void } = await open(
			continuationManager,
			astra,
			["read", "enable_persistent"],
		);
		if ("supportsPersistentMode" in ai) {
			enablePersistent = () => {
				assert.ok(typeof continuation.setPersistent === "function");
				continuation.setPersistent(true);
			};
		}
		const nextTurn = { started: gate(), release: gate() };
		holdContinuation = nextTurn;
		replies.push("CALL_ENABLE_PERSISTENT");
		const beforeTool = requests.length;
		const run = continuation.prompt("STYLE_TURN_TOOL");
		try {
			await Promise.race([nextTurn.started.promise, run]);
			assert.equal(requests.length, beforeTool + 1);
			const initial = wirePrompt(requireRecord(requests[beforeTool], "before tool call"));
			assert.doesNotMatch(initial, /<persistent_mode>\n/);
			assert.match(initial, /<tools>\n[^<]*- read:/);
			const result = continuationManager
				.buildSessionContext()
				.messages.find((message) => message.role === "toolResult");
			assert.ok(result && !result.isError, JSON.stringify(result));
			assertBeforeBudgetPatch(continuationManager);
			assert.ok(continuation.getActiveToolNames().includes("read"));
			const live = continuation.extensionRunner.createContext().getSystemPrompt();
			assert.doesNotMatch(live, /<tools>\n[^<]*- read:/);
			const writer = await checkStyled(continuation);
			assert.doesNotMatch(writer, /<tools>\n[^<]*- read:/);
		} finally {
			nextTurn.release.open();
			await run;
			holdContinuation = undefined;
			enablePersistent = undefined;
			rmSync(config, { force: true });
			await close();
		}
	}
	const neon = "gemini-4-neon";
	const opus = "claude-opus-5-5";
	const defaultProviders = new Map([
		[neon, "google"],
		[opus, "anthropic"],
		["writer", "writer-boundary"],
	]);
	for (const [provider, id, input] of [
		["google", neon, ["text"]],
		["anthropic", opus, ["text", "image"]],
	] as const) {
		const template = writerModels[0];
		assert.ok(template !== undefined);
		registry.registerProvider(provider, {
			...providerConfig,
			models: [{ ...template, id, name: id, input: [...input] }],
		});
	}
	const defaultsActive = await open(manager);
	const defaultCases = [
		{ failed: [], expected: [neon] },
		{ failed: [neon], expected: [neon, opus] },
		{ failed: [neon, opus], expected: [neon, opus, "writer"] },
	];
	for (const { failed, expected } of defaultCases) {
		failingModelIds.clear();
		for (const id of failed) {
			failingModelIds.add(id);
		}
		const start = requests.length;
		const before = manager.getEntries().length;
		const noticesBefore = notices.length;
		actions.push("Deny");
		await defaultsActive.prompt("/draft DEFAULT_CHAIN_SOURCE");
		const attempts = requests.slice(start);
		assert.deepEqual(
			attempts.map((body) => body["model"]),
			expected,
		);
		for (const body of attempts) {
			const id = jsonString(body["model"], "request model");
			const provider = defaultProviders.get(id);
			assert.ok(provider !== undefined);
			const prompt = wirePrompt(body);
			assert.ok(
				prompt.includes(`${foregroundSection}\n\n<cwd>`),
				"default chain keeps active session model in <model>",
			);
			checkWriterContext(prompt, `${provider}/${id}`, false);
			assert.equal(effortOf(body), "high");
			const serialized = JSON.stringify(body);
			assert.match(serialized, /RESULT_SENTINEL.*AFTER_IMAGE.*DEFAULT_CHAIN_SOURCE/);
			assert.equal(serialized.includes(png), id !== neon, "image handling follows each candidate");
		}
		const added = manager.getEntries().slice(before);
		assert.equal(added.length, 1, "only the successful route appends usage");
		const [entry] = added;
		assert.ok(entry?.type === "usage");
		const winner = expected.at(-1);
		assert.ok(winner !== undefined);
		assert.equal(entry.provider, defaultProviders.get(winner));
		assert.equal(
			notices
				.slice(noticesBefore)
				.filter(({ level, text }) => level === "warning" && text.includes("; trying ")).length,
			failed.length,
		);
	}
	console.log(
		`PASS ${api}: three default-chain outcomes with route-specific identity, images, thinking, and usage`,
	);
	// Only extraction should have to discover the healthy fallback on each round.
	failingModelIds.clear();
	failingModelIds.add(neon);
	const xqcStart = requests.length;
	revisionNotes.push("OMIT_PRICE", "SHORTEN");
	actions.push("Tweak", "Tweak", "Deny");
	await defaultsActive.prompt("/xqc PRICE_SOURCE");
	const rounds = requests.slice(xqcStart);
	assert.deepEqual(
		rounds.map((body) => body["model"]),
		[neon, opus, opus, neon, opus, opus, neon, opus, opus],
	);
	assert.match(
		JSON.stringify(rounds.at(-2)),
		/PRICE_SOURCE.*Current draft:.*WRITER_REPLY.*Completed edits \(already applied\):.*OMIT_PRICE.*Revision notes:.*SHORTEN/s,
	);
	assert.doesNotMatch(JSON.stringify(rounds.at(-1)), /PRICE_SOURCE|OMIT_PRICE|SHORTEN/);
	assert.equal(
		notices.some((notice) => notice.level === "error"),
		false,
		JSON.stringify(notices),
	);
	await close();
	// Large-session wire boundary: prompt rewriters bound the conversation prefix and
	// truncate giant tool outputs while /side-question keeps full session history.
	const hugeManager = sdk.SessionManager.inMemory(cwd);
	hugeManager.appendMessage({
		role: "user",
		content: "BOUNDARY_EARLY_SENTINEL see .pi/notes/perf-2x.md",
		timestamp: 1,
	});
	hugeManager.appendMessage({
		...assistant,
		content: [
			{ type: "text", text: "Checking huge output." },
			{
				type: "toolCall",
				id: "huge-call",
				name: "historical_tool",
				arguments: { blob: "Z".repeat(2000) },
			},
		],
		stopReason: "toolUse",
		timestamp: 2,
	});
	hugeManager.appendMessage({
		role: "toolResult",
		toolName: "historical_tool",
		toolCallId: "huge-call",
		content: [{ type: "text", text: `GIANT_TOOL_HEAD_${"Q".repeat(6000)}_GIANT_TOOL_TAIL` }],
		isError: false,
		timestamp: 3,
	});
	for (let i = 0; i < 45; i += 1) {
		hugeManager.appendMessage({
			role: "user",
			content: `BOUNDARY_BULK_U_${i} ${"u".repeat(2500)}`,
			timestamp: 10 + i * 2,
		});
		hugeManager.appendMessage({
			...assistant,
			content: [{ type: "text", text: `BOUNDARY_BULK_A_${i} ${"a".repeat(2500)}` }],
			stopReason: "stop",
			timestamp: 11 + i * 2,
		});
	}
	hugeManager.appendMessage({
		role: "user",
		content: "BOUNDARY_RECENT_SENTINEL",
		timestamp: 500,
	});
	failingModelIds.clear();
	const hugeActive = await open(hugeManager);
	const hugeStart = requests.length;
	actions.push("Deny", "Deny", "Dismiss");
	await hugeActive.prompt("/draft BOUNDARY_DRAFT_SOURCE");
	await hugeActive.prompt("/xqc BOUNDARY_XQC_SOURCE");
	await hugeActive.prompt("/side-question BOUNDARY_SIDE_SOURCE");
	const draftWire = JSON.stringify(requests[hugeStart]);
	const xqcPass1Wire = JSON.stringify(requests[hugeStart + 1]);
	const sideWire = JSON.stringify(requests[hugeStart + 3]);
	for (const rewriterWire of [draftWire, xqcPass1Wire]) {
		assert.ok(rewriterWire.includes("BOUNDARY_RECENT_SENTINEL"), "rewriter keeps recent tail");
		assert.ok(
			rewriterWire.includes(".pi/notes/perf-2x.md"),
			"rewriter preserves dropped note pointer",
		);
		assert.ok(
			!rewriterWire.includes("BOUNDARY_EARLY_SENTINEL"),
			"rewriter omits early bulky history",
		);
		assert.ok(
			rewriterWire.length < sideWire.length / 2,
			`rewriter wire payload (${rewriterWire.length}) must be much smaller than full /side-question (${sideWire.length})`,
		);
	}
	assert.ok(
		sideWire.includes("BOUNDARY_EARLY_SENTINEL") && sideWire.includes("GIANT_TOOL_HEAD_"),
		"/side-question preserves full-session history on the wire",
	);
	console.log(`PASS ${api}: bounded rewriter prefix vs full /side-question wire payload`);
	assert.ok(lifecycle.includes("startup"));
	console.log(
		JSON.stringify({
			host,
			api,
			version: requireRecord(
				JSON.parse(readFileSync(join(host, "package.json"), "utf8")),
				"host package.json",
			)["version"],
			aiVersion: requireRecord(
				JSON.parse(readFileSync(join(aiRoot, "package.json"), "utf8")),
				"pi-ai package.json",
			)["version"],
			sdkPath,
			aiPath,
			extension: ((): string => {
				const extension = loader.getExtensions().extensions.at(0);
				if (extension === undefined) {
					throw new Error("writer extension missing");
				}
				return extension.path;
			})(),
			requests: requests.length,
			lifecycle,
		}),
	);
} finally {
	try {
		if (session !== undefined) {
			await close();
		}
	} finally {
		globalThis.fetch = originalFetch;
		socket.mock.restore();
		rmSync(temp, { recursive: true, force: true });
	}
}
