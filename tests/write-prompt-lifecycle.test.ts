import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as piAi from "@earendil-works/pi-ai";
import { gate } from "./support/test-harness.test-support.ts";
import {
	claudeWriter,
	createRemappedBindings,
	createWritePromptHarness,
	googleWriter,
	journalFixture,
	type WidgetFactory,
	type WidgetHandle,
	withKeybindings,
	writerUsage,
} from "./support/write-prompt-harness.test-support.ts";

await describe("write-prompt TUI loader cancellation and retired-context lifecycle", async () => {
	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	const bindings = createRemappedBindings();

	await test("session teardown aborts pending provider request and ignores late results", async () => {
		await withKeybindings(bindings, async () => {
			const started = gate();
			const release = gate();
			let signal: AbortSignal | undefined;
			let closed = 0;
			harness.resetState();
			await harness.writerCommand("draft").handler(
				"reload during streaming",
				harness.ctx({
					mode: "tui",
					modelRegistry: {
						complete: async (_model, _context, options) => {
							signal = options.signal;
							started.open();
							await release.promise;
							return piAi.fauxAssistantMessage("late reply");
						},
					},
					ui: {
						...harness.baseUi,
						custom: async (factory: WidgetFactory) => {
							const widget = factory(
								{ requestRender: () => undefined },
								{ fg: (_, text) => text },
								bindings,
								() => {
									closed++;
								},
							);
							await started.promise;
							widget.dispose();
							throw new DOMException("UI is reloading", "AbortError");
						},
					},
				}),
			);
			assert.equal(
				signal?.aborted,
				true,
				"session teardown must abort the pending provider request",
			);
			release.open();
			await nextTurn();
			assert.equal(closed, 0, "late provider result must not touch the retired UI");
		});
	});

	await test("cancelling a pending API call settles usage cleanly without starting another candidate", async () => {
		await withKeybindings(bindings, async () => {
			let view: WidgetHandle | undefined;
			const latestView = (): WidgetHandle | undefined => view;

			for (const failure of [undefined, new Error("Journal full")]) {
				let releaseCompletion: (value: unknown) => void = () => {
					throw new Error("completion release before the provider call started");
				};
				let apiSignal: AbortSignal | undefined;
				const started = gate();
				const cancelledUsageStart = harness.usageRecords.length;
				let doneCount = 0;
				let cancelledAttempts = 0;
				harness.resetState();
				const cancelledWriter = harness.writerCommand("draft").handler(
					"cancel pending API",
					harness.ctx({
						mode: "tui",
						modelRegistry: {
							find: (provider: string) =>
								[googleWriter, claudeWriter].find((model) => model.provider === provider),
							hasConfiguredAuth: () => true,
							getAvailable: () => [googleWriter, claudeWriter],
							complete: (_model: unknown, _context: unknown, options: { signal?: AbortSignal }) => {
								if (++cancelledAttempts > 1) {
									throw new Error("Esc must not start another candidate");
								}
								apiSignal = options.signal;
								started.open();
								return new Promise((resolve) => {
									releaseCompletion = resolve;
								});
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
										},
										{ fg: (_color: string, value: string) => value },
										bindings,
										(value: unknown) => {
											widget.dispose();
											resolve(value);
											doneCount++;
										},
									);
									view = widget;
								}),
						},
					}),
				);
				await started.promise;
				const currentView = latestView();
				if (currentView === undefined) {
					assert.fail("expected the loader widget to be created");
				}
				currentView.handleInput("q");
				currentView.handleInput("q");
				assert.deepEqual(
					harness.notices,
					["Cancelling…"],
					"acknowledge cancellation only once before settlement",
				);
				assert.equal(doneCount, 0, "the writer still owns the session while cancellation settles");
				assert.equal(apiSignal?.aborted, true);
				harness.setUsageFailure(failure);
				try {
					releaseCompletion({
						...piAi.fauxAssistantMessage("", { stopReason: "aborted" }),
						provider: "google",
						model: googleWriter.id,
						usage: writerUsage,
					});
					await cancelledWriter;
				} finally {
					harness.setUsageFailure(undefined);
				}
				assert.deepEqual(
					harness.notices,
					failure === undefined
						? ["Cancelling…"]
						: ["Cancelling…", "Could not record writer usage: Journal full"],
				);
				assert.equal(doneCount, 1);
				assert.equal(cancelledAttempts, 1);
				assert.deepEqual(
					harness.usageRecords.slice(cancelledUsageStart).map((entry) => entry.provider),
					failure === undefined ? ["google"] : [],
				);
			}
		});
	});

	await test("cancelled work never reads a context retired by /reload or /new", async () => {
		await withKeybindings(bindings, async () => {
			let view: WidgetHandle | undefined;
			const latestView = (): WidgetHandle | undefined => view;

			for (const command of ["draft", "unreasonable", "ste", "reframe", "xqc", "side-question"]) {
				for (const phase of ["image preparation", "provider rejection"]) {
					let retired = false;
					let staleReads = 0;
					let calls = 0;
					let rejectCompletion: (error: Error) => void = () => {
						throw new Error("rejection before the provider call started");
					};
					const providerStarted = gate();
					let doneCalls = 0;
					const context = harness.ctx({
						mode: "tui",
						model: { id: "claude-test", provider: "anthropic", api: "anthropic-messages" },
						thinkingLevel: "off",
						sessionManager: journalFixture(
							[
								{
									type: "message",
									id: "image",
									parentId: null,
									timestamp: "2026-01-01T00:00:00.000Z",
									message: {
										role: "user",
										timestamp: 1,
										content: [
											{
												type: "image",
												mimeType: "image/png",
												data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
											},
										],
									},
								},
							],
							"image",
						),
						modelRegistry: {
							complete: () => {
								calls += 1;
								providerStarted.open();
								return new Promise((_resolve, reject) => {
									rejectCompletion = reject;
								});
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
										},
										{ fg: (_color: string, value: string) => value },
										bindings,
										(value: unknown) => {
											widget.dispose();
											resolve(value);
											doneCalls++;
										},
									);
									view = widget;
								}),
						},
					});
					for (const key of ["ui", "modelRegistry"] as const) {
						const value = context[key];
						Object.defineProperty(context, key, {
							get() {
								if (retired) {
									staleReads++;
									throw new Error(`stale ${key}`);
								}
								return value;
							},
						});
					}
					harness.resetState();
					const pending = harness
						.writerCommand(command)
						.handler("cancel before replacement", context);
					if (phase === "provider rejection") {
						await providerStarted.promise;
					}
					const currentView = latestView();
					assert.ok(currentView !== undefined, "expected the loader widget to be created");
					currentView.handleInput("q");
					if (phase === "provider rejection") {
						assert.equal(doneCalls, 0);
						rejectCompletion(new Error("late provider failure"));
					}
					await pending;
					assert.equal(doneCalls, 1);
					retired = true;
					await new Promise<void>((resolve) => {
						setImmediate(resolve);
					});
					assert.equal(
						staleReads,
						0,
						`${command}: cancelled ${phase} must not read retired context`,
					);
					assert.equal(calls, phase === "provider rejection" ? 1 : 0);
					assert.deepEqual(
						harness.notices,
						["Cancelling…"],
						"cancelled work must not report late errors",
					);
				}
			}
		});
	});
});
