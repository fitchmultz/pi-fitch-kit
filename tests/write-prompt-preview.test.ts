import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import { formatPreviewMeta } from "../extensions/write-prompt-dialog.ts";
import {
	claudeWriter,
	createRemappedBindings,
	createWritePromptHarness,
	googleWriter,
	type WidgetFactory,
	withKeybindings,
	writerUsage,
	xaiRegistry,
} from "./support/write-prompt-harness.test-support.ts";

await describe("write-prompt preview metadata, XQC guardrail, and truncated TUI review", async () => {
	await test("formatPreviewMeta formats full, 80-col, narrow, split-writer, and no-session lines", () => {
		assert.equal(formatPreviewMeta({ provider: "xai", id: "grok-4.6" }, undefined), undefined);
		assert.equal(
			formatPreviewMeta(
				{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
				{
					passes: [
						{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 24_400 },
					],
				},
			),
			"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: anthropic/claude-opus-5-5 | ~24k tok]",
		);
		assert.equal(
			formatPreviewMeta(
				{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
				{
					passes: [
						{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 24_400 },
					],
				},
				78,
			),
			"[Session: gpt-6.3-astra | Writer: claude-opus-5-5 | ~24k tok]",
			"at 80 columns (78 inner width), drops providers first so both models and tokens survive",
		);
		const narrowMeta = formatPreviewMeta(
			{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
			{
				passes: [{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 24_400 }],
			},
			48,
		);
		assert.ok(narrowMeta !== undefined, "expected formatted narrow metadata");
		assert.ok(narrowMeta.length <= 48, `got ${narrowMeta}`);
		assert.ok(narrowMeta.includes("~24k tok"), "narrow width still keeps token count");
		assert.ok(narrowMeta.includes("Session:") && narrowMeta.includes("Writer:"));
		assert.equal(
			formatPreviewMeta(
				{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
				{
					passes: [
						{ writer: { provider: "google", id: "gemini-4-neon" }, inputTokens: 22_000 },
						{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 2_000 },
					],
				},
			),
			"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: google/gemini-4-neon (~22k)→anthropic/claude-opus-5-5 (~2k) | ~24k tok total]",
			"split-writer /xqc passes attribute each pass instead of blaming the composition writer for both",
		);
		assert.equal(
			formatPreviewMeta(
				{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
				{ passes: [{ writer: { provider: "google", id: "gemini-4-neon" }, inputTokens: 1_540 }] },
			),
			"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: google/gemini-4-neon | ~1.5k tok]",
		);
		assert.equal(
			formatPreviewMeta(undefined, {
				passes: [{ writer: { provider: "google", id: "gemini-4-neon" }, inputTokens: 420 }],
			}),
			"[Session: none | Writer: google/gemini-4-neon | ~0.4k tok]",
		);
	});

	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	const bindings = createRemappedBindings();
	const astraModel = {
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		provider: "chatgpt-rotate",
		reasoning: true,
	};

	await test("includes speculative sanity-check guardrail in both /xqc passes", async () => {
		const xqcStages: string[] = [];
		harness.resetState();
		await harness.writerCommand("xqc").handler(
			"maybe we say fuck it and write our own kernel",
			harness.ctx({
				modelRegistry: {
					find: () => undefined,
					hasConfiguredAuth: () => true,
					complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
						xqcStages.push(JSON.stringify(context.messages));
						return {
							...piAi.fauxAssistantMessage("cue card or take", { stopReason: "stop" }),
							provider: "xai",
							model: "grok-4.6",
						};
					},
				},
				ui: { ...harness.baseUi, select: async () => "Deny" },
			}),
		);
		assert.equal(xqcStages.length, 2);
		assert.match(xqcStages[0] ?? "", /tentative or speculative.*sanity-check boundary/s);
		assert.match(xqcStages[1] ?? "", /sanity-check boundary.*before spinning up worktrees/s);
	});

	await test("renders compact preview metadata in TUI dialog across fallback widths and split-writer passes", async () => {
		await withKeybindings(bindings, async () => {
			const renderedScreens: string[][] = [];
			let tuiPhase = 0;
			harness.resetState();
			await harness.writerCommand("xqc").handler(
				"what if we try a custom transport?",
				harness.ctx({
					mode: "tui",
					model: astraModel,
					modelRegistry: {
						find: (provider: string, id: string) =>
							[googleWriter, claudeWriter].find(
								(candidate) => candidate.provider === provider && candidate.id === id,
							),
						hasConfiguredAuth: () => true,
						getAvailable: () => [googleWriter, claudeWriter],
						complete: async (model: { provider: string; id: string }) => {
							if (model.provider === "google") {
								return {
									...piAi.fauxAssistantMessage("", { stopReason: "error" }),
									provider: model.provider,
									model: model.id,
									errorMessage: "429",
								};
							}
							return {
								...piAi.fauxAssistantMessage(
									Array.from({ length: 30 }, (_, i) => `Draft body line ${i + 1}`).join("\n"),
									{ stopReason: "stop" },
								),
								provider: model.provider,
								model: model.id,
							};
						},
					},
					ui: {
						...harness.baseUi,
						custom: (factory: WidgetFactory) =>
							new Promise((resolve) => {
								tuiPhase += 1;
								const widget = factory(
									{
										requestRender() {
											return;
										},
										terminal: { rows: 20 },
									},
									{ fg: (_color: string, text: string) => text },
									bindings,
									(value: unknown) => {
										if (typeof widget.dispose === "function") {
											widget.dispose();
										}
										resolve(value);
									},
								);
								if (tuiPhase === 2) {
									const wide = widget.render(100);
									const standard = widget.render(80);
									const narrow = widget.render(50);
									renderedScreens.push(wide, standard, narrow);
									assert.ok(
										narrow.length <= 15,
										`dialog with metadata must fit 20-row viewport minus dock reserve, got ${narrow.length}`,
									);
									resolve("Deny");
								}
							}),
					},
				}),
			);
			assert.equal(renderedScreens.length, 3);
			const wideScreen = renderedScreens[0]?.join("\n") ?? "";
			const standardScreen = renderedScreens[1]?.join("\n") ?? "";
			const narrowScreen = renderedScreens[2]?.join("\n") ?? "";
			assert.match(
				wideScreen,
				/\[Session: chatgpt-rotate\/gpt-6\.3-astra \| Writer: anthropic\/claude-opus-5-5 \| ~[\d.]+k tok\]/,
				"wide TUI draft preview shows full provider/id and token count",
			);
			assert.match(
				standardScreen,
				/\[Session: gpt-6\.3-astra \| Writer: claude-opus-5-5 \| ~[\d.]+k tok\]/,
				"80-col TUI preview preserves both model labels and token count without clipping",
			);
			assert.match(
				narrowScreen,
				/\[Session: .* \| Writer: .* \| ~[\d.]+k tok\]/,
				"50-col TUI preview still keeps the token count visible",
			);
			const metaRow = (renderedScreens[0] ?? []).findIndex((line) => line.includes("[Session:"));
			const acceptRow = (renderedScreens[0] ?? []).findIndex((line) => line.includes("Accept"));
			assert.ok(metaRow >= 0 && acceptRow > metaRow, "metadata line appears before Accept");

			let splitCalls = 0;
			let splitWideLine = "";
			let splitStandardLine = "";
			let splitNarrowScreen = "";
			let splitNarrowHeight = 0;
			harness.resetState();
			await harness.writerCommand("xqc").handler(
				"split pass check",
				harness.ctx({
					mode: "tui",
					model: astraModel,
					modelRegistry: {
						find: (provider: string, id: string) =>
							[googleWriter, claudeWriter].find(
								(candidate) => candidate.provider === provider && candidate.id === id,
							),
						hasConfiguredAuth: () => true,
						getAvailable: () => [googleWriter, claudeWriter],
						complete: async (model: { provider: string; id: string }) => {
							splitCalls += 1;
							if (splitCalls === 1) {
								return {
									...piAi.fauxAssistantMessage("brief cues", { stopReason: "stop" }),
									provider: model.provider,
									model: model.id,
									usage: {
										...writerUsage,
										input: 22_000,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 22_020,
									},
								};
							}
							if (splitCalls === 2) {
								return {
									...piAi.fauxAssistantMessage("", { stopReason: "error" }),
									provider: model.provider,
									model: model.id,
									errorMessage: "429 on pass 2",
								};
							}
							return {
								...piAi.fauxAssistantMessage("final voice take", { stopReason: "stop" }),
								provider: model.provider,
								model: model.id,
								usage: {
									...writerUsage,
									input: 2_000,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 2_020,
								},
							};
						},
					},
					ui: {
						...harness.baseUi,
						custom: (factory: WidgetFactory) =>
							new Promise((resolve) => {
								const widget = factory(
									{
										requestRender() {
											return;
										},
										terminal: { rows: 20 },
									},
									{ fg: (_color: string, text: string) => text },
									bindings,
									(value: unknown) => {
										if (typeof widget.dispose === "function") {
											widget.dispose();
										}
										resolve(value);
									},
								);
								const renderedWide = widget.render(140);
								if (renderedWide.some((row) => row.includes("Accept"))) {
									splitWideLine = (
										renderedWide.find((row) => row.includes("[Session:")) ?? ""
									).trim();
									splitStandardLine = (
										widget.render(80).find((row) => row.includes("[Session:")) ?? ""
									).trim();
									const narrowRows = widget.render(50);
									splitNarrowHeight = narrowRows.length;
									splitNarrowScreen = narrowRows.join("\n");
									resolve("Deny");
								}
							}),
					},
				}),
			);
			assert.equal(
				splitWideLine,
				"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: google/gemini-4-neon (~22k)→anthropic/claude-opus-5-5 (~2k) | ~24k tok total]",
			);
			assert.ok(
				splitStandardLine.length <= 78 &&
					splitStandardLine.includes("~24k tok total") &&
					splitStandardLine.includes("gpt-6.3-astra") &&
					splitStandardLine.includes("gemini-4-") &&
					splitStandardLine.includes("claude-opus"),
				`80-col split preview must keep both writers and total tokens within 78 cols, got: ${splitStandardLine}`,
			);
			assert.ok(
				splitNarrowHeight <= 15,
				`50-col wrapped split preview must still fit 20-row viewport minus dock reserve, got ${splitNarrowHeight}`,
			);
			assert.ok(
				splitNarrowScreen.includes("gpt-6.3-astra") &&
					splitNarrowScreen.includes("gemini-4-neon") &&
					splitNarrowScreen.includes("claude-opus-5-5") &&
					splitNarrowScreen.includes("~24k tok total"),
				`50-col split preview must keep both pass models and total tokens visible, got:\n${splitNarrowScreen}`,
			);
		});
	});

	await test("updates preview metadata on Tweak and preserves prior metadata on failed Tweak", async () => {
		await withKeybindings(bindings, async () => {
			let tweakAttempt = 0;
			let dialogCount = 0;
			const tweakMetaLines: string[] = [];
			harness.resetState();
			await harness.writerCommand("draft").handler(
				"check tweak metadata",
				harness.ctx({
					mode: "tui",
					model: astraModel,
					modelRegistry: {
						find: (provider: string, id: string) =>
							[googleWriter, claudeWriter].find(
								(candidate) => candidate.provider === provider && candidate.id === id,
							),
						hasConfiguredAuth: () => true,
						getAvailable: () => [googleWriter, claudeWriter],
						complete: async (model: { provider: string; id: string }) => {
							tweakAttempt += 1;
							if (tweakAttempt === 1) {
								return {
									...piAi.fauxAssistantMessage("draft v1", { stopReason: "stop" }),
									provider: model.provider,
									model: model.id,
								};
							}
							if (tweakAttempt === 2) {
								return {
									...piAi.fauxAssistantMessage("", { stopReason: "error" }),
									provider: model.provider,
									model: model.id,
									errorMessage: "429",
								};
							}
							if (tweakAttempt === 3) {
								return {
									...piAi.fauxAssistantMessage("draft v2", { stopReason: "stop" }),
									provider: model.provider,
									model: model.id,
								};
							}
							return {
								...piAi.fauxAssistantMessage("", { stopReason: "error" }),
								provider: model.provider,
								model: model.id,
								errorMessage: "temporary outage",
							};
						},
					},
					ui: {
						...harness.baseUi,
						editor: async () => "tighten wording",
						custom: (factory: WidgetFactory) =>
							new Promise((resolve) => {
								const widget = factory(
									{
										requestRender() {
											return;
										},
										terminal: { rows: 30 },
									},
									{ fg: (_color: string, text: string) => text },
									bindings,
									(value: unknown) => {
										if (typeof widget.dispose === "function") {
											widget.dispose();
										}
										resolve(value);
									},
								);
								const rendered = widget.render(100);
								if (rendered.some((row) => row.includes("Accept"))) {
									dialogCount += 1;
									const line = rendered.find((row) => row.includes("[Session:")) ?? "";
									tweakMetaLines.push(line.trim());
									resolve(dialogCount < 3 ? "Tweak" : "Deny");
								}
							}),
					},
				}),
			);
			assert.equal(tweakMetaLines.length, 3);
			assert.match(tweakMetaLines[0] ?? "", /Writer: google\/gemini-4-neon/);
			assert.match(tweakMetaLines[1] ?? "", /Writer: anthropic\/claude-opus-5-5/);
			assert.equal(
				tweakMetaLines[2],
				tweakMetaLines[1],
				"failed Tweak preserves the previous draft metadata",
			);
		});
	});

	await test("keeps length-truncated partial drafts reviewable in TUI dialog with output-limit warning", async () => {
		await withKeybindings(bindings, async () => {
			harness.resetState();
			let phase = 0;
			let dialogScreen = "";
			await harness.writerCommand("draft").handler(
				"truncated tui",
				harness.ctx({
					mode: "tui",
					modelRegistry: xaiRegistry(() => ({
						text: "partial tui draft",
						stopReason: "length",
					})),
					ui: {
						...harness.baseUi,
						custom: (factory: WidgetFactory) => {
							phase += 1;
							if (phase === 1) {
								return new Promise((resolve) => {
									const widget = factory(
										{ requestRender() {} },
										{ fg: (_color: string, text: string) => text },
										bindings,
										(value: unknown) => {
											if (typeof widget.dispose === "function") {
												widget.dispose();
											}
											resolve(value);
										},
									);
								});
							}
							return new Promise((resolve) => {
								const widget = factory(
									{ requestRender() {}, terminal: { rows: 20 } },
									{ fg: (_color: string, text: string) => text },
									bindings,
									(value: unknown) => {
										if (typeof widget.dispose === "function") {
											widget.dispose();
										}
										resolve(value);
									},
								);
								dialogScreen = widget.render(80).join("\n");
								resolve("Deny");
							});
						},
					},
				}),
			);
			assert.match(dialogScreen, /partial tui draft/);
			assert.match(dialogScreen, /output limit/i);
			assert.match(dialogScreen, /Copy prompt/);
			assert.match(dialogScreen, /Tweak/);
			assert.match(dialogScreen, /Restore original/);
			assert.ok(harness.notices.some((note) => /hit the output limit/i.test(note)));
		});
	});
});
