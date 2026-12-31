import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBreakdown, type BreakdownInput } from "../extensions/ctx-info/breakdown.ts";

function breakdown(input: Partial<BreakdownInput>) {
	return buildBreakdown({
		systemPrompt: "",
		contextFiles: [],
		skills: [],
		tools: [],
		messages: [],
		...input,
	});
}

await test("assistant replay signatures increase their own categories without repricing visible content", () => {
	const content = [
		{ type: "text", text: "a".repeat(80), textSignature: "s".repeat(4) },
		{ type: "thinking", thinking: "b".repeat(40), thinkingSignature: "s".repeat(16) },
		{ type: "toolCall", name: "read", arguments: {}, thoughtSignature: "s".repeat(8) },
	];
	for (const [tokens, expected] of [
		[32, { assistant: 20, thinking: 10, toolcalls: 2 }],
		[39, { assistant: 21, thinking: 14, toolcalls: 4 }],
	] as const) {
		const result = breakdown({ messages: [{ role: "assistant", tokens, content }] });
		assert.deepEqual(
			Object.fromEntries(result.categories.map((category) => [category.key, category.tokens])),
			expected,
		);
		assert.equal(result.estimatedTotal, tokens);
	}
});

await test("splitting one assistant token across tiny blocks does not double-count it", () => {
	const result = breakdown({
		messages: [
			{
				role: "assistant",
				tokens: 1,
				content: [
					{ type: "text", text: "a" },
					{ type: "thinking", thinking: "b" },
				],
			},
		],
	});
	assert.equal(result.estimatedTotal, 1);
});

await test("expanded system rows replace aggregate prompt sections with their details when available", () => {
	const sections = {
		preamble: "b".repeat(80),
		project_context: "c".repeat(200),
		skills: "d".repeat(100),
		extra: "e".repeat(40),
	};
	for (const { details, labels } of [
		{
			details: {
				contextFiles: [{ path: "/repo/AGENTS.md", content: "a".repeat(120) }],
				skills: [{ name: "review", description: "look" }],
			},
			labels: ["repo/AGENTS.md", "review", "base prompt / other", "extra", "preamble"],
		},
		{
			details: {},
			labels: ["project_context", "skills", "base prompt / other", "extra", "preamble"],
		},
	]) {
		const result = breakdown({ systemPrompt: "p".repeat(800), sections, ...details });
		const system = result.categories.find(({ key }) => key === "system");
		assert.ok(system);
		assert.deepEqual(new Set(system.expandedSubs.map(({ label }) => label)), new Set(labels));
		assert.equal(
			system.expandedSubs.reduce((sum, row) => sum + row.tokens, 0),
			system.tokens,
		);
	}
});
