import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { evaluateExpression } from "../extensions/calculator-eval.ts";
import calculator from "../extensions/calculator.ts";
import {
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("Pi discovers the deferred calculator and returns decimal strings in both tool outputs", async () => {
	const cwd = resolve(import.meta.dirname, "..");
	const extension = soleExtension(await loadFactory(cwd, calculator));
	const tool = extension.tools.get("calculator")?.definition;
	assert.ok(tool);
	assert.equal(tool.exposure, "deferred");
	const expression = "[0.1 + 0.2, 3 ** 4]";
	const ctx = await offlineToolContext(cwd, "calculator-call");
	const result = await tool.execute("calculator-call", { expression }, undefined, undefined, ctx);
	assert.deepEqual(result.structuredContent, { expression, value: ["0.3", "81"] });
	assert.equal(result.content.length, 1);
	const output = result.content[0];
	assert.ok(output?.type === "text");
	assert.deepEqual(JSON.parse(output.text), ["0.3", "81"]);
});

await test("calculator keeps 40-digit precision and exact sums across widely separated magnitudes", () => {
	for (const [expression, expected] of [
		["sin(1)", "0.8414709848078965066525023216302989996226"],
		["log(2)", "0.6931471805599453094172321214581765680755"],
		["PI", "3.141592653589793238462643383279502884197"],
		["radians(90)", "1.570796326794896619231321691639751442099"],
		["roundTo(atan2(1, -1), 8)", "2.35619449"],
		["sum([1e100, 1, -1e100])", "1"],
		["roundTo(2.345, 2)", "2.35"],
	] as const) {
		assert.equal(evaluateExpression(expression).value, expected, expression);
	}
});

await test("calculator accepts statistical, variadic, and postfix operations", () => {
	for (const [expression, expected] of [
		["percent(12.5, 80)", "10"],
		["median([10, 2, 6, 4])", "5"],
		["hypot(3, 4)", "5"],
		["min(3, 1, 2)", "1"],
		["max([3, 1, 2])", "3"],
		["5!", "120"],
	] as const) {
		assert.equal(evaluateExpression(expression).value, expected, expression);
	}
});

await test("calculator rejects invalid, nonnumeric, and over-budget expressions", () => {
	for (const [expression, error] of [
		["1 / 0", /division by zero/],
		["1; 2", /multiple expressions/],
		["1 /* comment */ + 2", /comments/],
		["1001!", /factorial operand too large/],
		["[[1]]", /Nested arrays are not supported/],
	] as const) {
		assert.throws(() => evaluateExpression(expression), error, expression);
	}
});

await test("calculator reports syntax errors without parser coordinates or token codes", () => {
	for (const expression of ["1.2.3", "(42 + 4"]) {
		assert.throws(() => evaluateExpression(expression), {
			message: /^Invalid expression: (?!.*(?:\[\d+:\d+\]|\bT[A-Z]+:)).+$/,
		});
	}
});
