import * as piAi from "@earendil-works/pi-ai";

export const REWRITER_MAX_PREFIX_TOKENS = 24_000;
export const REWRITER_MAX_ANCHOR_TOKENS = 4_000;
export const REWRITER_MAX_TOOL_RESULT_CHARS = 2_000;
export const REWRITER_MAX_TOOL_CALL_ARGS_CHARS = 500;

const MESSAGE_OVERHEAD_TOKENS = 4;
const IMAGE_TOKEN_ESTIMATE = 1_600;
const MARKER_RESERVE_TOKENS = 80;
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

function flattenMessages(
	messages: readonly piAi.Message[],
	caps?: { toolCallArgsChars: number; toolResultChars: number },
): piAi.Message[] {
	const out: piAi.Message[] = [];
	const standIn = providerSummaryStandIn(messages);
	if (standIn !== undefined) {
		out.push(userMessage(standIn));
	}
	for (const message of messages) {
		// Current instructions come from getSystemPrompt(), once. Transcript hosts
		// also retain historical system messages with tool declarations; those are
		// not conversation and must not enable tools in this off-transcript writer.
		if (message.role === "user") {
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
	return out;
}

export function flattenToolHistory(messages: readonly piAi.Message[]): piAi.Message[] {
	return flattenMessages(messages);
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

function estimateContentTokens(content: piAi.Message["content"]): number {
	if (typeof content === "string") {
		return Math.ceil(content.length / 4);
	}
	let chars = 0;
	let tokens = 0;
	for (const part of content) {
		switch (part.type) {
			case "text":
				chars += part.text.length;
				break;
			case "image":
				tokens += IMAGE_TOKEN_ESTIMATE;
				break;
			case "thinking":
				chars += part.thinking.length;
				break;
			case "toolCall":
				chars += part.name.length + JSON.stringify(part.arguments).length;
				break;
		}
	}
	return tokens + Math.ceil(chars / 4);
}

export function estimateMessageTokens(message: piAi.Message): number {
	return MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(message.content);
}

export function estimateContextTokens(
	systemPrompt: string,
	messages: readonly piAi.Message[],
): number {
	let total = Math.ceil(systemPrompt.length / 4);
	for (const message of messages) {
		total += estimateMessageTokens(message);
	}
	return total;
}

function isCompactionSummaryMessage(message: piAi.Message): boolean {
	if (message.role !== "user") {
		return false;
	}
	const text = messageText(message);
	return (
		text.startsWith(
			"The conversation history before this point was compacted into the following summary:",
		) ||
		text.startsWith("Summary of the earlier conversation:\n\n") ||
		text === "The earlier conversation was summarized. Its summary is not available to this model."
	);
}

function truncateMessageToTokens(
	message: piAi.Message,
	maxTokens: number,
	label: string,
): piAi.Message {
	if (estimateMessageTokens(message) <= maxTokens) {
		return message;
	}
	const maxChars = Math.max(200, (maxTokens - MESSAGE_OVERHEAD_TOKENS) * 4);
	const text = truncateMiddle(messageText(message), maxChars, label);
	if (message.role === "user") {
		return { role: "user", content: [{ type: "text", text }], timestamp: message.timestamp };
	}
	if (message.role === "assistant") {
		return { ...message, content: [{ type: "text", text }] };
	}
	return message;
}

function collectNotesFromText(text: string, seen: Set<string>, ordered: string[]): void {
	for (const match of text.matchAll(NOTE_PATH_PATTERN)) {
		const notePath = match[1];
		if (notePath === undefined || seen.has(notePath)) {
			continue;
		}
		seen.add(notePath);
		ordered.push(notePath);
		if (ordered.length >= MAX_NOTE_POINTERS) {
			return;
		}
	}
}

function extractNotePointers(messages: readonly piAi.Message[]): string[] {
	const seen = new Set<string>();
	const ordered: string[] = [];
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message === undefined) {
			continue;
		}
		collectNotesFromText(messageText(message), seen, ordered);
		if (ordered.length >= MAX_NOTE_POINTERS) {
			return ordered;
		}
	}
	return ordered;
}

function latestCompactionIndex(messages: readonly piAi.Message[]): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message !== undefined && isCompactionSummaryMessage(message)) {
			return index;
		}
	}
	return -1;
}

function collectRecentTail(
	flattened: readonly piAi.Message[],
	costs: readonly number[],
	anchorIndex: number,
	tailBudget: number,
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
			break;
		}
		reversed.push(message);
		used += cost;
		tailStart = index;
	}
	if (reversed.length === 0) {
		const lastIndex = flattened.length - 1;
		const newest = flattened[lastIndex];
		if (newest !== undefined && lastIndex !== anchorIndex) {
			reversed.push(truncateMessageToTokens(newest, tailBudget, "recent message"));
			tailStart = lastIndex;
		}
	}
	return { tail: reversed.reverse(), tailStart };
}

function buildOmissionMarker(
	dropped: readonly piAi.Message[],
	preserved: readonly piAi.Message[],
	timestamp: number,
): piAi.UserMessage {
	const preservedText = preserved.map(messageText).join("\n");
	const missingNotes = extractNotePointers(dropped).filter(
		(notePath) => !preservedText.includes(notePath),
	);
	const noteSuffix =
		missingNotes.length > 0 ? ` Notes referenced earlier: ${missingNotes.join(", ")}.` : "";
	const plural = dropped.length === 1 ? "" : "s";
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: `[Earlier conversation omitted for prompt rewriting: ${dropped.length} earlier message${plural} skipped.${noteSuffix}]`,
			},
		],
		timestamp,
	};
}

function selectCompactionAnchor(
	flattened: readonly piAi.Message[],
	maxTokens: number,
): { anchorIndex: number; anchor: piAi.Message | undefined; anchorTokens: number } {
	const anchorIndex = latestCompactionIndex(flattened);
	const rawAnchor = flattened[anchorIndex];
	if (rawAnchor === undefined) {
		return { anchorIndex, anchor: undefined, anchorTokens: 0 };
	}
	const anchorLimit = Math.min(REWRITER_MAX_ANCHOR_TOKENS, Math.floor(maxTokens * 0.25));
	const anchor = truncateMessageToTokens(rawAnchor, anchorLimit, "compaction summary");
	return { anchorIndex, anchor, anchorTokens: estimateMessageTokens(anchor) };
}

/**
 * Compacts a prompt-rewriter conversation prefix to a bounded recent tail while
 * preserving the latest compaction summary/note pointers and truncating huge tool outputs.
 */
export function compactRewriterPrefix(
	messages: readonly piAi.Message[],
	maxTokens: number = REWRITER_MAX_PREFIX_TOKENS,
): piAi.Message[] {
	const flattened = flattenMessages(messages, {
		toolCallArgsChars: REWRITER_MAX_TOOL_CALL_ARGS_CHARS,
		toolResultChars: REWRITER_MAX_TOOL_RESULT_CHARS,
	});
	const costs = flattened.map(estimateMessageTokens);
	const totalTokens = costs.reduce((sum, cost) => sum + cost, 0);
	if (totalTokens <= maxTokens) {
		return flattened;
	}
	const { anchorIndex, anchor, anchorTokens } = selectCompactionAnchor(flattened, maxTokens);
	const tailBudget = Math.max(256, maxTokens - anchorTokens - MARKER_RESERVE_TOKENS);
	const { tail, tailStart } = collectRecentTail(flattened, costs, anchorIndex, tailBudget);
	const dropped = flattened.slice(0, tailStart).filter((_, index) => index !== anchorIndex);
	const preserved = anchor === undefined ? tail : [anchor, ...tail];
	if (dropped.length === 0) {
		return preserved;
	}
	const markerTimestamp = (tail[0] ?? flattened.at(-1))?.timestamp ?? Date.now();
	const marker = buildOmissionMarker(dropped, preserved, markerTimestamp);
	return anchor === undefined ? [marker, ...tail] : [anchor, marker, ...tail];
}
