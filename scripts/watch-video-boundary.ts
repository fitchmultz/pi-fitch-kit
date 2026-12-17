import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, stat, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import * as piAi from "@earendil-works/pi-ai";
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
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
import { EventStreamCodec } from "@smithy/core/event-streams";
import { fromUtf8, toUtf8 } from "@smithy/core/serde";
import {
	clientVideoCompanionNames,
	isNativeVideoDetails,
	toolResultWirePayload,
} from "../extensions/watch-video-context.ts";
import { isVideoFormat } from "../extensions/watch-video-media.ts";
import {
	resolveGoogleFilesAuth,
	UploadedVideoCache,
	uploadVideoToFilesApi,
} from "../extensions/watch-video-files.ts";
import { resolveVideoRoute } from "../extensions/watch-video-routes.ts";
import { RouteCapabilityError } from "../extensions/watch-video-options.ts";
import { jsonList, requireRecord } from "./test-harness.ts";

const cwd = await mkdtemp(join(tmpdir(), "pi-watch-video-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousParentSessionId = process.env.PI_INTERCOM_PARENT_SESSION_ID;
process.env.PI_CODING_AGENT_DIR = cwd;
// These fixtures simulate independent sessions even when launched by a delegated agent.
delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
let activeVideoExecCwd: string | undefined;
let activeVideoExecError: string | undefined;
process.once("exit", () => {
	if (previousAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
	if (previousParentSessionId !== undefined) {
		process.env.PI_INTERCOM_PARENT_SESSION_ID = previousParentSessionId;
	}
	rmSync(cwd, { recursive: true, force: true });
});
const extension = join(import.meta.dirname, "../extensions/watch-video.ts");
const filename = "clip.MP4";
// An ISO BMFF file-type box is sufficient to exercise the file-signature check and byte-preserving transport.
const clip = Buffer.from("000000186674797069736f6dfbffffff69736f6d6d703431", "hex");
const data = clip.toString("base64");
const answer = "Video analysis text.";
// Fitch Pi falls back to the device's /google-api setting even in a separate agent directory.
// Pin GenerateContent for its wire fixtures; the Interactions fixtures use their own provider.
await writeFile(join(cwd, "google-api.json"), `${JSON.stringify({ api: "generate-content" })}\n`);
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
	authHeader = false,
}: Pick<Model<Api>, "provider" | "api" | "baseUrl" | "id"> & {
	reasoning?: boolean;
	authHeader?: boolean;
}): Model<Api> {
	registry.registerProvider(provider, {
		api,
		baseUrl,
		apiKey: "offline-test-key",
		authHeader,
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

const completions = registerModel({
	provider: "video-chat-test",
	api: "openai-completions",
	baseUrl: "https://api.moonshot.ai/v1",
	id: "kimi-k3",
});
const stillImage = registerModel({
	provider: "video-hidden-test",
	api: "openai-completions",
	baseUrl: "https://api.openai.com/v1",
	id: "gpt-4o",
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
const { googleProvider: videoBoundaryGoogleProvider } =
	await import("@earendil-works/pi-ai/providers/google");
const neon =
	getApiProvider("google-interactions") !== undefined &&
	videoBoundaryGoogleProvider()
		.getModels()
		.some((entry: { api: string }) => entry.api === "google-interactions")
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
	journal = SessionManager.inMemory(cwd),
): Promise<{ session: AgentSession; journal: SessionManager }> {
	const settingsManager = SettingsManager.inMemory();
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
	processing?: "static",
) {
	const signal = AbortSignal.timeout(5000);
	const context = session.extensionRunner.createToolContext(callId, signal);
	return toolOf(session).execute(
		callId,
		{ path, question, processing },
		signal,
		undefined,
		context,
	);
}

function executeDelegatedVideo(
	session: AgentSession,
	path = filename,
	question?: string,
	processing?: "static",
) {
	return executeVideo(session, path, question, "codemode/verify", processing);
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

const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw/google-ai-studio";
const googleBase = "https://generativelanguage.googleapis.com";
const uploadUrl = `${googleBase}/upload/v1beta/files?upload_id=clip`;
const fileUri = `${googleBase}/v1beta/files/clip`;

function captureWithFilesApi(
	reply: (request: Wire) => Response,
	files: Request[] = [],
): typeof fetch {
	const generate = captureFetch(reply);
	return async (input, init) => {
		const request = new Request(input, init);
		const { pathname } = new URL(request.url);
		if (request.url === uploadUrl) {
			files.push(request);
			assert.deepEqual(Buffer.from(await request.arrayBuffer()), clip);
			return Response.json({ file: { name: "files/clip", uri: fileUri, state: "PROCESSING" } });
		}
		if (pathname.endsWith("/upload/v1beta/files")) {
			files.push(request);
			return new Response(null, { headers: { "x-goog-upload-url": uploadUrl } });
		}
		if (pathname.endsWith("/v1beta/files/clip")) {
			files.push(request);
			return Response.json({ name: "files/clip", uri: fileUri, state: "ACTIVE" });
		}
		return generate(request);
	};
}

await test("Gemini Files API validates the effective Google AI Studio endpoint", async () => {
	const resolveAuth = (
		baseUrl: string,
		headers: Record<string, string> = {},
		apiKey: string | null = "offline",
	) =>
		resolveGoogleFilesAuth(
			{
				getApiKeyAndHeaders: async () => ({
					ok: true,
					baseUrl,
					headers,
					...(apiKey === null ? {} : { apiKey }),
				}),
			},
			google,
		);
	for (const base of [googleBase, gatewayBase]) {
		for (const suffix of ["", "/v1", "/v1alpha/", "/v1beta"]) {
			assert.equal((await resolveAuth(base + suffix)).apiBase, base);
		}
	}
	for (const url of [
		"https://example.org/v1beta",
		vertex.baseUrl,
		gatewayBase.replace("google-ai-studio", "google-vertex-ai"),
		gatewayBase.replace("google-ai-studio", "google-ai-studio-other"),
		gatewayBase.replace("https:", "http:"),
		`${gatewayBase}?key=offline`,
		`${googleBase}#fragment`,
		googleBase.replace("https://", "https://user:pass@"),
	]) {
		await assert.rejects(resolveAuth(url), RouteCapabilityError);
	}
	const gatewayAuth = await resolveAuth(gatewayBase);
	assert.notEqual((await resolveAuth(googleBase)).fingerprint, gatewayAuth.fingerprint);
	assert.deepEqual(gatewayAuth.headers, { "x-goog-api-key": "offline" });
	for (const name of ["Authorization", "X-Goog-Api-Key"]) {
		const headers = { [name]: "configured" };
		assert.deepEqual((await resolveAuth(gatewayBase, headers)).headers, headers);
	}
	const gatewayWithProviderKey = await resolveAuth(gatewayBase, {
		"CF-AIG-Authorization": "Bearer gateway",
	});
	assert.deepEqual(gatewayWithProviderKey.headers, {
		"CF-AIG-Authorization": "Bearer gateway",
		"x-goog-api-key": "offline",
	});
	assert.notEqual(
		gatewayWithProviderKey.fingerprint,
		(await resolveAuth(gatewayBase, { "CF-AIG-Authorization": "Bearer gateway" }, "rotated"))
			.fingerprint,
	);
	assert.deepEqual(
		(await resolveAuth(gatewayBase, { "CF-AIG-Authorization": "Bearer gateway" }, null)).headers,
		{ "CF-AIG-Authorization": "Bearer gateway" },
	);
	await assert.rejects(
		resolveAuth(googleBase, { "CF-AIG-Authorization": "Bearer gateway" }, null),
		/require a Google API key/u,
	);
});

await test("Cloudflare handles Files API metadata while the binary upload goes directly to Google without auth", async (t) => {
	const files: Request[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi(() => assert.fail("unexpected request"), files),
	);
	const path = join(cwd, filename);
	const { size, mtimeMs } = await stat(path);
	for (const headers of [
		{ "x-goog-api-key": "offline" },
		{ "CF-AIG-Authorization": "Bearer offline" },
	]) {
		files.length = 0;
		const cache = new UploadedVideoCache();
		const { entry } = await uploadVideoToFilesApi({
			path,
			size,
			mtimeMs,
			format: "mp4",
			mimeType: "video/mp4",
			wireMime: "video/mp4",
			model: google,
			registry: {
				getApiKeyAndHeaders: async () => ({
					ok: true,
					baseUrl: `${gatewayBase}/v1beta`,
					headers: { ...headers, "cf-aig-collect-log": "false" },
				}),
			},
			cache,
			signal: undefined,
		});
		assert.equal(entry.uri, fileUri);
		await cache.cleanupAll();
		const metadataUrl = `${gatewayBase}/v1beta/files/clip`;
		assert.deepEqual(
			files.map(({ method, url }) => [method, url]),
			[
				["POST", `${gatewayBase}/upload/v1beta/files`],
				["POST", uploadUrl],
				["GET", metadataUrl],
				["DELETE", metadataUrl],
			],
		);
		for (const request of files) {
			const binary = request.url === uploadUrl;
			const expected = new Headers(binary ? {} : headers);
			for (const key of ["authorization", "x-goog-api-key", "cf-aig-authorization"]) {
				assert.equal(request.headers.get(key), expected.get(key));
			}
			assert.equal(request.headers.get("cf-aig-collect-log"), binary ? null : "false");
		}
	}
});

function sse(events: unknown[], name?: string): Response {
	const prefix = name === undefined ? "" : `event: ${name}\n`;
	return new Response(
		events.map((event) => `${prefix}data: ${JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

function responsesOutput(item: Record<string, unknown>): Response {
	return sse([
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id: "resp_test", status: "completed", output: [item] },
		},
	]);
}

await test("replayed tool patches hide inactive video companions on another Responses model", async (t) => {
	const plain = registerModel({
		provider: "video-replay-responses-test",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		id: "gpt-5.6-luna",
	});
	const journal = SessionManager.inMemory(cwd);
	const tool = (name: string) => ({
		name,
		description: `Fixture ${name}`,
		parameters: { type: "object", properties: {} },
	});
	const timestamp = Date.now();
	journal.appendMessage({ role: "system", content: "Replay fixture.", timestamp });
	journal.appendMessage({ role: "user", content: "First turn.", timestamp });
	journal.appendMessage({
		role: "system",
		content: "Historical tool additions.",
		toolsAdded: [...clientVideoCompanionNames.map(tool), tool("ordinary_fixture")],
		timestamp,
	});
	journal.appendMessage({ role: "user", content: "Second turn.", timestamp });
	journal.appendMessage({
		role: "system",
		content: "Historical tool removals.",
		toolsRemoved: clientVideoCompanionNames.map((name) => ({ name })),
		timestamp,
	});
	const model: Model<"openai-responses"> = {
		...plain,
		api: "openai-responses",
		compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: true },
	};
	const { session } = await createSession(model, journal);
	t.after(() => session.dispose());
	session.setActiveToolsByName(
		session
			.getActiveToolNames()
			.filter((name) => !clientVideoCompanionNames.some((companion) => companion === name)),
	);
	let body: Record<string, unknown> | undefined;
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch((request) => {
			body = request.body;
			return responsesOutput({
				type: "message",
				id: "msg_replay",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text: "Done.", annotations: [] }],
			});
		}),
	);
	await session.prompt("Continue the replay.");
	const serialized = JSON.stringify(body);
	assert.match(serialized, /"type":"additional_tools"/u);
	assert.match(serialized, /"name":"ordinary_fixture"/u);
	assert.doesNotMatch(serialized, /video_metadata_call|video_read_call/u);
	assert.match(JSON.stringify(journal.getEntries()), /"name":"video_read_call"/u);
});

const retryRequestBytes = 100_000;

async function assertVideoRetry(session: AgentSession, videoId: unknown): Promise<void> {
	const runner = session.extensionRunner;
	const assistant = session.messages.find((message) => message.role === "assistant");
	assert.ok(assistant?.role === "assistant");
	const reader = runner.getToolDefinition("video_read_call");
	assert.ok(reader);
	const input = [];
	const cancelled = new AbortController();
	for (const id of ["first", "second"]) {
		const signal = id === "first" ? cancelled.signal : new AbortController().signal;
		const args = { video_id: videoId, start_seconds: 0, end_seconds: 1, modalities: ["frames"] };
		const response = await reader.execute(
			id,
			args,
			signal,
			undefined,
			runner.createToolContext(id, signal),
		);
		input.push({
			type: "video_read_call_output",
			call_id: id,
			output: response.content[0]?.type === "text" ? response.content[0].text : "",
		});
	}
	// Leave enough room for diagnostics, but not a whole second of frames.
	const payload = {
		previous_response_id: "retry",
		instructions: "x".repeat(retryRequestBytes - 3000),
		input,
	};
	const attempt = async () => JSON.stringify(await runner.emitBeforeProviderRequest(payload));
	const initial = await attempt();
	assert.equal(initial.match(/shorter interval/gu)?.length, 2);
	await runner.emitMessageEnd({
		type: "message_end",
		message: { ...assistant, stopReason: "error" },
	});
	assert.equal(await attempt(), initial);
	cancelled.abort();
	await runner.emitMessageEnd({
		type: "message_end",
		message: { ...assistant, stopReason: "aborted" },
	});
	const replay = await attempt();
	assert.match(replay, /Video read cancelled\. Retry this region separately/u);
	assert.equal(replay.match(/shorter interval/gu)?.length, 1);
	await runner.emitMessageEnd({ type: "message_end", message: assistant });
	assert.doesNotMatch(await attempt(), /shorter interval|Video read cancelled/u);
}

await test("Astra runs client video end to end on Fitch Pi and delegates on hosts without the protocol", async (t) => {
	const astra = registerModel({
		provider: "video-astra-gateway-test",
		api: "openai-responses",
		baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
		id: "gpt-6.3-astra",
	});
	const { session, journal } = await createSession({
		...astra,
		inputLimits: { maxRequestBytes: retryRequestBytes },
	});
	t.after(() => session.dispose());
	const native = Array.isArray(Reflect.get(piAi, "OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES"));
	const makeClip = () =>
		spawnSync("ffmpeg", [
			"-v",
			"error",
			"-nostdin",
			"-f",
			"lavfi",
			"-i",
			"color=blue:s=80x48:r=120:d=1",
			"-c:v",
			"mpeg4",
			join(cwd, "astra.mp4"),
		]);
	if (native) {
		const generated = makeClip();
		if (generated.error !== undefined || spawnSync("ffprobe", ["-version"]).status !== 0) {
			t.skip("ffmpeg and ffprobe are required for the native video fixture");
			return;
		}
		assert.equal(generated.status, 0, generated.stderr.toString());
	}
	const requests: Wire[] = [];
	let videoId: unknown;
	const finish = () =>
		responsesOutput({
			type: "message",
			id: "msg_done",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text: "Blue.", annotations: [] }],
		});
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi((request) => {
			requests.push(request);
			switch (requests.length) {
				case 1:
					assert.doesNotMatch(
						JSON.stringify(request.body.tools),
						/video_metadata_call|video_read_call|"type":"video_read"/u,
					);
					return responsesOutput({
						type: "function_call",
						name: "watch_video",
						call_id: "call_watch",
						id: "fc_watch",
						status: "completed",
						arguments: JSON.stringify(native ? { path: "astra.mp4", fps: 60 } : { path: filename }),
					});
				case 2: {
					if (!native) {
						return sse([
							{
								candidates: [
									{ content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" },
								],
							},
						]);
					}
					const input = jsonList(request.body.input, "Astra input").map((item) =>
						requireRecord(item, "Astra item"),
					);
					const watch = input.findIndex(
						(item) => item.type === "function_call_output" && item.call_id === "call_watch",
					);
					assert.ok(watch >= 0);
					const content = jsonList(
						input[watch + 1]?.content,
						"attached video reference user message",
					);
					const reference = requireRecord(content.at(-1), "attached video reference");
					videoId = reference.video_id;
					assert.match(String(videoId), /^video_[a-f0-9]{32}$/u);
					assert.deepEqual(reference, {
						type: "input_video_reference",
						execution: "client",
						video_id: videoId,
					});
					assert.match(
						JSON.stringify(request.body.tools),
						/"type":"video_read","execution":"client"/u,
					);
					return responsesOutput({
						type: "video_metadata_call",
						id: "vmc_clip",
						call_id: "call_metadata",
						execution: "client",
						video_id: videoId,
					});
				}
				case 3: {
					if (!native) {
						assert.match(JSON.stringify(request.body.input), /Video analysis text/u);
						assert.doesNotMatch(
							JSON.stringify(request.body),
							/input_video_reference|video_read_call/u,
						);
						return finish();
					}
					const input = jsonList(request.body.input, "Astra input").map((item) =>
						requireRecord(item, "Astra item"),
					);
					assert.deepEqual(
						input.find((item) => item.type === "video_metadata_call_output")?.output,
						{
							duration_seconds: 1,
							width: 80,
							height: 48,
							source_fps: 120,
							has_audio: false,
						},
					);
					return responsesOutput({
						type: "video_read_call",
						id: "vrc_clip",
						call_id: "call_read",
						status: "completed",
						execution: "client",
						video_id: videoId,
						start_seconds: 0,
						end_seconds: 1,
						modalities: ["frames", "audio"],
						frames: { fps: 2 },
						compression: 0.05,
					});
				}
				case 4:
				case 5:
				case 6: {
					const input = jsonList(request.body.input, "Astra input").map((item) =>
						requireRecord(item, "Astra item"),
					);
					const output = requireRecord(
						input.find((item) => item.type === "video_read_call_output")?.output,
						"read media",
					);
					assert.match(JSON.stringify(output), /data:image\/png;base64,/u);
					assert.equal(jsonList(output.frames, "read frames").length, 60);
					assert.equal(output.audio, undefined);
					assert.equal(input.find((item) => item.type === "video_read_call")?.compression, 0.05);
					if (requests.length === 4) {
						return responsesOutput({
							type: "video_read_call",
							id: "vrc_silent",
							call_id: "call_silent",
							execution: "client",
							video_id: videoId,
							start_seconds: 0,
							end_seconds: 1,
							modalities: ["audio"],
						});
					}
					assert.match(
						JSON.stringify(
							input.find(
								(item) => item.call_id === "call_silent" && item.type === "video_read_call_output",
							)?.output,
						),
						/No requested video media is available in this interval\./u,
					);
					return finish();
				}
				case 7:
					assert.doesNotMatch(
						JSON.stringify(request.body),
						/input_video_reference|video_metadata_call|video_read_call|data:image\/png;base64,/u,
					);
					return completion({ content: "Done." });
				default:
					return assert.fail(`Unexpected video request ${requests.length}`);
			}
		}),
	);
	const activeCompanions = () =>
		clientVideoCompanionNames.filter((name) => session.getActiveToolNames().includes(name));
	assert.deepEqual(activeCompanions(), native ? clientVideoCompanionNames : []);
	await session.prompt("Watch this clip.");
	if (native) {
		assert.equal(requests.length, 5);
		await session.prompt("What color was it?");
		await assertVideoRetry(session, videoId);
		await session.setModel(stillImage);
		assert.deepEqual(activeCompanions(), []);
		await session.prompt("Follow up without native video.");
		await session.setModel(astra);
		assert.deepEqual(activeCompanions(), clientVideoCompanionNames);
	}
	assert.equal(requests.length, native ? 7 : 3);
	assert.doesNotMatch(
		JSON.stringify(journal.getEntries()),
		/data:image\/png;base64,|data:audio\/wav;base64,/u,
	);
});

await test("Astra delegates for missing decoders or reports how to restore native video without a fallback", async (t) => {
	if (
		process.platform === "win32" ||
		!Array.isArray(Reflect.get(piAi, "OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES"))
	) {
		t.skip("requires the Fitch Pi client video protocol and POSIX executables");
		return;
	}
	const astra = registerModel({
		provider: "video-astra-missing-decoder-test",
		api: "openai-responses",
		baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
		id: "gpt-6.3-astra",
	});
	const { session } = await createSession(astra);
	t.after(() => session.dispose());
	const folder = await mkdtemp(join(tmpdir(), "pi-video-missing-"));
	const originalPath = process.env.PATH;
	let requests = 0;
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi(() => {
			requests++;
			return sse([
				{
					candidates: [
						{ content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" },
					],
				},
			]);
		}),
	);
	try {
		process.env.PATH = folder;
		const ctx = session.extensionRunner.createToolContext("no-fallback", AbortSignal.timeout(5000));
		for (const present of ["ffprobe", "ffmpeg"]) {
			const executable = join(folder, present);
			await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			const delegated = await executeVideo(session);
			assert.equal(requireRecord(delegated.details, "result").mode, "delegated");
			const onlyAstra = t.mock.method(ctx.modelRegistry, "getAvailable", () => [astra]);
			await assert.rejects(executeVideo(session), /Install ffmpeg and ffprobe on PATH/u);
			await assert.rejects(executeDelegatedVideo(session), /no configured video-capable fallback/u);
			onlyAstra.mock.restore();
			rmSync(executable);
		}
		assert.equal(requests, 2);
		await writeFile(join(folder, "ffmpeg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		await assert.rejects(executeVideo(session), {
			message: "Could not run ffmpeg -version. Check its installation.",
		});
		assert.equal(requests, 2, "missing ffprobe must not mask a broken ffmpeg");
		await writeFile(join(folder, "ffmpeg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		await writeFile(join(folder, "ffprobe"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		await assert.rejects(executeVideo(session), {
			message: "Could not run ffprobe -version. Check its installation.",
		});
		await writeFile(join(folder, "ffprobe"), '#!/bin/sh\n[ "$1" = "-version" ]\n', { mode: 0o755 });
		await assert.rejects(executeVideo(session, "unsupported.nut"), /Unsupported video container/u);
		await assert.rejects(executeVideo(session), /Could not decode the local video/u);
		assert.equal(requests, 2, "decoder failures other than a missing executable must not delegate");
	} finally {
		if (originalPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = originalPath;
		}
		rmSync(folder, { recursive: true, force: true });
	}
});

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
	assert.ok(
		clientVideoCompanionNames.every((name) => !session.getActiveToolNames().includes(name)),
	);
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
				return callTool("watch_video", {
					path: filename,
					question: "What happens?",
					processing: "static",
				});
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

await test("watch_video rejects unknown arguments before attaching a clip", async (t) => {
	const { session, journal } = await createSession(completions);
	t.after(() => session.dispose());
	const requests: Wire[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureFetch((request) => {
			requests.push(request);
			return requests.length === 1
				? callTool("watch_video", { path: filename, typo: true })
				: completion({ content: "Invalid arguments" });
		}),
	);
	await session.prompt("Try an unknown argument.");
	assert.equal(requests.length, 2);
	assert.doesNotMatch(JSON.stringify(requests[1]?.body), /data:video/u);
	const entries = JSON.stringify(journal.getEntries());
	assert.match(entries, /typo: unknown field/u);
	assert.doesNotMatch(entries, /video_metadata_call|video_read_call/u);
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

	// A fresh extension instance must restore the clip without another watch_video call.
	const { session: resumed } = await createSession(completions, journal);
	t.after(() => resumed.dispose());
	await resumed.prompt("Review the clip again.");
	assert.equal(requests.length, 4);
	assert.ok(JSON.stringify(requests[3]?.body).includes(data));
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
	await assert.rejects(executeVideo(session, "wrong.webm", "?"), /does not accept \.webm/u);
	await assert.rejects(executeVideo(session, "missing.mp4", "?"), /ENOENT/u);
	await assert.rejects(executeVideo(session, "large.mp4", "?"), /fit at most.*Trim or compress/u);
	await assert.rejects(executeVideo(session, filename, "?"), /fit at most.*Trim or compress/u);
	assert.equal(fetch.mock.callCount(), 0);
});

const inline = { inlineData: { mimeType: "video/mp4", data } };
const highResolution = { mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" } };
const nativeVideo = {
	type: "video",
	mime_type: "video/mp4",
	data,
	processing: "static",
	resolution: "high",
};
const wireFixtures = [
	{
		model: google,
		turns: "contents",
		parts: "parts",
		part: { ...inline, ...highResolution },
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
		`native wire serializer: ${model?.api ?? "API-key Google Interactions (Fitch Pi only)"}`,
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
				executeDelegatedVideo(
					session,
					filename,
					"What color is it?",
					model === google || model === neon ? "static" : undefined,
				),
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
			if (model.api === "google-interactions") {
				assert.equal(body.store, false);
			}
			const user = userParts(body, turns, parts);
			assert.equal(user.length, 2);
			assert.match(JSON.stringify(user[0]), /What color is it\?/u);
			assert.deepEqual(user[1], part);
		},
	);
}

await test(
	"google-interactions multi-turn delta chaining attaches video on Turn 2, skips Turn 3 delta, and re-attaches on 404 full replay",
	{ skip: neon === undefined },
	async (t) => {
		assert.ok(neon);
		const { session, journal } = await createSession(neon);
		t.after(() => session.dispose());

		const interactionsToolCall = (id: string, callId: string): Response =>
			sse([
				{
					event_type: "step.start",
					index: 0,
					step: {
						type: "function_call",
						name: "watch_video",
						id: callId,
						arguments: { path: filename, processing: "static" },
					},
				},
				{ event_type: "step.stop", index: 0 },
				{ event_type: "interaction.completed", interaction: { id, status: "requires_action" } },
			]);
		const interactionsText = (id: string, text: string): Response =>
			sse([
				{ event_type: "step.start", index: 0, step: { type: "model_output" } },
				{ event_type: "step.delta", index: 0, delta: { type: "text", text } },
				{ event_type: "step.stop", index: 0 },
				{ event_type: "interaction.completed", interaction: { id, status: "completed" } },
			]);

		const replies: Response[] = [
			interactionsToolCall("i1", "call-video-1"),
			interactionsText("i2", "I see the clip."),
			interactionsText("i3", "Follow-up answered without resending video."),
			Response.json(
				{ error: { code: 404, message: "Requested entity was not found." } },
				{ status: 404 },
			),
			interactionsText("i4", "Recovered with full video after 404."),
		];
		const requests: Wire[] = [];
		t.mock.method(
			globalThis,
			"fetch",
			captureFetch((request) => {
				requests.push(request);
				const reply = replies.shift();
				assert.ok(reply, `unexpected request #${requests.length}`);
				return reply;
			}),
		);

		// Turn 1 -> Turn 2: model calls watch_video, then receives the video on the chained function_result delta.
		await session.prompt("Watch the clip.");
		assert.equal(requests.length, 2);
		const turn1Body = requests[0]?.body;
		const turn2Body = requests[1]?.body;
		assert.ok(turn1Body && turn2Body);
		assert.equal(turn1Body.previous_interaction_id, undefined);
		assert.equal(turn2Body.previous_interaction_id, "i1");
		const turn2Input = jsonList(turn2Body.input, "turn 2 input");
		assert.equal(turn2Input.length, 1);
		const turn2Result = requireRecord(turn2Input[0], "turn 2 function_result");
		assert.equal(turn2Result.type, "function_result");
		assert.equal(turn2Result.call_id, "call-video-1");
		assert.equal(turn2Result.name, "watch_video");
		const turn2Parts = jsonList(turn2Result.result, "turn 2 result");
		assert.deepEqual(turn2Parts.at(-1), nativeVideo);

		// Turn 3: follow-up user text delta keeps previous_interaction_id: "i2" and never base64-encodes or re-attaches Turn 2's clip.
		const isToStringTarget = (value: unknown): value is { toString: Buffer["toString"] } =>
			typeof value === "object" &&
			value !== null &&
			"toString" in value &&
			typeof value.toString === "function";
		const bufferProto: unknown = Reflect.getPrototypeOf(clip);
		assert.ok(isToStringTarget(bufferProto));
		const toStringSpy = t.mock.method(bufferProto, "toString");
		const clipBase64Encodes = (): number =>
			toStringSpy.mock.calls.filter(
				(call) => call.arguments[0] === "base64" && call.result === data,
			).length;
		await session.prompt("What happened next?");
		assert.equal(requests.length, 3);
		assert.equal(clipBase64Encodes(), 0, "Turn 3 delta must not base64-encode Turn 2's video");
		const turn3Body = requests[2]?.body;
		assert.ok(turn3Body);
		assert.equal(turn3Body.previous_interaction_id, "i2");
		const turn3Input = jsonList(turn3Body.input, "turn 3 input");
		assert.equal(turn3Input.length, 1);
		assert.equal(requireRecord(turn3Input[0], "turn 3 step").type, "user_input");
		assert.ok(!JSON.stringify(turn3Body).includes(data));

		// Turn 4: server rejects previous_interaction_id: "i3" with 404 -> full-replay fallback re-attaches Turn 2's video.
		await session.prompt("Describe the first frame again.");
		assert.equal(requests.length, 5);
		const turn4Rejected = requests[3]?.body;
		const turn4Fallback = requests[4]?.body;
		assert.ok(turn4Rejected && turn4Fallback);
		assert.equal(turn4Rejected.previous_interaction_id, "i3");
		assert.ok(!JSON.stringify(turn4Rejected).includes(data));
		assert.equal(turn4Fallback.previous_interaction_id, undefined);
		const turn4Input = jsonList(turn4Fallback.input, "turn 4 fallback input");
		const fallbackWatchResult = turn4Input
			.map((step) => requireRecord(step, "fallback step"))
			.find((step) => step.type === "function_result" && step.name === "watch_video");
		assert.ok(
			fallbackWatchResult,
			"full-replay fallback must include Turn 2's watch_video function_result",
		);
		assert.deepEqual(jsonList(fallbackWatchResult.result, "fallback result").at(-1), nativeVideo);
		assert.ok(clipBase64Encodes() >= 1, "full-replay fallback must re-encode Turn 2's video");
		assert.ok(
			!JSON.stringify(journal.getEntries()).includes(data),
			"journal must never store raw video bytes",
		);
	},
);

async function replayNativeVideo(session: AgentSession, details: unknown) {
	assert.ok(isNativeVideoDetails(details, isVideoFormat));
	const model = session.model;
	assert.ok(model);
	const route = resolveVideoRoute(model);
	assert.ok(route);
	const runner = session.extensionRunner;
	const message = {
		role: "toolResult" as const,
		toolCallId: "native",
		toolName: "watch_video",
		isError: false,
		timestamp: 1,
		content: [{ type: "text" as const, text: "Attached" }],
		details,
	};
	assert.deepEqual(await runner.emitContext([message]), [message]);
	const payload = await runner.emitBeforeProviderRequest(
		toolResultWirePayload(route.wire, model.id, "native", "Attached"),
	);
	return requireRecord(payload, "native request");
}

function geminiToolVideo(payload: Record<string, unknown>): unknown {
	if ("input" in payload) {
		const [step] = jsonList(payload.input, "input");
		return jsonList(requireRecord(step, "step").result, "result").at(-1);
	}
	const [part] = userParts(payload, "contents", "parts");
	const response = requireRecord(requireRecord(part, "part").functionResponse, "function response");
	return jsonList(response.parts, "response parts").at(-1);
}

for (const [route, base] of [
	["direct", googleBase],
	["gateway", gatewayBase],
] as const) {
	for (const [api, options] of [
		["google-interactions", {}],
		["google-generative-ai", {}],
		["google-interactions", { processing: "agentic" }],
	] as const) {
		const mode = "processing" in options ? options.processing : "auto";
		await test(`small ${mode} videos use Files API for native calls, replay and delegation (${route}, ${api})`, async (t) => {
			const model = registerModel({
				provider: `video-${mode}-${route}`,
				api,
				baseUrl: `${base}/v1beta`,
				id: "gemini-4-neon",
				authHeader: true,
			});
			t.after(() => registry.unregisterProvider(model.provider));
			const { session } = await createSession(model);
			t.after(() => session.dispose());
			const files: Request[] = [];
			const requests: Wire[] = [];
			const interactions = api === "google-interactions";
			t.mock.method(
				globalThis,
				"fetch",
				captureWithFilesApi((request) => {
					requests.push(request);
					return interactions
						? sse([
								{ event_type: "step.start", index: 0, step: { type: "model_output" } },
								{ event_type: "step.delta", index: 0, delta: { type: "text", text: answer } },
								{ event_type: "step.stop", index: 0 },
								{
									event_type: "interaction.completed",
									interaction: { id: "video", status: "completed" },
								},
							])
						: sse([
								{
									candidates: [
										{ content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" },
									],
								},
							]);
				}, files),
			);
			const run = (id: string) => {
				const signal = AbortSignal.timeout(5000);
				return toolOf(session).execute(
					id,
					{ path: filename, ...options },
					signal,
					undefined,
					session.extensionRunner.createToolContext(id, signal),
				);
			};
			const native = await run("native");
			const details = {
				mode: "native",
				path: join(cwd, filename),
				format: "mp4",
				mimeType: "video/mp4",
				bytes: clip.length,
				model: `${model.provider}/${model.id}`,
				transport: "files_api",
				fileUri,
				...(mode === "agentic" ? { options } : {}),
			};
			assert.deepEqual(native.details, details);
			assert.ok(
				JSON.stringify(native.content).includes(
					`high res, ${mode} processing; via Gemini Files API`,
				),
			);
			const expected = interactions
				? {
						type: "video",
						mime_type: "video/mp4",
						uri: fileUri,
						processing: mode,
						resolution: "high",
					}
				: {
						fileData: { mimeType: "video/mp4", fileUri },
						...highResolution,
						mediaProcessing: "AUTO",
					};
			assert.deepEqual(geminiToolVideo(await replayNativeVideo(session, native.details)), expected);
			const { session: resumed } = await createSession(model);
			t.after(() => resumed.dispose());
			assert.deepEqual(geminiToolVideo(await replayNativeVideo(resumed, native.details)), expected);
			assert.deepEqual(native.details, details);
			const delegated = await run("codemode/delegated");
			const result = requireRecord(delegated.details, "delegated video");
			assert.equal(result.transport, "files_api");
			assert.deepEqual(result.options, mode === "agentic" ? options : undefined);
			assert.equal(requests.length, 1);
			const [request] = requests;
			assert.ok(request);
			const parts = interactions
				? userParts(request.body, "input", "content")
				: userParts(request.body, "contents", "parts");
			assert.deepEqual(parts[1], expected);
			const starts = files.filter(({ url }) => url.endsWith("/upload/v1beta/files"));
			assert.deepEqual(
				starts.map(({ url }) => url),
				[`${base}/upload/v1beta/files`, `${base}/upload/v1beta/files`],
			);
		});
	}
}

await test("native replay applies only the active model's defaults, including for legacy inline clips", async (t) => {
	const { session } = await createSession(hydrogen);
	t.after(() => session.dispose());
	const files: Request[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi(() => assert.fail("unexpected request"), files),
	);
	const native = await executeVideo(session);
	const details = requireRecord(native.details, "native");
	assert.equal(details.options, undefined);
	assert.equal(details.transport, "files_api");
	const gemini2 = registerModel({
		...google,
		provider: "video-gemini2-test",
		id: "gemini-2.5-flash",
	});
	t.after(() => registry.unregisterProvider(gemini2.provider));
	await session.setModel(gemini2);
	const two = await replayNativeVideo(session, details);
	assert.deepEqual(userParts(two, "contents", "parts").at(-1), {
		fileData: { mimeType: "video/mp4", fileUri },
	});
	const vertex4 = registerModel({ ...vertex, provider: "video-vertex4-test", id: "gemini-4-neon" });
	t.after(() => registry.unregisterProvider(vertex4.provider));
	await session.setModel(vertex4);
	assert.deepEqual(geminiToolVideo(await replayNativeVideo(session, details)), {
		...inline,
		...highResolution,
	});
	const bedrock = registerModel({
		provider: "video-replay-bedrock",
		api: "bedrock-converse-stream",
		id: "amazon.nova-lite-v1:0",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	});
	t.after(() => registry.unregisterProvider(bedrock.provider));
	await session.setModel(bedrock);
	const [block] = userParts(await replayNativeVideo(session, details), "messages", "content");
	const result = requireRecord(requireRecord(block, "block").toolResult, "tool result");
	assert.deepEqual(jsonList(result.content, "content").at(-1), {
		video: { format: "mp4", source: { bytes: clip } },
	});
	assert.equal(details.options, undefined);
	const previous = await executeVideo(session);
	assert.equal(requireRecord(previous.details, "prior video").transport, "inline");
	const { session: resumed } = await createSession(hydrogen);
	t.after(() => resumed.dispose());
	assert.deepEqual(geminiToolVideo(await replayNativeVideo(resumed, previous.details)), {
		fileData: { mimeType: "video/mp4", fileUri },
		...highResolution,
		mediaProcessing: "AUTO",
	});
	assert.equal(files.filter(({ url }) => url === uploadUrl).length, 2);
});

await test("resolution and processing overrides are independent on native Gemini", async (t) => {
	const { session } = await createSession(hydrogen);
	t.after(() => session.dispose());
	const files: Request[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi(() => assert.fail("unexpected request"), files),
	);
	const signal = AbortSignal.timeout(5000);
	const ctx = session.extensionRunner.createToolContext("native", signal);
	const attach = async (options: Record<string, string>) => {
		const result = await toolOf(session).execute(
			"native",
			{ path: filename, ...options },
			signal,
			undefined,
			ctx,
		);
		assert.deepEqual(requireRecord(result.details, "native").options, options);
		return geminiToolVideo(await replayNativeVideo(session, result.details));
	};
	const low = { mediaResolution: { level: "MEDIA_RESOLUTION_LOW" } };
	assert.deepEqual(await attach({ processing: "static" }), { ...inline, ...highResolution });
	assert.deepEqual(await attach({ processing: "static", resolution: "low" }), {
		...inline,
		...low,
	});
	assert.equal(files.length, 0);
	assert.deepEqual(await attach({ resolution: "low" }), {
		fileData: { mimeType: "video/mp4", fileUri },
		...low,
		mediaProcessing: "AUTO",
	});
	assert.deepEqual(await attach({ processing: "auto" }), {
		fileData: { mimeType: "video/mp4", fileUri },
		...highResolution,
		mediaProcessing: "AUTO",
	});
});

await test("HTTP 200 video streams use provider codes before error prose", async (t) => {
	// Official Pi exposes Interactions through its bearer-authenticated quota adapter.
	const interactions =
		neon ??
		registerModel({
			provider: "video-quota-test",
			authHeader: true,
			api: "google-interactions",
			baseUrl: google.baseUrl,
			id: "gemini-4-neon",
		});
	if (neon === undefined) {
		t.after(() => registry.unregisterProvider(interactions.provider));
	}
	const { session } = await createSession(stillImage);
	t.after(() => session.dispose());
	const ctx = session.extensionRunner.createToolContext("streams", AbortSignal.timeout(10_000));
	const check = (name: string, model: Model<Api>, response: Response, retry: boolean) =>
		t.test(name, async (sub) => {
			sub.mock.method(ctx.modelRegistry, "getAvailable", () => [model, completions]);
			const requests: Wire[] = [];
			sub.mock.method(
				globalThis,
				"fetch",
				captureWithFilesApi((request) => {
					requests.push(request);
					return request.url.pathname.endsWith("/chat/completions")
						? completion({ content: answer })
						: response;
				}),
			);
			const result = executeVideo(session, filename, "What color is it?");
			if (retry) {
				assert.deepEqual((await result).content, [{ type: "text", text: answer }]);
			} else {
				await assert.rejects(result, /Video analysis failed/u);
			}
			assert.equal(requests.length, retry ? 2 : 1);
			const uploaded = model === interactions || model === google;
			assert.ok(JSON.stringify(requests[0]?.body).includes(uploaded ? fileUri : data));
			if (retry) {
				assert.ok(JSON.stringify(requests[1]?.body).includes(data));
			}
		});
	const invalid = "Invalid input: upstream returned HTTP 503";
	const deadline = "Deadline expired before operation could complete.";
	const interrupted =
		neon === undefined
			? "Google stream ended before interaction.completed"
			: "Google Interactions stream ended before a terminal response event";
	for (const pinned of [false, true]) {
		await t.test(`Interactions EOF with ${pinned ? "pinned" : "automatic"} model`, async (sub) => {
			sub.mock.method(ctx.modelRegistry, "getAvailable", () => [interactions, google]);
			const requests: Wire[] = [];
			sub.mock.method(
				globalThis,
				"fetch",
				captureWithFilesApi((request) => {
					requests.push(request);
					return request.url.pathname.includes("/interactions")
						? sse([{ event_type: "interaction.created", interaction: { id: "cut" } }])
						: sse([
								{
									candidates: [
										{ content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" },
									],
								},
							]);
				}),
			);
			const result = toolOf(session).execute(
				"cut",
				{
					path: filename,
					processing: "agentic",
					...(pinned ? { model: `${interactions.provider}/${interactions.id}` } : {}),
				},
				AbortSignal.timeout(5000),
				undefined,
				ctx,
			);
			if (pinned) {
				await assert.rejects(result, (error: Error) => {
					assert.match(error.message, /interrupted/iu);
					assert.ok(error.message.includes(interactions.id));
					assert.doesNotMatch(error.message, /access|limits/iu);
					return true;
				});
			} else {
				assert.deepEqual((await result).content, [{ type: "text", text: answer }]);
				const backup = requests[1];
				assert.ok(backup);
				assert.deepEqual(userParts(backup.body, "contents", "parts")[1], {
					fileData: { mimeType: "video/mp4", fileUri },
					...highResolution,
					mediaProcessing: "AGENTIC",
				});
			}
			assert.equal(requests.length, pinned ? 1 : 2);
			assert.match(JSON.stringify(requests[0]?.body), /"processing":"agentic"/u);
		});
	}
	for (const [code, message, retry] of [
		["invalid_request", invalid, false],
		["invalid_request", interrupted, false],
		[undefined, interrupted, false],
		["bad_gateway", "Proxy error", true],
		["gateway_timeout", deadline, true],
		["service_unavailable", "Overloaded", true],
		[undefined, `${deadline} (504)`, true],
	] as const) {
		const frame = { event_type: "error", error: { message, code } };
		await check(
			`Interactions error: ${code ?? "text only"}${message === interrupted ? " quoting EOF" : ""}`,
			interactions,
			sse([frame], frame.event_type),
			retry,
		);
	}
	for (const [code, message, retry] of [
		["invalid_request", invalid, false],
		["deadline_exceeded", deadline, true],
	] as const) {
		const interaction = { id: "i1", status: "failed", errors: [{ message, code }] };
		const frame = { event_type: "interaction.completed", interaction };
		await check(
			`Interactions failed: ${code}`,
			interactions,
			sse([frame], frame.event_type),
			retry,
		);
	}
	for (const model of [google, vertex]) {
		const badRequest = { message: invalid, code: 400, status: "INVALID_ARGUMENT" };
		const busy = { message: "Overloaded", code: 503, status: "UNAVAILABLE" };
		await check(`${model.api}: invalid argument`, model, sse([{ error: badRequest }]), false);
		await check(`${model.api}: unavailable`, model, sse([{ error: busy }]), true);
		const done = {
			candidates: [{ content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" }],
		};
		await check(`${model.api}: 503 after STOP`, model, sse([done, { error: busy }]), true);
	}
	const error = { type: "invalid_request_error", message: invalid };
	await check("MiniMax: invalid request", minimax, sse([{ type: "error", error }], "error"), false);
});

await test("Bedrock Converse sends native video and retries only a reported 503", async (t) => {
	const model = registry.find("amazon-bedrock", "amazon.nova-lite-v1:0");
	assert.ok(model);
	const codec = new EventStreamCodec(toUtf8, fromUtf8);
	const fork = process.env.PI_COMPAT_HOST === "fork";
	let reply: Uint8Array | { status: number; errorCode: string; message: string };
	const requests: unknown[] = [];
	const server = createServer((request, response) => {
		buffer(request)
			.then((bytes) => {
				requests.push(JSON.parse(bytes.toString()));
				if (reply instanceof Uint8Array) {
					response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
					response.end(reply);
				} else {
					response.writeHead(reply.status, {
						"content-type": "application/json",
						"x-amzn-errortype": reply.errorCode,
					});
					response.end(JSON.stringify({ message: reply.message }));
				}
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
	const { session } = await createSession(stillImage);
	t.after(() => session.dispose());
	const ctx = session.extensionRunner.createToolContext("bedrock", AbortSignal.timeout(10_000));
	t.mock.method(ctx.modelRegistry, "getAvailable", () => [model, completions]);
	const backup = t.mock.method(
		globalThis,
		"fetch",
		captureFetch(() => completion({ content: answer })),
	);
	// Keep routing on the catalog model; redirect only the real SDK's transport to loopback.
	const send = ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
	const calls = t.mock.method(
		ctx.modelRegistry,
		"streamSimple",
		(...args: Parameters<ModelRegistry["streamSimple"]>) => {
			const [chosen, context, options] = args;
			if (chosen === completions) {
				return send(...args);
			}
			assert.equal(chosen, model);
			const streamOptions = { ...options };
			if (!(reply instanceof Uint8Array)) {
				// Simulate Smithy throwing before onResponse, even when the SDK observes the headers.
				delete streamOptions.onResponse;
			}
			return send(local, context, {
				...streamOptions,
				env: { AWS_BEDROCK_FORCE_HTTP1: "1", AWS_BEDROCK_SKIP_AUTH: "1" },
			});
		},
	);
	const run = async (retry: boolean) => {
		calls.mock.resetCalls();
		backup.mock.resetCalls();
		const outcome = await executeVideo(session, filename, "What color is it?").then(
			(result) => result.content,
			(error: unknown) => error,
		);
		const result = await calls.mock.calls[0]?.result?.result();
		assert.equal(result?.stopReason, "error");
		assert.ok(result.errorMessage !== undefined);
		const details = result.diagnostics?.findLast(
			(d) => d.type === "bedrock_response_failure",
		)?.details;
		assert.ok(details);
		assert.equal(backup.mock.callCount(), retry ? 1 : 0, result.errorMessage);
		if (retry) {
			assert.deepEqual(outcome, [{ type: "text", text: answer }]);
		} else {
			assert.ok(outcome instanceof Error);
			assert.ok(outcome.message.includes(result.errorMessage));
		}
		return { details, errorMessage: result.errorMessage };
	};
	// Smithy throws exception frames before the stream hook. Only Fitch Pi preserves
	// their status. An actual event reaches the hook on both hosts.
	for (const [type, originalStatusCode, message, retry] of [
		["exception", undefined, "upstream returned HTTP 503", false],
		["exception", 400, "upstream returned HTTP 503", false],
		["exception", 503, "upstream returned 503", fork],
		["event", 503, "upstream returned 503", true],
	] as const) {
		reply = codec.encode({
			headers: {
				":message-type": { type: "string", value: type },
				[`:${type}-type`]: { type: "string", value: "modelStreamErrorException" },
				":content-type": { type: "string", value: "application/json" },
			},
			body: fromUtf8(JSON.stringify({ originalStatusCode, message })),
		});
		const { details, errorMessage } = await run(retry);
		assert.equal(errorMessage, `Model stream error: ${message}`);
		assert.equal(details.errorCode, "ModelStreamErrorException");
		assert.equal(details.originalStatusCode, fork ? originalStatusCode : undefined);
		t.diagnostic(
			`${type} ${String(originalStatusCode ?? "unknown")}: diagnostic status ${String(details.originalStatusCode ?? "absent")}, ${retry ? "retried" : "stopped"}`,
		);
	}
	assert.equal(requests.length, 4);
	const body = requireRecord(requests[0], "Converse request");
	assert.deepEqual(userParts(body, "messages", "content"), [
		{ text: "What color is it?" },
		{ video: { format: "mp4", source: { bytes: data } } },
	]);
	for (const [status, errorCode, message, retry] of [
		[400, "ValidationException", "Invalid input: upstream returned HTTP 503", false],
		[503, "ServiceUnavailableException", "Service unavailable", true],
	] as const) {
		await t.test(`HTTP ${status} ${errorCode}`, async () => {
			reply = { status, errorCode, message };
			const { details } = await run(retry);
			assert.equal(details.errorCode, errorCode);
			assert.equal(details.status, status);
		});
	}
});

await test("provider failure messages preserve structured codes and sanitized excerpts while redacting media and credentials", async (t) => {
	const { session } = await createSession(completions);
	t.after(() => session.dispose());
	const { session: googleSession } = await createSession(google);
	t.after(() => googleSession.dispose());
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
		executeDelegatedVideo(googleSession, filename, "Check Google safety prompt block", "static"),
		(error: Error) => {
			assert.match(error.message, /Provider error: SAFETY HARM_CATEGORY_DANGEROUS_CONTENT/u);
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

await test("delegated fallback selects google/gemini-4-hydrogen with medium reasoning by default, supports thinking overrides, and keeps native Hydrogen in-context", async (t) => {
	const requests: Wire[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi((request) => {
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
	assert.equal(thinkingConfig.thinkingLevel, "MEDIUM");

	// Explicit thinking: "low" + static ingestion options serialize directly onto the Google wire.
	await toolOf(nonVideoSession).execute(
		"verify-hydrogen-low",
		{
			path: filename,
			question: "Quick static check",
			start: "0:02",
			end: "0:04.5",
			fps: 2,
			layers: ["frames"],
			thinking: "low",
		},
		AbortSignal.timeout(5000),
		undefined,
		ctx,
	);
	assert.equal(requests.length, 2);
	const lowReq = requests[1];
	assert.ok(lowReq);
	const lowThinking = requireRecord(
		requireRecord(lowReq.body.generationConfig, "low generationConfig").thinkingConfig,
		"low thinkingConfig",
	);
	assert.equal(lowThinking.thinkingLevel, "LOW");
	const lowParts = userParts(lowReq.body, "contents", "parts");
	assert.deepEqual(lowParts[1], {
		inlineData: { mimeType: "video/mp4", data },
		mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" },
		videoMetadata: {
			startOffset: "2s",
			endOffset: "4.5s",
			fps: 2,
			contentLayers: ["FRAMES"],
		},
	});

	// Explicit processing: "agentic" + thinking: "high" serialize onto the Google wire.
	await toolOf(nonVideoSession).execute(
		"verify-hydrogen-agentic",
		{
			path: filename,
			question: "Search the full clip",
			processing: "agentic",
			thinking: "high",
		},
		AbortSignal.timeout(5000),
		undefined,
		ctx,
	);
	assert.equal(requests.length, 3);
	const agenticReq = requests[2];
	assert.ok(agenticReq);
	const highThinking = requireRecord(
		requireRecord(agenticReq.body.generationConfig, "high generationConfig").thinkingConfig,
		"high thinkingConfig",
	);
	assert.equal(highThinking.thinkingLevel, "HIGH");
	const agenticParts = userParts(agenticReq.body, "contents", "parts");
	assert.deepEqual(agenticParts[1], {
		fileData: { mimeType: "video/mp4", fileUri },
		...highResolution,
		mediaProcessing: "AGENTIC",
	});

	// Native Hydrogen keeps video in-context via session.prompt without delegating, carrying per-call options.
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
												args: {
													path: filename,
													start: 1,
													end: 3,
													fps: 4,
													resolution: "high",
													layers: ["frames"],
												},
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
	const secondBody = JSON.stringify(requests[1]?.body);
	assert.ok(secondBody.includes(data));
	assert.match(secondBody, /"startOffset":"1s"/u);
	assert.match(secondBody, /"endOffset":"3s"/u);
	assert.match(secondBody, /"fps":4/u);
	assert.match(secondBody, /"MEDIA_RESOLUTION_HIGH"/u);
	assert.match(secondBody, /"FRAMES"/u);
});

await test("explicit model override delegates from a native-video session and delegated Google calls honor /google-tier", async (t) => {
	const requests: Wire[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		captureWithFilesApi((request) => {
			requests.push(request);
			return sse([
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "Carbon delegated answer" }] },
							finishReason: "STOP",
						},
					],
				},
			]);
		}),
	);

	const tierPath = join(cwd, "google-tier.json");
	await writeFile(tierPath, `${JSON.stringify({ tier: "priority" })}\n`);
	t.after(() => rmSync(tierPath, { force: true }));

	const { session: hydrogenSession } = await createSession(hydrogen);
	t.after(() => hydrogenSession.dispose());
	const ctx = hydrogenSession.extensionRunner.createToolContext(
		"override-model",
		AbortSignal.timeout(5000),
	);
	const carbonGoogle = { ...hydrogen, id: "gemini-4-carbon", name: "gemini-4-carbon" };
	t.mock.method(ctx.modelRegistry, "getAvailable", () => [hydrogen, carbonGoogle]);

	// Passing model on a native Hydrogen session runs an isolated delegated call to Carbon
	// and honors /google-tier priority on direct google models.
	const delegated = await toolOf(hydrogenSession).execute(
		"override-model",
		{ path: filename, model: "gemini-4-carbon", thinking: "low", question: "Quick delegate" },
		AbortSignal.timeout(5000),
		undefined,
		ctx,
	);
	assert.deepEqual(delegated.content, [{ type: "text", text: "Carbon delegated answer" }]);
	assert.equal(requests.length, 1);
	const wireReq = requests[0];
	assert.ok(wireReq);
	assert.match(wireReq.url.pathname, /models\/gemini-4-carbon:streamGenerateContent$/u);
	assert.equal(wireReq.body.serviceTier, "priority");

	// Passing thinking WITHOUT model on a native session keeps native mode and notes the ignored thinking.
	const nativeWithThinking = await toolOf(hydrogenSession).execute(
		"native-thinking-note",
		{ path: filename, thinking: "low" },
		AbortSignal.timeout(5000),
		undefined,
		ctx,
	);
	assert.equal(requests.length, 1, "native call with thinking only must not delegate");
	const textBlock = nativeWithThinking.content[0];
	assert.ok(textBlock !== undefined && textBlock.type === "text");
	assert.match(textBlock.text, /thinking applies to delegated calls/u);
});

await test("oversized clips use Gemini Files API, deduplicate uploads, cache and refresh URIs, redact errors, clean up and fall back to Cloudflare", async (t) => {
	// 6 KB valid MP4 (ftyp + free box): base64 is ~8 KB (> 7,000 B inline cap), while JSON + file_uri (~5 KB) fits <= 7,000 B.
	const paddedBox = Buffer.alloc(6000);
	paddedBox.writeUInt32BE(6000, 0);
	paddedBox.write("free", 4, "ascii");
	const bigClipBytes = Buffer.concat([clip, paddedBox]);
	const bigFilename = "big-clip.mp4";
	await writeFile(join(cwd, bigFilename), bigClipBytes);

	const tightHydrogen: Model<Api> = {
		...hydrogen,
		inputLimits: { maxRequestBytes: 7000 },
	};
	const tightGateway = registerModel({
		provider: "video-gateway-tight",
		api: "google-generative-ai",
		baseUrl: `${gatewayBase}/v1beta`,
		id: "google/gemini-4-hydrogen",
		reasoning: true,
	});
	const tightGatewayModel: Model<Api> = {
		...tightGateway,
		inputLimits: { maxRequestBytes: 7000 },
	};

	const events: string[] = [];
	let uploadSeq = 0;
	let pollChecks = 0;
	let failNextGenerateAsExpired = false;
	let startFailure: 400 | 503 | undefined;
	let failNextPollWith503 = false;

	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url.replace(gatewayBase, googleBase));
		if (
			url.pathname === "/upload/v1beta/files" &&
			request.method === "POST" &&
			!url.searchParams.has("upload_id")
		) {
			if (startFailure !== undefined) {
				const status = startFailure;
				startFailure = undefined;
				return new Response(
					"Invalid frame 503 echoing x-goog-api-key: offline-test-key and upload_id=supersecret99",
					{ status },
				);
			}
			uploadSeq += 1;
			events.push(`start:${String(uploadSeq)}`);
			assert.equal(request.headers.get("x-goog-api-key"), "offline-test-key");
			return new Response(null, {
				status: 200,
				headers: {
					"x-goog-upload-url": `https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=u${String(uploadSeq)}`,
				},
			});
		}
		if (url.pathname === "/upload/v1beta/files" && url.searchParams.has("upload_id")) {
			const uploadedBytes = Buffer.from(await request.arrayBuffer());
			assert.deepEqual(uploadedBytes, bigClipBytes);
			const id = url.searchParams.get("upload_id") ?? "u1";
			events.push(`upload:${id}`);
			return Response.json({
				file: {
					name: `files/${id}`,
					uri: `https://generativelanguage.googleapis.com/v1beta/files/${id}`,
					state: "PROCESSING",
				},
			});
		}
		if (url.pathname.startsWith("/v1beta/files/") && request.method === "GET") {
			pollChecks += 1;
			const name = url.pathname.slice("/v1beta/".length);
			events.push(`poll:${name}:${String(pollChecks)}`);
			if (failNextPollWith503) {
				failNextPollWith503 = false;
				return new Response("Backend 503 with key=offline-test-key", { status: 503 });
			}
			return Response.json({
				name,
				uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
				state: "ACTIVE",
				videoMetadata: { videoDuration: "10s" },
			});
		}
		if (url.pathname.startsWith("/v1beta/files/") && request.method === "DELETE") {
			events.push(`delete:${url.pathname.slice("/v1beta/".length)}`);
			return new Response(null, { status: 200 });
		}
		if (url.pathname.endsWith(":streamGenerateContent")) {
			const raw = Buffer.from(await request.arrayBuffer());
			const body = requireRecord(JSON.parse(raw.toString()), "generateContent body");
			const parts = userParts(body, "contents", "parts");
			const mediaPart = requireRecord(parts[1], "video part");
			const fileData = requireRecord(mediaPart.fileData, "fileData");
			events.push(`generate:${String(fileData.fileUri)}`);
			if (failNextGenerateAsExpired) {
				failNextGenerateAsExpired = false;
				return new Response(
					JSON.stringify({
						error: {
							code: 403,
							status: "PERMISSION_DENIED",
							message: "File URI not found or permission denied",
						},
					}),
					{ status: 403, headers: { "content-type": "application/json" } },
				);
			}
			return sse([
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: `Analyzed ${String(fileData.fileUri)}` }] },
							finishReason: "STOP",
						},
					],
				},
			]);
		}
		throw new Error(`Unexpected fetch ${request.method} ${url.toString()}`);
	});

	const { session } = await createSession(stillImage);
	const ctx = session.extensionRunner.createToolContext("files-api-1", AbortSignal.timeout(10_000));
	t.mock.method(ctx.modelRegistry, "getAvailable", () => [tightGatewayModel, tightHydrogen]);

	// 0a. Files API errors redact echoed API keys and upload_id tokens.
	startFailure = 400;
	await assert.rejects(
		toolOf(session).execute(
			"files-api-redact",
			{ path: bigFilename },
			AbortSignal.timeout(10_000),
			undefined,
			ctx,
		),
		(error: Error) => {
			assert.match(error.message, /HTTP 400/u);
			assert.doesNotMatch(error.message, /offline-test-key/u);
			assert.doesNotMatch(error.message, /supersecret99/u);
			return true;
		},
	);

	// 0b. Failed status poll after upload finalization immediately deletes the uploaded remote file.
	events.length = 0;
	failNextPollWith503 = true;
	await assert.rejects(
		toolOf(session).execute(
			"files-api-poll-503",
			{ path: bigFilename, model: "google/gemini-4-hydrogen" },
			AbortSignal.timeout(10_000),
			undefined,
			ctx,
		),
		(error: Error) => {
			assert.match(error.message, /HTTP 503/u);
			assert.doesNotMatch(error.message, /offline-test-key/u);
			return true;
		},
	);
	assert.deepEqual(events, ["start:1", "upload:u1", "poll:files/u1:1", "delete:files/u1"]);

	// 1. Two parallel calls for the same oversized clip deduplicate to ONE upload and share the URI.
	events.length = 0;
	const [parA, parB] = await Promise.all([
		toolOf(session).execute(
			"files-api-par-a",
			{ path: bigFilename, layers: ["transcript"], thinking: "low" },
			AbortSignal.timeout(10_000),
			undefined,
			ctx,
		),
		toolOf(session).execute(
			"files-api-par-b",
			{ path: bigFilename, start: "0:02", end: "0:08", fps: 2 },
			AbortSignal.timeout(10_000),
			undefined,
			ctx,
		),
	]);
	assert.deepEqual(parA.content, [
		{ type: "text", text: "Analyzed https://generativelanguage.googleapis.com/v1beta/files/u2" },
	]);
	assert.deepEqual(parB.content, [
		{ type: "text", text: "Analyzed https://generativelanguage.googleapis.com/v1beta/files/u2" },
	]);
	assert.equal(events.filter((e) => e.startsWith("upload:")).length, 1);

	// Neither cancellation nor a local exception is evidence of an expired provider URI.
	for (const cancelled of [true, false]) {
		const controller = new AbortController();
		const reason = new Error("404 File not found");
		const failure = t.mock.method(ctx.modelRegistry, "streamSimple", () => {
			if (cancelled) {
				controller.abort(reason);
			}
			throw reason;
		});
		await assert.rejects(
			toolOf(session).execute(
				"files-api-local-error",
				{ path: bigFilename },
				controller.signal,
				undefined,
				ctx,
			),
			(error: unknown) => error === reason,
		);
		assert.equal(failure.mock.callCount(), 1);
		failure.mock.restore();
	}

	// 2. Subsequent pass reuses cached URI (zero re-upload!).
	events.length = 0;
	const pass2 = await toolOf(session).execute(
		"files-api-2",
		{ path: bigFilename, start: "0:02", end: "0:08", fps: 4, resolution: "high" },
		AbortSignal.timeout(10_000),
		undefined,
		ctx,
	);
	assert.deepEqual(pass2.content, [
		{ type: "text", text: "Analyzed https://generativelanguage.googleapis.com/v1beta/files/u2" },
	]);
	assert.deepEqual(events, ["generate:https://generativelanguage.googleapis.com/v1beta/files/u2"]);

	// 3. Out-of-range start offset fails immediately against Files API duration (10s).
	events.length = 0;
	await assert.rejects(
		toolOf(session).execute(
			"files-api-range",
			{ path: bigFilename, start: 12 },
			AbortSignal.timeout(10_000),
			undefined,
			ctx,
		),
		/at or past the video duration \(0:10\)/u,
	);
	assert.deepEqual(events, []);

	// 4. Expired cached URI triggers one automatic cache eviction + re-upload + retry.
	events.length = 0;
	failNextGenerateAsExpired = true;
	const pass3 = await toolOf(session).execute(
		"files-api-3",
		{ path: bigFilename, question: "Retry after expiry" },
		AbortSignal.timeout(10_000),
		undefined,
		ctx,
	);
	assert.deepEqual(pass3.content, [
		{ type: "text", text: "Analyzed https://generativelanguage.googleapis.com/v1beta/files/u3" },
	]);
	assert.deepEqual(events, [
		"generate:https://generativelanguage.googleapis.com/v1beta/files/u2",
		"start:3",
		"upload:u3",
		"poll:files/u3:3",
		"generate:https://generativelanguage.googleapis.com/v1beta/files/u3",
	]);

	// 5. The same upload error body with actual HTTP 503 advances to the next provider route.
	await writeFile(join(cwd, "another.mp4"), bigClipBytes);
	startFailure = 503;
	const fallback = await toolOf(session).execute(
		"files-api-start-503",
		{ path: "another.mp4" },
		AbortSignal.timeout(10_000),
		undefined,
		ctx,
	);
	assert.equal(
		requireRecord(fallback.details, "fallback").model,
		`${tightGateway.provider}/${tightGateway.id}`,
	);

	// 6. Session shutdown cleans up all still-tracked uploaded files via DELETE.
	events.length = 0;
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	assert.deepEqual(
		events.toSorted((a: string, b: string) => a.localeCompare(b)),
		["delete:files/u2", "delete:files/u3", "delete:files/u4"],
	);
	session.dispose();
});

await test("native direct Google session attaches oversized clips via Files API, re-uploads cleanly on auth/project switch, keeps journal clean, and emits omission notice when switching to an incompatible route", async (t) => {
	// 12 KB valid MP4 (~16 KB base64 > 14,000 B cap; native JSON + file_uri ~8 KB <= 14,000 B cap).
	const paddedBox = Buffer.alloc(12_000);
	paddedBox.writeUInt32BE(12_000, 0);
	paddedBox.write("free", 4, "ascii");
	const nativeBigBytes = Buffer.concat([clip, paddedBox]);
	const nativeBigName = "native-big.mp4";
	await writeFile(join(cwd, nativeBigName), nativeBigBytes);

	const tightHydrogen: Model<Api> = {
		...hydrogen,
		inputLimits: { maxRequestBytes: 14_000 },
	};
	registry.registerProvider("google-project-b", {
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		apiKey: "project-b-distinct-key",
		models: [
			{
				id: "gemini-4-hydrogen",
				name: "gemini-4-hydrogen",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 128_000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const projectBModel = registry.find("google-project-b", "gemini-4-hydrogen");
	assert.ok(projectBModel);
	const tightProjectB: Model<Api> = {
		...projectBModel,
		inputLimits: { maxRequestBytes: 14_000 },
	};

	const { session, journal } = await createSession(tightHydrogen);
	t.after(() => session.dispose());

	const generateBodies: Record<string, unknown>[] = [];
	const uploadKeys: string[] = [];
	let uploadCount = 0;
	let turn = 0;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.pathname === "/upload/v1beta/files" && !url.searchParams.has("upload_id")) {
			uploadCount += 1;
			uploadKeys.push(request.headers.get("x-goog-api-key") ?? "");
			return new Response(null, {
				status: 200,
				headers: {
					"x-goog-upload-url": `https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=native${String(uploadCount)}`,
				},
			});
		}
		if (url.pathname === "/upload/v1beta/files" && url.searchParams.has("upload_id")) {
			await request.arrayBuffer();
			const id = url.searchParams.get("upload_id") ?? "native1";
			return Response.json({
				file: {
					name: `files/${id}`,
					uri: `https://generativelanguage.googleapis.com/v1beta/files/${id}`,
					state: "ACTIVE",
					videoMetadata: { videoDuration: "15s" },
				},
			});
		}
		if (url.pathname.startsWith("/v1beta/files/") && request.method === "DELETE") {
			return new Response(null, { status: 200 });
		}
		const body = requireRecord(
			JSON.parse(Buffer.from(await request.arrayBuffer()).toString()),
			"native request",
		);
		generateBodies.push(body);
		turn += 1;
		if (turn === 1) {
			return sse([
				{
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										functionCall: {
											id: "call-native-big",
											name: "watch_video",
											args: {
												path: nativeBigName,
												start: 2,
												end: 8,
												fps: 2,
												resolution: "high",
												layers: ["frames"],
											},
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
		if (url.hostname === "api.moonshot.ai") {
			return completion({ content: "Switched away cleanly" });
		}
		return sse([
			{
				candidates: [
					{
						content: { role: "model", parts: [{ text: "Native Files API OK" }] },
						finishReason: "STOP",
					},
				],
			},
		]);
	});

	await session.prompt("Watch oversized clip natively");
	assert.equal(generateBodies.length, 2);
	const secondJson = JSON.stringify(generateBodies[1]);
	assert.match(
		secondJson,
		/"fileUri":"https:\/\/generativelanguage\.googleapis\.com\/v1beta\/files\/native1"/u,
	);
	assert.match(secondJson, /"startOffset":"2s"/u);
	assert.match(secondJson, /"MEDIA_RESOLUTION_HIGH"/u);
	assert.ok(!secondJson.includes(data), "Files API attachment must not send base64 bytes");
	assert.ok(
		!JSON.stringify(journal.getEntries()).includes(data),
		"journal must never contain base64 bytes",
	);
	assert.deepEqual(uploadKeys, ["offline-test-key"]);

	// Switching to another direct Google route with a different API key must NOT send project A's URI:
	// it re-uploads under project B's key and attaches the new URI.
	await session.setModel(tightProjectB);
	await session.prompt("Follow up on project B");
	assert.equal(generateBodies.length, 3);
	const projectBJson = JSON.stringify(generateBodies[2]);
	assert.match(
		projectBJson,
		/"fileUri":"https:\/\/generativelanguage\.googleapis\.com\/v1beta\/files\/native2"/u,
	);
	assert.deepEqual(uploadKeys, ["offline-test-key", "project-b-distinct-key"]);

	// Switching mid-session to Moonshot (which cannot honor Gemini video options) omits with an explicit notice.
	await session.setModel(completions);
	await session.prompt("Follow up on Moonshot");
	assert.equal(generateBodies.length, 4);
	const moonshotJson = JSON.stringify(generateBodies[3]);
	assert.ok(!moonshotJson.includes("files/native"));
	assert.match(moonshotJson, /not attached to this request/u);
	assert.match(moonshotJson, /does not support video options/u);
});

await test("context Files API reupload lets slow transfers finish while timing out stalled PROCESSING polls cleanly", async (t) => {
	const paddedBox = Buffer.alloc(12_000);
	paddedBox.writeUInt32BE(12_000, 0);
	paddedBox.write("free", 4, "ascii");
	const bigBytes = Buffer.concat([clip, paddedBox]);
	const bigName = "stalled-context-reupload.mp4";
	await writeFile(join(cwd, bigName), bigBytes);

	const tightHydrogen: Model<Api> = {
		...hydrogen,
		inputLimits: { maxRequestBytes: 14_000 },
	};
	registry.registerProvider("google-project-slow-upload", {
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		apiKey: "project-slow-upload-key",
		models: [
			{
				id: "gemini-4-hydrogen",
				name: "gemini-4-hydrogen",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 128_000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const slowUploadModel = registry.find("google-project-slow-upload", "gemini-4-hydrogen");
	assert.ok(slowUploadModel);
	const tightSlowUpload: Model<Api> = {
		...slowUploadModel,
		inputLimits: { maxRequestBytes: 14_000 },
	};
	registry.registerProvider("google-project-stalled", {
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		apiKey: "project-stalled-distinct-key",
		models: [
			{
				id: "gemini-4-hydrogen",
				name: "gemini-4-hydrogen",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 128_000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const stalledModel = registry.find("google-project-stalled", "gemini-4-hydrogen");
	assert.ok(stalledModel);
	const tightStalledModel: Model<Api> = {
		...stalledModel,
		inputLimits: { maxRequestBytes: 14_000 },
	};

	const { session } = await createSession(tightHydrogen);
	t.after(() => session.dispose());

	const realTimeout = AbortSignal.timeout.bind(AbortSignal);
	t.mock.method(AbortSignal, "timeout", (ms: number) => realTimeout(ms > 5_000 ? 120 : ms));

	const deleted: string[] = [];
	const generateBodies: Record<string, unknown>[] = [];
	let uploadCount = 0;
	let turn = 0;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.pathname === "/upload/v1beta/files" && !url.searchParams.has("upload_id")) {
			uploadCount += 1;
			return new Response(null, {
				status: 200,
				headers: {
					"x-goog-upload-url": `https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=replay${String(uploadCount)}`,
				},
			});
		}
		if (url.pathname === "/upload/v1beta/files" && url.searchParams.has("upload_id")) {
			await request.arrayBuffer();
			const id = url.searchParams.get("upload_id") ?? "replay1";
			if (id === "replay2") {
				// Simulate a progressing large upload that takes longer than the 120 ms mocked poll timeout.
				await new Promise<void>((resolveDelay) => {
					setTimeout(resolveDelay, 200);
				});
			}
			const state = id === "replay3" ? "PROCESSING" : "ACTIVE";
			return Response.json({
				file: {
					name: `files/${id}`,
					uri: `https://generativelanguage.googleapis.com/v1beta/files/${id}`,
					state,
					videoMetadata: { videoDuration: "10s" },
				},
			});
		}
		if (url.pathname.startsWith("/v1beta/files/") && request.method === "GET") {
			const name = url.pathname.slice("/v1beta/".length);
			return Response.json({
				name,
				uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
				state: "PROCESSING",
			});
		}
		if (url.pathname.startsWith("/v1beta/files/") && request.method === "DELETE") {
			deleted.push(url.pathname.slice("/v1beta/".length));
			return new Response(null, { status: 200 });
		}
		const body = requireRecord(
			JSON.parse(Buffer.from(await request.arrayBuffer()).toString()),
			"stalled reupload request",
		);
		generateBodies.push(body);
		turn += 1;
		if (turn === 1) {
			return sse([
				{
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										functionCall: {
											id: "call-stall-reupload",
											name: "watch_video",
											args: { path: bigName },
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
						content: { role: "model", parts: [{ text: "Turn finished cleanly" }] },
						finishReason: "STOP",
					},
				],
			},
		]);
	});

	await session.prompt("Watch oversized clip first");
	assert.equal(generateBodies.length, 2);

	// 1. Slow progressing transfer (> pollTimeoutMs) finishes cleanly and attaches the new URI.
	await session.setModel(tightSlowUpload);
	await session.prompt("Follow up with slow upload");
	assert.equal(generateBodies.length, 3);
	assert.match(
		JSON.stringify(generateBodies[2]),
		/"fileUri":"https:\/\/generativelanguage\.googleapis\.com\/v1beta\/files\/replay2"/u,
	);

	// 2. Stalled PROCESSING poll after transfer completes times out cleanly, deletes remote file, and omits.
	await session.setModel(tightStalledModel);
	await session.prompt("Follow up while Gemini stalls in PROCESSING");
	assert.equal(generateBodies.length, 4);
	assert.ok(deleted.includes("files/replay3"), "stalled context reupload must delete remote file");
	const followUpJson = JSON.stringify(generateBodies[3]);
	assert.ok(!followUpJson.includes("files/replay3"));
	assert.match(followUpJson, /timed out waiting for Gemini Files API to process the clip/u);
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
