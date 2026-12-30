import assert from "node:assert/strict";

import { resolve } from "node:path";
import { test } from "node:test";
import {
	CALCULATOR_DESCRIPTION,
	CALCULATOR_EXPRESSION_DESCRIPTION,
	evaluateExpression,
} from "../extensions/calculator-eval.ts";
import calculator from "../extensions/calculator.ts";
import { loadFactory, requireRecord, soleExtension } from "./support/test-harness.test-support.ts";

const root = resolve(import.meta.dirname, "..");

await test("calculator is registered for on-demand discovery", async () => {
	const extension = soleExtension(await loadFactory(root, calculator));
	const definition = extension.tools.get("calculator")?.definition;
	assert.ok(definition);
	assert.equal(definition.exposure, "deferred");
	assert.equal(definition.description, CALCULATOR_DESCRIPTION);
	const expression = requireRecord(
		requireRecord(definition.parameters, "calculator parameters")["properties"],
		"calculator properties",
	)["expression"];
	assert.equal(
		requireRecord(expression, "calculator expression")["description"],
		CALCULATOR_EXPRESSION_DESCRIPTION,
	);
});

await test("calculator evaluates 40-digit decimals, exact sparse sums, statistics, arrays, and safety bounds", () => {
	assert.equal(evaluateExpression("0.1 + 0.2").value, "0.3");
	assert.equal(evaluateExpression("sin(1)").value, "0.8414709848078965066525023216302989996226");
	assert.equal(evaluateExpression("cos(1)").value, "0.5403023058681397174009366074429766037323");
	assert.equal(evaluateExpression("log(2)").value, "0.6931471805599453094172321214581765680755");
	assert.equal(evaluateExpression("PI").value, "3.141592653589793238462643383279502884197");
	assert.equal(
		evaluateExpression("radians(90)").value,
		"1.570796326794896619231321691639751442099",
	);
	assert.equal(evaluateExpression("E").value, "2.718281828459045235360287471352662497757");
	assert.equal(evaluateExpression("sum([1e100, 1, -1e100])").value, "1");
	assert.equal(evaluateExpression("roundTo(2.345, 2)").value, "2.35");
	assert.equal(evaluateExpression("percent(12.5, 80)").value, "10");
	assert.equal(evaluateExpression("median([10, 2, 6, 4])").value, "5");
	assert.deepEqual(evaluateExpression("[2 + 2, 3 ** 4]").value, ["4", "81"]);
	assert.equal(evaluateExpression("5!").value, "120");
	assert.throws(() => evaluateExpression("1 / 0"), /division by zero/);
	assert.throws(() => evaluateExpression("1; 2"), /multiple expressions/);
	assert.throws(() => evaluateExpression("1 /* comment */ + 2"), /comments/);
	assert.throws(() => evaluateExpression("1.2.3"), {
		message: /^Invalid expression: Expected EOF$/,
	});
	assert.throws(() => evaluateExpression("(42 + 4"), {
		message: /^Invalid expression: Expected \)$/,
	});
	assert.throws(() => evaluateExpression("1001!"), /factorial operand too large/);
	assert.throws(
		() => evaluateExpression("[[1]]"),
		/Nested arrays are not supported; return a flat array of numbers/,
	);
	const atan = evaluateExpression("atan2(1, 1)").value;
	assert.equal(typeof atan === "string" && atan.startsWith("0.78539816"), true);
	assert.equal(evaluateExpression("hypot(3, 4)").value, "5");
	assert.equal(evaluateExpression("min(3, 1, 2)").value, "1");
	assert.equal(evaluateExpression("max([3, 1, 2])").value, "3");
	assert.equal(evaluateExpression("abs(-5)").value, "5");
	assert.equal(evaluateExpression("ceil(1.2)").value, "2");
	assert.equal(evaluateExpression("floor(1.8)").value, "1");
	assert.equal(evaluateExpression("round(2.5)").value, "3");
});
