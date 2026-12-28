import {
	admin,
	arr,
	bool,
	checkValue,
	described,
	invalid,
	lit,
	method,
	NAME_MAX,
	obj,
	oneOf,
	opt,
	participant,
	type RequestId,
	Server,
	SessionId,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { isRecord, repairAskQuestionArguments } from "./ask-question-arguments.ts";
import { messages } from "./messages.ts";
import { fitchKitPlugin } from "./plugin.ts";

const text = str({ min: 1 });
const choices = { options: opt(arr(text)), multiSelect: opt(bool()) };
export const AskQuestionItem = obj({ id: text, question: text, ...choices });
export type AskQuestionItem = Static<typeof AskQuestionItem>;
export const AskQuestionInput = union([
	obj({ mode: lit("questions"), questions: arr(AskQuestionItem, { min: 1 }) }),
	obj({ mode: lit("handoff"), question: text }),
]);
export type AskQuestionInput = Static<typeof AskQuestionInput>;

function answerSchema(display: typeof text) {
	const item = obj({
		id: text,
		selectedOptions: arr(text),
		customText: opt(text),
		wasCustom: bool(),
		display,
	});
	return union([
		obj({ mode: lit("questions"), answers: arr(item, { min: 1 }) }),
		obj({ mode: lit("handoff"), handoff: oneOf("done", "unable"), note: opt(str()) }),
	]);
}

// Unanswered questions have an empty display until the form is complete.
export const AskQuestionDraft = answerSchema(str());
export const AskQuestionAnswer = answerSchema(text);
export type AskQuestionAnswer = Static<typeof AskQuestionAnswer>;

const requestId = str<RequestId>({ min: 1 });
const outcomeFields = {
	status: oneOf("open", "gone", "resolved", "declined", "withdrawn", "expired"),
	answer: opt(AskQuestionAnswer),
	why: opt(str()),
};
export const AskQuestionResult = union([
	AskQuestionAnswer,
	obj({ requestId, ...outcomeFields }),
	obj({
		requestId,
		status: oneOf("pending", "resolved", "declined", "withdrawn", "expired"),
		delivery: lit("steer"),
		note: str(),
	}),
]);
export const FitchAskQuestionOutcome = fitchKitPlugin.remote("ask-question-outcome", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		read: method(obj({ request: requestId }), obj(outcomeFields)),
	},
});

const askQuestionFields = {
	readId: opt(
		described(
			requestId,
			"Read a previous question and its answer by request ID. Send this field alone.",
		),
	),
	dismissId: opt(described(requestId, "Withdraw a pending request. Send its ID alone.")),
	delivery: opt(
		described(
			oneOf("wait", "steer"),
			"Wait by default. Use steer to continue independent work until the reply arrives.",
		),
	),
	handoff: opt(
		described(
			bool(),
			"Wait for a manual step. Send one question with instructions and no choices.",
		),
	),
	question: opt(text),
	...choices,
	questions: opt(
		described(
			arr(obj({ id: opt(str()), question: text, ...choices })),
			"Ask in order. Overrides the single question. IDs default to question_<n>.",
		),
	),
};
export const AskQuestionArgs = obj(askQuestionFields);

/** Cards may see partial calls. Only Roam's worker validates the fields before execution. */
export function prepareAskQuestionArgs(args: unknown): Record<string, unknown> {
	const prepared = repairAskQuestionArguments(args, askQuestionFields);
	if (!isRecord(prepared)) {
		throw invalid("args", "Send the question arguments as an object.");
	}
	return prepared;
}

type NormalizedAsk =
	| { readId: RequestId }
	| { dismissId: RequestId }
	| { delivery: "wait" | "steer"; input: AskQuestionInput };

function isRequestId(value: string): value is RequestId {
	return checkValue(requestId, value) === undefined;
}

// The worker supplies Pi's shared normalizer. The server and browser compile
// this contract with roam/ as their root and cannot import ../extensions.
export function normalizeAskQuestionArgs(
	args: Static<typeof AskQuestionArgs>,
	normalize: (input: Static<typeof AskQuestionArgs>) => AskQuestionItem[],
): NormalizedAsk {
	const request = args.dismissId ?? args.readId;
	if (request !== undefined) {
		const id = request.trim();
		if (!isRequestId(id) || Object.keys(args).length !== 1) {
			throw invalid("args", "Send dismissId or readId alone with the question's request ID.");
		}
		return args.readId === undefined ? { dismissId: id } : { readId: id };
	}
	if (args.handoff === true) {
		return { delivery: "wait", input: handoffInput(args) };
	}
	const questions = normalize(args);
	if (questions.length !== Math.max(1, args.questions?.length ?? 0)) {
		throw invalid("args", "Send a nonblank question or questions[] with text for every question.");
	}
	return { delivery: args.delivery ?? "wait", input: { mode: "questions", questions } };
}

function handoffInput(args: Static<typeof AskQuestionArgs>): AskQuestionInput {
	const question = args.question?.trim();
	if (
		question === undefined ||
		question === "" ||
		args.delivery === "steer" ||
		args.questions !== undefined ||
		(args.options?.length ?? 0) > 0 ||
		args.multiSelect === true
	) {
		throw invalid(
			"args",
			"Manual handoffs require delivery wait and one question without options.",
		);
	}
	return { mode: "handoff", question };
}

function validateAnswer(input: AskQuestionInput, answer: AskQuestionAnswer): void {
	if (input.mode === "handoff") {
		// The handoff schema checks the two permitted statuses before this callback.
		if (answer.mode !== "handoff") {
			throw invalid("args", "Choose Done or Unable to complete.");
		}
		return;
	}
	if (answer.mode !== "questions" || answer.answers.length !== input.questions.length) {
		throw invalid("args", "Answer every question exactly once.");
	}
	const remaining = new Map(input.questions.map((question) => [question.id, question]));
	for (const { id, selectedOptions, customText, wasCustom, display } of answer.answers) {
		const question = remaining.get(id);
		if (question === undefined) {
			throw invalid("args", "Unknown or repeated question ID.");
		}
		remaining.delete(id);
		const custom = Boolean(customText?.trim());
		const count = selectedOptions.length + Number(custom);
		if (
			count === 0 ||
			(question.multiSelect !== true && count > 1) ||
			custom !== wasCustom ||
			display.trim() === ""
		) {
			throw invalid("args", `Check the answer to ${id}.`);
		}
		if (
			new Set(selectedOptions).size !== selectedOptions.length ||
			selectedOptions.some((option) => question.options?.includes(option) !== true)
		) {
			throw invalid("args", `Select only the choices offered for ${id}, each at most once.`);
		}
	}
}

const askQuestion = {
	version: 1,
	input: AskQuestionInput,
	answer: AskQuestionAnswer,
	raisedBy: "agents",
	workerRaise: true,
	answeredBy: { atLeast: participant },
	title: messages.message("requestTitle"),
	describe: (input: AskQuestionInput) =>
		input.mode === "handoff"
			? input.question
			: input.questions.map(({ question }) => question).join("\n"),
	validateAnswer,
} as const;

export const FitchAskQuestionWaitRequest = fitchKitPlugin.request("ask-question-wait", {
	...askQuestion,
	notice: false,
});
// Roam sends the default settlement notice as a steer to the asking conversation.
export const FitchAskQuestionSteerRequest = fitchKitPlugin.request(
	"ask-question-steer",
	askQuestion,
);

export const OPENAI_TIERS = ["off", "priority", "ultrafast"] as const;
export const GOOGLE_TIERS = ["off", "standard", "flex", "priority"] as const;
const fields = {
	calculator: bool(),
	backtickGuard: bool(),
	tmuxGuard: bool(),
	openaiTier: oneOf(...OPENAI_TIERS),
	xaiFast: bool(),
	anthropicFast: bool(),
	googleTier: oneOf(...GOOGLE_TIERS),
	anthropicImageGuard: bool(),
	localDate: bool(),
	geminiTelemetry: bool(),
};
const settings = obj(fields);
export type FitchKitSettingsState = Static<typeof settings>;
export const DEFAULT_FITCH_KIT_SETTINGS: FitchKitSettingsState = {
	calculator: true,
	backtickGuard: true,
	tmuxGuard: true,
	openaiTier: "off",
	xaiFast: false,
	anthropicFast: false,
	googleTier: "off",
	anthropicImageGuard: false,
	localDate: false,
	geminiTelemetry: false,
};
const changes = obj({
	calculator: opt(fields.calculator),
	backtickGuard: opt(fields.backtickGuard),
	tmuxGuard: opt(fields.tmuxGuard),
	openaiTier: opt(fields.openaiTier),
	xaiFast: opt(fields.xaiFast),
	anthropicFast: opt(fields.anthropicFast),
	googleTier: opt(fields.googleTier),
	anthropicImageGuard: opt(fields.anthropicImageGuard),
	localDate: opt(fields.localDate),
	geminiTelemetry: opt(fields.geminiTelemetry),
});

export const SETTINGS_READ = [
	"calculator",
	"backtickGuard",
	"tmuxGuard",
	"openaiTier",
	"xaiFast",
	"anthropicFast",
	"googleTier",
	"anthropicImageGuard",
	"localDate",
	"geminiTelemetry",
] as const;

export const FitchKitSettingsKind = fitchKitPlugin.thing("settings", {
	version: 1,
	make: { atLeast: admin },
	placeAtLeast: admin,
	override: true,
	state: fields,
	methods: { configure: method(changes) },
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: SETTINGS_READ,
			atLeast: viewer,
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: ["read", "configure"],
			atLeast: admin,
		},
	},
	input: changes,
});

export const FitchKitSettingsValue = fitchKitPlugin.thingValue(
	FitchKitSettingsKind,
	"configuration",
	{
		version: 1,
		schema: settings,
		empty: DEFAULT_FITCH_KIT_SETTINGS,
	},
);

function protectedTokens(name: string): Set<string> {
	const lower = name.toLowerCase();
	const tokens = new Set(lower.match(/\bsubagent-\d+\b/g));
	if (lower.includes("coordinator")) {
		tokens.add("coordinator");
	}
	return tokens;
}

export function validateSessionName(
	current: string,
	name: string,
	confirmDropReserved = false,
): void {
	if (name.length > NAME_MAX || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
		throw invalid(
			"args",
			`Name the broad session goal in lowercase kebab-case (up to ${NAME_MAX} characters).`,
		);
	}
	const next = protectedTokens(name);
	const removed = [...protectedTokens(current)].filter((token) => !next.has(token));
	if (!confirmDropReserved && removed.length > 0) {
		throw invalid(
			"args",
			`Keep ${removed.join(", ")} in the name. Only pass confirmDropReserved: true if the user explicitly confirmed removal.`,
		);
	}
}
