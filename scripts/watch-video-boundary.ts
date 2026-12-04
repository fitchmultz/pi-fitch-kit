import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { injectVideo, resolveVideoRoute } from "../extensions/watch-video.ts";
import { jsonList, requireRecord } from "./test-harness.ts";

const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-"));
let activeVideoExecCwd: string | undefined;
let activeVideoExecError: string | undefined;
process.once("exit", () => rmSync(cwd, { recursive: true, force: true }));
const extension = fileURLToPath(new URL("../extensions/watch-video.ts", import.meta.url));
const filename = "clip.MP4";
// An ISO BMFF file-type box is sufficient to exercise the file-signature check and byte-preserving transport.
const clip = Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex");
const data = clip.toString("base64");
const answer = "Video analysis text.";
await writeFile(join(cwd, filename), clip);
const movedVideoDir = join(cwd, "moved-video");
await mkdir(movedVideoDir, { recursive: true });
await writeFile(join(movedVideoDir, "moved.mp4"), clip);

const runtime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
const registry = new ModelRegistry(runtime);

function registerModel({
	provider,
	api,
	baseUrl,
	id,
	reasoning = false,
}: Pick<Model<Api>, "provider" | "api" | "baseUrl" | "id"> & { reasoning?: boolean }): Model<Api> {
	registry.registerProvider(provider, {
		api,
		baseUrl,
		apiKey: "offline-test-key",
		models: [
			{
				id,
				name: id,
				reasoning,
				input: ["text", "image"],
				contextWindow: 128_000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const model = registry.find(provider, id);
	assert.ok(model, `missing configured ${provider}/${id}`);
	return model;
}

const router = "https://openrouter.ai/api/v1";
const completions = registerModel({
	provider: "video-chat-test",
	api: "openai-completions",
	baseUrl: router,
	id: "google/gemini-4-neon",
});
const stillImage = registerModel({
	provider: "video-hidden-test",
	api: "openai-completions",
	baseUrl: router,
	id: "openai/gpt-4o",
});
const responses = registerModel({
	provider: "video-responses-test",
	api: "openai-responses",
	baseUrl: router,
	id: "google/gemini-4-neon",
});
const google = registerModel({
	provider: "video-google-test",
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	id: "gemini-4-carbon",
});
const hydrogen = registerModel({
	provider: "google",
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	id: "gemini-4-hydrogen",
	reasoning: true,
});
const vertex = registerModel({
	provider: "video-vertex-test",
	api: "google-vertex",
	baseUrl: "https://aiplatform.googleapis.com",
	id: "gemini-2.5-flash",
});
const installedNeon = registry.find("google", "gemini-4-neon");
const neon =
	installedNeon?.api === "google-interactions"
		? registerModel({
				provider: "video-interactions-test",
				api: "google-interactions",
				baseUrl: google.baseUrl,
				id: "gemini-4-neon",
			})
		: undefined;
const minimax = registerModel({
	provider: "video-minimax-test",
	api: "anthropic-messages",
	baseUrl: "https://api.minimax.io/anthropic",
	id: "MiniMax-M3",
});

async function createSession(
	model: Model<Api>,
): Promise<{ session: AgentSession; journal: SessionManager }> {
	const settingsManager = SettingsManager.inMemory();
	const journal = SessionManager.inMemory(cwd);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noSkills: true,
		noContextFiles: true,
		additionalExtensionPaths: [extension],
		extensionFactories: [
			(pi) => {
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (req: unknown) => {
					if (typeof req === "object" && req !== null) {
						if (activeVideoExecError !== undefined) {
							Object.assign(req, { result: { error: activeVideoExecError } });
						} else if (activeVideoExecCwd !== undefined) {
							Object.assign(req, { result: { cwd: activeVideoExecCwd } });
						}
					}
				});
			},
			createCodemodeExtension({ models: false }),
		],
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
	});
	await session.bindExtensions({ mode: "rpc", onError: (error) => assert.fail(error.error) });
	return { session, journal };
}

function toolOf(session: AgentSession) {
	const tool = session.extensionRunner.getToolDefinition("watch_video");
	assert.ok(tool);
	return tool;
}

function executeVideo(
	session: AgentSession,
	path = filename,
	question?: string,
	callId = "verify",
) {
	const signal = AbortSignal.timeout(5000);
	const context = session.extensionRunner.createToolContext(callId, signal);
	return toolOf(session).execute(callId, { path, question }, signal, undefined, context);
}

function executeDelegatedVideo(session: AgentSession, path = filename, question?: string) {
	return executeVideo(session, path, question, "codemode/verify");
}

type Wire = { url: URL; body: Record<string, unknown> };

function captureFetch(reply: (request: Wire) => Response): typeof fetch {
	return async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		assert.equal(request.method, "POST");
		const bytes = await request.arrayBuffer();
		const body =
			request.headers.get("content-encoding") === "zstd"
				? zstdDecompressSync(bytes)
				: Buffer.from(bytes);
		return reply({ url, body: requireRecord(JSON.parse(body.toString()), "native JSON request") });
	};
}

function sse(events: unknown[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function completion(delta: Record<string, unknown>, finishReason = "stop"): Response {
	return sse([
		{
			id: "chat-1",
			object: "chat.completion.chunk",
			created: 1,
			model: completions.id,
			choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finishReason }],
		},
	]);
}

function callTool(name: string, input: Record<string, unknown>): Response {
	return completion(
		{
			tool_calls: [
				{
					index: 0,
					id: `call_${name}`,
					type: "function",
					function: { name, arguments: JSON.stringify(input) },
				},
			],
		},
		"tool_calls",
	);
}

function userParts(body: Record<string, unknown>, turns: string, field: string): unknown[] {
	const turn = requireRecord(jsonList(body[turns], turns).at(-1), "user turn");
	assert.equal(
		turn.role ?? turn.type,
		turns === "input" && turn.type === "user_input" ? "user_input" : "user",
	);
	return jsonList(turn[field], "user content");
}

function expectExposure(session: AgentSession, expected: "hidden" | "direct"): void {
	const context = session.extensionRunner.createToolContext(
		"verify-exposure",
		AbortSignal.timeout(5000),
	);
	assert.equal(
		session.getAllTools().find(({ name }) => name === "watch_video")?.exposure,
		expected,
	);
	assert.equal(session.getActiveToolNames().includes("watch_video"), expected === "direct");
	assert.equal(
		context.tools.some(({ name }) => name === "watch_video"),
		expected === "direct",
	);
}

await test("watch_video stays directly exposed across non-video and video models, delegates on non-video models, and works in Codemode", async (t) => {
	const { session, journal } = await createSession(stillImage);
	t.after(() => session.dispose());
	session.setActiveToolsByName(["read", "codemode", "watch_video"]);
	expectExposure(session, "direct");
	assert.deepEqual(session.getActiveToolNames(), ["read", "watch_video", "codemode"]);
	await session.setModel(completions);
	expectExposure(session, "direct");
	await session.setModel(stillImage);
	expectExposure(session, "direct");

	const requests: Wire[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch((request) => {
			requests.push(request);
			if (requests.length === 1) {
				return callTool("watch_video", { path: filename, question: "What happens?" });
			}
			if (requests.length === 2) {
				// Delegated fallback request to the configured Gemini 4 route (google = gemini-4-carbon, or neon on Fitch Pi).
				return neon !== undefined && request.url.pathname.endsWith("/interactions")
					? sse([
							{
								event_type: "interaction.completed",
								interaction: {
									id: "inter-fallback-1",
									model: neon.id,
									status: "completed",
									outputs: [{ type: "text", text: answer }],
									usage: { total_input_tokens: 10, total_output_tokens: 5, total_tokens: 15 },
								},
							},
						])
					: sse([
							{
								candidates: [
									{
										content: { role: "model", parts: [{ text: answer }] },
										finishReason: "STOP",
									},
								],
							},
						]);
			}
			if (requests.length === 3) {
				return completion({ content: "Delegated complete." });
			}
			if (requests.length === 4) {
				return callTool("codemode", {
					code: 'text(ALL_TOOLS.includes("watch_video")); text(await tools.watch_video({path:"clip.MP4"}));',
				});
			}
			if (requests.length === 5) {
				return completion({ content: answer });
			}
			return completion({ content: "Codemode complete." });
		}),
	);

	await session.prompt("Analyze the clip on a non-video model.");
	assert.equal(requests.length, 3);
	assert.match(JSON.stringify(requests[0]?.body.tools), /"name":"watch_video"/u);
	assert.ok(JSON.stringify(requests[1]?.body).includes(data));
	assert.ok(!JSON.stringify(requests[2]?.body).includes(data));

	await session.setModel(completions);
	await session.prompt("Use watch_video inside Codemode.");
	assert.equal(requests.length, 6);
	const entriesText = JSON.stringify(journal.getEntries());
	assert.ok(entriesText.includes(answer));
	assert.ok(!entriesText.includes(data));
});

await test("a native video-capable model attaches the clip in-context, keeps bytes out of journal, and omits video after switching to a non-video model", async (t) => {
	const { session, journal } = await createSession(completions);
	t.after(() => session.dispose());
	expectExposure(session, "direct");
	const requests: Wire[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch((request) => {
			requests.push(request);
			if (requests.length === 1) {
				return callTool("watch_video", { path: filename });
			}
			return completion({ content: requests.length === 2 ? answer : "Switched cleanly" });
		}),
	);
	await session.prompt("Watch the example clip.");
	// Only 2 requests (no blind sidecar completion!): 1) tool_call, 2) main turn with in-context video.
	assert.equal(requests.length, 2);
	const inContext = requests[1]?.body;
	assert.ok(inContext);
	assert.equal(inContext.model, completions.id);
	assert.ok(Array.isArray(inContext.tools), "main session keeps its full tool declarations");
	const parts = userParts(inContext, "messages", "content");
	assert.deepEqual(parts[1], {
		type: "video_url",
		video_url: { url: `data:video/mp4;base64,${data}` },
	});
	const entries = JSON.stringify(journal.getEntries());
	assert.ok(!entries.includes(data), "persisted journal must never contain base64 video bytes");

	// Switch mid-session to a non-video model: raw video bytes must be omitted so it never 400s.
	await session.setModel(stillImage);
	await session.prompt("Follow up on a non-video model.");
	assert.equal(requests.length, 3);
	assert.ok(!JSON.stringify(requests[2]?.body).includes(data));
	assert.match(JSON.stringify(requests[2]?.body), /not attached to this request/u);
});

// ISO BMFF ftyp: major "M4V ", compatible isom/iso2/avc1/mp41, followed by moov.
const m4v = Buffer.from(
	"00000020667479704d3456200000020069736f6d69736f32617663316d703431000000086d6f6f76",
	"hex",
);
for (const suffix of ["mp4", "m4v"]) {
	await test(`M4V-branded .${suffix} sends its original bytes as MP4`, async (t) => {
		const { session } = await createSession(completions);
		t.after(() => session.dispose());
		const path = `apple-video.${suffix}`;
		await writeFile(join(cwd, path), m4v);
		const requests: Wire[] = [];
		t.mock.method(
			globalThis,
			"fetch",
			captureFetch((request) => {
				requests.push(request);
				return completion({ content: answer });
			}),
		);
		const result = await executeDelegatedVideo(session, path);
		assert.deepEqual(result.content, [{ type: "text", text: answer }]);
		assert.equal(requests.length, 1);
		const [request] = requests;
		assert.ok(request);
		assert.deepEqual(userParts(request.body, "messages", "content")[1], {
			type: "video_url",
			video_url: { url: `data:video/mp4;base64,${m4v.toString("base64")}` },
		});
	});
}

await test("local file and base64 request budgets reject before the provider sends", async (t) => {
	const { session } = await createSession({
		...completions,
		inputLimits: { maxRequestBytes: 110 },
	});
	t.after(() => session.dispose());
	const fetch = t.mock.method(globalThis, "fetch", () => new Response(null, { status: 500 }));
	await writeFile(join(cwd, "not-video.mp4"), "not a video");
	await writeFile(join(cwd, "wrong.webm"), clip);
	await writeFile(join(cwd, "large.mp4"), clip);
	await truncate(join(cwd, "large.mp4"), 1024);
	await assert.rejects(executeVideo(session, "not-video.mp4", "?"), /contents do not match/u);
	await assert.rejects(executeVideo(session, "wrong.webm", "?"), /contents do not match/u);
	await assert.rejects(executeVideo(session, "missing.mp4", "?"), /ENOENT/u);
	await assert.rejects(executeVideo(session, "large.mp4", "?"), /fit at most.*Trim or compress/u);
	await assert.rejects(executeVideo(session, filename, "?"), /fit at most.*Trim or compress/u);
	assert.equal(fetch.mock.callCount(), 0);
});

const dataUrl = `data:video/mp4;base64,${data}`;
const inline = { inlineData: { mimeType: "video/mp4", data } };
const nativeVideo = { type: "video", mime_type: "video/mp4", data };
const wireFixtures = [
	{
		model: google,
		turns: "contents",
		parts: "parts",
		part: inline,
		path: /:streamGenerateContent$/u,
	},
	{
		model: vertex,
		turns: "contents",
		parts: "parts",
		part: inline,
		path: /:streamGenerateContent$/u,
	},
	{
		model: responses,
		turns: "input",
		parts: "content",
		part: { type: "input_video", video_url: dataUrl },
		path: /\/responses$/u,
	},
	{
		model: minimax,
		turns: "messages",
		parts: "content",
		part: { type: "video", source: { type: "base64", media_type: "video/mp4", data } },
		path: /\/messages$/u,
	},
	{ model: neon, turns: "input", parts: "content", part: nativeVideo, path: /\/interactions$/u },
];

for (const fixture of wireFixtures) {
	const { model, turns, parts, part, path } = fixture;
	await test(
		`native wire serializer: ${model?.api ?? "google-interactions (Fitch Pi only)"}`,
		{ skip: model === undefined },
		async (t) => {
			assert.ok(model);
			const { session } = await createSession(model);
			t.after(() => session.dispose());
			const requests: Wire[] = [];
			t.mock.method(
				globalThis,
				"fetch",
				captureFetch((request) => {
					requests.push(request);
					// Deliberately echo the body in an upstream error; the tool must not leak it into its result.
					return Response.json(
						{ error: { code: 400, message: `Rejected: ${data}` } },
						{ status: 400 },
					);
				}),
			);
			await assert.rejects(
				executeDelegatedVideo(session, filename, "What color is it?"),
				(error: Error) =>
					error.message.startsWith("Video analysis failed") &&
					error.message.includes("Provider error: 400") &&
					!error.message.includes(data),
			);
			assert.equal(requests.length, 1);
			const [request] = requests;
			assert.ok(request);
			const { body, url } = request;
			assert.match(url.pathname, path);
			assert.equal(body.tools, undefined);
			if (model.api === "google-interactions" || model.api === "openai-responses") {
				assert.equal(body.store, false);
			}
			const user = userParts(body, turns, parts);
			assert.equal(user.length, 2);
			assert.match(JSON.stringify(user[0]), /What color is it\?/u);
			assert.deepEqual(user[1], part);
		},
	);
}

await test("Bedrock Converse SDK serializes original bytes using its native video block", async (t) => {
	const model = registry.find("amazon-bedrock", "amazon.nova-lite-v1:0");
	assert.ok(model);
	const route = resolveVideoRoute(model);
	assert.ok(route);
	const requests: unknown[] = [];
	const server = createServer((request, response) => {
		buffer(request)
			.then((bytes) => {
				requests.push(JSON.parse(bytes.toString()));
				response.writeHead(400, {
					"content-type": "application/json",
					"x-amzn-errortype": "ValidationException",
				});
				response.end('{"message":"end of wire test"}');
			})
			.catch((error: unknown) => {
				response.destroy(
					error instanceof Error ? error : new Error("could not capture Bedrock request"),
				);
			});
	});
	t.after(() => server.close());
	await new Promise<void>((ready) => {
		server.listen(0, "127.0.0.1", ready);
	});
	const address = server.address();
	assert.ok(address !== null && typeof address !== "string");
	const local = registerModel({
		...model,
		provider: "video-bedrock-test",
		baseUrl: `http://127.0.0.1:${address.port}`,
	});
	const result = await registry
		.streamSimple(
			local,
			{
				messages: [{ role: "user", content: "What color is it?", timestamp: Date.now() }],
			},
			{
				env: { AWS_BEDROCK_FORCE_HTTP1: "1", AWS_BEDROCK_SKIP_AUTH: "1" },
				cacheRetention: "none",
				onPayload: (payload) =>
					injectVideo(payload, route, { bytes: clip, format: "mp4", mimeType: "video/mp4" }),
			},
		)
		.result();
	assert.equal(requests.length, 1, result.errorMessage);
	const body = requireRecord(requests[0], "Converse request");
	assert.deepEqual(userParts(body, "messages", "content"), [
		{ text: "What color is it?" },
		{ video: { format: "mp4", source: { bytes: data } } },
	]);
});

await test("provider failure messages preserve structured codes and sanitized excerpts while redacting media and credentials", async (t) => {
	const { session } = await createSession(completions);
	t.after(() => session.dispose());
	const { session: googleSession } = await createSession(google);
	t.after(() => googleSession.dispose());
	const { session: responsesSession } = await createSession(responses);
	t.after(() => responsesSession.dispose());
	const longBase64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".repeat(3);
	const shortPrefix = data.slice(0, 16);
	const verboseReason = `Unsupported codec detail: ${"invalid frame rate ".repeat(30)}`;
	const replies: Array<() => Response> = [
		() =>
			new Response(`Line one\n\tLine two data:video/mp4;base64,SHORTDATA and ${longBase64} end`, {
				status: 422,
				headers: { "content-type": "text/plain" },
			}),
		() =>
			Response.json(
				{
					error: {
						status: "INVALID_ARGUMENT",
						message: `Invalid value at 'inline_data.data' (TYPE_BYTES), Base64 decoding failed for "${shortPrefix}..."`,
					},
				},
				{ status: 400 },
			),
		() =>
			Response.json(
				{ error: { code: "rate_limit_error", message: `Quota exceeded: ${data}` } },
				{ status: 429 },
			),
		() => completion({ content: "" }, "content_filter"),
		() =>
			sse([
				{
					promptFeedback: {
						blockReason: "SAFETY",
						safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH" }],
					},
				},
			]),
		() => Response.json({ error: { message: `Quota exceeded: ${data}` } }, { status: 429 }),
		() => completion({ content: "truncated" }, "length"),
		() =>
			Response.json(
				{
					error: {
						status: "UNAUTHENTICATED",
						message:
							"Request failed with Authorization: Bearer secret-bearer-1234, ?key=AIzaSySecretKey1234567890abcd, x-goog-api-key: sk-ant-secret1234567890",
					},
				},
				{ status: 401 },
			),
		() =>
			Response.json(
				{ error: { status: "INVALID_ARGUMENT", message: verboseReason } },
				{ status: 400 },
			),
	];
	let index = 0;
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch(() => {
			const reply = replies[index];
			index += 1;
			assert.ok(reply);
			return reply();
		}),
	);

	await assert.rejects(executeDelegatedVideo(session, filename, "Check error"), (error: Error) => {
		assert.doesNotMatch(error.message, /[\r\n]/u);
		assert.match(error.message, /Provider error: 422 Line one Line two/u);
		assert.ok(!error.message.includes("SHORTDATA"));
		assert.ok(!error.message.includes(longBase64));
		return true;
	});

	await assert.rejects(
		executeDelegatedVideo(session, filename, "Check Google 16-char prefix"),
		(error: Error) => {
			assert.match(error.message, /Provider error: 400 INVALID_ARGUMENT/u);
			assert.match(error.message, /Base64 decoding failed/u);
			assert.ok(!error.message.includes(shortPrefix));
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(session, filename, "Check rate limit"),
		(error: Error) => {
			assert.match(error.message, /Provider error: 429 rate_limit_error/u);
			assert.match(error.message, /Quota exceeded:/u);
			assert.ok(!error.message.includes(data));
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(session, filename, "Check content filter"),
		(error: Error) => {
			assert.match(error.message, /Provider error: content_filter/u);
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(googleSession, filename, "Check Google safety prompt block"),
		(error: Error) => {
			assert.match(error.message, /Provider error: SAFETY HARM_CATEGORY_DANGEROUS_CONTENT/u);
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(responsesSession, filename, "Check responses 429"),
		(error: Error) => {
			assert.match(error.message, /Provider error: 429/u);
			assert.match(error.message, /Quota exceeded:/u);
			assert.ok(!error.message.includes(data));
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(session, filename, "Check empty error"),
		(error: Error) => {
			assert.match(error.message, /\(length\)\. Check this route's access and video limits\.$/u);
			assert.ok(!error.message.includes("Provider error:"));
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(session, filename, "Check credential redaction"),
		(error: Error) => {
			assert.match(error.message, /Provider error: 401.*UNAUTHENTICATED/u);
			assert.ok(!error.message.includes("secret-bearer-1234"));
			assert.ok(!error.message.includes("AIzaSySecretKey1234567890abcd"));
			assert.ok(!error.message.includes("sk-ant-secret1234567890"));
			assert.match(error.message, /\[redacted\]/u);
			assert.ok(!error.message.includes("[redacted]]"));
			return true;
		},
	);

	await assert.rejects(
		executeDelegatedVideo(session, filename, "Check length cap"),
		(error: Error) => {
			assert.match(error.message, /Provider error: 400 INVALID_ARGUMENT/u);
			assert.match(error.message, /Unsupported codec detail/u);
			assert.ok(error.message.endsWith("…"));
			const detail = error.message.split("Provider error: ")[1] ?? "";
			assert.ok(detail.length <= 340, `unexpectedly long error detail: ${detail.length}`);
			return true;
		},
	);
});

await test("delegated fallback selects google/gemini-4-hydrogen with high reasoning over the wire and native Hydrogen stays in-context", async (t) => {
	const requests: Wire[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch((request) => {
			requests.push(request);
			return sse([
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: answer }] },
							finishReason: "STOP",
						},
					],
				},
			]);
		}),
	);

	const { session: nonVideoSession } = await createSession(stillImage);
	t.after(() => nonVideoSession.dispose());
	const ctx = nonVideoSession.extensionRunner.createToolContext(
		"verify-hydrogen",
		AbortSignal.timeout(5000),
	);
	t.mock.method(ctx.modelRegistry, "getAvailable", () => [completions, google, hydrogen]);
	const delegated = await toolOf(nonVideoSession).execute(
		"verify-hydrogen",
		{ path: filename, question: "Check thinking" },
		AbortSignal.timeout(5000),
		undefined,
		ctx,
	);
	assert.deepEqual(delegated.content, [{ type: "text", text: answer }]);
	assert.equal(requests.length, 1);
	const wireReq = requests[0];
	assert.ok(wireReq);
	assert.match(wireReq.url.pathname, /models\/gemini-4-hydrogen:streamGenerateContent$/u);
	const genConfig = requireRecord(wireReq.body.generationConfig, "generationConfig");
	const thinkingConfig = requireRecord(genConfig.thinkingConfig, "thinkingConfig");
	assert.equal(thinkingConfig.includeThoughts, true);
	assert.ok(
		thinkingConfig.thinkingLevel === "HIGH" || typeof thinkingConfig.thinkingBudget === "number",
		`expected high reasoning config, got ${JSON.stringify(thinkingConfig)}`,
	);

	// Native Hydrogen keeps video in-context via session.prompt without delegating.
	const { session: hydrogenSession } = await createSession(hydrogen);
	t.after(() => hydrogenSession.dispose());
	requests.length = 0;
	let promptCall = 0;
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch((request) => {
			requests.push(request);
			promptCall += 1;
			if (promptCall === 1) {
				return sse([
					{
						candidates: [
							{
								content: {
									role: "model",
									parts: [
										{
											functionCall: {
												id: "call-h2",
												name: "watch_video",
												args: { path: filename },
											},
										},
									],
								},
								finishReason: "STOP",
							},
						],
					},
				]);
			}
			return sse([
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "Native Hydrogen OK" }] },
							finishReason: "STOP",
						},
					],
				},
			]);
		}),
	);
	await hydrogenSession.prompt("Watch on native Hydrogen");
	assert.equal(requests.length, 2);
	assert.ok(JSON.stringify(requests[1]?.body).includes(data));
});

await test("watch_video resolves relative paths against pi-change-working-dir and surfaces cwd errors", async (t) => {
	const { session } = await createSession(completions);
	t.after(() => session.dispose());

	const previousFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = previousFetch;
		activeVideoExecCwd = undefined;
		activeVideoExecError = undefined;
	});
	globalThis.fetch = captureFetch(() => completion({ content: answer }));

	activeVideoExecCwd = movedVideoDir;
	const result = await executeDelegatedVideo(session, "moved.mp4", "Check moved cwd");
	assert.deepEqual(result.content, [{ type: "text", text: answer }]);

	activeVideoExecError = "Active working directory was removed.";
	await assert.rejects(
		executeVideo(session, "moved.mp4", "Check cwd error"),
		/Active working directory was removed\./u,
	);
});
