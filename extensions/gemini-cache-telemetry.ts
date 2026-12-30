import { hash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "./host.ts";
import { type GoogleApi, isGoogleApi, isGeminiTelemetryModel } from "./gemini-telemetry-model.ts";
import { isRecord } from "./record.ts";

// Fitch Pi exposes this via pi-ai's cache-warming module; official Pi does not.
const GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS = 2_050;
const MAX_PENDING_WRITES = 32;
const SHUTDOWN_FLUSH_MS = 500;

const record = (value: unknown): Record<string, unknown> | undefined =>
	isRecord(value) ? value : undefined;

const numeric = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

function timingValue(value: unknown) {
	const n = numeric(value);
	return n !== null && n >= 0 ? n : undefined;
}

const TIMING_KEYS = [
	"firstResponseMs",
	"firstOutputMs",
	"lastOutputMs",
	"maxOutputGapMs",
	"lastEventMs",
	"retryCount",
	"retryDelayMs",
] as const;

function inspectStreamTiming(value: unknown) {
	const raw = record(value);
	if (raw === undefined) {
		return;
	}
	const timing: Record<string, number | string> = {};
	for (const key of TIMING_KEYS) {
		const n = timingValue(raw[key]);
		if (n !== undefined) {
			timing[key] = n;
		}
	}
	const { terminal } = raw;
	if (
		terminal === "completed" ||
		terminal === "error" ||
		terminal === "eof" ||
		terminal === "interrupted"
	) {
		timing["terminal"] = terminal;
	}
	return Object.keys(timing).length === 0 ? undefined : timing;
}

type Fingerprint = { length: number; hash: string | null };
const frozenFingerprints = new WeakMap<object, Fingerprint>();
const stringFingerprints = new Map<string, Fingerprint>();
const MAX_STRING_FINGERPRINTS = 8;

function isCacheableObjectShape(value: object): boolean {
	const proto: unknown = Object.getPrototypeOf(value);
	return (
		(Array.isArray(value) || proto === Object.prototype || proto === null) &&
		// Own toJSON properties are checked alongside other children without invoking accessors.
		(!("toJSON" in value) || Object.hasOwn(value, "toJSON"))
	);
}

function isFrozenDataProperty(value: object, key: PropertyKey, ancestors: Set<object>): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (
		descriptor === undefined ||
		descriptor.get !== undefined ||
		descriptor.set !== undefined ||
		!("value" in descriptor)
	) {
		return false;
	}
	const child: unknown = descriptor.value;
	if (typeof child === "function") {
		return false;
	}
	return typeof child !== "object" || child === null || isDeeplyFrozen(child, ancestors);
}

function isArrayIndexKey(key: PropertyKey, length: number): boolean {
	if (typeof key !== "string" || key === "" || !/^(?:0|[1-9]\d*)$/.test(key)) {
		return false;
	}
	return Number(key) < length;
}

function hasOnlyFrozenDataChildren(value: object, ancestors: Set<object>): boolean {
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			if (!isFrozenDataProperty(value, String(index), ancestors)) {
				return false;
			}
		}
		for (const key of Reflect.ownKeys(value)) {
			if (key === "length" || isArrayIndexKey(key, value.length)) {
				continue;
			}
			if (!isFrozenDataProperty(value, key, ancestors)) {
				return false;
			}
		}
		return true;
	}
	for (const key of Reflect.ownKeys(value)) {
		if (!isFrozenDataProperty(value, key, ancestors)) {
			return false;
		}
	}
	return true;
}

function isDeeplyFrozen(value: object, ancestors: Set<object>): boolean {
	if (ancestors.has(value) || !Object.isFrozen(value) || !isCacheableObjectShape(value)) {
		return false;
	}
	ancestors.add(value);
	const frozen = hasOnlyFrozenDataChildren(value, ancestors);
	ancestors.delete(value);
	return frozen;
}

function canCacheFrozen(value: object): boolean {
	try {
		return isDeeplyFrozen(value, new Set());
	} catch {
		return false;
	}
}

function cachedFingerprint(value: unknown): Fingerprint | undefined {
	if (typeof value === "string") {
		return stringFingerprints.get(value);
	}
	if (typeof value === "object" && value !== null) {
		return frozenFingerprints.get(value);
	}
	return undefined;
}

function storeFingerprint(value: unknown, result: Fingerprint): void {
	if (typeof value === "string") {
		if (stringFingerprints.size >= MAX_STRING_FINGERPRINTS) {
			const oldest = stringFingerprints.keys().next().value;
			if (oldest !== undefined) {
				stringFingerprints.delete(oldest);
			}
		}
		stringFingerprints.set(value, result);
	} else if (typeof value === "object" && value !== null && canCacheFrozen(value)) {
		frozenFingerprints.set(value, result);
	}
}

function fingerprint(value: unknown): Fingerprint {
	if (value === undefined) {
		return { length: 0, hash: null };
	}
	const cached = cachedFingerprint(value);
	if (cached !== undefined) {
		return cached;
	}
	let result: Fingerprint = { length: 0, hash: null };
	try {
		const json: unknown = JSON.stringify(value);
		if (typeof json === "string") {
			result = { length: json.length, hash: hash("sha256", json).slice(0, 12) };
		}
	} catch {
		// Earlier hooks can supply a value that isn't JSON-serializable.
	}
	storeFingerprint(value, result);
	return result;
}

function inspectInput(api: GoogleApi, payload: Record<string, unknown>) {
	const interactions = api === "google-interactions";
	const { previous_interaction_id: previousId, input, contents } = payload;
	const id = typeof previousId === "string" ? previousId : null;
	const hasPreviousInteractionId = id !== null && id !== "";
	const items = interactions ? input : contents;
	const inputItemCount = Array.isArray(items) ? items.length : Number(typeof items === "string");
	return {
		hasPreviousInteractionId,
		prevInteractionPrefix: id === null ? null : id.slice(0, 16),
		inputShape: inputShape(interactions && hasPreviousInteractionId, items),
		inputItemCount,
	};
}

function inputShape(chained: boolean, items: unknown): "delta" | "full" | "other" {
	if (chained) {
		return "delta";
	}
	return Array.isArray(items) || typeof items === "string" ? "full" : "other";
}

function inspectPrefix(payload: Record<string, unknown>) {
	// GenerateContent's hook sees SDK parameters, before the SDK moves generation
	// settings onto the wire. Exclude separate prefix fields and transport options.
	const {
		systemInstruction,
		tools: sdkTools,
		abortSignal: _abortSignal,
		httpOptions: _httpOptions,
		...sdkGenerationConfig
	} = record(payload["config"]) ?? {};
	const system = fingerprint(
		payload["system_instruction"] ?? payload["systemInstruction"] ?? systemInstruction,
	);
	const tools = payload["tools"] ?? sdkTools;
	const generationConfig =
		payload["generation_config"] ??
		payload["generationConfig"] ??
		(Object.keys(sdkGenerationConfig).length === 0 ? undefined : sdkGenerationConfig);
	return {
		systemLen: system.length,
		systemHash: system.hash,
		toolsHash: fingerprint(tools).hash,
		tools,
		generationConfig,
	};
}

function toolCount(api: GoogleApi, tools: unknown): number {
	if (!Array.isArray(tools)) {
		return 0;
	}
	if (api === "google-interactions") {
		return tools.length;
	}
	return tools.reduce((count: number, tool: unknown) => {
		const declarations = record(tool)?.["functionDeclarations"];
		return count + (Array.isArray(declarations) ? declarations.length : 1);
	}, 0);
}

function inspectRequest(api: GoogleApi, value: unknown, fallbackThinking: string | undefined) {
	const payload = record(value) ?? {};
	const { generationConfig, tools, ...prefix } = inspectPrefix(payload);
	const config = record(generationConfig);
	const level = config?.["thinking_level"] ?? record(config?.["thinkingConfig"])?.["thinkingLevel"];
	const thinkingLevel = typeof level === "string" ? level : fallbackThinking;
	return {
		...inspectInput(api, payload),
		...prefix,
		toolCount: toolCount(api, tools),
		genConfigHash: fingerprint(generationConfig).hash,
		thinkingLevel: thinkingLevel === undefined ? null : thinkingLevel.toLowerCase(),
	};
}

const interactionsUsage = (data: Record<string, unknown> | undefined) =>
	record(record(data?.["interaction"])?.["usage"]) ??
	record(data?.["usage"]) ??
	record(record(data?.["metadata"])?.["total_usage"]);

/** Latest usage-bearing event; events without usage leave the sample alone. */
function inspectUsage(api: GoogleApi, value: unknown) {
	const data = record(value);
	const interactions = api === "google-interactions";
	const usage = interactions ? interactionsUsage(data) : record(data?.["usageMetadata"]);
	if (usage === undefined) {
		return;
	}
	const rawTotalCachedTokens = numeric(
		interactions ? usage["total_cached_tokens"] : usage["cachedContentTokenCount"],
	);
	return {
		rawCachedKeyPresent: rawTotalCachedTokens !== null,
		rawTotalInputTokens: numeric(
			interactions ? usage["total_input_tokens"] : usage["promptTokenCount"],
		),
		rawTotalCachedTokens,
	};
}

type RequestSample = ReturnType<typeof inspectRequest>;
type InFlight = {
	api: GoogleApi;
	model: string;
	attemptCount: number;
	httpStatuses: number[];
	request: RequestSample;
};
type StreamSample = {
	api: GoogleApi;
	provider: string;
	model: string;
	usage: NonNullable<ReturnType<typeof inspectUsage>>;
};
type PreviousTurn = {
	provider: string;
	api: GoogleApi;
	model: string;
	ts: number;
	promptTokens: number;
	request: RequestSample | undefined;
};

const missingUsage = {
	rawCachedKeyPresent: false,
	rawTotalInputTokens: null,
	rawTotalCachedTokens: null,
};

function missedTokens(previous: number, prompt: number, cached: number): number {
	if (previous <= 0) {
		return 0;
	}
	const overlapMiss = Math.max(0, Math.min(previous, prompt) - cached);
	if (cached > 0 && prompt - previous < GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS) {
		return Math.max(0, overlapMiss - GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS);
	}
	return overlapMiss;
}

function usageComparison(usage: AssistantMessage["usage"], ts: number, previous?: PreviousTurn) {
	const { input, output, cacheRead, cacheWrite, reasoning = null } = usage;
	const promptTokens = input + cacheRead + cacheWrite;
	const prevPromptTokens = previous?.promptTokens ?? 0;
	return {
		input,
		cacheRead,
		cacheWrite,
		output,
		reasoning,
		promptTokens,
		prevPromptTokens,
		estMissedTokens: missedTokens(prevPromptTokens, promptTokens, cacheRead),
		gapMs: previous === undefined ? null : ts - previous.ts,
	};
}

function hashChanges(request: RequestSample | undefined, previous?: PreviousTurn) {
	const prior = previous?.request;
	if (request === undefined || prior === undefined) {
		return {
			systemHashChanged: false,
			toolsHashChanged: false,
			genConfigHashChanged: false,
		};
	}
	return {
		systemHashChanged: prior.systemHash !== request.systemHash,
		toolsHashChanged: prior.toolsHash !== request.toolsHash,
		genConfigHashChanged: prior.genConfigHash !== request.genConfigHash,
	};
}

function requestRoute(value: unknown, current: { id: string; api: unknown } | undefined) {
	const payload = record(value);
	const model = payload?.["model"];
	if (payload !== undefined && typeof model === "string" && isGeminiTelemetryModel(model)) {
		// The selected model can be virtual. Identify the physical route from its payload.
		if (Array.isArray(payload["contents"])) {
			return { api: "google-generative-ai" as const, model };
		}
		if ("input" in payload) {
			return { api: "google-interactions" as const, model };
		}
	}
	if (current !== undefined && isGoogleApi(current.api) && isGeminiTelemetryModel(current.id)) {
		return { api: current.api, model: current.id };
	}
	return;
}

function matchRequest(sample: InFlight | undefined, api: GoogleApi, model: string) {
	return sample?.api === api && sample.model.split("/").at(-1) === model.split("/").at(-1)
		? sample
		: undefined;
}

function matchPrevious(
	previous: PreviousTurn | undefined,
	provider: string,
	api: GoogleApi,
	model: string,
) {
	return previous?.provider === provider && previous.api === api && previous.model === model
		? previous
		: undefined;
}

function requestObservations(
	sample: InFlight | undefined,
	api: GoogleApi,
	thinkingLevel: string | undefined,
) {
	return {
		attemptCount: sample?.attemptCount ?? 0,
		httpStatuses: sample?.httpStatuses ?? [],
		...(sample?.request ?? inspectRequest(api, undefined, thinkingLevel)),
	};
}

function streamUsage(sample: StreamSample | undefined, message: AssistantMessage) {
	return sample?.api === message.api &&
		sample.provider === message.provider &&
		sample.model === message.model
		? sample.usage
		: missingUsage;
}

async function appendTelemetry(path: string, line: string): Promise<void> {
	try {
		await appendFile(path, line, { mode: 0o600 });
	} catch (error) {
		if (record(error)?.["code"] !== "ENOENT") {
			throw error;
		}
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await appendFile(path, line, { mode: 0o600 });
	}
}

function telemetryPath(ctx: ExtensionContext): string {
	const override = process.env["PI_GEMINI_CACHE_TELEMETRY_PATH"];
	return override === undefined || override === ""
		? join(resolveAgentDir(ctx), "telemetry", "gemini-cache-telemetry.jsonl")
		: override;
}

class TelemetryWrites {
	private pending = 0;
	private tail = Promise.resolve();

	enqueue(ctx: ExtensionContext, row: object): void {
		if (this.pending >= MAX_PENDING_WRITES) {
			return;
		}
		const path = telemetryPath(ctx);
		const line = `${JSON.stringify(row)}\n`;
		this.pending++;
		this.tail = this.tail
			.then(() => appendTelemetry(path, line))
			.catch(() => {
				// Observations never interfere with the session, including on a bad path.
			})
			.finally(() => {
				this.pending--;
			});
	}

	private async drain(): Promise<void> {
		let current: Promise<void>;
		do {
			current = this.tail;
			await current;
		} while (current !== this.tail);
	}

	async flush(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<null>();
		const deadline = setTimeout(() => resolve(null), SHUTDOWN_FLUSH_MS).unref();
		try {
			await Promise.race([this.drain(), promise]);
		} finally {
			clearTimeout(deadline);
		}
	}
}

function geminiCacheTelemetry(pi: ExtensionAPI): void {
	let sessionId: string | undefined;
	let inFlight: InFlight | undefined;
	let stream: StreamSample | undefined;
	let previous: PreviousTurn | undefined;
	const writes = new TelemetryWrites();

	const resetTurn = (): void => {
		inFlight = undefined;
		stream = undefined;
	};
	const resetPrefix = (): void => {
		resetTurn();
		previous = undefined;
	};

	const selectSession = (id: string): void => {
		if (sessionId !== id) {
			sessionId = id;
			resetPrefix();
		}
	};

	pi.on("before_provider_request", (event, ctx) => {
		const route = requestRoute(event.payload, ctx.model);
		if (route === undefined) {
			return;
		}
		selectSession(ctx.sessionManager.getSessionId());
		stream = undefined;
		inFlight = {
			...route,
			attemptCount: (inFlight?.attemptCount ?? 0) + 1,
			httpStatuses: inFlight?.httpStatuses ?? [],
			request: inspectRequest(route.api, event.payload, ctx.thinkingLevel),
		};
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (sessionId === ctx.sessionManager.getSessionId()) {
			inFlight?.httpStatuses.push(event.status);
		}
	});

	// Physical routes include arbitrary gateway and custom provider names. Filter by API and model only.
	pi.on("provider_stream_event", (event, ctx) => {
		const { api, model, provider } = event;
		if (!isGoogleApi(api) || !isGeminiTelemetryModel(model)) {
			return;
		}
		selectSession(ctx.sessionManager.getSessionId());
		const usage = inspectUsage(api, event.data);
		if (usage !== undefined) {
			stream = { api, model, provider, usage };
		}
	});

	pi.on("message_end", (event, ctx) => {
		const { message } = event;
		if (message.role !== "assistant") {
			return;
		}
		const id = ctx.sessionManager.getSessionId();
		selectSession(id);
		const sample = inFlight;
		const rawUsage = streamUsage(stream, message);
		resetTurn();
		const { provider, api, model, stopReason, usage } = message;
		if (!isGoogleApi(api) || !isGeminiTelemetryModel(model)) {
			return;
		}
		const matched = matchRequest(sample, api, model);
		const observations = requestObservations(matched, api, ctx.thinkingLevel);
		const ts = Date.now();
		const prior = matchPrevious(previous, provider, api, model);
		const comparison = usageComparison(usage, ts, prior);
		const row = {
			ts,
			sessionId: id,
			provider,
			api,
			model,
			stopReason,
			...observations,
			...rawUsage,
			...comparison,
			...hashChanges(matched?.request, prior),
			durationMs: timingValue(message.durationMs),
			streamTiming: inspectStreamTiming(record(message)?.["streamTiming"]),
		};
		if (comparison.promptTokens > 0 && stopReason !== "error" && stopReason !== "aborted") {
			previous = {
				provider,
				api,
				model,
				ts,
				promptTokens: comparison.promptTokens,
				request: matched?.request ?? prior?.request,
			};
		}
		writes.enqueue(ctx, row);
	});

	pi.on("turn_end", resetTurn);
	pi.on("session_compact", resetPrefix);
	pi.on("session_tree", resetPrefix);
	// Keep accepting terminal messages while the old instance flushes and Pi tears it down.
	pi.on("session_shutdown", () => {
		stringFingerprints.clear();
		return writes.flush();
	});
}

export default Object.assign(geminiCacheTelemetry, { supportsLiveSteering: true as const });
