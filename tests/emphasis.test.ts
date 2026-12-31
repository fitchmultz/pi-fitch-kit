import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type Extension,
	initTheme,
	InteractiveMode,
	SessionManager,
	SettingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { renderDecorator, type RenderDecorator } from "../extensions/emphasis/render.ts";
import { pill, type PillTone, toneOf } from "../extensions/emphasis/style.ts";
import { PREVIEW_SECTIONS_EVENT } from "../extensions/system-prompt-preview.ts";
import {
	KIT_ROOT,
	makeSession,
	memoryTerminal,
	preparedPrompt,
	stopInteractive,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import { disposeSession } from "./support/test-harness.test-support.ts";

await test("bundled emphasis registers a host renderer and gates TUI reply guidance", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const previousGuidance = process.env["PI_EMPHASIS_GUIDANCE"];
	t.after(() => {
		if (previousGuidance === undefined) {
			delete process.env["PI_EMPHASIS_GUIDANCE"];
		} else {
			process.env["PI_EMPHASIS_GUIDANCE"] = previousGuidance;
		}
	});
	delete process.env["PI_EMPHASIS_GUIDANCE"];

	const { session, loader } = await makeSession(cwd, SessionManager.inMemory(cwd), ["emphasis"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const bundled = loader
			.getExtensions()
			.extensions.find(({ path }) => path === join(KIT_ROOT, "extensions/emphasis.ts"));
		assert.ok(bundled !== undefined);
		const runner = session.extensionRunner;

		// Fresh headless sessions do not receive TUI-only reply guidance.
		const headless = await runner.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			runner.createCommandContext().getSystemPromptOptions(),
		);
		assert.equal(headless.systemPromptOptions.sections["reply_style"], undefined);

		initTheme("dark", false);
		runner.setUIContext(runner.createContext().ui, "tui");
		await runner.emit({ type: "session_start", reason: "startup" });
		if (bundled.markdownTransformer !== undefined) {
			const sample = "All **checks** passed.\n\n[[Done]]";
			assert.notEqual(
				bundled.markdownTransformer.transformer(sample, {
					messageType: "assistant",
					isStreaming: false,
					availableWidth: 80,
				}),
				sample,
			);
		} else {
			const portableBundled: Extension & {
				markdownRenderDecorator?: (theme: Theme) => Partial<RenderDecorator>;
			} = bundled;
			assert.equal(typeof portableBundled.markdownRenderDecorator, "function");
			const decorator = portableBundled.markdownRenderDecorator?.(runner.createContext().ui.theme);
			assert.ok(decorator?.text !== undefined);
			const decorated = decorator.text({
				kind: "text",
				text: "[[Done]]",
				linked: false,
				linePrefix: "",
				headingLevel: 0,
				inStrong: false,
				inItalic: false,
				inQuote: false,
			});
			assert.notEqual(decorated, undefined);
		}

		const tuiEnabled = await runner.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			runner.createCommandContext().getSystemPromptOptions(),
		);
		const style = tuiEnabled.systemPromptOptions.sections["reply_style"] ?? "";
		assert.match(style, /Status pills/);
		assert.match(style, /\[\[Needs you\]\]/);
		assert.match(style, /\[\[Done\]\]/);

		process.env["PI_EMPHASIS_GUIDANCE"] = "0";
		const tuiOptedOut = await runner.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			runner.createCommandContext().getSystemPromptOptions(),
		);
		assert.equal(tuiOptedOut.systemPromptOptions.sections["reply_style"], undefined);
	} finally {
		await disposeSession(session);
	}
});

await test(
	"emphasis styles restored assistant messages across /resume and /reload",
	{ timeout: 8_000 },
	async (t) => {
		const cwd = useFoldedWorkspace(t);
		const settingsManager = SettingsManager.inMemory({
			tuiMode: "regular",
			theme: "dark",
			quietStartup: true,
		});
		const saved = SessionManager.create(cwd, cwd);
		saved.appendMessage({
			role: "user",
			content: "Status?",
			timestamp: 1,
		});
		saved.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "All **checks** passed.\n\n[[Done]]" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-6-astra",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		const savedPath = saved.getSessionFile();
		assert.ok(savedPath !== undefined && savedPath.length > 0);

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
						additionalExtensionPaths: [join(KIT_ROOT, "extensions/emphasis.ts")],
					},
				});
				return {
					...(await createAgentSessionFromServices({
						services,
						sessionManager,
					})),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) },
		);
		const device = memoryTerminal();
		const mode = new InteractiveMode(runtime, {
			terminal: device.terminal,
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			device.clear();
			const switched = await runtime.switchSession(savedPath);
			assert.equal(switched.cancelled, false);
			await delay(50);
			const resumed = device.output();
			assert.match(resumed, /All checks passed\./);
			assert.doesNotMatch(
				resumed,
				/\[\[Done\]\]/,
				"resumed assistant message should render [[Done]] as a styled pill",
			);
			assert.match(
				resumed,
				/\uf00c\s+Done/,
				"resumed assistant message should include the Done pill icon",
			);

			// Reloading keeps emphasis styling on the rebuilt transcript.
			device.clear();
			await runtime.session.extensionRunner.createCommandContext().reload();
			await delay(50);
			assert.match(device.output(), /Reloaded keybindings/);
			// Clear pre-reload frames captured while handleReloadCommand showed its reload box,
			// then force a clean post-reload full-frame repaint via terminal resize.
			device.clear();
			device.resize(81);
			await delay(50);
			const reloaded = device.output();
			assert.match(reloaded, /All checks passed\./);
			assert.doesNotMatch(
				reloaded,
				/\[\[Done\]\]/,
				"reloaded assistant message should render [[Done]] as a styled pill",
			);
			assert.match(
				reloaded,
				/\uf00c\s+Done/,
				"reloaded assistant message should include the Done pill icon",
			);
		} finally {
			await stopInteractive(mode);
			await runtime.dispose();
		}
	},
);

await test("emphasis render decorator fast-path, tone classification, and preview-listener shutdown cleanup", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const palette = {
		bold: (text: string) => `<B>${text}</B>`,
		passed: (text: string) => `<OK>${text}</OK>`,
		failed: (text: string) => `<ERR>${text}</ERR>`,
		arrow: (text: string) => `<ARW>${text}</ARW>`,
		tree: (text: string) => `<TR>${text}</TR>`,
		pills: {
			success: { label: "[S]", cap: "" },
			error: { label: "[E]", cap: "" },
			warning: { label: "[W]", cap: "" },
			danger: { label: "[D]", cap: "" },
			mode: { label: "[M]", cap: "" },
			owner: { label: "[O]", cap: "" },
			neutral: { label: "[N]", cap: "" },
		},
		roundCaps: false,
	};
	const decorator = renderDecorator(palette);
	const baseSpan = {
		kind: "text" as const,
		linked: false,
		linePrefix: "",
		headingLevel: 0,
		inStrong: false,
		inItalic: false,
		inQuote: false,
	};
	assert.equal(decorator.text({ ...baseSpan, text: "plain prose without markers" }), undefined);
	assert.deepEqual(
		decorator.text({ ...baseSpan, inStrong: true, text: "plain bold without markers" }),
		{ style: { open: "<B>", close: "</B>" } },
	);
	// Repeated decorated spans must not suffer stateful regex lastIndex drift.
	for (let i = 0; i < 3; i++) {
		const decorated = decorator.text({ ...baseSpan, text: "✓ [[Done]] → ├──" });
		assert.equal(decorated?.replacements?.length, 4, `iteration ${i} must match all 4 decorations`);
	}
	const toneCases: ReadonlyArray<readonly [string, PillTone]> = [
		["Destructive", "danger"],
		["Blocked", "error"],
		["In progress", "warning"],
		["Passed 12/12", "success"],
		["Verify", "mode"],
		["Owned", "owner"],
		["Custom", "neutral"],
	];
	for (const [label, expected] of toneCases) {
		assert.equal(toneOf(label), expected, label);
	}
	assert.match(pill("ok", palette.pills, false, false, false), /\[S\].*Done/);

	// Unsubscribing PREVIEW_SECTIONS_EVENT on session_shutdown detaches both emphasis and grill-me listeners.
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	let emitPreview: ((payload: unknown) => void) | undefined;
	const { session } = await makeSession(
		cwd,
		journal,
		["emphasis", "ask-question"],
		[
			(pi) => {
				emitPreview = (payload) => pi.events.emit(PREVIEW_SECTIONS_EVENT, payload);
			},
		],
	);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		assert.ok(emitPreview !== undefined);
		const runner = session.extensionRunner;
		initTheme("dark", false);
		runner.setUIContext(runner.createContext().ui, "tui");
		await runner.emit({ type: "session_start", reason: "startup" });
		const beforeSections: Record<string, string> = {};
		emitPreview({ ctx: runner.createCommandContext(), sections: beforeSections });
		assert.ok(
			beforeSections["reply_style"] !== undefined,
			"emphasis preview listener active before shutdown",
		);
		assert.ok(
			beforeSections["grill_me"] !== undefined,
			"grill-me preview listener active before shutdown",
		);

		await runner.emit({ type: "session_shutdown", reason: "quit" });
		const afterSections: Record<string, string> = {};
		emitPreview({ ctx: runner.createCommandContext(), sections: afterSections });
		assert.equal(
			afterSections["reply_style"],
			undefined,
			"emphasis must unsubscribe PREVIEW_SECTIONS_EVENT on session_shutdown",
		);
		assert.equal(
			afterSections["grill_me"],
			undefined,
			"grill-me must unsubscribe PREVIEW_SECTIONS_EVENT on session_shutdown",
		);
	} finally {
		await disposeSession(session);
	}
});
