import { isOptionalValidFps, isRecord, isValidFps } from "./watch-video-guards.ts";
import {
	isGemini2Model,
	supportsGeminiAgenticVideo,
	type ClientVideoRoute,
	type VideoRoute,
} from "./watch-video-routes.ts";

export type VideoResolution = "low" | "high";
export type VideoLayer = "frames" | "audio" | "transcript";
export type VideoProcessingMode = "auto" | "static" | "agentic";
export type VideoThinkingLevel = "low" | "medium" | "high" | "xhigh";

export const DEFAULT_DELEGATED_THINKING: VideoThinkingLevel = "medium";

export type VideoIngestionOptions = {
	startSec?: number;
	endSec?: number;
	fps?: number;
	resolution?: VideoResolution;
	layers?: readonly VideoLayer[];
	processing?: VideoProcessingMode;
};

export type RawVideoIngestionInput = {
	start?: number | string | undefined;
	end?: number | string | undefined;
	fps?: number | undefined;
	resolution?: VideoResolution | undefined;
	layers?: readonly VideoLayer[] | undefined;
	processing?: VideoProcessingMode | undefined;
};

export class RouteCapabilityError extends Error {}

export { isRecord };

const isNonNegativeNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

const isVideoResolution = (value: unknown): value is VideoResolution =>
	value === "low" || value === "high";

const isVideoLayer = (value: unknown): value is VideoLayer =>
	value === "frames" || value === "audio" || value === "transcript";

export const isDynamicVideoProcessing = (value: unknown): value is "auto" | "agentic" =>
	value === "auto" || value === "agentic";

const roundMicros = (seconds: number): number => Math.round(seconds * 1_000_000) / 1_000_000;

const parseSecondsString = (trimmed: string): number | undefined => {
	const match = /^(\d+(?:\.\d+)?)s?$/iu.exec(trimmed);
	if (match === null) {
		return undefined;
	}
	const parsed = Number(match[1]);
	return isNonNegativeNumber(parsed) ? roundMicros(parsed) : undefined;
};

const parseMmSs = (minText: string, secText: string): number | undefined => {
	if (!/^\d+$/u.test(minText) || !/^\d{1,2}(?:\.\d+)?$/u.test(secText)) {
		return undefined;
	}
	const minutes = Number(minText);
	const seconds = Number(secText);
	return seconds < 60 ? roundMicros(minutes * 60 + seconds) : undefined;
};

const parseHhMmSs = (hourText: string, minText: string, secText: string): number | undefined => {
	if (
		!/^\d+$/u.test(hourText) ||
		!/^\d{1,2}$/u.test(minText) ||
		!/^\d{1,2}(?:\.\d+)?$/u.test(secText)
	) {
		return undefined;
	}
	const hours = Number(hourText);
	const minutes = Number(minText);
	const seconds = Number(secText);
	return minutes < 60 && seconds < 60
		? roundMicros(hours * 3600 + minutes * 60 + seconds)
		: undefined;
};

const parseColonTimestamp = (trimmed: string): number | undefined => {
	const parts = trimmed.split(":");
	if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
		return parseMmSs(parts[0], parts[1]);
	}
	if (
		parts.length === 3 &&
		parts[0] !== undefined &&
		parts[1] !== undefined &&
		parts[2] !== undefined
	) {
		return parseHhMmSs(parts[0], parts[1], parts[2]);
	}
	return undefined;
};

export function parseTimestampSeconds(value: number | string, fieldName: "start" | "end"): number {
	if (typeof value === "number") {
		if (!isNonNegativeNumber(value)) {
			throw new Error(`Invalid ${fieldName} timestamp: expected a non-negative number of seconds.`);
		}
		return roundMicros(value);
	}
	const trimmed = value.trim();
	const parsed = parseSecondsString(trimmed) ?? parseColonTimestamp(trimmed);
	if (parsed !== undefined) {
		return parsed;
	}
	throw new Error(
		`Invalid ${fieldName} timestamp "${value}": use seconds (e.g. 12.5) or MM:SS / HH:MM:SS.`,
	);
}

export const formatGeminiOffset = (seconds: number): string => `${String(roundMicros(seconds))}s`;

export function parseGeminiDurationSeconds(raw: unknown): number | undefined {
	if (typeof raw !== "string") {
		return undefined;
	}
	const match = /^(\d+(?:\.\d+)?)s$/u.exec(raw.trim());
	if (match === null) {
		return undefined;
	}
	const parsed = Number(match[1]);
	return isNonNegativeNumber(parsed) ? roundMicros(parsed) : undefined;
}

export function formatDisplayTimestamp(seconds: number): string {
	const clean = roundMicros(seconds);
	const whole = Math.floor(clean);
	const frac = roundMicros(clean - whole);
	const fracSuffix = frac > 0 ? String(frac).slice(1) : "";
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole % 3600) / 60);
	const secs = whole % 60;
	const secText = `${String(secs).padStart(2, "0")}${fracSuffix}`;
	if (hours > 0) {
		return `${String(hours)}:${String(minutes).padStart(2, "0")}:${secText}`;
	}
	return `${String(minutes)}:${secText}`;
}

const normalizeLayers = (raw: readonly VideoLayer[] | undefined): VideoLayer[] | undefined => {
	if (raw === undefined) {
		return undefined;
	}
	const unique: VideoLayer[] = [];
	for (const layer of raw) {
		if (!unique.includes(layer)) {
			unique.push(layer);
		}
	}
	if (unique.length === 0) {
		throw new Error("Invalid layers: provide at least one of 'frames', 'audio', or 'transcript'.");
	}
	return unique;
};

const normalizeClipBounds = (
	rawStart: number | string | undefined,
	rawEnd: number | string | undefined,
): { startSec?: number; endSec?: number } => {
	const startSec = rawStart !== undefined ? parseTimestampSeconds(rawStart, "start") : undefined;
	const endSec = rawEnd !== undefined ? parseTimestampSeconds(rawEnd, "end") : undefined;
	if (startSec !== undefined && endSec !== undefined && startSec >= endSec) {
		throw new Error(
			`Invalid clip range: start (${formatDisplayTimestamp(startSec)}) must be earlier than end (${formatDisplayTimestamp(endSec)}).`,
		);
	}
	return {
		...(startSec !== undefined ? { startSec } : {}),
		...(endSec !== undefined ? { endSec } : {}),
	};
};

export function normalizeVideoIngestionOptions(
	raw: RawVideoIngestionInput,
): VideoIngestionOptions | undefined {
	const bounds = normalizeClipBounds(raw.start, raw.end);
	const { fps, resolution, processing } = raw;
	if (fps !== undefined && !isValidFps(fps)) {
		throw new Error("Invalid fps: expected a finite number greater than 0.");
	}
	const layers = normalizeLayers(raw.layers);
	const options: VideoIngestionOptions = {
		...bounds,
		...(fps !== undefined ? { fps } : {}),
		...(resolution !== undefined ? { resolution } : {}),
		...(layers !== undefined ? { layers } : {}),
		...(processing !== undefined ? { processing } : {}),
	};
	assertProcessingOptions(options);
	return Object.keys(options).length > 0 ? options : undefined;
}

const isOptionalNonNegative = (value: unknown): boolean =>
	value === undefined || isNonNegativeNumber(value);

const isOptionalValidResolution = (value: unknown): boolean =>
	value === undefined || isVideoResolution(value);

const isOptionalValidProcessing = (value: unknown): boolean =>
	value === undefined || value === "static" || isDynamicVideoProcessing(value);

const isOptionalValidLayers = (value: unknown): boolean =>
	value === undefined ||
	(Array.isArray(value) && value.length > 0 && value.every((item) => isVideoLayer(item)));

export const isVideoIngestionOptions = (value: unknown): value is VideoIngestionOptions =>
	isRecord(value) &&
	isOptionalNonNegative(value.startSec) &&
	isOptionalNonNegative(value.endSec) &&
	isOptionalValidFps(value.fps) &&
	isOptionalValidResolution(value.resolution) &&
	isOptionalValidLayers(value.layers) &&
	isOptionalValidProcessing(value.processing);

export const hasStaticVideoMetadata = (options: VideoIngestionOptions | undefined): boolean =>
	options !== undefined &&
	(options.startSec !== undefined ||
		options.endSec !== undefined ||
		options.fps !== undefined ||
		options.layers !== undefined);

function assertProcessingOptions(options: VideoIngestionOptions): void {
	if (isDynamicVideoProcessing(options.processing) && hasStaticVideoMetadata(options)) {
		throw new RouteCapabilityError(
			`processing: '${options.processing}' cannot be combined with static options (start, end, fps, layers). Omit processing to use those options.`,
		);
	}
}

export function applyRouteVideoDefaults(
	route: VideoRoute,
	modelId: string,
	options: VideoIngestionOptions | undefined,
): VideoIngestionOptions | undefined {
	if (route.wire !== "interactions" && route.wire !== "generate-content") {
		return options;
	}
	if (isGemini2Model(modelId)) {
		return options;
	}
	const effective = { ...options, resolution: options?.resolution ?? "high" };
	if (
		effective.processing === undefined &&
		!hasStaticVideoMetadata(options) &&
		route.supportsFilesApi === true &&
		supportsGeminiAgenticVideo(modelId)
	) {
		effective.processing = "auto";
	}
	return effective;
}

const optionNames = (options: VideoIngestionOptions): string[] => {
	const labels: Array<[unknown, string]> = [
		[options.startSec, "start"],
		[options.endSec, "end"],
		[options.fps, "fps"],
		[options.resolution, "resolution"],
		[options.layers, "layers"],
		[options.processing, "processing"],
	];
	return labels.filter(([value]) => value !== undefined).map(([, label]) => label);
};

const assertGeminiModelSupportsOptions = (
	route: VideoRoute,
	modelId: string,
	options: VideoIngestionOptions,
	context: "native" | "delegated",
): void => {
	if (options.resolution !== undefined && isGemini2Model(modelId)) {
		throw new RouteCapabilityError(
			`Per-video resolution requires a Gemini 3 or Gemini 4 route (not ${modelId}).`,
		);
	}
	const { processing } = options;
	const dynamic = isDynamicVideoProcessing(processing);
	if ((dynamic || options.layers !== undefined) && !supportsGeminiAgenticVideo(modelId)) {
		const feature = dynamic ? `processing: '${processing}'` : "layers";
		throw new RouteCapabilityError(
			`${feature} requires a Gemini 4 (or supported Gemini 3.5+/3.6/3.8) route (not ${modelId}).`,
		);
	}
	if (dynamic && route.isVertex === true && context === "native") {
		throw new RouteCapabilityError(
			`processing: '${processing}' is not supported on Vertex AI tool-result parts. Pass model (e.g. 'gemini-4-hydrogen') for delegated analysis or use a direct Gemini API route.`,
		);
	}
};

export function assertRouteSupportsVideoOptions(
	route: VideoRoute | ClientVideoRoute,
	modelId: string,
	options: VideoIngestionOptions | undefined,
	context: "native" | "delegated",
): void {
	if (options === undefined) {
		return;
	}
	assertProcessingOptions(options);
	if (route.wire === "openai-responses-video-read") {
		if (
			optionNames(options).length === 1 &&
			(options.fps !== undefined || isDynamicVideoProcessing(options.processing))
		) {
			return;
		}
		throw new RouteCapabilityError(
			"Native Astra supports one video option at a time: fps or processing ('auto' or 'agentic'). Omit other options or use Gemini.",
		);
	}
	if (options.fps !== undefined && options.fps > 24) {
		throw new RouteCapabilityError(
			"Sampling above 24 fps requires native Astra. Use at most 24 fps on Gemini.",
		);
	}
	if (route.wire !== "interactions" && route.wire !== "generate-content") {
		throw new RouteCapabilityError(
			`This route (${route.wire}) does not support video options (${optionNames(options).join(", ")}). Use a Gemini route or omit those options.`,
		);
	}
	assertGeminiModelSupportsOptions(route, modelId, options, context);
}

export function formatIngestionSummary(options: VideoIngestionOptions | undefined): string {
	if (options === undefined) {
		return "";
	}
	const parts: string[] = [];
	if (options.startSec !== undefined || options.endSec !== undefined) {
		const start =
			options.startSec !== undefined ? formatDisplayTimestamp(options.startSec) : "0:00";
		const end = options.endSec !== undefined ? formatDisplayTimestamp(options.endSec) : "end";
		parts.push(`${start}–${end}`);
	}
	if (options.fps !== undefined) {
		parts.push(`${String(options.fps)} fps`);
	}
	if (options.resolution !== undefined) {
		parts.push(`${options.resolution} res`);
	}
	if (options.layers !== undefined) {
		parts.push(options.layers.join("+"));
	}
	if (options.processing !== undefined) {
		parts.push(`${options.processing} processing`);
	}
	return parts.join(", ");
}

export const toGeminiContentLayer = (layer: VideoLayer): "FRAMES" | "AUDIO" | "TRANSCRIPT" => {
	switch (layer) {
		case "frames":
			return "FRAMES";
		case "audio":
			return "AUDIO";
		case "transcript":
			return "TRANSCRIPT";
	}
};
