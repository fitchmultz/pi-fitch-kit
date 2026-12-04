import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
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
	formatAttachmentNotice,
	type NativeVideoDetails,
	rankFallbackCandidate,
	recordWatchVideoUsage,
	VideoContextCache,
} from "./watch-video-context.ts";
import {
	resolveVideoRoute,
	type VideoFile,
	type VideoFormat,
	type VideoRoute,
} from "./watch-video-routes.ts";
import {
	injectToolResultVideos,
	nativeVideoTurnEnvelopeBytes,
	type PreparedToolVideo,
	videoWireMime,
} from "./watch-video-wire.ts";

export { resolveVideoRoute, type VideoFile, type VideoFormat, type VideoRoute };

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

const maxErrorExcerptChars = 300;
const minClipPrefixChars = 8;
const minClipSubstringChars = 12;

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

function redactCredentials(text: string): string {
	return text
		.replace(/\bBearer\s+(?:[A-Za-z0-9._~+/=-]{4,}|\[redacted\])/giu, "Bearer [redacted]")
		.replace(
			/([?&](?:api_?key|key|token|access_token|x-goog-api-key)=)[^&\s"',;}\]]+/giu,
			"$1[redacted]",
		)
		.replace(
			/(\b(?:authorization|x-goog-api-key|x-api-key|cf-aig-authorization|api[_-]?key)\b\s*[:=]\s*["']?)(?:Bearer\s+)?(?:\[redacted\]|[^\s"',;}\]]+)/giu,
			"$1[redacted]",
		)
		.replace(
			/\b(?:sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|xai-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,})\b/gu,
			"[redacted]",
		);
}

function matchesClipSample(token: string, clipBase64: string): boolean {
	if (clipBase64.length === 0 || token === "redacted") {
		return false;
	}
	const normalized = token.replace(/\\\//gu, "/");
	if (normalized.length >= minClipPrefixChars && clipBase64.startsWith(normalized)) {
		return true;
	}
	return normalized.length >= minClipSubstringChars && clipBase64.includes(normalized);
}

function redactMediaTokens(text: string, videoBytes: Buffer): string {
	const clipBase64 = videoBytes.toString("base64");
	return text
		.replace(/\bdata:[^;,\s"']+;base64,(?:[A-Za-z0-9+/=]|\\\/)*/giu, "[redacted]")
		.replace(/(?:[A-Za-z0-9+/=]|\\\/){8,}/gu, (token) =>
			token.length >= 128 || matchesClipSample(token, clipBase64) ? "[redacted]" : token,
		);
}

function sanitizeProviderErrorMessage(
	raw: string | undefined,
	videoBytes: Buffer,
): string | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const cleaned = redactMediaTokens(redactCredentials(raw), videoBytes)
		.replace(/[\s\u0000-\u001f\u007f]+/gu, " ")
		.replace(/\[redacted\](?: \[redacted\])+/gu, "[redacted]")
		.trim();
	if (cleaned.length === 0) {
		return undefined;
	}
	if (cleaned.length <= maxErrorExcerptChars) {
		return cleaned;
	}
	return `${cleaned
		.slice(0, maxErrorExcerptChars - 1)
		.trimEnd()
		.toWellFormed()}…`;
}

function formatProviderErrorDetail(
	raw: string | undefined,
	rawStopReason: string | undefined,
	videoBytes: Buffer,
): string | undefined {
	const code = extractProviderErrorCode(raw, rawStopReason);
	const excerpt = sanitizeProviderErrorMessage(raw, videoBytes);
	if (code === undefined) {
		return excerpt;
	}
	if (excerpt === undefined || excerpt === code) {
		return code;
	}
	if (excerpt.startsWith(`${code} `) || excerpt.startsWith(`${code}:`)) {
		return excerpt;
	}
	return `${code}: ${excerpt}`;
}

type VideoCompletion = {
	pi: ExtensionAPI;
	registry: ModelRegistry;
	model: Model<Api>;
	route: VideoRoute;
	video: VideoFile;
	question: string;
	signal: AbortSignal | undefined;
};

async function completeVideo({
	pi,
	registry,
	model,
	route,
	video,
	question,
	signal,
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
				reasoning: "high",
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
	recordWatchVideoUsage(pi, response);
	if (injection.error !== undefined) {
		throw injection.error;
	}
	signal?.throwIfAborted();
	if (response.stopReason !== "stop" || injection.attached !== true) {
		const detail = formatProviderErrorDetail(
			response.errorMessage,
			response.stopReason === "error" ? response.rawStopReason : undefined,
			video.bytes,
		);
		const suffix = detail === undefined ? "" : ` Provider error: ${detail}`;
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
				pi,
				registry: ctx.modelRegistry,
				model: entry.model,
				route: entry.route,
				video,
				question: request.prompt,
				signal: request.signal,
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
				"The active model does not support native video and no configured video-capable fallback route (such as google/gemini-4-hydrogen) is available.",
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
			const attachmentNotice = formatAttachmentNotice(path, video, requested);
			// Reject clips whose own tool-result turn exceeds the route's inline cap;
			// before_provider_request enforces full-request payload budgets at send time.
			const overhead = nativeVideoTurnEnvelopeBytes(
				route.wire,
				model.id,
				toolCallId,
				attachmentNotice,
				video,
			);
			checkVideoBudget(video.bytes.length, overhead, route.maxRequestBytes);
			cache.set(resolvedPath, video);
			return {
				content: [{ type: "text", text: attachmentNotice }],
				details: {
					mode: "native",
					path: resolvedPath,
					format: video.format,
					mimeType: video.mimeType,
					bytes: video.bytes.length,
					model: `${model.provider}/${model.id}`,
				} satisfies NativeVideoDetails,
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
