#!/usr/bin/env node
// Loads this repo as a real Pi package in a throwaway agent dir and asserts
// its active prompts, themes, bundled extensions, isolated consumer installs,
// and offline CLI theme/tool loading work cleanly. Requires `npm run build` first.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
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

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	DefaultResourceLoader,
	type Extension,
	initTheme,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import {
	commandFor,
	discoveredPromptNames,
	jsonField,
	jsonList,
	jsonString,
	jsonStrings,
	makeStoredPng,
	offlineToolContext,
	requireRecord,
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
const EXPECTED_TOOLS = ["ask_question", "calculator", "fitch_setup_models", "name_session"];
const EXPECTED_COMMANDS = [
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

async function verifyConsumerInstall(
	install: string,
	cwd: string,
	agentDir: string,
): Promise<void> {
	// Each built entry must work outside the checkout when other kit extensions are filtered out.
	const load = async (name: string): Promise<Extension> => {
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
	assert.ok(guard !== undefined);
	const image = { type: "image", data: makeStoredPng(2001, 1), mimeType: "image/png" };
	const resized = await guard(
		{ messages: [{ role: "user", content: [image] }] },
		{ model: { api: "anthropic-messages", id: "claude-probe" } },
	);
	assert.partialDeepStrictEqual(resized, {
		messages: [{ role: "user", content: [{ type: "text" }, { type: "image" }] }],
	});

	const ask = (await load("ask-question")).tools.get("ask_question")?.definition;
	assert.ok(ask !== undefined);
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

function verifyNativeCliThemeAndTool(
	temp: string,
	home: string,
	cwd: string,
	consumer: string,
): void {
	// SDK-only loaders resolve colors but do not run Pi's full theme schema validator.
	// The bundled CLI does; observe its active theme because invalid themes silently fall back.
	const hostDir = fileURLToPath(
		new URL("..", import.meta.resolve("@earendil-works/pi-coding-agent")),
	);
	const hostPackage = requireRecord(
		JSON.parse(readFileSync(join(hostDir, "package.json"), "utf8")),
		"host package.json",
	);
	const cliPath = resolve(
		hostDir,
		jsonString(jsonField(hostPackage, "bin", "host bin")["pi"], "host bin.pi"),
	);
	const cliAgentDir = join(temp, "cli-agent");
	mkdirSync(join(cliAgentDir, "themes"), { recursive: true });
	writeFileSync(join(cliAgentDir, "settings.json"), JSON.stringify({ theme: "calm" }));

	const themeProbe = join(temp, "theme-probe.ts");
	writeFileSync(
		themeProbe,
		`export default function (pi) {
		pi.on("session_start", (_event, ctx) => {
			pi.appendEntry("kit-theme-smoke", { name: ctx.ui.theme.name, ask: pi.getAllTools().some(tool => tool.name === "ask_question") });
		});
	}\n`,
	);
	const shippedTheme = requireRecord(
		JSON.parse(readFileSync(join(root, "themes", "calm.json"), "utf8")),
		"themes/calm.json",
	);
	const missingRequiredColor = structuredClone(shippedTheme);
	delete jsonField(missingRequiredColor, "colors", "theme colors")["mdHeading"];

	const themeDocuments: Array<[string, Record<string, unknown>, boolean]> = [
		["shipped calm", shippedTheme, true],
		["missing required mdHeading", missingRequiredColor, false],
	];
	for (const [label, document, shouldLoad] of themeDocuments) {
		writeFileSync(join(cliAgentDir, "themes", "calm.json"), JSON.stringify(document));
		const result = spawnSync(
			process.execPath,
			[
				cliPath,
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
		if (result.error !== undefined) {
			throw result.error;
		}
		assert.equal(result.status, 0, `Native theme probe failed: ${result.stderr}`);
		const response = result.stdout
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => requireRecord(JSON.parse(line), "theme probe response"))
			.find((record) => record["id"] === "theme" && record["type"] === "response");
		assert.ok(
			response !== undefined && response["success"] === true,
			`Native theme probe had no successful response: ${result.stdout}`,
		);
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
		const observed = jsonString(data["name"], "observed active theme");
		assert.equal(
			observed === "calm",
			shouldLoad,
			`Native theme schema check failed for ${label}: selected ${observed}`,
		);
	}
}

async function verifyCleanFooterSmoke(cleanFooter: Extension, home: string): Promise<void> {
	const start = cleanFooter.handlers.get("session_start")?.[0];
	assert.ok(start !== undefined, "Clean-footer session_start handler missing");

	let footerFactory: InstalledFooter | undefined;
	let footerNotice: string | undefined;
	const currentFactory = (): InstalledFooter | undefined => footerFactory;
	const currentNotice = (): string | undefined => footerNotice;

	const footerSession = SessionManager.inMemory(join(home, "Projects", "demo"));
	footerSession.appendSessionInfo("footer-smoke");
	const message = fauxAssistantMessage("footer smoke");
	footerSession.appendMessage({
		...message,
		usage: { ...message.usage, input: 100, cacheRead: 0, totalTokens: 100 },
	});
	const footerContext = {
		mode: "tui",
		hasUI: true,
		ui: {
			setFooter: (factory: InstalledFooter) => {
				footerFactory = factory;
			},
			notify: (notice: string) => {
				footerNotice = notice;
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
	await start({}, footerContext);
	const installedFooter = currentFactory();
	assert.ok(installedFooter !== undefined, "Clean footer was not installed in TUI mode");

	const footer = installedFooter(
		{ requestRender: () => undefined },
		{ fg: (_color: string, text: string) => text },
		{
			getGitBranch: () => "main",
			getAvailableProviderCount: () => 2,
			getExtensionStatuses: () =>
				new Map([
					["mcp", "MCP: 13 servers enabled (2 connected)"],
					["todo", "todo 0 active · 1 pending"],
				]),
			onBranchChange: () => () => undefined,
		},
	);
	try {
		const rendered = footer.render(45).join("\n");
		const normalized = rendered.replace(/\s+/g, " ");
		assert.equal(rendered.includes("..."), false, `Clean footer truncated content: ${rendered}`);
		for (const hidden of ["↑", "↓", "$"]) {
			assert.equal(
				rendered.includes(hidden),
				false,
				`Clean footer leaked cumulative counter ${hidden}`,
			);
		}
		for (const expected of [
			"gpt-6-astra • high",
			"74.0%/272k",
			"CH0.0%",
			"MCP: 13 servers enabled (2 connected)",
			"todo 0 active · 1 pending",
		]) {
			assert.ok(normalized.includes(expected), `Clean footer lost ${expected}: ${rendered}`);
		}
	} finally {
		footer.dispose?.();
	}

	const toggle = commandFor(cleanFooter.commands, "clean-footer");
	await toggle.handler("", footerContext);
	assert.equal(currentFactory(), undefined);
	assert.equal(currentNotice(), "Clean footer disabled");
	await toggle.handler("", footerContext);
	assert.equal(typeof currentFactory(), "function");
	assert.equal(currentNotice(), "Clean footer enabled");
}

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
			assert.ok(name !== undefined, "Loaded theme without a name");
			return name;
		})
		.sort();
	assert.deepStrictEqual(themeNames, ["calm"]);
	assert.deepStrictEqual(themes.diagnostics, []);

	const promptNames = prompts.prompts.map(({ name }) => name).sort();
	assert.deepStrictEqual(promptNames, discoveredPromptNames(root));
	assert.ok(promptNames.includes("fitch-setup"), "Expected Pi to register /fitch-setup");
	assert.equal(
		loader.getSkills().skills.some(({ name }) => name === "xqc"),
		false,
		"Only the isolated writer should expose xqc",
	);
	assert.deepStrictEqual(
		prompts.diagnostics.filter(({ type }) => type === "error"),
		[],
	);
	assert.deepStrictEqual(extensions.errors, []);

	const loadedExtensions = extensions.extensions
		.map(({ resolvedPath }) => normalizePath(resolvedPath))
		.sort();
	assert.deepStrictEqual(loadedExtensions, expectedExtensions);

	const kitTools = extensions.extensions.flatMap(({ tools }) =>
		[...tools.values()].map(({ definition }) => definition),
	);
	const toolNames = kitTools.map(({ name }) => name).sort();
	assert.deepStrictEqual(toolNames, EXPECTED_TOOLS);
	const askQuestion = kitTools.find(({ name }) => name === "ask_question");
	assert.ok(askQuestion !== undefined);
	assert.equal(askQuestion.exposure ?? "direct", "direct");
	assert.equal("callers" in askQuestion ? askQuestion.callers : undefined, undefined);

	const commandNames = extensions.extensions.flatMap(({ commands }) => [...commands.keys()]).sort();
	assert.deepStrictEqual(commandNames, EXPECTED_COMMANDS);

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
		await verifyConsumerInstall(install, cwd, agentDir);
	}
	verifyNativeCliThemeAndTool(temp, home, cwd, consumer);

	const cleanFooter = extensions.extensions.find(({ path }) =>
		normalizePath(path).endsWith("/extensions/clean-footer.js"),
	);
	assert.ok(cleanFooter !== undefined, "Clean-footer extension missing");
	await verifyCleanFooterSmoke(cleanFooter, home);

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
