import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	type SessionEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	promptBuilder,
	writerContextSection,
	writerSystemPrompt,
} from "../extensions/write-prompt-writer.ts";
import {
	assistantBase,
	claudeWriter,
	createWritePromptHarness,
	googleWriter,
	rewriteStyle,
} from "./support/write-prompt-harness.test-support.ts";

await describe("write-prompt system prompt retargeting, persistent mode stripping, and writer context", async () => {
	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	await test("strips <persistent_mode> and assistant replay metadata for /draft and /side-question", async () => {
		for (const command of ["draft", "side-question"]) {
			const model = {
				provider: "openai",
				api: "openai-responses",
				id: "gpt-6.3-astra",
				reasoning: true,
			};
			const deadline = { deadline: "2026-01-02T00:00:00Z", reason: "activated" as const };
			const reply = {
				...assistantBase,
				model: model.id,
				stopReason: "stop" as const,
				content: [{ type: "text" as const, text: "Earlier reply" }],
			};
			const earlierQuestion = { role: "user" as const, content: "Earlier question", timestamp: 1 };
			const earlierReply = {
				...reply,
				persistent: true,
				providerThinkingLevel: "persistent",
				persistentDeadline: deadline,
				reasoningDeadline: deadline,
				openaiResponsesReplay: {
					contentLength: 1,
					timingItems: [
						{
							beforeContentIndex: 0,
							item: { type: "reasoning_deadline" as const, id: "rd-1", ...deadline },
						},
					],
				},
			};
			const history = [earlierQuestion, earlierReply];
			const before = structuredClone(history);
			const requests: { context: piAi.Context; options: piAi.SimpleStreamOptions }[] = [];
			const branchEntries: SessionEntry[] = [
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message: earlierQuestion,
				},
				{
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-01-01T00:00:01.000Z",
					message: earlierReply,
				},
			];
			harness.resetState();
			await harness.writerCommand(command).handler(
				"Follow up",
				harness.ctx({
					model,
					getSystemPrompt: () =>
						"Session\n\n<persistent_mode>\nRolling 24h budget.\nUse clock and background_command.\n</persistent_mode>\n\n<style>\nTerse\n</style>",
					getSystemPromptOptions: () => ({
						cwd: "/repo",
						sections: {
							persistent_mode: "Rolling 24h budget.\nUse clock and background_command.",
							style: "Terse",
						},
					}),
					sessionManager: {
						getBranch: () => branchEntries,
						getLeafId: () => "a1",
						buildSessionProjection: () => buildSessionProjection(branchEntries, "a1"),
					},
					modelRegistry: {
						complete: async (
							_model: unknown,
							context: piAi.Context,
							options: piAi.SimpleStreamOptions,
						) => {
							requests.push({ context, options });
							return reply;
						},
					},
				}),
			);
			assert.equal(requests.length, 1);
			const request = requests[0];
			assert.ok(request);
			assert.deepEqual(request.context.messages.slice(0, 2), [before[0], reply]);
			assert.equal(
				request.context.systemPrompt,
				`Session\n\n<style>\nTerse\n</style>\n\n<writer_context>\nYou are an off-transcript ${
					command === "side-question" ? "side-question" : "prompt"
				} writer (openai/gpt-6.3-astra), NOT the session agent. The active session agent being addressed is openai/gpt-6.3-astra.${command === "side-question" ? "" : rewriteStyle}\n</writer_context>`,
			);
			assert.equal(request.context.tools, undefined);
			assert.equal(request.options.reasoning, "high");
			assert.equal("persistent" in request.options, false);
			assert.deepEqual(history, before);
		}
	});

	await test("writerContextSection and writerSystemPrompt handle persisted, busy, fresh, active-run, and forced prompts", () => {
		const fg = { id: "fg-model", name: "Foreground", provider: "test" };
		const writer = { id: "writer-model", name: "Writer", provider: "test" };
		const fgSection =
			"<model>\nYou are powered by the model Foreground (id: fg-model, provider: test).\n</model>";
		const writerSection =
			"<model>\nYou are powered by the model Writer (id: writer-model, provider: test).\n</model>";
		const expectedContext = writerContextSection(writer, fg, "write_prompt");
		const expectedSideContext = writerContextSection(writer, fg, "side_question");
		const cwd = "/repo/work";

		assert.equal(
			expectedContext,
			`<writer_context>\nYou are an off-transcript prompt writer (test/writer-model), NOT the session agent. The active session agent being addressed is Foreground (test/fg-model).${rewriteStyle}\n</writer_context>`,
		);
		assert.equal(
			expectedSideContext,
			"<writer_context>\nYou are an off-transcript side-question writer (test/writer-model), NOT the session agent. The active session agent being addressed is Foreground (test/fg-model).\n</writer_context>",
		);
		assert.equal(
			writerContextSection(writer, undefined),
			`<writer_context>\nYou are an off-transcript prompt writer (test/writer-model), NOT the session agent. No active session model is selected.${rewriteStyle}\n</writer_context>`,
		);

		// 1. Persisted transcript sections preserve the session's <model> while stripping
		// <persistent_mode> and appending <writer_context>, even when tool text contains </docs>.
		const manager = SessionManager.inMemory(cwd);
		const project =
			"<project_context>\nQuoted <persistent_mode>example</persistent_mode>\n</project_context>";
		const sections = {
			preamble: "You are pi.",
			project_context: project,
			tools: "<tools>\n- doc_tool: prints\n</docs>\non its own line\n</tools>",
			docs: "<docs>\nReal docs\n</docs>",
			model: fgSection,
			cwd: `<cwd>\n${cwd}\n</cwd>`,
			persistent_mode: "<persistent_mode>\nRolling 24h budget.\n</persistent_mode>",
		};
		manager.appendMessage({ role: "system", content: "", sections, timestamp: 1 });
		const persistedPrompt = piAi.getSystemMessageText({
			role: "system",
			content: "",
			sections,
			timestamp: 1,
		});
		const persistedRetargeted = writerSystemPrompt(
			{
				model: fg,
				sessionManager: manager,
				getSystemPrompt: () => persistedPrompt,
				getSystemPromptOptions: () => ({ cwd, sections: {} }),
			},
			writer,
		);
		assert.ok(
			persistedRetargeted.includes(fgSection),
			"preserves session <model> section instead of overwriting with writer",
		);
		assert.ok(
			!persistedRetargeted.includes(writerSection),
			"never overwrites <model> with the off-transcript writer identity",
		);
		assert.equal(
			persistedRetargeted,
			`${persistedPrompt.replace(`\n\n${sections.persistent_mode}`, "")}\n\n${expectedContext}`,
		);
		assert.ok(persistedRetargeted.includes(project));
		assert.ok(
			persistedRetargeted.includes("- doc_tool: prints\n</docs>\n"),
			"preserves tool snippet verbatim",
		);

		// Turn 1 introduced reply_style. Turn 2 adds Persistent before the style hook
		// runs, but replay appends the new key after the existing custom sections.
		const busy = SessionManager.inMemory(cwd);
		const { persistent_mode: budget, ...base } = sections;
		const builtins = { ...base, host: "<host>\nOS: macOS\n</host>" };
		const style = "<reply_style>\nKeep terse.\n</reply_style>";
		const extra = "<extra>\nQuoted </reply_style> inside another section\n</extra>";
		busy.appendMessage({
			role: "system",
			content: "",
			sections: { ...builtins, reply_style: style, extra },
			timestamp: 1,
		});
		busy.appendMessage({
			role: "system",
			content: "",
			sections: { persistent_mode: budget },
			timestamp: 2,
		});
		const busyPrompt = (prompt: string) =>
			writerSystemPrompt(
				{ model: fg, sessionManager: busy, isIdle: () => false, getSystemPrompt: () => prompt },
				writer,
			);
		const live = [...Object.values(builtins), budget, extra, style].join("\n\n");
		assert.equal(
			busyPrompt(live),
			`${[...Object.values(builtins), extra, style].join("\n\n")}\n\n${expectedContext}`,
		);
		for (const opaque of [
			live.replace(project, "forced"),
			live.replace(extra, style),
			live.replace("Keep terse.", "Changed."),
		]) {
			assert.equal(busyPrompt(opaque), opaque);
		}

		// A model switch adds guidance before docs, not after host where replay first encounters the key.
		const guidance = "<model_guidance>\nBe direct.\n</model_guidance>";
		busy.appendMessage({
			role: "system",
			content: "",
			sections: { model_guidance: guidance, model: "<model>\nPrevious model\n</model>" },
			timestamp: 3,
		});
		const switched = live.replace(sections.docs, `${guidance}\n\n${sections.docs}`);
		assert.equal(
			busyPrompt(switched),
			`${switched.replace(`\n\n${budget}`, "")}\n\n${expectedContext}`,
		);
		for (const opaque of [
			switched.replace(guidance, "different guidance"),
			`${switched}\n\nextra`,
		]) {
			assert.equal(busyPrompt(opaque), opaque);
		}

		// 2. Fresh unpersisted Turn 0 preserves session <model> and strips <persistent_mode>.
		const freshManager = SessionManager.inMemory(cwd);
		const freshPrompt = [
			"You are pi.",
			project,
			`<tools>\n- doc_tool: prints\n</docs>\n${fgSection}\n\n<cwd>\n${cwd}\n</cwd>\n</tools>`,
			"<docs>\nReal docs\n</docs>",
			fgSection,
			`<cwd>\n${cwd}\n</cwd>`,
			"<host>\nOS: macOS\n</host>",
			sections.persistent_mode,
			"<reply_style>\nKeep terse.\n</reply_style>",
		].join("\n\n");
		const freshRetargeted = writerSystemPrompt(
			{
				model: fg,
				sessionManager: freshManager,
				getSystemPrompt: () => freshPrompt,
				getSystemPromptOptions: () => ({
					cwd,
					sections: { persistent_mode: "Rolling 24h budget.", reply_style: "Keep terse." },
				}),
			},
			writer,
		);
		assert.equal(
			freshRetargeted.split(fgSection).length - 1,
			2,
			"both quoted example and host session <model> stay intact",
		);
		assert.equal(
			freshRetargeted.split(writerSection).length - 1,
			0,
			"writer never overwrites <model>",
		);
		assert.ok(freshRetargeted.includes(project));
		assert.ok(!freshRetargeted.includes(sections.persistent_mode));
		assert.ok(freshRetargeted.includes("<reply_style>\nKeep terse.\n</reply_style>"));
		assert.ok(freshRetargeted.endsWith(expectedContext));

		// During agent_start the run options already include later hooks' edits,
		// but there is no transcript entry to consult yet.
		const runOptions = {
			cwd,
			customPrompt: project,
			model: fg,
			host: { platform: "linux", release: "", arch: "arm64", nodeVersion: "v26" },
			sections: { persistent_mode: "Rolling 24h budget.", reply_style: "Keep terse." },
		};
		const snapshot = structuredClone(runOptions);
		const starting = [
			project,
			fgSection,
			`<cwd>\n${cwd}\n</cwd>`,
			"<host>\nOS: Linux (linux, arm64)\nNode: v26\n</host>",
			budget,
			style,
		].join("\n\n");
		const startingContext = {
			model: fg,
			sessionManager: freshManager,
			isIdle: () => false,
			getSystemPrompt: () => starting,
		};
		const run = { options: runOptions, render: () => starting };
		assert.equal(
			writerSystemPrompt(startingContext, writer, run),
			`${starting.replace(`\n\n${budget}`, "")}\n\n${expectedContext}`,
		);
		assert.deepEqual(runOptions, snapshot);
		assert.equal(
			writerSystemPrompt(startingContext, writer, {
				...run,
				options: { ...runOptions, forceSystemPrompt: starting },
			}),
			starting,
		);
		const stale = `${starting}\n\nDifferent run`;
		assert.equal(
			writerSystemPrompt({ ...startingContext, getSystemPrompt: () => stale }, writer, run),
			stale,
		);

		// Tool continuation replaces run options before journaling the new deadline.
		const clean = starting.replace(`\n\n${budget}`, "");
		const expectedWriter = `${clean}\n\n${expectedContext}`;
		const renewed = "<persistent_mode>\nUpdated 24h budget. Use clock.\n</persistent_mode>";
		const initiallyOff = {
			options: { ...runOptions, sections: { reply_style: "Keep terse." } },
			render: () => clean,
			activeTools: () => ["clock"],
		};
		const continuing = (prompt: string, tracked: Parameters<typeof writerSystemPrompt>[2] = run) =>
			writerSystemPrompt({ ...startingContext, getSystemPrompt: () => prompt }, writer, tracked);
		assert.equal(continuing(`${clean}\n\n${renewed}`, initiallyOff), expectedWriter);
		assert.equal(continuing(starting.replace(budget, renewed)), expectedWriter);
		assert.equal(continuing(clean), expectedWriter);
		const buildSystemPrompt = promptBuilder();
		if (buildSystemPrompt !== undefined) {
			const initial = {
				cwd,
				model: fg,
				selectedTools: ["read"],
				hiddenTools: [],
				toolSnippets: { read: "Read a file" },
				sections: { reply_style: "Keep terse." },
			};
			const baseOptions = { ...initial, hiddenTools: ["read"] };
			const effective = {
				...baseOptions,
				sections: { ...initial.sections, persistent_mode: "Updated 24h budget. Use clock." },
			};
			const before = structuredClone(effective);
			const visible = buildSystemPrompt(initial);
			const hidden = buildSystemPrompt(effective);
			assert.match(visible, /^- read:/m);
			assert.doesNotMatch(hidden, /^- read:/m);
			const tracked = {
				options: initial,
				render: () => visible,
				activeTools: () => ["read"],
			};
			const context = {
				...startingContext,
				getSystemPrompt: () => hidden,
			};
			const expected = `${buildSystemPrompt(baseOptions)}\n\n${expectedContext}`;
			assert.equal(
				writerSystemPrompt(
					{ ...context, getSystemPromptOptions: () => baseOptions },
					writer,
					tracked,
				),
				expected,
			);
			const withEffective = { ...context, getEffectiveSystemPromptOptions: () => effective };
			assert.equal(writerSystemPrompt(withEffective, writer, tracked), expected);
			assert.deepEqual(effective, before);
		}
		for (const opaque of [
			starting.replace(budget, renewed).replace(project, "Edited project instructions"),
			starting.replace(budget, `${budget}\n\n${renewed}`),
			starting.replace(budget, `${renewed}\n\nUnrelated instructions`),
			starting.replace(budget, renewed).replace(style, "Changed style"),
		]) {
			assert.equal(continuing(opaque), opaque);
		}
		assert.deepEqual(runOptions, snapshot);

		// 3. Forced prompts stay verbatim.
		const forcedText = `CUSTOM FORCED PROMPT\n\n${project}\n\n${fgSection}\n\n<cwd>\n${cwd}\n</cwd>`;
		const forcedManager = SessionManager.inMemory(cwd);
		forcedManager.appendMessage({ role: "system", content: forcedText, timestamp: 1 });
		assert.equal(
			writerSystemPrompt(
				{
					model: fg,
					sessionManager: forcedManager,
					getSystemPrompt: () => forcedText,
					getSystemPromptOptions: () => ({ cwd, sections: {} }),
				},
				writer,
			),
			forcedText,
			"opaque forced transcript prompt stays verbatim even when ending with quoted <model>+<cwd>",
		);
		assert.equal(
			writerSystemPrompt(
				{
					model: fg,
					sessionManager: freshManager,
					getSystemPrompt: () => forcedText,
					getSystemPromptOptions: () => ({ cwd, forceSystemPrompt: forcedText, sections: {} }),
				},
				writer,
			),
			forcedText,
			"forceSystemPrompt option stays verbatim",
		);
		assert.equal(
			writerSystemPrompt(
				{
					model: fg,
					isIdle: () => false,
					sessionManager: manager,
					getSystemPrompt: () => forcedText,
					getSystemPromptOptions: () => ({ cwd, sections: {} }),
				},
				writer,
			),
			forcedText,
			"active run forced prompt stays verbatim even with an ordinary transcript and no base forceSystemPrompt",
		);
	});

	await test("preserves active session <model> and separates fallback writer in <writer_context> across all commands", async () => {
		const astraModel = {
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			provider: "chatgpt-rotate",
			reasoning: true,
		};
		const astraSection =
			"<model>\nYou are powered by the model GPT-6.3 Astra (id: gpt-6.3-astra, provider: chatgpt-rotate).\n</model>";
		const sessionSystem = `You are pi.\n\n${astraSection}\n\n<cwd>\n/repo\n</cwd>`;
		for (const command of ["xqc", "side-question", "draft", "ambitious", "unreasonable", "ste"]) {
			const capturedPrompts: Array<{ model: string; systemPrompt: string }> = [];
			harness.resetState();
			await harness.writerCommand(command).handler(
				"are you not aware of what model you are?",
				harness.ctx({
					model: astraModel,
					getSystemPrompt: () => sessionSystem,
					getSystemPromptOptions: () => ({ cwd: "/repo", sections: {} }),
					modelRegistry: {
						find: (provider: string, id: string) =>
							[googleWriter, claudeWriter].find(
								(candidate) => candidate.provider === provider && candidate.id === id,
							),
						hasConfiguredAuth: () => true,
						getAvailable: () => [googleWriter, claudeWriter],
						complete: async (
							model: { provider: string; id: string },
							context: { systemPrompt?: string },
						) => {
							capturedPrompts.push({
								model: `${model.provider}/${model.id}`,
								systemPrompt: context.systemPrompt ?? "",
							});
							if (model.provider === "google") {
								return {
									...piAi.fauxAssistantMessage("", { stopReason: "error" }),
									provider: model.provider,
									model: model.id,
									errorMessage: "429 rate limited",
								};
							}
							return {
								...piAi.fauxAssistantMessage(`reply from ${model.id}`, { stopReason: "stop" }),
								provider: model.provider,
								model: model.id,
							};
						},
					},
					ui: {
						...harness.baseUi,
						select: async () => (command === "side-question" ? "Dismiss" : "Deny"),
					},
				}),
			);
			const opusPrompts = capturedPrompts.filter(
				(entry) => entry.model === "anthropic/claude-opus-5-5",
			);
			assert.ok(opusPrompts.length >= 1, `${command} fell back to anthropic/claude-opus-5-5`);
			for (const entry of opusPrompts) {
				assert.ok(
					entry.systemPrompt.includes(astraSection),
					`${command} must keep active session model inside <model>`,
				);
				assert.ok(
					!entry.systemPrompt.includes("<model>\nYou are powered by the model claude-opus-5-5"),
					`${command} must never overwrite <model> with claude-opus-5-5`,
				);
				const side = command === "side-question";
				assert.ok(
					entry.systemPrompt.endsWith(
						`<writer_context>\nYou are an off-transcript ${side ? "side-question" : "prompt"} writer (anthropic/claude-opus-5-5), NOT the session agent. The active session agent being addressed is GPT-6.3 Astra (chatgpt-rotate/gpt-6.3-astra).${side ? "" : rewriteStyle}\n</writer_context>`,
					),
					`${command} must declare writer vs session agent in <writer_context>`,
				);
			}
		}
	});
});
