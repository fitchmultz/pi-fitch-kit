import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { tui } from "../host.ts";
import { HUMAN_ORIGIN, type MessageOrigin } from "../message-origin.ts";
import { isRecord } from "../record.ts";
import { getDeferredBranch, getDeferredEntry } from "../session-entries.ts";
import { deferredBranchForEvent } from "./branch-cache.ts";
import type { QuestionDraft } from "./form-answers.ts";
import { formatAnswer } from "./normalize.ts";
import type { QuestionObserver } from "./question-observer.ts";
import { exactText } from "./text.ts";
import type {
	AskQuestionDetails,
	NormalizedQuestion,
	QuestionResult,
	QuestionTimeout,
} from "./types.ts";
import { isStringArray, validId } from "./validate.ts";

const PENDING = "fitch-kit-pending-question";
const REPLY = "fitch-kit-question-reply";
const DISMISSAL = "fitch-kit-question-dismissal";
type Pending = { sessionId: string; id: string; questions: NormalizedQuestion[] };
type PendingQuestions = {
	queue: (ctx: ExtensionContext, questions: NormalizedQuestion[]) => string;
	dismiss: (ctx: ExtensionContext, id: string) => "dismissed" | "sending" | "missing";
	setBlocking: (ctx: ExtensionContext, value: boolean) => void;
};

function isPending(data: unknown): data is Pending {
	return (
		isRecord(data) &&
		typeof data["sessionId"] === "string" &&
		validId(data["id"]) &&
		Array.isArray(data["questions"]) &&
		data["questions"].length > 0 &&
		data["questions"].every(
			(item: unknown) =>
				isRecord(item) &&
				typeof item["id"] === "string" &&
				typeof item["question"] === "string" &&
				isStringArray(item["options"]) &&
				typeof item["multiSelect"] === "boolean",
		)
	);
}

function isReply(entry: { customType: string; details?: unknown }): entry is {
	customType: typeof REPLY;
	details: { id: string };
} {
	return entry.customType === REPLY && isRecord(entry.details) && validId(entry.details["id"]);
}

type ContextEditEntry = Extract<SessionEntry, { type: "context_edit" }>;

function latestContextEdits(
	entries: readonly SessionEntry[],
): Map<string, ContextEditEntry> | undefined {
	let edits: Map<string, ContextEditEntry> | undefined;
	for (const entry of entries) {
		if (entry.type === "context_edit") {
			edits ??= new Map();
			edits.set(entry.targetId, entry);
		}
	}
	return edits;
}

function applyPendingEntry(
	pending: Map<string, Pending>,
	entry: SessionEntry,
	sessionId: string,
): void {
	if (entry.type === "custom") {
		if (
			entry.customType === PENDING &&
			isPending(entry.data) &&
			entry.data.sessionId === sessionId
		) {
			pending.set(entry.data.id, entry.data);
		} else if (entry.customType === DISMISSAL && validId(entry.data)) {
			pending.delete(entry.data);
		}
	} else if (entry.type === "custom_message" && isReply(entry)) {
		pending.delete(entry.details.id);
	}
}

function affectsPending(entry: SessionEntry): boolean {
	if (entry.type === "context_edit") {
		return true;
	}
	if (entry.type === "custom") {
		return entry.customType === PENDING || entry.customType === DISMISSAL;
	}
	return entry.type === "custom_message" && isReply(entry);
}

function pendingOnBranch(
	ctx: ExtensionContext,
	entries: readonly SessionEntry[],
): Map<string, Pending> {
	const edits = latestContextEdits(entries);
	const pending = new Map<string, Pending>();
	const sessionId = ctx.sessionManager.getSessionId();
	for (const entry of entries) {
		if (edits?.get(entry.id)?.replacement !== null) {
			applyPendingEntry(pending, entry, sessionId);
		}
	}
	return pending;
}

function responseText(request: Pending, result: QuestionResult): string {
	if (result.cancelled) {
		return `User cancelled the pending question. No answer or approval: ${request.questions.map((q) => q.question).join("\n")}`;
	}
	return `User answered the pending question:\n${result.answers.map((answer) => `${answer.question}\n${formatAnswer(answer)}`).join("\n")}`;
}

function isFunctionKey(key: string): key is Extract<KeyId, `f${number}`> {
	return /^f(?:[1-9]|1[0-2])$/.test(key);
}

const noTimeout: QuestionTimeout = { deadline: 0, active: false, stop: () => false };

/** Only a delivered reply or an explicit dismissal closes a request in the journal. */
export function registerPendingQuestions(
	pi: ExtensionAPI,
	observer: QuestionObserver,
): PendingQuestions {
	let pending = new Map<string, Pending>();
	let syncedLeafId: string | null = null;
	const drafts = new Map<string, QuestionDraft>();
	let active: { id: string; controller: AbortController } | undefined;
	let blocking = false;
	let sending: string | undefined;
	const key = process.env["PI_ANSWER_KEY"]?.toLowerCase() ?? "f8";
	const shortcut = isFunctionKey(key) ? key : undefined;
	const available = () => !active && !blocking && sending === undefined;

	function refresh(ctx: ExtensionContext): void {
		if (!ctx.hasUI) {
			return;
		}
		const request = pending.values().next().value;
		if (!request || !available()) {
			ctx.ui.setWidget(PENDING, undefined);
			return;
		}
		const { replaceControlCharacters, truncateToWidth, visibleWidth } = tui();
		const question = replaceControlCharacters(
			request.questions[0]?.question.replace(/\s+/g, " ") ?? "",
		);
		const label = shortcut === "f8" ? "Pending question" : "Question";
		const hint = ctx.mode === "tui" && shortcut !== undefined ? ` · ${shortcut.toUpperCase()}` : "";
		const line = `${label} · /answer${hint} · ${question}`;
		if (ctx.mode !== "tui") {
			ctx.ui.setWidget(PENDING, [line]);
			return;
		}
		ctx.ui.setWidget(PENDING, (_tui, theme) => {
			let end = 0;
			return {
				invalidate() {
					// Width and hit area are computed together on every render.
				},
				render(width) {
					const text = truncateToWidth(
						width < 28 && shortcut === "f8" ? "Pending · /answer" : line,
						width,
						"…",
					);
					end = visibleWidth(text);
					return [theme.fg("accent", text)];
				},
				handleMouse(event) {
					if (event.type !== "click" || event.button !== "left" || event.x >= end) {
						return;
					}
					answer(ctx).catch((error: unknown) => ctx.ui.notify(String(error), "error"));
					return { handled: true };
				},
			};
		});
	}

	function syncPendingEdits(ctx: ExtensionContext): boolean {
		if (!ctx.hasUI) {
			return false;
		}
		const manager = ctx.sessionManager;
		const leaf = manager.getLeafId();
		if (leaf === syncedLeafId) {
			return false;
		}
		let id = leaf;
		while (id !== null && id !== syncedLeafId) {
			const entry = getDeferredEntry(manager, id);
			if (!entry || affectsPending(entry)) {
				break;
			}
			id = entry.parentId;
		}
		const caughtUp = id === syncedLeafId;
		syncedLeafId = leaf;
		if (caughtUp) {
			return false;
		}
		pending = pendingOnBranch(ctx, getDeferredBranch(manager));
		return true;
	}

	function reconcile(ctx: ExtensionContext): void {
		if (sending === undefined && syncPendingEdits(ctx)) {
			if (active !== undefined && !pending.has(active.id)) {
				active.controller.abort();
			}
			for (const id of drafts.keys()) {
				if (!pending.has(id)) {
					drafts.delete(id);
				}
			}
			refresh(ctx);
		}
	}

	async function answer(ctx: ExtensionContext): Promise<void> {
		reconcile(ctx);
		const request = pending.values().next().value;
		if (!request || !ctx.hasUI || !available()) {
			return;
		}
		const controller = new AbortController();
		const form = { id: request.id, controller };
		active = form;
		refresh(ctx);
		try {
			const { questions } = request;
			const draft = drafts.get(request.id);
			const saveDraft = (next: QuestionDraft): void => {
				drafts.set(request.id, next);
			};
			const result =
				ctx.mode === "tui"
					? await (
							await import("./ask-keyboard.ts")
						).askWithKeyboard({
							questions,
							ui: ctx.ui,
							pi,
							observer,
							presentation: {
								mode: "steer",
								draft,
								saveDraft,
								isIdle: () => ctx.isIdle(),
								laterKey: shortcut,
								later: () => controller.abort(),
							},
							timeout: noTimeout,
							signal: controller.signal,
						})
					: await (
							await import("./ask-dialogs.ts")
						).askWithDialogs(questions, ctx.ui, noTimeout, controller.signal, false, {
							draft,
							saveDraft,
						});
			if (
				controller.signal.aborted ||
				request.sessionId !== ctx.sessionManager.getSessionId() ||
				!pendingOnBranch(ctx, getDeferredBranch(ctx.sessionManager)).has(request.id)
			) {
				return;
			}
			sending = request.id;
			try {
				const origin: MessageOrigin =
					!result.cancelled && result.answers.length > 0
						? HUMAN_ORIGIN
						: { kind: "extension", name: "ask-question" };
				const reply = {
					customType: REPLY,
					content: responseText(request, result),
					display: true,
					origin,
					details: {
						id: request.id,
						questions,
						answers: result.answers,
						cancelled: result.cancelled,
						timedOut: false,
					},
				};
				pi.sendMessage<AskQuestionDetails & { id: string; pending?: false }>(reply, {
					deliverAs: "steer",
					triggerTurn: true,
				});
			} catch (error) {
				sending = undefined;
				throw error;
			}
		} finally {
			if (active === form) {
				active = undefined;
				refresh(ctx);
			}
		}
	}

	function reset(ctx: ExtensionContext, restore: boolean, event?: object): void {
		active?.controller.abort();
		drafts.clear();
		active = undefined;
		sending = undefined;
		blocking = false;
		if (restore && ctx.hasUI) {
			const entries =
				event === undefined
					? getDeferredBranch(ctx.sessionManager)
					: deferredBranchForEvent(event, ctx);
			pending = pendingOnBranch(ctx, entries);
			syncedLeafId = ctx.sessionManager.getLeafId();
		} else {
			pending = new Map<string, Pending>();
			syncedLeafId = null;
		}
		refresh(ctx);
	}
	pi.on("session_start", (event, ctx) => reset(ctx, true, event));
	pi.on("session_tree", (event, ctx) => reset(ctx, true, event));
	pi.on("session_shutdown", (_event, ctx) => reset(ctx, false));
	pi.registerMessageRenderer(REPLY, (message) => {
		if (typeof message.content !== "string") {
			return;
		}
		return exactText(message.content.split("\n").map(tui().replaceControlCharacters).join("\n"));
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "custom" && isReply(message)) {
			pending.delete(message.details.id);
			drafts.delete(message.details.id);
			if (sending === message.details.id) {
				sending = undefined;
			}
			refresh(ctx);
		}
	});
	pi.on("agent_settled", ({ aborted }, ctx) => {
		// An interrupted steer can disappear without a message_end. Unrelated queued
		// prompts aren't evidence that our reply survived an abort.
		if (sending !== undefined && (aborted || !ctx.hasPendingMessages())) {
			sending = undefined;
			pending = pendingOnBranch(ctx, getDeferredBranch(ctx.sessionManager));
			syncedLeafId = ctx.sessionManager.getLeafId();
			refresh(ctx);
		} else {
			reconcile(ctx);
		}
	});
	pi.registerCommand("answer", {
		description: "Answer the oldest pending question",
		handler: async (args, ctx) => {
			reconcile(ctx);
			if (args.trim() !== "") {
				ctx.ui.notify("Usage: /answer", "warning");
			} else if (pending.size === 0) {
				ctx.ui.notify("No pending question.", "info");
			} else if (sending !== undefined) {
				ctx.ui.notify("The previous answer is waiting for delivery.", "info");
			} else if (!available()) {
				ctx.ui.notify("Finish the current question first.", "info");
			} else {
				await answer(ctx);
			}
		},
	});
	if (shortcut !== undefined) {
		pi.registerShortcut(shortcut, { description: "Answer a pending question", handler: answer });
	}

	return {
		queue(ctx: ExtensionContext, questions: NormalizedQuestion[]): string {
			const request = { id: randomUUID(), sessionId: ctx.sessionManager.getSessionId(), questions };
			pi.appendEntry(PENDING, request);
			pending.set(request.id, request);
			refresh(ctx);
			return request.id;
		},
		dismiss(ctx, id) {
			if (sending === id) {
				return "sending";
			}
			reconcile(ctx);
			if (!pending.has(id)) {
				return "missing";
			}
			pi.appendEntry(DISMISSAL, id);
			pending.delete(id);
			if (active?.id === id) {
				active.controller.abort();
				active = undefined;
			}
			// Aborting the keyboard form synchronously saves its draft.
			drafts.delete(id);
			refresh(ctx);
			return "dismissed";
		},
		setBlocking(ctx: ExtensionContext, value: boolean): void {
			blocking = value;
			if (value) {
				active?.controller.abort();
			}
			refresh(ctx);
		},
	};
}
