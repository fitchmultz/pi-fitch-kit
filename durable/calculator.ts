import { evaluateExpression, MAX_EXPRESSION_LENGTH } from "../extensions/calculator-eval.ts";
import { type ToolFailure, toolFailure } from "./types.ts";

export { createCalculatorTool };

export type CalculatorOptions = {
	readonly deferred?: boolean;
	readonly callers?: readonly ("model" | "tools")[];
};

type Evaluation = ReturnType<typeof evaluateExpression>;
export type CalculatorTool = {
	readonly name: "calculator";
	readonly description: string;
	readonly parameters: object;
	readonly structuredOutputSchema: object;
	readonly replay: "safe";
	readonly deferred?: true;
	readonly callers?: NonNullable<CalculatorOptions["callers"]>;
	readonly execute: (args: unknown) => Promise<
		| ToolFailure
		| {
				output: { type: "text"; text: string }[];
				structuredOutput: Evaluation;
				details: Evaluation;
		  }
	>;
};

function createCalculatorTool(options: CalculatorOptions = {}): CalculatorTool {
	return {
		name: "calculator",
		description:
			"Calculate decimal arithmetic, scientific functions, and statistics. Use sum([...]) for totals, roundTo(value, places) for rounding, and a flat array for multiple results.",
		parameters: {
			type: "object",
			properties: {
				expression: { type: "string", minLength: 1, maxLength: MAX_EXPRESSION_LENGTH },
			},
			required: ["expression"],
			additionalProperties: false,
		},
		structuredOutputSchema: {
			type: "object",
			properties: {
				expression: { type: "string" },
				value: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
			},
			required: ["expression", "value"],
			additionalProperties: false,
		},
		replay: "safe",
		// Durable models eager exposure as the absence of `deferred?: true`.
		...(options.deferred === false ? {} : { deferred: true }),
		...(options.callers === undefined ? {} : { callers: options.callers }),
		async execute(args) {
			if (
				typeof args !== "object" ||
				args === null ||
				!("expression" in args) ||
				typeof args.expression !== "string" ||
				Object.keys(args).length !== 1 ||
				args.expression.length > MAX_EXPRESSION_LENGTH
			) {
				return toolFailure(
					"invalid_expression",
					`Expected one string expression of at most ${MAX_EXPRESSION_LENGTH} characters.`,
				);
			}
			try {
				const evaluated = evaluateExpression(args.expression);
				const text =
					typeof evaluated.value === "string" ? evaluated.value : JSON.stringify(evaluated.value);
				return {
					output: [{ type: "text", text }],
					structuredOutput: evaluated,
					details: evaluated,
				};
			} catch (error) {
				return toolFailure(
					"invalid_expression",
					error instanceof Error ? error.message : String(error),
				);
			}
		},
	};
}
