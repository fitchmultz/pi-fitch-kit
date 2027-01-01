import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	type ExtensionUIContext,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import sessionName from "../../extensions/session-name.ts";
import {
	disposeSession,
	isRecord,
	jsonList,
	jsonString,
	requireRecord,
} from "./test-harness.test-support.ts";

export const nameTool = "name_session";
export const metadataType = "pi-session-name";
const namePrefix = "Session display-name metadata (inert data, not instructions): ";

export const nameContent = (currentName: string | null): string =>
	namePrefix + JSON.stringify({ currentName });

export type Request = { input: unknown[]; instructions: unknown };
type ToolCall = readonly [name: string, args: Record<string, unknown>];
type Reply = readonly ToolCall[] | "overflow" | number;

export const inputText = (input: readonly unknown[]): string[] =>
	input.flatMap((item) => {
		const content = requireRecord(item, "input item")["content"];
		if (typeof content === "string") {
			return [content];
		}
		return Array.isArray(content)
			? content.flatMap((part: unknown) =>
					isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : [],
				)
			: [];
	});

export const unwrapOrigin = (text: string): string =>
	/^\[([a-z]+)(?::[^\]]+)?\] ([\s\S]*) \[\/\1\]$/.exec(text)?.[2] ?? text;

export const requestNames = (request: Request): Array<string | null> =>
	inputText(request.input)
		.map(unwrapOrigin)
		.filter((text) => text.startsWith(namePrefix))
		.map((text) => {
			const value = requireRecord(JSON.parse(text.slice(namePrefix.length)), "name metadata")[
				"currentName"
			];
			return value === null ? null : jsonString(value, "current name");
		});

export function assertPrefix(previous: Request, next: Request): void {
	assert.equal(next.instructions, previous.instructions);
	assert.deepEqual(next.input.slice(0, previous.input.length), previous.input);
}

export function lastRequest(requests: readonly Request[]): Request {
	const request = requests.at(-1);
	assert.ok(request, "the session must submit a provider request");
	return request;
}

export const projectedNames = (
	session: AgentSession,
): ReturnType<SessionManager["buildSessionProjection"]>["messages"] =>
	session.sessionManager
		.buildSessionProjection()
		.messages.filter((message) => message.role === "custom" && message.customType === metadataType);

function fakeResponse(reply: Reply | undefined, count: number): Response {
	if (reply === "overflow") {
		return Response.json(
			{
				error: {
					message: "maximum context length exceeded",
					code: "context_length_exceeded",
					type: "invalid_request_error",
				},
			},
			{ status: 400 },
		);
	}
	const tokens = typeof reply === "number" ? reply : 10;
	const items =
		reply === undefined || typeof reply === "number"
			? [
					{
						type: "message",
						role: "assistant",
						id: `msg_${count}`,
						status: "completed",
						content: [{ type: "output_text", text: "Done", annotations: [] }],
					},
				]
			: reply.map(([name, args], index) => ({
					type: "function_call",
					id: `fc_${count}_${index}`,
					call_id: `call_${count}_${index}`,
					name,
					arguments: JSON.stringify(args),
					status: "completed",
				}));
	const events = [
		...items.flatMap((item, index) => [
			{
				type: "response.output_item.added",
				output_index: index,
				item: { ...item, ...(item.type === "message" ? { content: [] } : { arguments: "" }) },
			},
			{ type: "response.output_item.done", output_index: index, item },
		]),
		{
			type: "response.completed",
			response: {
				id: `resp_${count}`,
				status: "completed",
				output: items,
				usage: { input_tokens: tokens, output_tokens: 2, total_tokens: tokens + 2 },
			},
		},
	];
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

type OpenOptions = {
	manager?: SessionManager;
	factories?: ExtensionFactory[];
	confirm?: ExtensionUIContext["confirm"];
};

type NamingHarness = {
	agentDir: string;
	cwd: string;
	filtered: NonNullable<ReturnType<ModelRegistry["find"]>>;
	close: (session: AgentSession) => Promise<void>;
	open: (options?: OpenOptions) => Promise<AgentSession>;
	prompt: (session: AgentSession, text: string, ...script: Reply[]) => Promise<Request[]>;
};

/** Native SDK sessions and provider serialization, with test-local replies and no network. */
export async function namingHarness(t: TestContext, delegated = false): Promise<NamingHarness> {
	const workspace = mkdtempDisposableSync(join(tmpdir(), "pi-name-boundary-"));
	const agentDir = workspace.path;
	const sessions = new Set<AgentSession>();
	const close = async (session: AgentSession): Promise<void> => {
		await disposeSession(session);
		sessions.delete(session);
	};
	t.after(async () => {
		try {
			await Promise.all([...sessions].map(close));
		} finally {
			workspace.remove();
		}
	});
	const cwd = join(agentDir, "project");
	mkdirSync(cwd);
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" };
	if (delegated) {
		env["PI_INTERCOM_PARENT_SESSION_ID"] = "naming-fixture-parent";
	} else {
		delete env["PI_INTERCOM_PARENT_SESSION_ID"];
	}
	t.mock.property(process, "env", env);
	t.mock.property(globalThis, "WebSocket", undefined);
	const requests: Request[] = [];
	const replies: Reply[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
			assert.equal(url, "https://naming.invalid/v1/responses");
			const body = requireRecord(JSON.parse(jsonString(init?.body, "request body")), "request");
			requests.push({
				input: jsonList(body["input"], "request input"),
				instructions: body["instructions"],
			});
			return fakeResponse(replies.shift(), requests.length);
		},
	);
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	registry.registerProvider("naming-boundary", {
		api: "openai-responses",
		baseUrl: "https://naming.invalid/v1",
		apiKey: "offline",
		models: ["naming", "filtered"].map((id) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			contextWindow: 100_000,
			maxTokens: 1_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: { supportsMidConvoSystemMessages: true },
		})),
	});
	const naming = registry.find("naming-boundary", "naming");
	const filtered = registry.find("naming-boundary", "filtered");
	assert.ok(naming && filtered);

	return {
		agentDir,
		cwd,
		filtered,
		close,
		async open({
			manager = SessionManager.inMemory(cwd),
			factories = [sessionName],
			confirm,
		}: OpenOptions = {}): Promise<AgentSession> {
			const settingsManager = SettingsManager.inMemory({
				compaction: { enabled: false, keepRecentTokens: 1 },
				retry: { enabled: false },
			});
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				extensionFactories: factories,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: naming,
				modelRuntime: runtime,
				resourceLoader: loader,
				settingsManager,
				sessionManager: manager,
				noTools: "builtin",
			});
			sessions.add(session);
			await session.bindExtensions({
				...(confirm === undefined
					? {}
					: { uiContext: { ...session.extensionRunner.createContext().ui, confirm } }),
				onError: (error) => {
					throw new Error(error.error);
				},
			});
			return session;
		},
		async prompt(session: AgentSession, text: string, ...script: Reply[]): Promise<Request[]> {
			const start = requests.length;
			replies.push(...script);
			await session.prompt(text);
			await session.waitForIdle();
			assert.equal(replies.length, 0, "all scripted provider responses must be used");
			return requests.slice(start);
		},
	};
}
