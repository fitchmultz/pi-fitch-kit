import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { boxedTask } from "../extensions/write-prompt.ts";
import {
	assistantBase,
	checkHeadless,
	createWritePromptHarness,
	journalFixture,
	rewriteStyle,
	withWritePromptConfig,
	writerText,
} from "./support/write-prompt-harness.test-support.ts";

await describe("write-prompt commands, recovery, tweak loops, and side-question", async () => {
	await test("boxedTask selects collision-safe fence delimiters", () => {
		assert.match(
			boxedTask("Do not answer the text.", "did you cut a new GH release"),
			/<<<\ndid you cut a new GH release\n>>>/s,
		);
		assert.match(boxedTask("x", "foo\n>>>\nbar"), /<<<1\nfoo\n>>>\nbar\n>>>1/s);
		assert.match(boxedTask("x", "has <<<1 and >>>1"), /<<<2\nhas <<<1 and >>>1\n>>>2/s);
	});

	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	await test("enforces empty usage, headless UI guards, and idle/busy Accept/Deny delivery", async () => {
		harness.resetState();
		await harness.writerCommand("draft").handler("", harness.ctx());
		assert.equal(harness.notices[0], "Usage: /draft <text>");
		assert.equal(harness.getSent(), undefined);

		await checkHeadless(harness, "draft", "do the thing");
		await checkHeadless(harness, "draft", "");
		await checkHeadless(harness, "side-question", "private question");

		harness.resetState();
		await harness.writerCommand("draft").handler(
			"do the thing",
			harness.ctx({
				ui: {
					...harness.baseUi,
					select: async () => "Accept",
				},
			}),
		);
		assert.equal(harness.getSent(), "better prompt");
		assert.equal(harness.getSendOptions(), undefined, "idle acceptance keeps normal delivery");

		harness.resetState();
		await harness.writerCommand("draft").handler(
			"do the thing",
			harness.ctx({
				ui: {
					...harness.baseUi,
					select: async () => "Deny",
				},
			}),
		);
		assert.equal(harness.getSent(), undefined);

		harness.resetState();
		let idleNow = true;
		await harness.writerCommand("draft").handler(
			"busy acceptance",
			harness.ctx({
				isIdle: () => idleNow,
				ui: {
					...harness.baseUi,
					select: async () => {
						idleNow = false;
						return "Accept";
					},
				},
			}),
		);
		assert.equal(
			harness.getSent(),
			"better prompt",
			"Accept must not discard a draft when the agent becomes busy",
		);
		assert.deepEqual(harness.getSendOptions(), { deliverAs: "steer" });

		harness.resetState();
		await harness.writerCommand("draft").handler(
			"already busy",
			harness.ctx({
				isIdle: () => false,
				ui: { ...harness.baseUi, select: async () => "Accept" },
			}),
		);
		assert.equal(harness.getSent(), "better prompt");
		assert.deepEqual(harness.getSendOptions(), { deliverAs: "steer" });
	});

	await test("preserves dialog on synchronous send failure and restores saved original even with broken config", async () => {
		harness.resetState();
		harness.savedDrafts.length = 0;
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

	await test("guards rewrite flavors, exercises /ambitious boxing and per-command recovery isolation", async () => {
		for (const command of ["ambitious", "unreasonable", "ste", "reframe", "xqc"]) {
			harness.resetState();
			await harness.writerCommand(command).handler("", harness.ctx());
			assert.equal(harness.notices[0], `Usage: /${command} <text>`);
			assert.equal(harness.getSent(), undefined, "an empty rewrite must not send");
			await checkHeadless(harness, command, "no UI");
		}

		harness.resetState();
		const rewriteSource = "Search misses obvious results.\n>>> search('alpha')";
		const sourceBox = `\n\n<<<1\n${rewriteSource}\n>>>1`;
		let ambitiousTask: string | undefined;
		await harness.writerCommand("ambitious").handler(
			rewriteSource,
			harness.ctx({
				modelRegistry: {
					find: () => {
						return;
					},
					hasConfiguredAuth: () => true,
					complete: async (_model, context) => {
						ambitiousTask = writerText(context.messages.at(-1));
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
		assert.ok(ambitiousTask !== undefined);
		assert.ok(ambitiousTask.endsWith(sourceBox));
		assert.doesNotMatch(
			ambitiousTask,
			/1,?800/,
			"ambitious instruction must not impose a 1,800-character ceiling",
		);
		assert.equal(harness.getSent(), "better prompt");
		assert.equal(harness.getSendOptions(), undefined, "idle acceptance keeps normal delivery");

		harness.resetState();
		let ambitiousIdle = true;
		await harness.writerCommand("ambitious").handler(
			"busy raise",
			harness.ctx({
				isIdle: () => ambitiousIdle,
				ui: {
					...harness.baseUi,
					select: async () => {
						ambitiousIdle = false;
						return "Accept";
					},
				},
			}),
		);
		assert.equal(
			harness.getSent(),
			"better prompt",
			"Accept must not discard an ambitious draft when the agent becomes busy",
		);
		assert.deepEqual(harness.getSendOptions(), { deliverAs: "steer" });

		harness.resetState();
		let ambitiousRestored: string | undefined;
		const ambitiousOriginal = "ambitious original input";
		harness.savedDrafts.push({
			type: "custom",
			customType: "fitch-kit.ambitious",
			data: { source: ambitiousOriginal, draft: "ambitious prompt" },
		});
		const ambitiousRecovery = harness.ctx({
			modelRegistry: {
				complete: () => {
					throw new Error("ambitious recovery must not rewrite");
				},
			},
			ui: {
				...harness.baseUi,
				select: async (title: string) => {
					assert.equal(title, "ambitious prompt");
					return "Restore original";
				},
				setEditorText: (text: string) => {
					ambitiousRestored = text;
				},
			},
		});
		ambitiousRecovery.sessionManager.getBranch = () => harness.savedDrafts;
		await harness.writerCommand("ambitious").handler("", ambitiousRecovery);
		assert.equal(ambitiousRestored, `/ambitious ${ambitiousOriginal}`);
		assert.equal(harness.notices.at(-1), "Original restored to editor");

		harness.resetState();
		let draftSawAmbitious: string | undefined;
		const draftIsolation = harness.ctx({
			modelRegistry: {
				complete: () => {
					throw new Error("isolation must not rewrite");
				},
			},
			ui: {
				...harness.baseUi,
				select: async () => "Deny",
				setEditorText: (text: string) => {
					draftSawAmbitious = text;
				},
			},
		});
		draftIsolation.sessionManager.getBranch = () => {
			const entry = harness.savedDrafts.findLast(
				(draft) => draft.customType === "fitch-kit.ambitious",
			);
			return entry === undefined ? [] : [entry];
		};
		await harness.writerCommand("draft").handler("", draftIsolation);
		assert.equal(
			harness.notices[0],
			"Usage: /draft <text>",
			"saved /ambitious entries must not reopen as /draft",
		);
		assert.equal(draftSawAmbitious, undefined);
	});

	await test("handles Tweak revisions, failed /unreasonable Tweak retention, and /xqc aborts", async () => {
		const seen: number[] = [];
		let step = 0;
		harness.resetState();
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
		assert.equal(harness.getSent(), "v2");

		harness.resetState();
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

		for (const stopAt of [1, 2]) {
			let calls = 0;
			harness.resetState();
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
		}
	});

	await test("captures /draft and /side-question prompt payloads, follow-ups, and cancel notices", async () => {
		const captured: Array<{
			systemPrompt: string | undefined;
			messages: Array<{ role?: string; content?: unknown }>;
			cacheRetention: string | undefined;
			reasoningSummary: unknown;
		}> = [];
		harness.resetState();
		await harness.writerCommand("draft").handler(
			"do the thing",
			harness.ctx({
				sessionManager: journalFixture(
					[
						{
							type: "message",
							id: "u1",
							parentId: null,
							timestamp: "2026-01-01T00:00:00.000Z",
							message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
						},
						{
							type: "message",
							id: "a1",
							parentId: "u1",
							timestamp: "2026-01-01T00:00:01.000Z",
							message: { ...assistantBase, content: [{ type: "text", text: "yo" }], timestamp: 2 },
						},
					],
					"a1",
				),
				modelRegistry: {
					find: () => {
						return;
					},
					hasConfiguredAuth: () => true,
					complete: async (
						_model: unknown,
						context: {
							systemPrompt?: string;
							messages: Array<{ role?: string; content?: unknown }>;
						},
						options?: { cacheRetention?: string; reasoningSummary?: unknown },
					) => {
						captured.push({
							systemPrompt: context.systemPrompt,
							messages: context.messages,
							cacheRetention: options?.cacheRetention,
							reasoningSummary: options?.reasoningSummary,
						});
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
		assert.equal(captured.length, 1);
		const firstCapture = captured[0];
		if (firstCapture === undefined) {
			assert.fail("expected one captured completion request");
		}
		assert.equal(
			firstCapture.systemPrompt,
			`session system\n\n<writer_context>\nYou are an off-transcript prompt writer (xai/grok-4.6), NOT the session agent. The active session agent being addressed is xai/grok-4.6.${rewriteStyle}\n</writer_context>`,
		);
		assert.equal(firstCapture.cacheRetention, "short");
		assert.equal(firstCapture.reasoningSummary, null);
		assert.equal(firstCapture.messages.length, 3);
		assert.equal(firstCapture.messages[0]?.role, "user");
		assert.equal(firstCapture.messages[1]?.role, "assistant");
		assert.match(JSON.stringify(firstCapture.messages[2]), /do the thing/);
		assert.match(JSON.stringify(firstCapture.messages[2]), /Do not answer the text/);
		assert.match(
			JSON.stringify(firstCapture.messages[2]),
			/Preserve intent and every explicit constraint/,
		);
		assert.match(
			JSON.stringify(firstCapture.messages[2]),
			/without adding unrequested scope or presenting assumptions as requirements/,
		);
		assert.match(JSON.stringify(firstCapture.messages[2]), /phrase it as conditional/);
		assert.match(JSON.stringify(firstCapture.messages[2]), /<<<\\ndo the thing\\n>>>/);
		assert.equal(harness.getSent(), "better prompt");

		const questionCapture: string[] = [];
		harness.resetState();
		await harness.writerCommand("draft").handler(
			"did you cut a new GH release",
			harness.ctx({
				modelRegistry: {
					find: () => {
						return;
					},
					hasConfiguredAuth: () => true,
					complete: async (_model, context) => {
						questionCapture.push(writerText(context.messages.at(-1)));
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
		assert.match(questionCapture[0] ?? "", /Do not answer the text/);
		assert.match(questionCapture[0] ?? "", /not the session agent/);
		assert.match(questionCapture[0] ?? "", /<<<\ndid you cut a new GH release\n>>>/s);
		assert.equal((questionCapture[0] ?? "").trim().startsWith("did you cut"), false);
		assert.equal(harness.getSent(), "better prompt");

		const sideCapture: string[] = [];
		harness.resetState();
		await harness.writerCommand("side-question").handler(
			"is that the best fix?",
			harness.ctx({
				modelRegistry: {
					find: () => {
						return;
					},
					hasConfiguredAuth: () => true,
					complete: async (_model, context) => {
						sideCapture.push(writerText(context.messages.at(-1)));
						return {
							role: "assistant",
							content: [{ type: "text", text: "yes, wrap it" }],
							stopReason: "stop",
						};
					},
				},
				ui: {
					...harness.baseUi,
					select: async () => "Dismiss",
				},
			}),
		);
		assert.equal(harness.getSent(), undefined);
		assert.match(sideCapture[0] ?? "", /Answer the boxed question/);
		assert.match(sideCapture[0] ?? "", /<<<\nis that the best fix\?\n>>>/s);
		assert.equal(sideCapture[0]?.includes("Do not rewrite it into a prompt"), true);
		assert.equal(harness.notices.at(-1), "Dismissed");

		harness.resetState();
		await harness.writerCommand("side-question").handler("", harness.ctx());
		assert.equal(harness.notices[0], "Usage: /side-question <text>");

		const asked: number[] = [];
		let askStep = 0;
		harness.resetState();
		await harness.writerCommand("side-question").handler(
			"first question",
			harness.ctx({
				modelRegistry: {
					find: () => {
						return;
					},
					hasConfiguredAuth: () => true,
					complete: async (_model: unknown, context: { messages: unknown[] }) => {
						asked.push(context.messages.length);
						return {
							role: "assistant",
							content: [{ type: "text", text: `a${asked.length}` }],
							stopReason: "stop",
						};
					},
				},
				ui: {
					...harness.baseUi,
					editor: async (title: string) => {
						if (title === "Ask again") {
							return "and why";
						}
						return;
					},
					select: async () => {
						askStep += 1;
						return askStep === 1 ? "Ask again" : "Dismiss";
					},
				},
			}),
		);
		assert.deepEqual(asked, [1, 3]);
		assert.equal(harness.getSent(), undefined);

		// Explicit Deny keeps its notice; cancel (undefined action) stays silent for both menus.
		harness.resetState();
		await harness
			.writerCommand("draft")
			.handler(
				"explicit deny",
				harness.ctx({ ui: { ...harness.baseUi, select: async () => "Deny" } }),
			);
		assert.equal(harness.notices.at(-1), "Denied");
		harness.resetState();
		await harness
			.writerCommand("draft")
			.handler(
				"cancel draft",
				harness.ctx({ ui: { ...harness.baseUi, select: async () => undefined } }),
			);
		assert.deepEqual(harness.notices, []);
		harness.resetState();
		await harness
			.writerCommand("side-question")
			.handler(
				"cancel answer",
				harness.ctx({ ui: { ...harness.baseUi, select: async () => undefined } }),
			);
		assert.deepEqual(harness.notices, []);
	});

	await test("replaces unsupported BMP images and attaches onPayload guard without mutating history", async () => {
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
						complete: async (model, context, options) => {
							const message = context.messages[0];
							assert.ok(message?.role === "user" && typeof message.content !== "string");
							imageCapture.push(...message.content);
							assert.equal(
								typeof options.onPayload,
								"function",
								"nested writer calls must guard the serialized payload",
							);
							const payload = {
								messages: [{ role: "user", content: [{ type: "text", text: "unchanged" }] }],
							};
							const onPayload = options.onPayload;
							if (onPayload === undefined) {
								assert.fail("expected an onPayload hook");
							}
							assert.equal(await onPayload(payload, model), payload);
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
});
