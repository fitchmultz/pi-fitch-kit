import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import ctxInfo from "../extensions/ctx-info.ts";
import { KIT_ROOT, useFoldedWorkspace } from "./support/folded-extensions-harness.test-support.ts";
import {
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("context hooks opt into read-only sharing and stream hooks filter only finite provider sets", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { default: guard } = await import("../extensions/anthropic-image-guard.ts");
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

	const expectations: ReadonlyArray<readonly [ExtensionFactory, string, unknown]> = [
		[guard, "context_with_system", { readOnly: true }],
		[ctxInfo, "context_with_system", { readOnly: true }],
		[sessionName, "context_with_system", { readOnly: true }],
		[fast, "provider_stream_event", { providers: ["openai", "chatgpt-rotate"] }],
		[telemetry, "provider_stream_event", undefined],
	];
	for (const [factory, event, expected] of expectations) {
		await subscription(factory, event, expected);
	}

	const loaded = await subscription(localDate, "context_with_system", { readOnly: true });
	const handlers = drivenHandlers(soleExtension(loaded));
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

await test("built extension startup and plain-input fast paths defer heavy dependencies and lazy chunks", () => {
	const probeScript = [
		"import { registerHooks } from 'node:module';",
		"const loaded = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (!context.parentURL?.includes('/node_modules/')) loaded.push(specifier);",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const pkg = (await import('./package.json', { with: { type: 'json' } })).default;",
		"const runtimeDeps = Object.keys(pkg.dependencies);",
		"for (const spec of pkg.pi.extensions) if (spec !== './extensions/setup-models.ts') await import(spec);",
		"const { default: registerCtx } = await import('./dist/extensions/ctx-info.js');",
		"const syncCtxRegister = registerCtx({ on() {}, registerCommand() {} }) === undefined;",
		"for (const spec of ['./dist/extensions/backtick-guard.js', './dist/extensions/tmux-guard.js', './dist/extensions/search-guard.js']) {",
		"  const { default: register } = await import(spec);",
		"  let onToolCall;",
		"  register({ on(name, handler) { if (name === 'tool_call') onToolCall = handler; } });",
		"  for (const toolName of ['bash', 'background_command']) {",
		"    await onToolCall({ type: 'tool_call', toolName, input: { command: 'git status' } }, { cwd: process.cwd() });",
		"  }",
		"}",
		"const { inspectShellCommand } = await import('./dist/extensions/tmux-guard.js');",
		"await inspectShellCommand('git status', process.cwd());",
		"const { prepareClaudeImages, fitClaudeRequest } = await import('./dist/extensions/anthropic-image-guard.js');",
		"const model = { api: 'anthropic-messages', id: 'claude-test' };",
		"const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];",
		"await prepareClaudeImages(model, messages);",
		"await fitClaudeRequest(model, { messages });",
		"const loadedAtStartup = [...loaded];",
		"const { default: registerCalc } = await import('./dist/extensions/calculator.js');",
		"let tool;",
		"registerCalc({ registerTool(def) { tool = def; } });",
		"const result = await tool.execute('id-1', { expression: '0.1 + 0.2' });",
		"console.log(JSON.stringify({ runtimeDeps, syncCtxRegister, loadedAtStartup, loadedAfterCalc: [...loaded], value: result.details.value }));",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: KIT_ROOT,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.error, undefined);
	assert.equal(probe.status, 0, probe.stderr);
	const parsed = requireRecord(JSON.parse(probe.stdout.trim()), "lazy import probe");
	const runtimeDeps = Array.isArray(parsed["runtimeDeps"]) ? parsed["runtimeDeps"].map(String) : [];
	const startupSpecs = Array.isArray(parsed["loadedAtStartup"])
		? parsed["loadedAtStartup"].map(String)
		: [];
	const afterCalcSpecs = Array.isArray(parsed["loadedAfterCalc"])
		? parsed["loadedAfterCalc"].map(String)
		: [];
	const isRuntimeDep = (spec: string): boolean =>
		runtimeDeps.some((dep) => spec === dep || spec.startsWith(`${dep}/`));
	// Esbuild emits shared static chunks as `chunks/chunk-<HASH>.js`; dynamic imports get named chunks.
	const isNamedLazyChunk = (spec: string): boolean =>
		spec.includes("/chunks/") && !/\/chunks\/chunk-[A-Za-z0-9]+\.js$/.test(spec);

	assert.equal(
		parsed["syncCtxRegister"],
		true,
		"ctx-info must register synchronously without eagerly loading preview modules",
	);
	assert.ok(runtimeDeps.length > 0);
	assert.deepEqual(
		startupSpecs.filter(
			(spec) => isRuntimeDep(spec) || spec.endsWith(".ts") || isNamedLazyChunk(spec),
		),
		[],
		"startup, plain shell calls, and text requests must not load heavy dependencies or lazy chunks",
	);
	assert.equal(
		afterCalcSpecs.some((spec) => spec === "decimal.js" || spec === "expr-eval-fork"),
		true,
		"executing calculator must dynamically load its math runtime",
	);
	assert.equal(parsed["value"], "0.3");
});
