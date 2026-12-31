import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	KIT_ROOT,
	memoryTerminal,
	recordBlockingPrompts,
	stopInteractive,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import { jsonString, requireRecord } from "./support/test-harness.test-support.ts";

await test(
	"question form stays blocked through paging, context, and editing, but not deferred answers",
	{ timeout: 8_000 },
	async (t) => {
		const cwd = useFoldedWorkspace(t);
		const prompts = recordBlockingPrompts();
		const states: unknown[] = [];
		const keybindingsPath = join(cwd, "keybindings.json");
		writeFileSync(keybindingsPath, JSON.stringify({ "tui.select.confirm": ["enter", "alt+x"] }));
		t.after(() => rmSync(keybindingsPath, { force: true }));
		const settingsManager = SettingsManager.inMemory({
			tuiMode: "fullscreen",
			theme: "dark",
			quietStartup: true,
		});
		const journal = SessionManager.inMemory(cwd);
		journal.appendMessage({
			role: "bashExecution",
			command: "printed output",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			output: Array.from({ length: 30 }, (_, i) => `Command output line ${i + 1}`).join("\n"),
			timestamp: 1,
		});
		const runtime = await createAgentSessionRuntime(
			async ({ cwd: sessionCwd, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd: sessionCwd,
					agentDir: cwd,
					settingsManager,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						additionalExtensionPaths: [join(KIT_ROOT, "extensions/ask-question.ts")],
						extensionFactories: [
							prompts.observe,
							(pi) => {
								pi.events.on("pi-ask-question:state", (event) => {
									states.push(event);
								});
							},
						],
					},
				});
				return {
					...(await createAgentSessionFromServices({
						services,
						sessionManager,
						tools: ["ask_question"],
					})),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd, agentDir: cwd, sessionManager: journal },
		);
		const device = memoryTerminal();
		const mode = new InteractiveMode(runtime, {
			terminal: device.terminal,
			initialThemeSetting: "dark",
		});
		const waitForOutput = (pattern: RegExp) =>
			t.waitFor(
				() => {
					assert.match(device.output(), pattern);
				},
				{ interval: 10, timeout: 2_000 },
			);
		try {
			await mode.init();
			const tool = runtime.session.state.tools.find(({ name }) => name === "ask_question");
			assert.ok(tool !== undefined);
			const runner = runtime.session.extensionRunner;
			const custom = t.mock.method(runner.createContext().ui, "custom");

			const question = Array.from({ length: 32 }, (_, i) => `Decision line ${i + 1}`).join("\n");
			const answer = tool.execute("tui-choice", {
				question,
				options: ["Accept", "Decline"],
				delivery: "wait",
			});
			await waitForOutput(/Decision line 1\b/);
			const summary = question.replaceAll("\n", " ").slice(0, 180);
			const id = prompts.started(summary, false);
			assert.equal(requireRecord(states[0], "remote prompt")["promptId"], id);
			assert.deepEqual(custom.mock.calls[0]?.arguments[1]?.blocked, {
				kind: "question",
				message: summary,
			});
			const modifier = process.platform === "darwin" ? "option" : "alt";
			assert.ok(device.output().includes(`enter/${modifier}+x select`));

			device.clear();
			device.send("\x1b[6~");
			await waitForOutput(/Decision line (1[1-9]|2\d)\b/);
			device.clear();
			device.send("\x1b[<64;5;20M");
			await waitForOutput(/Decision line \d+/);

			device.send("\x0f");
			await waitForOutput(/return to question/);
			const beforePageUp = device.output();
			device.send("\x1b[5~");
			device.send("\x1b[5~");
			await t.waitFor(
				() => {
					assert.match(device.output().slice(beforePageUp.length), /Command output line \d+\b/);
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.equal(prompts.started(summary, false), id);

			device.clear();
			device.send("\x0f");
			await waitForOutput(/ctrl\+o read context/);
			device.clear();
			device.send("\x0f");
			await waitForOutput(/return to question/);
			device.clear();
			device.send("\x1b");
			await waitForOutput(/ctrl\+o read context/);

			device.send("\x1b[B");
			device.send("\x1b[B");
			device.send("\r");
			device.send("reviewing");
			await t.waitFor(
				() => {
					assert.match(device.output(), /reviewing/);
					assert.deepEqual(states.at(-1), { status: "closed", promptId: id });
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.equal(prompts.started(summary, false), id);
			device.send("\x1b");
			device.send("\x1b[A");
			device.send("\x1b[A");
			device.send("\r");
			const result = await answer;
			prompts.ended(id);
			assert.equal(result.isError, undefined);
			assert.match(JSON.stringify(result.content), /Accept/);

			const manual = tool.execute("manual", {
				question: "  \x1b[1mSign\x1b[0m \n\t in  ",
				handoff: true,
			});
			await t.waitFor(
				() => {
					prompts.started("Sign in", true);
					assert.deepEqual(custom.mock.calls[1]?.arguments[1]?.blocked, {
						kind: "question",
						message: "Sign in",
					});
				},
				{ interval: 10, timeout: 2_000 },
			);
			const manualId = prompts.started("Sign in", true);
			device.send("\r");
			device.send("\r");
			assert.equal(requireRecord((await manual).details, "handoff")["handoff"], "done");
			prompts.ended(manualId);

			device.clear();
			const pending = await tool.execute("later", {
				question: "Choose format",
				options: ["CSV", "JSON"],
				delivery: "steer",
			});
			assert.equal(requireRecord(pending.details, "pending")["pending"], true);
			await waitForOutput(/Pending question · \/answer · F8 · Choose format/);
			const send = t.mock.method(runtime.session, "sendCustomMessage", async () => {});

			device.clear();
			const command = runner.getCommand("answer");
			assert.ok(command !== undefined);
			const deferred = command.handler("", runner.createCommandContext());
			await t.waitFor(
				() => {
					assert.match(device.output(), /Ready · question pending · f8 later/);
					assert.deepEqual(prompts.events, []);
					assert.ok(
						!("blocked" in requireRecord(custom.mock.calls[2]?.arguments[1], "deferred overlay")),
					);
				},
				{ interval: 10, timeout: 2_000 },
			);
			device.send("\x1b[B");
			device.send("\x1b[B");
			device.send("\r");
			device.send("draft");
			device.clear();
			device.send("\x1b[19~");
			await deferred;
			await t.waitFor(
				() => {
					assert.equal(send.mock.callCount(), 0);
					assert.match(device.output(), /Pending question · \/answer/);
					assert.deepEqual(prompts.events, []);
				},
				{ interval: 10, timeout: 2_000 },
			);

			device.clear();
			device.send("\x1b[19~");
			await waitForOutput(/draft/);
			const interrupt = tool.execute("blocking", {
				question: "Destination?",
				options: ["Local", "Cloud"],
			});
			await waitForOutput(/Destination\?/);
			device.send("\r");
			assert.match(JSON.stringify((await interrupt).content), /Local/);

			device.clear();
			device.send("\x1b[19~");
			await waitForOutput(/draft/);
			device.clear();
			device.send("\x1b");
			await waitForOutput(/options/);
			// JSON is the sixth row from the bottom of the 24-line terminal.
			device.send("\x1b[<0;6;19M");
			device.send("\x1b[<64;6;19M");
			device.clear();
			device.resize(75);
			await waitForOutput(/JSON/);
			device.send("\x1b[<0;6;19m");
			await t.waitFor(
				() => {
					assert.equal(send.mock.callCount(), 1);
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.match(
				jsonString(send.mock.calls[0]?.arguments[0]?.content, "submitted answer"),
				/Choose format\nJSON/,
			);
		} finally {
			await stopInteractive(mode);
			await runtime.dispose();
		}
	},
);
