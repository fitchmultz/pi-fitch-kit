import { inspect } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tui } from "./host.ts";
import { Type } from "typebox";
import {
	CALCULATOR_DESCRIPTION,
	CALCULATOR_EXPRESSION_DESCRIPTION,
	MAX_EXPRESSION_LENGTH,
} from "./calculator-constants.ts";

export default function calculatorExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "calculator",
		exposure: "deferred",
		label: "Calculator",
		description: CALCULATOR_DESCRIPTION,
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
					description: CALCULATOR_EXPRESSION_DESCRIPTION,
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
			const { Text } = tui();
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
			const { evaluateExpression } = await import("./calculator-eval.ts");
			const evaluated = evaluateExpression(params.expression);
			const text = Array.isArray(evaluated.value)
				? JSON.stringify(evaluated.value)
				: evaluated.value;
			return {
				content: [{ type: "text", text }],
				details: evaluated,
				structuredContent: evaluated,
			};
		},
	});
}
