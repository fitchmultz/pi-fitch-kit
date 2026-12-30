import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	GOOGLE_CARBON,
	GOOGLE_NEON,
	loadNativeModels,
	MODELS,
	useFastModeHarness,
} from "./support/fast-mode-harness.test-support.ts";
import { commandFor, handlerFor } from "./support/test-harness.test-support.ts";

await test("fast-mode registration surface, defaults, rates, and command contracts", async (t) => {
	const h = await useFastModeHarness(t);
	const { fastRates } = await import("../extensions/fast-mode-policy.ts");

	// The mandatory beta header can only survive pi-ai's last-write-wins client
	// assembly via a fetch-time append, so Anthropic fast mode must be a scoped
	// provider override, never a before_provider_headers write.
	assert.equal(
		h.handlers["before_provider_headers"],
		undefined,
		"the headers hook cannot preserve OAuth beta markers",
	);
	assert.deepEqual([...h.providers.keys()].sort(), ["anthropic", "cloudflare-ai-gateway"]);
	for (const provider of h.providers.values()) {
		assert.equal(provider.api, "anthropic-messages");
		assert.equal(typeof provider.streamSimple, "function");
	}
	assert.equal(typeof handlerFor(h.handlers, "before_provider_request"), "function");
	assert.deepEqual([...h.commands.keys()].sort(), [
		"anthropic-fast",
		"codex-fast",
		"fast",
		"google-tier",
		"ultrafast",
		"xai-fast",
	]);
	assert.equal(h.flags.get("fast"), false, "--fast must default off");
	assert.equal(h.flags.get("ultrafast"), false, "--ultrafast must default off");
	assert.match(
		h.extension.flags.get("fast")?.description ?? "",
		/shared OpenAI priority\/fast mode.*persists across sessions/,
	);
	assert.match(
		h.extension.flags.get("ultrafast")?.description ?? "",
		/shared Ultrafast requests.*persists across sessions/,
	);
	assert.deepEqual(
		fastRates({ input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }),
		{ input: 30, output: 150, cacheRead: 3, cacheWrite: 37.5 },
		"fast mode bills double, so reported rates must double",
	);
});

await test("fixed-option commands provide accurate argument completions", async (t) => {
	const h = await useFastModeHarness(t);
	const complete = async (name: string, prefix: string) => {
		const completions = commandFor(h.commands, name).getArgumentCompletions;
		if (completions === undefined) {
			throw new Error(`/${name} must define getArgumentCompletions`);
		}
		return await completions(prefix);
	};
	const values = async (name: string, prefix: string) =>
		(await complete(name, prefix))?.map((item) => item.value) ?? null;

	for (const name of ["anthropic-fast", "xai-fast"]) {
		const all = await complete(name, "");
		assert.ok(all !== null);
		assert.deepEqual(
			all.map((item) => item.value),
			["on", "off", "toggle", "status"],
		);
		assert.ok(
			all.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
		);
		assert.deepEqual(await values(name, "o"), ["on", "off", "toggle"]);
		assert.deepEqual(await values(name, "STS"), ["status"]);
		assert.equal(await complete(name, "ultrafast"), null);
		assert.equal(await complete(name, "on "), null);
		assert.equal(await complete(name, "on extra"), null);
	}

	for (const name of ["codex-fast", "fast"]) {
		const all = await complete(name, "");
		assert.ok(all !== null);
		assert.deepEqual(
			all.map((item) => item.value),
			["on", "off", "toggle", "status", "ultrafast"],
		);
		assert.ok(
			all.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
		);
		assert.deepEqual(await values(name, "ult"), ["ultrafast"]);
		assert.deepEqual(await values(name, "utf"), ["ultrafast"]);
		assert.equal(await complete(name, "nope"), null);
		assert.equal(await complete(name, "on "), null);
		assert.equal(await complete(name, "on --session"), null);
	}

	const googleAll = await complete("google-tier", "");
	assert.ok(googleAll !== null);
	assert.deepEqual(
		googleAll.map((item) => item.value),
		["standard", "flex", "priority", "status"],
	);
	assert.ok(
		googleAll.every((item) => item.label === item.value && (item.description?.length ?? 0) > 0),
	);
	assert.deepEqual(await values("google-tier", "f"), ["flex"]);
	assert.deepEqual(await values("google-tier", "flx"), ["flex"]);
	assert.deepEqual(await values("google-tier", "ST"), ["standard", "status"]);
	assert.equal(await complete("google-tier", "batch"), null);
	assert.equal(await complete("google-tier", "flex "), null);
	assert.equal(await complete("google-tier", "flex extra"), null);

	const ultrafastAll = await complete("ultrafast", "");
	assert.ok(ultrafastAll !== null);
	assert.deepEqual(
		ultrafastAll.map((item) => item.value),
		["on", "off", "toggle", "status", "reset --session", "--session"],
	);
	assert.ok(ultrafastAll.every((item) => (item.description?.length ?? 0) > 0));
	assert.deepEqual(await values("ultrafast", "on"), ["on", "--session", "reset --session"]);
	assert.deepEqual(await values("ultrafast", "rst"), ["reset --session"]);
	assert.deepEqual(await values("ultrafast", "--"), ["--session", "reset --session"]);
	assert.deepEqual(await values("ultrafast", "on "), ["on --session"]);
	assert.deepEqual(await values("ultrafast", "on --s"), ["on --session"]);
	assert.deepEqual(await values("ultrafast", "on --ssn"), ["on --session"]);
	assert.deepEqual(await values("ultrafast", "reset "), ["reset --session"]);
	assert.deepEqual(await values("ultrafast", "--session "), [
		"--session on",
		"--session off",
		"--session toggle",
		"--session status",
		"--session reset",
	]);
	assert.deepEqual(await values("ultrafast", "--session rst"), ["--session reset"]);
	assert.equal(await complete("ultrafast", "nope"), null);
	assert.equal(await complete("ultrafast", "nope "), null);
	assert.equal(await complete("ultrafast", "on extra"), null);
	assert.equal(await complete("ultrafast", "--session --session"), null);
	assert.equal(await complete("ultrafast", "on --session "), null);
	assert.equal(await complete("ultrafast", "on --session extra"), null);
	assert.equal(await complete("ultrafast", "--session on "), null);
});

await test("portable tier transforms preserve untouched inputs and share native wire gates", async () => {
	const { astra } = await loadNativeModels();
	const { applyOpenAiOrXaiTierToPayload: apply, applyGoogleTierToPayload: google } =
		await import("../extensions/fast-mode-payload.ts");
	const payload = Object.freeze({ model: astra.id, config: Object.freeze({ temperature: 0 }) });
	assert.deepEqual(apply(payload, astra, "ultrafast"), { ...payload, service_tier: "ultrafast" });
	assert.deepEqual(apply(payload, MODELS.xai, "priority"), {
		...payload,
		service_tier: "priority",
	});
	assert.equal(apply(payload, MODELS.anthropicOpus, "priority"), payload);
	assert.equal(apply(payload, { ...astra, api: "anthropic-messages" }, "priority"), payload);
	assert.equal(apply(payload, astra, undefined), payload);
	assert.equal(apply(payload, astra, "fast"), payload);
	assert.deepEqual(google(payload, GOOGLE_NEON, "flex"), { ...payload, service_tier: "flex" });
	assert.deepEqual(google(payload, GOOGLE_CARBON, "priority"), {
		...payload,
		config: { temperature: 0, serviceTier: "priority" },
	});
	assert.equal(google(payload, MODELS.openai, "priority"), payload);
	assert.equal(google(payload, GOOGLE_CARBON, undefined), payload);
});

await test("inactive route notices explain why simple toggles do not apply", async (t) => {
	const h = await useFastModeHarness(t);
	const { nativeOpus } = await loadNativeModels();
	const dir = mkdtempSync(join(h.agentDir, "inactive-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scoped = (model: unknown) => ({
		...h.uiCtx(model, SessionManager.inMemory(dir)),
		agentDir: dir,
	});
	await commandFor(h.commands, "anthropic-fast").handler("on", scoped(MODELS.copilotOpus));
	assert.equal(h.notices.at(-1), "Anthropic fast mode ON (inactive on this model)");
	await commandFor(h.commands, "xai-fast").handler("on", scoped(MODELS.openai));
	assert.equal(h.notices.at(-1), "xAI fast mode ON (inactive on this model)");
	await commandFor(h.commands, "codex-fast").handler("on", scoped(MODELS.anthropicOpus));
	assert.equal(h.notices.at(-1), "OpenAI priority requests ON (inactive on this model)");
	await commandFor(h.commands, "codex-fast").handler("status", scoped(MODELS.anthropicOpus));
	assert.match(
		h.notices.at(-1) ?? "",
		/shared: priority; session: inherit; effective: priority \(unavailable on this route\)/,
	);
	await commandFor(h.commands, "anthropic-fast").handler("off", scoped(MODELS.copilotOpus));
	assert.equal(h.notices.at(-1), "Anthropic fast mode OFF");
	await commandFor(h.commands, "xai-fast").handler("off", scoped(MODELS.openai));
	assert.equal(h.notices.at(-1), "xAI fast mode OFF");
	await commandFor(h.commands, "codex-fast").handler("off", scoped(MODELS.anthropicOpus));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
	await commandFor(h.commands, "anthropic-fast").handler("off", scoped(nativeOpus));
	assert.equal(h.notices.at(-1), "Anthropic fast mode OFF");
	await commandFor(h.commands, "xai-fast").handler("off", scoped(MODELS.xai));
	assert.equal(h.notices.at(-1), "xAI fast mode OFF");
	await commandFor(h.commands, "codex-fast").handler("off", scoped(MODELS.openai));
	assert.equal(h.notices.at(-1), "OpenAI priority requests OFF");
});

await test("restoreSessionOpenAIMode scans entries in reverse without allocating via toReversed()", async (t) => {
	const h = await useFastModeHarness(t);
	const { restoreSessionOpenAIMode, SESSION_MODE_ENTRY } =
		await import("../extensions/fast-mode-policy.ts");
	const manager = SessionManager.inMemory(h.agentDir);
	const sessionId = manager.getSessionId();
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "ultrafast" });
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId: "foreign-session", mode: "off" });
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "off" });
	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "ultrafast" });
	manager.appendCustomEntry("unrelated-entry", { ok: true });

	let toReversedCalls = 0;
	const realGetEntries = manager.getEntries.bind(manager);
	t.mock.method(manager, "getEntries", (...args: Parameters<typeof manager.getEntries>) => {
		const entries = realGetEntries(...args);
		Object.defineProperty(entries, "toReversed", {
			configurable: true,
			value() {
				toReversedCalls += 1;
				return [...entries].reverse();
			},
		});
		return entries;
	});

	assert.equal(restoreSessionOpenAIMode({ sessionManager: manager }), "ultrafast");
	assert.equal(toReversedCalls, 0);

	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: null });
	assert.equal(restoreSessionOpenAIMode({ sessionManager: manager }), undefined);
	assert.equal(toReversedCalls, 0);

	manager.appendCustomEntry(SESSION_MODE_ENTRY, { sessionId, mode: "off" });
	assert.equal(restoreSessionOpenAIMode({ sessionManager: manager }), "off");
	assert.equal(toReversedCalls, 0);
});
