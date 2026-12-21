import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Api, clampThinkingLevel, type Message, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { codingAgent, getAgentDir } from "./host.ts";
import { getDeferredBranch } from "./session-entries.ts";

export const WRITE_PROMPT_FILE = "write-prompt.json";

export type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
const DEFAULT_WRITERS = [
	{ provider: "google", id: "gemini-4-neon" },
	{ provider: "anthropic", id: "claude-opus-5-5" },
] as const;

type WriterConfig = {
	provider?: string | undefined;
	model?: string | undefined;
	thinkingLevel?: ThinkingLevel | undefined;
};

/** First defined value, for provider/model fallback chains. */
const firstDefined = (values: readonly (string | undefined)[]): string | undefined =>
	values.find((value) => value !== undefined);

export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
	const trimmed = ref.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) {
		return undefined;
	}
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

/** Reads one field's value, undefined when absent. */
const readField = (fields: object, key: "provider" | "model" | "thinkingLevel"): unknown => {
	if (key === "provider" && "provider" in fields) {
		return fields.provider;
	}
	if (key === "model" && "model" in fields) {
		return fields.model;
	}
	if (key === "thinkingLevel" && "thinkingLevel" in fields) {
		return fields.thinkingLevel;
	}
	return undefined;
};

/** Reads one optional non-empty string field, or undefined when absent. */
const stringField = (fields: object, key: "provider" | "model"): string | undefined => {
	const text = readField(fields, key);
	if (text === undefined) {
		return undefined;
	}
	if (typeof text !== "string" || text.trim() === "") {
		throw new Error(`${key} must be a non-empty string`);
	}
	return text.trim();
};

/** Reads the optional thinkingLevel field, or undefined when absent. */
const thinkingField = (fields: object): ThinkingLevel | undefined => {
	if (!("thinkingLevel" in fields)) {
		return undefined;
	}
	const level = THINKING_LEVELS.find((candidate) => candidate === fields.thinkingLevel);
	if (level === undefined) {
		throw new Error(`thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}`);
	}
	return level;
};

/** Rejects unknown fields so typos surface instead of silently overriding nothing. */
const allowOnlyFields = (value: object, allowed: readonly string[]): void => {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) {
			throw new Error(`Unknown field: ${key}`);
		}
	}
};

function configuredWriter(raw: string): WriterConfig {
	const value: unknown = JSON.parse(raw);
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected an object with optional provider, model, and thinkingLevel fields");
	}
	allowOnlyFields(value, ["provider", "model", "thinkingLevel"]);
	return {
		provider: stringField(value, "provider"),
		model: stringField(value, "model"),
		thinkingLevel: thinkingField(value),
	};
}

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string";

function readWriterConfig(): WriterConfig {
	try {
		return configuredWriter(readFileSync(join(getAgentDir(), WRITE_PROMPT_FILE), "utf8"));
	} catch (error) {
		if (isErrnoException(error) && error.code === "ENOENT") {
			return {};
		}
		throw error;
	}
}

export type WriterCandidate = {
	model: Model<Api>;
	requestedThinking: ThinkingLevel;
	announce: boolean;
};

/** Recognizes the session's registry model; the command context types it as Model<any>. */
const isRegistryModel = (value: unknown): value is Model<Api> =>
	typeof value === "object" && value !== null && "provider" in value && "id" in value;

/** The provider/id a config override names, legacy "provider/id" model refs included. */
function overrideTarget(
	config: WriterConfig,
	ctx: ExtensionCommandContext,
): { provider: string; id: string } {
	const ref = config.provider === undefined ? parseModelRef(config.model ?? "") : undefined;
	const provider = firstDefined([config.provider, ref?.provider, ctx.model?.provider]);
	const id = firstDefined([ref?.id, config.model, ctx.model?.id]);
	if (provider === undefined || id === undefined) {
		throw new Error("Set both provider and model when no session model is selected");
	}
	return { provider, id };
}

export type MediaModality = "image" | "audio" | "video" | "document";

export const MEDIA_MODALITIES: readonly MediaModality[] = ["image", "audio", "video", "document"];
const NO_OMITTED_MEDIA: ReadonlySet<MediaModality> = new Set();

/** Determines which media modalities Pi omits for a model's declared `input` list. */
export function omittedMediaModalities(input: unknown): ReadonlySet<MediaModality> {
	if (!Array.isArray(input)) {
		return NO_OMITTED_MEDIA;
	}
	const omitted = new Set<MediaModality>();
	for (const modality of MEDIA_MODALITIES) {
		if (!input.includes(modality)) {
			omitted.add(modality);
		}
	}
	return omitted.size === 0 ? NO_OMITTED_MEDIA : omitted;
}

function overrideModel(config: WriterConfig, ctx: ExtensionCommandContext): Model<Api> {
	const { provider, id } = overrideTarget(config, ctx);
	const available = ctx.modelRegistry
		.getAvailable()
		.find((model) => model.provider === provider && model.id === id);
	if (available !== undefined) {
		return available;
	}
	const model = ctx.modelRegistry.find(provider, id);
	if (model === undefined) {
		throw new Error(`Unknown model: ${provider}/${id}`);
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		throw new Error(`No auth for ${model.provider}/${model.id}; configure it with /login`);
	}
	throw new Error(`Model unavailable: ${model.provider}/${model.id}`);
}

function defaultCandidates(
	ctx: ExtensionCommandContext,
	requestedThinking: ThinkingLevel,
	announceSession: boolean,
): WriterCandidate[] {
	const available = ctx.modelRegistry.getAvailable();
	const candidates: WriterCandidate[] = [];
	for (const { provider, id } of DEFAULT_WRITERS) {
		const model = available.find((entry) => entry.provider === provider && entry.id === id);
		if (model !== undefined) {
			candidates.push({ model, requestedThinking: "high", announce: false });
		}
	}
	if (isRegistryModel(ctx.model)) {
		const sessionModel = ctx.model;
		const sessionLevel = clampThinkingLevel(sessionModel, requestedThinking);
		const alreadyIncluded = candidates.some(
			(candidate) =>
				candidate.model.provider === sessionModel.provider &&
				candidate.model.id === sessionModel.id &&
				clampThinkingLevel(candidate.model, candidate.requestedThinking) === sessionLevel,
		);
		if (!alreadyIncluded) {
			candidates.push({ model: sessionModel, requestedThinking, announce: announceSession });
		}
	}
	if (candidates.length === 0) {
		throw new Error("No model selected");
	}
	return candidates;
}

/** Explicit overrides have no fallback; otherwise try authenticated defaults, then the session model. */
export function resolveWriterCandidates(
	ctx: ExtensionCommandContext,
	sessionThinking: ThinkingLevel,
): WriterCandidate[] | undefined {
	try {
		const config = readWriterConfig();
		const requestedThinking = config.thinkingLevel ?? sessionThinking;
		if (config.provider !== undefined || config.model !== undefined) {
			return [{ model: overrideModel(config, ctx), requestedThinking, announce: true }];
		}
		return defaultCandidates(ctx, requestedThinking, config.thinkingLevel !== undefined);
	} catch (error) {
		ctx.ui.notify(
			`${WRITE_PROMPT_FILE}: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
		return undefined;
	}
}

/** Uses strictly the active session model and thinking level, bypassing writer defaults and overrides. */
export function resolveSessionWriterCandidate(
	ctx: ExtensionCommandContext,
	sessionThinking: ThinkingLevel,
): WriterCandidate[] | undefined {
	if (!isRegistryModel(ctx.model)) {
		ctx.ui.notify("No model selected", "error");
		return undefined;
	}
	return [{ model: ctx.model, requestedThinking: sessionThinking, announce: false }];
}

/** The saved draft entry for one rewrite command, newest first. */
export function savedDraft(
	ctx: ExtensionCommandContext,
	customType: string,
): { source: string; draft: string } | undefined {
	for (const entry of getDeferredBranch(ctx.sessionManager).toReversed()) {
		if (entry.type !== "custom" || entry.customType !== customType) {
			continue;
		}
		const data: unknown = entry.data;
		if (
			typeof data === "object" &&
			data !== null &&
			"source" in data &&
			"draft" in data &&
			typeof data.source === "string" &&
			typeof data.draft === "string"
		) {
			return { source: data.source, draft: data.draft };
		}
	}
	return undefined;
}

export type SessionPrefixSnapshot = {
	messages: Message[];
	/** Index in `messages` of Pi's typed `compactionSummary` entry, when present. */
	compactionIndex?: number;
};

export function sessionPrefixSnapshot(
	ctx: Pick<ExtensionCommandContext, "sessionManager">,
	includeImages = true,
): SessionPrefixSnapshot {
	const manager = ctx.sessionManager;
	const raw = includeImages
		? manager.buildSessionProjection().messages
		: codingAgent().buildSessionContext(getDeferredBranch(manager), manager.getLeafId()).messages;
	// Pi's provider conversion handles images on text-only routes, including
	// preserving a placeholder for a user message that contained only an image.
	// Track Pi's typed compactionSummary entry before convertToLlm turns it into user text.
	const messages: Message[] = [];
	let compactionIndex: number | undefined;
	for (const entry of raw) {
		const converted = codingAgent().convertToLlm([entry]);
		for (const item of converted) {
			if (entry.role === "compactionSummary") {
				compactionIndex = messages.length;
			}
			messages.push(item);
		}
	}
	return compactionIndex === undefined ? { messages } : { messages, compactionIndex };
}

export function sessionPrefix(
	ctx: Pick<ExtensionCommandContext, "sessionManager">,
	includeImages = true,
): Message[] {
	return sessionPrefixSnapshot(ctx, includeImages).messages;
}

// One provider session per Pi session keeps prompt-cache affinity and accounting
// across writer commands. A custom session ID can name unrelated sessions in other
// projects or in-memory runs, so hash it with the persisted header's cwd and
// creation time: resume and cwd overrides keep the result, new and forked sessions
// change it. Hashing keeps writer traffic out of the main agent's provider session,
// and the fixed-length UUID survives native 64-character cache-key clamping.
export function writerSessionId(ctx: ExtensionCommandContext): string {
	const header = ctx.sessionManager.getHeader();
	const session = JSON.stringify([
		"fitch-kit.writer",
		ctx.sessionManager.getSessionId(),
		header?.cwd,
		header?.timestamp,
	]);
	const bytes = hash("sha256", session, "buffer");
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex", 0, 16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
