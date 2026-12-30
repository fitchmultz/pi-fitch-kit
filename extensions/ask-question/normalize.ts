/** Question normalization and answer summarizing. */

import {
	HANDOFF_OPTIONS,
	QUESTION_TIMEOUT_MINUTES,
	TIMEOUT_MESSAGE,
	type Answer,
	type NormalizedQuestion,
} from "./types.ts";
import { isRecord } from "../record.ts";

export function handoffAnswer(
	question: NormalizedQuestion,
	selection: string,
	note: string,
): Answer {
	if (selection !== HANDOFF_OPTIONS[0] && selection !== HANDOFF_OPTIONS[1]) {
		throw new Error("Choose Done or Unable to complete.");
	}
	return {
		id: question.id,
		question: question.question,
		answer: clean(note) === undefined ? selection : `${selection}: ${note.trim()}`,
		wasCustom: false,
		handoff: selection === HANDOFF_OPTIONS[0] ? "done" : "unable",
	};
}

/** Trim a string value and drop empty results; non-strings and blanks return undefined. */
export function clean(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length === 0 ? undefined : trimmed;
}

/** Add a numeric suffix until the label no longer collides with existing options. */
export function uniqueOptionLabel(label: string, options: string[]): string {
	let result = label;
	for (let suffix = 2; options.includes(result); suffix += 1) {
		result = `${label} (${suffix})`;
	}
	return result;
}

function normalizeOptions(options: unknown): string[] {
	if (!Array.isArray(options)) {
		return [];
	}
	return Array.from(options)
		.map(clean)
		.filter((option): option is string => option !== undefined);
}

function rawQuestions(params: Record<string, unknown>): unknown[] {
	if (Array.isArray(params["questions"]) && params["questions"].length > 0) {
		return Array.from(params["questions"]);
	}
	return [
		{
			id: "question_1",
			question: params["question"],
			options: params["options"],
			multiSelect: params["multiSelect"],
		},
	];
}

function nextQuestionId(rawId: unknown, index: number, assigned: Set<string>): string {
	const baseId = clean(rawId) ?? `question_${index + 1}`;
	let id = baseId;
	let suffix = 2;
	while (assigned.has(id)) {
		id = `${baseId}_${suffix}`;
		suffix += 1;
	}
	assigned.add(id);
	return id;
}

/** Normalize validated or streaming tool input into complete, deduplicated questions. */
export function normalize(params: unknown): NormalizedQuestion[] {
	if (!isRecord(params)) {
		return [];
	}
	const assigned = new Set<string>();
	const result: NormalizedQuestion[] = [];

	for (const [index, entry] of rawQuestions(params).entries()) {
		if (!isRecord(entry)) {
			continue;
		}
		const text = clean(entry["question"]);
		if (text === undefined) {
			continue;
		}
		result.push({
			id: nextQuestionId(entry["id"], index, assigned),
			question: text,
			options: normalizeOptions(entry["options"]),
			multiSelect: entry["multiSelect"] === true,
		});
	}

	return result;
}

/** Answers in question order, skipping unanswered questions. */
export function orderedAnswers(
	questions: NormalizedQuestion[],
	answers: Map<string, Answer>,
): Answer[] {
	return questions
		.map((question) => answers.get(question.id))
		.filter((answer): answer is Answer => answer !== undefined);
}

/** One-line rendering of an answer for summaries and the review page. */
export function formatAnswer(answer: Answer | undefined): string {
	if (answer === undefined) {
		return "unanswered";
	}
	return answer.selectedOptions !== undefined
		? JSON.stringify(answer.selectedOptions)
		: answer.answer;
}

/** Human-readable summary returned as the tool result text. */
export function summarize(
	questions: NormalizedQuestion[],
	answers: Map<string, Answer>,
	cancelled: boolean,
	timedOut: boolean,
): string {
	if (timedOut) {
		return [
			`Timed out after ${QUESTION_TIMEOUT_MINUTES} minutes. ${TIMEOUT_MESSAGE}`,
			...(answers.size > 0
				? [
						"",
						"Answers already provided:",
						...orderedAnswers(questions, answers).map(
							(answer) => `- ${answer.id}: ${formatAnswer(answer)}`,
						),
					]
				: []),
		].join("\n");
	}
	if (cancelled) {
		return "User cancelled the question.";
	}
	const [only] = questions;
	if (questions.length === 1 && only !== undefined) {
		return `User answered: ${formatAnswer(answers.get(only.id))}`;
	}
	return [
		"User answered:",
		...questions.map((question) => `- ${question.id}: ${formatAnswer(answers.get(question.id))}`),
	].join("\n");
}
