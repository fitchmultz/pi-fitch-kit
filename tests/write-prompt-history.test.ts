import assert from "node:assert/strict";
import { test } from "node:test";
import type * as piAi from "@earendil-works/pi-ai";
import {
	compactRewriterPrefix,
	estimateContextTokens,
	flattenToolHistory,
} from "../extensions/write-prompt-history.ts";
import {
	assistantBase,
	hasProviderSummaryStandIn,
	writerText,
} from "./support/write-prompt-harness.test-support.ts";

const toolAssistant = {
	...assistantBase,
	content: [
		{
			type: "thinking" as const,
			thinking: "internal reasoning",
			thinkingSignature: "sig_tool",
		},
		{
			type: "thinking" as const,
			thinking: "",
			thinkingSignature: "sig_redacted",
			redacted: true,
		},
		{
			type: "text" as const,
			text: "Checking the file.",
			textSignature: '{"v":1,"id":"msg_1","phase":"commentary"}',
		},
		{
			type: "toolCall" as const,
			id: "call_1",
			name: "read",
			arguments: { path: "README.md" },
		},
	],
};

const plainThinkingAssistant = {
	...assistantBase,
	stopReason: "stop" as const,
	content: [
		{
			type: "thinking" as const,
			thinking: "later reasoning",
			thinkingSignature: "sig_later",
		},
		{
			type: "text" as const,
			text: "Done.",
			textSignature: '{"v":1,"id":"msg_2","phase":"final_answer"}',
		},
	],
};

const thinkingOnlyAssistant = {
	...assistantBase,
	stopReason: "stop" as const,
	content: [
		{
			type: "thinking" as const,
			thinking: "",
			thinkingSignature: "sig_only",
		},
	],
};

const flattenedPlainAssistant = {
	...plainThinkingAssistant,
	content: [{ type: "text", text: "Done." }],
};

const anthropicSummarySystem = {
	role: "system" as const,
	content: "session system",
	providerSummary: {
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-opus-5",
		block: { type: "compaction", content: "Prior architecture decisions." },
		timestamp: 42,
	},
	timestamp: 1,
};

await test("preserves browser/MCP toolResult text and image order without mutating input", () => {
	const resultContent = [
		{ type: "text" as const, text: "before" },
		{ type: "image" as const, data: "first-image", mimeType: "image/png" },
		{ type: "text" as const, text: "between" },
		{ type: "image" as const, data: "second-image", mimeType: "image/jpeg" },
		{ type: "text" as const, text: "after" },
	];
	for (const isError of [false, true]) {
		const imageResult = {
			role: "toolResult" as const,
			toolCallId: "images",
			toolName: "browser",
			content: resultContent,
			isError,
			timestamp: 7,
		};
		const before = structuredClone(imageResult);
		assert.deepEqual(flattenToolHistory([imageResult]), [
			{
				role: "user",
				content: [
					{ type: "text", text: `[browser ${isError ? "error" : "result"}]` },
					...resultContent,
				],
				timestamp: 7,
				origin: { kind: "pi", name: "tool-result" },
			},
		]);
		assert.deepEqual(imageResult, before, "flattening must not mutate source history");
	}
});

await test("drops thinking blocks and signatures from assistant turns without mutating input", () => {
	const assistantSnapshot = structuredClone([
		toolAssistant,
		plainThinkingAssistant,
		thinkingOnlyAssistant,
	]);
	assert.deepEqual(
		flattenToolHistory([toolAssistant, plainThinkingAssistant, thinkingOnlyAssistant]),
		[
			{
				...toolAssistant,
				content: [
					{ type: "text", text: "Checking the file." },
					{ type: "text", text: '[called read {"path":"README.md"}]' },
				],
			},
			{
				...plainThinkingAssistant,
				content: [{ type: "text", text: "Done." }],
			},
			{
				...thinkingOnlyAssistant,
				content: [{ type: "text", text: "[empty]" }],
			},
		],
	);
	assert.deepEqual(
		[toolAssistant, plainThinkingAssistant, thinkingOnlyAssistant],
		assistantSnapshot,
		"assistant flattening must not mutate source history",
	);
});

await test("prepends host providerSummary stand-in for Anthropic and OpenAI without duplicating", () => {
	const anthropicSummaryInput = [anthropicSummarySystem, plainThinkingAssistant];
	const anthropicSummarySnapshot = structuredClone(anthropicSummaryInput);
	const anthropicFlattened = flattenToolHistory(anthropicSummaryInput);

	if (hasProviderSummaryStandIn) {
		assert.deepEqual(anthropicFlattened, [
			{
				role: "user",
				content: "Summary of the earlier conversation:\n\nPrior architecture decisions.",
				timestamp: 42,
				origin: { kind: "pi", name: "compaction" },
			},
			flattenedPlainAssistant,
		]);
		assert.equal(anthropicFlattened[0]?.role, "user");
		assert.deepEqual(
			flattenToolHistory(anthropicFlattened),
			anthropicFlattened,
			"flattening a transcript that already starts with user must not duplicate the stand-in",
		);
	} else {
		assert.deepEqual(anthropicFlattened, [flattenedPlainAssistant]);
	}
	assert.deepEqual(
		anthropicSummaryInput,
		anthropicSummarySnapshot,
		"providerSummary flattening must not mutate source history",
	);

	const openaiSummarySystem = {
		role: "system" as const,
		content: "session system",
		providerSummary: {
			provider: "openai",
			api: "openai-responses",
			model: "gpt-6.2-sol",
			block: { type: "compaction", encrypted_content: "SYNTHETIC_COMPACTION" },
		},
		timestamp: 12,
	};
	const openaiFlattened = flattenToolHistory([openaiSummarySystem, plainThinkingAssistant]);
	if (hasProviderSummaryStandIn) {
		assert.deepEqual(openaiFlattened, [
			{
				role: "user",
				content:
					"The earlier conversation was summarized. Its summary is not available to this model.",
				timestamp: 12,
				origin: { kind: "pi", name: "compaction" },
			},
			flattenedPlainAssistant,
		]);
		assert.equal(openaiFlattened[0]?.role, "user");
	} else {
		assert.deepEqual(openaiFlattened, [flattenedPlainAssistant]);
	}

	const plainSystemWithUser = [
		{ role: "system" as const, content: "session system", timestamp: 1 },
		{ role: "user" as const, content: "first real user turn", timestamp: 2 },
		plainThinkingAssistant,
	];
	assert.deepEqual(flattenToolHistory(plainSystemWithUser), [
		{ role: "user", content: "first real user turn", timestamp: 2 },
		{
			...plainThinkingAssistant,
			content: [{ type: "text", text: "Done." }],
		},
	]);
});

await test("bounds ordinary and Fitch providerSummary compaction layouts within the 24k prefix budget", () => {
	const anthropicFlattened = flattenToolHistory([anthropicSummarySystem, plainThinkingAssistant]);
	const large = "x".repeat(110_000);
	const kept: piAi.Message[] = [
		{ role: "user", content: "kept question", timestamp: 43 },
		toolAssistant,
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "kept result" }],
			isError: false,
			timestamp: 44,
		},
		plainThinkingAssistant,
	];
	const summary = { role: "user" as const, content: "typed summary", timestamp: 46 };
	const ordinary: piAi.Message[] = [
		{ role: "user", content: large, timestamp: 1 },
		{ role: "user", content: "already summarized", timestamp: 2 },
		summary,
		...kept,
	];
	const bounded = compactRewriterPrefix(ordinary, undefined, 2);
	assert.deepEqual(bounded[0], summary);
	assert.deepEqual(bounded.slice(-kept.length), flattenToolHistory(kept));
	assert.doesNotMatch(JSON.stringify(bounded), /already summarized/);

	if (hasProviderSummaryStandIn) {
		for (const oversized of ["early", "summary"]) {
			const projection: piAi.Message[] = [
				anthropicSummarySystem,
				{
					...plainThinkingAssistant,
					timestamp: 41,
					content: [{ type: "text", text: oversized === "early" ? large : "kept opening reply" }],
				},
				...kept,
				{ ...summary, content: `typed summary ${oversized === "summary" ? large : ""}` },
				{ role: "user", content: "after compaction", timestamp: 47 },
			];
			assert.ok(estimateContextTokens("", flattenToolHistory(projection)) > 24_000);
			const compacted = compactRewriterPrefix(projection, undefined, projection.length - 2);
			assert.ok(estimateContextTokens("", compacted) <= 24_000);
			assert.deepEqual(compacted[0], anthropicFlattened[0]);
			assert.deepEqual(compacted.slice(-kept.length - 2, -2), flattenToolHistory(kept));
			assert.match(writerText(compacted.at(-2)), /typed summary/);
			assert.equal(writerText(compacted.at(-1)), "after compaction");
		}
	}
});

await test("preserves non-human origins across flattening and truncation without promotion", () => {
	const agentOrigin = { kind: "agent" as const, name: "reviewer" };
	const humanOrigin = { kind: "human" as const };
	const agentMessage: piAi.UserMessage & { origin: typeof agentOrigin } = {
		role: "user",
		content: `REVIEW_REPORT ${"r".repeat(20_000)}`,
		timestamp: 10,
		origin: agentOrigin,
	};
	const humanMessage: piAi.UserMessage & { origin: typeof humanOrigin } = {
		role: "user",
		content: "fix the bug",
		timestamp: 11,
		origin: humanOrigin,
	};
	const flattened = flattenToolHistory([agentMessage, humanMessage]);
	assert.deepEqual(flattened, [agentMessage, humanMessage]);

	const compacted = compactRewriterPrefix(
		[
			{ role: "user", content: `EARLY_DROPPED ${"e".repeat(20_000)}`, timestamp: 1 },
			agentMessage,
			humanMessage,
		],
		2_000,
	);
	const marker = compacted[0];
	assert.ok(marker !== undefined && "origin" in marker);
	assert.deepEqual(marker.origin, { kind: "extension", name: "write-prompt" });
	const truncatedAgent = compacted.find((message) => writerText(message).includes("REVIEW_REPORT"));
	assert.ok(truncatedAgent !== undefined && "origin" in truncatedAgent);
	assert.deepEqual(truncatedAgent.origin, agentOrigin);
	const keptHuman = compacted.find((message) => writerText(message) === "fix the bug");
	assert.ok(keptHuman !== undefined && "origin" in keptHuman);
	assert.deepEqual(keptHuman.origin, humanOrigin);
});
