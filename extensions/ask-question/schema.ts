/** Tool parameter schemas for ask_question. */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Check, Convert } from "typebox/value";
import { repairAskQuestionArguments } from "../../roam/ask-question-arguments.ts";

const questionText = Type.String({ minLength: 1 });
const choices = {
	options: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	multiSelect: Type.Optional(Type.Boolean()),
};

const QuestionSchema = Type.Object(
	{
		id: Type.Optional(
			Type.String({
				description: "Stable answer id. Defaults to question_<n>; duplicates are auto-suffixed.",
			}),
		),
		question: questionText,
		...choices,
	},
	{ additionalProperties: false },
);

export const AskQuestionParams = Type.Object(
	{
		dismissId: Type.Optional(
			Type.String({ description: "Withdraw a pending request by ID. Send this field alone." }),
		),
		delivery: Type.Optional(
			StringEnum(["wait", "steer"], {
				description:
					"Wait by default. Use steer only to continue authorized, independent work while the user decides. The reply arrives separately.",
			}),
		),
		handoff: Type.Optional(
			Type.Boolean({
				description:
					"Wait for the user to complete a manual step. Send only question with the instructions, no choices. Done or unable, with an optional note.",
			}),
		),
		question: Type.Optional(questionText),
		...choices,
		questions: Type.Optional(
			Type.Array(QuestionSchema, {
				description: "Ask in order; overrides single-question fields.",
			}),
		),
	},
	{ additionalProperties: false },
);

/** Repair JSON lists before Pi converts a string to a single-item array. */
export function readAskQuestionArguments(args: unknown): unknown {
	const prepared = repairAskQuestionArguments(args, AskQuestionParams.properties);
	// Pi expects the preparer to return typed parameters. Convert normal scalar
	// values too, so normalization doesn't remove the host's usual coercion.
	return Convert(AskQuestionParams, prepared);
}

/** Validate only the complete call, never the partial arguments Pi streams to the renderer. */
export function prepareAskQuestionArguments(args: unknown): Static<typeof AskQuestionParams> {
	const converted = readAskQuestionArguments(args);
	if (!Check(AskQuestionParams, converted)) {
		throw new Error(
			"Invalid ask_question arguments: send question or questions[] with valid options, or dismissId alone.",
		);
	}
	return converted;
}
