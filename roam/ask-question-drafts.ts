import { checkValue, type RequestId } from "@earendil-works/pi-roam/v1";
import { type AskQuestionAnswer, AskQuestionDraft, type AskQuestionItem } from "./own.ts";

type QuestionsAnswer = Extract<AskQuestionAnswer, { readonly mode: "questions" }>;
type HandoffAnswer = Extract<AskQuestionAnswer, { readonly mode: "handoff" }>;
type AnswerEntry = QuestionsAnswer["answers"][number];

const MAX_FALLBACK_DRAFTS = 64;
const fallbackDrafts = new Map<RequestId, AskQuestionAnswer>();

function draftStorageKey(request: RequestId): string {
	return `fitchkit.ask-question-draft:${request}`;
}

export function deleteDraft(request: RequestId): void {
	fallbackDrafts.delete(request);
	try {
		sessionStorage.removeItem(draftStorageKey(request));
	} catch {
		// Storage is unavailable in some tabs.
	}
}

export function rememberDraft(request: RequestId, value: AskQuestionAnswer): void {
	const serialized = JSON.stringify(value);
	fallbackDrafts.delete(request);
	try {
		sessionStorage.setItem(draftStorageKey(request), serialized);
	} catch {
		// A failed write can leave an older value in storage. Prefer the latest edit.
		fallbackDrafts.set(request, value);
		if (fallbackDrafts.size > MAX_FALLBACK_DRAFTS) {
			const oldest = fallbackDrafts.keys().next().value;
			if (oldest !== undefined) {
				fallbackDrafts.delete(oldest);
			}
		}
	}
}

function isDraft(value: unknown): value is AskQuestionAnswer {
	return checkValue(AskQuestionDraft, value) === undefined;
}

export function recalledDraft(request: RequestId): AskQuestionAnswer | undefined {
	const fallback = fallbackDrafts.get(request);
	if (fallback !== undefined) {
		return fallback;
	}
	let raw: string | null;
	try {
		raw = sessionStorage.getItem(draftStorageKey(request));
	} catch {
		return undefined;
	}
	if (raw === null) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		if (error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
	return isDraft(parsed) ? parsed : undefined;
}

export type DraftEntry = {
	readonly selectedOptions: readonly string[];
	readonly otherSelected: boolean;
	readonly customText: string;
};

export const EMPTY_DRAFT: DraftEntry = {
	selectedOptions: [],
	otherSelected: false,
	customText: "",
};

export function dedupeOptions(options: readonly string[] | undefined): readonly string[] {
	if (options === undefined || options.length === 0) {
		return [];
	}
	return [...new Set(options)];
}

export function entryFromDraft(
	question: AskQuestionItem,
	draft: AskQuestionAnswer | undefined,
): DraftEntry {
	if (draft?.mode !== "questions") {
		return EMPTY_DRAFT;
	}
	const found = draft.answers.find((item) => item.id === question.id);
	if (found === undefined) {
		return EMPTY_DRAFT;
	}
	return {
		selectedOptions: found.selectedOptions,
		otherSelected: found.wasCustom,
		customText: found.customText ?? "",
	};
}

function formatDisplay(selectedOptions: readonly string[], customText: string): string {
	const trimmed = customText.trim();
	const parts = trimmed.length > 0 ? [...selectedOptions, trimmed] : [...selectedOptions];
	return parts.join(", ");
}

export function toDraftAnswer(
	questions: readonly AskQuestionItem[],
	entries: ReadonlyMap<string, DraftEntry>,
): QuestionsAnswer {
	return {
		mode: "questions",
		answers: questions.map((question): AnswerEntry => {
			const entry = entries.get(question.id) ?? EMPTY_DRAFT;
			const display = formatDisplay(
				entry.selectedOptions,
				entry.otherSelected ? entry.customText : "",
			);
			if (entry.customText.length > 0) {
				return {
					id: question.id,
					selectedOptions: [...entry.selectedOptions],
					customText: entry.customText,
					wasCustom: entry.otherSelected,
					display,
				};
			}
			return {
				id: question.id,
				selectedOptions: [...entry.selectedOptions],
				wasCustom: entry.otherSelected,
				display,
			};
		}),
	};
}

export function buildQuestionAnswerItem(
	question: AskQuestionItem,
	entry: DraftEntry,
): AnswerEntry | undefined {
	const choices = dedupeOptions(question.options);
	const trimmed = entry.customText.trim();

	if (choices.length === 0) {
		if (trimmed.length === 0) {
			return undefined;
		}
		return {
			id: question.id,
			selectedOptions: [],
			customText: trimmed,
			wasCustom: true,
			display: trimmed,
		};
	}

	if (question.multiSelect !== true) {
		if (entry.otherSelected) {
			if (trimmed.length === 0) {
				return undefined;
			}
			return {
				id: question.id,
				selectedOptions: [],
				customText: trimmed,
				wasCustom: true,
				display: trimmed,
			};
		}
		if (entry.selectedOptions.length !== 1) {
			return undefined;
		}
		const chosen = entry.selectedOptions[0];
		if (chosen === undefined || !choices.includes(chosen)) {
			return undefined;
		}
		return {
			id: question.id,
			selectedOptions: [chosen],
			wasCustom: false,
			display: chosen,
		};
	}

	const validChoices = choices.filter((choice) => entry.selectedOptions.includes(choice));
	if (entry.otherSelected) {
		if (trimmed.length === 0) {
			return undefined;
		}
		return {
			id: question.id,
			selectedOptions: validChoices,
			customText: trimmed,
			wasCustom: true,
			display: [...validChoices, trimmed].join(", "),
		};
	}
	if (validChoices.length === 0) {
		return undefined;
	}
	return {
		id: question.id,
		selectedOptions: validChoices,
		wasCustom: false,
		display: validChoices.join(", "),
	};
}

export function buildQuestionsAnswer(
	questions: readonly AskQuestionItem[],
	entries: ReadonlyMap<string, DraftEntry>,
): QuestionsAnswer | undefined {
	const answers: AnswerEntry[] = [];
	for (const question of questions) {
		const item = buildQuestionAnswerItem(question, entries.get(question.id) ?? EMPTY_DRAFT);
		if (item === undefined) {
			return undefined;
		}
		answers.push(item);
	}
	return { mode: "questions", answers };
}

export function buildHandoffAnswer(handoff: "done" | "unable", note: string): HandoffAnswer {
	const trimmed = note.trim();
	return trimmed.length > 0
		? { mode: "handoff", handoff, note: trimmed }
		: { mode: "handoff", handoff };
}
