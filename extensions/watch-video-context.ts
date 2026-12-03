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
import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ContextMessage = ContextEvent["messages"][number];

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

export type PreparedToolVideo = {
	toolCallId: string;
	ordinal: number;
	video: VideoFile;
};

type OmittedToolVideo = {
	toolCallId: string;
	ordinal: number;
	notice: string;
};

type EncodedToolVideo = PreparedToolVideo & {
	mime: string;
	data: string;
	rawBytes: Uint8Array | "";
};

type WireVideoPlan = {
	encoded: readonly EncodedToolVideo[];
	omitted: readonly OmittedToolVideo[];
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

const formatBudgetOmissionNotice = (maxRequestBytes: number): string =>
	`[Video attachment omitted: total request exceeded this route's ${maxRequestBytes.toLocaleString("en-US")}-byte inline cap. Trim or compress the clip, or compact context before retrying; do not guess video contents.]`;

export const formatAttachmentNotice = (
	rawPath: string,
	video: VideoFile,
	requestedQuestion: string,
): string => {
	const base = `Attached video ${rawPath} (${video.mimeType}, ${video.bytes.length.toLocaleString("en-US")} bytes) for native video inspection.`;
	return requestedQuestion === "" ? base : `${base}\nFocus: ${requestedQuestion}`;
};

export const estimateSessionContextBytes = (ctx: ExtensionContext): number =>
	Buffer.byteLength(JSON.stringify(ctx.sessionManager.buildSessionProjection().messages));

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

const isGemini2Model = (modelId: string): boolean => {
	const clean = modelId.replace(/^(?:(?:publishers\/)?google\/(?:models\/)?|models\/)/u, "");
	return /^gemini-2(?:\.|$)/u.test(clean);
};

/**
 * Wire envelope for a single `watch_video` tool-result turn before video bytes are spliced in:
 * - interactions: `{"model":<id>,"store":false,"input":[{"type":"function_result","call_id":<callId>,"name":"watch_video","result":<notice>}]}`
 * - generate-content: `{"contents":[{"role":"user","parts":[{"functionResponse":{"id":<callId>,"name":"watch_video","response":{"output":<notice>}}}]}]}`
 * - converse: `{"messages":[{"role":"user","content":[{"toolResult":{"toolUseId":<callId>,"content":[{"text":<notice>}]}}]}]}`
 * - completions: `{"model":<id>,"messages":[{"role":"tool","tool_call_id":<callId>,"content":<notice>}]}`
 * - responses: `{"model":<id>,"store":false,"input":[{"type":"function_call_output","call_id":<callId>,"output":<notice>}]}`
 * - minimax: `{"model":<id>,"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":<callId>,"content":<notice>}]}]}`
 */
export function toolResultWirePayload(
	wire: VideoRoute["wire"],
	modelId: string,
	toolCallId: string,
	notice: string,
): Record<string, unknown> {
	switch (wire) {
		case "interactions":
			return {
				model: modelId,
				store: false,
				input: [
					{ type: "function_result", call_id: toolCallId, name: "watch_video", result: notice },
				],
			};
		case "generate-content": {
			const functionResponse = {
				id: toolCallId,
				name: "watch_video",
				response: { output: notice },
			};
			return { contents: [{ role: "user", parts: [{ functionResponse }] }] };
		}
		case "converse":
			return {
				messages: [
					{
						role: "user",
						content: [{ toolResult: { toolUseId: toolCallId, content: [{ text: notice }] } }],
					},
				],
			};
		case "completions":
			return {
				model: modelId,
				messages: [{ role: "tool", tool_call_id: toolCallId, content: notice }],
			};
		case "responses":
			return {
				model: modelId,
				store: false,
				input: [{ type: "function_call_output", call_id: toolCallId, output: notice }],
			};
		case "minimax":
			return {
				model: modelId,
				messages: [
					{
						role: "user",
						content: [{ type: "tool_result", tool_use_id: toolCallId, content: notice }],
					},
				],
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

const matchesCallId = (wireId: unknown, toolCallId: string): boolean => {
	if (typeof wireId !== "string" || wireId.length === 0) {
		return false;
	}
	const primary = toolCallId.split("|")[0] ?? toolCallId;
	return wireId === toolCallId || wireId === primary || primary.startsWith(wireId);
};

const matchByCallOrOrdinal = <T extends { toolCallId: string; ordinal: number }>(
	wireId: unknown,
	ordinal: number,
	items: readonly T[],
	byOrdinal: ReadonlyMap<number, T>,
): T | undefined => {
	if (typeof wireId === "string" && wireId.length > 0) {
		return items.find((item) => matchesCallId(wireId, item.toolCallId));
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
	plan: WireVideoPlan,
): Record<string, unknown> | undefined => {
	const input = payload.input;
	if (!isUnknownArray(input)) {
		return undefined;
	}
	const encodedByOrd = new Map<number, EncodedToolVideo>(plan.encoded.map((v) => [v.ordinal, v]));
	const omittedByOrd = new Map<number, OmittedToolVideo>(plan.omitted.map((v) => [v.ordinal, v]));
	const nextInput: unknown[] = [];
	let seenWatchResults = 0;
	let changed = false;
	for (const step of input) {
		if (!isRecord(step) || step.type !== "function_result" || step.name !== "watch_video") {
			nextInput.push(step);
			continue;
		}
		const matched = matchByCallOrOrdinal(
			step.call_id,
			seenWatchResults,
			plan.encoded,
			encodedByOrd,
		);
		const dropped = matchByCallOrOrdinal(
			step.call_id,
			seenWatchResults,
			plan.omitted,
			omittedByOrd,
		);
		seenWatchResults += 1;
		if (matched !== undefined) {
			changed = true;
			nextInput.push({
				...step,
				result: [
					...interactionsResultArray(step.result),
					{ type: "video", mime_type: matched.mime, data: matched.data },
				],
			});
			continue;
		}
		if (dropped !== undefined) {
			changed = true;
			nextInput.push({
				...step,
				result: [...interactionsResultArray(step.result), { type: "text", text: dropped.notice }],
			});
			continue;
		}
		nextInput.push(step);
	}
	return changed ? { ...payload, input: nextInput } : undefined;
};

const extractWatchFunctionResponse = (part: unknown): Record<string, unknown> | undefined => {
	if (!isRecord(part) || !isRecord(part.functionResponse)) {
		return undefined;
	}
	return part.functionResponse.name === "watch_video" ? part.functionResponse : undefined;
};

const withFunctionResponseNotice = (
	fnResp: Record<string, unknown>,
	notice: string,
): Record<string, unknown> => {
	const response = isRecord(fnResp.response) ? fnResp.response : {};
	const prev = typeof response.output === "string" ? `${response.output}\n` : "";
	return { ...fnResp, response: { ...response, output: `${prev}${notice}` } };
};

type GenContentTurnContext = {
	plan: WireVideoPlan;
	encodedByOrd: ReadonlyMap<number, EncodedToolVideo>;
	omittedByOrd: ReadonlyMap<number, OmittedToolVideo>;
	multimodalFnResponse: boolean;
};

const injectGenContentTurn = (
	turn: Record<string, unknown>,
	ctx: GenContentTurnContext,
	startOrdinal: number,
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
		const matched = matchByCallOrOrdinal(fnResp.id, seen, ctx.plan.encoded, ctx.encodedByOrd);
		const dropped = matchByCallOrOrdinal(fnResp.id, seen, ctx.plan.omitted, ctx.omittedByOrd);
		seen += 1;
		if (matched !== undefined) {
			changed = true;
			const inlinePart = { inlineData: { mimeType: matched.mime, data: matched.data } };
			if (!ctx.multimodalFnResponse) {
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
			continue;
		}
		if (dropped !== undefined) {
			changed = true;
			nextParts.push({
				...part,
				functionResponse: withFunctionResponseNotice(fnResp, dropped.notice),
			});
			continue;
		}
		nextParts.push(part);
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
	plan: WireVideoPlan,
): Record<string, unknown> | undefined => {
	const contents = payload.contents;
	if (!isUnknownArray(contents)) {
		return undefined;
	}
	const multimodalFnResponse = !isGemini2Model(modelId);
	const encodedByOrd = new Map<number, EncodedToolVideo>(plan.encoded.map((v) => [v.ordinal, v]));
	const omittedByOrd = new Map<number, OmittedToolVideo>(plan.omitted.map((v) => [v.ordinal, v]));
	const turnCtx: GenContentTurnContext = {
		plan,
		encodedByOrd,
		omittedByOrd,
		multimodalFnResponse,
	};
	let ordinal = 0;
	const nextContents: unknown[] = [];
	let anyChanged = false;
	for (const item of contents) {
		if (!isRecord(item)) {
			nextContents.push(item);
			continue;
		}
		const updated = injectGenContentTurn(item, turnCtx, ordinal);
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
	plan: WireVideoPlan,
): Record<string, unknown> | undefined => {
	if (!isRecord(block) || !isRecord(block.toolResult)) {
		return undefined;
	}
	const tr = block.toolResult;
	if (!isUnknownArray(tr.content)) {
		return undefined;
	}
	const matched = plan.encoded.find((v) => matchesCallId(tr.toolUseId, v.toolCallId));
	if (matched !== undefined) {
		const format = matched.video.format === "3gp" ? "three_gp" : matched.video.format;
		return {
			...block,
			toolResult: {
				...tr,
				content: [...tr.content, { video: { format, source: { bytes: matched.rawBytes } } }],
			},
		};
	}
	const dropped = plan.omitted.find((v) => matchesCallId(tr.toolUseId, v.toolCallId));
	if (dropped !== undefined) {
		return {
			...block,
			toolResult: { ...tr, content: [...tr.content, { text: dropped.notice }] },
		};
	}
	return undefined;
};

const injectConverseVideos = (
	payload: Record<string, unknown>,
	plan: WireVideoPlan,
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
			const updated = rewriteConverseBlock(block, plan);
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

const appendToolStringNotice = (existing: unknown, notice: string): unknown => {
	if (typeof existing === "string") {
		return existing.length > 0 ? `${existing}\n${notice}` : notice;
	}
	if (isUnknownArray(existing)) {
		return [...existing, { type: "text", text: notice }];
	}
	return notice;
};

const injectCompletionsVideos = (
	payload: Record<string, unknown>,
	plan: WireVideoPlan,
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
			const matched = plan.encoded.find((v) => matchesCallId(msg.tool_call_id, v.toolCallId));
			const dropped = plan.omitted.find((v) => matchesCallId(msg.tool_call_id, v.toolCallId));
			if (dropped !== undefined) {
				changed = true;
				nextMessages.push({ ...msg, content: appendToolStringNotice(msg.content, dropped.notice) });
				continue;
			}
			nextMessages.push(msg);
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
	plan: WireVideoPlan,
): Record<string, unknown> | undefined => {
	const input = payload.input;
	if (!isUnknownArray(input)) {
		return undefined;
	}
	const nextInput: unknown[] = [];
	let changed = false;
	for (const item of input) {
		if (
			isRecord(item) &&
			(item.type === "function_call_output" || item.type === "custom_tool_call_output")
		) {
			const matched = plan.encoded.find((v) => matchesCallId(item.call_id, v.toolCallId));
			const dropped = plan.omitted.find((v) => matchesCallId(item.call_id, v.toolCallId));
			if (dropped !== undefined) {
				changed = true;
				nextInput.push({ ...item, output: appendToolStringNotice(item.output, dropped.notice) });
				continue;
			}
			nextInput.push(item);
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
			continue;
		}
		nextInput.push(item);
	}
	return changed ? { ...payload, input: nextInput } : undefined;
};

const rewriteMinimaxBlocks = (
	blocks: readonly unknown[],
	plan: WireVideoPlan,
): { blocks: unknown[]; changed: boolean } => {
	const nextBlocks: unknown[] = [];
	const extra: unknown[] = [];
	let changed = false;
	for (const block of blocks) {
		if (!isRecord(block) || block.type !== "tool_result") {
			nextBlocks.push(block);
			continue;
		}
		const matched = plan.encoded.find((v) => matchesCallId(block.tool_use_id, v.toolCallId));
		const dropped = plan.omitted.find((v) => matchesCallId(block.tool_use_id, v.toolCallId));
		if (dropped !== undefined) {
			changed = true;
			nextBlocks.push({ ...block, content: appendToolStringNotice(block.content, dropped.notice) });
			continue;
		}
		nextBlocks.push(block);
		if (matched !== undefined) {
			changed = true;
			extra.push({
				type: "video",
				source: { type: "base64", media_type: matched.mime, data: matched.data },
			});
		}
	}
	return { blocks: [...nextBlocks, ...extra], changed };
};

const injectMinimaxVideos = (
	payload: Record<string, unknown>,
	plan: WireVideoPlan,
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
		const updated = rewriteMinimaxBlocks(msg.content, plan);
		if (!updated.changed) {
			nextMessages.push(msg);
			continue;
		}
		changed = true;
		nextMessages.push({ ...msg, content: updated.blocks });
	}
	return changed ? { ...payload, messages: nextMessages } : undefined;
};

const applyWireVideoPlan = (
	payload: Record<string, unknown>,
	route: VideoRoute,
	modelId: string,
	plan: WireVideoPlan,
): Record<string, unknown> | undefined => {
	switch (route.wire) {
		case "interactions":
			return injectInteractionsVideos(payload, plan);
		case "generate-content":
			return injectGenerateContentVideos(payload, modelId, plan);
		case "converse":
			return injectConverseVideos(payload, plan);
		case "completions":
			return injectCompletionsVideos(payload, plan);
		case "responses":
			return injectResponsesVideos(payload, plan);
		case "minimax":
			return injectMinimaxVideos(payload, plan);
	}
};

const emptyEncodedVideo = (
	wire: VideoRoute["wire"],
	video: Pick<VideoFile, "format" | "mimeType">,
): EncodedToolVideo => ({
	toolCallId: "watch_video",
	ordinal: 0,
	video: { bytes: Buffer.alloc(0), format: video.format, mimeType: video.mimeType },
	mime: videoWireMime(video, wire),
	data: "",
	rawBytes: "",
});

/**
 * Exact UTF-8 JSON wrapper bytes added by `applyWireVideoPlan` per clip (excluding base64 payload bytes):
 * - interactions: wraps scalar `"<result>"` in `[{"type":"text","text":<result>},{"type":"video","mime_type":<mime>,"data":""}]`
 * - generate-content (Gemini 2): appends `,{"role":"user","parts":[{"text":"Attached video from watch_video:"},{"inlineData":{"mimeType":<mime>,"data":""}}]}`
 * - generate-content (Gemini 3+): splices `,"parts":[{"inlineData":{"mimeType":<mime>,"data":""}}]` into `functionResponse`
 * - converse: appends `,{"video":{"format":<format>,"source":{"bytes":""}}}`
 * - completions: appends `,{"role":"user","content":[{"type":"text","text":"Attached video from watch_video:"},{"type":"video_url","video_url":{"url":"data:<mime>;base64,"}}]}`
 * - responses: appends `,{"role":"user","content":[{"type":"input_text","text":"Attached video from watch_video:"},{"type":"input_video","video_url":"data:<mime>;base64,"}]}`
 * - minimax: appends `,{"type":"video","source":{"type":"base64","media_type":<mime>,"data":""}}`
 */
export function toolResultVideoEnvelopeBytes(
	wire: VideoRoute["wire"],
	modelId: string,
	video: Pick<VideoFile, "format" | "mimeType">,
): number {
	const base = toolResultWirePayload(wire, modelId, "watch_video", "x");
	const injected = applyWireVideoPlan(
		base,
		{ wire, maxRequestBytes: Number.MAX_SAFE_INTEGER, formats: [video.format] },
		modelId,
		{ encoded: [emptyEncodedVideo(wire, video)], omitted: [] },
	);
	return (
		Buffer.byteLength(JSON.stringify(injected ?? base)) - Buffer.byteLength(JSON.stringify(base))
	);
}

/** Exact UTF-8 JSON bytes for a native `watch_video` tool-result turn plus its empty-data video wrapper. */
export const nativeVideoTurnEnvelopeBytes = (
	wire: VideoRoute["wire"],
	modelId: string,
	toolCallId: string,
	notice: string,
	video: Pick<VideoFile, "format" | "mimeType">,
): number =>
	Buffer.byteLength(JSON.stringify(toolResultWirePayload(wire, modelId, toolCallId, notice))) +
	toolResultVideoEnvelopeBytes(wire, modelId, video);

const selectVideosWithinBudget = (
	baseOverhead: number,
	route: VideoRoute,
	modelId: string,
	candidates: readonly PreparedToolVideo[],
): { admitted: PreparedToolVideo[]; omitted: OmittedToolVideo[] } => {
	let remaining = route.maxRequestBytes - baseOverhead;
	const admitted: PreparedToolVideo[] = [];
	const omitted: OmittedToolVideo[] = [];
	const notice = formatBudgetOmissionNotice(route.maxRequestBytes);
	for (const item of candidates.toReversed()) {
		const encodedCost =
			Math.ceil(item.video.bytes.length / 3) * 4 +
			toolResultVideoEnvelopeBytes(route.wire, modelId, item.video);
		if (encodedCost <= remaining) {
			remaining -= encodedCost;
			admitted.push(item);
		} else {
			omitted.push({ toolCallId: item.toolCallId, ordinal: item.ordinal, notice });
		}
	}
	admitted.reverse();
	omitted.reverse();
	return { admitted, omitted };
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
	const { admitted, omitted } = selectVideosWithinBudget(baseOverhead, route, modelId, candidates);
	const encoded: EncodedToolVideo[] = admitted.map(({ toolCallId, ordinal, video }) => ({
		toolCallId,
		ordinal,
		video,
		mime: videoWireMime(video, route.wire),
		data: route.wire === "converse" ? "" : video.bytes.toString("base64"),
		rawBytes: route.wire === "converse" ? video.bytes : "",
	}));
	return applyWireVideoPlan(payload, route, modelId, { encoded, omitted });
}
