import { formatTime, roleLabel } from "./copy-message-display.ts";
import { type DeferredBranchManager, getDeferredBranch } from "./session-entries.ts";
import { hasVisibleText } from "./visible-text.ts";

export type CopyFormat = "raw" | "metadata";

export interface CopyableMessage {
	id: string;
	role: string;
	timestamp?: string | undefined;
	text: string;
}

/** A persisted session entry inspected field by field; nothing here is trusted to be shaped right. */
interface SessionRecord {
	type?: unknown;
	text?: unknown;
	id?: unknown;
	timestamp?: unknown;
	summary?: unknown;
	content?: unknown;
	display?: unknown;
	message?: unknown;
	firstKeptEntryId?: unknown;
	providerSummary?: unknown;
	systemMessage?: unknown;
	targetId?: unknown;
	replacement?: unknown;
}

interface SessionMessage {
	role?: unknown;
	type?: unknown;
	text?: unknown;
	display?: unknown;
	responseId?: unknown;
	stopReason?: unknown;
	content?: unknown;
	command?: unknown;
	output?: unknown;
	summary?: unknown;
}

export type CopyBranchManager = DeferredBranchManager<unknown>;

function isRecord(value: unknown): value is SessionRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMessage(value: unknown): value is SessionMessage {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter(
			(part): part is { type: string; text: string } =>
				isMessage(part) && part.type === "text" && typeof part.text === "string",
		)
		.map((part) => part.text)
		.join("");
}

function textFromMessage(message: SessionMessage): string {
	switch (message.role) {
		case "bashExecution": {
			const command = stringField(message.command) ?? "";
			const output = stringField(message.output) ?? "";
			return command === "" ? output : `$ ${command}\n${output}`.trimEnd();
		}
		case "branchSummary":
		case "compactionSummary":
			return stringField(message.summary) ?? "";
		default:
			return textFromContent(message.content);
	}
}

function copyableFrom(
	record: SessionRecord,
	role: string,
	text: string,
): CopyableMessage | undefined {
	if (role === "assistant" ? !hasVisibleText(text) : text.trim() === "") {
		return undefined;
	}
	return {
		id: stringField(record.id) ?? "unknown",
		role,
		timestamp: stringField(record.timestamp),
		text,
	};
}

function messageEntry(entry: SessionRecord, message: SessionMessage): CopyableMessage | undefined {
	const role = stringField(message.role) ?? "message";
	if (role === "system" || (role === "custom" && message.display !== true)) {
		return undefined;
	}
	return copyableFrom(entry, role, textFromMessage(message));
}

function entryToCopyableMessage(entry: unknown): CopyableMessage | undefined {
	if (!isRecord(entry)) {
		return undefined;
	}
	if (entry.type === "message" && isMessage(entry.message)) {
		return messageEntry(entry, entry.message);
	}
	if (entry.type === "branch_summary") {
		return copyableFrom(entry, "branchSummary", stringField(entry.summary) ?? "");
	}
	if (entry.type === "compaction") {
		return copyableFrom(entry, "compactionSummary", stringField(entry.summary) ?? "");
	}
	if (entry.type === "custom_message" && entry.display === true) {
		return copyableFrom(entry, "custom", textFromContent(entry.content));
	}
	return undefined;
}

/**
 * Pi persists assistant responses as separate snapshot entries that share a response id. Within one
 * context window the latest snapshot wins, except that a pending snapshot may not replace a settled
 * one that already holds at least as much content.
 */
function responseIdOf(record: SessionRecord): string | undefined {
	if (record.type !== "message" || !isMessage(record.message)) {
		return undefined;
	}
	if (record.message.role !== "assistant") {
		return undefined;
	}
	return stringField(record.message.responseId);
}

function contentLengthOf(record: SessionRecord): number {
	if (!isMessage(record.message) || !Array.isArray(record.message.content)) {
		return 0;
	}
	return record.message.content.length;
}

function stopReasonOf(record: SessionRecord): string | undefined {
	return isMessage(record.message) ? stringField(record.message.stopReason) : undefined;
}

function keepsSnapshot(earlier: SessionRecord, latest: SessionRecord): boolean {
	if (stopReasonOf(latest) !== "pending") {
		return true;
	}
	return stopReasonOf(earlier) === "pending" && contentLengthOf(earlier) <= contentLengthOf(latest);
}

function collectMessages(source: readonly unknown[]): CopyableMessage[] {
	const entries: unknown[] = [];
	const responses = new Map<string, number>();
	for (const entry of source) {
		if (!isRecord(entry)) {
			entries.push(entry);
			continue;
		}
		const responseId = responseIdOf(entry);
		const previous = responseId === undefined ? undefined : responses.get(responseId);
		if (responseId === undefined || previous === undefined) {
			if (responseId !== undefined) {
				responses.set(responseId, entries.length);
			}
			entries.push(entry);
			continue;
		}
		const earlier = entries[previous];
		if (isRecord(earlier) && keepsSnapshot(earlier, entry)) {
			entries[previous] = entry;
		}
	}
	return entries.flatMap((entry) => {
		const message = entryToCopyableMessage(entry);
		return message === undefined ? [] : [message];
	});
}

export function collectCopyableMessages(ctx: {
	sessionManager: CopyBranchManager;
}): CopyableMessage[] {
	return collectMessages(getDeferredBranch(ctx.sessionManager));
}

function isKeptPreCompactionEntry(entry: unknown): boolean {
	if (!isRecord(entry)) {
		return true;
	}
	if (entry.type === "compaction") {
		return false;
	}
	return !(entry.type === "message" && isMessage(entry.message) && entry.message.role === "system");
}

function hasSummaryBlock(entry: unknown): boolean {
	return (
		isRecord(entry) &&
		entry.type === "compaction" &&
		isRecord(entry.providerSummary) &&
		Reflect.get(entry.providerSummary, "block") !== undefined &&
		entry.systemMessage !== undefined
	);
}

function activeContextEntries(branch: readonly unknown[]): unknown[] {
	const compactionIdx = branch.findLastIndex(
		(entry) => isRecord(entry) && entry.type === "compaction",
	);
	if (compactionIdx < 0) {
		return [...branch];
	}
	const compaction = branch[compactionIdx];
	const firstKeptEntryId = isRecord(compaction)
		? stringField(compaction.firstKeptEntryId)
		: undefined;
	const hasProviderSummaryBlock = hasSummaryBlock(compaction);
	const kept: unknown[] = [];
	let foundFirstKept = false;
	for (const entry of branch.slice(0, compactionIdx)) {
		if (isRecord(entry) && firstKeptEntryId !== undefined && entry.id === firstKeptEntryId) {
			foundFirstKept = true;
		}
		if (foundFirstKept && isKeptPreCompactionEntry(entry)) {
			kept.push(entry);
		}
	}
	const after = branch.slice(compactionIdx + 1);
	// Fitch Pi places summary-block compaction entries after kept entries.
	return hasProviderSummaryBlock
		? [...kept, compaction, ...after]
		: [compaction, ...kept, ...after];
}

const EDITABLE_MESSAGE_ROLES = new Set(["user", "assistant", "toolResult", "custom"]);

function applyContextEdit(entry: unknown, edit: SessionRecord | undefined): unknown {
	if (edit === undefined) {
		return entry;
	}
	const { replacement } = edit;
	if (replacement === null) {
		return undefined;
	}
	if (!isRecord(replacement) || !isRecord(entry)) {
		return entry;
	}
	if (entry.type === "message" && isMessage(entry.message)) {
		const role = stringField(entry.message.role);
		if (role === undefined || !EDITABLE_MESSAGE_ROLES.has(role)) {
			return entry;
		}
		return { ...entry, message: { ...entry.message, content: replacement.content } };
	}
	if (entry.type === "custom_message") {
		return { ...entry, content: replacement.content };
	}
	return entry;
}

export function collectProjectedMessages(ctx: {
	sessionManager: CopyBranchManager;
}): CopyableMessage[] {
	// Read only deferred entries so Fitch Pi never materializes archived image blobs for text copies.
	const contextEntries = activeContextEntries(getDeferredBranch(ctx.sessionManager));
	const edits = new Map<string, SessionRecord>();
	for (const entry of contextEntries) {
		if (isRecord(entry) && entry.type === "context_edit" && typeof entry.targetId === "string") {
			edits.set(entry.targetId, entry);
		}
	}
	const projected = contextEntries.flatMap((entry): unknown[] => {
		const id = isRecord(entry) ? stringField(entry.id) : undefined;
		const resolved = applyContextEdit(entry, id === undefined ? undefined : edits.get(id));
		return resolved === undefined ? [] : [resolved];
	});
	return collectMessages(projected);
}

export type MostRecentUserMessageResult =
	| { kind: "message"; message: CopyableMessage }
	| { kind: "no-user-message" }
	| { kind: "no-text" };

export function getMostRecentUserMessage(ctx: {
	sessionManager: CopyBranchManager;
}): MostRecentUserMessageResult {
	const branch = getDeferredBranch(ctx.sessionManager);
	let sawUserMessage = false;

	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!isRecord(entry) || entry.type !== "message" || !isMessage(entry.message)) {
			continue;
		}
		const message = entry.message;
		if (message.role !== "user") {
			continue;
		}
		sawUserMessage = true;
		const copyable = copyableFrom(entry, "user", textFromMessage(message));
		if (copyable !== undefined) {
			return { kind: "message", message: copyable };
		}
	}

	return sawUserMessage ? { kind: "no-text" } : { kind: "no-user-message" };
}

export interface MessageVisibility {
	showUser: boolean;
	showAssistant: boolean;
	showTools: boolean;
	showOther: boolean;
}

export const DEFAULT_MESSAGE_VISIBILITY: Readonly<MessageVisibility> = {
	showUser: true,
	showAssistant: true,
	showTools: false,
	showOther: false,
};

export const ALL_MESSAGE_VISIBILITY: Readonly<MessageVisibility> = {
	showUser: true,
	showAssistant: true,
	showTools: true,
	showOther: true,
};

export function messageBucket(message: CopyableMessage): keyof MessageVisibility | undefined {
	switch (message.role) {
		case "system":
			return undefined;
		case "user":
			return "showUser";
		case "assistant":
			return "showAssistant";
		case "toolResult":
		case "bashExecution":
			return "showTools";
		default:
			return "showOther";
	}
}

function isVisibleMessage(message: CopyableMessage, visibility: MessageVisibility): boolean {
	const bucket = messageBucket(message);
	return bucket !== undefined && visibility[bucket];
}

function messageSearchText(message: CopyableMessage): string {
	return [roleLabel(message.role), message.text].join(" ").toLowerCase();
}

function messageMatchesSearch(message: CopyableMessage, search: string): boolean {
	const terms = search
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter((term) => term !== "");
	if (terms.length === 0) {
		return true;
	}
	const haystack = messageSearchText(message);
	const time = formatTime(message.timestamp).toLowerCase();
	return terms.every((term) => {
		if (term.startsWith("time:")) {
			return time.includes(term.slice("time:".length));
		}
		return haystack.includes(term);
	});
}

export function filteredMessages(
	messages: CopyableMessage[],
	visibility: MessageVisibility,
	search = "",
): CopyableMessage[] {
	return messages.filter(
		(message) =>
			isVisibleMessage(message, visibility) &&
			(search === "" || messageMatchesSearch(message, search)),
	);
}

export function latestCopyableMessage(
	messages: CopyableMessage[],
	includeAll: boolean,
): CopyableMessage | undefined {
	const visibility = includeAll ? ALL_MESSAGE_VISIBILITY : DEFAULT_MESSAGE_VISIBILITY;
	return messages.findLast((message) => isVisibleMessage(message, visibility));
}

export function messageByNumber(
	messages: CopyableMessage[],
	number: number,
	includeAll: boolean,
): CopyableMessage | undefined {
	if (!Number.isInteger(number) || number < 1) {
		return undefined;
	}
	return filteredMessages(
		messages,
		includeAll ? ALL_MESSAGE_VISIBILITY : DEFAULT_MESSAGE_VISIBILITY,
	)[number - 1];
}

export function formatMessageForCopy(message: CopyableMessage, format: CopyFormat): string {
	if (format === "raw") {
		return message.text;
	}
	const time = formatTime(message.timestamp);
	const label = roleLabel(message.role);
	return time === "" ? `${label}: ${message.text}` : `${label} at ${time}: ${message.text}`;
}
