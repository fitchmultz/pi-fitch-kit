import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import {
	KeybindingsManager,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { copyNotice } from "../extensions/write-prompt-dialog.ts";
import {
	createRemappedBindings,
	createWritePromptHarness,
	type DialogView,
	type WidgetFactory,
	withGlobalTheme,
	withKeybindings,
} from "./support/write-prompt-harness.test-support.ts";

await describe("write-prompt dialog copy notices, scrolling, mouse, and keybindings", async () => {
	await test("copyNotice reports info on local TUI and warnings over RPC, SSH, or print mode", () => {
		assert.deepEqual(copyNotice("prompt", "tui", {}), { message: "Copied prompt", type: "info" });
		assert.deepEqual(
			copyNotice("prompt", "tui", { SSH_CONNECTION: "", SSH_TTY: "  ", SSH_CLIENT: "" }),
			{ message: "Copied prompt", type: "info" },
		);
		for (const [actual, pattern] of [
			[
				copyNotice("answer", "rpc", {}),
				/Copy requested for answer; RPC mode cannot verify clipboard delivery\. Paste to verify\.$/,
			],
			[
				copyNotice("prompt", "tui", { SSH_CONNECTION: "remote" }),
				/Copy requested for prompt; SSH session cannot verify local clipboard delivery\. Paste to verify\.$/,
			],
			[
				copyNotice("answer", "tui", { SSH_TTY: "/dev/pts/0" }),
				/Copy requested for answer; SSH session cannot verify local clipboard delivery\. Paste to verify\.$/,
			],
			[
				copyNotice("prompt", "tui", { SSH_CLIENT: "10.0.0.1 1234 22" }),
				/Copy requested for prompt; SSH session cannot verify local clipboard delivery\. Paste to verify\.$/,
			],
			[
				copyNotice("prompt", "print", {}),
				/Copy requested for prompt; non-interactive mode cannot verify clipboard delivery\. Paste to verify\.$/,
			],
		] as const) {
			assert.equal(actual.type, "warning");
			assert.match(actual.message, pattern);
		}
	});

	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	await test("handles TUI AbortError reloads, surfaces non-abort errors, prefers custom, and paints draft text", async () => {
		harness.resetState();
		for (const command of ["draft", "side-question"]) {
			for (const abortAt of [1, 2, 3]) {
				let calls = 0;
				await harness.writerCommand(command).handler(
					"session replacement",
					harness.ctx({
						mode: "tui",
						ui: {
							...harness.baseUi,
							custom: async () => {
								calls++;
								if (calls === abortAt) {
									throw new DOMException("UI is reloading", "AbortError");
								}
								assert.ok(calls < abortAt, "must not reopen a retired UI");
								if (calls === 1) {
									return "private text";
								}
								return command === "draft" ? "Tweak" : "Ask again";
							},
							editor: async () => "follow up",
						},
					}),
				);
				assert.equal(calls, abortAt);
				assert.equal(harness.getSent(), undefined);
			}
		}

		await assert.rejects(
			harness.writerCommand("draft").handler(
				"UI error",
				harness.ctx({
					mode: "tui",
					ui: {
						...harness.baseUi,
						custom: async () => {
							throw new Error("dialog failed");
						},
					},
				}),
			),
			/dialog failed/,
		);

		let usedSelect = false;
		let customCalls = 0;
		harness.resetState();
		await harness.writerCommand("draft").handler(
			"show me",
			harness.ctx({
				mode: "tui",
				ui: {
					...harness.baseUi,
					custom: async () => {
						customCalls += 1;
						return customCalls === 1 ? "better prompt" : "Accept";
					},
					select: async () => {
						usedSelect = true;
						return "Accept";
					},
				},
			}),
		);
		assert.equal(usedSelect, false);
		assert.equal(customCalls, 2);
		assert.equal(harness.getSent(), "better prompt");

		harness.resetState();
		const painted: string[][] = [];
		let colorCalls = 0;
		await harness.writerCommand("draft").handler(
			"show me",
			harness.ctx({
				mode: "tui",
				ui: {
					...harness.baseUi,
					custom: async (
						factory?: (
							tui: { requestRender: () => void },
							theme: { fg: (color: string, text: string) => string },
							kb: unknown,
							done: (value: string) => void,
						) => unknown,
					) => {
						colorCalls += 1;
						if (colorCalls === 1 || !factory) {
							return colorCalls === 1 ? "better prompt" : "Accept";
						}
						try {
							factory(
								{
									requestRender() {
										return;
									},
								},
								{
									fg(color: string, text: string) {
										painted.push([color, text]);
										return text;
									},
								},
								{},
								() => {
									return;
								},
							);
						} catch {
							// keyHint uses the live TUI theme; the draft color is painted first
						}
						return "Accept";
					},
				},
			}),
		);
		assert.ok(painted.some(([color, text]) => color === "text" && text === "better prompt"));
		assert.equal(harness.getSent(), "better prompt");
	});

	await test("clips long drafts to viewport and supports keyboard and mouse scrolling and selection", async () => {
		const longDraft = Array.from(
			{ length: 40 },
			(_, i) => `line ${i + 1} of the rewritten prompt`,
		).join("\n");
		const fakeTheme = { fg: (_color: string, text: string) => text };
		const defaultBindings = new KeybindingsManager(TUI_KEYBINDINGS);

		await withGlobalTheme(fakeTheme, async () => {
			await withKeybindings(defaultBindings, async () => {
				let dialogFactory:
					| ((
							tui: unknown,
							theme: unknown,
							kb: unknown,
							done: (value: string) => void,
					  ) => DialogView)
					| undefined;
				const chosen: string[] = [];
				let customSequence = 0;
				harness.resetState();
				await harness.writerCommand("draft").handler(
					"tall draft",
					harness.ctx({
						mode: "tui",
						modelRegistry: {
							find: () => {
								return;
							},
							hasConfiguredAuth: () => true,
							complete: async () => ({
								role: "assistant",
								content: [{ type: "text", text: longDraft }],
								stopReason: "stop",
							}),
						},
						ui: {
							...harness.baseUi,
							custom: async (
								factory?: (
									tui: unknown,
									theme: unknown,
									kb: unknown,
									done: (value: string) => void,
								) => DialogView,
							) => {
								customSequence += 1;
								if (customSequence === 1) {
									return longDraft;
								}
								if (factory) {
									dialogFactory = factory;
								}
								return "Accept";
							},
						},
					}),
				);
				assert.equal(harness.getSent(), longDraft, "dialog acceptance still sends the full draft");
				assert.ok(dialogFactory !== undefined, "the dialog view factory was invoked");

				const smallTui = {
					requestRender() {
						return;
					},
					terminal: { rows: 20 },
				};
				const scrolledView = dialogFactory(smallTui, fakeTheme, defaultBindings, (value) =>
					chosen.push(value),
				);
				assert.equal(
					scrolledView.capturesViewportInput,
					true,
					"DraftDialog captures fullscreen viewport keys for PageUp/PageDown scrolling",
				);
				const firstPage = scrolledView.render(80);
				assert.ok(
					firstPage.length <= 15,
					`clipped dialog must fit a 20-row viewport minus the dock reserve, got ${firstPage.length}`,
				);
				assert.ok(
					firstPage.some((line) => /line 1 of/.test(line)),
					"starts at the top of the draft",
				);
				assert.ok(
					!firstPage.some((line) => /line 40 of/.test(line)),
					"the last line is initially below the fold",
				);
				assert.ok(
					firstPage.some((line) => /below/.test(line) && /scroll/.test(line)),
					"clipped drafts show a position indicator with the scroll keys",
				);
				for (let i = 0; i < 10; i += 1) {
					scrolledView.handleInput("\x1b[6~");
				}
				const bottom = scrolledView.render(80);
				assert.ok(
					bottom.some((line) => /line 40 of/.test(line)),
					"PageDown reaches the last line",
				);
				assert.ok(
					bottom.some((line) => /above/.test(line)),
					"bottom page reports lines above",
				);
				assert.ok(!bottom.join("\n").includes("below"), "no lines remain below at the end");
				for (let i = 0; i < 10; i += 1) {
					scrolledView.handleInput("\x1b[5~");
				}
				const backToTop = scrolledView.render(80);
				assert.ok(
					backToTop.some((line) => /line 1 of/.test(line)),
					"PageUp returns to the top",
				);

				const narrowView = dialogFactory(
					{
						requestRender() {
							return;
						},
						terminal: { rows: 20 },
					},
					fakeTheme,
					defaultBindings,
					(value) => chosen.push(value),
				);
				narrowView.handleInput("\x1b[6~");
				const narrowPage = narrowView.render(50);
				assert.ok(
					narrowPage.length <= 15,
					`clipped dialog must fit rows minus the five-line dock reserve, got ${narrowPage.length}`,
				);
				assert.ok(
					narrowPage.some((line) => /scroll/.test(line)),
					"the truncated indicator still names the scroll keys at width 50",
				);
				const firstPageAgain = scrolledView.render(80);
				assert.ok(
					firstPageAgain.length <= 15,
					`wide clipped dialog must fit rows minus the dock reserve, got ${firstPageAgain.length}`,
				);

				const tallView = dialogFactory(
					{
						requestRender() {
							return;
						},
						terminal: { rows: 200 },
					},
					fakeTheme,
					defaultBindings,
					(value) => chosen.push(value),
				);
				const full = tallView.render(80);
				assert.ok(
					full.some((line) => /line 1 of/.test(line)) &&
						full.some((line) => /line 40 of/.test(line)),
					"tall terminals show the whole draft",
				);
				assert.ok(!full.join("\n").match(/above|below/), "no indicator when nothing is clipped");
				scrolledView.handleInput("\r");
				assert.deepEqual(
					chosen,
					["Accept"],
					"Enter still confirms the action through the scrollable scrolledView",
				);

				const mouseAt = (
					type: TuiMouseEvent["type"],
					y: number,
					height: number,
				): TuiMouseEvent => ({
					type,
					button: type === "wheel" ? "none" : "left",
					x: 2,
					y,
					screenX: 2,
					screenY: y + 7,
					width: 80,
					height,
					shift: false,
					alt: false,
					ctrl: false,
				});
				const draftRow = firstPageAgain.findIndex((line) => line.includes("line 1 of"));
				assert.ok(draftRow >= 0);
				const draftWheel = {
					...mouseAt("wheel", draftRow, firstPageAgain.length),
					wheelDelta: 3,
				};
				assert.deepEqual(scrolledView.handleMouse(draftWheel), { handled: true, render: true });
				assert.match(scrolledView.render(80)[draftRow] ?? "", /line 4 of/);
				assert.deepEqual(scrolledView.handleMouse({ ...draftWheel, wheelDelta: 100 }), {
					handled: true,
					render: true,
				});
				const wheelBottom = scrolledView.render(80);
				assert.ok(wheelBottom.some((line) => line.includes("line 40 of")));
				assert.deepEqual(scrolledView.handleMouse(draftWheel), { handled: true, render: false });
				assert.deepEqual(scrolledView.handleMouse({ ...draftWheel, wheelDelta: -100 }), {
					handled: true,
					render: true,
				});
				assert.deepEqual(scrolledView.render(80), firstPageAgain);

				const actionTop = firstPageAgain.findIndex((line) => line.includes("Accept"));
				assert.ok(actionTop > draftRow);
				const spacerWheel = {
					...mouseAt("wheel", actionTop - 1, firstPageAgain.length),
					wheelDelta: -3,
				};
				assert.deepEqual(scrolledView.handleMouse(spacerWheel), { handled: true, render: false });
				const actionWheel = {
					...mouseAt("wheel", actionTop, firstPageAgain.length),
					wheelDelta: 3,
				};
				assert.deepEqual(scrolledView.handleMouse(actionWheel), { handled: true, render: true });
				const actionSelected = scrolledView.render(80);
				assert.equal(
					actionSelected[draftRow],
					firstPageAgain[draftRow],
					"menu wheel leaves the draft in place",
				);
				assert.match(actionSelected[actionTop + 1] ?? "", /^→ Copy prompt$/);

				smallTui.terminal.rows = 200;
				const resized = scrolledView.render(80);
				const denyRow = resized.findIndex((line) => line.trim() === "Deny");
				assert.ok(denyRow > actionTop);
				assert.deepEqual(scrolledView.handleMouse(mouseAt("press", denyRow, resized.length)), {
					handled: true,
					focus: true,
				});
				assert.deepEqual(scrolledView.handleMouse(mouseAt("click", denyRow, resized.length)), {
					handled: true,
				});
				assert.deepEqual(chosen, ["Accept", "Deny"]);
			});
		});
	});

	await test("strips VT/OSC sequences and supports remapped keybindings and menu wraparound", async () => {
		const bindings = createRemappedBindings();
		await withKeybindings(bindings, async () => {
			let escapeCalls = 0;
			await harness.writerCommand("draft").handler(
				"escape check",
				harness.ctx({
					mode: "tui",
					ui: {
						...harness.baseUi,
						custom: async (factory: WidgetFactory) => {
							if (++escapeCalls === 1) {
								return [
									"\x1b[31mbetter\x1b[39m prompt\x1b]0;title\x07",
									...Array.from({ length: 60 }, (_entry, i) => `Draft line ${i}`),
								].join("\n");
							}
							const dialog = factory(
								{
									requestRender() {
										return;
									},
									terminal: { rows: 40 },
								},
								{ fg: (_color: string, text: string) => text },
								bindings,
								() => {
									return;
								},
							);
							const screen = dialog.render(80).join("\n");
							assert.match(screen, /better prompt/);
							assert.ok(!screen.includes("\x1b[31m") && !screen.includes("\x1b]0;"));
							const plain = stripTerminalSequences(screen);
							assert.match(plain, /u\/d scroll/);
							assert.match(plain, /k\/j navigate.*x select.*q cancel/);
							dialog.handleInput("d");
							assert.doesNotMatch(dialog.render(80).join("\n"), /better prompt/);
							dialog.handleInput("u");
							assert.match(dialog.render(80).join("\n"), /better prompt/);
							return "Deny";
						},
					},
				}),
			);

			for (const action of ["Accept", "Restore original", "Cancel"] as const) {
				let calls = 0;
				let editorText = "";
				let menuIdle = true;
				harness.resetState();
				await harness.writerCommand("draft").handler(
					"original TUI input",
					harness.ctx({
						mode: "tui",
						isIdle: () => menuIdle,
						ui: {
							...harness.baseUi,
							setEditorText: (text: string) => {
								editorText = text;
							},
							custom: async (factory: WidgetFactory) => {
								if (++calls === 1) {
									return "better prompt";
								}
								return new Promise((resolve) => {
									const menu = factory(
										{
											requestRender() {
												return;
											},
											terminal: { rows: 40 },
										},
										{ fg: (_color: string, text: string) => text },
										bindings,
										resolve,
									);
									const screen = menu.render(80).join("\n");
									assert.match(screen, /better prompt/);
									assert.match(screen, /Restore original/);
									if (action === "Cancel") {
										menu.handleInput("q");
										return;
									}
									menu.handleInput("k");
									assert.match(menu.render(80).join("\n"), /→ Deny/);
									if (action === "Accept") {
										menu.handleInput("j");
										assert.match(menu.render(80).join("\n"), /→ Accept/);
									} else {
										menu.handleInput("k");
										assert.match(menu.render(80).join("\n"), /→ Restore original/);
									}
									menuIdle = false;
									menu.handleInput("x");
								});
							},
						},
					}),
				);
				if (action === "Accept") {
					assert.equal(harness.getSent(), "better prompt");
					assert.deepEqual(harness.getSendOptions(), { deliverAs: "steer" });
				} else {
					assert.equal(harness.getSent(), undefined);
					assert.equal(
						editorText,
						action === "Restore original" ? "/draft original TUI input" : "",
					);
				}
				if (action === "Cancel") {
					assert.equal(
						harness.notices.includes("Denied"),
						false,
						"Escape/cancel returns silently instead of reporting Denied",
					);
				}
			}
		});
	});
});
