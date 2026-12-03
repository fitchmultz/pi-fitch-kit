import { constants as bufferConstants } from "node:buffer";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { contentText, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRegistry,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { fileTypeFromBuffer } from "file-type";
import { Type } from "typebox";
import { resolveExecutionCwd } from "./execution-cwd.ts";
import {
	collectContextVideos,
	estimateSessionContextBytes,
	formatAttachmentNotice,
	injectToolResultVideos,
	minimalWirePayload,
	type NativeVideoDetails,
	type PreparedToolVideo,
	rankFallbackCandidate,
	recordWatchVideoUsage,
	VideoContextCache,
	type VideoFile,
	type VideoFormat,
	type VideoRoute,
	videoWireMime,
} from "./watch-video-context.ts";

export type { VideoFile, VideoFormat, VideoRoute } from "./watch-video-context.ts";

// OpenRouter /api/v1/models?input_modalities=video, checked 2026-11-25.
// Keep explicit IDs: the same model can be video-capable on its direct API and image-only here.
const openRouterVideoModels: ReadonlySet<string> = new Set([
	"amazon/nova-2-lite-v1",
	"bytedance-seed/seed-2-1-turbo",
	"bytedance-seed/seed-2.0-lite",
	"bytedance-seed/seed-2.0-mini",
	"elorian/glimpse",
	"google/gemini-2.5-flash",
	"google/gemini-2.5-flash-lite",
	"google/gemini-2.5-pro",
	"google/gemini-3-flash-preview",
	"google/gemini-3.1-flash-lite",
	"google/gemini-3.1-flash-lite-preview",
	"google/gemini-3.1-pro-preview",
	"google/gemini-3.1-pro-preview-customtools",
	"google/gemini-3.5-flash",
	"google/gemini-3.5-flash-lite",
	"google/gemini-3.6-flash",
	"google/gemini-3.7-flash",
	"google/gemini-3.8-flash",
	"google/gemini-4-argon",
	"google/gemini-4-carbon",
	"google/gemini-4-hydrogen",
	"google/gemini-4-neon",
	"google/gemini-omni-1.1-flash",
	"google/gemini-omni-1.2-flash",
	"google/gemma-4-26b-a4b-it",
	"google/gemma-4-26b-a4b-it:free",
	"google/gemma-4-31b-it",
	"google/gemma-4-31b-it:free",
	"inclusionai/ling-3.0-flash-vl",
	"meta/muse-ember",
	"meta/muse-spark-1.1",
	"meta/muse-spark-1.2",
	"meta/muse-spark-1.2-contributor",
	"meta/muse-spark-1.3",
	"meta/muse-spark-1.3-contributor",
	"meta/muse-spark-open",
	"meta/muse-wonder",
	"minimax/minimax-m3",
	"minimax/minimax-m3.1-flash",
	"moonshotai/kimi-k3",
	"moonshotai/kimi-k3.1-pro",
	"nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
	"nvidia/nemotron-3.5-super-vl",
	"nvidia/nemotron-3.5-super-vl:free",
	"perceptron/perceptron-mk1",
	"perceptron/perceptron-mk1.5",
	"qwen/qwen3.5-122b-a10b",
	"qwen/qwen3.5-27b",
	"qwen/qwen3.5-35b-a3b",
	"qwen/qwen3.5-397b-a17b",
	"qwen/qwen3.5-9b",
	"qwen/qwen3.5-flash-02-23",
	"qwen/qwen3.5-plus-02-15",
	"qwen/qwen3.5-plus-20260420",
	"qwen/qwen3.6-27b",
	"qwen/qwen3.6-35b-a3b",
	"qwen/qwen3.6-flash",
	"qwen/qwen3.6-plus",
	"qwen/qwen3.7-flash",
	"qwen/qwen3.8-27b",
	"qwen/qwen3.8-flash",
	"qwen/qwen3.8-max-0902",
	"qwen/qwen3.8-max-prime",
	"qwen/qwen3.8-omni-flash",
	"qwen/qwen4-max",
	"rekaai/reka-edge",
	"stepfun/step-3.7-flash",
	"stepfun/step-5-preview",
	"xiaomi/mimo-v2.6-flash",
	"xiaomi/mimo-v2.6-flash-mopd",
	"xiaomi/mimo-v2.6-pro",
	"xiaomi/mimo-v2.6-pro-ultraspeed",
	"z-ai/glm-4.6v",
	"z-ai/glm-5.3-flash",
	"z-ai/glm-5.3-flashx",
	"z-ai/glm-5.3-flashx-legal",
	"z-ai/glm-5v-turbo",
]);

type VideoModel = Pick<Model<Api>, "baseUrl" | "id" | "inputLimits"> & { api: string };

const geminiModels = new Set([
	"gemini-2.5-flash",
	"gemini-2.5-flash-lite",
	"gemini-2.5-pro",
	"gemini-3-flash",
	"gemini-3-flash-preview",
	"gemini-3-pro",
	"gemini-3-pro-preview",
	"gemini-3.1-flash",
	"gemini-3.1-flash-lite",
	"gemini-3.1-flash-lite-preview",
	"gemini-3.1-pro",
	"gemini-3.1-pro-preview",
	"gemini-3.1-pro-preview-customtools",
	"gemini-3.5-flash",
	"gemini-3.5-flash-lite",
	"gemini-3.6-flash",
	"gemini-3.7-flash",
	"gemini-3.8-flash",
	"gemini-4-argon",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-pro-latest",
]);

const geminiFormats: readonly VideoFormat[] = [
	"mp4",
	"mov",
	"webm",
	"mpeg",
	"avi",
	"wmv",
	"3gp",
	"flv",
];
const converseFormats: readonly VideoFormat[] = [
	"mp4",
	"mov",
	"webm",
	"mpeg",
	"mkv",
	"wmv",
	"3gp",
	"flv",
];
const openRouterFormats: readonly VideoFormat[] = ["mp4", "mov", "webm", "mpeg"];
const minimaxFormats: readonly VideoFormat[] = ["mp4", "mov", "avi", "mkv"];
const alibabaFormats: readonly VideoFormat[] = ["mp4", "mov", "avi", "mkv", "flv", "wmv"];
const MB = 1_000_000;
// Use the GenerateContent inline part limit as a conservative budget for the encoded request.
// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/video-understanding#api-endpoint-and-context-window-limits
const vertexInlineBudget = 256 * MB;

/** The endpoint and wire API must agree; a provider label can describe any local proxy. */
export function resolveVideoRoute(model: VideoModel | undefined): VideoRoute | undefined {
	if (model === undefined) {
		return undefined;
	}
	const url = URL.parse(model.baseUrl);
	if (url?.protocol !== "https:") {
		return undefined;
	}
	const route = nativeRoute(model, url);
	if (route === undefined) {
		return undefined;
	}
	const modelLimit = model.inputLimits?.maxRequestBytes ?? route.maxRequestBytes;
	return { ...route, maxRequestBytes: Math.min(modelLimit, route.maxRequestBytes) };
}

function nativeRoute(model: VideoModel, url: URL): VideoRoute | undefined {
	const { api, id } = model;
	switch (api) {
		case "google-interactions":
		case "google-generative-ai":
		case "google-vertex":
			return googleRoute(api, id, url);
		case "bedrock-converse-stream":
			return bedrockRoute(id, url);
		case "openai-completions":
		case "openai-responses":
			return (
				openRouterRoute(model, url) ??
				(api === "openai-completions" ? directCompletionsRoute(id, url) : undefined)
			);
		case "anthropic-messages":
			return minimaxRoute(id, url);
		default:
			return undefined;
	}
}

function googleEndpoint(
	{ hostname, pathname }: URL,
	vertex: boolean,
): "gateway" | "direct" | undefined {
	if (hostname === "gateway.ai.cloudflare.com") {
		const providerPath = vertex
			? /^\/v1\/[^/]+\/[^/]+\/google-vertex-ai(?:\/|$)/u
			: /^\/v1\/[^/]+\/[^/]+\/google-ai-studio(?:\/|$)/u;
		return providerPath.test(pathname) ? "gateway" : undefined;
	}
	const direct = vertex
		? /^(?:(?:[a-z\d-]+|\{location\})-)?aiplatform\.googleapis\.com$/u.test(hostname)
		: hostname === "generativelanguage.googleapis.com";
	return direct ? "direct" : undefined;
}

function googleRoute(api: string, id: string, url: URL): VideoRoute | undefined {
	const model = id.replace(/^(?:(?:publishers\/)?google\/(?:models\/)?|models\/)/u, "");
	if (!geminiModels.has(model) && !/^gemini-robotics-er-2(?:\.\d+)?(?:-preview)?$/u.test(model)) {
		return undefined;
	}
	const vertex = api === "google-vertex";
	const endpoint = googleEndpoint(url, vertex);
	if (endpoint === undefined) {
		return undefined;
	}
	return {
		wire: api === "google-interactions" ? "interactions" : "generate-content",
		maxRequestBytes: Math.min(
			endpoint === "gateway" ? 32 * 1024 * 1024 : Infinity,
			vertex ? vertexInlineBudget : 100 * MB,
		),
		formats: geminiFormats,
	};
}

function bedrockRoute(id: string, { hostname }: URL): VideoRoute | undefined {
	const model = id.replace(
		/^arn:aws(?:-cn|-us-gov)?:bedrock:[\w-]+:(?:\d*):(?:foundation-model|inference-profile)\//u,
		"",
	);
	const nova =
		/^(?:(?:us|eu|apac|global|ca|jp|au|in)\.)?amazon\.nova-(?:2-lite|lite|pro|premier)-v1:0$/u;
	const endpoint = /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/u;
	return endpoint.test(hostname) && nova.test(model)
		? { wire: "converse", maxRequestBytes: 25 * MB, formats: converseFormats }
		: undefined;
}

function openRouterRoute(
	{ api, id, inputLimits }: VideoModel,
	{ hostname, pathname }: URL,
): VideoRoute | undefined {
	if (
		!/^(?:(?:us|eu)\.)?openrouter\.ai$/u.test(hostname) ||
		!/^\/api\/v1\/?$/u.test(pathname) ||
		!openRouterVideoModels.has(id)
	) {
		return undefined;
	}
	return {
		wire: api === "openai-responses" ? "responses" : "completions",
		maxRequestBytes: inputLimits?.maxRequestBytes ?? 10 * MB,
		formats: openRouterFormats,
	};
}

const directCompletions: ReadonlyArray<
	Omit<VideoRoute, "wire"> & { endpoint: RegExp; model: RegExp }
> = [
	{
		endpoint:
			/^(?:dashscope(?:-intl|-us)?|[a-z\d-]+\.[a-z\d-]+\.maas)\.aliyuncs\.com\/compatible-mode\/v1\/?$/u,
		model:
			/^qwen(?:-vl-(?:max|plus)|2\.5-vl-(?:3|7|32|72)b-instruct|3-vl-(?:plus|flash(?:-us)?|(?:8b|30b-a3b|32b|235b-a22b)-(?:instruct|thinking))|-omni-turbo|3(?:\.8)?-omni-flash|3\.5-omni-(?:flash|plus))(?:-latest|-20\d{2}-\d{2}-\d{2})?$/u,
		maxRequestBytes: 10 * MB,
		formats: alibabaFormats,
	},
	{
		endpoint: /^api\.moonshot\.(?:ai|cn)\/v1\/?$/u,
		model: /^(?:kimi-k3|kimi-k3\.1-pro(?:-highspeed)?)$/u,
		maxRequestBytes: 100 * 1024 * 1024,
		formats: ["mp4"],
	},
	{
		endpoint: /^(?:api\.z\.ai|open\.bigmodel\.cn)\/api\/(?:coding\/)?paas\/v4\/?$/u,
		model: /^glm-(?:4\.5v|5\.3-flashx?)$/u,
		maxRequestBytes: 200 * MB,
		formats: ["mp4", "mov", "mkv"],
	},
	{
		endpoint: /^api\.fireworks\.ai\/inference(?:\/v1)?\/?$/u,
		model: /^accounts\/fireworks\/models\/glm-5p3-flash$/u,
		// Fireworks does not publish an inline cap. Bound local base64 and JSON serialization.
		maxRequestBytes: bufferConstants.MAX_STRING_LENGTH,
		formats: ["mp4"],
	},
];

function directCompletionsRoute(id: string, { hostname, pathname }: URL): VideoRoute | undefined {
	const route = directCompletions.find(
		({ endpoint, model }) => endpoint.test(hostname + pathname) && model.test(id),
	);
	return (
		route && { wire: "completions", maxRequestBytes: route.maxRequestBytes, formats: route.formats }
	);
}

function minimaxRoute(id: string, { hostname, pathname }: URL): VideoRoute | undefined {
	return (hostname === "api.minimax.io" || hostname === "api.minimaxi.com") &&
		/^\/anthropic\/?$/u.test(pathname) &&
		/^minimax-m3(?:\.1-flash)?$/iu.test(id)
		? { wire: "minimax", maxRequestBytes: 64 * MB, formats: minimaxFormats }
		: undefined;
}

const videoMimes = {
	mp4: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mpeg: "video/mpeg",
	avi: "video/x-msvideo",
	mkv: "video/x-matroska",
	wmv: "video/x-ms-wmv",
	"3gp": "video/3gpp",
	flv: "video/x-flv",
} satisfies Record<VideoFormat, string>;

type ReadVideoRequest = {
	path: string;
	cwd: string;
	route: VideoRoute;
	question: string;
	signal: AbortSignal | undefined;
};

const isVideoFormat = (value: string): value is VideoFormat => Object.hasOwn(videoMimes, value);
function canonicalFormat(value: string): string {
	switch (value) {
		case "m4v":
			return "mp4";
		case "mpg":
			return "mpeg";
		default:
			return value;
	}
}

export class RouteCapabilityError extends Error {}

export function checkVideoBudget(size: number, overhead: number, limit: number): void {
	if (Math.ceil(size / 3) * 4 + overhead > limit) {
		const available = Math.max(0, Math.floor((limit - overhead) / 4) * 3);
		throw new RouteCapabilityError(
			`This video is ${size.toLocaleString("en-US")} bytes; the selected route can fit at most ` +
				`${available.toLocaleString("en-US")} file bytes inline for this request. Trim or compress the video and try again.`,
		);
	}
}

function videoFormatForPath(path: string, formats: readonly VideoFormat[]): VideoFormat {
	const format = canonicalFormat(extname(path).slice(1).toLowerCase());
	if (!isVideoFormat(format)) {
		throw new Error(
			"Use a video file with an MP4/M4V, MOV, WebM, MPEG/MPG, AVI, MKV, WMV, 3GP, or FLV extension.",
		);
	}
	if (!formats.includes(format)) {
		throw new RouteCapabilityError(
			`This route does not accept .${format} inline. Use ${formats.join(", ")}.`,
		);
	}
	return format;
}

async function matchesFormat(bytes: Buffer, format: VideoFormat): Promise<boolean> {
	const detected = await fileTypeFromBuffer(bytes);
	const detectedFormat =
		detected?.mime === "video/x-ms-asf" ? "wmv" : canonicalFormat(detected?.ext ?? "");
	return detectedFormat === format;
}

/** Validate and read a single bounded file from one descriptor. */
export async function readVideo({
	path,
	cwd,
	route,
	question,
	signal,
}: ReadVideoRequest): Promise<VideoFile> {
	const resolvedPath = resolve(cwd, path.replace(/^~(?=\/|$)/u, homedir()));
	const format = videoFormatForPath(resolvedPath, route.formats);

	const file = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size === 0) {
			throw new Error("The path must point to a non-empty, readable video file.");
		}
		checkVideoBudget(info.size, Buffer.byteLength(JSON.stringify(question)), route.maxRequestBytes);
		signal?.throwIfAborted();
		const bytes = await buffer(
			file.createReadStream({
				start: 0,
				end: info.size - 1,
				autoClose: false,
				...(signal === undefined ? {} : { signal }),
			}),
		);
		if (bytes.length !== info.size || !(await matchesFormat(bytes, format))) {
			throw new Error(
				`The file contents do not match .${format}. Check the file or export the video again.`,
			);
		}
		return { bytes, format, mimeType: videoMimes[format] };
	} finally {
		await file.close();
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function appendToUserTurn(
	payload: unknown,
	shape: { turns: string; roleKey: string; userRole: string; parts: string },
	part: unknown,
): Record<string, unknown> {
	const turns = isRecord(payload) ? payload[shape.turns] : undefined;
	if (!isRecord(payload) || !Array.isArray(turns)) {
		throw new Error(
			"The selected Pi route did not serialize a video request in the expected format.",
		);
	}
	const index = turns.findLastIndex(
		(turn: unknown) => isRecord(turn) && turn[shape.roleKey] === shape.userRole,
	);
	const user: unknown = turns[index];
	const parts = isRecord(user) ? user[shape.parts] : undefined;
	if (!isRecord(user) || !Array.isArray(parts)) {
		throw new Error("The selected Pi route did not serialize a user content list for the video.");
	}
	const content: unknown[] = parts;
	return {
		...payload,
		[shape.turns]: turns.with(index, { ...user, [shape.parts]: [...content, part] }),
	};
}

/** Pi's provider hooks see SDK inputs, before translation to the HTTP request. */
export function injectVideo(
	payload: unknown,
	route: VideoRoute,
	video: VideoFile,
): Record<string, unknown> {
	const empty = appendVideo(payload, route, video, { data: "", bytes: "" });
	checkVideoBudget(
		video.bytes.length,
		Buffer.byteLength(JSON.stringify(empty)),
		route.maxRequestBytes,
	);
	const data = route.wire === "converse" ? "" : video.bytes.toString("base64");
	return appendVideo(payload, route, video, { data, bytes: video.bytes });
}

function appendVideo(
	payload: unknown,
	route: VideoRoute,
	video: VideoFile,
	{ data, bytes }: { data: string; bytes: Uint8Array | "" },
): Record<string, unknown> {
	const msg = { turns: "messages", roleKey: "role", userRole: "user", parts: "content" };
	const mime = videoWireMime(video, route.wire);
	switch (route.wire) {
		case "interactions": {
			const shape = { turns: "input", roleKey: "type", userRole: "user_input", parts: "content" };
			const part = { type: "video", mime_type: mime, data };
			return { ...appendToUserTurn(payload, shape, part), store: false };
		}
		case "generate-content": {
			const shape = { ...msg, turns: "contents", parts: "parts" };
			return appendToUserTurn(payload, shape, { inlineData: { mimeType: mime, data } });
		}
		case "converse": {
			const format = video.format === "3gp" ? "three_gp" : video.format;
			return appendToUserTurn(payload, msg, { video: { format, source: { bytes } } });
		}
		case "completions":
			return appendToUserTurn(payload, msg, {
				type: "video_url",
				video_url: { url: `data:${mime};base64,${data}` },
			});
		case "responses":
			return appendToUserTurn(
				payload,
				{ ...msg, turns: "input" },
				{ type: "input_video", video_url: `data:${mime};base64,${data}` },
			);
		case "minimax":
			return appendToUserTurn(payload, msg, {
				type: "video",
				source: { type: "base64", media_type: mime, data },
			});
	}
}

const name = "watch_video";
const questionDefault =
	"Describe the video concisely in chronological order with timestamps. Include visual scenes, on-screen text, and any audio or speech you can identify.";
const parameters = Type.Object({
	path: Type.String({
		description:
			"Path to a local video file, relative to the working directory or absolute (~ is supported).",
	}),
	question: Type.Optional(
		Type.String({
			description: "What to look for. Defaults to a timestamped summary of the video and audio.",
		}),
	),
});

// ExtensionContext provides Pi's registry model with an untyped API parameter.
const hasModelApi = (model: ExtensionContext["model"]): model is Model<Api> =>
	typeof model?.api === "string";

function collectRawErrorTokens(
	raw: string,
	pushUnique: (token: string | undefined) => void,
): string | undefined {
	const httpMatch =
		/(?:^|\bHTTP\/[\d.]+\s+|\bAPI error\s*\(|\b(?:status(?:\s+code)?|code)["':=\s]+)([45]\d{2})\b/iu.exec(
			raw,
		);
	pushUnique(httpMatch?.[1]);
	const stopMatch =
		/\b(?:Provider (?:stopped with|finish_reason)|prompt blocked):\s*([A-Za-z][A-Za-z0-9_.-]{0,63})\b/iu.exec(
			raw,
		);
	pushUnique(stopMatch?.[1]);
	const apiCodeMatch =
		/\b((?!TYPE_)[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)*_error)\b/u.exec(raw);
	pushUnique(apiCodeMatch?.[1]);
	return /\bstatus:\s*([a-z][a-z0-9_-]*)\b/iu.exec(raw)?.[1];
}

function extractProviderErrorCode(
	raw: string | undefined,
	rawStopReason?: string,
): string | undefined {
	const parts: string[] = [];
	const pushUnique = (token: string | undefined): void => {
		if (token !== undefined && token !== "" && !parts.includes(token)) {
			parts.push(token);
		}
	};
	if (rawStopReason !== undefined && /^[A-Za-z0-9_.-]{1,64}$/u.test(rawStopReason)) {
		pushUnique(rawStopReason);
	}
	if (raw !== undefined) {
		const streamStatus = collectRawErrorTokens(raw, pushUnique);
		if (parts.length === 0 && streamStatus !== undefined) {
			parts.push(`status: ${streamStatus}`);
		}
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

type VideoCompletion = {
	registry: ModelRegistry;
	model: Model<Api>;
	route: VideoRoute;
	video: VideoFile;
	question: string;
	signal: AbortSignal | undefined;
	recordUsage?: (response: AssistantMessage) => void;
};

async function completeVideo({
	registry,
	model,
	route,
	video,
	question,
	signal,
	recordUsage,
}: VideoCompletion): Promise<string> {
	const injection: { attached?: true; error?: Error } = {};
	const response = await registry
		.streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: [{ type: "text", text: question }], timestamp: Date.now() },
				],
			},
			{
				cacheRetention: "none",
				...(signal === undefined ? {} : { signal }),
				onPayload(payload) {
					try {
						const request = injectVideo(payload, route, video);
						injection.attached = true;
						return request;
					} catch (error) {
						if (error instanceof Error) {
							injection.error = error;
						}
						throw error;
					}
				},
			},
		)
		.result();
	recordUsage?.(response);
	if (injection.error !== undefined) {
		throw injection.error;
	}
	signal?.throwIfAborted();
	if (response.stopReason !== "stop" || injection.attached !== true) {
		const code = extractProviderErrorCode(
			response.errorMessage,
			response.stopReason === "error" ? response.rawStopReason : undefined,
		);
		const suffix = code === undefined ? "" : ` Provider error: ${code}`;
		throw new Error(
			`Video analysis failed on ${model.provider}/${model.id} (${response.stopReason}). Check this route's access and video limits.${suffix}`,
		);
	}
	const answer = contentText(response.content).trim();
	if (answer === "") {
		throw new Error("The model returned no video analysis text.");
	}
	return answer;
}

const resolveFallbackCandidates = (
	registry: ModelRegistry,
): Array<{ model: Model<Api>; route: VideoRoute }> => {
	const candidates: Array<{ model: Model<Api>; route: VideoRoute; rank: number }> = [];
	for (const candidate of registry.getAvailable()) {
		const route = resolveVideoRoute(candidate);
		if (route !== undefined) {
			candidates.push({ model: candidate, route, rank: rankFallbackCandidate(candidate) });
		}
	}
	candidates.sort((a, b) => a.rank - b.rank);
	return candidates.map(({ model, route }) => ({ model, route }));
};

const isTransientServiceError = (error: unknown): boolean =>
	error instanceof Error && /\b(?:502|503|504|service_unavailable)\b/iu.test(error.message);

const shouldAdvanceFallbackCandidate = (error: unknown): boolean =>
	error instanceof RouteCapabilityError || isTransientServiceError(error);

const runDelegatedVideo = async (
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	candidates: ReadonlyArray<{ model: Model<Api>; route: VideoRoute }>,
	request: { path: string; cwd: string; prompt: string; signal: AbortSignal | undefined },
): Promise<{ answer: string; video: VideoFile; model: Model<Api> }> => {
	const recordUsage = (response: AssistantMessage): void => recordWatchVideoUsage(pi, response);
	let lastError: unknown;
	for (let index = 0; index < candidates.length; index += 1) {
		const entry = candidates[index];
		if (entry === undefined) {
			continue;
		}
		try {
			const video = await readVideo({
				path: request.path,
				cwd: request.cwd,
				route: entry.route,
				question: request.prompt,
				signal: request.signal,
			});
			const answer = await completeVideo({
				registry: ctx.modelRegistry,
				model: entry.model,
				route: entry.route,
				video,
				question: request.prompt,
				signal: request.signal,
				recordUsage,
			});
			return { answer, video, model: entry.model };
		} catch (error) {
			lastError = error;
			if (!shouldAdvanceFallbackCandidate(error) || index === candidates.length - 1) {
				throw error;
			}
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error(
				"The active model does not support native video and no configured video-capable fallback route (such as google/gemini-4-neon) is available.",
			);
};

const createTool = (
	pi: ExtensionAPI,
	cache: VideoContextCache,
): ToolDefinition<typeof parameters> => ({
	name,
	label: "Watch video",
	description:
		"Attach a local video for direct native inspection when the active model supports video, or delegate video analysis to Gemini 4 when it does not.",
	parameters,
	async execute(toolCallId, { path, question }, signal, _onUpdate, ctx) {
		const resolvedCwd = resolveExecutionCwd(pi, ctx);
		if (!resolvedCwd.ok) {
			throw new Error(resolvedCwd.error);
		}
		const requested = question?.trim() ?? "";
		const prompt = requested === "" ? questionDefault : requested;
		const { model } = ctx;
		const route = resolveVideoRoute(model);
		const isNestedCodemodeCall = toolCallId.includes("/");
		if (hasModelApi(model) && route !== undefined && !isNestedCodemodeCall) {
			const resolvedPath = resolve(resolvedCwd.cwd, path.replace(/^~(?=\/|$)/u, homedir()));
			const video = await readVideo({
				path,
				cwd: resolvedCwd.cwd,
				route,
				question: prompt,
				signal,
			});
			// Reject oversized inline requests immediately against both the wire envelope and
			// the active session's conversation overhead before claiming the clip is attached.
			const envelopePayload = minimalWirePayload(route.wire, model.id, prompt);
			injectVideo(envelopePayload, route, video);
			checkVideoBudget(
				video.bytes.length,
				estimateSessionContextBytes(ctx) + Buffer.byteLength(JSON.stringify(envelopePayload)) + 512,
				route.maxRequestBytes,
			);
			cache.set(resolvedPath, video);
			const details: NativeVideoDetails = {
				mode: "native",
				path: resolvedPath,
				format: video.format,
				mimeType: video.mimeType,
				bytes: video.bytes.length,
				model: `${model.provider}/${model.id}`,
			};
			return {
				content: [{ type: "text", text: formatAttachmentNotice(path, video, requested) }],
				details,
			};
		}
		const candidates =
			hasModelApi(model) && route !== undefined
				? [{ model, route }]
				: resolveFallbackCandidates(ctx.modelRegistry);
		const delegated = await runDelegatedVideo(pi, ctx, candidates, {
			path,
			cwd: resolvedCwd.cwd,
			prompt,
			signal,
		});
		return {
			content: [{ type: "text", text: delegated.answer }],
			details: {
				mode: "delegated",
				bytes: delegated.video.bytes.length,
				mimeType: delegated.video.mimeType,
				model: `${delegated.model.provider}/${delegated.model.id}`,
			},
		};
	},
});

const loadCachedOrDiskVideo = async (
	details: NativeVideoDetails,
	route: VideoRoute,
	cache: VideoContextCache,
): Promise<VideoFile | undefined> => {
	if (!route.formats.includes(details.format)) {
		return undefined;
	}
	const cached = cache.get(details.path, details.bytes);
	if (cached !== undefined) {
		return cached;
	}
	try {
		const loaded = await readVideo({
			path: details.path,
			cwd: "/",
			route,
			question: "",
			signal: undefined,
		});
		cache.set(details.path, loaded);
		return loaded;
	} catch {
		return undefined;
	}
};

export default function watchVideo(pi: ExtensionAPI): void {
	const cache = new VideoContextCache();
	let requestVideos: PreparedToolVideo[] = [];
	const resetState = (): void => {
		cache.clear();
		requestVideos = [];
	};
	pi.registerTool({ ...createTool(pi, cache), exposure: "direct" });
	pi.on("session_start", resetState);
	pi.on("session_tree", resetState);
	pi.on("session_compact", resetState);
	pi.on("session_shutdown", resetState);
	pi.on("context", async (event, ctx) => {
		const route = resolveVideoRoute(ctx.model);
		const activeRoute = hasModelApi(ctx.model) ? route : undefined;
		const collected = await collectContextVideos(
			event.messages,
			name,
			isVideoFormat,
			activeRoute,
			(details) =>
				activeRoute === undefined
					? Promise.resolve(undefined)
					: loadCachedOrDiskVideo(details, activeRoute, cache),
		);
		requestVideos = collected.videos;
		return collected.messages === undefined ? undefined : { messages: collected.messages };
	});
	pi.on("before_provider_request", (event, ctx) => {
		const route = resolveVideoRoute(ctx.model);
		if (!hasModelApi(ctx.model) || route === undefined || requestVideos.length === 0) {
			return;
		}
		return injectToolResultVideos(event.payload, route, ctx.model.id, requestVideos);
	});
}
