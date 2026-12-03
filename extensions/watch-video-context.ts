import type { AssistantMessage } from "@earendil-works/pi-ai";

export type VideoFormat = "mp4" | "mov" | "webm" | "mpeg" | "avi" | "mkv" | "wmv" | "3gp" | "flv";

export type VideoRoute = {
	wire: "interactions" | "generate-content" | "converse" | "completions" | "responses" | "minimax";
	maxRequestBytes: number;
	formats: readonly VideoFormat[];
};

export type VideoFile = {
	bytes: Buffer;
	format: VideoFormat;
	mimeType: string;
};

// Retain up to 128 MiB of raw video bytes in memory across turns; evicted entries
// reload from their local path if still active before Posthorse rollover.
const MAX_VIDEO_CACHE_BYTES = 128 * 1024 * 1024;

export type NativeVideoDetails = {
	mode: "native";
	path: string;
	format: VideoFormat;
	mimeType: string;
	bytes: number;
	model: string;
};

export type PreparedToolVideo = {
	toolCallId: string;
	ordinal: number;
	video: VideoFile;
};

type EncodedToolVideo = PreparedToolVideo & {
	mime: string;
	data: string;
	rawBytes: Uint8Array | "";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] => Array.isArray(value);

export const isNativeVideoDetails = (
	value: unknown,
	isFormat: (fmt: string) => fmt is VideoFormat,
): value is NativeVideoDetails =>
	isRecord(value) &&
	value.mode === "native" &&
	typeof value.path === "string" &&
	value.path.length > 0 &&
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

export async function collectContextVideos(
	messages: readonly unknown[],
	toolName: string,
	isFormat: (fmt: string) => fmt is VideoFormat,
	loadVideo: (details: NativeVideoDetails) => Promise<VideoFile | undefined>,
): Promise<PreparedToolVideo[]> {
	const prepared: PreparedToolVideo[] = [];
	let watchOrdinal = 0;
	for (const message of messages) {
		if (!isRecord(message) || message.role !== "toolResult" || message.toolName !== toolName) {
			continue;
		}
		const currentOrdinal = watchOrdinal;
		watchOrdinal += 1;
		if (
			Boolean(message.isError) ||
			typeof message.toolCallId !== "string" ||
			!isNativeVideoDetails(message.details, isFormat)
		) {
			continue;
		}
		const video = await loadVideo(message.details);
		if (video !== undefined) {
			prepared.push({ toolCallId: message.toolCallId, ordinal: currentOrdinal, video });
		}
	}
	return prepared;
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

export function minimalWirePayload(
	wire: VideoRoute["wire"],
	modelId: string,
	prompt: string,
): Record<string, unknown> {
	switch (wire) {
		case "interactions":
			return {
				model: modelId,
				input: [{ type: "user_input", content: [{ type: "text", text: prompt }] }],
			};
		case "generate-content":
			return { contents: [{ role: "user", parts: [{ text: prompt }] }] };
		case "responses":
			return {
				model: modelId,
				input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
			};
		case "converse":
		case "completions":
		case "minimax":
			return {
				model: modelId,
				messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
			};
	}
}

export function rankFallbackCandidate(model: { provider: string; id: string }): number {
	if (model.provider === "google" && model.id === "gemini-4-neon") {
		return 0;
	}
	if (model.provider === "google" && model.id.startsWith("gemini-4-")) {
		return 1;
	}
	if (/(?:^|\/)gemini-4-neon$/u.test(model.id)) {
		return 2;
	}
	if (model.id.includes("gemini-4-")) {
		return 3;
	}
	return 4;
}

export function recordWatchVideoUsage(pi: object, response: AssistantMessage): void {
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return;
	}
	const appendUsage: unknown = Reflect.get(pi, "appendUsage");
	if (typeof appendUsage === "function") {
		Reflect.apply(appendUsage, pi, [
			{
				kind: "watch_video",
				provider: response.provider,
				model: response.responseModel ?? response.model,
				usage: response.usage,
			},
		]);
	}
}

const matchesCallId = (wireId: unknown, toolCallId: string): boolean => {
	if (typeof wireId !== "string" || wireId.length === 0) {
		return false;
	}
	const primary = toolCallId.split("|")[0] ?? toolCallId;
	return wireId === toolCallId || wireId === primary || primary.startsWith(wireId);
};

const matchWireOrOrdinal = (
	wireId: unknown,
	ordinal: number,
	videos: readonly EncodedToolVideo[],
	byOrdinal: ReadonlyMap<number, EncodedToolVideo>,
): EncodedToolVideo | undefined => {
	if (typeof wireId === "string" && wireId.length > 0) {
		return videos.find((v) => matchesCallId(wireId, v.toolCallId));
	}
	return byOrdinal.get(ordinal);
};

const interactionsResultArray = (existing: unknown): unknown[] => {
	if (isUnknownArray(existing)) {
		return existing;
	}
	if (typeof existing === "string" && existing.length > 0) {
		return [{ type: "text", text: existing }];
	}
	return [];
};

const injectInteractionsVideos = (
	payload: Record<string, unknown>,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	const input = payload.input;
	if (!isUnknownArray(input)) {
		return undefined;
	}
	const byOrdinal = new Map<number, EncodedToolVideo>(videos.map((v) => [v.ordinal, v]));
	const nextInput: unknown[] = [];
	let seenWatchResults = 0;
	let changed = false;
	for (const step of input) {
		if (!isRecord(step) || step.type !== "function_result" || step.name !== "watch_video") {
			nextInput.push(step);
			continue;
		}
		const matched = matchWireOrOrdinal(step.call_id, seenWatchResults, videos, byOrdinal);
		seenWatchResults += 1;
		if (matched === undefined) {
			nextInput.push(step);
			continue;
		}
		changed = true;
		nextInput.push({
			...step,
			result: [
				...interactionsResultArray(step.result),
				{ type: "video", mime_type: matched.mime, data: matched.data },
			],
		});
	}
	return changed ? { ...payload, input: nextInput } : undefined;
};

const isGemini2Model = (modelId: string): boolean => {
	const clean = modelId.replace(/^(?:(?:publishers\/)?google\/(?:models\/)?|models\/)/u, "");
	return /^gemini-2(?:\.|$)/u.test(clean);
};

const extractWatchFunctionResponse = (part: unknown): Record<string, unknown> | undefined => {
	if (!isRecord(part) || !isRecord(part.functionResponse)) {
		return undefined;
	}
	return part.functionResponse.name === "watch_video" ? part.functionResponse : undefined;
};

const injectGenContentTurn = (
	turn: Record<string, unknown>,
	videos: readonly EncodedToolVideo[],
	byOrdinal: ReadonlyMap<number, EncodedToolVideo>,
	startOrdinal: number,
	multimodalFnResponse: boolean,
): {
	turn: Record<string, unknown>;
	followUps: Record<string, unknown>[];
	nextOrdinal: number;
	changed: boolean;
} => {
	const parts = turn.parts;
	if (!isUnknownArray(parts)) {
		return { turn, followUps: [], nextOrdinal: startOrdinal, changed: false };
	}
	const nextParts: unknown[] = [];
	const followUps: Record<string, unknown>[] = [];
	let seen = startOrdinal;
	let changed = false;
	for (const part of parts) {
		const fnResp = extractWatchFunctionResponse(part);
		if (fnResp === undefined || !isRecord(part)) {
			nextParts.push(part);
			continue;
		}
		const matched = matchWireOrOrdinal(fnResp.id, seen, videos, byOrdinal);
		seen += 1;
		if (matched === undefined) {
			nextParts.push(part);
			continue;
		}
		changed = true;
		const inlinePart = { inlineData: { mimeType: matched.mime, data: matched.data } };
		if (!multimodalFnResponse) {
			followUps.push({
				role: "user",
				parts: [{ text: "Attached video from watch_video:" }, inlinePart],
			});
			nextParts.push(part);
			continue;
		}
		const existingParts = isUnknownArray(fnResp.parts) ? fnResp.parts : [];
		nextParts.push({
			...part,
			functionResponse: { ...fnResp, parts: [...existingParts, inlinePart] },
		});
	}
	return {
		turn: changed ? { ...turn, parts: nextParts } : turn,
		followUps,
		nextOrdinal: seen,
		changed,
	};
};

const injectGenerateContentVideos = (
	payload: Record<string, unknown>,
	modelId: string,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	const contents = payload.contents;
	if (!isUnknownArray(contents)) {
		return undefined;
	}
	const multimodalFnResponse = !isGemini2Model(modelId);
	const byOrdinal = new Map<number, EncodedToolVideo>(videos.map((v) => [v.ordinal, v]));
	let ordinal = 0;
	const nextContents: unknown[] = [];
	let anyChanged = false;
	for (const item of contents) {
		if (!isRecord(item)) {
			nextContents.push(item);
			continue;
		}
		const updated = injectGenContentTurn(item, videos, byOrdinal, ordinal, multimodalFnResponse);
		ordinal = updated.nextOrdinal;
		if (updated.changed) {
			anyChanged = true;
		}
		nextContents.push(updated.turn, ...updated.followUps);
	}
	return anyChanged ? { ...payload, contents: nextContents } : undefined;
};

const rewriteConverseBlock = (
	block: unknown,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	if (!isRecord(block) || !isRecord(block.toolResult)) {
		return undefined;
	}
	const tr = block.toolResult;
	const matched = videos.find((v) => matchesCallId(tr.toolUseId, v.toolCallId));
	if (matched === undefined || !isUnknownArray(tr.content)) {
		return undefined;
	}
	const format = matched.video.format === "3gp" ? "three_gp" : matched.video.format;
	return {
		...block,
		toolResult: {
			...tr,
			content: [...tr.content, { video: { format, source: { bytes: matched.rawBytes } } }],
		},
	};
};

const injectConverseVideos = (
	payload: Record<string, unknown>,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	const messages = payload.messages;
	if (!isUnknownArray(messages)) {
		return undefined;
	}
	const nextMessages: unknown[] = [];
	let changed = false;
	for (const msg of messages) {
		if (!isRecord(msg) || !isUnknownArray(msg.content)) {
			nextMessages.push(msg);
			continue;
		}
		const nextContent: unknown[] = [];
		let msgChanged = false;
		for (const block of msg.content) {
			const updated = rewriteConverseBlock(block, videos);
			if (updated !== undefined) {
				msgChanged = true;
				changed = true;
				nextContent.push(updated);
			} else {
				nextContent.push(block);
			}
		}
		nextMessages.push(msgChanged ? { ...msg, content: nextContent } : msg);
	}
	return changed ? { ...payload, messages: nextMessages } : undefined;
};

const injectCompletionsVideos = (
	payload: Record<string, unknown>,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	const messages = payload.messages;
	if (!isUnknownArray(messages)) {
		return undefined;
	}
	const nextMessages: unknown[] = [];
	let pendingParts: unknown[] = [];
	let changed = false;
	const flushPending = (): void => {
		if (pendingParts.length > 0) {
			nextMessages.push({
				role: "user",
				content: [{ type: "text", text: "Attached video from watch_video:" }, ...pendingParts],
			});
			pendingParts = [];
		}
	};
	for (const msg of messages) {
		if (isRecord(msg) && msg.role === "tool") {
			nextMessages.push(msg);
			const matched = videos.find((v) => matchesCallId(msg.tool_call_id, v.toolCallId));
			if (matched !== undefined) {
				changed = true;
				pendingParts.push({
					type: "video_url",
					video_url: { url: `data:${matched.mime};base64,${matched.data}` },
				});
			}
			continue;
		}
		flushPending();
		nextMessages.push(msg);
	}
	flushPending();
	return changed ? { ...payload, messages: nextMessages } : undefined;
};

const injectResponsesVideos = (
	payload: Record<string, unknown>,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	const input = payload.input;
	if (!isUnknownArray(input)) {
		return undefined;
	}
	const nextInput: unknown[] = [];
	let changed = false;
	for (const item of input) {
		nextInput.push(item);
		if (
			isRecord(item) &&
			(item.type === "function_call_output" || item.type === "custom_tool_call_output")
		) {
			const matched = videos.find((v) => matchesCallId(item.call_id, v.toolCallId));
			if (matched !== undefined) {
				changed = true;
				nextInput.push({
					role: "user",
					content: [
						{ type: "input_text", text: "Attached video from watch_video:" },
						{ type: "input_video", video_url: `data:${matched.mime};base64,${matched.data}` },
					],
				});
			}
		}
	}
	return changed ? { ...payload, input: nextInput } : undefined;
};

const collectMinimaxVideoBlocks = (
	blocks: readonly unknown[],
	videos: readonly EncodedToolVideo[],
): unknown[] => {
	const extra: unknown[] = [];
	for (const block of blocks) {
		if (!isRecord(block) || block.type !== "tool_result") {
			continue;
		}
		const matched = videos.find((v) => matchesCallId(block.tool_use_id, v.toolCallId));
		if (matched !== undefined) {
			extra.push({
				type: "video",
				source: { type: "base64", media_type: matched.mime, data: matched.data },
			});
		}
	}
	return extra;
};

const injectMinimaxVideos = (
	payload: Record<string, unknown>,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	const messages = payload.messages;
	if (!isUnknownArray(messages)) {
		return undefined;
	}
	const nextMessages: unknown[] = [];
	let changed = false;
	for (const msg of messages) {
		if (!isRecord(msg) || msg.role !== "user" || !isUnknownArray(msg.content)) {
			nextMessages.push(msg);
			continue;
		}
		const extra = collectMinimaxVideoBlocks(msg.content, videos);
		if (extra.length === 0) {
			nextMessages.push(msg);
			continue;
		}
		changed = true;
		nextMessages.push({ ...msg, content: [...msg.content, ...extra] });
	}
	return changed ? { ...payload, messages: nextMessages } : undefined;
};

const applyEncodedVideos = (
	payload: Record<string, unknown>,
	route: VideoRoute,
	modelId: string,
	videos: readonly EncodedToolVideo[],
): Record<string, unknown> | undefined => {
	switch (route.wire) {
		case "interactions":
			return injectInteractionsVideos(payload, videos);
		case "generate-content":
			return injectGenerateContentVideos(payload, modelId, videos);
		case "converse":
			return injectConverseVideos(payload, videos);
		case "completions":
			return injectCompletionsVideos(payload, videos);
		case "responses":
			return injectResponsesVideos(payload, videos);
		case "minimax":
			return injectMinimaxVideos(payload, videos);
	}
};

const selectVideosWithinBudget = (
	baseOverhead: number,
	maxRequestBytes: number,
	candidates: readonly PreparedToolVideo[],
): PreparedToolVideo[] => {
	let remaining = maxRequestBytes - baseOverhead;
	const admitted: PreparedToolVideo[] = [];
	for (let index = candidates.length - 1; index >= 0; index -= 1) {
		const item = candidates[index];
		if (item === undefined) {
			continue;
		}
		const encodedCost = Math.ceil(item.video.bytes.length / 3) * 4 + 256;
		if (encodedCost <= remaining) {
			remaining -= encodedCost;
			admitted.push(item);
		}
	}
	admitted.reverse();
	return admitted;
};

export function injectToolResultVideos(
	payload: unknown,
	route: VideoRoute,
	modelId: string,
	candidates: readonly PreparedToolVideo[],
): Record<string, unknown> | undefined {
	if (!isRecord(payload) || "compaction_trigger" in payload || candidates.length === 0) {
		return undefined;
	}
	const baseOverhead = Buffer.byteLength(JSON.stringify(payload));
	const selected = selectVideosWithinBudget(baseOverhead, route.maxRequestBytes, candidates);
	if (selected.length === 0) {
		return undefined;
	}
	const encoded: EncodedToolVideo[] = [];
	for (const item of selected) {
		encoded.push({
			toolCallId: item.toolCallId,
			ordinal: item.ordinal,
			video: item.video,
			mime: videoWireMime(item.video, route.wire),
			data: route.wire === "converse" ? "" : item.video.bytes.toString("base64"),
			rawBytes: route.wire === "converse" ? item.video.bytes : "",
		});
	}
	return applyEncodedVideos(payload, route, modelId, encoded);
}
