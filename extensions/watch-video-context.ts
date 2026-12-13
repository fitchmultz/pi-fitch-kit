/**
 * Transient in-context video attachment for `watch_video`.
 *
 * Architectural boundary:
 * 1. Official Pi's `ToolResultMessage.content` has no video type. Its Google Interactions
 *    route is the stateless Google AI Ultra subscription, not Fitch Pi's native video route
 *    for API-key Interactions. Keep payload injection portable across supported video routes.
 * 2. `SessionManager` persists `ToolResultMessage.content` verbatim into `.jsonl` session journals.
 *    Recording only a `NativeVideoDetails` pointer in `details` and splicing video bytes (or a Files API
 *    URI) transiently in `before_provider_request` keeps multi-megabyte base64 strings out of `.jsonl`
 *    journals across both hosts while giving native-video models full conversation context.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ContextEvent, ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ClientVideoReference } from "./watch-video-decode.ts";
import {
	formatDisplayTimestamp,
	formatIngestionSummary,
	isOptionalValidFps,
	isVideoIngestionOptions,
	type VideoIngestionOptions,
} from "./watch-video-options.ts";
import {
	cleanGeminiModelId,
	resolveVideoRoute,
	type VideoFile,
	type VideoFormat,
	type VideoRoute,
} from "./watch-video-routes.ts";
import type { PreparedToolVideo, VideoMediaSource } from "./watch-video-wire.ts";

export type { VideoFile, VideoFormat, VideoRoute } from "./watch-video-routes.ts";
export {
	buildGenerateContentVideoPart,
	buildInteractionsVideoPart,
	injectToolResultVideos,
	nativeVideoTurnEnvelopeBytes,
	type PreparedToolVideo,
	toolResultVideoEnvelopeBytes,
	toolResultWirePayload,
	type VideoMediaSource,
	videoWireMime,
} from "./watch-video-wire.ts";

export type ContextMessage = ContextEvent["messages"][number];

export type ClientVideoDetails = ClientVideoReference & {
	mode: "native";
	transport: "client_video";
};

const isClientVideoDetails = (value: unknown): value is ClientVideoDetails =>
	isRecord(value) &&
	value.mode === "native" &&
	value.transport === "client_video" &&
	isOptionalValidFps(value.fps) &&
	typeof value.path === "string" &&
	typeof value.videoId === "string" &&
	/^video_[a-f0-9]{32}$/u.test(value.videoId);

export function collectClientVideoReferences(
	messages: readonly ContextMessage[],
	watchToolName: string,
): Map<string, ClientVideoDetails> {
	const attached = new Map<string, ClientVideoDetails>();
	for (const message of messages) {
		if (
			message.role === "toolResult" &&
			message.toolName === watchToolName &&
			!message.isError &&
			isClientVideoDetails(message.details)
		) {
			attached.set(message.toolCallId, message.details);
		}
	}
	return attached;
}

export const clientVideoCompanionNames = ["video_metadata_call", "video_read_call"] as const;

const isClientVideoCompanion = (name: string): boolean =>
	clientVideoCompanionNames.some((companion) => companion === name);

function withoutClientVideoCompanions<T extends { name: string }>(
	tools: T[] | undefined,
): T[] | undefined {
	return tools?.some(({ name }) => isClientVideoCompanion(name)) === true
		? tools.filter(({ name }) => !isClientVideoCompanion(name))
		: tools;
}

/** Replay never declares the companions as functions; Astra gets the native video_read tool. */
export function omitClientVideoDeclarations(
	messages: readonly ContextMessage[],
): ContextMessage[] | undefined {
	let changed = false;
	const rewritten: ContextMessage[] = [];
	for (const message of messages) {
		if (message.role === "system") {
			const toolsAdded = withoutClientVideoCompanions(message.toolsAdded);
			const toolsRemoved = withoutClientVideoCompanions(message.toolsRemoved);
			if (toolsAdded !== message.toolsAdded || toolsRemoved !== message.toolsRemoved) {
				changed = true;
				rewritten.push({
					...message,
					toolsAdded: toolsAdded ?? [],
					toolsRemoved: toolsRemoved ?? [],
				});
				continue;
			}
		}
		rewritten.push(message);
	}
	return changed ? rewritten : undefined;
}

function omitCompanionCalls(message: AssistantMessage): AssistantMessage | undefined {
	const content = message.content.filter(
		(block) => block.type !== "toolCall" || !isClientVideoCompanion(block.name),
	);
	if (content.length === message.content.length) {
		return message;
	}
	return content.length > 0 ? { ...message, content } : undefined;
}

/** Remove both halves of the client-video protocol when the current request cannot use it. */
export function omitClientVideo(
	messages: readonly ContextMessage[],
	attached: ReadonlyMap<string, ClientVideoDetails>,
): ContextMessage[] | undefined {
	const rewritten: ContextMessage[] = [];
	let changed = false;
	for (const message of messages) {
		if (message.role === "assistant") {
			const assistant = omitCompanionCalls(message);
			if (assistant !== message) {
				changed = true;
			}
			if (assistant !== undefined) {
				rewritten.push(assistant);
			}
			continue;
		}
		if (message.role === "toolResult" && isClientVideoCompanion(message.toolName)) {
			changed = true;
			continue;
		}
		if (message.role === "toolResult" && attached.has(message.toolCallId)) {
			changed = true;
			rewritten.push({
				...message,
				content: [
					{
						type: "text",
						text: "Video is not attached on this route. Call watch_video again for delegated analysis.",
					},
				],
			});
		} else {
			rewritten.push(message);
		}
	}
	return changed ? rewritten : undefined;
}

// Cap in-memory raw video retention at Google Vertex AI GenerateContent's documented 256 MB
// inline-part limit (https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/2-5-pro),
// the largest per-request inline video limit among our verified native-video routes (Z.ai is 200 MB,
// Moonshot 100 MiB, Gemini API 100 MB, MiniMax 64 MB, Bedrock 25 MB, Alibaba 10 MB).
export const MAX_VIDEO_CACHE_BYTES = 256_000_000;

export type NativeVideoDetails = {
	mode: "native";
	path: string;
	format: VideoFormat;
	mimeType: string;
	bytes: number;
	model: string;
	transport?: "inline" | "files_api";
	fileUri?: string;
	durationSec?: number;
	options?: VideoIngestionOptions;
};

export type ContextVideoLoadResult =
	| VideoFile
	| VideoMediaSource
	| { omitReason: string }
	| undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const hasValidOptionalNativeFields = (value: Record<string, unknown>): boolean => {
	const validTransport =
		value.transport === undefined ||
		value.transport === "inline" ||
		value.transport === "files_api";
	const validUri = value.fileUri === undefined || typeof value.fileUri === "string";
	const validDuration = value.durationSec === undefined || typeof value.durationSec === "number";
	const validOptions = value.options === undefined || isVideoIngestionOptions(value.options);
	return validTransport && validUri && validDuration && validOptions;
};

export const isNativeVideoDetails = (
	value: unknown,
	isFormat: (fmt: string) => fmt is VideoFormat,
): value is NativeVideoDetails => {
	if (!isRecord(value) || value.mode !== "native") {
		return false;
	}
	const validRequired =
		typeof value.path === "string" &&
		typeof value.format === "string" &&
		isFormat(value.format) &&
		typeof value.mimeType === "string" &&
		typeof value.bytes === "number";
	return validRequired && hasValidOptionalNativeFields(value);
};

export class VideoContextCache {
	private readonly entries = new Map<string, VideoFile>();
	private totalBytes = 0;

	clear(): void {
		this.entries.clear();
		this.totalBytes = 0;
	}

	get(path: string, expectedBytes: number): VideoFile | undefined {
		const hit = this.entries.get(path);
		if (hit === undefined || hit.bytes.length !== expectedBytes) {
			return undefined;
		}
		this.entries.delete(path);
		this.entries.set(path, hit);
		return hit;
	}

	set(path: string, video: VideoFile): void {
		const previous = this.entries.get(path);
		if (previous !== undefined) {
			this.totalBytes -= previous.bytes.length;
			this.entries.delete(path);
		}
		if (video.bytes.length > MAX_VIDEO_CACHE_BYTES) {
			return;
		}
		this.entries.set(path, video);
		this.totalBytes += video.bytes.length;
		while (this.totalBytes > MAX_VIDEO_CACHE_BYTES) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			const evicted = this.entries.get(oldest);
			this.entries.delete(oldest);
			if (evicted !== undefined) {
				this.totalBytes -= evicted.bytes.length;
			}
		}
	}
}

const formatContextOmissionNotice = (path: string, reason: string): string =>
	`[Video ${path} is not attached to this request (${reason}). Call watch_video again or switch routes; do not guess video contents.]`;

export type AttachmentNoticeMeta = {
	mimeType: string;
	bytes: number;
	transport?: "inline" | "files_api";
	durationSec?: number;
	options?: VideoIngestionOptions;
	thinkingIgnored?: boolean;
};

const formatAttachmentSummarySuffix = (
	meta?: Omit<AttachmentNoticeMeta, "mimeType" | "bytes">,
): string => {
	const summaryParts: string[] = [];
	const optionSummary = formatIngestionSummary(meta?.options);
	if (optionSummary.length > 0) {
		summaryParts.push(optionSummary);
	}
	if (meta?.transport === "files_api") {
		const durationSuffix =
			meta.durationSec !== undefined
				? `, duration ${formatDisplayTimestamp(meta.durationSec)}`
				: "";
		summaryParts.push(`via Gemini Files API${durationSuffix}`);
	}
	return summaryParts.length > 0 ? `; ${summaryParts.join("; ")}` : "";
};

export const formatAttachmentNotice = (
	rawPath: string,
	video: Pick<VideoFile, "mimeType"> & { bytes: Buffer | number },
	requestedQuestion: string,
	meta?: Omit<AttachmentNoticeMeta, "mimeType" | "bytes">,
): string => {
	const byteCount = typeof video.bytes === "number" ? video.bytes : video.bytes.length;
	const extraSuffix = formatAttachmentSummarySuffix(meta);
	const lines = [
		`Attached video ${rawPath} (${video.mimeType}, ${byteCount.toLocaleString("en-US")} bytes${extraSuffix}) for native video inspection.`,
	];
	if (meta?.thinkingIgnored === true) {
		lines.push(
			"Note: thinking applies to delegated calls; pass model to run a delegated sub-call.",
		);
	}
	if (requestedQuestion !== "") {
		lines.push(`Focus: ${requestedQuestion}`);
	}
	return lines.join("\n");
};

const isMediaSource = (value: ContextVideoLoadResult): value is VideoMediaSource =>
	value !== undefined && "kind" in value;

const isOmitOutcome = (value: ContextVideoLoadResult): value is { omitReason: string } =>
	value !== undefined && "omitReason" in value;

const resolveContextVideoOmission = async (
	details: NativeVideoDetails,
	activeRoute: VideoRoute | undefined,
	loadVideo: (details: NativeVideoDetails) => Promise<ContextVideoLoadResult>,
): Promise<{ source?: VideoMediaSource; reason?: string }> => {
	if (activeRoute === undefined) {
		return {
			reason:
				"the active model does not support native inline video; call watch_video again for delegated analysis",
		};
	}
	if (!activeRoute.formats.includes(details.format)) {
		return {
			reason: `this route does not accept .${details.format} inline; supported: ${activeRoute.formats.join(", ")}`,
		};
	}
	const loaded = await loadVideo(details);
	if (isOmitOutcome(loaded)) {
		return { reason: loaded.omitReason };
	}
	if (loaded === undefined) {
		return {
			reason:
				"the video file could not be reloaded from disk because it was moved, deleted, or modified",
		};
	}
	if (isMediaSource(loaded)) {
		return { source: loaded };
	}
	return { source: { kind: "inline", video: loaded } };
};

const toPreparedToolVideo = (
	toolCallId: string,
	ordinal: number,
	source: VideoMediaSource,
	options: VideoIngestionOptions | undefined,
): PreparedToolVideo => ({
	toolCallId,
	ordinal,
	source,
	...(source.kind === "inline" ? { video: source.video } : {}),
	...(options !== undefined ? { options } : {}),
});

export async function collectContextVideos(
	messages: readonly ContextMessage[],
	toolName: string,
	isFormat: (fmt: string) => fmt is VideoFormat,
	activeRoute: VideoRoute | undefined,
	loadVideo: (details: NativeVideoDetails) => Promise<ContextVideoLoadResult>,
): Promise<{ videos: PreparedToolVideo[]; messages?: ContextMessage[] }> {
	const prepared: PreparedToolVideo[] = [];
	const rewritten: ContextMessage[] = [];
	let anyMessageChanged = false;
	let watchOrdinal = 0;
	for (const message of messages) {
		if (message.role !== "toolResult" || message.toolName !== toolName) {
			rewritten.push(message);
			continue;
		}
		const currentOrdinal = watchOrdinal;
		watchOrdinal += 1;
		if (message.isError || !isNativeVideoDetails(message.details, isFormat)) {
			rewritten.push(message);
			continue;
		}
		const outcome = await resolveContextVideoOmission(message.details, activeRoute, loadVideo);
		if (outcome.reason !== undefined) {
			anyMessageChanged = true;
			rewritten.push({
				...message,
				content: [
					{ type: "text", text: formatContextOmissionNotice(message.details.path, outcome.reason) },
				],
			});
			continue;
		}
		if (outcome.source !== undefined) {
			prepared.push(
				toPreparedToolVideo(
					message.toolCallId,
					currentOrdinal,
					outcome.source,
					message.details.options,
				),
			);
		}
		rewritten.push(message);
	}
	return anyMessageChanged ? { videos: prepared, messages: rewritten } : { videos: prepared };
}

export function rankFallbackCandidate(model: { provider: string; id: string }): number {
	if (model.provider === "google") {
		if (model.id === "gemini-4-hydrogen") {
			return 0;
		}
		if (model.id === "gemini-4-neon") {
			return 1;
		}
		if (model.id.startsWith("gemini-4-")) {
			return 2;
		}
	}
	if (/(?:^|\/)gemini-4-hydrogen$/u.test(model.id)) {
		return 3;
	}
	if (/(?:^|\/)gemini-4-neon$/u.test(model.id)) {
		return 4;
	}
	return model.id.includes("gemini-4-") ? 5 : 6;
}

const wireCapabilityRank = (route: VideoRoute): number => {
	if (route.supportsFilesApi === true) {
		return 0;
	}
	if (route.wire === "interactions" || route.wire === "generate-content") {
		return 1;
	}
	return 2;
};

export const compareVideoCandidates = (
	a: { model: { provider: string; id: string }; route: VideoRoute },
	b: { model: { provider: string; id: string }; route: VideoRoute },
): number => {
	const modelDiff = rankFallbackCandidate(a.model) - rankFallbackCandidate(b.model);
	if (modelDiff !== 0) {
		return modelDiff;
	}
	return wireCapabilityRank(a.route) - wireCapabilityRank(b.route);
};

export function resolveExplicitModelCandidates(
	registry: Pick<ModelRegistry, "getAvailable">,
	modelSpec: string,
): Array<{ model: Model<Api>; route: VideoRoute }> {
	const spec = modelSpec.trim();
	const available = registry.getAvailable();
	const exactProviderModel = available.filter(
		(candidate) => `${candidate.provider}/${candidate.id}` === spec,
	);
	let matched = exactProviderModel;
	if (matched.length === 0 && !spec.includes("/")) {
		const cleanSpec = cleanGeminiModelId(spec);
		matched = available.filter(
			(candidate) => candidate.id === spec || cleanGeminiModelId(candidate.id) === cleanSpec,
		);
	}
	if (matched.length === 0) {
		const videoIds = available
			.flatMap((candidate) => {
				const route = resolveVideoRoute(candidate);
				return route === undefined ? [] : [{ model: candidate, route }];
			})
			.sort(compareVideoCandidates)
			.slice(0, 6)
			.map(({ model }) => `${model.provider}/${model.id}`);
		const hint =
			videoIds.length > 0
				? ` Available video routes: ${videoIds.join(", ")}.`
				: " No configured video-capable routes are currently available.";
		throw new Error(`Model "${spec}" is not configured or available.${hint}`);
	}
	const resolved: Array<{ model: Model<Api>; route: VideoRoute }> = [];
	for (const candidate of matched) {
		const route = resolveVideoRoute(candidate);
		if (route !== undefined) {
			resolved.push({ model: candidate, route });
		}
	}
	if (resolved.length === 0) {
		throw new Error(
			`Model "${spec}" does not support native video analysis. Choose a verified video route such as gemini-4-hydrogen, gemini-4-neon, or gemini-4-carbon.`,
		);
	}
	resolved.sort(compareVideoCandidates);
	return resolved;
}

export function recordWatchVideoUsage(pi: ExtensionAPI, response: AssistantMessage): void {
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return;
	}
	pi.appendUsage({
		kind: "watch_video",
		provider: response.provider,
		model: response.responseModel ?? response.model,
		usage: response.usage,
	});
}
