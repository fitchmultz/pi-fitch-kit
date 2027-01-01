import type * as piAi from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { ai } from "./host-ai.ts";
import { isRecord } from "./record.ts";
import { type MessageOrigin, readMessageOrigin, withOrigin } from "./message-origin.ts";
import {
	blockMediaModality,
	type MediaModality,
	type MessageContentBlock,
	NO_OMITTED_MEDIA,
} from "./write-prompt-config.ts";

export const REWRITER_MAX_PREFIX_TOKENS = 24_000;
const REWRITER_MAX_ANCHOR_TOKENS = 4_000;
const REWRITER_MAX_TOOL_RESULT_CHARS = 2_000;
const REWRITER_MAX_TOOL_CALL_ARGS_CHARS = 500;

const MARKER_RESERVE_TOKENS = 200;
const MIN_CLIPPED_BOUNDARY_TOKENS = 256;
const MAX_NOTE_POINTERS = 8;
const MAX_NOTE_MARKER_CHARS = 600;
const NOTE_PATH_PATTERN = /(?:^|[\s("'`])((?:[^\s"'`()]*\/)?\.pi\/notes\/[^\s)"'`,;:\]]+\.md)/g;
const COMPACTION_ORIGIN: MessageOrigin = { kind: "pi", name: "compaction" };
const TOOL_RESULT_ORIGIN: MessageOrigin = { kind: "pi", name: "tool-result" };
export const WRITE_PROMPT_ORIGIN: MessageOrigin = { kind: "extension", name: "write-prompt" };

const isUserMessage = (value: unknown): value is piAi.UserMessage =>
	isRecord(value) &&
	value["role"] === "user" &&
	(typeof value["content"] === "string" || Array.isArray(value["content"])) &&
	typeof value["timestamp"] === "number";

type StandInResolver = (messages: readonly piAi.Message[]) => unknown;

const isStandInResolver = (value: unknown): value is StandInResolver => typeof value === "function";

/**
 * Returns the stand-in user message for a leading system message's provider summary
 * when the host exports `getProviderSummaryStandIn`.
 */
function providerSummaryStandIn(messages: readonly piAi.Message[]): piAi.UserMessage | undefined {
	const host: object = ai();
	if (
		!("getProviderSummaryStandIn" in host) ||
		!isStandInResolver(host.getProviderSummaryStandIn)
	) {
		return undefined;
	}
	const standIn = host.getProviderSummaryStandIn(messages);
	return isUserMessage(standIn) ? standIn : undefined;
}

function userMessage(message: piAi.UserMessage, fallbackOrigin?: MessageOrigin): piAi.UserMessage {
	const { content, timestamp } = message;
	return withOrigin<piAi.UserMessage>(
		{ role: "user", content, timestamp },
		readMessageOrigin(message) ?? fallbackOrigin,
	);
}

function truncateMiddle(text: string, maxChars: number, label: string): string {
	if (text.length <= maxChars) {
		return text;
	}
	if (maxChars < 120) {
		return text.slice(0, maxChars);
	}
	const headChars = Math.floor(maxChars * 0.6);
	const tailChars = Math.max(0, maxChars - headChars - 80);
	const omitted = text.length - headChars - tailChars;
	const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";
	return `${text.slice(0, headChars)}\n...[truncated ${omitted} chars of ${label}]...\n${tail}`;
}

function formatToolCall(part: piAi.ToolCall, maxArgsChars?: number): string {
	if (Object.keys(part.arguments).length === 0) {
		return part.name;
	}
	const serialized = JSON.stringify(part.arguments);
	if (maxArgsChars !== undefined && serialized.length > maxArgsChars) {
		return `${part.name} ${serialized.slice(0, maxArgsChars)}...[truncated]`;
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
		return withOrigin<piAi.UserMessage>(
			{
				role: "user",
				content: [{ type: "text", text: `[${label}]` }, ...message.content],
				timestamp: message.timestamp,
			},
			TOOL_RESULT_ORIGIN,
		);
	}
	const texts: string[] = [];
	let totalChars = 0;
	for (const part of message.content) {
		if (part.type === "text") {
			texts.push(part.text);
			totalChars += part.text.length;
		}
	}
	if (totalChars <= maxResultChars) {
		return withOrigin<piAi.UserMessage>(
			{
				role: "user",
				content: [{ type: "text", text: `[${label}]` }, ...message.content],
				timestamp: message.timestamp,
			},
			TOOL_RESULT_ORIGIN,
		);
	}
	const truncated = truncateMiddle(texts.join("\n"), maxResultChars, `${message.toolName} output`);
	const attachments = message.content.filter((part) => part.type !== "text");
	return withOrigin<piAi.UserMessage>(
		{
			role: "user",
			content: [
				{ type: "text", text: `[${label}]` },
				{ type: "text", text: truncated },
				...attachments,
			],
			timestamp: message.timestamp,
		},
		TOOL_RESULT_ORIGIN,
	);
}

type FlattenedHistory = {
	messages: piAi.Message[];
	summaryIndex: number;
	standIn: piAi.UserMessage | undefined;
};

function flattenMessages(
	messages: readonly piAi.Message[],
	caps?: { toolCallArgsChars: number; toolResultChars: number },
	compactionIndex?: number,
): FlattenedHistory {
	const out: piAi.Message[] = [];
	let summaryIndex = -1;
	const standIn = providerSummaryStandIn(messages);
	if (standIn !== undefined) {
		out.push(userMessage(standIn, COMPACTION_ORIGIN));
	}
	for (const [sourceIndex, message] of messages.entries()) {
		// Current instructions come from getSystemPrompt(), once. Transcript hosts
		// also retain historical system messages with tool declarations; those are
		// not conversation and must not enable tools in this off-transcript writer.
		if (message.role === "user") {
			const isCompactionSummary = sourceIndex === compactionIndex;
			if (isCompactionSummary) {
				summaryIndex = out.length;
			}
			// Image preparation replaces only message.content; a shallow copy keeps history intact.
			out.push(userMessage(message, isCompactionSummary ? COMPACTION_ORIGIN : undefined));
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
	return { messages: out, summaryIndex, standIn };
}

export function flattenToolHistory(
	messages: readonly piAi.Message[],
	compactionIndex?: number,
): piAi.Message[] {
	return flattenMessages(messages, undefined, compactionIndex).messages;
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

const MEDIA_OMISSION_PLACEHOLDERS: Readonly<Record<MediaModality, piAi.TextContent>> = {
	image: { type: "text", text: "[image omitted]" },
	audio: { type: "text", text: "[audio omitted]" },
	video: { type: "text", text: "[video omitted]" },
	document: { type: "text", text: "[document omitted]" },
};

function replaceOmittedMedia(
	content: readonly MessageContentBlock[],
	omitted: ReadonlySet<MediaModality>,
): MessageContentBlock[] | undefined {
	let routeContent: MessageContentBlock[] | undefined;
	for (const [index, part] of content.entries()) {
		const modality = blockMediaModality(part);
		if (modality !== undefined && omitted.has(modality)) {
			routeContent ??= content.slice(0, index);
			routeContent.push(MEDIA_OMISSION_PLACEHOLDERS[modality]);
		} else {
			routeContent?.push(part);
		}
	}
	return routeContent;
}

function estimateRouteMessageTokens(
	message: piAi.Message,
	omitted: ReadonlySet<MediaModality>,
): number {
	if (
		omitted.size === 0 ||
		(message.role !== "user" && message.role !== "toolResult") ||
		!Array.isArray(message.content)
	) {
		return estimateTokens(message);
	}
	const routeContent = replaceOmittedMedia(message.content, omitted);
	return routeContent === undefined
		? estimateTokens(message)
		: estimateTokens({ ...message, content: routeContent });
}

/**
 * Estimates total tokens for a writer request using Pi's native `estimateTokens`.
 * Writer messages are already flattened without `thinking` blocks or `thinkingSignature`.
 * Unsupported media blocks (images, audio, video, documents) are priced as short placeholders
 * since Pi downgrades them at send time.
 */
export function estimateContextTokens(
	systemPrompt: string,
	messages: readonly piAi.Message[],
	omitted: ReadonlySet<MediaModality> = NO_OMITTED_MEDIA,
): number {
	let total = Math.ceil(systemPrompt.length / 4);
	for (const message of messages) {
		total += estimateRouteMessageTokens(message, omitted);
	}
	return total;
}

function truncateMessageToTokens(
	message: piAi.Message,
	maxTokens: number,
	label: string,
	omitted: ReadonlySet<MediaModality>,
): piAi.Message {
	if (estimateRouteMessageTokens(message, omitted) <= maxTokens) {
		return message;
	}
	const maxChars = Math.max(200, maxTokens * 4);
	const text = truncateMiddle(messageText(message), maxChars, label);
	if (message.role === "user") {
		const content: MessageContentBlock[] = [];
		if (text !== "") {
			content.push({ type: "text", text });
		}
		if (Array.isArray(message.content)) {
			for (const part of message.content) {
				const modality = blockMediaModality(part);
				if (modality !== undefined) {
					content.push(MEDIA_OMISSION_PLACEHOLDERS[modality]);
				}
			}
		}
		if (content.length === 0) {
			content.push({ type: "text", text: "[empty]" });
		}
		return withOrigin<piAi.UserMessage>(
			{ role: "user", content, timestamp: message.timestamp },
			readMessageOrigin(message),
		);
	}
	if (message.role === "assistant") {
		return { ...message, content: [{ type: "text", text }] };
	}
	return message;
}

function noteScanText(message: piAi.Message): string {
	if (typeof message.content === "string") {
		return message.content;
	}
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") {
			parts.push(part.text);
		} else if (part.type === "toolCall") {
			parts.push(JSON.stringify(part.arguments));
		}
	}
	return parts.join("\n");
}

function extractExactNotePaths(messages: readonly piAi.Message[]): Set<string> {
	const paths = new Set<string>();
	for (const message of messages) {
		for (const match of noteScanText(message).matchAll(NOTE_PATH_PATTERN)) {
			const notePath = match[1];
			if (notePath !== undefined) {
				paths.add(notePath);
			}
		}
	}
	return paths;
}

function collectMissingNotesFromText(
	text: string,
	seen: Set<string>,
	ordered: string[],
	initialChars: number,
): number {
	let usedChars = initialChars;
	for (const match of text.matchAll(NOTE_PATH_PATTERN)) {
		const notePath = match[1];
		if (notePath === undefined || seen.has(notePath)) {
			continue;
		}
		const addedChars = (ordered.length > 0 ? 2 : 0) + notePath.length;
		if (ordered.length >= MAX_NOTE_POINTERS || usedChars + addedChars > MAX_NOTE_MARKER_CHARS) {
			continue;
		}
		seen.add(notePath);
		ordered.push(notePath);
		usedChars += addedChars;
	}
	return usedChars;
}

function extractMissingNotePointers(
	messages: readonly piAi.Message[],
	preserved: readonly piAi.Message[],
): string[] {
	const seen = extractExactNotePaths(preserved);
	const ordered: string[] = [];
	let usedChars = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message === undefined || message.role === "system") {
			continue;
		}
		usedChars = collectMissingNotesFromText(noteScanText(message), seen, ordered, usedChars);
		if (ordered.length >= MAX_NOTE_POINTERS || usedChars >= MAX_NOTE_MARKER_CHARS) {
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
	omitted: ReadonlySet<MediaModality>,
): { tail: piAi.Message[]; tailStart: number } {
	const reversed: piAi.Message[] = [];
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
				reversed.push(truncateMessageToTokens(message, remaining, "recent message", omitted));
				tailStart = index;
			}
			break;
		}
		reversed.push(message);
		used += cost;
		tailStart = index;
	}
	return { tail: reversed.reverse(), tailStart };
}

function buildOmissionMarker(
	skippedCount: number,
	rawSources: readonly piAi.Message[],
	preserved: readonly piAi.Message[],
	timestamp: number,
): piAi.UserMessage | undefined {
	const missingNotes = extractMissingNotePointers(rawSources, preserved);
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
	return withOrigin<piAi.UserMessage>(
		{
			role: "user",
			content: [{ type: "text", text: `[${lead}${noteSuffix}]` }],
			timestamp,
		},
		WRITE_PROMPT_ORIGIN,
	);
}

function selectCompactionAnchor(
	flattened: readonly piAi.Message[],
	anchorIndex: number,
	maxTokens: number,
	omitted: ReadonlySet<MediaModality>,
): { anchor: piAi.Message | undefined; anchorTokens: number } {
	const rawAnchor = flattened[anchorIndex];
	if (rawAnchor === undefined) {
		return { anchor: undefined, anchorTokens: 0 };
	}
	const anchorLimit = Math.min(REWRITER_MAX_ANCHOR_TOKENS, Math.floor(maxTokens * 0.25));
	const anchor = truncateMessageToTokens(rawAnchor, anchorLimit, "compaction summary", omitted);
	return {
		anchor,
		anchorTokens: estimateRouteMessageTokens(anchor, omitted),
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

function markerTimestampOf(
	primary: readonly piAi.Message[],
	fallback: readonly piAi.Message[],
): number {
	return (primary[0] ?? fallback.at(-1))?.timestamp ?? Date.now();
}

/**
 * Compacts a prompt-rewriter conversation prefix to a bounded recent tail while
 * preserving Pi's typed compaction summary (or provider summary stand-in),
 * deduplicated note pointers, and truncating huge tool outputs.
 */
export function compactRewriterPrefix(
	messages: readonly piAi.Message[],
	maxTokens: number = REWRITER_MAX_PREFIX_TOKENS,
	compactionIndex?: number,
	omitted: ReadonlySet<MediaModality> = NO_OMITTED_MEDIA,
): piAi.Message[] {
	const {
		messages: flattened,
		summaryIndex,
		standIn,
	} = flattenMessages(
		messages,
		{
			toolCallArgsChars: REWRITER_MAX_TOOL_CALL_ARGS_CHARS,
			toolResultChars: REWRITER_MAX_TOOL_RESULT_CHARS,
		},
		compactionIndex,
	);
	const noteSources = standIn === undefined ? messages : [standIn, ...messages];
	const costs = flattened.map((message) => estimateRouteMessageTokens(message, omitted));
	const totalTokens = costs.reduce((sum, cost) => sum + cost, 0);
	if (totalTokens <= maxTokens) {
		const marker = buildOmissionMarker(
			0,
			noteSources,
			flattened,
			markerTimestampOf(flattened, flattened),
		);
		return assembleCompactedPrefix(undefined, marker, flattened);
	}
	// Ordinary compactions stop at the typed summary. Fitch instead puts a
	// stand-in first and the typed summary *after* the kept conversation.
	const anchorIndex = standIn === undefined ? summaryIndex : 0;
	const { anchor, anchorTokens } = selectCompactionAnchor(
		flattened,
		anchorIndex,
		maxTokens,
		omitted,
	);
	// Reserve both summaries independently, scanning only conversation turns.
	const trailing =
		standIn === undefined
			? undefined
			: selectCompactionAnchor(flattened, summaryIndex, maxTokens, omitted);
	if (trailing?.anchor !== undefined) {
		flattened.splice(summaryIndex, 1);
		costs.splice(summaryIndex, 1);
	}
	const tailBudget = Math.max(
		MIN_CLIPPED_BOUNDARY_TOKENS,
		maxTokens - anchorTokens - (trailing?.anchorTokens ?? 0) - MARKER_RESERVE_TOKENS,
	);
	const { tail, tailStart } = collectRecentTail(flattened, costs, anchorIndex, tailBudget, omitted);
	if (trailing?.anchor !== undefined) {
		tail.splice(Math.max(0, summaryIndex - tailStart), 0, trailing.anchor);
	}
	const droppedCount = flattened
		.slice(0, tailStart)
		.filter((_, index) => index !== anchorIndex).length;
	const preserved = assembleCompactedPrefix(anchor, undefined, tail);
	const marker = buildOmissionMarker(
		droppedCount,
		noteSources,
		preserved,
		markerTimestampOf(tail, flattened),
	);
	return assembleCompactedPrefix(anchor, marker, tail);
}
