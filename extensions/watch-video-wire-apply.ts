import type { VideoIngestionOptions } from "./watch-video-options.ts";
import {
	buildGenerateContentVideoPart,
	buildInteractionsVideoPart,
	buildOpenAIClientVideoReference,
	type ClientVideoRead,
	tileMessage,
	tileMessageBytes,
} from "./watch-video-parts.ts";
import { isGemini2Model, type VideoFormat, type VideoRoute } from "./watch-video-routes.ts";

export type OmittedToolVideo = {
	toolCallId: string;
	ordinal: number;
	notice: string;
	replace?: boolean;
};

export type EncodedMedia =
	| { kind: "inline"; mime: string; format: VideoFormat; data: string; rawBytes: Uint8Array | "" }
	| { kind: "file_uri"; mime: string; format: VideoFormat; uri: string };

export type EncodedToolVideo = {
	toolCallId: string;
	ordinal: number;
	media: EncodedMedia;
	options?: VideoIngestionOptions;
};

export type WireVideoPlan = {
	encoded: readonly EncodedToolVideo[];
	omitted: readonly OmittedToolVideo[];
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const isUnknownArray = (value: unknown): value is unknown[] => Array.isArray(value);

export const clientVideoCallId = (id: string): string => id.split("|", 1)[0] ?? id;

const appendClientVideoReferences = (
	items: readonly unknown[],
	references: ReadonlyMap<string, string>,
) => {
	const input: unknown[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		input.push(item);
		if (
			!isRecord(item) ||
			item.type !== "function_call_output" ||
			typeof item.call_id !== "string"
		) {
			continue;
		}
		const reference = references.get(item.call_id);
		if (reference === undefined || seen.has(reference)) {
			continue;
		}
		seen.add(reference);
		input.push({
			role: "user",
			content: [
				{ type: "input_text", text: `Attached video ${reference}` },
				buildOpenAIClientVideoReference(reference),
			],
		});
	}
	return { input, attached: seen.size > 0 };
};

export type FitVideoRead = (budget: number) => Promise<ClientVideoRead | string>;

type WireRead = Omit<ClientVideoRead, "output"> & { output: ClientVideoRead["output"] | string };
const readSize = (read: WireRead) => read.bytes + tileMessageBytes(read.tileNotice);

type ReadBudget = { bytes: number; audio: number };

function omittedRead(reason: string, available: number): WireRead {
	const output =
		Buffer.byteLength(JSON.stringify(reason)) <= available
			? reason
			: "Video omitted. Request a shorter interval.";
	return { output, bytes: Buffer.byteLength(JSON.stringify(output)), audioBytes: 0 };
}

// Only a new read can be decoded again. History must not trigger file access.
async function fitRead(
	cached: ClientVideoRead | undefined,
	{ bytes, audio }: ReadBudget,
	fit: FitVideoRead | undefined,
): Promise<WireRead | undefined> {
	if (cached === undefined || cached.audioBytes > audio) {
		return fit === undefined
			? undefined
			: omittedRead(
					"Video omitted: batch exceeds the request budget. Retry this read alone.",
					bytes,
				);
	}
	if (readSize(cached) <= bytes) {
		return cached;
	}
	const fitted = await fit?.(bytes);
	return typeof fitted === "string" ? omittedRead(fitted, bytes) : fitted;
}

function isReadOutput(item: unknown): item is Record<string, unknown> & { call_id: string } {
	return (
		isRecord(item) && item.type === "video_read_call_output" && typeof item.call_id === "string"
	);
}

async function hydrateClientVideoReads(
	items: unknown[],
	reads: ReadonlyMap<string, ClientVideoRead>,
	budgets: ReadBudget,
	pending: ReadonlyMap<string, FitVideoRead> | undefined,
): Promise<unknown[]> {
	let { bytes, audio } = budgets;
	const input = [...items];
	// Prefer the newest reads. Older results keep their compact, actionable journal text.
	for (let index = input.length - 1; index >= 0; index--) {
		const item = input[index];
		if (!isReadOutput(item)) {
			continue;
		}
		const available = bytes + Buffer.byteLength(JSON.stringify(item.output ?? null));
		const read = await fitRead(
			reads.get(item.call_id),
			{ bytes: available, audio },
			pending?.get(item.call_id),
		);
		if (read === undefined || read.audioBytes > audio || readSize(read) > available) {
			continue;
		}
		bytes = available - readSize(read);
		audio -= read.audioBytes;
		input[index] = { ...item, output: read.output };
		if (read.tileNotice !== undefined) {
			input.splice(index + 1, 0, tileMessage(read.tileNotice));
		}
	}
	return input;
}

export async function injectOpenAIClientVideo(
	payload: unknown,
	references: ReadonlyMap<string, string>,
	reads: ReadonlyMap<string, ClientVideoRead>,
	budget: ReadBudget,
	pending?: ReadonlyMap<string, FitVideoRead>,
): Promise<Record<string, unknown> | undefined> {
	if (!isRecord(payload) || !isUnknownArray(payload.input) || references.size === 0) {
		return undefined;
	}
	const { input, attached } = appendClientVideoReferences(payload.input, references);
	if (!attached && typeof payload.previous_response_id !== "string") {
		return undefined;
	}
	const tools = (isUnknownArray(payload.tools) ? payload.tools : []).filter(
		(tool) => !isRecord(tool) || tool.type !== "video_read",
	);
	const result = {
		...payload,
		input,
		tools: [...tools, { type: "video_read", execution: "client" }],
	};
	const bytes = budget.bytes - Buffer.byteLength(JSON.stringify(result));
	if (bytes < 0) {
		return {
			...payload,
			input: payload.input.map((item) =>
				isRecord(item) &&
				item.type === "function_call_output" &&
				typeof item.call_id === "string" &&
				references.has(item.call_id)
					? { ...item, output: "[Video attachment omitted: request cap exceeded.]" }
					: item,
			),
			...(isUnknownArray(payload.tools) ? { tools } : {}),
		};
	}
	return {
		...result,
		input: await hydrateClientVideoReads(input, reads, { bytes, audio: budget.audio }, pending),
	};
}

export const matchesCallId = (wireId: unknown, toolCallId: string): boolean => {
	if (typeof wireId !== "string" || wireId.length === 0) {
		return false;
	}
	const primary = toolCallId.split("|")[0] ?? toolCallId;
	return wireId === toolCallId || wireId === primary || primary.startsWith(wireId);
};

export const matchByCallOrOrdinal = <T extends { toolCallId: string; ordinal: number }>(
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

const interactionsOmittedResult = (existing: unknown, dropped: OmittedToolVideo): unknown =>
	dropped.replace === true
		? dropped.notice
		: [...interactionsResultArray(existing), { type: "text", text: dropped.notice }];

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
				result: interactionsOmittedResult(step.result, dropped),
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
	dropped: OmittedToolVideo,
): Record<string, unknown> => {
	const response = isRecord(fnResp.response) ? fnResp.response : {};
	if (dropped.replace === true) {
		return { ...fnResp, response: { ...response, output: dropped.notice } };
	}
	const prev = typeof response.output === "string" ? `${response.output}\n` : "";
	return { ...fnResp, response: { ...response, output: `${prev}${dropped.notice}` } };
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
				functionResponse: withFunctionResponseNotice(fnResp, dropped),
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
			toolResult: {
				...tr,
				content:
					dropped.replace === true
						? [{ text: dropped.notice }]
						: [...tr.content, { text: dropped.notice }],
			},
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

const applyToolStringNotice = (existing: unknown, dropped: OmittedToolVideo): unknown => {
	if (dropped.replace === true) {
		return dropped.notice;
	}
	if (typeof existing === "string") {
		return existing.length > 0 ? `${existing}\n${dropped.notice}` : dropped.notice;
	}
	if (isUnknownArray(existing)) {
		return [...existing, { type: "text", text: dropped.notice }];
	}
	return dropped.notice;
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
				nextMessages.push({ ...msg, content: applyToolStringNotice(msg.content, dropped) });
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
			nextBlocks.push({ ...block, content: applyToolStringNotice(block.content, dropped) });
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

export const applyWireVideoPlan = (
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
		case "minimax":
			return injectMinimaxVideos(payload, plan);
	}
};
