#!/usr/bin/env node
// Loads this repo as a real Pi package in a throwaway agent dir and asserts
// its active prompts, themes and bundled extensions load cleanly. Catches resource
// breakage that static validation cannot see. Requires `npm install` first.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";

import { fauxAssistantMessage, fauxProvider, validateToolArguments } from "@earendil-works/pi-ai";
import {
	DefaultResourceLoader,
	initTheme,
	type SlashCommandInfo,
	SessionManager,
	SettingsManager,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import {
	commandFor,
	discoveredPromptNames,
	isRecord,
	jsonField,
	jsonList,
	jsonString,
	jsonStrings,
	makeStoredPng,
	requireRecord,
	offlineToolContext,
	soleExtension,
} from "./support/test-harness.test-support.ts";

/** The subset of the installed footer factory this smoke exercises. */
type InstalledFooter = (
	tui: { requestRender: () => void },
	theme: { fg: (color: string, text: string) => string },
	footerData: {
		getGitBranch: () => string;
		getAvailableProviderCount: () => number;
		getExtensionStatuses: () => Map<string, string>;
		onBranchChange: (listener: () => void) => () => void;
	},
) => { render: (width: number) => string[]; dispose?: () => void };

const root = resolve(import.meta.dirname, "..");
const normalizePath = (path: string): string => path.replaceAll("\\", "/");
const packageJson = requireRecord(
	JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
	"package.json",
);
const declaredExtensions = jsonStrings(
	jsonField(packageJson, "pi", "package.json pi")["extensions"],
	"package.json pi.extensions",
);
assert.ok(
	declaredExtensions.length > 0,
	"package.json pi.extensions must be a non-empty string list",
);
const expectedExtensions = declaredExtensions
	.map((entry) => normalizePath(resolve(root, entry)))
	.sort();
const temp = mkdtempSync(join(tmpdir(), "pi-fitch-kit-package-"));
const home = join(temp, "home");
const agentDir = join(home, "agent");
const cwd = join(temp, "project");
const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
const previousHome = process.env["HOME"];
const previousUserProfile = process.env["USERPROFILE"];

try {
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		`${JSON.stringify({ packages: [root] }, null, 2)}\n`,
	);
	process.env["HOME"] = home;
	process.env["USERPROFILE"] = home;
	process.env["PI_CODING_AGENT_DIR"] = "~/agent";

	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noContextFiles: true,
	});
	await loader.reload();

	const prompts = loader.getPrompts();
	const themes = loader.getThemes();
	const extensions = loader.getExtensions();
	const themeNames = themes.themes
		.map(({ name }) => {
			if (name === undefined) {
				throw new Error("Loaded theme without a name");
			}
			return name;
		})
		.sort();
	if (JSON.stringify(themeNames) !== JSON.stringify(["calm"]) || themes.diagnostics.length > 0) {
		throw new Error(
			`Theme load failed: ${JSON.stringify({ themes: themeNames, diagnostics: themes.diagnostics })}`,
		);
	}
	// SDK-only loaders resolve colors but do not install Pi's full theme schema validator.
	// The native CLI does; observe its selected theme because invalid themes silently fall back.
	const hostDir = fileURLToPath(
		new URL("..", import.meta.resolve("@earendil-works/pi-coding-agent")),
	);
	const hostPackage = requireRecord(
		JSON.parse(readFileSync(join(hostDir, "package.json"), "utf8")),
		"host package.json",
	);
	const cliAgentDir = join(temp, "cli-agent");
	mkdirSync(join(cliAgentDir, "themes"), { recursive: true });
	writeFileSync(join(cliAgentDir, "settings.json"), JSON.stringify({ theme: "calm" }));
	// Exercise built entries outside the checkout so devDependencies cannot mask a missing peer.
	const consumer = join(temp, "consumer");
	cpSync(join(root, "dist"), join(consumer, "dist"), { recursive: true });
	cpSync(join(root, "package.json"), join(consumer, "package.json"));
	// Keep distinct module URLs so the second install cannot reuse the first lazy import.
	const withTypeBox = join(temp, "consumer-with-typebox");
	cpSync(consumer, withTypeBox, { recursive: true });
	const typeBoxManifest = findPackageJSON("typebox", import.meta.url);
	assert.ok(typeBoxManifest !== undefined);
	mkdirSync(join(withTypeBox, "node_modules"));
	symlinkSync(dirname(typeBoxManifest), join(withTypeBox, "node_modules/typebox"), "junction");
	initTheme("dark", false);
	for (const install of [consumer, withTypeBox]) {
		// Each entry must work when the package's other extensions are filtered out.
		const load = async (name: string) => {
			const consumerLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				additionalExtensionPaths: [join(install, "dist/extensions", `${name}.js`)],
				noContextFiles: true,
			});
			await consumerLoader.reload();
			const loaded = consumerLoader.getExtensions();
			assert.deepStrictEqual(loaded.errors, []);
			assert.equal(loaded.extensions.length, 1);
			return soleExtension(loaded);
		};
		const copy = await load("copy-message");
		const sessionManager = SessionManager.inMemory(cwd);
		// Empty history reaches the lazy clipboard module without touching the system clipboard.
		for (const [name, expected] of [
			["copy-message", "No copyable messages found in the current branch"],
			["copy-user", "No user messages found"],
		] as const) {
			const notices: string[] = [];
			await commandFor(copy.commands, name).handler("", {
				sessionManager,
				hasUI: true,
				ui: {
					notify: (message, type) => {
						assert.equal(type, "warning");
						notices.push(message);
					},
				},
			});
			assert.deepStrictEqual(notices, [expected], `${install}: /${name}`);
		}

		sessionManager.appendMessage({ role: "user", content: "Pick me", timestamp: 1 });
		const picker = mock.fn(async () => null);
		const pickerContext = {
			sessionManager,
			mode: "tui",
			hasUI: true,
			ui: { custom: picker, notify: (message: string) => assert.fail(message) },
		};
		await commandFor(copy.commands, "copy-message").handler("", pickerContext);
		assert.equal(picker.mock.callCount(), 1);

		const tts = await load("tts");
		const ctx = await offlineToolContext(cwd, "ask");
		type PickerFactory = (
			tui: { requestRender: () => void },
			theme: typeof ctx.ui.theme,
			keys: KeybindingsManager,
			done: (value: undefined) => void,
		) => { render: (width: number) => readonly string[] };
		const voicePicker = mock.fn(async (factory: PickerFactory) => {
			const { promise, resolve: done } = Promise.withResolvers<undefined>();
			const dialog = factory(
				{ requestRender: () => undefined },
				ctx.ui.theme,
				new KeybindingsManager(TUI_KEYBINDINGS),
				done,
			);
			assert.match(dialog.render(80).join("\n"), /Sulafat/);
			done(undefined);
			return promise;
		});
		const voiceContext = { ...pickerContext, ui: { ...pickerContext.ui, custom: voicePicker } };
		await commandFor(tts.commands, "tts").handler("voice", voiceContext);
		assert.equal(voicePicker.mock.callCount(), 1);

		const guard = (await load("anthropic-image-guard")).handlers.get("context_with_system")?.[0];
		assert.ok(guard);
		const image = { type: "image", data: makeStoredPng(2001, 1), mimeType: "image/png" };
		const resized = await guard(
			{ messages: [{ role: "user", content: [image] }] },
			{ model: { api: "anthropic-messages", id: "claude-probe" } },
		);
		assert.partialDeepStrictEqual(resized, {
			messages: [{ role: "user", content: [{ type: "text" }, { type: "image" }] }],
		});

		const ask = (await load("ask-question")).tools.get("ask_question")?.definition;
		assert.ok(ask);
		const ui = { ...ctx.ui };
		const custom = mock.method(ui, "custom", async () => ({ cancelled: true, answers: [] }));
		const result = await ask.execute("ask", { question: "Test?" }, undefined, undefined, {
			...ctx,
			mode: "tui",
			hasUI: true,
			ui,
		});
		assert.equal(custom.mock.callCount(), 1);
		assert.partialDeepStrictEqual(result.details, { cancelled: true, timedOut: false });
	}
	// The official bundled CLI supplies virtual modules, unlike the SDK.
	const themeProbe = join(temp, "theme-probe.ts");
	writeFileSync(
		themeProbe,
		`export default function (pi) {
		pi.on("session_start", (_event, ctx) => {
			pi.appendEntry("kit-theme-smoke", { name: ctx.ui.theme.name, ask: pi.getAllTools().some(tool => tool.name === "ask_question") });
		});
	}\n`,
	);
	const shippedTheme: Record<string, unknown> = requireRecord(
		JSON.parse(readFileSync(join(root, "themes", "calm.json"), "utf8")),
		"themes/calm.json",
	);
	const missingRequiredColor = structuredClone(shippedTheme);
	const missingColors = jsonField(missingRequiredColor, "colors", "theme colors");
	delete missingColors["mdHeading"];
	const themeDocuments: Array<[string, Record<string, unknown>, boolean]> = [
		["shipped calm", shippedTheme, true],
		["missing required mdHeading", missingRequiredColor, false],
	];
	for (const [label, document, shouldLoad] of themeDocuments) {
		writeFileSync(join(cliAgentDir, "themes", "calm.json"), JSON.stringify(document));
		const result = spawnSync(
			process.execPath,
			[
				resolve(
					hostDir,
					jsonString(jsonField(hostPackage, "bin", "host bin")["pi"], "host bin.pi"),
				),
				"--mode",
				"rpc",
				"--offline",
				"--no-session",
				"--no-extensions",
				"-e",
				join(consumer, "dist/extensions/ask-question.js"),
				"-e",
				themeProbe,
				"--no-skills",
				"--no-prompt-templates",
				"--no-context-files",
				"--no-approve",
				"--provider",
				"openai",
				"--model",
				"gpt-6-astra",
				"--api-key",
				"fixture-only",
			],
			{
				cwd,
				env: {
					PATH: process.env["PATH"],
					HOME: home,
					USERPROFILE: home,
					PI_CODING_AGENT_DIR: cliAgentDir,
					PI_SKIP_VERSION_CHECK: "1",
				},
				input: '{"id":"theme","type":"get_entries"}\n',
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		if (result.error) {
			throw result.error;
		}
		if (result.status !== 0) {
			throw new Error(`Native theme probe failed: ${result.stderr}`);
		}
		const response = result.stdout
			.split("\n")
			.filter(Boolean)
			.map((line) => requireRecord(JSON.parse(line), "theme probe response"))
			.find((record) => record["id"] === "theme" && record["type"] === "response");
		if (response?.["success"] !== true) {
			throw new Error(`Native theme probe had no successful response: ${result.stdout}`);
		}
		const smokeEntry = jsonList(
			jsonField(response, "data", "response data")["entries"],
			"theme probe entries",
		).find((entry) => requireRecord(entry, "theme entry")["customType"] === "kit-theme-smoke");
		const data = jsonField(requireRecord(smokeEntry, "theme entry"), "data", "theme probe data");
		assert.equal(
			data["ask"],
			true,
			`CLI failed to load ask_question without local peers: ${result.stderr}`,
		);
		const observed = data["name"];
		if (typeof observed !== "string") {
			throw new Error("Native theme probe did not observe the active theme");
		}
		if ((observed === "calm") !== shouldLoad) {
			throw new Error(`Native theme schema check failed for ${label}: selected ${observed}`);
		}
	}
	const promptNames = prompts.prompts.map(({ name }) => name).sort();
	const expectedPrompts = discoveredPromptNames(root);
	if (JSON.stringify(promptNames) !== JSON.stringify(expectedPrompts)) {
		throw new Error(
			`Expected ${JSON.stringify(expectedPrompts)}, got ${JSON.stringify(promptNames)}`,
		);
	}
	assert.ok(promptNames.includes("fitch-setup"), "Expected Pi to register /fitch-setup");
	assert.ok(
		!loader.getSkills().skills.some(({ name }) => name === "xqc"),
		"Only the isolated writer should expose xqc",
	);
	const errors = prompts.diagnostics.filter(({ type }) => type === "error");
	if (errors.length > 0) {
		throw new Error(`Prompt load errors: ${JSON.stringify(errors)}`);
	}
	if (extensions.errors.length > 0) {
		throw new Error(`Extension load errors: ${JSON.stringify(extensions.errors)}`);
	}
	const loadedExtensions = extensions.extensions
		.map(({ resolvedPath }) => normalizePath(resolvedPath))
		.sort();
	assert.deepStrictEqual(loadedExtensions, expectedExtensions);
	assert.throws(() => soleExtension(extensions), /expected exactly one loaded extension/);
	assert.throws(() => soleExtension({ extensions: [] }), /expected exactly one loaded extension/);
	const cleanFooter = extensions.extensions.find(({ path }) =>
		normalizePath(path).endsWith("/extensions/clean-footer.js"),
	);
	if (!cleanFooter) {
		throw new Error("Clean-footer extension missing");
	}
	const fastMode = extensions.extensions.find(({ path }) =>
		normalizePath(path).endsWith("/extensions/fast-mode.js"),
	);
	if (!fastMode) {
		throw new Error("Fast-mode extension missing");
	}
	const sessionName = extensions.extensions.find(({ path }) =>
		normalizePath(path).endsWith("/extensions/session-name.js"),
	);
	if (!sessionName) {
		throw new Error("Session-name extension missing");
	}
	const setupModels = extensions.extensions.find(({ path }) =>
		normalizePath(path).endsWith("/extensions/setup-models.ts"),
	);
	const setupModelsTool = [...(setupModels?.tools.values() ?? [])].find(
		({ definition }) => definition.name === "fitch_setup_models",
	)?.definition;
	if (!setupModelsTool) {
		throw new Error("Read-only setup model tool missing");
	}
	assert.throws(
		() =>
			validateToolArguments(setupModelsTool, {
				type: "toolCall",
				id: "extra-field",
				name: "fitch_setup_models",
				arguments: { routes: [], extra: true },
			}),
		/Validation failed/,
	);
	const legacyFiles: Array<[string, string]> = [
		[join(cwd, ".pi", "commands", "legacy.md"), "project command"],
		[join(agentDir, "tools", "rg"), "older distinct binary"],
		[join(agentDir, "bin", "rg"), "current distinct binary"],
	];
	for (const [path, content] of legacyFiles) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	const setupContext = await offlineToolContext(cwd, "models");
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
	setupContext.modelRegistry.getAll = () => models;
	setupContext.modelRegistry.getAvailable = () => [
		openaiModel,
		googleModel,
		cloudflareModel,
		extensionModel,
		virtualModel,
	];
	setupContext.modelRegistry.getProviderAuthStatus = (provider) => ({
		configured: true,
		source: provider === "google" ? "runtime" : "stored",
		label: "not part of the setup result",
	});
	setupContext.modelRegistry.getRegisteredProviderIds = () => [
		"cloudflare-ai-gateway",
		"extension-fixture",
	];
	setupContext.modelRegistry.getRegisteredNativeProvider = () => undefined;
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
	setupContext.modelRegistry.getRegisteredProviderConfig = (provider) =>
		providerConfigs.get(provider);
	setupContext.isProjectTrusted = () => true;
	const modelStatus = await setupModelsTool.execute(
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
		() => {
			return;
		},
		setupContext,
	);
	const setupDetails = requireRecord(modelStatus.details, "fitch_setup_models details");
	const { supportsBuiltinChangeWorkingDir, supportsToolExposure, supportsCompactView } =
		setupDetails;
	assert.equal(typeof supportsBuiltinChangeWorkingDir, "boolean");
	assert.equal(typeof supportsToolExposure, "boolean");
	assert.equal(typeof supportsCompactView, "boolean");
	const expectedStatus = {
		projectTrusted: true,
		agentDir,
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
	const statusText = modelStatus.content.at(0);
	if (statusText === undefined || !("text" in statusText)) {
		throw new Error(`Unexpected in-session model status: ${JSON.stringify(modelStatus)}`);
	}
	if (
		JSON.stringify(modelStatus.details) !== JSON.stringify(expectedStatus) ||
		JSON.stringify(JSON.parse(statusText.text)) !== JSON.stringify(expectedStatus)
	) {
		throw new Error(`Unexpected in-session model status: ${JSON.stringify(modelStatus)}`);
	}
	for (const [path, content] of legacyFiles) {
		if (readFileSync(path, "utf8") !== content) {
			throw new Error(`Model inspection changed ${path}`);
		}
	}
	if (existsSync(join(cwd, ".pi", "prompts"))) {
		throw new Error("Model inspection migrated project commands");
	}
	const writePrompt = extensions.extensions.find(({ path }) =>
		normalizePath(path).endsWith("/extensions/write-prompt.js"),
	);
	if (!writePrompt) {
		throw new Error("Write-prompt extension missing");
	}
	extensions.runtime.getCommands = () =>
		extensions.extensions.flatMap(({ commands }) =>
			[...commands.values()].map(({ name, description, sourceInfo }) => {
				const info: SlashCommandInfo = { name, source: "extension", sourceInfo };
				if (description !== undefined) {
					info.description = description;
				}
				return info;
			}),
		);
	extensions.runtime.getAllTools = () =>
		extensions.extensions.flatMap(({ tools }) =>
			[...tools.values()].map(({ definition, sourceInfo }) => {
				const info: ToolInfo = {
					name: definition.name,
					description: definition.description,
					parameters: definition.parameters,
					exposure: definition.exposure ?? "direct",
					sourceInfo,
				};
				if (definition.promptGuidelines !== undefined) {
					info.promptGuidelines = definition.promptGuidelines;
				}
				if (definition.reachesTools !== undefined) {
					info.reachesTools = definition.reachesTools;
				}
				return info;
			}),
		);
	extensions.runtime.getActiveTools = () => ["name_session"];
	extensions.runtime.getSessionName = (): undefined => undefined;
	const fastModeStart = fastMode.handlers.get("session_start")?.[0];
	if (!fastModeStart) {
		throw new Error("Fast-mode session_start handler missing");
	}
	const fastStatuses = new Map<string, string | undefined>();
	await fastModeStart(
		{},
		{
			model: { provider: "openai-codex", id: "gpt-6-astra", api: "openai-codex-responses" },
			sessionManager: SessionManager.inMemory(cwd),
			hasUI: false,
			ui: {
				setStatus: (key: string, value: string | undefined) => fastStatuses.set(key, value),
				theme: { fg: (_color: string, text: string) => text },
			},
		},
	);
	if (!fastStatuses.has("codex-fast")) {
		throw new Error("Fast-mode footer status missing for OpenAI models");
	}
	if (fastStatuses.get("anthropic-fast") !== undefined) {
		throw new Error("Fast-mode must clear the Anthropic status on OpenAI models");
	}
	const sessionNameStart = sessionName.handlers.get("session_start")?.[0];
	if (!sessionNameStart) {
		throw new Error("Session-name session_start handler missing");
	}
	await sessionNameStart({}, { hasUI: true });
	for (const ext of extensions.extensions.filter(({ path }) =>
		/\/extensions\/(stash|copy-message|calculator|ask-question|ctx-info|tts)\.js$/.test(
			normalizePath(path),
		),
	)) {
		await ext.handlers.get("session_start")?.[0]?.(
			{},
			{
				hasUI: normalizePath(ext.path).endsWith("/ask-question.js"),
				cwd,
				sessionManager: SessionManager.inMemory(cwd),
			},
		);
	}
	const kitTools = extensions.extensions.flatMap(({ tools }) =>
		[...tools.values()].map(({ definition }) => definition),
	);
	const toolNames = kitTools.map(({ name }) => name).sort();
	const expectedToolNames = [
		"ask_question",
		"calculator",
		"fitch_setup_models",
		"name_session",
	].sort();
	if (JSON.stringify(toolNames) !== JSON.stringify(expectedToolNames)) {
		throw new Error(`Unexpected kit tools: ${JSON.stringify(toolNames)}`);
	}
	const askQuestion = kitTools.find(({ name }) => name === "ask_question");
	assert.ok(askQuestion);
	assert.equal(askQuestion.exposure ?? "direct", "direct");
	assert.equal("callers" in askQuestion ? askQuestion.callers : undefined, undefined);
	const sessionContext = sessionName.handlers.get("before_agent_start")?.[0];
	if (!sessionContext) {
		throw new Error("Session-name startup handler missing");
	}
	const contextResult = await sessionContext(
		{},
		{ hasUI: true, sessionManager: SessionManager.inMemory(cwd) },
	);
	const contextMessage = isRecord(contextResult) ? contextResult["message"] : undefined;
	if (
		!String(isRecord(contextMessage) ? contextMessage["content"] : undefined).includes(
			'"currentName":null',
		)
	) {
		throw new Error("Session-name context metadata missing");
	}
	const cleanFooterStart = cleanFooter.handlers.get("session_start")?.[0];
	if (!cleanFooterStart) {
		throw new Error("Clean-footer session_start handler missing");
	}
	let footerFactory: InstalledFooter | undefined;
	let footerNotice: string | undefined;
	// The command handler reassigns both through UI callbacks the type system
	// cannot track, so checks read through fresh calls instead of stale narrowing.
	const currentFactory = (): InstalledFooter | undefined => footerFactory;
	const currentNotice = (): string | undefined => footerNotice;
	const footerSession = SessionManager.inMemory(join(home, "Projects", "demo"));
	footerSession.appendSessionInfo("footer-smoke");
	for (const usage of [
		{ input: 20, cacheRead: 80 },
		{ input: 100, cacheRead: 0 },
	]) {
		const message = fauxAssistantMessage("footer smoke");
		footerSession.appendMessage({
			...message,
			usage: { ...message.usage, ...usage, totalTokens: 100 },
		});
	}
	const footerContext = {
		mode: "tui",
		hasUI: true,
		ui: {
			setFooter: (factory: InstalledFooter) => {
				footerFactory = factory;
			},
			notify: (message: string) => {
				footerNotice = message;
			},
		},
		sessionManager: footerSession,
		getContextUsage: () => ({ percent: 74, contextWindow: 272_000 }),
		model: {
			id: "gpt-6-astra",
			provider: "openai-codex",
			api: "openai-codex-responses",
			contextWindow: 272_000,
			reasoning: true,
		},
		thinkingLevel: "high",
	};
	await cleanFooterStart({}, footerContext);
	const installedFooter = currentFactory();
	if (installedFooter === undefined) {
		throw new Error("Clean footer was not installed in TUI mode");
	}
	const statuses = new Map([
		["mcp", "MCP: 13 servers enabled (2 connected)"],
		["todo", "todo 0 active · 1 pending"],
	]);
	const createFooter = () =>
		installedFooter(
			{
				requestRender: () => {
					return;
				},
			},
			{ fg: (_color: string, text: string) => text },
			{
				getGitBranch: () => "main",
				getAvailableProviderCount: () => 2,
				getExtensionStatuses: () => statuses,
				onBranchChange: () => () => {
					return;
				},
			},
		);
	const footer = createFooter();
	const wideFooter = footer.render(170);
	if (wideFooter.length !== 2) {
		throw new Error(`Expected two wide footer lines, got ${JSON.stringify(wideFooter)}`);
	}
	if (
		wideFooter[0]?.includes("footer-smoke") !== true ||
		!wideFooter[0].includes("(openai-codex)")
	) {
		throw new Error(`Wide footer lost session or provider: ${JSON.stringify(wideFooter)}`);
	}
	for (const width of [46, 47]) {
		if (footer.render(width).length !== 3) {
			throw new Error(`Expected three rows at ${width} columns`);
		}
	}
	const narrowFooter = footer.render(45);
	const narrowText = narrowFooter.join("\n");
	const normalizedNarrowText = narrowText.replace(/\s+/g, " ");
	if (narrowText.includes("...")) {
		throw new Error(`Clean footer truncated content: ${narrowText}`);
	}
	for (const hidden of ["↑", "↓", "$"]) {
		if (narrowText.includes(hidden)) {
			throw new Error(`Clean footer leaked cumulative counter ${hidden}`);
		}
	}
	for (const expected of [
		"gpt-6-astra • high",
		"74.0%/272k",
		"CH0.0%",
		"MCP: 13 servers enabled (2 connected)",
		"todo 0 active · 1 pending",
	]) {
		if (!normalizedNarrowText.includes(expected)) {
			throw new Error(`Clean footer lost ${expected}: ${narrowText}`);
		}
	}
	footer.dispose?.();

	const cleanFooterCommand = commandFor(cleanFooter.commands, "clean-footer");
	await cleanFooterCommand.handler("", footerContext);
	if (currentFactory() !== undefined || currentNotice() !== "Clean footer disabled") {
		throw new Error("Clean-footer command did not restore the built-in footer");
	}
	await cleanFooterCommand.handler("", footerContext);
	if (typeof currentFactory() !== "function" || currentNotice() !== "Clean footer enabled") {
		throw new Error("Clean-footer command did not restore the compact footer");
	}

	const commandNames = extensions.extensions.flatMap(({ commands }) => [...commands.keys()]).sort();
	const expectedCommands = [
		"ambitious",
		"answer",
		"anthropic-fast",
		"clean-footer",
		"codex-fast",
		"copy-message",
		"copy-user",
		"ctx",
		"draft",
		"fast",
		"google-tier",
		"grill-me",
		"reframe",
		"side-question",
		"stash",
		"stash-list",
		"ste",
		"tts",
		"ultrafast",
		"unreasonable",
		"xai-fast",
		"xqc",
	];
	if (JSON.stringify(commandNames) !== JSON.stringify(expectedCommands)) {
		throw new Error(
			`Expected ${JSON.stringify(expectedCommands)}, got ${JSON.stringify(commandNames)}`,
		);
	}
	for (const event of ["before_provider_request"]) {
		const count = extensions.extensions.reduce(
			(total, extension) => total + (extension.handlers.get(event)?.length ?? 0),
			0,
		);
		if (count !== 4) {
			throw new Error(`Expected four ${event} handlers, got ${count}`);
		}
	}

	console.log(
		JSON.stringify(
			{
				ok: true,
				prompts: promptNames,
				themes: themeNames,
				themeSchema: "native CLI accepted calm and rejected missing mdHeading",
				commands: commandNames,
				tools: toolNames,
				extensions: extensions.extensions.length,
			},
			null,
			2,
		),
	);
} finally {
	mock.reset();
	if (previousAgentDir === undefined) {
		delete process.env["PI_CODING_AGENT_DIR"];
	} else {
		process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
	}
	if (previousHome === undefined) {
		delete process.env["HOME"];
	} else {
		process.env["HOME"] = previousHome;
	}
	if (previousUserProfile === undefined) {
		delete process.env["USERPROFILE"];
	} else {
		process.env["USERPROFILE"] = previousUserProfile;
	}
	rmSync(temp, { recursive: true, force: true });
}
