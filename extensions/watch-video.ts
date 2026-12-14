import { homedir } from "node:os";
import { resolve } from "node:path";
import { contentText, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRegistry,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { resolveExecutionCwd } from "./execution-cwd.ts";
import { applyGoogleTierToPayload } from "./google-tier.ts";
import { createClientVideo } from "./watch-video-client.ts";
import {
	collectContextVideos,
	compareVideoCandidates,
	type ContextVideoLoadResult,
	formatAttachmentNotice,
	type NativeVideoDetails,
	omitClientVideoDeclarations,
	recordWatchVideoUsage,
	resolveExplicitModelCandidates,
	VideoContextCache,
} from "./watch-video-context.ts";
import {
	analysisErrorType,
	ExpiredFileUriError,
	formatProviderErrorDetail,
	isInterruptedVideoStream,
	streamFailureCode,
	TransientVideoError,
} from "./watch-video-errors.ts";
import { resolveGoogleFilesAuth, UploadedVideoCache } from "./watch-video-files.ts";
import {
	isVideoFormat,
	prepareVideoMedia,
	type PrepareVideoMediaRequest,
	readVideo,
	videoFormatForPath,
	videoMimes,
} from "./watch-video-media.ts";
import {
	assertRouteSupportsVideoOptions,
	DEFAULT_DELEGATED_THINKING,
	formatDisplayTimestamp,
	normalizeVideoIngestionOptions,
	RouteCapabilityError,
	type VideoIngestionOptions,
	type VideoThinkingLevel,
} from "./watch-video-options.ts";
import { checkVideoBudget, injectVideo, type VideoMediaSource } from "./watch-video-parts.ts";
import {
	hasModelApi,
	resolveVideoRoute,
	type VideoFile,
	type VideoFormat,
	type VideoRoute,
} from "./watch-video-routes.ts";
import {
	injectToolResultVideos,
	nativeVideoTurnEnvelopeBytes,
	type PreparedToolVideo,
} from "./watch-video-wire.ts";

export {
	checkVideoBudget,
	injectVideo,
	readVideo,
	resolveVideoRoute,
	RouteCapabilityError,
	type VideoFile,
	type VideoFormat,
	type VideoRoute,
};

const name = "watch_video";
const questionDefault =
	"Describe the video concisely in chronological order with timestamps. Include visual scenes, on-screen text, and any audio or speech you can identify.";
const parameters = Type.Object(
	{
		path: Type.String({
			description:
				"Path to a local video file, relative to the working directory or absolute (~ is supported).",
		}),
		question: Type.Optional(
			Type.String({
				description: "What to look for. Defaults to a timestamped summary of the video and audio.",
			}),
		),
		start: Type.Optional(
			Type.Union([Type.Number(), Type.String()], {
				description:
					"Start timestamp for static clipping: seconds (e.g. 12.5) or MM:SS / HH:MM:SS. Gemini routes only; cannot combine with processing: 'agentic'.",
			}),
		),
		end: Type.Optional(
			Type.Union([Type.Number(), Type.String()], {
				description:
					"End timestamp for static clipping: seconds (e.g. 30) or MM:SS / HH:MM:SS. Gemini routes only; cannot combine with processing: 'agentic'.",
			}),
		),
		fps: Type.Optional(
			Type.Number({
				exclusiveMinimum: 0,
				description:
					"Frames per second. Native Astra: override automatic sampling up to source FPS (e.g. 60 or 120). Gemini static: up to 24 (default 1). Omit with processing: 'agentic'.",
			}),
		),
		resolution: Type.Optional(
			Type.Enum(["low", "high"], {
				type: "string",
				description:
					"Per-frame detail on Gemini 3/4: 'low' (default, 70 tok/frame) for general scenes; 'high' (280 tok/frame) for dense text, code, or small UI elements.",
			}),
		),
		layers: Type.Optional(
			Type.Array(Type.Enum(["frames", "audio", "transcript"], { type: "string" }), {
				description:
					"Content layers in static mode (default ['frames', 'audio']). Use ['frames'] for silent UI captures or ['transcript'] to scan long recordings cheaply. Gemini 4 / supported Gemini 3.5+ routes only; cannot combine with processing: 'agentic'.",
			}),
		),
		processing: Type.Optional(
			Type.Enum(["static", "agentic"], {
				type: "string",
				description:
					"Gemini video processing mode: 'static' (default, single-pass lowest latency for short clips) or 'agentic' (dynamic timeline navigation for >5 min recordings or targeted lookups; cannot combine with start/end/fps/layers).",
			}),
		),
		thinking: Type.Optional(
			Type.Enum(["low", "medium", "high", "xhigh"], {
				type: "string",
				description:
					"Reasoning level for delegated video analysis (default 'medium'). Use 'low' for fast checks, 'high'/'xhigh' for deep inspection.",
			}),
		),
		model: Type.Optional(
			Type.String({
				description:
					"Optional video model override for delegated analysis: bare ID (e.g. 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon') or exact 'provider/id'. Passing model on a native-video session runs an isolated delegated sub-call.",
			}),
		),
	},
	{ additionalProperties: false },
);

type WatchVideoParams = Static<typeof parameters>;

function videoAnalysisError(
	model: Model<Api>,
	source: VideoMediaSource,
	response: AssistantMessage,
	reportedCode: string | undefined,
): Error {
	if (isInterruptedVideoStream(response, reportedCode)) {
		return new TransientVideoError(
			`Video analysis on ${model.provider}/${model.id} was interrupted before completion. Retry watch_video or choose another model.`,
		);
	}
	const Failure = analysisErrorType(response, reportedCode);
	const detail = formatProviderErrorDetail(
		response.errorMessage,
		response.stopReason === "error" ? response.rawStopReason : undefined,
		source.kind === "inline" ? source.video.bytes : undefined,
	);
	const suffix = detail === undefined ? "" : ` Provider error: ${detail}`;
	return new Failure(
		`Video analysis failed on ${model.provider}/${model.id} (${response.stopReason}). Check this route's access and video limits.${suffix}`,
	);
}

type VideoCompletion = {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	model: Model<Api>;
	route: VideoRoute;
	source: VideoMediaSource;
	question: string;
	thinking: VideoThinkingLevel;
	options: VideoIngestionOptions | undefined;
	signal: AbortSignal | undefined;
};

async function completeVideo({
	pi,
	ctx,
	model,
	route,
	source,
	question,
	thinking,
	options,
	signal,
}: VideoCompletion): Promise<string> {
	const injection: { attached?: true; error?: Error } = {};
	let reportedCode: string | undefined;
	const response = await ctx.modelRegistry
		.streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: [{ type: "text", text: question }], timestamp: Date.now() },
				],
			},
			{
				cacheRetention: "none",
				reasoning: thinking,
				...(signal === undefined ? {} : { signal }),
				onResponse({ status }) {
					reportedCode = status >= 400 ? String(status) : undefined;
				},
				onProviderStreamEvent(event) {
					reportedCode = streamFailureCode(route.wire, event) ?? reportedCode;
				},
				onPayload(payload) {
					try {
						const tiered = applyGoogleTierToPayload(payload, model, ctx) ?? payload;
						const request = injectVideo(tiered, route, source, options);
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
		throw videoAnalysisError(model, source, response, reportedCode);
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
	const candidates: Array<{ model: Model<Api>; route: VideoRoute }> = [];
	for (const candidate of registry.getAvailable()) {
		const route = resolveVideoRoute(candidate);
		if (route !== undefined) {
			candidates.push({ model: candidate, route });
		}
	}
	candidates.sort(compareVideoCandidates);
	return candidates;
};

const assertStartWithinDuration = (
	options: VideoIngestionOptions | undefined,
	durationSec: number | undefined,
): void => {
	if (
		options?.startSec !== undefined &&
		durationSec !== undefined &&
		options.startSec >= durationSec
	) {
		throw new Error(
			`Start offset (${formatDisplayTimestamp(options.startSec)}) is at or past the video duration (${formatDisplayTimestamp(durationSec)}).`,
		);
	}
};

const mediaByteCount = (source: VideoMediaSource): number =>
	source.kind === "file_uri" ? source.bytes : source.video.bytes.length;

const mediaMimeType = (source: VideoMediaSource): string =>
	source.kind === "file_uri" ? source.mimeType : source.video.mimeType;

type DelegatedVideoRequest = {
	path: string;
	cwd: string;
	prompt: string;
	thinking: VideoThinkingLevel;
	options: VideoIngestionOptions | undefined;
	uploadedCache: UploadedVideoCache;
	signal: AbortSignal | undefined;
};

type DelegatedVideoResult = {
	answer: string;
	bytes: number;
	mimeType: string;
	model: Model<Api>;
	transport: "inline" | "files_api";
	durationSec?: number;
};

async function completeOrRecoverMedia(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entry: { model: Model<Api>; route: VideoRoute },
	request: DelegatedVideoRequest,
	basePrepare: PrepareVideoMediaRequest,
) {
	let prepared = await prepareVideoMedia(basePrepare);
	assertStartWithinDuration(request.options, prepared.durationSec);
	const runCompletion = () =>
		completeVideo({
			pi,
			ctx,
			model: entry.model,
			route: entry.route,
			source: prepared.source,
			question: request.prompt,
			thinking: request.thinking,
			options: request.options,
			signal: request.signal,
		});
	try {
		return { answer: await runCompletion(), prepared };
	} catch (error) {
		request.signal?.throwIfAborted();
		if (
			prepared.transport === "inline" &&
			entry.route.supportsFilesApi === true &&
			error instanceof RouteCapabilityError
		) {
			prepared = await prepareVideoMedia({ ...basePrepare, forceFilesApi: true });
			assertStartWithinDuration(request.options, prepared.durationSec);
			return { answer: await runCompletion(), prepared };
		}
		if (
			prepared.cachedUpload === true &&
			prepared.source.kind === "file_uri" &&
			error instanceof ExpiredFileUriError
		) {
			request.uploadedCache.deleteByUri(prepared.source.uri);
			prepared = await prepareVideoMedia({ ...basePrepare, bypassUploadCache: true });
			assertStartWithinDuration(request.options, prepared.durationSec);
			return { answer: await runCompletion(), prepared };
		}
		throw error;
	}
}

async function runDelegatedCandidate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entry: { model: Model<Api>; route: VideoRoute },
	request: DelegatedVideoRequest,
): Promise<DelegatedVideoResult> {
	const questionOverhead = Buffer.byteLength(JSON.stringify(request.prompt));
	assertRouteSupportsVideoOptions(entry.route, entry.model.id, request.options, "delegated");
	const basePrepare: PrepareVideoMediaRequest = {
		path: request.path,
		cwd: request.cwd,
		route: entry.route,
		model: entry.model,
		registry: ctx.modelRegistry,
		uploadedCache: request.uploadedCache,
		overheadBytes: questionOverhead,
		signal: request.signal,
	};
	const { answer, prepared } = await completeOrRecoverMedia(pi, ctx, entry, request, basePrepare);
	return {
		answer,
		bytes: mediaByteCount(prepared.source),
		mimeType: mediaMimeType(prepared.source),
		model: entry.model,
		transport: prepared.transport,
		...(prepared.durationSec !== undefined ? { durationSec: prepared.durationSec } : {}),
	};
}

const runDelegatedVideo = async (
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	candidates: ReadonlyArray<{ model: Model<Api>; route: VideoRoute }>,
	request: DelegatedVideoRequest,
): Promise<DelegatedVideoResult> => {
	let lastRuntimeError: Error | undefined;
	let firstCapabilityError: RouteCapabilityError | undefined;
	for (const entry of candidates) {
		try {
			return await runDelegatedCandidate(pi, ctx, entry, request);
		} catch (error) {
			request.signal?.throwIfAborted();
			if (error instanceof RouteCapabilityError) {
				firstCapabilityError ??= error;
			} else if (error instanceof TransientVideoError) {
				lastRuntimeError = error;
			} else {
				throw error;
			}
		}
	}
	throw (
		lastRuntimeError ??
		firstCapabilityError ??
		new Error(
			"The active model does not support native video and no configured video-capable fallback route (such as google/gemini-4-hydrogen) is available.",
		)
	);
};

const optionalFields = <T extends Record<string, unknown>>(
	fields: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } => {
	const result: { [K in keyof T]?: Exclude<T[K], undefined> } = {};
	for (const key of Object.keys(fields)) {
		const value = fields[key];
		if (value !== undefined) {
			Object.assign(result, { [key]: value });
		}
	}
	return result;
};

type NativeVideoExecutionInput = {
	toolCallId: string;
	params: WatchVideoParams;
	cwd: string;
	requested: string;
	options: VideoIngestionOptions | undefined;
	model: Model<Api>;
	route: VideoRoute;
	signal: AbortSignal | undefined;
	ctx: ExtensionContext;
};

async function executeNativeVideo(
	input: NativeVideoExecutionInput,
	caches: { inline: VideoContextCache; uploaded: UploadedVideoCache },
) {
	const { toolCallId, params, cwd, requested, options, model, route, signal, ctx } = input;
	assertRouteSupportsVideoOptions(route, model.id, options, "native");
	const resolvedPath = resolve(cwd, params.path.replace(/^~(?=\/|$)/u, homedir()));
	const format = videoFormatForPath(resolvedPath, route.formats);
	const mimeType = videoMimes[format];
	const thinkingIgnored = params.thinking !== undefined;
	const optionMeta = optionalFields({
		options,
		thinkingIgnored: thinkingIgnored ? true : undefined,
	});
	const estimatedNotice = formatAttachmentNotice(
		params.path,
		{ mimeType, bytes: 9_999_999_999 },
		requested,
		optionMeta,
	);
	const estimatedOverhead = nativeVideoTurnEnvelopeBytes(
		route.wire,
		model.id,
		toolCallId,
		estimatedNotice,
		{ format, mimeType, ...optionalFields({ options }) },
	);
	const prepared = await prepareVideoMedia({
		path: params.path,
		cwd,
		route,
		model,
		registry: ctx.modelRegistry,
		uploadedCache: caches.uploaded,
		overheadBytes: estimatedOverhead,
		signal,
	});
	assertStartWithinDuration(options, prepared.durationSec);
	const byteLength = mediaByteCount(prepared.source);
	const attachmentNotice = formatAttachmentNotice(
		params.path,
		{ mimeType, bytes: byteLength },
		requested,
		{
			transport: prepared.transport,
			...optionalFields({ durationSec: prepared.durationSec }),
			...optionMeta,
		},
	);
	if (prepared.source.kind === "inline") {
		const exactOverhead = nativeVideoTurnEnvelopeBytes(
			route.wire,
			model.id,
			toolCallId,
			attachmentNotice,
			{ format, mimeType, ...optionalFields({ options }) },
		);
		checkVideoBudget(prepared.source.video.bytes.length, exactOverhead, route.maxRequestBytes);
		caches.inline.set(prepared.resolvedPath, prepared.source.video);
	}
	const details: NativeVideoDetails = {
		mode: "native",
		path: prepared.resolvedPath,
		format,
		mimeType,
		bytes: byteLength,
		model: `${model.provider}/${model.id}`,
		transport: prepared.transport,
		...optionalFields({
			fileUri: prepared.source.kind === "file_uri" ? prepared.source.uri : undefined,
			durationSec: prepared.durationSec,
			options,
		}),
	};
	return { content: [{ type: "text" as const, text: attachmentNotice }], details };
}

function selectDelegatedCandidates(
	requestedModel: string,
	activeModel: ExtensionContext["model"],
	activeRoute: VideoRoute | undefined,
	registry: ModelRegistry,
): Array<{ model: Model<Api>; route: VideoRoute }> {
	if (requestedModel !== "") {
		return resolveExplicitModelCandidates(registry, requestedModel);
	}
	if (hasModelApi(activeModel) && activeRoute !== undefined) {
		return [{ model: activeModel, route: activeRoute }];
	}
	return resolveFallbackCandidates(registry);
}

async function executeDelegatedVideo(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	input: {
		params: WatchVideoParams;
		cwd: string;
		prompt: string;
		requestedModel: string;
		nativeError: Error | undefined;
		options: VideoIngestionOptions | undefined;
		route: VideoRoute | undefined;
		uploadedCache: UploadedVideoCache;
		signal: AbortSignal | undefined;
	},
) {
	const thinking: VideoThinkingLevel = input.params.thinking ?? DEFAULT_DELEGATED_THINKING;
	const candidates = selectDelegatedCandidates(
		input.requestedModel,
		ctx.model,
		input.route,
		ctx.modelRegistry,
	);
	if (candidates.length === 0 && input.nativeError !== undefined) {
		throw input.nativeError;
	}
	const delegated = await runDelegatedVideo(pi, ctx, candidates, {
		path: input.params.path,
		cwd: input.cwd,
		prompt: input.prompt,
		thinking,
		options: input.options,
		uploadedCache: input.uploadedCache,
		signal: input.signal,
	});
	return {
		content: [{ type: "text" as const, text: delegated.answer }],
		details: {
			mode: "delegated",
			bytes: delegated.bytes,
			mimeType: delegated.mimeType,
			model: `${delegated.model.provider}/${delegated.model.id}`,
			thinking,
			transport: delegated.transport,
			...optionalFields({ durationSec: delegated.durationSec, options: input.options }),
		},
	};
}

const resolveNativeModel = (
	toolCallId: string,
	requestedModel: string,
	model: ExtensionContext["model"],
): Model<Api> | undefined =>
	requestedModel === "" && !toolCallId.includes("/") && hasModelApi(model) ? model : undefined;

const createTool = (
	pi: ExtensionAPI,
	cache: VideoContextCache,
	uploadedCache: UploadedVideoCache,
	clientVideo: ReturnType<typeof createClientVideo>,
): ToolDefinition<typeof parameters> => ({
	name,
	label: "Watch video",
	description:
		"Inspect a local video in-session on supported routes, including GPT-6.3 Astra over OpenAI API-key or Cloudflare AI Gateway (automatic frame/audio reads, optional fps override). Oversized native frames split into adjacent full-resolution tiles; read the remaining crops one per turn. Otherwise delegates to Gemini 4 (default google/gemini-4-hydrogen, thinking 'medium'), including on ChatGPT sign-in and Codex. Gemini supports static clipping (start/end/fps/layers), resolution, agentic processing, and Files API uploads up to 2 GB on direct Google routes. Pass model to delegate explicitly.",
	parameters,
	async execute(toolCallId, params, signal, _onUpdate, ctx) {
		const resolvedCwd = resolveExecutionCwd(pi, ctx);
		if (!resolvedCwd.ok) {
			throw new Error(resolvedCwd.error);
		}
		const options = normalizeVideoIngestionOptions(params);
		const requested = params.question?.trim() ?? "";
		const requestedModel = params.model?.trim() ?? "";
		const route = resolveVideoRoute(ctx.model);
		let nativeError: Error | undefined;
		const nativeModel = resolveNativeModel(toolCallId, requestedModel, ctx.model);
		if (nativeModel !== undefined) {
			if (route !== undefined) {
				return await executeNativeVideo(
					{
						toolCallId,
						params,
						cwd: resolvedCwd.cwd,
						requested,
						options,
						model: nativeModel,
						route,
						signal,
						ctx,
					},
					{ inline: cache, uploaded: uploadedCache },
				);
			}
			const attached = await clientVideo.attach({
				ctx,
				path: resolve(resolvedCwd.cwd, params.path.replace(/^~(?=\/|$)/u, homedir())),
				question: requested,
				options,
				thinkingIgnored: params.thinking !== undefined,
				signal,
			});
			if (!("delegate" in attached)) {
				return attached;
			}
			nativeError = attached.reason;
		}
		return await executeDelegatedVideo(pi, ctx, {
			params,
			cwd: resolvedCwd.cwd,
			prompt: requested === "" ? questionDefault : requested,
			requestedModel,
			nativeError,
			options,
			route,
			uploadedCache,
			signal,
		});
	},
});

const reloadInlineOrOmit = async (
	details: NativeVideoDetails,
	route: VideoRoute,
	inlineCache: VideoContextCache,
	fromFilesApi: boolean,
): Promise<ContextVideoLoadResult> => {
	try {
		const loaded = await readVideo({
			path: details.path,
			cwd: "/",
			route,
			question: "",
			signal: undefined,
		});
		inlineCache.set(details.path, loaded);
		return { kind: "inline", video: loaded };
	} catch (error) {
		if (fromFilesApi && error instanceof RouteCapabilityError) {
			return {
				omitReason:
					"this video was attached via Gemini Files API and exceeds the active route's inline cap",
			};
		}
		return undefined;
	}
};

// ContextEvent carries no caller AbortSignal, so background Files API reuploads on history replay
// bound post-upload PROCESSING polling (matching Google's 10-minute gemini-skills reference) without
// cutting off progressing large uploads.
const CONTEXT_REUPLOAD_POLL_TIMEOUT_MS = 10 * 60 * 1000;

const loadFilesApiContextVideo = async (
	details: NativeVideoDetails,
	activeModel: Model<Api>,
	route: VideoRoute,
	registry: ModelRegistry,
	caches: { inline: VideoContextCache; uploaded: UploadedVideoCache },
): Promise<ContextVideoLoadResult> => {
	if (route.supportsFilesApi !== true) {
		return await reloadInlineOrOmit(details, route, caches.inline, true);
	}
	try {
		const auth = await resolveGoogleFilesAuth(registry, activeModel);
		const cachedUpload =
			details.fileUri !== undefined
				? caches.uploaded.findByUri(details.fileUri, auth.fingerprint)
				: undefined;
		if (cachedUpload !== undefined) {
			return {
				kind: "file_uri",
				uri: cachedUpload.uri,
				format: details.format,
				mimeType: details.mimeType,
				bytes: details.bytes,
			};
		}
		const prepared = await prepareVideoMedia({
			path: details.path,
			cwd: "/",
			route,
			model: activeModel,
			registry,
			uploadedCache: caches.uploaded,
			overheadBytes: 0,
			signal: undefined,
			pollTimeoutMs: CONTEXT_REUPLOAD_POLL_TIMEOUT_MS,
		});
		if (prepared.source.kind === "inline") {
			caches.inline.set(details.path, prepared.source.video);
		}
		return prepared.source;
	} catch (error) {
		if (error instanceof RouteCapabilityError) {
			return { omitReason: error.message };
		}
		if (error instanceof Error && error.name === "TimeoutError") {
			return { omitReason: "timed out waiting for Gemini Files API to process the clip" };
		}
		return undefined;
	}
};

const loadContextVideo = async (
	details: NativeVideoDetails,
	activeModel: Model<Api>,
	route: VideoRoute,
	registry: ModelRegistry,
	caches: { inline: VideoContextCache; uploaded: UploadedVideoCache },
): Promise<ContextVideoLoadResult> => {
	if (!route.formats.includes(details.format)) {
		return undefined;
	}
	try {
		assertRouteSupportsVideoOptions(route, activeModel.id, details.options, "native");
	} catch (error) {
		if (error instanceof RouteCapabilityError) {
			return { omitReason: error.message };
		}
		throw error;
	}
	if (details.transport === "files_api" && details.fileUri !== undefined) {
		return await loadFilesApiContextVideo(details, activeModel, route, registry, caches);
	}
	const cached = caches.inline.get(details.path, details.bytes);
	if (cached !== undefined) {
		return { kind: "inline", video: cached };
	}
	return await reloadInlineOrOmit(details, route, caches.inline, false);
};

export default function watchVideo(pi: ExtensionAPI): void {
	const cache = new VideoContextCache();
	const uploadedCache = new UploadedVideoCache();
	const clientVideo = createClientVideo(pi, name);
	let requestVideos: PreparedToolVideo[] = [];
	const resetInlineState = (): void => {
		cache.clear();
		clientVideo.reset();
		requestVideos = [];
	};
	pi.registerTool({ ...createTool(pi, cache, uploadedCache, clientVideo), exposure: "direct" });
	pi.on("session_start", () => {
		resetInlineState();
		uploadedCache.clear();
	});
	pi.on("session_tree", resetInlineState);
	pi.on("session_compact", resetInlineState);
	pi.on("session_shutdown", async () => {
		resetInlineState();
		await uploadedCache.cleanupAll();
	});
	pi.on("context", async (event, ctx) => {
		const route = resolveVideoRoute(ctx.model);
		const activeModel = hasModelApi(ctx.model) ? ctx.model : undefined;
		const activeRoute = activeModel !== undefined ? route : undefined;
		const clientMessages = await clientVideo.context(event.messages, ctx);
		const collected = await collectContextVideos(
			clientMessages ?? event.messages,
			name,
			isVideoFormat,
			activeRoute,
			(details) =>
				activeModel === undefined || activeRoute === undefined
					? Promise.resolve(undefined)
					: loadContextVideo(details, activeModel, activeRoute, ctx.modelRegistry, {
							inline: cache,
							uploaded: uploadedCache,
						}),
		);
		requestVideos = collected.videos;
		const messages = collected.messages ?? clientMessages;
		return messages === undefined ? undefined : { messages };
	});
	pi.on("context_with_system", (event) => {
		const messages = omitClientVideoDeclarations(event.messages);
		return messages === undefined ? undefined : { messages };
	});
	pi.on("before_provider_request", (event, ctx) => {
		const route = resolveVideoRoute(ctx.model);
		if (!hasModelApi(ctx.model) || route === undefined || requestVideos.length === 0) {
			return clientVideo.inject(event.payload);
		}
		return injectToolResultVideos(event.payload, route, ctx.model.id, requestVideos);
	});
}
