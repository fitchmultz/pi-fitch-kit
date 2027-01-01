import { codingAgent } from "./host.ts";
import { formatLocalDate, formatLocalDateMetadata } from "./local-date-metadata.ts";
import { onReadOnlyContext, type ReadonlyContext } from "./hook-options.ts";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./record.ts";
import type { MessageOrigin } from "./message-origin.ts";
import { getDeferredBranch, type DeferredImageOptions } from "./session-entries.ts";

const TYPE = "fitch-kit-local-date";
const MARKER_ORIGIN: MessageOrigin = { kind: "extension", name: "local-date" };
type Manager = ExtensionContext["sessionManager"] & {
	getEntry: (id: string, options?: DeferredImageOptions) => SessionEntry | undefined;
};
type Messages = ReadonlyContext["messages"];
type DateMarker = {
	customType: typeof TYPE;
	content: string;
	display: false;
	origin: MessageOrigin;
};

const marker = (date: string): DateMarker => ({
	customType: TYPE,
	content: formatLocalDateMetadata(date),
	display: false,
	origin: MARKER_ORIGIN,
});

const isMarker = (
	message: Messages[number],
): message is Extract<Messages[number], { role: "custom" }> =>
	message.role === "custom" && message.customType === TYPE;

/** Use the submitted boundary, not a count of replies another hook may omit. */
const messageKey = (message: Messages[number]): string => {
	let id = "";
	if (message.role === "toolResult") {
		id = message.toolCallId;
	} else if (message.role === "custom") {
		id = message.customType;
	} else if (message.role === "assistant") {
		id = message.responseId ?? "";
	}
	return `${message.role}:${message.timestamp}:${id}`;
};

type Continuation = { date: string; after: string; occurrence: number };

function isContinuation(data: unknown): data is Continuation {
	if (!isRecord(data)) {
		return false;
	}
	const { date, after, occurrence } = data;
	if (
		typeof date !== "string" ||
		!/^\d{4}-\d\d-\d\d$/.test(date) ||
		typeof after !== "string" ||
		typeof occurrence !== "number" ||
		!Number.isSafeInteger(occurrence) ||
		occurrence < 1
	) {
		return false;
	}
	const parsed = new Date(date);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** Reconstruct only at branch changes and cuts. Ordinary turns inspect new entries only. */
class Dates {
	private leaf: string | null | undefined;
	private latest: unknown;
	private readonly continuations = new Map<string, Array<Continuation & { timestamp: number }>>();

	private restore(manager: Manager): void {
		this.latest = undefined;
		this.continuations.clear();
		const { entries } = codingAgent().buildSessionProjection(
			getDeferredBranch(manager),
			manager.getLeafId(),
		);
		for (const { sourceEntry, messages } of entries) {
			if (
				sourceEntry.type === "custom" &&
				sourceEntry.customType === TYPE &&
				isContinuation(sourceEntry.data)
			) {
				const { date, after } = sourceEntry.data;
				const markers = this.continuations.get(after) ?? [];
				markers.push({ ...sourceEntry.data, timestamp: Date.parse(sourceEntry.timestamp) });
				this.continuations.set(after, markers);
				this.latest = formatLocalDateMetadata(date);
			}
			for (const message of messages) {
				if (isMarker(message)) {
					this.latest = message.content;
				}
			}
		}
	}

	refresh(manager: Manager): void {
		const leaf = manager.getLeafId();
		let id = leaf;
		while (id !== this.leaf) {
			const entry =
				this.leaf === undefined || id === null
					? undefined
					: manager.getEntry(id, { images: "defer" });
			if (
				entry === undefined ||
				entry.type === "compaction" ||
				entry.type === "context_edit" ||
				((entry.type === "custom" || entry.type === "custom_message") && entry.customType === TYPE)
			) {
				this.restore(manager);
				break;
			}
			id = entry.parentId;
		}
		this.leaf = leaf;
	}

	current(manager: Manager, date: string): boolean {
		this.refresh(manager);
		return this.latest === formatLocalDateMetadata(date);
	}

	replay(messages: Messages): { latest: unknown; messages: Messages | undefined } {
		if (this.continuations.size === 0) {
			return { latest: this.latest, messages: undefined };
		}
		const seen = new Map<string, number>();
		let latest: unknown;
		let result: Messages[number][] | undefined;
		for (const [index, message] of messages.entries()) {
			if (isMarker(message)) {
				latest = message.content;
			}
			const after = messageKey(message);
			const markers = this.continuations.get(after);
			if (markers === undefined) {
				continue;
			}
			const count = (seen.get(after) ?? 0) + 1;
			seen.set(after, count);
			for (const { date, occurrence, timestamp } of markers) {
				// A route can hide the original anchor, then restore it. Prefer
				// the first visible marker over a same-day replacement.
				if (count !== occurrence || latest === formatLocalDateMetadata(date)) {
					continue;
				}
				latest = formatLocalDateMetadata(date);
				result ??= messages.slice();
				const added = result.length - messages.length;
				const injected: Extract<Messages[number], { role: "custom" }> & {
					origin: MessageOrigin;
				} = { role: "custom", ...marker(date), timestamp };
				result.splice(index + 1 + added, 0, injected);
			}
		}
		return { latest, messages: result };
	}
}

function localDateExtension(pi: ExtensionAPI): void {
	let dates = new Dates();
	let startingTurn = false;
	const reset = (): void => {
		dates = new Dates();
		startingTurn = false;
	};
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("before_agent_start", (_event, ctx) => {
		const date = formatLocalDate();
		return dates.current(ctx.sessionManager, date) ? undefined : { message: marker(date) };
	});
	pi.on("turn_start", () => {
		startingTurn = true;
	});
	onReadOnlyContext(pi, (event, ctx) => {
		// Pi also replays historical prefixes for summaries. Never date those requests.
		const last = startingTurn ? event.messages.at(-1) : undefined;
		startingTurn = false;
		if (last !== undefined) {
			dates.refresh(ctx.sessionManager);
		}
		let replay = dates.replay(event.messages);
		if (last !== undefined) {
			const date = formatLocalDate();
			if (replay.latest !== formatLocalDateMetadata(date)) {
				// A streaming sendMessage would land *after* the reply. Record the
				// boundary now without queuing work or adding a trailing user turn.
				const after = messageKey(last);
				// Native messages can share a timestamp. Count only exact matches
				// so unrelated insertions or omissions cannot move the marker.
				const occurrence = event.messages.filter((message) => messageKey(message) === after).length;
				pi.appendEntry(TYPE, { date, after, occurrence });
				dates.refresh(ctx.sessionManager);
				replay = dates.replay(event.messages);
			}
		}
		return replay.messages === undefined ? undefined : { messages: replay.messages };
	});
}

export default Object.assign(localDateExtension, { supportsLiveSteering: true as const });
