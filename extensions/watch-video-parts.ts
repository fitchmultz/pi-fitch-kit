import {
	formatGeminiOffset,
	hasStaticVideoMetadata,
	RouteCapabilityError,
	toGeminiContentLayer,
	type VideoIngestionOptions,
} from "./watch-video-options.ts";
import type { VideoFile, VideoFormat, VideoRoute } from "./watch-video-routes.ts";

export type VideoMediaSource =
	| { kind: "inline"; video: VideoFile }
	| { kind: "file_uri"; uri: string; format: VideoFormat; mimeType: string; bytes: number };

export type ClientVideoRead = {
	output: {
		frames: Array<{ timestamp_seconds: number; image_url: string }>;
		audio?: { start_seconds: number; audio_url: string };
	};
	bytes: number;
	audioBytes: number;
	tileNotice?: string | undefined;
};

// A video_read_call_output can contain media or text, but not both.
export const tileMessage = (content: string): { role: "user"; content: string } => ({
	role: "user",
	content,
});
export const tileMessageBytes = (notice: string | undefined): number =>
	notice === undefined ? 0 : Buffer.byteLength(JSON.stringify(tileMessage(notice))) + 1;

export const buildOpenAIClientVideoReference = (
	videoId: string,
): { type: "input_video_reference"; execution: "client"; video_id: string } => ({
	type: "input_video_reference",
	execution: "client",
	video_id: videoId,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function checkVideoBudget(size: number, overhead: number, limit: number): void {
	if (Math.ceil(size / 3) * 4 + overhead > limit) {
		const available = Math.max(0, Math.floor((limit - overhead) / 4) * 3);
		throw new RouteCapabilityError(
			`This video is ${size.toLocaleString("en-US")} bytes; the selected route can fit at most ` +
				`${available.toLocaleString("en-US")} file bytes inline for this request. Trim or compress the video and try again.`,
		);
	}
}

export function videoWireMime(
	{ format, mimeType }: Pick<VideoFile, "format" | "mimeType">,
	wire: VideoRoute["wire"],
): string {
	if (format === "mov" && wire !== "converse") {
		return "video/mov";
	}
	if (wire === "generate-content" || wire === "interactions" || wire === "minimax") {
		if (format === "avi") {
			return "video/avi";
		}
		if (format === "wmv") {
			return "video/wmv";
		}
	}
	return mimeType;
}

const buildInteractionsProcessing = (options: VideoIngestionOptions): unknown => {
	if (options.processing === "agentic") {
		return "agentic";
	}
	if (hasStaticVideoMetadata(options)) {
		const staticConfig: Record<string, unknown> = { type: "static" };
		if (options.startSec !== undefined) {
			staticConfig.start_offset = formatGeminiOffset(options.startSec);
		}
		if (options.endSec !== undefined) {
			staticConfig.end_offset = formatGeminiOffset(options.endSec);
		}
		if (options.fps !== undefined) {
			staticConfig.fps = options.fps;
		}
		if (options.layers !== undefined) {
			staticConfig.content_layers = [...options.layers];
		}
		return staticConfig;
	}
	return options.processing === "static" ? "static" : undefined;
};

export function buildInteractionsVideoPart(
	mime: string,
	media: { kind: "inline"; data: string } | { kind: "file_uri"; uri: string },
	options?: VideoIngestionOptions,
): Record<string, unknown> {
	const part: Record<string, unknown> =
		media.kind === "file_uri"
			? { type: "video", mime_type: mime, uri: media.uri }
			: { type: "video", mime_type: mime, data: media.data };
	if (options?.resolution !== undefined) {
		part.resolution = options.resolution;
	}
	const processing = options === undefined ? undefined : buildInteractionsProcessing(options);
	if (processing !== undefined) {
		part.processing = processing;
	}
	return part;
}

const buildGenerateContentVideoMetadata = (
	options: VideoIngestionOptions,
): Record<string, unknown> => {
	const metadata: Record<string, unknown> = {};
	if (options.startSec !== undefined) {
		metadata.startOffset = formatGeminiOffset(options.startSec);
	}
	if (options.endSec !== undefined) {
		metadata.endOffset = formatGeminiOffset(options.endSec);
	}
	if (options.fps !== undefined) {
		metadata.fps = options.fps;
	}
	if (options.layers !== undefined) {
		metadata.contentLayers = options.layers.map(toGeminiContentLayer);
	}
	return metadata;
};

export function buildGenerateContentVideoPart(
	mime: string,
	media: { kind: "inline"; data: string } | { kind: "file_uri"; uri: string },
	options?: VideoIngestionOptions,
): Record<string, unknown> {
	const part: Record<string, unknown> =
		media.kind === "file_uri"
			? { fileData: { fileUri: media.uri, mimeType: mime } }
			: { inlineData: { mimeType: mime, data: media.data } };
	if (options?.resolution !== undefined) {
		part.mediaResolution = {
			level: options.resolution === "high" ? "MEDIA_RESOLUTION_HIGH" : "MEDIA_RESOLUTION_LOW",
		};
	}
	if (options?.processing === "agentic") {
		part.mediaProcessing = "AGENTIC";
	}
	if (options !== undefined && hasStaticVideoMetadata(options)) {
		part.videoMetadata = buildGenerateContentVideoMetadata(options);
	}
	return part;
}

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

const isVideoMediaSource = (value: VideoFile | VideoMediaSource): value is VideoMediaSource =>
	"kind" in value;

/** Pi's provider hooks see SDK inputs, before translation to the HTTP request. */
export function injectVideo(
	payload: unknown,
	route: VideoRoute,
	videoOrSource: VideoFile | VideoMediaSource,
	options?: VideoIngestionOptions,
): Record<string, unknown> {
	const source: VideoMediaSource = isVideoMediaSource(videoOrSource)
		? videoOrSource
		: { kind: "inline", video: videoOrSource };
	if (source.kind === "file_uri") {
		const request = appendVideo(payload, route, source, { data: "", bytes: "" }, options);
		const requestBytes = Buffer.byteLength(JSON.stringify(request));
		if (requestBytes > route.maxRequestBytes) {
			throw new RouteCapabilityError(
				`This request (${requestBytes.toLocaleString("en-US")} bytes) exceeds the selected route's ` +
					`${route.maxRequestBytes.toLocaleString("en-US")}-byte request cap.`,
			);
		}
		return request;
	}
	const empty = appendVideo(payload, route, source, { data: "", bytes: "" }, options);
	checkVideoBudget(
		source.video.bytes.length,
		Buffer.byteLength(JSON.stringify(empty)),
		route.maxRequestBytes,
	);
	const data = route.wire === "converse" ? "" : source.video.bytes.toString("base64");
	return appendVideo(payload, route, source, { data, bytes: source.video.bytes }, options);
}

function appendVideo(
	payload: unknown,
	route: VideoRoute,
	source: VideoMediaSource,
	{ data, bytes }: { data: string; bytes: Uint8Array | "" },
	options?: VideoIngestionOptions,
): Record<string, unknown> {
	const msg = { turns: "messages", roleKey: "role", userRole: "user", parts: "content" };
	const meta = source.kind === "file_uri" ? source : source.video;
	const mime = videoWireMime(meta, route.wire);
	switch (route.wire) {
		case "interactions": {
			const shape = { turns: "input", roleKey: "type", userRole: "user_input", parts: "content" };
			const part = buildInteractionsVideoPart(
				mime,
				source.kind === "file_uri"
					? { kind: "file_uri", uri: source.uri }
					: { kind: "inline", data },
				options,
			);
			return { ...appendToUserTurn(payload, shape, part), store: false };
		}
		case "generate-content": {
			const shape = { ...msg, turns: "contents", parts: "parts" };
			const part = buildGenerateContentVideoPart(
				mime,
				source.kind === "file_uri"
					? { kind: "file_uri", uri: source.uri }
					: { kind: "inline", data },
				options,
			);
			return appendToUserTurn(payload, shape, part);
		}
		case "converse": {
			const format = meta.format === "3gp" ? "three_gp" : meta.format;
			return appendToUserTurn(payload, msg, { video: { format, source: { bytes } } });
		}
		case "completions":
			return appendToUserTurn(payload, msg, {
				type: "video_url",
				video_url: { url: `data:${mime};base64,${data}` },
			});
		case "minimax":
			return appendToUserTurn(payload, msg, {
				type: "video",
				source: { type: "base64", media_type: mime, data },
			});
	}
}
