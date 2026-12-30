import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	deferredSessionPrefixSnapshot,
	omittedMediaModalities,
} from "../extensions/write-prompt-config.ts";
import {
	compactRewriterPrefix,
	estimateContextTokens,
	flattenToolHistory,
} from "../extensions/write-prompt-history.ts";
import {
	assistantBase,
	claudeWriter,
	createRemappedBindings,
	createWritePromptHarness,
	googleWriter,
	hasProviderSummaryStandIn,
	journalFixture,
	type WidgetFactory,
	withKeybindings,
	withWritePromptConfig,
	writerText,
} from "./support/write-prompt-harness.test-support.ts";

const nonImageMime = {
	audio: "audio/wav",
	video: "video/mp4",
	document: "application/pdf",
} as const;

function nonImageBlock(type: "audio" | "video" | "document"): piAi.ImageContent {
	const block: piAi.ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
	Reflect.set(block, "type", type);
	Reflect.set(block, "mimeType", nonImageMime[type]);
	if (type === "document") {
		Reflect.set(block, "filename", "spec.pdf");
	}
	return block;
}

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

await describe("write-prompt prefix compaction, media pricing, and /reframe routing", async () => {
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
		assert.equal(
			compactedSmall.length,
			3,
			"prepends one shared note marker for clipped tool paths",
		);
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
			markerText.includes(".pi/notes/plan.md") &&
				!markerText.includes(".pi/notes/plan.md.review.md"),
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

	await test("prices omitted media blocks as short placeholders and preserves boundary media placeholders", () => {
		const mediaMessages: piAi.Message[] = [
			{
				role: "user",
				content: [nonImageBlock("audio"), nonImageBlock("video"), nonImageBlock("document")],
				timestamp: 1,
			},
		];
		assert.equal(
			estimateContextTokens("", mediaMessages, omittedMediaModalities(["text"])),
			12,
			"text-only estimate must price omitted audio/video/document blocks as short placeholders",
		);

		const mediaCompacted = compactRewriterPrefix(
			[
				{ role: "user", content: "KEEP_BEFORE_MEDIA_SENTINEL", timestamp: 1 },
				...Array.from({ length: 8 }, (_, idx) => ({
					role: "user" as const,
					content: [nonImageBlock("audio"), nonImageBlock("video"), nonImageBlock("document")],
					timestamp: 10 + idx,
				})),
			],
			2_000,
			undefined,
			omittedMediaModalities(["text"]),
		);
		assert.ok(
			JSON.stringify(mediaCompacted).includes("KEEP_BEFORE_MEDIA_SENTINEL"),
			"compactRewriterPrefix must not drop earlier text due to omitted audio/video/document blocks",
		);
		assert.equal(
			estimateContextTokens("", mediaCompacted, omittedMediaModalities(["text"])) < 200,
			true,
			"compacted text-only media prefix stays well under 200 tokens",
		);

		const imageOnlyBoundary = compactRewriterPrefix(
			[
				{
					role: "user",
					content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
					timestamp: 1,
				},
			],
			300,
		);
		assert.deepEqual(imageOnlyBoundary, [
			{ role: "user", content: [{ type: "text", text: "[image omitted]" }], timestamp: 1 },
		]);

		const mixedBoundary = compactRewriterPrefix(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: `MIXED_HEAD ${"R".repeat(2_000)} MIXED_TAIL` },
						{ type: "image", mimeType: "image/png", data: "AAAA" },
					],
					timestamp: 2,
				},
			],
			600,
		);
		const mixedText = JSON.stringify(mixedBoundary);
		assert.ok(mixedText.includes("MIXED_HEAD"));
		assert.ok(mixedText.includes("[truncated"));
		assert.ok(mixedText.includes("[image omitted]"));
		assert.ok(!mixedText.includes('"text":""'));
		assert.ok(estimateContextTokens("", mixedBoundary) <= 600);
	});

	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	await test("tracks structural compaction anchors, bounds 60k rewriter prefixes, and keeps full /side-question history", async () => {
		const hugeSession = buildHugeSession(harness.agentDir);
		const hugeSnapshot = deferredSessionPrefixSnapshot({ sessionManager: hugeSession }, false);
		assert.equal(
			hugeSnapshot.compactionIndex,
			0,
			"typed compactionSummary entry is tracked structurally before convertToLlm",
		);
		const fullTokens = estimateContextTokens("", flattenToolHistory(hugeSnapshot.messages));
		assert.ok(fullTokens > 50_000, `expected >50k full tokens, got ${fullTokens}`);
		const bounded = compactRewriterPrefix(
			hugeSnapshot.messages,
			8_000,
			hugeSnapshot.compactionIndex,
		);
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

		const hugeLeaf = hugeSession.getLeafId();
		assert.ok(hugeLeaf !== null, "hugeSession leaf missing");
		const hugeFixture = journalFixture(hugeSession.getBranch(), hugeLeaf);
		for (const command of [
			"xqc",
			"draft",
			"ambitious",
			"unreasonable",
			"ste",
			"reframe",
			"side-question",
		]) {
			const seenPayloads: piAi.Message[][] = [];
			harness.resetState();
			await harness.writerCommand(command).handler(
				"fix that bottleneck",
				harness.ctx({
					sessionManager: hugeFixture,
					modelRegistry: {
						find: () => undefined,
						hasConfiguredAuth: () => true,
						complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
							seenPayloads.push(context.messages);
							return {
								...piAi.fauxAssistantMessage("ok draft", { stopReason: "stop" }),
								provider: "xai",
								model: "grok-4.6",
							};
						},
					},
					ui: {
						...harness.baseUi,
						select: async () => (command === "side-question" ? "Dismiss" : "Deny"),
					},
				}),
			);
			const firstCall = seenPayloads[0];
			assert.ok(firstCall !== undefined, `${command} made a completion request`);
			const tokens = estimateContextTokens("", firstCall);
			const serialized = JSON.stringify(firstCall);
			if (command === "side-question") {
				assert.ok(
					tokens > 50_000 && serialized.includes("EARLY_TURN_SENTINEL"),
					"/side-question must retain full-session history",
				);
			} else {
				assert.ok(tokens <= 26_000, `/${command} must bound rewriter prefix tokens, got ${tokens}`);
				assert.ok(serialized.includes("COMPACTION_ANCHOR_SENTINEL"), `/${command} keeps summary`);
				assert.ok(serialized.includes("RECENT_ASSISTANT_SENTINEL"), `/${command} keeps tail`);
				assert.ok(!serialized.includes("EARLY_TURN_SENTINEL"), `/${command} omits old turns`);
			}
		}
	});

	await test("prices deferred screenshots and non-image media per writer modality across commands and preview", async () => {
		const screenshotSession = SessionManager.inMemory(harness.agentDir);
		screenshotSession.appendMessage({
			role: "user",
			content: "PRE_SCREENSHOT_REQUEST_SENTINEL fix the flaky viewport resize",
			timestamp: 1,
		});
		for (let i = 0; i < 25; i += 1) {
			screenshotSession.appendMessage({
				role: "user",
				content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
				timestamp: 10 + i,
			});
		}
		screenshotSession.appendMessage({
			...assistantBase,
			stopReason: "stop",
			content: [{ type: "text", text: "Looks like the dock reserve is off by one." }],
			timestamp: 100,
		});
		const screenshotLeaf = screenshotSession.getLeafId();
		assert.ok(screenshotLeaf !== null);
		let textOnlyMessages: piAi.Message[] | undefined;
		harness.resetState();
		await harness.writerCommand("xqc").handler(
			"fix that",
			harness.ctx({
				model: { id: "text-only-writer", provider: "test", input: ["text"], reasoning: true },
				sessionManager: journalFixture(screenshotSession.getBranch(), screenshotLeaf),
				modelRegistry: {
					find: () => undefined,
					hasConfiguredAuth: () => true,
					complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
						textOnlyMessages ??= context.messages;
						return {
							...piAi.fauxAssistantMessage("ok", { stopReason: "stop" }),
							provider: "test",
							model: "text-only-writer",
						};
					},
				},
				ui: { ...harness.baseUi, select: async () => "Deny" },
			}),
		);
		assert.ok(textOnlyMessages !== undefined);
		assert.ok(
			JSON.stringify(textOnlyMessages).includes("PRE_SCREENSHOT_REQUEST_SENTINEL"),
			"text-only writer must not evict the preceding text request because of deferred screenshots",
		);
		assert.equal(
			textOnlyMessages.filter(
				(msg) =>
					msg.role === "user" &&
					Array.isArray(msg.content) &&
					msg.content.some((part) => part.type === "image"),
			).length,
			25,
			"image-only turns stay intact for Pi's native text-only placeholder conversion",
		);
		assert.ok(
			estimateContextTokens("", textOnlyMessages, omittedMediaModalities(["text"])) < 2_000,
			"text-only token estimate prices deferred images as placeholders, not vision tiles",
		);

		const nonImageSession = SessionManager.inMemory(harness.agentDir);
		nonImageSession.appendMessage({
			role: "user",
			content: "PRE_MEDIA_REQUEST_SENTINEL summarize the attached clip",
			timestamp: 1,
		});
		for (let i = 0; i < 8; i += 1) {
			nonImageSession.appendMessage({
				role: "user",
				content: [nonImageBlock("audio"), nonImageBlock("video"), nonImageBlock("document")],
				timestamp: 10 + i,
			});
		}
		nonImageSession.appendMessage({
			...assistantBase,
			stopReason: "stop",
			content: [{ type: "text", text: "Got it, reviewing the recording." }],
			timestamp: 100,
		});
		const nonImageLeaf = nonImageSession.getLeafId();
		assert.ok(nonImageLeaf !== null);
		for (const input of [["text"], ["text", "image"], ["text", "image", "document"]] as const) {
			let capturedMediaPrefix: piAi.Message[] | undefined;
			harness.resetState();
			await harness.writerCommand("xqc").handler(
				"summarize that",
				harness.ctx({
					model: { id: `writer-${input.join("-")}`, provider: "test", input, reasoning: true },
					sessionManager: journalFixture(nonImageSession.getBranch(), nonImageLeaf),
					modelRegistry: {
						find: () => undefined,
						hasConfiguredAuth: () => true,
						getAvailable: () => [],
						complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
							capturedMediaPrefix ??= context.messages;
							return {
								...piAi.fauxAssistantMessage("ok", { stopReason: "stop" }),
								provider: "test",
								model: "media-writer",
							};
						},
					},
					ui: { ...harness.baseUi, select: async () => "Deny" },
				}),
			);
			assert.ok(capturedMediaPrefix !== undefined);
			assert.ok(
				JSON.stringify(capturedMediaPrefix).includes("PRE_MEDIA_REQUEST_SENTINEL"),
				`writer with input ${JSON.stringify(input)} must not evict text because of omitted non-image media`,
			);
		}

		const bindings = createRemappedBindings();
		await withKeybindings(bindings, async () => {
			const imagePlusNonImage: piAi.Message[] = [
				{
					role: "user",
					content: [
						{ type: "image", mimeType: "image/png", data: "AAAA" },
						nonImageBlock("audio"),
						nonImageBlock("video"),
						nonImageBlock("document"),
					],
					timestamp: 1,
				},
			];
			let visionWithOmittedMediaTokens: number | undefined;
			let promptTokens: number | undefined;
			harness.resetState();
			await harness.writerCommand("draft").handler(
				"check omitted media estimate",
				harness.ctx({
					mode: "tui",
					model: {
						id: "vision-only",
						provider: "test",
						input: ["text", "image"],
						reasoning: true,
					},
					getSystemPrompt: () => "",
					sessionManager: journalFixture(
						imagePlusNonImage.map((message, idx) => ({
							type: "message" as const,
							id: `m${idx}`,
							parentId: null,
							timestamp: "2026-01-01T00:00:00.000Z",
							message,
						})),
						"m0",
					),
					modelRegistry: {
						find: () => undefined,
						hasConfiguredAuth: () => true,
						getAvailable: () => [],
						complete: async (_model, context) => {
							promptTokens = estimateContextTokens(
								context.systemPrompt ?? "",
								context.messages.slice(1),
							);
							return {
								...piAi.fauxAssistantMessage("drafted", { stopReason: "stop" }),
								provider: "test",
								model: "vision-only",
							};
						},
					},
					ui: {
						...harness.baseUi,
						custom: (factory: WidgetFactory) =>
							new Promise((resolve) => {
								const widget = factory(
									{ requestRender: () => undefined, terminal: { rows: 20 } },
									{ fg: (_color: string, text: string) => text },
									bindings,
									(value: unknown) => {
										if (typeof widget.dispose === "function") {
											widget.dispose();
										}
										resolve(value);
									},
								);
								const rendered = widget.render(120).join("\n");
								const match = /~([\d.]+)k tok/.exec(rendered);
								if (match !== null) {
									visionWithOmittedMediaTokens = Number(match[1]);
									if (typeof widget.dispose === "function") {
										widget.dispose();
									}
									resolve("Deny");
								}
							}),
					},
				}),
			);
			assert.ok(promptTokens !== undefined);
			assert.equal(
				visionWithOmittedMediaTokens,
				Math.round((promptTokens + 1_200 + 12) / 100) / 10,
				"preview prices one image and three omitted media placeholders in addition to the prompt",
			);
		});
	});

	await test("/reframe always uses active session model and thinking level, bypassing defaults and write-prompt.json", async () => {
		const rewriteSource = "Search misses obvious results.\n>>> search('alpha')";
		const sourceBox = `\n\n<<<1\n${rewriteSource}\n>>>1`;
		let ambitiousTask: string | undefined;
		harness.resetState();
		await harness.writerCommand("ambitious").handler(
			rewriteSource,
			harness.ctx({
				modelRegistry: {
					find: () => undefined,
					hasConfiguredAuth: () => true,
					complete: async (_model, context) => {
						ambitiousTask = writerText(context.messages.at(-1));
						return {
							role: "assistant",
							content: [{ type: "text", text: "ambitious prompt" }],
							stopReason: "stop",
						};
					},
				},
				ui: { ...harness.baseUi, select: async () => "Deny" },
			}),
		);

		const sessionModel = {
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			provider: "chatgpt-rotate",
			reasoning: true,
		};
		const sessionSystem =
			"You are pi.\n\n<model>\nYou are powered by the model GPT-6.3 Astra (id: gpt-6.3-astra, provider: chatgpt-rotate).\n</model>";
		const reframeModels: Array<{
			provider: string;
			id: string;
			thinking?: string;
			prompt: string;
		}> = [];
		harness.resetState();
		await withWritePromptConfig(
			harness.agentDir,
			{
				provider: "anthropic",
				model: "claude-opus-5-5",
				thinkingLevel: "low",
			},
			async () => {
				await harness.writerCommand("reframe").handler(
					rewriteSource,
					harness.ctx({
						model: sessionModel,
						thinkingLevel: "medium",
						getSystemPrompt: () => sessionSystem,
						getSystemPromptOptions: () => ({ cwd: "/repo", sections: {} }),
						modelRegistry: {
							find: (provider: string, id: string) =>
								[googleWriter, claudeWriter].find(
									(candidate) => candidate.provider === provider && candidate.id === id,
								),
							hasConfiguredAuth: () => true,
							getAvailable: () => [googleWriter, claudeWriter],
							complete: async (model, context, options) => {
								const prompt = writerText(context.messages.at(-1));
								reframeModels.push({
									provider: model.provider,
									id: model.id,
									...(options.reasoning === undefined ? {} : { thinking: options.reasoning }),
									prompt,
								});
								return {
									...piAi.fauxAssistantMessage("Search has low recall.", {
										stopReason: "stop",
									}),
									provider: model.provider,
									model: model.id,
								};
							},
						},
						ui: {
							...harness.baseUi,
							select: async () => "Accept",
						},
					}),
				);
			},
		);
		assert.equal(reframeModels.length, 1, "/reframe must call only the active session model");
		const [reframeCall] = reframeModels;
		assert.ok(reframeCall !== undefined, "/reframe call record missing");
		assert.equal(reframeCall.provider, "chatgpt-rotate");
		assert.equal(reframeCall.id, "gpt-6.3-astra");
		assert.equal(reframeCall.thinking, "medium");
		assert.ok(reframeCall.prompt.endsWith(sourceBox));
		assert.notEqual(reframeCall.prompt, ambitiousTask, "the two modes need distinct guidance");
		assert.equal(harness.getSent(), "Search has low recall.");

		harness.resetState();
		await harness.writerCommand("reframe").handler(
			"no model test",
			harness.ctx({
				model: undefined,
				modelRegistry: {
					find: () => googleWriter,
					hasConfiguredAuth: () => true,
					getAvailable: () => [googleWriter],
					complete: () => assert.fail("No writer call without a selected model"),
				},
			}),
		);
		assert.equal(
			harness.notices[0],
			"No model selected",
			"/reframe fails cleanly without falling back to default writers when no session model is active",
		);
	});
});
