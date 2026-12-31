import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fastMode from "../extensions/fast-mode.ts";
import {
	ANTHROPIC_TOGGLE,
	OPENAI_TOGGLE,
	openAIMode,
	writeEnabled,
	XAI_TOGGLE,
} from "../extensions/fast-mode-policy.ts";
import { googleTierStatePath } from "../extensions/google-tier.ts";
import {
	GATEWAY_GOOGLE,
	loadNativeModels,
	MODELS,
	spyStateRenames,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("startup flag conflicts and invalid --ultrafast block OpenAI input and survive only same-session reload", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra } = await loadNativeModels();

	await h.cmd("codex-fast", "ultrafast", h.uiCtx(astra));
	const ultraState = readFileSync(h.statePath, "utf8");
	const restoredStartup = { reason: "startup", restoredFromWorkingSession: true };
	const startupInput = handlerFor(h.handlers, "input");
	h.flags.set("fast", true);
	h.flags.set("ultrafast", true);
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(astra));
	assert.equal(readFileSync(h.statePath, "utf8"), ultraState);
	assert.match(h.notices.at(-1) ?? "", /Use either --fast or --ultrafast, not both/);
	assert.deepEqual(await startupInput({}, h.uiCtx(astra)), { action: "handled" });
	assert.equal(await startupInput({ source: "extension" }, h.uiCtx(astra)), undefined);
	for (const model of [MODELS.anthropicOpus, MODELS.gatewayGrok, MODELS.xai]) {
		assert.equal(await startupInput({ source: "interactive" }, h.uiCtx(model)), undefined);
	}
	assert.deepEqual(await startupInput({}, h.uiCtx(MODELS.gatewayGpt)), { action: "handled" });

	// Only reload on the same SessionManager inherits the launch error.
	const subsequentStarts = [
		restoredStartup,
		{ reason: "new" },
		{ reason: "resume" },
		{ reason: "fork" },
		{ reason: "reload" },
	];
	for (const event of subsequentStarts) {
		const fresh = await loadFactory(h.agentDir, fastMode);
		for (const [name, value] of h.flags) {
			fresh.runtime.flagValues.set(name, value);
		}
		const freshExtension = soleExtension(fresh);
		const freshHandlers = drivenHandlers(freshExtension);
		const isReload = event.reason === "reload";
		const manager = isReload ? h.defaultSession : SessionManager.inMemory(h.agentDir);
		fresh.runtime.appendEntry = (type, data) => {
			manager.appendCustomEntry(type, data);
		};
		if (isReload) {
			await h.runHandlers("session_shutdown", event, h.uiCtx(astra));
		}
		const freshInput = handlerFor(freshHandlers, "input");
		const ctx = h.uiCtx(astra, manager);
		await handlerFor(freshHandlers, "session_start")(event, ctx);
		try {
			assert.deepEqual(
				await freshInput({ source: "interactive" }, ctx),
				isReload ? { action: "handled" } : undefined,
			);
			assert.equal(
				await freshInput({ source: "interactive" }, h.uiCtx(MODELS.anthropicOpus, manager)),
				undefined,
			);
			assert.equal(readFileSync(h.statePath, "utf8"), ultraState);
			await commandFor(freshExtension.commands, "ultrafast").handler("off --session", ctx);
			assert.equal(await freshInput({}, ctx), undefined);
			assert.equal(
				await handlerFor(freshHandlers, "before_provider_request")(
					{ payload: { model: astra.id } },
					ctx,
				),
				undefined,
			);
			if (!isReload) {
				assert.deepEqual(await startupInput({}, h.uiCtx(astra)), { action: "handled" });
			}
		} finally {
			await handlerFor(freshHandlers, "session_shutdown")({ reason: "quit" }, ctx);
		}
	}

	await h.cmd("ultrafast", "reset --session", h.uiCtx(astra));
	await h.cmd("codex-fast", "off", h.uiCtx(astra));
	h.flags.set("fast", false);
	const offState = readFileSync(h.statePath, "utf8");
	for (const model of [MODELS.openai, codexAstra]) {
		await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(model));
		assert.equal(readFileSync(h.statePath, "utf8"), offState);
		assert.deepEqual(await startupInput({}, h.uiCtx(model)), { action: "handled" });
		await h.cmd("codex-fast", "off", h.uiCtx(model));
	}
});

await test("startup --fast and --ultrafast persist explicit shared tiers once without reapplying on reload, resume, fork, or restore", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, codexSol62, rotatedCodexSol62 } = await loadNativeModels();
	const sessionA = SessionManager.inMemory(h.agentDir);
	const startupInput = handlerFor(h.handlers, "input");
	const restoredStartup = { reason: "startup", restoredFromWorkingSession: true };
	const subsequentStarts = [
		restoredStartup,
		{ reason: "new" },
		{ reason: "resume" },
		{ reason: "fork" },
		{ reason: "reload" },
	];

	h.flags.set("ultrafast", true);
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(rotatedCodexSol62));
	assert.equal(
		(await h.openaiWireRequest(codexSol62, rotatedCodexSol62))["service_tier"],
		"ultrafast",
	);
	assert.equal(
		await startupInput({ source: "interactive" }, h.uiCtx(rotatedCodexSol62)),
		undefined,
	);
	assert.match(h.notices.at(-1) ?? "", /6x API\/credit price; 8x Codex included usage/);
	for (const reason of ["reload", "resume"]) {
		await h.runHandlers("session_start", { reason }, h.uiCtx(astra));
		assert.match(h.notices.at(-1) ?? "", /6x API\/credit price; 8x Codex included usage/);
	}

	await h.cmd("ultrafast", "off --session", h.uiCtx(astra, sessionA));
	const noticeCount = h.notices.length;
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(astra, sessionA));
	assert.equal(h.notices.length, noticeCount + 1);
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: ultrafast; session: off; effective: off.*6x API\/credit price/,
	);
	await h.cmd("ultrafast", "reset --session", h.uiCtx(astra, sessionA));
	await h.cmd("codex-fast", "off", h.uiCtx(astra));
	for (const event of subsequentStarts) {
		await h.runHandlers("session_start", event, h.uiCtx(astra));
		assert.equal((await h.openaiWireRequest(astra))["service_tier"], undefined);
	}
	await h.runHandlers("session_start", restoredStartup, h.uiCtx(codexAstra));
	assert.equal(await startupInput({}, h.uiCtx(codexAstra)), undefined);
	h.flags.set("ultrafast", false);

	h.flags.set("fast", true);
	const fastStartupNotices = h.notices.length;
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(MODELS.gatewayOpus));
	assert.equal(h.notices.length, fastStartupNotices + 1);
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: (?:inherit|off|ultrafast); effective: priority \(unavailable on this route\)/,
	);
	await h.runHandlers("session_start", { reason: "reload" }, h.uiCtx(MODELS.gatewayOpus));
	assert.equal(h.notices.length, fastStartupNotices + 1);
	assert.equal(
		requireRecord(JSON.parse(readFileSync(h.statePath, "utf8")), "codex-fast state")["enabled"],
		true,
	);
	await h.cmd("codex-fast", "off", h.uiCtx(MODELS.gatewayOpus));
	for (const event of subsequentStarts) {
		await h.runHandlers("session_start", event, h.uiCtx(MODELS.openai));
		assert.equal(
			requireRecord(JSON.parse(readFileSync(h.statePath, "utf8")), "fast state")["enabled"],
			false,
		);
		assert.equal(await h.requestPayload(MODELS.openai), undefined);
		assert.equal(h.status.get("codex-fast"), undefined);
	}
	h.flags.set("fast", false);
});

await test("invalid headless startup flags exit nonzero and block input on non-OpenAI routes", async (t) => {
	const h = await useFastModeHarness(t);
	const fresh = await loadFactory(h.agentDir, fastMode);
	const freshHandlers = drivenHandlers(soleExtension(fresh));
	fresh.runtime.flagValues.set("ultrafast", true);
	let shutdowns = 0;
	const ctx = {
		...h.uiCtx(MODELS.gatewayOpus, SessionManager.inMemory(h.agentDir)),
		hasUI: false,
		shutdown: () => {
			shutdowns += 1;
		},
	};
	const errors: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => {
		errors.push(args.join(" "));
	});
	const initialExitCode = process.exitCode;
	try {
		await handlerFor(freshHandlers, "session_start")({ reason: "startup" }, ctx);
		assert.equal(shutdowns, 1);
		assert.equal(process.exitCode, 1);
		assert.deepEqual(await handlerFor(freshHandlers, "input")({}, ctx), { action: "handled" });
		assert.match(errors.join("\n"), /Ultrafast requires/);
		assert.equal(await handlerFor(freshHandlers, "input")({ source: "extension" }, ctx), undefined);
	} finally {
		process.exitCode = initialExitCode;
		await handlerFor(freshHandlers, "session_shutdown")({ reason: "quit" }, ctx);
	}
});

await test("DefaultResourceLoader defers @earendil-works/pi-ai when loading built dist/extensions/fast-mode.js", () => {
	const checkout = join(import.meta.dirname, "..");
	const probeScript = [
		"import assert from 'node:assert/strict';",
		"import { mkdtempSync, rmSync } from 'node:fs';",
		"import { registerHooks } from 'node:module';",
		"import { tmpdir } from 'node:os';",
		"import { join } from 'node:path';",
		"const checkout = process.cwd();",
		"const piAiResolutions = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (specifier.includes('pi-ai') && context.parentURL?.includes(checkout) && !context.parentURL.includes('/node_modules/')) {",
		"      piAiResolutions.push(specifier);",
		"    }",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const { DefaultResourceLoader, SettingsManager } = await import('@earendil-works/pi-coding-agent');",
		"const dir = mkdtempSync(join(tmpdir(), 'pi-fast-loader-'));",
		"try {",
		"  const loader = new DefaultResourceLoader({",
		"    cwd: dir,",
		"    agentDir: dir,",
		"    settingsManager: SettingsManager.inMemory({}),",
		"    additionalExtensionPaths: [join(checkout, 'dist/extensions/fast-mode.js')],",
		"    noExtensions: true,",
		"    noSkills: true,",
		"    noContextFiles: true,",
		"    noPromptTemplates: true,",
		"    noThemes: true,",
		"  });",
		"  await loader.reload();",
		"  assert.deepEqual(loader.getExtensions().errors, []);",
		"  assert.equal(loader.getExtensions().extensions.length, 1);",
		"  console.log(JSON.stringify(piAiResolutions));",
		"} finally {",
		"  rmSync(dir, { recursive: true, force: true });",
		"}",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: checkout,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(JSON.parse(probe.stdout.trim()), []);
});

await test("state files write atomically with 0o600, roll back EXDEV, and recover from transient EMFILE reads without cache poisoning", async (t) => {
	const h = await useFastModeHarness(t);
	const renameSpy = spyStateRenames(t);

	assert.equal(ANTHROPIC_TOGGLE.statePath(), join(h.agentDir, "anthropic-fast.json"));
	assert.equal(OPENAI_TOGGLE.statePath(), join(h.agentDir, "openai-codex-fast.json"));
	assert.equal(XAI_TOGGLE.statePath(), join(h.agentDir, "xai-fast.json"));
	assert.equal(googleTierStatePath(), join(h.agentDir, "google-tier.json"));

	writeEnabled(h.anthropicStatePath, true);
	await h.cmd("google-tier", "priority", h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(renameSpy.renames.length, 2);
	const [firstRename, secondRename] = renameSpy.renames;
	assert.ok(firstRename !== undefined && secondRename !== undefined);
	assert.equal(firstRename.to, h.anthropicStatePath);
	assert.match(firstRename.from, /\.tmp$/);
	assert.equal(secondRename.to, h.googleStatePath);
	assert.match(secondRename.from, /\.tmp$/);
	assert.deepEqual(readdirSync(h.agentDir).sort(), ["anthropic-fast.json", "google-tier.json"]);
	if (process.platform !== "win32") {
		assert.equal(statSync(h.anthropicStatePath).mode & 0o777, 0o600);
		assert.equal(statSync(h.googleStatePath).mode & 0o777, 0o600);
	}

	const prior = readFileSync(h.anthropicStatePath, "utf8");
	renameSpy.failNext(Object.assign(new Error("simulated rename failure"), { code: "EXDEV" }));
	assert.throws(() => writeEnabled(h.anthropicStatePath, false), { code: "EXDEV" });
	assert.equal(readFileSync(h.anthropicStatePath, "utf8"), prior);
	assert.deepEqual(readdirSync(h.agentDir).sort(), ["anthropic-fast.json", "google-tier.json"]);

	// Transient EMFILE read failure must not poison the stat cache on unchanged-stat retry.
	const realReadFileSync = fs.readFileSync;
	const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "readFileSync");
	assert.ok(originalDescriptor);
	writeFileSync(h.statePath, JSON.stringify({ enabled: true, tier: "priority" }));
	let failEmfile = true;
	Object.defineProperty(fs, "readFileSync", {
		configurable: true,
		enumerable: originalDescriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			if (failEmfile && path === h.statePath) {
				throw Object.assign(new Error("Too many open files"), { code: "EMFILE" });
			}
			const result: unknown = Reflect.apply(realReadFileSync, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	try {
		assert.equal(openAIMode(), "off");
		failEmfile = false;
		assert.equal(openAIMode(), "priority");
	} finally {
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
	}
	rmSync(h.statePath, { force: true });
	assert.equal(openAIMode(), "off");
});
