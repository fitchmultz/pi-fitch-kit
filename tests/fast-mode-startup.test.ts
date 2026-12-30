import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeContext } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	FAST_MODE_EXT_PATH,
	GATEWAY_GOOGLE,
	GATEWAY_OPUS,
	GATEWAY_PLACEHOLDER_URL,
	loadNativeModels,
	MODELS,
	openStateWatchers,
	realRenameSync,
	setRenameFailure,
	stateFileRenames,
	useFastModeHarness,
	waitFor,
} from "./support/fast-mode-harness.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("startup flags validate conflicts, isolate reloads/restores, and persist explicit shared tiers", async (t) => {
	const h = await useFastModeHarness(t);
	const { astra, codexAstra, codexSol62, rotatedCodexSol62 } = await loadNativeModels();
	const sessionA = SessionManager.inMemory(h.agentDir);
	const localCommand = async (args: string, sessionManager = sessionA, model: unknown = astra) => {
		await commandFor(h.commands, "ultrafast").handler(args, h.uiCtx(model, sessionManager));
	};

	// An invalid launch blocks only interactive OpenAI input in the affected session.
	await commandFor(h.commands, "codex-fast").handler("ultrafast", h.uiCtx(astra));
	const ultraState = readFileSync(h.statePath, "utf8");
	const restoredStartup = { reason: "startup", restoredFromWorkingSession: true };
	const startupInput = handlerFor(h.handlers, "input");
	h.flags.set("fast", true);
	h.flags.set("ultrafast", true);
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(astra));
	assert.equal(readFileSync(h.statePath, "utf8"), ultraState);
	assert.match(h.notices.at(-1) ?? "", /Use either --fast or --ultrafast, not both/);
	assert.deepEqual(await startupInput({}, h.uiCtx(astra)), { action: "handled" });
	assert.equal(
		await startupInput({ source: "extension" }, h.uiCtx(astra)),
		undefined,
		"startup recovery must not swallow intercom or extension-delivered input",
	);
	for (const model of [MODELS.anthropicOpus, MODELS.gatewayGrok, MODELS.xai]) {
		assert.equal(await startupInput({ source: "interactive" }, h.uiCtx(model)), undefined);
	}
	assert.deepEqual(await startupInput({}, h.uiCtx(MODELS.gatewayGpt)), { action: "handled" });

	// Historical working sessions can contain both flags set to true. Neither a
	// restore nor another SDK session may inherit or resolve this launch's error.
	const subsequentStarts = [
		restoredStartup,
		{ reason: "new" },
		{ reason: "resume" },
		{ reason: "fork" },
		{ reason: "reload" },
	];
	for (const event of subsequentStarts) {
		const fresh = await discoverAndLoadExtensions([FAST_MODE_EXT_PATH], h.agentDir, h.agentDir);
		assert.deepEqual(fresh.errors, []);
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
		await handlerFor(freshHandlers, "session_shutdown")({ reason: "quit" }, ctx);
	}
	await commandFor(h.commands, "ultrafast").handler("reset --session", h.uiCtx(astra));
	await commandFor(h.commands, "codex-fast").handler("off", h.uiCtx(astra));
	h.flags.set("fast", false);
	const offState = readFileSync(h.statePath, "utf8");
	for (const model of [MODELS.openai, codexAstra]) {
		await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(model));
		assert.equal(readFileSync(h.statePath, "utf8"), offState);
		assert.deepEqual(await handlerFor(h.handlers, "input")({}, h.uiCtx(model)), {
			action: "handled",
		});
		await commandFor(h.commands, "codex-fast").handler("off", h.uiCtx(model));
	}
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(rotatedCodexSol62));
	assert.equal(
		(await h.openaiWireRequest(codexSol62, rotatedCodexSol62))["service_tier"],
		"ultrafast",
		"--ultrafast must select the explicit shared tier",
	);
	assert.equal(
		await handlerFor(h.handlers, "input")({ source: "interactive" }, h.uiCtx(rotatedCodexSol62)),
		undefined,
		"--ultrafast must allow interactive input on gpt-6.2-sol",
	);
	assert.match(
		h.notices.at(-1) ?? "",
		/6x API\/credit price; 8x Codex included usage/,
		"startup activation must show billing and entitlement",
	);
	for (const reason of ["reload", "resume"]) {
		await h.runHandlers("session_start", { reason }, h.uiCtx(astra));
		assert.match(
			h.notices.at(-1) ?? "",
			/6x API\/credit price; 8x Codex included usage/,
			`${reason} must announce restored Ultrafast policy`,
		);
	}
	await localCommand("off --session");
	const noticeCount = h.notices.length;
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(astra, sessionA));
	assert.equal(
		h.notices.length,
		noticeCount + 1,
		"shared startup activation must warn even when this session is off",
	);
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: ultrafast; session: off; effective: off.*6x API\/credit price/,
	);
	await localCommand("reset --session");
	await commandFor(h.commands, "codex-fast").handler("off", h.uiCtx(astra));
	for (const event of subsequentStarts) {
		await h.runHandlers("session_start", event, h.uiCtx(astra));
		assert.equal(
			(await h.openaiWireRequest(astra))["service_tier"],
			undefined,
			`${event.reason} must not reapply --ultrafast`,
		);
	}
	// The restored model need not be the one that originally accepted --ultrafast.
	await h.runHandlers("session_start", restoredStartup, h.uiCtx(codexAstra));
	assert.equal(await handlerFor(h.handlers, "input")({}, h.uiCtx(codexAstra)), undefined);
	h.flags.set("ultrafast", false);

	h.flags.set("fast", true);
	const fastStartupNotices = h.notices.length;
	await h.runHandlers("session_start", { reason: "startup" }, h.uiCtx(GATEWAY_OPUS));
	assert.equal(
		h.notices.length,
		fastStartupNotices + 1,
		"--fast cold startup must confirm shared priority mode",
	);
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: (?:inherit|off|ultrafast); effective: priority \(unavailable on this route\)/,
	);
	await h.runHandlers("session_start", { reason: "reload" }, h.uiCtx(GATEWAY_OPUS));
	assert.equal(
		h.notices.length,
		fastStartupNotices + 1,
		"reload must not repeat the --fast startup notice",
	);
	await commandFor(h.commands, "codex-fast").handler("status", h.uiCtx(GATEWAY_OPUS));
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: (?:inherit|off|ultrafast); effective: priority \(unavailable on this route\)/,
	);
	assert.equal(
		requireRecord(JSON.parse(readFileSync(h.statePath, "utf8")), "codex-fast state")["enabled"],
		true,
		"--fast must enable shared OpenAI fast state",
	);
	await commandFor(h.commands, "codex-fast").handler("off", h.uiCtx(GATEWAY_OPUS));
	for (const event of subsequentStarts) {
		await h.runHandlers("session_start", event, h.uiCtx(MODELS.openai));
		assert.equal(
			requireRecord(JSON.parse(readFileSync(h.statePath, "utf8")), "fast state")["enabled"],
			false,
			`${event.reason} must preserve explicit fast off despite --fast`,
		);
		assert.equal(
			await h.requestPayload(MODELS.openai),
			undefined,
			`${event.reason} must not restore priority requests`,
		);
		assert.equal(
			h.status.get("codex-fast"),
			undefined,
			`${event.reason} must leave the fast footer off`,
		);
	}
	h.flags.set("fast", false);
});

await test("fast-mode startup defers @earendil-works/pi-ai and compat under DefaultResourceLoader, snapshots options, and writes state atomically", async (t) => {
	const h = await useFastModeHarness(t);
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
	assert.deepEqual(
		JSON.parse(probe.stdout.trim()),
		[],
		"DefaultResourceLoader.reload() must not resolve @earendil-works/pi-ai or compat from fast-mode",
	);

	// Mutating caller options right after fastStream() returns must not alter the request.
	const { ANTHROPIC_TOGGLE, OPENAI_TOGGLE, XAI_TOGGLE, fastStream, writeEnabled } =
		await import("../extensions/fast-mode-policy.ts");
	let capturedPayload: Record<string, unknown> | undefined;
	let capturedUrl: string | undefined;
	const mutableEnv = { CLOUDFLARE_ACCOUNT_ID: "orig-acct", CLOUDFLARE_GATEWAY_ID: "orig-gw" };
	const mutableHeaders = { "x-caller-marker": "original" };
	const mutableBudgets = { high: 1234 };
	const mutableToolChoice = { type: "tool", name: "orig_tool" };
	const mutableOptions: Record<string, unknown> = {
		apiKey: "test",
		maxRetries: 0,
		reasoning: "high",
		thinkingBudgets: mutableBudgets,
		toolChoice: mutableToolChoice,
		env: mutableEnv,
		headers: mutableHeaders,
		onPayload: (body: unknown) => {
			if (typeof body === "object" && body !== null) {
				return { ...body, metadata: { tag: "original" } };
			}
			return body;
		},
		fetch: async (
			input: unknown,
			init: { body?: unknown; headers?: RequestInit["headers"] } = {},
		) => {
			capturedUrl = String(input);
			const headers = new Headers(init.headers);
			assert.equal(headers.get("x-caller-marker"), "original");
			if (typeof init.body === "string") {
				capturedPayload = requireRecord(JSON.parse(init.body), "snapshotted payload");
			}
			const events = [
				{
					type: "message_start",
					message: { id: "msg_snap", model: "claude-sonnet-4-6", usage: { input_tokens: 1 } },
				},
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { output_tokens: 1 },
				},
				{ type: "message_stop" },
			];
			return new Response(
				events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	};
	const snapshottedStream = fastStream(
		{
			id: "claude-sonnet-4-6",
			name: "claude-sonnet-4-6",
			api: "anthropic-messages",
			provider: "cloudflare-ai-gateway",
			baseUrl: GATEWAY_PLACEHOLDER_URL,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		},
		normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
		mutableOptions,
	);
	assert.equal(typeof snapshottedStream.push, "function");
	assert.equal(typeof snapshottedStream.end, "function");
	assert.equal(typeof snapshottedStream.result, "function");
	assert.equal(typeof snapshottedStream[Symbol.asyncIterator], "function");
	mutableEnv.CLOUDFLARE_ACCOUNT_ID = "mutated-acct";
	mutableHeaders["x-caller-marker"] = "mutated";
	mutableBudgets.high = 9999;
	mutableToolChoice.name = "mutated_tool";
	mutableOptions["onPayload"] = (body: unknown) => ({
		...(typeof body === "object" && body !== null ? body : {}),
		metadata: { tag: "mutated" },
	});
	mutableOptions["thinkingEnabled"] = true;
	mutableOptions["thinkingBudgetTokens"] = 1024;
	for await (const _event of snapshottedStream) {
		// Drain stream.
	}
	await snapshottedStream.result();
	assert.ok(capturedUrl !== undefined && capturedPayload !== undefined);
	assert.ok(
		capturedUrl.includes("/orig-acct/orig-gw/"),
		`expected original gateway URL, got ${capturedUrl}`,
	);
	assert.deepEqual(capturedPayload["metadata"], { tag: "original" });
	assert.deepEqual(
		capturedPayload["thinking"],
		{ type: "enabled", budget_tokens: 1234, display: "summarized" },
		"mutated thinkingBudgets or thinkingEnabled must not alter the dispatched request",
	);
	assert.deepEqual(
		capturedPayload["tool_choice"],
		{ type: "tool", name: "orig_tool" },
		"mutated toolChoice must not alter the dispatched request",
	);

	const { googleTierStatePath } = await import("../extensions/google-tier.ts");
	const altDir = mkdtempSync(join(tmpdir(), "pi-kit-agent-alt-"));
	const previousDir = process.env["PI_CODING_AGENT_DIR"];
	t.after(() => {
		if (previousDir === undefined) {
			delete process.env["PI_CODING_AGENT_DIR"];
		} else {
			process.env["PI_CODING_AGENT_DIR"] = previousDir;
		}
		rmSync(altDir, { recursive: true, force: true });
	});
	process.env["PI_CODING_AGENT_DIR"] = altDir;
	assert.equal(ANTHROPIC_TOGGLE.statePath(), join(altDir, "anthropic-fast.json"));
	assert.equal(OPENAI_TOGGLE.statePath(), join(altDir, "openai-codex-fast.json"));
	assert.equal(XAI_TOGGLE.statePath(), join(altDir, "xai-fast.json"));
	assert.equal(googleTierStatePath(), join(altDir, "google-tier.json"));

	stateFileRenames.length = 0;
	writeEnabled(ANTHROPIC_TOGGLE.statePath(), true);
	await commandFor(h.commands, "google-tier").handler("priority", h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(
		stateFileRenames.length,
		2,
		"both writeEnabled and google-tier must commit via renameSync",
	);
	const [firstRename, secondRename] = stateFileRenames;
	assert.ok(firstRename !== undefined && secondRename !== undefined);
	assert.equal(firstRename.to, join(altDir, "anthropic-fast.json"));
	assert.match(firstRename.from, /\.tmp$/);
	assert.equal(secondRename.to, join(altDir, "google-tier.json"));
	assert.match(secondRename.from, /\.tmp$/);
	assert.deepEqual(readdirSync(altDir).sort(), ["anthropic-fast.json", "google-tier.json"]);
	if (process.platform !== "win32") {
		assert.equal(statSync(join(altDir, "anthropic-fast.json")).mode & 0o777, 0o600);
		assert.equal(statSync(join(altDir, "google-tier.json")).mode & 0o777, 0o600);
	}

	const prior = readFileSync(join(altDir, "anthropic-fast.json"), "utf8");
	setRenameFailure(Object.assign(new Error("simulated rename failure"), { code: "EXDEV" }));
	assert.throws(() => writeEnabled(ANTHROPIC_TOGGLE.statePath(), false), { code: "EXDEV" });
	assert.equal(readFileSync(join(altDir, "anthropic-fast.json"), "utf8"), prior);
	assert.deepEqual(readdirSync(altDir).sort(), ["anthropic-fast.json", "google-tier.json"]);

	// The state watcher must rebind cleanly and refresh footer immediately when
	// PI_CODING_AGENT_DIR changes without requiring a new session_start.
	process.env["PI_CODING_AGENT_DIR"] = previousDir;
	writeFileSync(join(h.agentDir, "google-tier.json"), JSON.stringify({ tier: "standard" }));
	await h.runHandlers("session_start", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(openStateWatchers.size, 1);
	assert.equal(h.status.get("google-tier"), undefined);
	process.env["PI_CODING_AGENT_DIR"] = altDir;
	writeFileSync(join(altDir, "google-tier.json"), JSON.stringify({ tier: "priority" }));
	await h.runHandlers(
		"before_provider_request",
		{ payload: { config: {} } },
		h.uiCtx(GATEWAY_GOOGLE),
	);
	assert.equal(openStateWatchers.size, 1, "rebound watcher must replace the prior handle");
	assert.equal(
		h.status.get("google-tier"),
		"accent:Google priority",
		"rebinding on PI_CODING_AGENT_DIR switch must update footer immediately",
	);
	const altProbe = ".watcher-probe";
	let altReady = false;
	for (const altWatcher of openStateWatchers) {
		altWatcher.on("change", (_event, filename: unknown) => {
			if (filename === altProbe) {
				altReady = true;
			}
		});
	}
	await waitFor(() => {
		if (altReady) {
			return true;
		}
		writeFileSync(join(altDir, altProbe), "{}\n");
		return false;
	}, "rebound altDir watcher readiness");
	const altExternal = join(altDir, ".external-google-tier");
	writeFileSync(altExternal, JSON.stringify({ tier: "flex" }));
	realRenameSync(altExternal, join(altDir, "google-tier.json"));
	await waitFor(
		() => h.status.get("google-tier") === "accent:Google flex",
		"rebound Google watcher refresh in altDir",
	);
	const oldExternal = join(h.agentDir, ".external-google-tier");
	writeFileSync(oldExternal, JSON.stringify({ tier: "priority" }));
	realRenameSync(oldExternal, join(h.agentDir, "google-tier.json"));
	await delay(80);
	assert.equal(
		h.status.get("google-tier"),
		"accent:Google flex",
		"writes to old agentDir after rebind must not overwrite active footer",
	);
	await h.runHandlers("session_shutdown", {}, h.uiCtx(GATEWAY_GOOGLE));
	assert.equal(openStateWatchers.size, 0);
});

await test("invalid headless startup flags block input on non-OpenAI routes", async (t) => {
	const h = await useFastModeHarness(t);
	const fresh = await discoverAndLoadExtensions([FAST_MODE_EXT_PATH], h.agentDir, h.agentDir);
	assert.deepEqual(fresh.errors, []);
	const freshHandlers = drivenHandlers(soleExtension(fresh));
	fresh.runtime.flagValues.set("ultrafast", true);
	let shutdowns = 0;
	const ctx = {
		...h.uiCtx(GATEWAY_OPUS, SessionManager.inMemory(h.agentDir)),
		hasUI: false,
		shutdown: () => {
			shutdowns += 1;
		},
	};
	const errors: string[] = [];
	const originalError = console.error;
	const initialExitCode = process.exitCode;
	console.error = (...args: unknown[]) => {
		errors.push(args.join(" "));
	};
	try {
		await handlerFor(freshHandlers, "session_start")({ reason: "startup" }, ctx);
		assert.equal(shutdowns, 1);
		assert.equal(process.exitCode, 1);
		assert.deepEqual(
			await handlerFor(freshHandlers, "input")({}, ctx),
			{ action: "handled" },
			"headless startup errors must block non-OpenAI routes too",
		);
		assert.match(errors.join("\n"), /Ultrafast requires/);
		assert.equal(
			await handlerFor(freshHandlers, "input")({ source: "extension" }, ctx),
			undefined,
			"extension-sourced input stays untouched",
		);
	} finally {
		console.error = originalError;
		process.exitCode = initialExitCode;
		await handlerFor(freshHandlers, "session_shutdown")({ reason: "quit" }, ctx);
	}
});
