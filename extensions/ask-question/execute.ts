import type { QuestionObserver } from "./question-observer.ts";
import type {
	ExtensionContext,
	ExtensionAPI,
	AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { summarize } from "./normalize.ts";
import {
	QUESTION_TIMEOUT_MS,
	type QuestionTimeout,
	type NormalizedQuestion,
	type QuestionResult,
	type AskQuestionDetails,
} from "./types.ts";
function createQuestionTimeout(): {
	timeout: QuestionTimeout;
	signal: AbortSignal;
	dispose: () => void;
} {
	const controller = new AbortController();
	const deadline = Date.now() + QUESTION_TIMEOUT_MS;
	const timer = setTimeout(() => controller.abort(), QUESTION_TIMEOUT_MS);
	let active = true;
	const timeout: QuestionTimeout = {
		deadline,
		get active() {
			return active;
		},
		stop() {
			if (!active) {
				return false;
			}
			active = false;
			clearTimeout(timer);
			return true;
		},
	};
	return { timeout, signal: controller.signal, dispose: () => clearTimeout(timer) };
}

function completed(
	questions: NormalizedQuestion[],
	result: QuestionResult,
	timedOut: boolean,
): AgentToolResult<AskQuestionDetails> {
	const answers = new Map(result.answers.map((answer) => [answer.id, answer]));
	const cancelled = result.cancelled && !timedOut;
	const handoff = result.answers[0]?.handoff;
	return {
		content: [{ type: "text", text: summarize(questions, answers, cancelled, timedOut) }],
		details: {
			questions,
			answers: result.answers,
			cancelled,
			timedOut,
			...(handoff === undefined ? {} : { handoff }),
		},
	};
}

export async function askBlocking({
	pi,
	ctx,
	observer,
	questions,
	handoff,
	signal,
}: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	observer: QuestionObserver;
	questions: NormalizedQuestion[];
	handoff: boolean;
	signal: AbortSignal | undefined;
}): Promise<AgentToolResult<AskQuestionDetails>> {
	signal?.throwIfAborted();
	const timer = createQuestionTimeout();
	try {
		const { timeout, signal: timeoutSignal } = timer;
		const questionSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const result =
			ctx.mode === "tui"
				? await (
						await import("./ask-keyboard.ts")
					).askWithKeyboard({
						questions,
						ui: ctx.ui,
						pi,
						observer,
						presentation: { mode: handoff ? "handoff" : "wait" },
						timeout,
						signal: questionSignal,
					})
				: await (
						await import("./ask-dialogs.ts")
					).askWithDialogs(questions, ctx.ui, timeout, questionSignal, handoff);
		const timedOut = result.cancelled && timeoutSignal.aborted && signal?.aborted !== true;
		return completed(questions, result, timedOut);
	} finally {
		timer.dispose();
	}
}
