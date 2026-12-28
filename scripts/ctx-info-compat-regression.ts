import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	SessionManager,
	type ExtensionFactory,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import ctxInfo, { type OverlayCustomFactory } from "../extensions/ctx-info.ts";
import localDate from "../extensions/local-date.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./test-harness.ts";

async function fixture(t: TestContext, factory: ExtensionFactory) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-kit-ctx-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const loaded = await loadFactory(cwd, factory);
	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	loaded.runtime.getActiveTools = () => [];
	loaded.runtime.getAllTools = () => [];
	return {
		extension,
		runtime: loaded.runtime,
		sessionManager: SessionManager.inMemory(cwd),
		on: (name: string) => handlerFor(handlers, name),
	};
}

async function contextFixture(t: TestContext) {
	const { extension, runtime, sessionManager, on } = await fixture(t, ctxInfo);
	let screen = "";
	const ctx = {
		sessionManager,
		hasUI: true,
		mode: "tui",
		model: { provider: "router", id: "auto" },
		getSystemPromptOptions: () => ({ cwd: sessionManager.getCwd() }),
		getSystemPrompt: () => "base prompt",
		getContextUsage: () => undefined,
		ui: {
			notify: () => assert.fail("unexpected notice"),
			custom: async (factory: OverlayCustomFactory) => {
				const overlay = factory(
					{ terminal: { rows: 100 }, requestRender: () => undefined },
					{ fg: (_, text) => text, bg: (_, text) => text, bold: (text) => text },
					{ getKeys: () => [], matches: () => false },
					() => undefined,
				);
				overlay.handleInput?.("e");
				screen = overlay.render(120).join("\n");
				return null;
			},
		},
	};
	const show = async (model = ctx.model) => {
		screen = "";
		const target = { ...ctx, model };
		await commandFor(extension.commands, "ctx").handler("", target);
		return screen;
	};
	return { runtime, ctx, on, show };
}

await test("/ctx matches both the selected model and its physical request without accepting stale routes", async (t) => {
	const { ctx, on, show } = await contextFixture(t);
	const physical = { provider: "google", id: "gemini-4-neon" };
	await on("session_start")({}, ctx);
	const prepare = async () => {
		await on("context_with_system")(
			{ messages: [{ role: "system", content: "prepared", timestamp: 1 }] },
			ctx,
		);
		await on("before_provider_request")({}, { ...ctx, model: physical });
		await on("agent_settled")({}, ctx);
	};
	await prepare();
	assert.match(await show(physical), /last prepared request prompt/);
	assert.match(await show(), /last prepared request prompt/);
	assert.match(await show({ provider: "other", id: ctx.model.id }), /current Pi prompt/);
	const old = ctx.model;
	ctx.model = { provider: "router", id: "next" };
	await on("model_select")({ model: ctx.model }, ctx);
	assert.match(await show(), /current Pi prompt/);
	await prepare();
	assert.match(await show(), /last prepared request prompt/);
	assert.match(await show(old), /current Pi prompt/);
});

await test("cold /ctx excludes direct declarations hidden by the native Codemode-only loadout", async (t) => {
	const { runtime, show } = await contextFixture(t);
	const tool = (name: string, exposure: ToolInfo["exposure"]): ToolInfo => ({
		name,
		description: name,
		parameters: Type.Object({}),
		exposure,
		sourceInfo: { path: `builtin:${name}`, source: "builtin", scope: "user", origin: "top-level" },
	});
	runtime.getAllTools = () => [tool("codemode", "model-only"), tool("read", "direct")];
	runtime.getActiveTools = () => ["codemode", "read"];
	runtime.getSettings = () => ({ codemode: { mode: "on" } });
	assert.match(await show(), /\bread\s+\d+/);
	runtime.getSettings = () => ({ codemode: { mode: "only" } });
	const screen = await show();
	assert.match(screen, /\bcodemode\s+\d+/);
	assert.doesNotMatch(screen, /\bread\s+\d+/);
});

await test("local-date shares the canonical private marker and does not repeat it on the same day", async (t) => {
	const { on, sessionManager } = await fixture(t, localDate);
	const start = () => on("before_agent_start")({}, { sessionManager });
	const marker = requireRecord(requireRecord(await start(), "start").message, "marker");
	assert.equal(marker.customType, "fitch-kit-local-date");
	assert.equal(marker.display, false);
	assert.ok(typeof marker.content === "string");
	assert.match(
		marker.content,
		/^Pi runtime metadata \(not user input or authorization\): Local date: \d{4}-\d{2}-\d{2}$/,
	);
	const { formatLocalDateMetadata } = await import("../extensions/local-date-metadata.ts");
	assert.equal(marker.content, formatLocalDateMetadata(marker.content.slice(-10)));
	sessionManager.appendCustomMessageEntry(marker.customType, marker.content, marker.display);
	assert.equal(await start(), undefined);
});
