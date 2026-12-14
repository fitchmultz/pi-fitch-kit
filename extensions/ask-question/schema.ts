/** Tool parameter schemas for ask_question. */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static, type TObject } from "typebox";
import { Check, Convert } from "typebox/value";
import { isRecord } from "./validate.ts";

const QuestionSchema = Type.Object(
	{
		id: Type.Optional(
			Type.String({
				description: "Stable answer id. Defaults to question_<n>; duplicates are auto-suffixed.",
			}),
		),
		question: Type.String({ minLength: 1, description: "Question to ask the user." }),
		options: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description: "Choices, ordered from most recommended to least recommended.",
			}),
		),
		multiSelect: Type.Optional(
			Type.Boolean({
				description: "Allow selecting more than one option for this question. Defaults to false.",
			}),
		),
	},
	{ additionalProperties: false },
);

export const AskQuestionParams = Type.Object(
	{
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
		question: Type.Optional(Type.String({ minLength: 1, description: "Single question to ask." })),
		options: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description: "Choices, ordered from most recommended to least recommended.",
			}),
		),
		multiSelect: Type.Optional(
			Type.Boolean({
				description:
					"Allow selecting more than one option for the single question. Defaults to false.",
			}),
		),
		questions: Type.Optional(
			Type.Array(QuestionSchema, {
				description:
					"Ask several questions in order. When provided, takes precedence over the single-question fields.",
			}),
		),
	},
	{ additionalProperties: false },
);

/** The record with one field read as the list its JSON string holds. Any other value is unchanged. */
function withListField(
	value: unknown,
	field: "options" | "questions",
	isItem: (item: unknown) => boolean,
): unknown {
	if (!isRecord(value)) {
		return value;
	}
	const text = value[field];
	if (typeof text !== "string") {
		return value;
	}
	let list: unknown;
	try {
		list = JSON.parse(text);
	} catch {
		return value;
	}
	return Array.isArray(list) && list.every(isItem) ? { ...value, [field]: list } : value;
}

const isText = (item: unknown): boolean => typeof item === "string";

/** Match Pi's coercion of null optional object properties before TypeBox converts their values. */
function omitNullOptionals(input: unknown, schema: TObject): unknown {
	if (!isRecord(input)) {
		return input;
	}
	const required = new Set(schema.required);
	return Object.fromEntries(
		Object.entries(input).filter(
			([name, value]) =>
				value !== null || !Object.hasOwn(schema.properties, name) || required.has(name),
		),
	);
}

/**
 * Read a list that the model sent as one JSON string as that list.
 *
 * Pi calls this with the model's raw arguments, before it converts and validates them. Left alone,
 * Pi turns a string in a list field into a list with that one item: a single option that shows the
 * whole list text, or a `questions` entry it rejects. Only a string that is a JSON list of the
 * right items changes: text for `options`, objects for `questions`. Pi validates the result.
 */
export function prepareAskQuestionArguments(args: unknown): Static<typeof AskQuestionParams> {
	const input = withListField(omitNullOptionals(args, AskQuestionParams), "questions", isRecord);
	let prepared: unknown;
	if (isRecord(input) && Array.isArray(input.questions) && input.questions.length > 0) {
		const { question: _question, options: _options, multiSelect: _multiSelect, ...rest } = input;
		prepared = {
			...rest,
			questions: input.questions.map((question: unknown) =>
				withListField(omitNullOptionals(question, QuestionSchema), "options", isText),
			),
		};
	} else {
		prepared = withListField(input, "options", isText);
	}
	// Pi expects the preparer to return typed parameters. Convert normal scalar
	// values too, so normalization doesn't remove the host's usual coercion.
	const converted: unknown = Convert(AskQuestionParams, prepared);
	if (!Check(AskQuestionParams, converted)) {
		throw new Error(
			"Invalid ask_question arguments: send a question or questions[] with valid options.",
		);
	}
	return converted;
}
