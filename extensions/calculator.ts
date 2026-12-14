import { inspect } from "node:util";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DECIMAL_PRECISION, MAX_EXPRESSION_LENGTH } from "./calculator-constants.ts";
import type * as calculatorEval from "./calculator-eval.ts";

let calculatorEvalPromise: Promise<typeof calculatorEval> | undefined;

const loadCalculatorEval = (): Promise<typeof calculatorEval> => {
	calculatorEvalPromise ??= import("./calculator-eval.ts");
	return calculatorEvalPromise;
};

const calculatorTool = defineTool({
	name: "calculator",
	label: "Calculator",
	description: `Calculate arithmetic, scientific functions and statistics with ${DECIMAL_PRECISION}-significant-digit decimal precision. Returns one number or a flat array of numbers.`,
	promptSnippet: "Calculate numeric answers and verify arithmetic",
	promptGuidelines: [
		"Use calculator for non-trivial calculations; simple arithmetic does not need a tool call. Results are rounded decimal strings. In calculator expressions, use sum([...]) for totals and roundTo(value, places) for requested rounding. Put independent results in a flat array.",
	],
	constrainedSampling: { type: "json_schema", strict: "prefer" },
	annotations: { readOnlyHint: true, idempotentHint: true },
	parameters: Type.Object(
		{
			expression: Type.String({
				minLength: 1,
				maxLength: MAX_EXPRESSION_LENGTH,
				description:
					"Numeric expression: + - * / % ^ **, PI, E, roots, trig, n! (0–1000), sum/mean/median. log/ln are natural; log2/log10 choose a base. Use expm1(x) for exp(x)-1 and log1p(x) for ln(1+x) when x is small. Trig uses radians; radians(degrees) and degrees(radians) convert angles. percent(rate, amount) gives rate% of amount. stdev(array) is population; stdevs(array) is sample. roundTo(value, places) rounds halves away from zero.",
			}),
		},
		{ additionalProperties: false },
	),
	outputSchema: Type.Object(
		{
			expression: Type.String(),
			value: Type.Union([Type.String(), Type.Array(Type.String())]),
		},
		{ additionalProperties: false },
	),
	renderCall(args: { readonly expression?: string }, theme) {
		return new Text(
			theme.fg("toolTitle", theme.bold("calculator ")) +
				theme.fg(
					"muted",
					inspect(args.expression ?? "", {
						breakLength: Infinity,
						maxStringLength: Infinity,
					}),
				),
			0,
			0,
		);
	},
	async execute(_toolCallId, params) {
		const { evaluateExpression } = await loadCalculatorEval();
		const evaluated = evaluateExpression(params.expression);
		const text = Array.isArray(evaluated.value) ? JSON.stringify(evaluated.value) : evaluated.value;
		return {
			content: [{ type: "text", text }],
			details: evaluated,
			structuredContent: evaluated,
		};
	},
});

export default function calculatorExtension(pi: ExtensionAPI): void {
	pi.registerTool(calculatorTool);
}
