/**
 * Transient in-context video attachment for `watch_video`.
 *
 * Architectural boundary:
 * 1. `pi-fitch-kit` supports both official `@earendil-works/pi-coding-agent` (`1.8.0`, whose
 *    `@earendil-works/pi-ai` `ToolResultMessage.content` union accepts only `TextContent | ImageContent`)
 *    and Fitch Pi (`docs/development.md`), so fork-only `pi-ai` content union changes cannot replace
 *    host-portable payload injection.
 * 2. `SessionManager` persists `ToolResultMessage.content` verbatim into `.jsonl` session journals.
 *    Recording only a `NativeVideoDetails` pointer in `details` and splicing video bytes transiently
 *    in `before_provider_request` keeps multi-megabyte base64 strings out of `.jsonl` journals across
 *    both hosts while giving native-video models full conversation context.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { VideoFile, VideoFormat, VideoRoute } from "./watch-video-routes.ts";
import type { PreparedToolVideo } from "./watch-video-wire.ts";

export type { VideoFile, VideoFormat, VideoRoute } from "./watch-video-routes.ts";
export {
	injectToolResultVideos,
	nativeVideoTurnEnvelopeBytes,
	type PreparedToolVideo,
	toolResultVideoEnvelopeBytes,
	toolResultWirePayload,
	videoWireMime,
} from "./watch-video-wire.ts";

export type ContextMessage = ContextEvent["messages"][number];

// Cap in-memory raw video retention at Google Vertex AI GenerateContent's documented 256 MB
// inline-part limit (https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/2-5-pro),
// the largest per-request inline video limit among our verified native-video routes (Z.ai is 200 MB,
// Moonshot 100 MiB, Gemini API 100 MB, MiniMax 64 MB, Bedrock 25 MB, OpenRouter/Alibaba 10 MB).
export const MAX_VIDEO_CACHE_BYTES = 256_000_000;

export type NativeVideoDetails = {
	mode: "native";
	path: string;
	format: VideoFormat;
	mimeType: string;
	bytes: number;
	model: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const isNativeVideoDetails = (
	value: unknown,
	isFormat: (fmt: string) => fmt is VideoFormat,
): value is NativeVideoDetails =>
	isRecord(value) &&
	value.mode === "native" &&
	typeof value.path === "string" &&
	typeof value.format === "string" &&
	isFormat(value.format) &&
	typeof value.mimeType === "string" &&
	typeof value.bytes === "number";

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

export const formatAttachmentNotice = (
	rawPath: string,
	video: VideoFile,
	requestedQuestion: string,
): string => {
	const base = `Attached video ${rawPath} (${video.mimeType}, ${video.bytes.length.toLocaleString("en-US")} bytes) for native video inspection.`;
	return requestedQuestion === "" ? base : `${base}\nFocus: ${requestedQuestion}`;
};

const resolveContextVideoOmission = async (
	details: NativeVideoDetails,
	activeRoute: VideoRoute | undefined,
	loadVideo: (details: NativeVideoDetails) => Promise<VideoFile | undefined>,
): Promise<{ video?: VideoFile; reason?: string }> => {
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
	const video = await loadVideo(details);
	if (video === undefined) {
		return {
			reason:
				"the video file could not be reloaded from disk because it was moved, deleted, or modified",
		};
	}
	return { video };
};

export async function collectContextVideos(
	messages: readonly ContextMessage[],
	toolName: string,
	isFormat: (fmt: string) => fmt is VideoFormat,
	activeRoute: VideoRoute | undefined,
	loadVideo: (details: NativeVideoDetails) => Promise<VideoFile | undefined>,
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
		const details = message.details;
		const outcome = await resolveContextVideoOmission(details, activeRoute, loadVideo);
		if (outcome.reason !== undefined) {
			anyMessageChanged = true;
			rewritten.push({
				...message,
				content: [
					{ type: "text", text: formatContextOmissionNotice(details.path, outcome.reason) },
				],
			});
			continue;
		}
		if (outcome.video !== undefined) {
			prepared.push({
				toolCallId: message.toolCallId,
				ordinal: currentOrdinal,
				video: outcome.video,
			});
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
