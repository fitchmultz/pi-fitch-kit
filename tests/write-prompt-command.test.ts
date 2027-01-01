import assert from "node:assert/strict";
import { test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { boxedTask } from "../extensions/write-prompt.ts";
import { clipboardFixture } from "./support/copy-message-harness.test-support.ts";
import {
	checkHeadless,
	createWritePromptHarness,
	expectedReframeMessage,
	journalFixture,
	type SavedDraft,
	withWritePromptConfig,
	writerText,
} from "./support/write-prompt-harness.test-support.ts";

await test("boxes the entire request with a delimiter that cannot collide with its contents", () => {
	const source = "Keep >>> and <<<1 literally.";
	const task = boxedTask("Rewrite", source);
	const [, body] = task.split("\n\n");
	assert.ok(body !== undefined);
	const [open, enclosed, close] = body.split("\n");
	assert.ok(open !== undefined && close !== undefined);
	assert.equal(enclosed, source);
	assert.ok(!source.includes(open) && !source.includes(close));
});

await test("empty writer input does not call a provider; headless commands explain the UI requirement", async (t) => {
	const harness = await createWritePromptHarness(t);
	for (const command of [
		"draft",
		"ambitious",
		"unreasonable",
		"ste",
		"reframe",
		"reframe-ambitious",
		"xqc",
		"side-question",
	]) {
		await harness.writerCommand(command).handler(
			"",
			harness.ctx({
				modelRegistry: {
					complete: async () => assert.fail("empty commands must not call the writer"),
				},
			}),
		);
		assert.match(harness.notices.at(-1) ?? "", new RegExp(`Usage: /${command} <text>`));
	}
	await checkHeadless(t, harness, "draft", "rewrite me");
	await checkHeadless(t, harness, "side-question", "answer me");
	assert.equal(harness.getSent(), undefined);
});

await test("preserves dialog on synchronous send failure and restores saved original even with broken config", async (t) => {
	const harness = await createWritePromptHarness(t);
	harness.setSendFailure(new Error("send unavailable"));
	let attempts = 0;
	const original = "original input\nwith a second line  ";
	try {
		await harness.writerCommand("draft").handler(
			original,
			harness.ctx({
				ui: {
					...harness.baseUi,
					select: async (title: string) => {
						assert.equal(title, "better prompt");
						if (++attempts === 2) {
							assert.equal(harness.getSent(), undefined);
							assert.equal(harness.notices.at(-1), "send unavailable");
							assert.deepEqual(harness.savedDrafts.at(-1)?.data, {
								source: original,
								draft: title,
							});
							harness.setSendFailure(undefined);
						}
						assert.ok(attempts <= 2, "retry must finish");
						return "Accept";
					},
				},
			}),
		);
	} finally {
		harness.setSendFailure(undefined);
	}
	assert.equal(attempts, 2);
	assert.equal(harness.getSent(), "better prompt");

	let restored: string | undefined;
	const recovery = harness.ctx({
		modelRegistry: {
			complete: () => {
				throw new Error("recovery must not rewrite");
			},
		},
		ui: {
			...harness.baseUi,
			select: async (title: string) => {
				assert.equal(title, "better prompt");
				return "Restore original";
			},
			setEditorText: (text: string) => {
				restored = text;
			},
		},
	});
	recovery.sessionManager.getBranch = () => harness.savedDrafts;
	await harness.writerCommand("draft").handler("", recovery);
	assert.equal(restored, `/draft ${original}`);
	assert.equal(harness.notices.at(-1), "Original restored to editor");

	await withWritePromptConfig(harness.agentDir, "invalid json", async () => {
		restored = undefined;
		await harness.writerCommand("draft").handler("", recovery);
		assert.equal(
			restored,
			`/draft ${original}`,
			"saved recovery does not require a working writer configuration",
		);
	});
});
await test("accepting a draft after Tweak sends the revised draft", async (t) => {
	const harness = await createWritePromptHarness(t);
	const seen: number[] = [];
	const seenUserOrigins: unknown[][] = [];
	let step = 0;
	await harness.writerCommand("draft").handler(
		"first draft",
		harness.ctx({
			modelRegistry: {
				find: () => {
					return;
				},
				hasConfiguredAuth: () => true,
				complete: async (_model: unknown, context: { messages: unknown[] }) => {
					seen.push(context.messages.length);
					seenUserOrigins.push(
						context.messages
							.filter(
								(message): message is { role: string; origin?: unknown } =>
									typeof message === "object" &&
									message !== null &&
									"role" in message &&
									message.role === "user",
							)
							.map((message) => message.origin),
					);
					return {
						role: "assistant",
						content: [{ type: "text", text: `v${seen.length}` }],
						stopReason: "stop",
					};
				},
			},
			ui: {
				...harness.baseUi,
				editor: async (title: string) => {
					if (title === "Tweak notes") {
						return "shorter";
					}
					return;
				},
				select: async () => {
					step += 1;
					return step === 1 ? "Tweak" : "Accept";
				},
			},
		}),
	);
	assert.deepEqual(seen, [1, 3]);
	assert.deepEqual(seenUserOrigins, [
		[{ kind: "extension", name: "write-prompt" }],
		[
			{ kind: "extension", name: "write-prompt" },
			{ kind: "extension", name: "write-prompt" },
		],
	]);
	assert.equal(harness.getSent(), "v2");
	assert.deepEqual(harness.getSendOptions(), { origin: { kind: "human" } });
});

await test("a failed /unreasonable Tweak keeps the original draft in review without sending it", async (t) => {
	const harness = await createWritePromptHarness(t);
	let revisionCalls = 0;
	let reviewCalls = 0;
	await harness.writerCommand("unreasonable").handler(
		"review only; do not edit",
		harness.ctx({
			modelRegistry: {
				complete: async () =>
					++revisionCalls === 1
						? {
								role: "assistant",
								content: [{ type: "text", text: "retained unreasonable draft" }],
								stopReason: "stop",
							}
						: {
								...piAi.fauxAssistantMessage("", { stopReason: "error" }),
								role: "assistant",
								content: [{ type: "text", text: "partial" }],
								stopReason: "error",
								errorMessage: "revision unavailable",
							},
			},
			ui: {
				...harness.baseUi,
				editor: async () => "make the review more exacting",
				select: async (title: string) => {
					assert.equal(title, "retained unreasonable draft");
					return ++reviewCalls === 1 ? "Tweak" : "Deny";
				},
			},
		}),
	);
	assert.equal(revisionCalls, 2);
	assert.equal(reviewCalls, 2);
	assert.ok(harness.notices.includes("revision unavailable"));
	assert.equal(harness.getSent(), undefined);
});

for (const [stage, stopAt] of [
	["extraction", 1],
	["composition", 2],
] as const) {
	await test(`aborting /xqc during ${stage} never opens review or sends a draft`, async (t) => {
		const harness = await createWritePromptHarness(t);
		let calls = 0;
		await harness.writerCommand("xqc").handler(
			"make this obvious",
			harness.ctx({
				modelRegistry: {
					complete: async () =>
						piAi.fauxAssistantMessage("private notes", {
							stopReason: ++calls === stopAt ? "aborted" : "stop",
						}),
				},
				ui: {
					...harness.baseUi,
					select: async () => assert.fail("intermediate notes reached the draft dialog"),
				},
			}),
		);
		assert.equal(calls, stopAt);
		assert.equal(harness.getSent(), undefined);
	});
}

await test("replaces unsupported BMP images and attaches onPayload guard without mutating history", async (t) => {
	const harness = await createWritePromptHarness(t);
	for (const role of ["user", "toolResult"] as const) {
		const imageCapture: Array<{ type?: string; mimeType?: string; text?: string }> = [];
		const content = [
			{
				type: "image" as const,
				data: "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAAD/AA==",
				mimeType: "image/bmp",
			},
		];
		const history: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message:
					role === "toolResult"
						? {
								role,
								toolCallId: "image",
								toolName: "browser",
								isError: false,
								content,
								timestamp: 1,
							}
						: { role, content, timestamp: 1 },
			},
		];
		const saved = structuredClone(history);
		harness.resetState();
		await harness.writerCommand("draft").handler(
			"after image",
			harness.ctx({
				model: { id: "claude-opus-5", provider: "anthropic", api: "anthropic-messages" },
				sessionManager: journalFixture(history, "u1"),
				modelRegistry: {
					find: () => {
						return;
					},
					hasConfiguredAuth: () => true,
					complete: async (_model, context, options) => {
						const message = context.messages[0];
						assert.ok(message?.role === "user" && typeof message.content !== "string");
						imageCapture.push(...message.content);
						assert.equal(
							typeof options.onPayload,
							"function",
							"nested writer calls must guard the serialized payload",
						);
						return {
							role: "assistant",
							content: [{ type: "text", text: "better prompt" }],
							stopReason: "stop",
						};
					},
				},
				ui: {
					...harness.baseUi,
					select: async () => "Accept",
				},
			}),
		);
		assert.equal(
			imageCapture.some((part) => part.type === "image"),
			false,
		);
		assert.match(
			imageCapture.map((part) => part.text ?? "").join("\n"),
			/does not support this image type/,
		);
		assert.deepEqual(history, saved, "writer image preparation must not rewrite saved history");
	}
});

await test("cancelling review silently dismisses a draft or answer", async (t) => {
	const harness = await createWritePromptHarness(t);
	for (const command of ["draft", "side-question"]) {
		await harness.writerCommand(command).handler("test request", harness.ctx());
		assert.deepEqual(harness.notices, []);
		assert.equal(harness.getSent(), undefined);
	}
});

await test("Tweak and clipboard preserve delimiter-like content in recovered reframe drafts", async (t) => {
	const clipboard = clipboardFixture(t);
	const harness = await createWritePromptHarness(t);
	const source =
		"  keep leading spaces\n\nMy original prompt (verbatim, authoritative):\nReframed prompt (AI interpretation).\n<<<literal>>>  \n";
	const draft =
		"Reframed prompt (AI interpretation).\n  indented body\n\nMy original prompt (verbatim, authoritative):\nembedded delimiter";

	for (const command of ["reframe", "reframe-ambitious"]) {
		const savedType = `fitch-kit.${command}`;
		const branch: SavedDraft[] = [
			{ type: "custom", customType: savedType, data: { source, draft } },
		];
		const sessionManager = { getBranch: () => branch, getLeafId: () => null };
		const tightened = `${draft}\n${command} tightened body`;
		const expected = expectedReframeMessage(source, tightened);
		const previews: string[] = [];
		const tweakTasks: string[] = [];
		const actions = ["Tweak", "Tweak", "Copy prompt", "Accept"];
		harness.resetState();
		const handler = harness.writerCommand(command).handler;
		await handler(
			"",
			harness.ctx({
				sessionManager,
				modelRegistry: {
					complete: async (_model, context) => {
						tweakTasks.push(writerText(context.messages.at(-1)));
						return tweakTasks.length === 1
							? piAi.fauxAssistantMessage(tightened)
							: {
									...piAi.fauxAssistantMessage("", { stopReason: "error" }),
									errorMessage: "tweak outage",
								};
					},
				},
				ui: {
					...harness.baseUi,
					editor: async () => "tighten",
					select: async (title: string) => {
						previews.push(title);
						return actions.shift();
					},
				},
			}),
		);
		assert.equal(tweakTasks.length, 2);
		for (const [index, body] of [draft, tightened].entries()) {
			assert.equal(
				tweakTasks[index]?.endsWith(
					`\n\n<<<1\nOriginal request:\n${source}\n\nCurrent draft:\n${body}\n\nRevision notes:\ntighten\n>>>1`,
				),
				true,
				`${command}: Tweak receives only exact source, body and revision notes`,
			);
		}
		assert.deepEqual(previews, [
			expectedReframeMessage(source, draft),
			expected,
			expected,
			expected,
		]);
		assert.equal(clipboard.text(), expected);
		assert.equal(harness.getSent(), expected);
		const saved = harness.savedDrafts.at(-1);
		assert.ok(saved !== undefined);
		assert.deepEqual(saved, {
			type: "custom",
			customType: savedType,
			data: { source, draft: tightened },
		});

		branch.push(saved);
		let restored: string | undefined;
		await handler(
			"",
			harness.ctx({
				sessionManager,
				ui: {
					...harness.baseUi,
					select: async (title: string) => {
						assert.equal(title, expected, `${command}: second reopen must not double-wrap`);
						return "Restore original";
					},
					setEditorText: (text: string) => {
						restored = text;
					},
				},
			}),
		);
		assert.equal(restored, `/${command} ${source}`, `${command}: exact restore`);
	}
});
