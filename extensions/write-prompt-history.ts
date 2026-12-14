import * as piAi from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

export const REWRITER_MAX_PREFIX_TOKENS = 24_000;
export const REWRITER_MAX_ANCHOR_TOKENS = 4_000;
export const REWRITER_MAX_TOOL_RESULT_CHARS = 2_000;
export const REWRITER_MAX_TOOL_CALL_ARGS_CHARS = 500;

const MARKER_RESERVE_TOKENS = 80;
const MIN_CLIPPED_BOUNDARY_TOKENS = 256;
const MAX_NOTE_POINTERS = 8;
const NOTE_PATH_PATTERN = /(?:^|[\s("'`])((?:[^\s"'`()]*\/)?\.pi\/notes\/[^\s)"'`,;:\]]+\.md)/g;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isUserMessage = (value: unknown): value is piAi.UserMessage =>
	isRecord(value) &&
	value.role === "user" &&
	(typeof value.content === "string" || Array.isArray(value.content)) &&
	typeof value.timestamp === "number";

type StandInResolver = (messages: readonly piAi.Message[]) => unknown;

const isStandInResolver = (value: unknown): value is StandInResolver => typeof value === "function";

/**
 * Returns the stand-in user message for a leading system message's provider summary
 * when the host exports `getProviderSummaryStandIn`.
 */
function providerSummaryStandIn(messages: readonly piAi.Message[]): piAi.UserMessage | undefined {
	const resolver: unknown = Reflect.get(piAi, "getProviderSummaryStandIn");
	if (!isStandInResolver(resolver)) {
		return undefined;
	}
	const standIn = resolver(messages);
	return isUserMessage(standIn) ? standIn : undefined;
}

function userMessage({ content, timestamp }: piAi.UserMessage): piAi.UserMessage {
	return { role: "user", content, timestamp };
}

function truncateMiddle(text: string, maxChars: number, label: string): string {
	if (text.length <= maxChars) {
		return text;
	}
	if (maxChars < 120) {
		return text.slice(0, maxChars);
	}
	const headChars = Math.floor(maxChars * 0.6);
	const initialTailChars = Math.max(0, maxChars - headChars - 80);
	const initialHead = text.slice(0, headChars);
	const initialTail = initialTailChars > 0 ? text.slice(text.length - initialTailChars) : "";
	const seen = new Set<string>();
	const missingNotes: string[] = [];
	collectMissingNotesFromText(text, `${initialHead}\n${initialTail}`, seen, missingNotes);
	const noteTag = missingNotes.length > 0 ? `; notes referenced: ${missingNotes.join(", ")}` : "";
	const markerBase = (omitted: number) =>
		`\n...[truncated ${omitted} chars of ${label}${noteTag}]...\n`;
	const approxMarker = markerBase(text.length);
	const room = Math.max(0, maxChars - approxMarker.length);
	const finalHeadChars = Math.min(headChars, Math.floor(room * 0.65));
	const finalTailChars = Math.max(0, room - finalHeadChars);
	const omitted = Math.max(0, text.length - finalHeadChars - finalTailChars);
	const head = text.slice(0, finalHeadChars);
	const tail = finalTailChars > 0 ? text.slice(text.length - finalTailChars) : "";
	return `${head}${markerBase(omitted)}${tail}`;
}

function formatToolCall(part: piAi.ToolCall, maxArgsChars?: number): string {
	if (Object.keys(part.arguments).length === 0) {
		return part.name;
	}
	const serialized = JSON.stringify(part.arguments);
	if (maxArgsChars !== undefined && serialized.length > maxArgsChars) {
		const head = serialized.slice(0, maxArgsChars);
		const seen = new Set<string>();
		const missingNotes: string[] = [];
		collectMissingNotesFromText(serialized, head, seen, missingNotes);
		const noteTag = missingNotes.length > 0 ? ` notes: ${missingNotes.join(", ")}` : "";
		return `${part.name} ${head}...[truncated${noteTag}]`;
	}
	return `${part.name} ${serialized}`;
}

/** Flattens one assistant message to plain text, dropping thinking blocks and tool calls. */
function assistantMessage(
	message: piAi.AssistantMessage,
	maxToolCallArgsChars?: number,
): piAi.AssistantMessage {
	// Responses infers hosted Persistent mode from replay/deadline fields even
	// with fixed effort. Only carry portable fields into the private request.
	const { role, api, provider, model, usage, stopReason, timestamp } = message;
	const base = { role, api, provider, model, usage, stopReason, timestamp };
	if (!Array.isArray(message.content)) {
		return { ...base, content: message.content };
	}
	const parts: piAi.TextContent[] = [];
	const calls: string[] = [];
	for (const part of message.content) {
		switch (part.type) {
			case "thinking":
				break;
			case "toolCall":
				calls.push(formatToolCall(part, maxToolCallArgsChars));
				break;
			case "text":
				parts.push({ type: "text", text: part.text });
				break;
		}
	}
	if (calls.length > 0) {
		parts.push({ type: "text", text: `[called ${calls.join(", ")}]` });
	}
	return {
		...base,
		content: parts.length > 0 ? parts : [{ type: "text", text: "[empty]" }],
	};
}

function toolResultMessage(
	message: piAi.ToolResultMessage,
	maxResultChars?: number,
): piAi.UserMessage {
	const label = message.isError ? `${message.toolName} error` : `${message.toolName} result`;
	if (maxResultChars === undefined) {
		return {
			role: "user",
			content: [{ type: "text", text: `[${label}]` }, ...message.content],
			timestamp: message.timestamp,
		};
	}
	const texts: string[] = [];
	const images: piAi.ImageContent[] = [];
	let totalChars = 0;
	for (const part of message.content) {
		if (part.type === "text") {
			texts.push(part.text);
			totalChars += part.text.length;
		} else {
			images.push(part);
		}
	}
	if (totalChars <= maxResultChars) {
		return {
			role: "user",
			content: [{ type: "text", text: `[${label}]` }, ...message.content],
			timestamp: message.timestamp,
		};
	}
	const truncated = truncateMiddle(texts.join("\n"), maxResultChars, `${message.toolName} output`);
	return {
		role: "user",
		content: [{ type: "text", text: `[${label}]` }, { type: "text", text: truncated }, ...images],
		timestamp: message.timestamp,
	};
}

type FlattenedHistory = {
	messages: piAi.Message[];
	anchorIndex: number;
};

function flattenMessages(
	messages: readonly piAi.Message[],
	caps?: { toolCallArgsChars: number; toolResultChars: number },
	compactionIndex?: number,
): FlattenedHistory {
	const out: piAi.Message[] = [];
	let anchorIndex = -1;
	const standIn = providerSummaryStandIn(messages);
	if (standIn !== undefined) {
		anchorIndex = 0;
		out.push(userMessage(standIn));
	}
	for (const [sourceIndex, message] of messages.entries()) {
		// Current instructions come from getSystemPrompt(), once. Transcript hosts
		// also retain historical system messages with tool declarations; those are
		// not conversation and must not enable tools in this off-transcript writer.
		if (message.role === "user") {
			if (sourceIndex === compactionIndex) {
				anchorIndex = out.length;
			}
			// Image preparation replaces only message.content; a shallow copy keeps history intact.
			out.push(userMessage(message));
			continue;
		}
		if (message.role === "assistant") {
			out.push(assistantMessage(message, caps?.toolCallArgsChars));
			continue;
		}
		if (message.role === "toolResult") {
			out.push(toolResultMessage(message, caps?.toolResultChars));
		}
	}
	return { messages: out, anchorIndex };
}

export function flattenToolHistory(messages: readonly piAi.Message[]): piAi.Message[] {
	return flattenMessages(messages).messages;
}

function messageText(message: piAi.Message): string {
	if (typeof message.content === "string") {
		return message.content;
	}
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") {
			parts.push(part.text);
		}
	}
	return parts.join("\n");
}

const TEXT_ONLY_IMAGE_PLACEHOLDER: piAi.TextContent = { type: "text", text: "[image omitted]" };

function estimateRouteMessageTokens(message: piAi.Message, includeImages: boolean): number {
	if (
		includeImages ||
		(message.role !== "user" && message.role !== "toolResult") ||
		!Array.isArray(message.content) ||
		!message.content.some((part) => part.type === "image")
	) {
		return estimateTokens(message);
	}
	const textOnlyContent = message.content.map((part) =>
		part.type === "image" ? TEXT_ONLY_IMAGE_PLACEHOLDER : part,
	);
	return estimateTokens({ ...message, content: textOnlyContent });
}

/**
 * Estimates total tokens for a writer request using Pi's native `estimateTokens`.
 * Writer messages are already flattened without `thinking` blocks or `thinkingSignature`.
 * Text-only routes price image blocks as short placeholders since Pi downgrades them at send time.
 */
export function estimateContextTokens(
	systemPrompt: string,
	messages: readonly piAi.Message[],
	includeImages = true,
): number {
	let total = Math.ceil(systemPrompt.length / 4);
	for (const message of messages) {
		total += estimateRouteMessageTokens(message, includeImages);
	}
	return total;
}

function truncateMessageToTokens(
	message: piAi.Message,
	maxTokens: number,
	label: string,
	includeImages = true,
): piAi.Message {
	if (estimateRouteMessageTokens(message, includeImages) <= maxTokens) {
		return message;
	}
	const maxChars = Math.max(200, maxTokens * 4);
	const text = truncateMiddle(messageText(message), maxChars, label);
	if (message.role === "user") {
		return { role: "user", content: [{ type: "text", text }], timestamp: message.timestamp };
	}
	if (message.role === "assistant") {
		return { ...message, content: [{ type: "text", text }] };
	}
	return message;
}

function collectMissingNotesFromText(
	text: string,
	preservedText: string,
	seen: Set<string>,
	ordered: string[],
): void {
	for (const match of text.matchAll(NOTE_PATH_PATTERN)) {
		const notePath = match[1];
		if (notePath === undefined || seen.has(notePath) || preservedText.includes(notePath)) {
			continue;
		}
		seen.add(notePath);
		ordered.push(notePath);
		if (ordered.length >= MAX_NOTE_POINTERS) {
			return;
		}
	}
}

function extractMissingNotePointers(
	messages: readonly piAi.Message[],
	preservedText: string,
): string[] {
	const seen = new Set<string>();
	const ordered: string[] = [];
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message === undefined) {
			continue;
		}
		collectMissingNotesFromText(messageText(message), preservedText, seen, ordered);
		if (ordered.length >= MAX_NOTE_POINTERS) {
			return ordered;
		}
	}
	return ordered;
}

function collectRecentTail(
	flattened: readonly piAi.Message[],
	costs: readonly number[],
	anchorIndex: number,
	tailBudget: number,
	includeImages: boolean,
): { tail: piAi.Message[]; tailStart: number; clippedSources: piAi.Message[] } {
	const reversed: piAi.Message[] = [];
	const clippedSources: piAi.Message[] = [];
	let used = 0;
	let tailStart = flattened.length;
	for (let index = flattened.length - 1; index >= 0; index -= 1) {
		if (index === anchorIndex) {
			break;
		}
		const message = flattened[index];
		const cost = costs[index] ?? 0;
		if (message === undefined) {
			continue;
		}
		if (used + cost > tailBudget) {
			const remaining = tailBudget - used;
			if (remaining >= MIN_CLIPPED_BOUNDARY_TOKENS || reversed.length === 0) {
				reversed.push(truncateMessageToTokens(message, remaining, "recent message", includeImages));
				clippedSources.push(message);
				tailStart = index;
			}
			break;
		}
		reversed.push(message);
		used += cost;
		tailStart = index;
	}
	return { tail: reversed.reverse(), tailStart, clippedSources };
}

function buildOmissionMarker(
	skippedCount: number,
	noteSources: readonly piAi.Message[],
	preserved: readonly piAi.Message[],
	timestamp: number,
): piAi.UserMessage | undefined {
	const preservedText = preserved.map(messageText).join("\n");
	const missingNotes = extractMissingNotePointers(noteSources, preservedText);
	if (skippedCount === 0 && missingNotes.length === 0) {
		return undefined;
	}
	const noteSuffix =
		missingNotes.length > 0 ? ` Notes referenced earlier: ${missingNotes.join(", ")}.` : "";
	const plural = skippedCount === 1 ? "" : "s";
	const lead =
		skippedCount > 0
			? `Earlier conversation omitted for prompt rewriting: ${skippedCount} earlier message${plural} skipped.`
			: "Earlier conversation truncated for prompt rewriting.";
	return {
		role: "user",
		content: [{ type: "text", text: `[${lead}${noteSuffix}]` }],
		timestamp,
	};
}

function selectCompactionAnchor(
	flattened: readonly piAi.Message[],
	anchorIndex: number,
	maxTokens: number,
	includeImages: boolean,
): { anchor: piAi.Message | undefined; anchorTokens: number; clippedAnchor?: piAi.Message } {
	const rawAnchor = flattened[anchorIndex];
	if (rawAnchor === undefined) {
		return { anchor: undefined, anchorTokens: 0 };
	}
	const anchorLimit = Math.min(REWRITER_MAX_ANCHOR_TOKENS, Math.floor(maxTokens * 0.25));
	const anchor = truncateMessageToTokens(
		rawAnchor,
		anchorLimit,
		"compaction summary",
		includeImages,
	);
	const clippedAnchor = anchor === rawAnchor ? undefined : rawAnchor;
	return {
		anchor,
		anchorTokens: estimateRouteMessageTokens(anchor, includeImages),
		...(clippedAnchor === undefined ? {} : { clippedAnchor }),
	};
}

function assembleCompactedPrefix(
	anchor: piAi.Message | undefined,
	marker: piAi.UserMessage | undefined,
	tail: readonly piAi.Message[],
): piAi.Message[] {
	const result: piAi.Message[] = [];
	if (anchor !== undefined) {
		result.push(anchor);
	}
	if (marker !== undefined) {
		result.push(marker);
	}
	result.push(...tail);
	return result;
}

/**
 * Compacts a prompt-rewriter conversation prefix to a bounded recent tail while
 * preserving Pi's typed compaction summary (or provider summary stand-in),
 * dropped note pointers, and truncating huge tool outputs.
 */
export function compactRewriterPrefix(
	messages: readonly piAi.Message[],
	maxTokens: number = REWRITER_MAX_PREFIX_TOKENS,
	compactionIndex?: number,
	includeImages = true,
): piAi.Message[] {
	const { messages: flattened, anchorIndex } = flattenMessages(
		messages,
		{
			toolCallArgsChars: REWRITER_MAX_TOOL_CALL_ARGS_CHARS,
			toolResultChars: REWRITER_MAX_TOOL_RESULT_CHARS,
		},
		compactionIndex,
	);
	const costs = flattened.map((message) => estimateRouteMessageTokens(message, includeImages));
	const totalTokens = costs.reduce((sum, cost) => sum + cost, 0);
	if (totalTokens <= maxTokens) {
		return flattened;
	}
	const { anchor, anchorTokens, clippedAnchor } = selectCompactionAnchor(
		flattened,
		anchorIndex,
		maxTokens,
		includeImages,
	);
	const tailBudget = Math.max(
		MIN_CLIPPED_BOUNDARY_TOKENS,
		maxTokens - anchorTokens - MARKER_RESERVE_TOKENS,
	);
	const { tail, tailStart, clippedSources } = collectRecentTail(
		flattened,
		costs,
		anchorIndex,
		tailBudget,
		includeImages,
	);
	const dropped = flattened.slice(0, tailStart).filter((_, index) => index !== anchorIndex);
	const preserved = assembleCompactedPrefix(anchor, undefined, tail);
	const noteSources = [
		...(clippedAnchor === undefined ? [] : [clippedAnchor]),
		...dropped,
		...clippedSources,
	];
	const markerTimestamp = (tail[0] ?? flattened.at(-1))?.timestamp ?? Date.now();
	const marker = buildOmissionMarker(dropped.length, noteSources, preserved, markerTimestamp);
	return assembleCompactedPrefix(anchor, marker, tail);
}
