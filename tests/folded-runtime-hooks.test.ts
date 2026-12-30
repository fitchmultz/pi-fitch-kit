import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { KIT_ROOT, useFoldedWorkspace } from "./support/folded-extensions-harness.test-support.ts";
import {
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
} from "./support/test-harness.test-support.ts";

await test("context hooks request shared messages; only finite stream routes get a provider filter", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { default: guard } = await import("../extensions/anthropic-image-guard.ts");
	const { default: ctxInfo } = await import("../extensions/ctx-info.ts");
	const { default: localDate } = await import("../extensions/local-date.ts");
	const { default: sessionName } = await import("../extensions/session-name.ts");
	const { default: fast } = await import("../extensions/fast-mode.ts");
	const { default: telemetry } = await import("../extensions/gemini-cache-telemetry.ts");

	async function subscription(factory: ExtensionFactory, event: string, expected: unknown) {
		return loadFactory(cwd, async (pi) => {
			const on = t.mock.method(pi, "on");
			await factory(pi);
			const calls: readonly { arguments: readonly unknown[] }[] = on.mock.calls;
			const matches = calls.filter((call) => call.arguments[0] === event);
			assert.equal(matches.length, 1, factory.name);
			assert.deepEqual(matches[0]?.arguments[2], expected, factory.name);
		});
	}
	for (const factory of [guard, ctxInfo, sessionName]) {
		await subscription(factory, "context_with_system", { readOnly: true });
	}
	await subscription(fast, "provider_stream_event", { providers: ["openai", "chatgpt-rotate"] });
	await subscription(telemetry, "provider_stream_event", undefined);

	const loaded = await subscription(localDate, "context_with_system", { readOnly: true });
	const [extension] = loaded.extensions;
	assert.ok(extension);
	const handlers = drivenHandlers(extension);
	const sessionManager = SessionManager.inMemory(cwd);
	loaded.runtime.appendEntry = (type, data) => sessionManager.appendCustomEntry(type, data);
	const system = Object.freeze({ role: "system", content: "prompt", timestamp: 1 });
	const user = Object.freeze({ role: "user", content: "next", timestamp: 2 });
	const messages = Object.freeze([system, user]);
	await handlerFor(handlers, "turn_start")({});
	const result = await handlerFor(handlers, "context_with_system")(
		{ messages },
		{ sessionManager },
	);
	const replay = requireRecord(result, "local date replay")["messages"];
	assert.ok(Array.isArray(replay));
	assert.equal(replay.length, 3);
	assert.equal(replay[0], system);
	assert.equal(replay[1], user);
	assert.equal(requireRecord(replay[2], "date marker")["customType"], "fitch-kit-local-date");
});

await test("extension startup defers command UIs, media processing and calculation", async () => {
	const probeScript = [
		"import { registerHooks } from 'node:module';",
		"const loaded = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (!context.parentURL?.includes('/node_modules/')) loaded.push(specifier);",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const entries = (await import('./package.json', { with: { type: 'json' } })).default.pi.extensions;",
		"for (const spec of entries) if (spec !== './extensions/setup-models.ts') await import(spec);",
		"const calcMod = await import('./dist/extensions/calculator.js');",
		"const { default: registerGuard, inspectShellCommand } = await import('./dist/extensions/tmux-guard.js');",
		"let guard;",
		"registerGuard({ on(name, handler) { if (name === 'tool_call') guard = handler; } });",
		"for (const toolName of ['bash', 'background_command']) {",
		"  await guard({ type: 'tool_call', toolName, input: { command: 'git status' } }, { cwd: process.cwd() });",
		"}",
		"await inspectShellCommand('git status', process.cwd());",
		"const { default: registerSearchGuard } = await import('./dist/extensions/search-guard.js');",
		"registerSearchGuard({ on(name, handler) { if (name === 'tool_call') guard = handler; } });",
		"for (const toolName of ['bash', 'background_command']) {",
		"  await guard({ type: 'tool_call', toolName, input: { command: 'git status' } });",
		"}",
		"const { prepareClaudeImages, fitClaudeRequest } = await import('./dist/extensions/anthropic-image-guard.js');",
		"const model = { api: 'anthropic-messages', id: 'claude-test' };",
		"const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];",
		"await prepareClaudeImages(model, messages);",
		"await fitClaudeRequest(model, { messages });",
		"const loadedAtStartup = [...loaded];",
		"let tool;",
		"calcMod.default({ registerTool(def) { tool = def; } });",
		"const result = await tool.execute('id-1', { expression: '0.1 + 0.2' });",
		"console.log(JSON.stringify({ loadedAtStartup, loadedAfterCalc: [...loaded], value: result.details.value }));",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: KIT_ROOT,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	const parsed = requireRecord(JSON.parse(probe.stdout.trim()), "lazy import probe");
	const startupSpecs = Array.isArray(parsed["loadedAtStartup"])
		? parsed["loadedAtStartup"].map(String)
		: [];
	const afterCalcSpecs = Array.isArray(parsed["loadedAfterCalc"])
		? parsed["loadedAfterCalc"].map(String)
		: [];
	const deferredPackages = new Set([
		"decimal.js",
		"entities",
		"entities/decode",
		"eventsource-parser",
		"eventsource-parser/stream",
		"expr-eval-fork",
		"marked",
		"unbash",
	]);
	const deferred = [
		"anthropic-image-resize-",
		"ask-dialogs-",
		"ask-keyboard-",
		"question-form-",
		"copy-message-clipboard-",
		"copy-message-content-",
		"copy-message-view-",
		"breakdown-",
		"stash-picker-",
		"overlay-",
		"tmux-guard-inspect-",
		"search-guard-inspect-",
		"tmux-guard-kill-",
		"tmux-guard-node-",
		"tts-speech-",
		"tts-player-",
		"tts-picker-",
		"write-prompt-dialog-",
		"write-prompt-history-",
		"calculator-eval-",
	];
	assert.deepEqual(
		startupSpecs.filter(
			(spec) =>
				deferredPackages.has(spec) ||
				spec.endsWith(".ts") ||
				deferred.some((chunk) => spec.includes(`/${chunk}`)),
		),
		[],
		"startup, plain shell calls and text requests must not load heavy modules",
	);
	assert.equal(
		afterCalcSpecs.some((spec) => spec.includes("/calculator-eval-")),
		true,
		"executing calculator must dynamically import its evaluation chunk",
	);
	assert.equal(parsed["value"], "0.3");

	// ctx-info must defer createCodemodeExtension() preview setup until /ctx is invoked in TUI.
	const ctxProbeScript = [
		"const { default: registerCtx } = await import('./extensions/ctx-info.ts');",
		"let codemodeSpreads = 0;",
		"let schemaReads = 0;",
		"const hooks = new Map();",
		"const parameters = { toJSON() { schemaReads++; return {}; } };",
		"const registered = new Map();",
		"const basePi = {",
		"  on(name, handler) { hooks.set(name, handler); return () => undefined; },",
		"  registerCommand(name, def) { registered.set(name, def); },",
		"  registerMessageRenderer() { throw new Error('preview must not register a host message renderer'); },",
		"  registerTool() {},",
		"  getActiveTools() { return ['test']; },",
		"  getAllTools() { return [{ name: 'test', description: 'tool', parameters }]; },",
		"  events: { emit() {}, on() { return () => undefined; } },",
		"};",
		"const fakePi = new Proxy(basePi, {",
		"  ownKeys(target) {",
		"    codemodeSpreads += 1;",
		"    return Reflect.ownKeys(target);",
		"  },",
		"});",
		"const ret = registerCtx(fakePi);",
		"const spreadsAfterRegister = codemodeSpreads;",
		"await registered.get('ctx').handler('', { hasUI: false, mode: 'print' });",
		"const spreadsAfterHeadlessCtx = codemodeSpreads;",
		"const tuiCtx = {",
		"  hasUI: true,",
		"  mode: 'tui',",
		"  cwd: process.cwd(),",
		"  model: { id: 'test', provider: 'test', contextWindow: 100000 },",
		"  getSystemPrompt: () => 'sys',",
		"  getSystemPromptOptions: () => ({ cwd: process.cwd() }),",
		"  getContextUsage: () => undefined,",
		"  sessionManager: { getSessionId: () => 's1', getBranch: () => [], getLeafId: () => null },",
		"  ui: { custom: async () => null, notify() {} },",
		"};",
		"for (let i = 0; i < 2; i++) {",
		"  hooks.get('context_with_system')({ messages: [{ role: 'system', content: 'sys', timestamp: i }] });",
		"  hooks.get('before_provider_request')({}, tuiCtx);",
		"}",
		"if (schemaReads !== 0) throw new Error('provider requests serialized the tool schemas');",
		"await registered.get('ctx').handler('', tuiCtx);",
		"const spreadsAfterFirstTuiCtx = codemodeSpreads;",
		"await registered.get('ctx').handler('', tuiCtx);",
		"const spreadsAfterSecondTuiCtx = codemodeSpreads;",
		"console.log(JSON.stringify({ syncRegister: ret === undefined, spreadsAfterRegister, spreadsAfterHeadlessCtx, spreadsAfterFirstTuiCtx, spreadsAfterSecondTuiCtx }));",
	].join("\n");
	const ctxProbe = spawnSync(process.execPath, ["--input-type=module", "-e", ctxProbeScript], {
		cwd: KIT_ROOT,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(ctxProbe.status, 0, ctxProbe.stderr);
	const ctxParsed = requireRecord(JSON.parse(ctxProbe.stdout.trim()), "ctx lazy probe");
	assert.equal(
		ctxParsed["syncRegister"],
		true,
		"registerCtx must register synchronously without awaiting codemode preview",
	);
	assert.equal(
		ctxParsed["spreadsAfterRegister"],
		0,
		"registerCtx must not invoke createCodemodeExtension() at startup",
	);
	assert.equal(
		ctxParsed["spreadsAfterHeadlessCtx"],
		0,
		"headless /ctx must not invoke createCodemodeExtension()",
	);
	assert.equal(
		ctxParsed["spreadsAfterFirstTuiCtx"],
		1,
		"first TUI /ctx must lazily invoke createCodemodeExtension() once",
	);
	assert.equal(
		ctxParsed["spreadsAfterSecondTuiCtx"],
		1,
		"subsequent TUI /ctx must reuse cached codemode preview",
	);
});
