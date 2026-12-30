/** The ask_question tool definition. */

import { randomUUID } from "node:crypto";
import type {
	AgentToolResult,
	ExtensionAPI,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { tui } from "../host.ts";
import { isRecord } from "../record.ts";
import type { Static } from "typebox";
import { formatAnswer, normalize, summarize } from "./normalize.ts";
import { registerPendingQuestions } from "./pending.ts";
import type { QuestionObserver } from "./question-observer.ts";
import {
	AskQuestionParams,
	prepareAskQuestionArguments,
	readAskQuestionArguments,
} from "./schema.ts";
import { exactText } from "./text.ts";
import {
	HANDOFF_OPTIONS,
	QUESTION_TIMEOUT_MINUTES,
	QUESTION_TIMEOUT_MS,
	TIMEOUT_MESSAGE,
	type Answer,
	type AskQuestionDetails,
	type NormalizedQuestion,
	type QuestionResult,
	type QuestionTimeout,
} from "./types.ts";
import { isStringArray, validId } from "./validate.ts";

const BLOCKING_PROMPT = "pi-fitch-kit:blocking-prompt";

function promptSummary(questions: NormalizedQuestion[]): string {
	const { replaceControlCharacters, stripTerminalSequences } = tui();
	const summary = replaceControlCharacters(stripTerminalSequences(questions[0]?.question ?? ""))
		.replace(/\s+/g, " ")
		.trimStart()
		.slice(0, 180)
		.trimEnd();
	return summary === "" ? "Waiting for input" : summary;
}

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

/**
 * Pi draws the call from the model's arguments before it validates them, so arguments or list
 * items may be missing or hold another type. A list sent as one JSON string is read as the tool
 * reads it. The header shows the questions that have text and their ids.
 */
function renderAskCall(args: unknown, theme: Theme): Component {
	const { Text, replaceControlCharacters } = tui();
	let text = theme.fg("toolTitle", theme.bold("ask_question "));
	const input = readAskQuestionArguments(args);
	if (isRecord(input) && input["dismissId"] !== undefined) {
		return new Text(text + theme.fg("accent", "dismiss"), 0, 0);
	}
	const questions = normalize(input);
	const count = questions.length;
	const labels = questions.map((question) => replaceControlCharacters(question.id)).join(", ");
	text += theme.fg("muted", `${count} question${count !== 1 ? "s" : ""}`);
	if (labels !== "") {
		text += theme.fg("dim", ` (${labels})`);
	}
	return new Text(text, 0, 0);
}

type RenderableDetails = {
	questions: Array<Pick<NormalizedQuestion, "id">>;
	answers: Answer[];
	cancelled?: boolean;
	timedOut?: boolean;
	pending?: boolean;
	dismissed?: boolean;
};

function isRenderableQuestion(value: unknown): value is Pick<NormalizedQuestion, "id"> {
	return isRecord(value) && typeof value["id"] === "string";
}

function isRenderableAnswer(value: unknown): value is Answer {
	return (
		isRecord(value) &&
		typeof value["id"] === "string" &&
		typeof value["question"] === "string" &&
		typeof value["answer"] === "string" &&
		typeof value["wasCustom"] === "boolean" &&
		(value["selectedOptions"] === undefined || isStringArray(value["selectedOptions"]))
	);
}

function isRenderableDetails(value: unknown): value is RenderableDetails {
	return (
		isRecord(value) &&
		Array.isArray(value["questions"]) &&
		Array.isArray(value["answers"]) &&
		Array.from(value["questions"]).every(isRenderableQuestion) &&
		Array.from(value["answers"]).every(isRenderableAnswer) &&
		(value["cancelled"] === undefined || typeof value["cancelled"] === "boolean") &&
		(value["timedOut"] === undefined || typeof value["timedOut"] === "boolean")
	);
}

function sanitizeLines(text: string): string {
	return text.split("\n").map(tui().replaceControlCharacters).join("\n");
}

function renderResultText(result: AgentToolResult<unknown>): string {
	return result.content
		.flatMap((block) => (block.type === "text" ? [sanitizeLines(block.text)] : []))
		.join("\n");
}

/**
 * Pi builds the result of a call that failed or never ran: the error text it gave the model, with
 * no question details.
 */
function renderAskError(result: AgentToolResult<unknown>, theme: Theme): Component {
	const { Text } = tui();
	return new Text(theme.fg("error", renderResultText(result)), 0, 0);
}

function renderAskResult(result: AgentToolResult<unknown>, theme: Theme): Component {
	const { Text, replaceControlCharacters } = tui();
	const details = result.details;
	if (!isRenderableDetails(details)) {
		const text = renderResultText(result);
		return new Text(text === "" ? "" : theme.fg("toolOutput", text), 0, 0);
	}
	if (details.pending === true) {
		return new Text(theme.fg("muted", "Question queued"), 0, 0);
	}
	if (typeof details.dismissed === "boolean") {
		return new Text(theme.fg("muted", renderResultText(result)), 0, 0);
	}
	const hasMultiSelect = details.answers.some((answer) => answer.selectedOptions !== undefined);
	const answerText = (text: string) => (hasMultiSelect ? exactText(text) : new Text(text, 0, 0));
	if (details.timedOut === true) {
		const content = result.content[0];
		const raw = content?.type === "text" ? content.text : TIMEOUT_MESSAGE;
		return answerText(theme.fg("warning", sanitizeLines(raw)));
	}
	if (details.cancelled === true) {
		return new Text(theme.fg("warning", "Cancelled"), 0, 0);
	}
	const lines = details.questions.map((question) => {
		const answer = details.answers.find((entry) => entry.id === question.id);
		const id = replaceControlCharacters(question.id);
		const summary = replaceControlCharacters(formatAnswer(answer));
		return `${theme.fg("success", "✓ ")}${theme.fg("accent", id)}: ${summary}`;
	});
	return answerText(lines.join("\n"));
}

function questionsFor(params: Static<typeof AskQuestionParams>): NormalizedQuestion[] {
	if (params.dismissId !== undefined) {
		if (!validId(params.dismissId) || Object.keys(params).length !== 1) {
			throw new Error("Send dismissId alone with the request ID from the pending question.");
		}
		return [];
	}
	const questions = normalize(params);
	const [step] = questions;
	if (!step) {
		throw new Error("ask_question needs either question or questions[].");
	}
	if (params.handoff === true) {
		if (
			params.delivery === "steer" ||
			params.questions ||
			(params.options?.length ?? 0) > 0 ||
			params.multiSelect === true
		) {
			throw new Error("Manual handoffs require delivery wait and one question without options.");
		}
		step.options = [...HANDOFF_OPTIONS];
	}
	return questions;
}

function completed(
	questions: NormalizedQuestion[],
	result: QuestionResult,
	timeoutExpired: boolean,
): AgentToolResult<AskQuestionDetails> {
	const answers = new Map(result.answers.map((answer) => [answer.id, answer]));
	const timedOut = result.cancelled && timeoutExpired;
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

/** Build the registered ask_question tool bound to one observer. */
export function createAskQuestionTool(
	pi: ExtensionAPI,
	observer: QuestionObserver,
): ToolDefinition<typeof AskQuestionParams, AskQuestionDetails> {
	const pending = registerPendingQuestions(pi, observer);
	// Pi's nested call history omits results. Match only this tool's own details
	// at the live hook, where Pi supplies the parent ID, before the script resumes.
	const issued = new WeakSet<object>();
	function questionResult(result: AgentToolResult<AskQuestionDetails>) {
		const { details } = result;
		if (
			!details.cancelled &&
			!details.timedOut &&
			(details.pending === true || details.answers.length > 0)
		) {
			issued.add(details);
		}
		return result;
	}
	pi.on("tool_result", ({ toolName, parentToolCallId, toolCallId, isError, details }) => {
		if (
			toolName === "ask_question" &&
			isRecord(details) &&
			issued.delete(details) &&
			parentToolCallId !== undefined &&
			!isError
		) {
			pi.appendEntry("fitch-kit-nested-question", { parentToolCallId, toolCallId, details });
		}
	});
	return {
		name: "ask_question",
		label: "Ask Question",
		description: `Ask the user through Pi's UI. Blocking questions time out after ${QUESTION_TIMEOUT_MINUTES} minutes without interaction. Silence and cancellation never grant approval. For each question, list options from most to least recommended. The first is recommended; don't label it as such. Set multiSelect:true only when the user may need to select multiple options (default false).`,
		promptSnippet: "Ask the user clarifying questions through pi's UI",
		promptGuidelines: [
			"ask_question adds a typed custom-answer option automatically; never include your own.",
		],
		parameters: AskQuestionParams,
		prepareArguments: prepareAskQuestionArguments,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const questions = questionsFor(params);
			const handoff = params.handoff === true;
			if (!ctx.hasUI) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: "ask_question requires a Pi TUI or RPC client. Report any open decision in your reply instead.",
						},
					],
					details: { questions, answers: [], cancelled: true, timedOut: false },
				};
			}

			if (params.dismissId !== undefined) {
				const id = params.dismissId.trim();
				const outcome = pending.dismiss(ctx, id);
				const text = {
					dismissed: "Question dismissed. No answer or approval.",
					sending: "Question not dismissed: a reply is already queued.",
					missing: "No pending question with that ID on this branch.",
				}[outcome];
				return {
					content: [{ type: "text", text }],
					details: {
						id,
						dismissed: outcome === "dismissed",
						questions,
						answers: [],
						cancelled: true,
						timedOut: false,
					},
				};
			}
			observer.identify(ctx);
			if (params.delivery === "steer") {
				const id = pending.queue(ctx, questions);
				return questionResult({
					content: [
						{
							type: "text",
							text: `Question pending. Continue only independent, authorized work. The reply arrives separately. Dismiss if no longer needed: ask_question({dismissId:"${id}"})`,
						},
					],
					details: { id, questions, answers: [], pending: true, cancelled: false, timedOut: false },
				});
			}
			const promptId = randomUUID();
			const summary = promptSummary(questions);
			let disposeTimeout: (() => void) | undefined;
			let blockingEmitted = false;
			try {
				pending.setBlocking(ctx, true);
				const { timeout, signal: timeoutSignal, dispose } = createQuestionTimeout();
				disposeTimeout = dispose;
				const questionSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
				// Unlike remote answer availability, blocking spans editing and reading context.
				blockingEmitted = true;
				pi.events.emit(BLOCKING_PROMPT, { active: true, id: promptId, summary, handoff });
				const result =
					ctx.mode === "tui"
						? await (
								await import("./ask-keyboard.ts")
							).askWithKeyboard({
								questions,
								ui: ctx.ui,
								pi,
								observer,
								presentation: { mode: handoff ? "handoff" : "wait", promptId, summary },
								timeout,
								signal: questionSignal,
							})
						: await (
								await import("./ask-dialogs.ts")
							).askWithDialogs(questions, ctx.ui, timeout, questionSignal, handoff);
				return questionResult(
					completed(questions, result, timeoutSignal.aborted && signal?.aborted !== true),
				);
			} finally {
				disposeTimeout?.();
				try {
					if (blockingEmitted) {
						pi.events.emit(BLOCKING_PROMPT, { active: false, id: promptId });
					}
				} finally {
					try {
						pending.setBlocking(ctx, false);
					} catch {
						// Teardown after UI invalidation leaves blocking cleared without masking errors.
					}
				}
			}
		},

		renderCall: (args, theme, _context) => renderAskCall(args, theme),
		renderResult: (result, _options, theme, context) =>
			context.isError ? renderAskError(result, theme) : renderAskResult(result, theme),
	};
}
