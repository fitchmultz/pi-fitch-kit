import { homedir } from "node:os";
import { resolve } from "node:path";
import { contentText, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRegistry,
	ContextEvent,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { applyGoogleTierToPayload } from "./google-tier.ts";
import type { createClientVideo } from "./watch-video-client.ts";
import {
	collectContextVideos,
	compareVideoCandidates,
	type ContextVideoLoadResult,
	formatAttachmentNotice,
	type NativeVideoDetails,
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
	applyRouteVideoDefaults,
	assertRouteSupportsVideoOptions,
	DEFAULT_DELEGATED_THINKING,
	formatDisplayTimestamp,
	isDynamicVideoProcessing,
	normalizeVideoIngestionOptions,
	RouteCapabilityError,
	type VideoIngestionOptions,
	type VideoThinkingLevel,
} from "./watch-video-options.ts";
import { checkVideoBudget, injectVideo, type VideoMediaSource } from "./watch-video-parts.ts";
import { hasModelApi } from "./watch-video-guards.ts";
import { resolveVideoRoute, type VideoRoute } from "./watch-video-routes.ts";
import type { WatchVideoParams } from "./watch-video-schema.ts";
import {
	injectToolResultVideos,
	nativeVideoTurnEnvelopeBytes,
	type PreparedToolVideo,
} from "./watch-video-wire.ts";

const questionDefault =
	"Describe the video concisely in chronological order with timestamps. Include visual scenes, on-screen text, and any audio or speech you can identify.";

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

// Auto can select agentic processing, which repeats inline data in every signature.
const requiresFilesApiUpload = (
	route: VideoRoute,
	options: VideoIngestionOptions | undefined,
): boolean => route.supportsFilesApi === true && isDynamicVideoProcessing(options?.processing);

async function runDelegatedCandidate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entry: { model: Model<Api>; route: VideoRoute },
	request: DelegatedVideoRequest,
): Promise<DelegatedVideoResult> {
	const questionOverhead = Buffer.byteLength(JSON.stringify(request.prompt));
	const options = applyRouteVideoDefaults(entry.route, entry.model.id, request.options);
	assertRouteSupportsVideoOptions(entry.route, entry.model.id, options, "delegated");
	const basePrepare: PrepareVideoMediaRequest = {
		path: request.path,
		cwd: request.cwd,
		route: entry.route,
		model: entry.model,
		registry: ctx.modelRegistry,
		uploadedCache: request.uploadedCache,
		overheadBytes: questionOverhead,
		forceFilesApi: requiresFilesApiUpload(entry.route, options),
		signal: request.signal,
	};
	const { answer, prepared } = await completeOrRecoverMedia(
		pi,
		ctx,
		entry,
		{ ...request, options },
		basePrepare,
	);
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
	const { toolCallId, params, cwd, requested, model, route, signal, ctx } = input;
	const options = applyRouteVideoDefaults(route, model.id, input.options);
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
		forceFilesApi: requiresFilesApiUpload(route, options),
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
			options: input.options,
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
			forceFilesApi: true,
			signal: undefined,
			pollTimeoutMs: CONTEXT_REUPLOAD_POLL_TIMEOUT_MS,
		});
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
	if (details.transport === "files_api" || requiresFilesApiUpload(route, details.options)) {
		return await loadFilesApiContextVideo(details, activeModel, route, registry, caches);
	}
	const cached = caches.inline.get(details.path, details.bytes);
	if (cached !== undefined) {
		return { kind: "inline", video: cached };
	}
	return await reloadInlineOrOmit(details, route, caches.inline, false);
};

export interface VideoRuntime {
	uploaded: UploadedVideoCache;
	reset: () => void;
	execute: (
		toolCallId: string,
		params: WatchVideoParams,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext,
		cwd: string,
	) => ReturnType<ToolDefinition["execute"]>;
	context: (
		messages: ContextEvent["messages"],
		name: string,
		ctx: ExtensionContext,
	) => Promise<ContextEvent["messages"] | undefined>;
	inject: (
		payload: unknown,
		ctx: ExtensionContext,
	) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
}

export function createVideoRuntime(
	pi: ExtensionAPI,
	clientVideo: ReturnType<typeof createClientVideo>,
): VideoRuntime {
	const cache = new VideoContextCache();
	const uploadedCache = new UploadedVideoCache();
	let requestVideos: PreparedToolVideo[] = [];

	return {
		uploaded: uploadedCache,
		reset() {
			cache.clear();
			requestVideos = [];
		},
		async execute(toolCallId, params, signal, ctx, cwd) {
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
							cwd,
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
					path: resolve(cwd, params.path.replace(/^~(?=\/|$)/u, homedir())),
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
				cwd,
				prompt: requested === "" ? questionDefault : requested,
				requestedModel,
				nativeError,
				options,
				route,
				uploadedCache,
				signal,
			});
		},
		async context(messages, name, ctx) {
			const route = resolveVideoRoute(ctx.model);
			const activeModel = hasModelApi(ctx.model) ? ctx.model : undefined;
			const activeRoute =
				activeModel !== undefined && route !== undefined
					? { ...route, modelId: activeModel.id }
					: undefined;
			const collected = await collectContextVideos(
				messages,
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
			return collected.messages;
		},
		inject(payload, ctx) {
			const route = resolveVideoRoute(ctx.model);
			if (!hasModelApi(ctx.model) || route === undefined || requestVideos.length === 0) {
				return clientVideo.inject(payload);
			}
			return injectToolResultVideos(payload, route, ctx.model.id, requestVideos);
		},
	};
}
