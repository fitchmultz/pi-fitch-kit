import { RouteCapabilityError, type VideoIngestionOptions } from "./watch-video-options.ts";
import {
	buildGenerateContentVideoPart,
	buildInteractionsVideoPart,
	type VideoMediaSource,
	videoWireMime,
} from "./watch-video-parts.ts";
import type { VideoFile, VideoRoute } from "./watch-video-routes.ts";
import {
	applyWireVideoPlan,
	type EncodedMedia,
	type EncodedToolVideo,
	isRecord,
	isUnknownArray,
	matchByCallOrOrdinal,
	type OmittedToolVideo,
} from "./watch-video-wire-apply.ts";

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

const COMPACT_OMISSION_NOTICE = "[Video attachment omitted: request cap exceeded.]";
const MINIMAL_OMISSION_NOTICE = "[Video omitted]";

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
	...(video.options === undefined ? {} : { options: video.options }),
});

/**
 * Exact wire-format JSON overhead added when attaching a single video to a tool-result payload
 * (excludes base64/raw video bytes; includes full URI bytes when `uri` is provided).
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

/**
 * Exact wire-format overhead for a single native `watch_video` tool-result turn,
 * combining the turn's tool-result envelope with the attached video part metadata
 * (excluding base64/raw video bytes).
 */
export function nativeVideoTurnEnvelopeBytes(
	wire: VideoRoute["wire"],
	modelId: string,
	toolCallId: string,
	notice: string,
	video: EnvelopeVideoDescriptor,
): number {
	const base = toolResultWirePayload(wire, modelId, toolCallId, notice);
	return (
		Buffer.byteLength(JSON.stringify(base)) + toolResultVideoEnvelopeBytes(wire, modelId, video)
	);
}

const mediaSourceOf = (item: PreparedToolVideo): VideoMediaSource | undefined => {
	if (item.source !== undefined) {
		return item.source;
	}
	if (item.video !== undefined) {
		return { kind: "inline", video: item.video };
	}
	return undefined;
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

const measureWirePayloadBytes = (
	payload: Record<string, unknown>,
	wire: VideoRoute["wire"],
	encoded: readonly EncodedToolVideo[],
): number => {
	if (wire !== "converse" || encoded.length === 0) {
		return Buffer.byteLength(JSON.stringify(payload));
	}
	let rawBytes = 0;
	for (const item of encoded) {
		if (item.media.kind === "inline" && Buffer.isBuffer(item.media.rawBytes)) {
			rawBytes += item.media.rawBytes.length;
		}
	}
	return (
		rawBytes +
		Buffer.byteLength(
			JSON.stringify(payload, (_key, value: unknown) =>
				isRecord(value) && value.type === "Buffer" && Array.isArray(value.data) ? "" : value,
			),
		)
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
	const admitted: Array<{ item: PreparedToolVideo; source: VideoMediaSource }> = [];
	const omitted: OmittedToolVideo[] = [];
	const notice = formatBudgetOmissionNotice(route.maxRequestBytes);
	for (const item of candidates.toReversed()) {
		const source = mediaSourceOf(item);
		if (source === undefined) {
			continue;
		}
		const encodedCost = clipEncodedCost(route, modelId, item, source);
		if (encodedCost <= remaining) {
			remaining -= encodedCost;
			admitted.push({ item, source });
			continue;
		}
		omitted.push({ toolCallId: item.toolCallId, ordinal: item.ordinal, notice });
	}
	admitted.reverse();
	omitted.reverse();
	return { admitted, omitted };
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

type WireFitTarget = {
	payload: Record<string, unknown>;
	route: VideoRoute;
	modelId: string;
};

const tryReplaceNotices = (
	target: WireFitTarget,
	encoded: readonly EncodedToolVideo[],
	omitted: readonly OmittedToolVideo[],
	notices: readonly string[],
): Record<string, unknown> | undefined => {
	for (const notice of notices) {
		const replaced = applyWireVideoPlan(target.payload, target.route, target.modelId, {
			encoded,
			omitted: omitted.map((item) => ({ ...item, notice, replace: true })),
		});
		if (
			replaced !== undefined &&
			measureWirePayloadBytes(replaced, target.route.wire, encoded) <= target.route.maxRequestBytes
		) {
			return replaced;
		}
	}
	return undefined;
};

const fitWireVideoPlan = (
	target: WireFitTarget,
	baseOverhead: number,
	admitted: Array<{ item: PreparedToolVideo; source: VideoMediaSource }>,
	omitted: OmittedToolVideo[],
): Record<string, unknown> | undefined => {
	const fullNotice = formatBudgetOmissionNotice(target.route.maxRequestBytes);
	if (baseOverhead > target.route.maxRequestBytes) {
		return applyWireVideoPlan(target.payload, target.route, target.modelId, {
			encoded: [],
			omitted: omitted.map((item) => ({ ...item, notice: fullNotice, replace: true })),
		});
	}
	const notices = [fullNotice, COMPACT_OMISSION_NOTICE, MINIMAL_OMISSION_NOTICE];
	const remainingAdmitted = [...admitted];
	const currentOmitted = [...omitted];
	for (;;) {
		const encoded = remainingAdmitted.map((entry) => encodeAdmittedVideo(target.route.wire, entry));
		const appended = applyWireVideoPlan(target.payload, target.route, target.modelId, {
			encoded,
			omitted: currentOmitted,
		});
		if (appended === undefined) {
			return undefined;
		}
		if (
			measureWirePayloadBytes(appended, target.route.wire, encoded) <= target.route.maxRequestBytes
		) {
			return appended;
		}
		if (currentOmitted.length > 0) {
			const compact = tryReplaceNotices(target, encoded, currentOmitted, notices);
			if (compact !== undefined) {
				return compact;
			}
		}
		const demoted = remainingAdmitted.shift();
		if (demoted === undefined) {
			throw new RouteCapabilityError(
				`Total request has too little headroom to attach or omit video within this route's ${target.route.maxRequestBytes.toLocaleString("en-US")}-byte request cap. Compact context before retrying.`,
			);
		}
		currentOmitted.push({
			toolCallId: demoted.item.toolCallId,
			ordinal: demoted.item.ordinal,
			notice: fullNotice,
		});
	}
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
	return fitWireVideoPlan({ payload, route, modelId }, baseOverhead, admitted, omitted);
}
