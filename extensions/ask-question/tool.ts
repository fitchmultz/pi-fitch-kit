/** The ask_question tool definition. */

import {
	defineTool,
	type AgentToolResult,
	type ExtensionAPI,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text, type Component } from "@earendil-works/pi-tui";
import { resolveExecutionCwd } from "../execution-cwd.ts";
import { askWithDialogs } from "./ask-dialogs.ts";
import { askWithKeyboard } from "./ask-keyboard.ts";
import { formatAnswer, normalize, summarize } from "./normalize.ts";
import type { QuestionObserver } from "./question-observer.ts";
import { AskQuestionParams, prepareAskQuestionArguments } from "./schema.ts";
import { exactText } from "./text.ts";
import {
	QUESTION_TIMEOUT_MINUTES,
	QUESTION_TIMEOUT_MS,
	TIMEOUT_MESSAGE,
	type Answer,
	type AskQuestionDetails,
	type NormalizedQuestion,
	type QuestionTimeout,
} from "./types.ts";
import { isRecord, isStringArray } from "./validate.ts";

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
	const questions = normalize(prepareAskQuestionArguments(args));
	const count = questions.length;
	const labels = questions.map((question) => replaceControlCharacters(question.id)).join(", ");
	let text = theme.fg("toolTitle", theme.bold("ask_question "));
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
};

function isRenderableQuestion(value: unknown): value is Pick<NormalizedQuestion, "id"> {
	return isRecord(value) && typeof value.id === "string";
}

function isRenderableAnswer(value: unknown): value is Answer {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.question === "string" &&
		typeof value.answer === "string" &&
		typeof value.wasCustom === "boolean" &&
		(value.selectedOptions === undefined || isStringArray(value.selectedOptions))
	);
}

function isRenderableDetails(value: unknown): value is RenderableDetails {
	return (
		isRecord(value) &&
		Array.isArray(value.questions) &&
		Array.isArray(value.answers) &&
		Array.from(value.questions).every(isRenderableQuestion) &&
		Array.from(value.answers).every(isRenderableAnswer) &&
		(value.cancelled === undefined || typeof value.cancelled === "boolean") &&
		(value.timedOut === undefined || typeof value.timedOut === "boolean")
	);
}

function sanitizeLines(text: string): string {
	return text.split("\n").map(replaceControlCharacters).join("\n");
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
	return new Text(theme.fg("error", renderResultText(result)), 0, 0);
}

function renderAskResult(result: AgentToolResult<unknown>, theme: Theme): Component {
	const details = result.details;
	if (!isRenderableDetails(details)) {
		const text = renderResultText(result);
		return new Text(text === "" ? "" : theme.fg("toolOutput", text), 0, 0);
	}
	const hasMultiSelect = details.answers.some((answer) => answer.selectedOptions !== undefined);
	if (details.timedOut === true) {
		const content = result.content[0];
		const raw = content?.type === "text" ? content.text : TIMEOUT_MESSAGE;
		const text = theme.fg("warning", sanitizeLines(raw));
		return hasMultiSelect ? exactText(text) : new Text(text, 0, 0);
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
	const text = lines.join("\n");
	return hasMultiSelect ? exactText(text) : new Text(text, 0, 0);
}

// Official Pi uses model-only exposure; Fitch Pi also enforces caller policy
// when the delegated runtime reconciles exposure back to direct on a fork.
const MODEL_ONLY = { exposure: "model-only", callers: ["model"] } as const;

/** Build the registered ask_question tool bound to one observer. */
export function createAskQuestionTool(
	pi: ExtensionAPI,
	observer: QuestionObserver,
): ToolDefinition<typeof AskQuestionParams, AskQuestionDetails> {
	return defineTool<typeof AskQuestionParams, AskQuestionDetails>({
		name: "ask_question",
		label: "Ask Question",
		...MODEL_ONLY,
		description: `Ask the user one or more clarifying questions through pi's UI. After ${QUESTION_TIMEOUT_MINUTES} minutes without interaction, returns an AFK reply so you can continue already-authorized work and routine choices without treating silence as an answer to a material question or as approval.`,
		promptSnippet: "Ask the user clarifying questions through pi's UI",
		promptGuidelines: [
			"For ask_question, list options from most recommended to least; the first option is the recommended choice, and do not label it as recommended.",
			"For ask_question, set multiSelect:true only when the user may need to choose more than one option.",
			"For ask_question, a typed custom-answer option is added automatically; do not include your own.",
		],
		parameters: AskQuestionParams,
		prepareArguments: prepareAskQuestionArguments,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const questions = normalize(params);
			if (questions.length === 0) {
				throw new Error("ask_question needs either question or questions[].");
			}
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

			const directory = resolveExecutionCwd(pi, ctx);
			if (!directory.ok) {
				throw new Error(directory.error);
			}
			observer.identify(ctx);
			const { timeout, signal: timeoutSignal, dispose } = createQuestionTimeout();
			const questionSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
			try {
				const result =
					ctx.mode === "tui"
						? await askWithKeyboard({
								questions,
								ui: ctx.ui,
								pi,
								observer,
								timeout,
								signal: questionSignal,
							})
						: await askWithDialogs(questions, ctx.ui, timeout, questionSignal);
				const answers = new Map(result.answers.map((answer) => [answer.id, answer]));
				const timedOut = result.cancelled && timeoutSignal.aborted && signal?.aborted !== true;
				const cancelled = result.cancelled && !timedOut;

				return {
					content: [{ type: "text", text: summarize(questions, answers, cancelled, timedOut) }],
					details: {
						questions,
						answers: result.answers,
						cancelled,
						timedOut,
					},
				};
			} finally {
				dispose();
			}
		},

		renderCall: (args, theme, _context) => renderAskCall(args, theme),
		renderResult: (result, _options, theme, context) =>
			context.isError ? renderAskError(result, theme) : renderAskResult(result, theme),
	});
}
