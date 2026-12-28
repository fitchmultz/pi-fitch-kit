import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Api,
	clampThinkingLevel,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ProjectedSessionEntry,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { errnoCode } from "./errno.ts";
import { codingAgent, resolveAgentDir } from "./host.ts";
import { getDeferredBranch } from "./session-entries.ts";

export const WRITE_PROMPT_FILE = "write-prompt.json";

export type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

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

function readWriterConfig(ctx: ExtensionCommandContext): WriterConfig {
	try {
		return configuredWriter(readFileSync(join(resolveAgentDir(ctx), WRITE_PROMPT_FILE), "utf8"));
	} catch (error) {
		if (errnoCode(error) === "ENOENT") {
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

export const MEDIA_MODALITIES = ["image", "audio", "video", "document"] as const;
export type MediaModality = (typeof MEDIA_MODALITIES)[number];
export const NO_OMITTED_MEDIA: ReadonlySet<MediaModality> = new Set();
export type MessageContentBlock = Extract<UserMessage["content"], readonly unknown[]>[number];

export function blockMediaModality(part: unknown): MediaModality | undefined {
	if (!isRecord(part)) {
		return undefined;
	}
	return MEDIA_MODALITIES.find((candidate) => candidate === part.type);
}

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
	return candidates;
}

/** Explicit overrides have no fallback; otherwise try authenticated defaults, then the session model. */
export function resolveWriterCandidates(
	ctx: ExtensionCommandContext,
	sessionThinking: ThinkingLevel,
): WriterCandidate[] | undefined {
	try {
		const config = readWriterConfig(ctx);
		const requestedThinking = config.thinkingLevel ?? sessionThinking;
		if (config.provider !== undefined || config.model !== undefined) {
			return [{ model: overrideModel(config, ctx), requestedThinking, announce: true }];
		}
		const candidates = defaultCandidates(
			ctx,
			requestedThinking,
			config.thinkingLevel !== undefined,
		);
		if (candidates.length === 0) {
			ctx.ui.notify("No model selected", "error");
			return undefined;
		}
		return candidates;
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

const DISABLED_IMAGE_PLACEHOLDER = "Image reading is disabled.";

type DeferredMediaLocation = { entryId: string; index: number };
type DeferredMediaMap = WeakMap<MessageContentBlock, DeferredMediaLocation>;

export type DeferredPrefixSnapshot = SessionPrefixSnapshot & {
	hydrate: (messages: Message[], omitted: ReadonlySet<MediaModality>) => Message[];
};

const isDisabledImagePlaceholder = (block: MessageContentBlock | undefined): boolean =>
	block?.type === "text" && block.text === DISABLED_IMAGE_PLACEHOLDER;

function replaceBlockedImages(message: Message): Message {
	if (
		(message.role !== "user" && message.role !== "toolResult") ||
		!Array.isArray(message.content)
	) {
		return message;
	}
	const filtered: MessageContentBlock[] = [];
	for (const part of message.content) {
		const next: MessageContentBlock =
			part.type === "image" ? { type: "text", text: DISABLED_IMAGE_PLACEHOLDER } : part;
		if (isDisabledImagePlaceholder(next) && isDisabledImagePlaceholder(filtered.at(-1))) {
			continue;
		}
		filtered.push(next);
	}
	return { ...message, content: filtered };
}

function recordDeferredBlocks(message: Message, ownerId: string, owners: DeferredMediaMap): void {
	if (
		(message.role !== "user" && message.role !== "toolResult") ||
		!Array.isArray(message.content)
	) {
		return;
	}
	for (const [index, part] of message.content.entries()) {
		if (blockMediaModality(part) !== undefined && "data" in part && part.data === "") {
			owners.set(part, { entryId: ownerId, index });
		}
	}
}

function isContentBlock(part: unknown): part is MessageContentBlock {
	return isRecord(part) && (part.type === "text" || blockMediaModality(part) !== undefined);
}

function liveContentBlock(entry: SessionEntry, index: number): MessageContentBlock | undefined {
	let block: unknown;
	if (entry.type === "custom_message") {
		block = Array.isArray(entry.content) ? entry.content[index] : undefined;
	} else if (entry.type === "context_edit") {
		const content = entry.replacement?.content;
		block = Array.isArray(content) ? content[index] : undefined;
	} else if (entry.type === "message") {
		const { message } = entry;
		if (message.role === "user" || message.role === "toolResult" || message.role === "custom") {
			block = Array.isArray(message.content) ? message.content[index] : undefined;
		}
	}
	return isContentBlock(block) ? block : undefined;
}

function hydrateMessage(
	message: Message,
	replacements: ReadonlyMap<MessageContentBlock, MessageContentBlock>,
): Message {
	if (
		(message.role !== "user" && message.role !== "toolResult") ||
		!Array.isArray(message.content)
	) {
		return message;
	}
	const original = message.content;
	const content = original.map((part) => replacements.get(part) ?? part);
	return content.every((part, index) => part === original[index])
		? message
		: { ...message, content };
}

function createMediaHydrator(
	manager: Pick<ExtensionCommandContext["sessionManager"], "getEntry">,
	owners: DeferredMediaMap,
): (messages: Message[], omitted: ReadonlySet<MediaModality>) => Message[] {
	return (messages, omitted) => {
		const replacements = new Map<MessageContentBlock, MessageContentBlock>();
		const loaded = new Map<string, SessionEntry | undefined>();
		for (const message of messages) {
			if (
				(message.role !== "user" && message.role !== "toolResult") ||
				!Array.isArray(message.content)
			) {
				continue;
			}
			for (const block of message.content) {
				const location = owners.get(block);
				const modality = blockMediaModality(block);
				if (location === undefined || modality === undefined || omitted.has(modality)) {
					continue;
				}
				if (!loaded.has(location.entryId)) {
					loaded.set(location.entryId, manager.getEntry(location.entryId));
				}
				const entry = loaded.get(location.entryId);
				const live = entry === undefined ? undefined : liveContentBlock(entry, location.index);
				if (live !== undefined) {
					replacements.set(block, live);
				}
			}
		}
		return replacements.size === 0
			? messages
			: messages.map((message) => hydrateMessage(message, replacements));
	};
}

function projectSessionMessages(
	entries: readonly ProjectedSessionEntry[],
	owners?: DeferredMediaMap,
): SessionPrefixSnapshot {
	const edits = new Map<string, string>();
	for (const { sourceEntry } of entries) {
		if (sourceEntry.type === "context_edit") {
			edits.set(sourceEntry.targetId, sourceEntry.id);
		}
	}
	const messages: Message[] = [];
	let compactionIndex: number | undefined;
	for (const { sourceEntry, messages: rawMessages } of entries) {
		let ownerId = edits.get(sourceEntry.id);
		if (
			ownerId === undefined &&
			(sourceEntry.type === "message" || sourceEntry.type === "custom_message")
		) {
			ownerId = sourceEntry.id;
		}
		for (const rawMessage of rawMessages) {
			for (const item of codingAgent().convertToLlm([rawMessage])) {
				if (rawMessage.role === "compactionSummary") {
					compactionIndex = messages.length;
				}
				messages.push(item);
				if (owners !== undefined && ownerId !== undefined) {
					recordDeferredBlocks(item, ownerId, owners);
				}
			}
		}
	}
	return compactionIndex === undefined ? { messages } : { messages, compactionIndex };
}

/**
 * Snapshots the session prefix from deferred branch entries so bounded rewriters
 * can compact before materializing media for surviving tail entries. Blocked
 * images are replaced with Pi's disabled-image placeholder before streaming.
 */
export function deferredSessionPrefixSnapshot(
	ctx: Pick<ExtensionCommandContext, "sessionManager">,
	blockImages: boolean,
): DeferredPrefixSnapshot {
	const manager = ctx.sessionManager;
	const owners: DeferredMediaMap = new WeakMap();
	const projection = codingAgent().buildSessionProjection(
		getDeferredBranch(manager),
		manager.getLeafId(),
	);
	const snapshot = projectSessionMessages(projection.entries, owners);
	const messages = blockImages ? snapshot.messages.map(replaceBlockedImages) : snapshot.messages;
	return {
		messages,
		...(snapshot.compactionIndex === undefined
			? {}
			: { compactionIndex: snapshot.compactionIndex }),
		hydrate: createMediaHydrator(manager, owners),
	};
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
