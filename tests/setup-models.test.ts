import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxProvider, validateToolArguments } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import setupModels from "../extensions/setup-models.ts";
import {
	makeSession,
	runPrint,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import {
	disposeSession,
	loadFactory,
	offlineToolContext,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("fitch_setup_models classifies route availability, auth scope, and extension providers while rejecting extra args", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-setup-models-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));

	const loaded = await loadFactory(cwd, setupModels);
	const tool = soleExtension(loaded).tools.get("fitch_setup_models")?.definition;
	assert.ok(tool !== undefined, "fitch_setup_models tool missing");
	assert.throws(
		() =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "extra-field",
				name: "fitch_setup_models",
				arguments: { routes: [], extra: true },
			}),
		/Validation failed/,
	);

	const baseContext = await offlineToolContext(cwd, "models");
	const baseModel = fauxProvider().getModel();
	const openaiModel = { ...baseModel, provider: "openai", id: "gpt-6-astra" };
	const googleModel = { ...baseModel, provider: "google", id: "gemini-4-neon" };
	const cloudflareModel = {
		...baseModel,
		provider: "cloudflare-ai-gateway",
		id: "claude-sonnet-4-5",
	};
	const fireworksModel = {
		...baseModel,
		provider: "fireworks",
		id: "accounts/fireworks/routers/kimi-k3-fast",
	};
	const extensionModel = { ...baseModel, provider: "extension-fixture", id: "model" };
	const virtualModel = {
		...baseModel,
		provider: "virtual-fixture",
		id: "router",
		api: "pi-virtual",
	};
	const models = [
		openaiModel,
		googleModel,
		cloudflareModel,
		fireworksModel,
		extensionModel,
		virtualModel,
	];
	baseContext.modelRegistry.getAll = () => models;
	baseContext.modelRegistry.getAvailable = () => [
		openaiModel,
		googleModel,
		cloudflareModel,
		extensionModel,
		virtualModel,
	];
	baseContext.modelRegistry.getProviderAuthStatus = (provider) => ({
		configured: true,
		source: provider === "google" ? "runtime" : "stored",
		label: "not part of the setup result",
	});
	baseContext.modelRegistry.getRegisteredNativeProvider = () => undefined;
	const providerConfigs = new Map([
		[
			"cloudflare-ai-gateway",
			{
				api: "anthropic-messages",
				streamSimple: () => {
					throw new Error("stream-only provider config must not run");
				},
			},
		],
		["extension-fixture", { apiKey: "fixture" }],
	]);
	baseContext.modelRegistry.getRegisteredProviderConfig = (provider) =>
		providerConfigs.get(provider);
	const setupContext = {
		...baseContext,
		agentDir: cwd,
		isProjectTrusted: () => true,
	};

	const result = await tool.execute(
		"models",
		{
			routes: [
				"openai/gpt-6-astra",
				"google/gemini-4-neon",
				"cloudflare-ai-gateway/claude-sonnet-4-5",
				"fireworks/accounts/fireworks/routers/kimi-k3-fast",
				"anthropic/missing",
				"extension-fixture/model",
				"virtual-fixture/router",
			],
		},
		undefined,
		() => undefined,
		setupContext,
	);
	const details = requireRecord(result.details, "fitch_setup_models details");
	const { supportsBuiltinChangeWorkingDir, supportsToolExposure, supportsCompactView } = details;
	assert.equal(typeof supportsBuiltinChangeWorkingDir, "boolean");
	assert.equal(typeof supportsToolExposure, "boolean");
	assert.equal(typeof supportsCompactView, "boolean");
	const expected = {
		projectTrusted: true,
		agentDir: cwd,
		supportsBuiltinChangeWorkingDir,
		supportsToolExposure,
		supportsCompactView,
		routes: [
			{
				route: "openai/gpt-6-astra",
				known: true,
				available: true,
				sessionOnly: false,
				extensionProvider: false,
			},
			{
				route: "google/gemini-4-neon",
				known: true,
				available: true,
				sessionOnly: true,
				extensionProvider: false,
			},
			{
				route: "cloudflare-ai-gateway/claude-sonnet-4-5",
				known: true,
				available: true,
				sessionOnly: false,
				extensionProvider: false,
			},
			{
				route: "fireworks/accounts/fireworks/routers/kimi-k3-fast",
				known: true,
				available: false,
				sessionOnly: false,
				extensionProvider: false,
			},
			{
				route: "anthropic/missing",
				known: false,
				available: false,
				sessionOnly: false,
				extensionProvider: false,
			},
			{
				route: "extension-fixture/model",
				known: true,
				available: true,
				sessionOnly: false,
				extensionProvider: true,
			},
			{
				route: "virtual-fixture/router",
				known: true,
				available: true,
				sessionOnly: false,
				extensionProvider: true,
			},
		],
	};
	const firstBlock = result.content.at(0);
	assert.ok(firstBlock !== undefined && "text" in firstBlock);
	assert.deepStrictEqual(result.details, expected);
	assert.deepStrictEqual(JSON.parse(firstBlock.text), expected);
});

await test("fitch_setup_models reports working-directory support only when the host ships builtin:change-working-dir", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const agentDir = join(cwd, "setup-cwd-probe");
	mkdirSync(agentDir);
	const probe = join(agentDir, "probe.ts");
	writeFileSync(
		probe,
		`export default function (pi) {
			pi.registerCommand("probe-cwd", { handler: async () => {
				const builtin = pi.getAllTools().some(({ name, sourceInfo }) =>
					name === "change_dir" && sourceInfo.path === "builtin:change-working-dir");
				process.stderr.write(String(builtin));
			} });
		}\n`,
	);
	const { status, stderr } = runPrint(cwd, agentDir, ["-e", probe], "/probe-cwd");
	assert.equal(status, 0, stderr);
	assert.match(stderr.trim(), /^(true|false)$/);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["setup-models"]);
	try {
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("fitch_setup_models");
		assert.ok(tool !== undefined);
		const result = await tool.execute(
			"setup-cwd-support",
			{ routes: [] },
			undefined,
			undefined,
			runner.createToolContext("setup-cwd-support", undefined),
		);
		assert.equal(
			requireRecord(result.details, "setup result")["supportsBuiltinChangeWorkingDir"],
			stderr.trim() === "true",
		);
	} finally {
		await disposeSession(session);
	}
});
