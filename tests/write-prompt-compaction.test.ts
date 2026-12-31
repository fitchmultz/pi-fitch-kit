import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deferredSessionPrefixSnapshot } from "../extensions/write-prompt-config.ts";
import {
	compactRewriterPrefix,
	estimateContextTokens,
	flattenToolHistory,
} from "../extensions/write-prompt-history.ts";
import {
	assistantBase,
	hasProviderSummaryStandIn,
} from "./support/write-prompt-harness.test-support.ts";

function buildHugeSession(agentDir: string): SessionManager {
	const hugeSession = SessionManager.inMemory(agentDir);
	const preCompactId = hugeSession.appendMessage({
		role: "user",
		content: "PRE_COMPACT_DROPPED",
		timestamp: 0,
	});
	hugeSession.appendCompaction(
		"COMPACTION_ANCHOR_SENTINEL: active goal is GPU frame pacing.",
		preCompactId,
		2000,
	);
	hugeSession.appendMessage({
		role: "user",
		content: "EARLY_TURN_SENTINEL check .pi/notes/frame-throughput.md for numbers",
		timestamp: 2,
	});
	for (let i = 0; i < 60; i += 1) {
		hugeSession.appendMessage({
			role: "user",
			content: `MIDDLE_TURN_${i} ${"x".repeat(2000)}`,
			timestamp: 10 + i * 2,
		});
		hugeSession.appendMessage({
			...assistantBase,
			stopReason: "stop",
			content: [{ type: "text", text: `MIDDLE_REPLY_${i} ${"y".repeat(2000)}` }],
			timestamp: 11 + i * 2,
		});
	}
	hugeSession.appendMessage({
		role: "user",
		content: "BEFORE_PASTE_RECENT_SENTINEL must survive before the pasted summary header",
		timestamp: 498,
	});
	hugeSession.appendMessage({
		role: "user",
		content:
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\nPASTED_FAKE_SUMMARY_SENTINEL\n</summary>",
		timestamp: 499,
	});
	hugeSession.appendMessage({
		role: "user",
		content: "RECENT_USER_SENTINEL keep this tail turn",
		timestamp: 500,
	});
	hugeSession.appendMessage({
		...assistantBase,
		stopReason: "stop",
		content: [{ type: "text", text: "RECENT_ASSISTANT_SENTINEL latest answer" }],
		timestamp: 501,
	});
	return hugeSession;
}

await test("truncates giant tool calls/results and emits a single bounded shared note marker", () => {
	const giantToolResult = {
		role: "toolResult" as const,
		toolCallId: "big_bash",
		toolName: "bash",
		content: [
			{
				type: "text" as const,
				text: `HEAD_MARKER_${"A".repeat(2000)} see .pi/notes/tool-middle.md ${"A".repeat(2000)}_TAIL_MARKER`,
			},
			{ type: "image" as const, data: "img-bytes", mimeType: "image/png" },
		],
		isError: false,
		timestamp: 10,
	};
	const giantToolCall = {
		...assistantBase,
		content: [
			{
				type: "toolCall" as const,
				id: "big_write",
				name: "write",
				arguments: {
					path: "big.ts",
					content: `${"B".repeat(1000)} .pi/notes/call-middle.md ${"B".repeat(1000)}`,
				},
			},
		],
		timestamp: 9,
	};
	const rawSnapshot = structuredClone([giantToolCall, giantToolResult]);
	const compactedSmall = compactRewriterPrefix([giantToolCall, giantToolResult]);
	assert.deepEqual(
		[giantToolCall, giantToolResult],
		rawSnapshot,
		"compactRewriterPrefix must not mutate source history",
	);
	assert.equal(compactedSmall.length, 3, "prepends one shared note marker for clipped tool paths");
	assert.match(
		JSON.stringify(compactedSmall[0]),
		/Notes referenced earlier:.*\.pi\/notes\/tool-middle\.md/,
		"shared prefix marker recovers note pointer from clipped tool result even under budget",
	);
	assert.match(
		JSON.stringify(compactedSmall[0]),
		/\.pi\/notes\/call-middle\.md/,
		"shared prefix marker recovers note pointer from clipped toolCall args even under budget",
	);
	assert.match(JSON.stringify(compactedSmall[1]), /\[truncated\]/);
	assert.ok(
		!JSON.stringify(compactedSmall[1]).includes(".pi/notes/call-middle.md"),
		"toolCall clip stays fixed-size instead of appending recovered paths per call",
	);
	assert.match(JSON.stringify(compactedSmall[2]), /HEAD_MARKER/);
	assert.match(JSON.stringify(compactedSmall[2]), /TAIL_MARKER/);
	assert.match(JSON.stringify(compactedSmall[2]), /truncated \d+ chars of bash output/);
	assert.match(JSON.stringify(compactedSmall[2]), /img-bytes/);

	const longPaths = Array.from(
		{ length: 8 },
		(_, idx) => `.pi/notes/${"long-segment-".repeat(10)}note-${idx + 1}.md`,
	).join(" ");
	const notesHeavyCompacted = compactRewriterPrefix([
		{
			...assistantBase,
			content: [
				{
					type: "toolCall" as const,
					id: "notes_call",
					name: "write",
					arguments: { body: `${"X".repeat(600)} ${longPaths}` },
				},
			],
			timestamp: 1,
		},
		{
			role: "toolResult" as const,
			toolCallId: "notes_call",
			toolName: "bash",
			content: [
				{
					type: "text" as const,
					text: `RESULT_HEAD_${"Y".repeat(1500)} ${longPaths} ${"Y".repeat(1500)}_RESULT_TAIL`,
				},
			],
			isError: false,
			timestamp: 2,
		},
	]);
	assert.equal(notesHeavyCompacted.length, 3);
	assert.ok(
		JSON.stringify(notesHeavyCompacted[0]).length <= 800,
		"shared note marker stays bounded even with eight 150-char paths",
	);
	assert.ok(
		JSON.stringify(notesHeavyCompacted[1]).length < 900,
		"clipped tool call stays bounded without per-call path inflation",
	);
	const resultText = JSON.stringify(notesHeavyCompacted[2]);
	assert.ok(
		resultText.includes("RESULT_HEAD_") && resultText.includes("_RESULT_TAIL"),
		"clipped tool result keeps both head and tail intact",
	);
});

await test("preserves boundary slices, exact note-path dedupe, and providerSummary middle notes", () => {
	const oversizedAnchorAndTail = compactRewriterPrefix(
		[
			{
				role: "user",
				content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\nANCHOR_HEAD ${"S".repeat(30_000)} ANCHOR_TAIL\n</summary>`,
				timestamp: 1,
			},
			{ role: "user", content: `DROPPED_MIDDLE ${"M".repeat(20_000)}`, timestamp: 2 },
			{
				role: "user",
				content: `GIANT_NEWEST_HEAD ${"N".repeat(40_000)} GIANT_NEWEST_TAIL`,
				timestamp: 3,
			},
		],
		4_000,
		0,
	);
	assert.ok(
		estimateContextTokens("", oversizedAnchorAndTail) <= 4_150,
		"oversized anchor + single giant newest turn stay within budget",
	);
	const oversizedText = JSON.stringify(oversizedAnchorAndTail);
	assert.ok(oversizedText.includes("ANCHOR_HEAD"), "keeps anchor head");
	assert.ok(oversizedText.includes("GIANT_NEWEST_HEAD"), "keeps newest turn head");
	assert.ok(oversizedText.includes("GIANT_NEWEST_TAIL"), "keeps newest turn tail");
	assert.ok(!oversizedText.includes("DROPPED_MIDDLE"), "omits middle turn");

	const retainedHeadNotes = Array.from(
		{ length: 8 },
		(_, idx) => `.pi/notes/retained-head-${idx + 1}.md`,
	).join(" ");
	const oversizedUserThenShortReply = compactRewriterPrefix(
		[
			{
				role: "user",
				content: `OLD_SKIPPED see .pi/notes/dropped-earlier.md ${"O".repeat(20_000)}`,
				timestamp: 1,
			},
			{
				role: "user",
				content: `BIG_REQUEST_HEAD ${retainedHeadNotes} ${"R".repeat(15_000)} see .pi/notes/boundary-middle.md ${"R".repeat(15_000)} BIG_REQUEST_TAIL`,
				timestamp: 2,
			},
			{
				...assistantBase,
				stopReason: "stop",
				content: [{ type: "text", text: "I found it — line 42." }],
				timestamp: 3,
			},
		],
		4_000,
	);
	assert.ok(
		estimateContextTokens("", oversizedUserThenShortReply) <= 4_150,
		"oversized user request + short reply stays within budget",
	);
	const pairText = JSON.stringify(oversizedUserThenShortReply);
	assert.ok(pairText.includes("I found it — line 42."), "keeps the short assistant reply");
	assert.ok(pairText.includes("BIG_REQUEST_HEAD"), "keeps head of the oversized user request");
	assert.ok(pairText.includes("BIG_REQUEST_TAIL"), "keeps tail of the oversized user request");
	assert.ok(
		pairText.includes(".pi/notes/boundary-middle.md"),
		"preserves note pointer removed from the clipped middle of the boundary user turn",
	);
	assert.ok(
		pairText.includes(".pi/notes/dropped-earlier.md"),
		"preserves dropped-turn note pointer instead of spending the cap on retained head notes",
	);
	assert.ok(!pairText.includes("OLD_SKIPPED"), "still omits earlier turns");

	const exactPathCompacted = compactRewriterPrefix(
		[
			{
				role: "user",
				content: `DROPPED_PLAN see .pi/notes/plan.md ${"P".repeat(20_000)}`,
				timestamp: 1,
			},
			{
				role: "user",
				content: "RETAINED_REVIEW see .pi/notes/plan.md.review.md",
				timestamp: 2,
			},
		],
		2_000,
	);
	const markerText = JSON.stringify(exactPathCompacted[0]);
	assert.ok(
		markerText.includes(".pi/notes/plan.md") && !markerText.includes(".pi/notes/plan.md.review.md"),
		`omission marker must keep exact dropped path .pi/notes/plan.md despite .pi/notes/plan.md.review.md in tail, got: ${markerText}`,
	);

	const oversizedProviderSummarySystem = {
		role: "system" as const,
		content: "system prompt with .pi/notes/system-ignored.md",
		providerSummary: {
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude-opus-5",
			block: {
				type: "compaction",
				content: `PROVIDER_HEAD ${"S".repeat(15_000)} see .pi/notes/provider-summary-middle.md ${"S".repeat(15_000)} PROVIDER_TAIL`,
			},
			timestamp: 42,
		},
		timestamp: 1,
	};
	const providerCompacted = compactRewriterPrefix(
		[
			oversizedProviderSummarySystem,
			{ role: "user", content: `MIDDLE_DROP ${"M".repeat(12_000)}`, timestamp: 2 },
			{ role: "user", content: "LATEST_AFTER_PROVIDER_SUMMARY", timestamp: 3 },
		],
		4_000,
	);
	const providerCompactedText = JSON.stringify(providerCompacted);
	assert.ok(
		!providerCompactedText.includes(".pi/notes/system-ignored.md"),
		"historical system prompt text must never be scanned for note pointers",
	);
	if (hasProviderSummaryStandIn) {
		assert.ok(
			providerCompactedText.includes("PROVIDER_HEAD") &&
				providerCompactedText.includes(".pi/notes/provider-summary-middle.md"),
			"clipped Anthropic providerSummary stand-in recovers its middle note path into the shared marker",
		);
	}
});
await test("bounds large prefixes without treating pasted summaries as structural compaction anchors", () => {
	const hugeSession = buildHugeSession(process.cwd());
	const hugeSnapshot = deferredSessionPrefixSnapshot({ sessionManager: hugeSession }, false);
	assert.equal(
		hugeSnapshot.compactionIndex,
		0,
		"typed compactionSummary entry is tracked structurally before convertToLlm",
	);
	const fullTokens = estimateContextTokens("", flattenToolHistory(hugeSnapshot.messages));
	assert.ok(fullTokens > 50_000, `expected >50k full tokens, got ${fullTokens}`);
	const bounded = compactRewriterPrefix(hugeSnapshot.messages, 8_000, hugeSnapshot.compactionIndex);
	const boundedTokens = estimateContextTokens("", bounded);
	assert.ok(
		boundedTokens <= 8_100,
		`bounded rewriter prefix must stay within budget, got ${boundedTokens}`,
	);
	assert.equal(bounded[0]?.role, "user", "bounded prefix starts with user role");
	const boundedText = JSON.stringify(bounded);
	assert.ok(
		boundedText.includes("COMPACTION_ANCHOR_SENTINEL"),
		"preserves real typed compaction summary",
	);
	assert.ok(
		boundedText.includes("BEFORE_PASTE_RECENT_SENTINEL"),
		"pasted summary header in a user turn must not spoof the anchor or discard fitting turns before it",
	);
	assert.ok(
		boundedText.includes(".pi/notes/frame-throughput.md"),
		"preserves note pointer from dropped earlier turns",
	);
	assert.ok(boundedText.includes("Earlier conversation omitted for prompt rewriting"));
	assert.ok(boundedText.includes("RECENT_USER_SENTINEL"), "preserves recent user turn");
	assert.ok(boundedText.includes("RECENT_ASSISTANT_SENTINEL"), "preserves recent assistant turn");
	assert.ok(!boundedText.includes("EARLY_TURN_SENTINEL"), "drops bulky earlier turns");
});
