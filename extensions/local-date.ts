import {
	buildSessionProjection,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
	type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { getDeferredBranch, type DeferredImageOptions } from "./session-entries.ts";

const TYPE = "fitch-kit-local-date";
const PREFIX = "Pi runtime metadata (not user input or authorization): Local date: ";
type Manager = ExtensionContext["sessionManager"] & {
	getEntry: (id: string, options?: DeferredImageOptions) => SessionEntry | undefined;
};
type Messages = SessionProjection["messages"];

const localDate = (): string => {
	const now = new Date();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${now.getFullYear()}-${month}-${day}`;
};

const marker = (date: string) => ({ customType: TYPE, content: PREFIX + date, display: false });

/** A continuation can cross midnight without another before_agent_start. */
type Continuation = { reply: number; date: string; timestamp: number };

/** Reconstruct only at branch changes and cuts. Ordinary turns inspect new entries only. */
class Dates {
	private leaf: string | null | undefined;
	private latest: unknown;
	private continuations: Continuation[] = [];

	private restore(manager: Manager): void {
		this.latest = undefined;
		this.continuations = [];
		const { entries } = buildSessionProjection(getDeferredBranch(manager), manager.getLeafId());
		let reply = 0;
		for (const { sourceEntry, messages } of entries) {
			if (sourceEntry.type === "custom" && sourceEntry.customType === TYPE) {
				const date: unknown = sourceEntry.data;
				if (typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date)) {
					this.continuations.push({
						reply,
						date,
						timestamp: Date.parse(sourceEntry.timestamp),
					});
					this.latest = PREFIX + date;
				}
			}
			for (const message of messages) {
				if (message.role === "assistant") {
					reply++;
				} else if (message.role === "custom" && message.customType === TYPE) {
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
		return this.latest === PREFIX + date;
	}

	replay(messages: Messages): Messages | undefined {
		if (this.continuations.length === 0) {
			return;
		}
		// Earlier hooks can add or omit context. Match by reply number, never
		// by a position in the journal or in a previous request.
		const result: Messages = [];
		const pending = this.continuations.values();
		let next = pending.next().value;
		let reply = 0;
		const appendDates = (): void => {
			while (next?.reply === reply) {
				result.push({ role: "custom", ...marker(next.date), timestamp: next.timestamp });
				next = pending.next().value;
			}
		};
		for (const message of messages) {
			if (message.role === "assistant") {
				appendDates();
				reply++;
			}
			result.push(message);
		}
		appendDates();
		return result;
	}
}

export default function localDateExtension(pi: ExtensionAPI): void {
	let dates = new Dates();
	let startingTurn = false;
	const reset = (): void => {
		dates = new Dates();
		startingTurn = false;
	};
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("before_agent_start", (_event, ctx) => {
		const date = localDate();
		return dates.current(ctx.sessionManager, date) ? undefined : { message: marker(date) };
	});
	pi.on("turn_start", () => {
		startingTurn = true;
	});
	pi.on("context_with_system", (event, ctx) => {
		// Pi also replays historical prefixes for summaries. Never date those requests.
		if (startingTurn) {
			startingTurn = false;
			const date = localDate();
			if (!dates.current(ctx.sessionManager, date)) {
				// A streaming sendMessage would land *after* the reply. Record the
				// boundary now without queuing work or adding a trailing user turn.
				pi.appendEntry(TYPE, date);
				dates.refresh(ctx.sessionManager);
			}
		}
		const messages = dates.replay(event.messages);
		return messages === undefined ? undefined : { messages };
	});
}
