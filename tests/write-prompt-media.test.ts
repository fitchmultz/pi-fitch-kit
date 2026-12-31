import assert from "node:assert/strict";
import { test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { omittedMediaModalities } from "../extensions/write-prompt-config.ts";
import {
	compactRewriterPrefix,
	estimateContextTokens,
} from "../extensions/write-prompt-history.ts";
import {
	assistantBase,
	createRemappedBindings,
	createWritePromptHarness,
	journalFixture,
	type WidgetFactory,
	withKeybindings,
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
await test("prices deferred screenshots and non-image media per writer modality across commands and preview", async (t) => {
	const harness = await createWritePromptHarness(t);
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
