import type { VideoIngestionOptions } from "./watch-video-options.ts";
import {
	buildGenerateContentVideoPart,
	buildInteractionsVideoPart,
	type VideoMediaSource,
	videoWireMime,
} from "./watch-video-parts.ts";
import {
	isGemini2Model,
	type VideoFile,
	type VideoFormat,
	type VideoRoute,
} from "./watch-video-routes.ts";

export {
	buildGenerateContentVideoPart,
	buildInteractionsVideoPart,
	type VideoMediaSource,
	videoWireMime,
};

export type PreparedToolVideo = {
	toolCallId: string;
	ordinal: number;
	video?: VideoFile;
	source?: VideoMediaSource;
	options?: VideoIngestionOptions;
};

type OmittedToolVideo = {
	toolCallId: string;
	ordinal: number;
	notice: string;
};

type EncodedMedia =
	| { kind: "inline"; mime: string; format: VideoFormat; data: string; rawBytes: Uint8Array | "" }
	| { kind: "file_uri"; mime: string; format: VideoFormat; uri: string };

type EncodedToolVideo = {
	toolCallId: string;
	ordinal: number;
	media: EncodedMedia;
	options?: VideoIngestionOptions;
};

type WireVideoPlan = {
	encoded: readonly EncodedToolVideo[];
	omitted: readonly OmittedToolVideo[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] => Array.isArray(value);

const formatBudgetOmissionNotice = (maxRequestBytes: number): string =>
	`[Video attachment omitted: total request exceeded this route's ${maxRequestBytes.toLocaleString("en-US")}-byte inline cap. Trim or compress the clip, or compact context before retrying; do not guess video contents.]`;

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
			const videoPart = buildInteractionsVideoPart(
				matched.media.mime,
				matched.media.kind === "file_uri"
					? { kind: "file_uri", uri: matched.media.uri }
					: { kind: "inline", data: matched.media.data },
				matched.options,
			);
			nextInput.push({
				...step,
				result: [...interactionsResultArray(step.result), videoPart],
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

const attachGenContentMatchedPart = (
	part: Record<string, unknown>,
	fnResp: Record<string, unknown>,
	matched: EncodedToolVideo,
	multimodalFnResponse: boolean,
): { nextPart: Record<string, unknown>; followUp?: Record<string, unknown> } => {
	const videoPart = buildGenerateContentVideoPart(
		matched.media.mime,
		matched.media.kind === "file_uri"
			? { kind: "file_uri", uri: matched.media.uri }
			: { kind: "inline", data: matched.media.data },
		matched.options,
	);
	if (!multimodalFnResponse) {
		return {
			nextPart: part,
			followUp: {
				role: "user",
				parts: [{ text: "Attached video from watch_video:" }, videoPart],
			},
		};
	}
	const existingParts = isUnknownArray(fnResp.parts) ? fnResp.parts : [];
	return {
		nextPart: {
			...part,
			functionResponse: { ...fnResp, parts: [...existingParts, videoPart] },
		},
	};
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
			const attached = attachGenContentMatchedPart(part, fnResp, matched, ctx.multimodalFnResponse);
			nextParts.push(attached.nextPart);
			if (attached.followUp !== undefined) {
				followUps.push(attached.followUp);
			}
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
	if (matched !== undefined && matched.media.kind === "inline") {
		const format = matched.media.format === "3gp" ? "three_gp" : matched.media.format;
		return {
			...block,
			toolResult: {
				...tr,
				content: [...tr.content, { video: { format, source: { bytes: matched.media.rawBytes } } }],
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
			if (matched !== undefined && matched.media.kind === "inline") {
				changed = true;
				pendingParts.push({
					type: "video_url",
					video_url: { url: `data:${matched.media.mime};base64,${matched.media.data}` },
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
			if (matched !== undefined && matched.media.kind === "inline") {
				changed = true;
				nextInput.push({
					role: "user",
					content: [
						{ type: "input_text", text: "Attached video from watch_video:" },
						{
							type: "input_video",
							video_url: `data:${matched.media.mime};base64,${matched.media.data}`,
						},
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
		if (matched !== undefined && matched.media.kind === "inline") {
			changed = true;
			extra.push({
				type: "video",
				source: { type: "base64", media_type: matched.media.mime, data: matched.media.data },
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

type EnvelopeVideoDescriptor = Pick<VideoFile, "format" | "mimeType"> & {
	uri?: string;
	options?: VideoIngestionOptions;
};

const emptyEncodedVideo = (
	wire: VideoRoute["wire"],
	video: EnvelopeVideoDescriptor,
): EncodedToolVideo => ({
	toolCallId: "watch_video",
	ordinal: 0,
	media:
		video.uri !== undefined
			? { kind: "file_uri", mime: videoWireMime(video, wire), format: video.format, uri: video.uri }
			: {
					kind: "inline",
					mime: videoWireMime(video, wire),
					format: video.format,
					data: "",
					rawBytes: "",
				},
	...(video.options !== undefined ? { options: video.options } : {}),
});

/**
 * Exact UTF-8 JSON wrapper bytes added by `applyWireVideoPlan` per clip (excluding inline base64 bytes).
 */
export function toolResultVideoEnvelopeBytes(
	wire: VideoRoute["wire"],
	modelId: string,
	video: EnvelopeVideoDescriptor,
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

/** Exact UTF-8 JSON bytes for a native `watch_video` tool-result turn plus its video wrapper. */
export const nativeVideoTurnEnvelopeBytes = (
	wire: VideoRoute["wire"],
	modelId: string,
	toolCallId: string,
	notice: string,
	video: EnvelopeVideoDescriptor,
): number =>
	Buffer.byteLength(JSON.stringify(toolResultWirePayload(wire, modelId, toolCallId, notice))) +
	toolResultVideoEnvelopeBytes(wire, modelId, video);

const mediaSourceOf = (item: PreparedToolVideo): VideoMediaSource | undefined => {
	if (item.source !== undefined) {
		return item.source;
	}
	return item.video === undefined ? undefined : { kind: "inline", video: item.video };
};

const filterInteractionsCandidates = (
	payload: Record<string, unknown>,
	candidates: readonly PreparedToolVideo[],
): PreparedToolVideo[] => {
	const input = payload.input;
	if (!isUnknownArray(input)) {
		return [];
	}
	const byOrdinal = new Map<number, PreparedToolVideo>(candidates.map((c) => [c.ordinal, c]));
	const matched = new Set<PreparedToolVideo>();
	let seenWatchResults = 0;
	for (const step of input) {
		if (!isRecord(step) || step.type !== "function_result" || step.name !== "watch_video") {
			continue;
		}
		const found = matchByCallOrOrdinal(step.call_id, seenWatchResults, candidates, byOrdinal);
		seenWatchResults += 1;
		if (found !== undefined) {
			matched.add(found);
		}
	}
	return candidates.filter((candidate) => matched.has(candidate));
};

const toolResultOmissionEnvelopeBytes = (
	wire: VideoRoute["wire"],
	modelId: string,
	notice: string,
): number => {
	const base = toolResultWirePayload(wire, modelId, "watch_video", "x");
	const omitted = applyWireVideoPlan(
		base,
		{ wire, maxRequestBytes: Number.MAX_SAFE_INTEGER, formats: ["mp4"] },
		modelId,
		{ encoded: [], omitted: [{ toolCallId: "watch_video", ordinal: 0, notice }] },
	);
	return (
		Buffer.byteLength(JSON.stringify(omitted ?? base)) - Buffer.byteLength(JSON.stringify(base))
	);
};

const clipEncodedCost = (
	route: VideoRoute,
	modelId: string,
	item: PreparedToolVideo,
	source: VideoMediaSource,
): number => {
	const optionFields = item.options === undefined ? {} : { options: item.options };
	if (source.kind === "file_uri") {
		return toolResultVideoEnvelopeBytes(route.wire, modelId, {
			format: source.format,
			mimeType: source.mimeType,
			uri: source.uri,
			...optionFields,
		});
	}
	return (
		Math.ceil(source.video.bytes.length / 3) * 4 +
		toolResultVideoEnvelopeBytes(route.wire, modelId, {
			format: source.video.format,
			mimeType: source.video.mimeType,
			...optionFields,
		})
	);
};

const selectVideosWithinBudget = (
	baseOverhead: number,
	route: VideoRoute,
	modelId: string,
	candidates: readonly PreparedToolVideo[],
): {
	admitted: Array<{ item: PreparedToolVideo; source: VideoMediaSource }>;
	omitted: OmittedToolVideo[];
} => {
	let remaining = route.maxRequestBytes - baseOverhead;
	const admitted: Array<{ item: PreparedToolVideo; source: VideoMediaSource; cost: number }> = [];
	const omitted: OmittedToolVideo[] = [];
	const notice = formatBudgetOmissionNotice(route.maxRequestBytes);
	const omissionCost = toolResultOmissionEnvelopeBytes(route.wire, modelId, notice);
	for (const item of candidates.toReversed()) {
		const source = mediaSourceOf(item);
		if (source === undefined) {
			continue;
		}
		const encodedCost = clipEncodedCost(route, modelId, item, source);
		if (encodedCost <= remaining) {
			remaining -= encodedCost;
			admitted.push({ item, source, cost: encodedCost });
			continue;
		}
		remaining -= omissionCost;
		omitted.push({ toolCallId: item.toolCallId, ordinal: item.ordinal, notice });
		while (remaining < 0 && admitted.length > 0) {
			const demoted = admitted.pop();
			if (demoted === undefined) {
				break;
			}
			remaining += demoted.cost - omissionCost;
			omitted.push({
				toolCallId: demoted.item.toolCallId,
				ordinal: demoted.item.ordinal,
				notice,
			});
		}
	}
	admitted.reverse();
	omitted.reverse();
	return {
		admitted: admitted.map(({ item, source }) => ({ item, source })),
		omitted,
	};
};

const encodeAdmittedVideo = (
	wire: VideoRoute["wire"],
	entry: { item: PreparedToolVideo; source: VideoMediaSource },
): EncodedToolVideo => {
	const media: EncodedMedia =
		entry.source.kind === "file_uri"
			? {
					kind: "file_uri",
					mime: videoWireMime(entry.source, wire),
					format: entry.source.format,
					uri: entry.source.uri,
				}
			: {
					kind: "inline",
					mime: videoWireMime(entry.source.video, wire),
					format: entry.source.video.format,
					data: wire === "converse" ? "" : entry.source.video.bytes.toString("base64"),
					rawBytes: wire === "converse" ? entry.source.video.bytes : "",
				};
	const encoded: EncodedToolVideo = {
		toolCallId: entry.item.toolCallId,
		ordinal: entry.item.ordinal,
		media,
	};
	if (entry.item.options !== undefined) {
		encoded.options = entry.item.options;
	}
	return encoded;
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
	const activeCandidates =
		route.wire === "interactions" ? filterInteractionsCandidates(payload, candidates) : candidates;
	if (activeCandidates.length === 0) {
		return undefined;
	}
	const baseOverhead = Buffer.byteLength(JSON.stringify(payload));
	const { admitted, omitted } = selectVideosWithinBudget(
		baseOverhead,
		route,
		modelId,
		activeCandidates,
	);
	const encoded = admitted.map((entry) => encodeAdmittedVideo(route.wire, entry));
	return applyWireVideoPlan(payload, route, modelId, { encoded, omitted });
}
