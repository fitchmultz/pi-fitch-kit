#!/usr/bin/env node
import assert from "node:assert/strict";
import fs, {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { findPackageJSON, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import nodePath, { join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
	AgentSession,
	createAgentSession as CreateAgentSessionFn,
	DefaultResourceLoader,
	ExtensionAPI,
	initTheme as InitThemeFn,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
	fauxAssistantMessage as FauxAssistantMessageFn,
	fauxProvider as FauxProviderFn,
	InMemoryCredentialStore as InMemoryCredentialStoreCtor,
} from "@earendil-works/pi-ai";
import type {
	TuiMainScreen,
	Component,
	ProcessTerminal,
	getCapabilities as GetCapabilitiesFn,
	setCapabilities as SetCapabilitiesFn,
	stripTerminalSequences as StripTerminalSequencesFn,
	visibleWidth as VisibleWidthFn,
} from "@earendil-works/pi-tui";
import {
	disposeSession,
	jsonField,
	jsonString,
	requireRecord,
} from "./support/test-harness.test-support.ts";

/** The host-selected Pi SDK surface this footer regression drives. */
type HostSdk = {
	createAgentSession: typeof CreateAgentSessionFn;
	DefaultResourceLoader: typeof DefaultResourceLoader;
	initTheme: typeof InitThemeFn;
	ModelRuntime: typeof ModelRuntime;
	SessionManager: typeof SessionManager;
	SettingsManager: typeof SettingsManager;
};
const isHostSdk = (module: unknown): module is HostSdk =>
	typeof module === "object" &&
	module !== null &&
	"createAgentSession" in module &&
	typeof module.createAgentSession === "function" &&
	"DefaultResourceLoader" in module &&
	typeof module.DefaultResourceLoader === "function" &&
	"initTheme" in module &&
	typeof module.initTheme === "function" &&
	"ModelRuntime" in module &&
	typeof module.ModelRuntime === "function" &&
	"SessionManager" in module &&
	typeof module.SessionManager === "function" &&
	"SettingsManager" in module &&
	typeof module.SettingsManager === "function";

/** The host-selected pi-ai surface the offline faux provider needs. */
type HostAi = {
	fauxAssistantMessage: typeof FauxAssistantMessageFn;
	fauxProvider: typeof FauxProviderFn;
	InMemoryCredentialStore: typeof InMemoryCredentialStoreCtor;
};
const isHostAi = (module: unknown): module is HostAi =>
	typeof module === "object" &&
	module !== null &&
	"fauxAssistantMessage" in module &&
	typeof module.fauxAssistantMessage === "function" &&
	"fauxProvider" in module &&
	typeof module.fauxProvider === "function" &&
	"InMemoryCredentialStore" in module &&
	typeof module.InMemoryCredentialStore === "function";

/** The host-selected pi-tui surface the footer assertions need. */
type HostTui = {
	TuiMainScreen: typeof TuiMainScreen;
	ProcessTerminal: typeof ProcessTerminal;
	getCapabilities: typeof GetCapabilitiesFn;
	setCapabilities: typeof SetCapabilitiesFn;
	stripTerminalSequences: typeof StripTerminalSequencesFn;
	visibleWidth: typeof VisibleWidthFn;
};
const isHostTui = (module: unknown): module is HostTui =>
	typeof module === "object" &&
	module !== null &&
	"TuiMainScreen" in module &&
	typeof module.TuiMainScreen === "function" &&
	"ProcessTerminal" in module &&
	typeof module.ProcessTerminal === "function" &&
	"getCapabilities" in module &&
	typeof module.getCapabilities === "function" &&
	"setCapabilities" in module &&
	typeof module.setCapabilities === "function" &&
	"stripTerminalSequences" in module &&
	typeof module.stripTerminalSequences === "function" &&
	"visibleWidth" in module &&
	typeof module.visibleWidth === "function";

type FooterComponent = Component & { dispose?: () => void };
// As with write-prompt-boundary, an optional package root supports a focused
// read-only host probe. Normal checks consume the selected node_modules graph.
const sdkPath =
	process.argv[2] !== undefined
		? pathToFileURL(join(process.argv[2], "dist/index.js")).href
		: import.meta.resolve("@earendil-works/pi-coding-agent");
const hostRoot = fileURLToPath(new URL("..", sdkPath));
if (process.env["PI_COMPAT_EXPECTED_PACKAGE_DIR"] !== undefined) {
	assert.equal(realpathSync(hostRoot), realpathSync(process.env["PI_COMPAT_EXPECTED_PACKAGE_DIR"]));
}
if (process.env["PI_HOST_INDEX"] !== undefined) {
	assert.equal(realpathSync(fileURLToPath(sdkPath)), realpathSync(process.env["PI_HOST_INDEX"]));
}
const hostVersion = requireRecord(
	JSON.parse(readFileSync(join(hostRoot, "package.json"), "utf8")),
	"host package.json",
)["version"];
if (process.env["PI_COMPAT_EXPECTED_VERSION"] !== undefined) {
	assert.equal(hostVersion, process.env["PI_COMPAT_EXPECTED_VERSION"]);
}
const sdkModule: unknown = await import(sdkPath);
if (!isHostSdk(sdkModule)) {
	throw new Error("host Pi SDK did not expose the expected session surface");
}
const {
	createAgentSession,
	DefaultResourceLoader: HostLoader,
	initTheme,
	ModelRuntime: HostModelRuntime,
	SessionManager: HostSessionManager,
	SettingsManager: HostSettingsManager,
} = sdkModule;
const aiPackageJson = findPackageJSON("@earendil-works/pi-ai", sdkPath);
if (aiPackageJson === undefined) {
	throw new Error("could not locate the host pi-ai package");
}
const tuiPackageJson = findPackageJSON("@earendil-works/pi-tui", sdkPath);
if (tuiPackageJson === undefined) {
	throw new Error("could not locate the host pi-tui package");
}
const aiManifest = pathToFileURL(aiPackageJson);
const tuiManifest = pathToFileURL(tuiPackageJson);
const aiManifestRecord = requireRecord(
	JSON.parse(readFileSync(aiManifest, "utf8")),
	"pi-ai manifest",
);
const aiDotExport = requireRecord(
	jsonField(aiManifestRecord, "exports", "pi-ai exports")["."],
	"pi-ai dot export",
);
const aiModule: unknown = await import(
	new URL(jsonString(aiDotExport["import"], "pi-ai import"), aiManifest).href
);
if (!isHostAi(aiModule)) {
	throw new Error("host pi-ai did not expose the faux provider surface");
}
const { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } = aiModule;
const tuiManifestRecord = requireRecord(
	JSON.parse(readFileSync(tuiManifest, "utf8")),
	"pi-tui manifest",
);
const tuiModule: unknown = await import(
	new URL(jsonString(tuiManifestRecord["main"], "pi-tui main"), tuiManifest).href
);
if (!isHostTui(tuiModule)) {
	throw new Error("host pi-tui did not expose the terminal surface");
}
const { getCapabilities, setCapabilities, stripTerminalSequences, visibleWidth } = tuiModule;
console.log(
	JSON.stringify({ host: process.env["PI_COMPAT_HOST"] ?? "local", version: hostVersion, sdkPath }),
);

const root = resolve(import.meta.dirname, "..");
// Location text containing CH must not be mistaken for the cache indicator.
const temp = mkdtempSync(join(tmpdir(), "pi-clean-footer-CH-"));
const previousHome = process.env["HOME"];
const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
const previousOffline = process.env["PI_OFFLINE"];
const previousCapabilities = getCapabilities();
let session: AgentSession | undefined;
let footer: FooterComponent | undefined;

try {
	const cwd = join(temp, "project");
	const agentDir = join(temp, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	process.env["HOME"] = temp;
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	process.env["PI_OFFLINE"] = "1";
	// Keep theme changes visible instead of quantizing both dim colors to the same palette entry.
	setCapabilities({ ...previousCapabilities, trueColor: true });
	initTheme("dark", false);

	const faux = fauxProvider({
		models: [{ id: "footer-model", contextWindow: 200_000, reasoning: true }],
	});
	const model = faux.getModel();
	const assistant = (input: number, cacheRead: number, cacheWrite = 0) => ({
		...fauxAssistantMessage("ok"),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input,
			output: 10,
			cacheRead,
			cacheWrite,
			totalTokens: input + cacheRead + cacheWrite + 10,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	const saved = HostSessionManager.inMemory(cwd);
	const named = saved.appendSessionInfo("Original");
	// An abandoned branch must contribute file-wide facts, not force its payloads into the footer.
	const historyEntries = Number(process.env["FOOTER_HISTORY_ENTRIES"] ?? 256);
	const historyBytes = Number(process.env["FOOTER_HISTORY_BYTES"] ?? 8192);
	for (let i = 0; i < historyEntries; i++) {
		saved.appendMessage({
			...assistant(100, 0),
			content: [{ type: "text", text: "x".repeat(historyBytes) }],
		});
	}
	saved.appendMessage({
		role: "user",
		content: [
			{
				type: "image",
				mimeType: "image/png",
				data: Buffer.alloc(12_000, 0x41).toString("base64"),
			},
		],
		timestamp: 1,
	});
	saved.branch(named);
	const leaf = saved.appendMessage(assistant(20, 80));
	const initialPath = join(temp, "initial.jsonl");
	writeFileSync(
		initialPath,
		`${[saved.getHeader(), ...saved.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	);
	const manager = HostSessionManager.open(initialPath);
	const settingsManager = HostSettingsManager.inMemory({ compaction: { enabled: false } });
	let observeArmed = false;
	let virtualExecutionCwd: string | undefined;
	let emitExecutionCwdChanged: (() => void) | undefined;
	const resourceOptions: ConstructorParameters<typeof HostLoader>[0] = {
		cwd,
		agentDir,
		settingsManager,
		additionalExtensionPaths: [join(root, "extensions/clean-footer.ts")],
		extensionFactories: [
			(pi: ExtensionAPI): void => {
				emitExecutionCwdChanged = () => {
					pi.events.emit("pi-change-working-dir:execution-cwd-changed", {
						cwd: virtualExecutionCwd ?? cwd,
					});
				};
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (payload) => {
					if (
						virtualExecutionCwd !== undefined &&
						typeof payload === "object" &&
						payload !== null
					) {
						Object.assign(payload, { result: { cwd: virtualExecutionCwd } });
					}
				});
				pi.on("message_end", (event) => {
					if (!observeArmed || event.message.role !== "assistant") {
						return;
					}
					pi.appendEntry("footer-finalization-marker", null);
					observeBeforePersist();
					return {
						message: {
							...event.message,
							usage: {
								...event.message.usage,
								input: 1,
								cacheRead: 999,
								cacheWrite: 0,
								totalTokens: 1000 + event.message.usage.output,
							},
						},
					};
				});
			},
		],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	};
	const loader = new HostLoader(resourceOptions);
	const basenameCalls = mock.method(nodePath, "basename");
	syncBuiltinESMExports();
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const modelRuntime = await HostModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	({ session } = await createAgentSession({
		cwd,
		agentDir,
		model,
		modelRuntime,
		settingsManager,
		sessionManager: manager,
		resourceLoader: loader,
		tools: [],
	}));
	const ui = session.extensionRunner.createContext().ui;
	const tui = new tuiModule.TuiMainScreen(new tuiModule.ProcessTerminal());
	let requestRenderCalls = 0;
	const originalRequestRender = tui.requestRender.bind(tui);
	tui.requestRender = () => {
		requestRenderCalls += 1;
		originalRequestRender();
	};
	const statuses = new Map<string, string>();
	let branch: string | null = "feat/orientation";
	let providerCount = 1;
	let themeFgCalls = 0;
	const countingTheme = new Proxy(ui.theme, {
		get(target, prop, receiver) {
			const value: unknown = Reflect.get(target, prop, receiver);
			if (prop === "fg" && typeof value === "function") {
				return (...args: unknown[]): unknown => {
					themeFgCalls += 1;
					const result: unknown = Reflect.apply(value, target, args);
					return result;
				};
			}
			return value;
		},
	});
	session.getContextUsage();
	const entries = mock.method(manager, "getEntries");
	session.getContextUsage();
	const usageScans = entries.mock.callCount();
	entries.mock.resetCalls();
	const reads = mock.method(fs, "readSync");
	syncBuiltinESMExports();
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			...ui,
			setFooter: (factory) => {
				footer?.dispose?.();
				footer = factory?.(tui, countingTheme, {
					getGitBranch: () => branch,
					onBranchChange: () => () => undefined,
					getAvailableProviderCount: () => providerCount,
					getExtensionStatuses: () => statuses,
				});
			},
		},
		onError: (error: { error: string }) => {
			throw new Error(error.error);
		},
	});
	const startupScans = entries.mock.callCount();
	const startupDeferredScans = entries.mock.calls.filter(
		(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
	).length;
	assert.equal(
		startupDeferredScans,
		1,
		"session_start reconciles footer facts once via getEntries({ images: 'defer' })",
	);
	const currentFooter = (): FooterComponent => {
		if (footer === undefined) {
			throw new Error("footer not installed");
		}
		return footer;
	};
	currentFooter();
	await session.prompt("/clean-footer");
	assert.throws(currentFooter, /footer not installed/, "/clean-footer disables the compact footer");
	await session.prompt("/clean-footer");
	currentFooter();
	const render = (width = 120): string =>
		currentFooter().render(width).map(stripTerminalSequences).join("\n");
	entries.mock.resetCalls();
	const initial = render();
	const initialBodyBytes = reads.mock.calls.reduce(
		(sum, call) => sum + (typeof call.result === "number" ? call.result : 0),
		0,
	);
	reads.mock.restore();
	syncBuiltinESMExports();
	assert.equal(
		initialBodyBytes,
		0,
		"Footer startup and first render do not read deferred journal images from disk",
	);
	const initialRenderDeferredScans = entries.mock.calls.filter(
		(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
	).length;
	assert.equal(
		initialRenderDeferredScans,
		0,
		"render() must never run a full getDeferredEntries() scan",
	);
	assert.match(initial, /Original/);
	assert.match(initial, /project@feat\/orientation/);
	assert.match(initial, /CH80\.0%/);
	assert.doesNotMatch(initial, /\n/);
	const initialScans = startupScans;
	entries.mock.resetCalls();
	for (let i = 0; i < 100; i++) {
		currentFooter().invalidate();
		assert.equal(render(), initial);
	}
	const redrawScans = entries.mock.callCount();

	// Memoization: unchanged frames without invalidate() return the cached lines without re-styling.
	const firstMemoLines = currentFooter().render(120);
	const fgBeforeMemo = themeFgCalls;
	for (let i = 0; i < 20; i++) {
		assert.equal(
			currentFooter().render(120),
			firstMemoLines,
			"unchanged footer frames must return the memoized line array",
		);
	}
	assert.equal(themeFgCalls, fgBeforeMemo, "memoized footer hits must not re-run theme styling");
	branch = "main";
	assert.match(render(), /project@main/);
	branch = null;
	assert.match(render(), /\bproject\b(?!@)/);
	assert.doesNotMatch(render(), /project@/);
	assert.equal(entries.mock.callCount(), 0, "branch changes never rescan history");
	basenameCalls.mock.resetCalls();
	try {
		render();
		assert.equal(basenameCalls.mock.callCount(), 0, "unchanged frames reuse the cached basename");
		branch = "feature/cached";
		assert.match(render(), /project@feature\/cached/);
		assert.equal(
			basenameCalls.mock.callCount(),
			0,
			"branch changes reuse the cached directory basename",
		);
		const renamedCwd = join(temp, "renamed-project");
		mkdirSync(renamedCwd);
		const getCwd = mock.method(manager, "getCwd", () => renamedCwd);
		virtualExecutionCwd = renamedCwd;
		try {
			assert.match(render(), /renamed-project@feature\/cached/);
			assert.equal(basenameCalls.mock.callCount(), 1, "cwd changes recompute basename once");
			render();
			assert.equal(basenameCalls.mock.callCount(), 1, "unchanged cwd stays cached");
		} finally {
			virtualExecutionCwd = undefined;
			getCwd.mock.restore();
			branch = null;
		}
	} finally {
		basenameCalls.mock.restore();
		syncBuiltinESMExports();
	}
	const beforeResize = currentFooter().render(120);
	const fgBeforeResize = themeFgCalls;
	const resizedLines = currentFooter().render(80);
	assert.notEqual(resizedLines, beforeResize, "width change must invalidate memoized footer lines");
	assert.ok(themeFgCalls > fgBeforeResize, "cache miss must render fresh lines");

	const usageCases: Array<[number | null, string]> = [
		[45.2, "45.2%/200k"],
		[0, "0.0%/200k"],
		[null, "?/200k"],
	];
	for (const [percent, expected] of usageCases) {
		await session.extensionRunner.emit({
			type: "model_select",
			model,
			previousModel: model,
			source: "set",
		});
		const contextUsage: { mock: { callCount: () => number; restore: () => void } } = mock.method(
			session,
			"getContextUsage",
			(): { tokens: number | null; contextWindow: number; percent: number | null } => ({
				tokens: percent === null ? null : percent * 2000,
				contextWindow: 200_000,
				percent,
			}),
		);
		const header = render();
		assert.equal(header.endsWith(expected), true);
		assert.match(header, /CH80\.0%/);
		assert.doesNotMatch(header, /\n/);
		assert.equal(contextUsage.mock.callCount(), 1, "A dirty snapshot acquires native usage once");
		for (const line of currentFooter().render(12)) {
			assert.ok(visibleWidth(line) <= 12);
		}
		contextUsage.mock.restore();
	}

	// Non-triggering messages update both session history and live context.
	const beforeUsage = session.getContextUsage();
	await session.sendCustomMessage(
		{ customType: "footer-test", content: "x".repeat(40_000), display: false },
		{ triggerTurn: false },
	);
	const afterUsage = session.getContextUsage();
	if (
		beforeUsage === undefined ||
		afterUsage === undefined ||
		beforeUsage.percent === null ||
		afterUsage.percent === null
	) {
		throw new Error("context usage unavailable");
	}
	assert.ok(afterUsage.percent > beforeUsage.percent);
	assert.ok(render().includes(`${afterUsage.percent.toFixed(1)}%/200k`));
	providerCount = 2;
	session.agent.state.thinkingLevel = "high";
	const astra = { ...model, id: "gpt-6.3-astra", api: "openai-responses" };
	// Official Pi's Responses compat type doesn't declare the Fitch capability.
	Object.assign(astra, { compat: { supportsPersistentMode: true } });
	session.agent.state.model = astra;
	assert.ok(render().includes(`(${model.provider}) gpt-6.3-astra • high`));
	assert.match(render(44).split("\n")[0] ?? "", /^Original  gpt-6\.3-astra • high +[\d.]+%\/200k$/);
	const setPersistent = "setPersistent" in session ? session.setPersistent : undefined;
	if (process.env["PI_COMPAT_HOST"] === "fork") {
		assert.equal(typeof setPersistent, "function", "Fitch Pi must expose session.setPersistent");
	}
	if (typeof setPersistent === "function") {
		Reflect.apply(setPersistent, session, [true]);
		assert.ok(render().includes(`(${model.provider}) gpt-6.3-astra • persistent`));
		assert.match(render(30), /gpt-6\.3-astra • persistent/);
		Reflect.apply(setPersistent, session, [false]);
		assert.ok(render().includes(`(${model.provider}) gpt-6.3-astra • high`));
	}
	session.agent.state.model = { ...model, id: "plain-model", reasoning: false };
	assert.match(render(), /plain-model(?! •)/);
	statuses.set("status", "Working\nnow");
	statuses.set("styled", "\x1b[36mfast\x1b[39m");
	session.agent.state.model = { ...model, id: "other-model" };
	const dark = currentFooter().render(120);
	assert.ok(
		dark.join("\n").includes("\x1b[36mfast\x1b[39m"),
		"styled extension statuses retain ANSI colors",
	);
	statuses.delete("styled");
	initTheme("light", false);
	currentFooter().invalidate();
	assert.notDeepEqual(currentFooter().render(120), dark);
	assert.match(render(), /other-model • high/);
	assert.ok(render().includes(`(${model.provider})`));
	assert.match(render(), /Working now/);
	const narrow = render(30);
	assert.doesNotMatch(narrow, /Original/);
	assert.match(narrow, /other-model • high/);
	assert.match(narrow, /CH80\.0%/);
	for (const line of currentFooter().render(30)) {
		assert.ok(visibleWidth(line) <= 30);
	}
	statuses.clear();
	statuses.set("fast-mode", "session ultrafast requested");
	assert.match(render(24), /session ultrafast\nrequested$/);

	// Three PocketMux panes on the unfolded phone leave 36 columns per terminal.
	statuses.clear();
	statuses.set("cwd", "cwd: ~/project");
	statuses.set("background-command", "BG: 2");
	statuses.set("mcp", "MCP 0/15");
	session.agent.state.model = { ...model, id: "claude-fable-5-2" };
	session.agent.state.thinkingLevel = "max";
	await session.extensionRunner.emit({
		type: "session_info_changed",
		name: "long-session-already-in-the-tab",
	});
	const phone = render(36).split("\n");
	assert.equal(phone.length, 2);
	assert.match(phone[0] ?? "", /^claude-fable-5-2 • max +[\d.]+%\/200k$/);
	assert.equal(phone[1], "long-se…  CH80.0% • BG: 2 • MCP 0/15");
	assert.match(render(), /long-session-already-in-the-tab/);
	assert.doesNotMatch(render(), /cwd:/);
	assert.match(render().split("\n")[0] ?? "", /project/);
	assert.equal(render(36), phone.join("\n"), "Resizing restores the compact layout");
	statuses.delete("background-command");
	assert.equal(render(36).split("\n")[1], "long-session-al…  CH80.0% • MCP 0/15");

	// A different checkout sharing the same basename must NOT be hidden when location points elsewhere.
	const otherSameBasename = join(temp, "other-checkout", "project");
	mkdirSync(otherSameBasename, { recursive: true });
	statuses.set("cwd", `cwd: ${otherSameBasename}`);
	assert.match(
		render(),
		/other-checkout\/project/,
		"different checkout with the same basename must not be hidden by basename-only comparison",
	);

	// Execution cwd updates location and hides matching "cwd" status on both Fitch Pi
	// (native change_dir / ctx.executionCwd) and official Pi (resolve-execution-cwd event).
	branch = "feat/launch-only";
	const switchedCwd = join(temp, "switched-worktree");
	mkdirSync(switchedCwd);
	statuses.set("cwd", "cwd: ~/Projects/worktrees/demo/standalone-other");
	assert.match(
		render(),
		/standalone-other/,
		"standalone cwd status for a different directory must not be blindly hidden",
	);
	const changeDirTool = session.extensionRunner.getToolDefinition("change_dir");
	const rendersBeforeCwdChange = requestRenderCalls;
	if (changeDirTool !== undefined) {
		await changeDirTool.execute(
			"footer-cwd-switch",
			{ path: switchedCwd },
			undefined,
			undefined,
			session.extensionRunner.createToolContext("footer-cwd-switch", undefined),
		);
	} else {
		virtualExecutionCwd = switchedCwd;
		emitExecutionCwdChanged?.();
	}
	assert.ok(
		requestRenderCalls > rendersBeforeCwdChange,
		"execution-cwd-changed must request a footer redraw",
	);
	statuses.set("cwd", `cwd: ${switchedCwd}`);
	const switchedFooter = render();
	assert.match(switchedFooter.split("\n")[0] ?? "", /switched-worktree/);
	assert.doesNotMatch(
		switchedFooter,
		/feat\/launch-only/,
		"switched execution cwd must not attach the launch directory's git branch",
	);
	assert.doesNotMatch(
		switchedFooter,
		/cwd:/,
		"matching cwd status is hidden when location shows execution cwd",
	);
	if (changeDirTool !== undefined) {
		await changeDirTool.execute(
			"footer-cwd-restore",
			{ path: cwd },
			undefined,
			undefined,
			session.extensionRunner.createToolContext("footer-cwd-restore", undefined),
		);
	} else {
		virtualExecutionCwd = undefined;
		emitExecutionCwdChanged?.();
	}
	branch = null;
	statuses.clear();

	await session.extensionRunner.emit({
		type: "session_info_changed",
		name: "動画レビュー-session",
	});
	for (const width of [12, 28, 36, 40, 54, 80]) {
		const lines = currentFooter().render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		assert.match(lines.map(stripTerminalSequences).join("\n"), /動画/);
	}
	statuses.clear();

	const original = [manager.getHeader(), ...manager.getEntries()];
	await session.extensionRunner.emitMessageEnd({ type: "message_end", message: assistant(100, 0) });
	manager.appendMessage(assistant(100, 0));
	await session.extensionRunner.emit({
		type: "session_info_changed",
		name: "Evil\x1b[31m\x07Name",
	});
	const sanitizedSessionLines = currentFooter().render(120).join("\n");
	assert.ok(!sanitizedSessionLines.includes("\x1b[31m") && !sanitizedSessionLines.includes("\x07"));
	assert.match(stripTerminalSequences(sanitizedSessionLines), /Evil \[31m Name/);
	session.setSessionName("Renamed\nbranch");
	manager.branch(leaf);
	assert.equal(manager.getLeafId(), leaf);
	assert.match(render(), /Renamed branch/);
	assert.match(render(), /CH0\.0%/);
	session.setSessionName(" \n ");
	await session.extensionRunner.emitMessageEnd({ type: "message_end", message: assistant(0, 0) });
	manager.appendMessage(assistant(0, 0));
	manager.branch(leaf);
	entries.mock.resetCalls();
	await session.extensionRunner.emit({ type: "session_tree", oldLeafId: leaf, newLeafId: leaf });
	assert.equal(
		entries.mock.calls.filter(
			(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
		).length,
		1,
		"session_tree reconciles footer facts in the lifecycle handler",
	);
	entries.mock.resetCalls();
	assert.doesNotMatch(render(), /Renamed|Original|CH\d/);
	assert.equal(
		entries.mock.calls.filter(
			(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
		).length,
		0,
		"render() after session_tree must not run getDeferredEntries()",
	);

	entries.mock.resetCalls();
	await session.extensionRunner.emit({
		type: "session_compact",
		compactionEntry: {
			type: "compaction",
			id: "c1",
			parentId: leaf,
			timestamp: new Date().toISOString(),
			summary: "",
			firstKeptEntryId: leaf,
			tokensBefore: 0,
		},
		fromExtension: false,
		reason: "manual",
		willRetry: false,
	});
	assert.equal(
		entries.mock.calls.filter(
			(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
		).length,
		1,
		"session_compact reconciles footer facts in the lifecycle handler",
	);
	entries.mock.resetCalls();
	render();
	assert.equal(
		entries.mock.calls.filter(
			(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
		).length,
		0,
		"render() after session_compact must not run getDeferredEntries()",
	);

	manager.createBranchedSession(leaf);
	assert.match(render(), /Original/);
	assert.match(render(), /CH80\.0%/);
	const path = join(temp, "session.jsonl");
	writeFileSync(path, `${original.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	manager.setSessionFile(path);
	assert.match(render(), /Original/);
	const replacement = original.map((entry) => {
		if (entry === null) {
			return entry;
		}
		if (entry.type === "session_info") {
			return Object.assign({}, entry, { name: "Reloaded" });
		}
		if (entry.type === "message") {
			return Object.assign({}, entry, { message: assistant(50, 150) });
		}
		return entry;
	});
	writeFileSync(path, `${replacement.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	manager.setSessionFile(path);
	// Official has no external journal-edit event: the SDK owner must reconcile lifecycle explicitly.
	await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	assert.match(render(), /Reloaded/);
	assert.match(render(), /CH75\.0%/);
	manager.newSession();
	session.refreshContext();
	assert.doesNotMatch(render(), /Reloaded|Original|CH\d/);

	// Exercise message_end-before-append through the actual host, not just a handler fixture.
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	await session.setModel(model);
	render();
	let prePersistFooter: string | undefined;
	let prePersistReads: number | undefined;
	let turnEntryScans = 0;
	const observeBeforePersist = (): void => {
		prePersistFooter = render();
		entries.mock.resetCalls();
		for (let i = 0; i < 100; i++) {
			render();
		}
		prePersistReads = entries.mock.callCount();
	};
	observeArmed = true;
	faux.setResponses([assistant(25, 75)]);
	entries.mock.resetCalls();
	const getEntryCalls = mock.method(manager, "getEntry");
	await session.prompt("offline finalized-message footer check");
	await session.waitForIdle();
	turnEntryScans = entries.mock.callCount();
	const deferredEntryCalls = getEntryCalls.mock.calls.filter((call) => {
		const args: readonly unknown[] = call.arguments;
		return JSON.stringify(args[1]) === JSON.stringify({ images: "defer" });
	});
	assert.ok(
		deferredEntryCalls.length > 0,
		"forward-delta reconciliation must call getEntry(id, { images: 'defer' })",
	);
	getEntryCalls.mock.restore();
	if (prePersistFooter === undefined || prePersistReads === undefined) {
		throw new Error("pre-persist observation missing");
	}
	assert.doesNotMatch(
		prePersistFooter,
		/CH\d/,
		"An earlier handler must not publish unfinished assistant facts",
	);
	assert.equal(prePersistReads, 0, "Pre-append redraws do not repeatedly reconcile pending facts");
	assert.equal(
		turnEntryScans,
		0,
		"Incremental leaf-delta reconciliation avoids full getEntries() copies during normal turns",
	);
	const finalizedEntry = manager
		.getBranch()
		.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
	if (
		finalizedEntry === undefined ||
		finalizedEntry.type !== "message" ||
		finalizedEntry.message.role !== "assistant"
	) {
		throw new Error("finalized assistant entry missing");
	}
	const finalized = finalizedEntry.message.usage;
	assert.equal(finalized.cacheRead, 999, "The later message_end replacement is actually persisted");
	const finalizedRate =
		(finalized.cacheRead / (finalized.input + finalized.cacheRead + finalized.cacheWrite)) * 100;
	entries.mock.resetCalls();
	assert.ok(
		render().includes(`CH${finalizedRate.toFixed(1)}%`),
		"File-wide facts follow the actually persisted native response",
	);
	const postTurnFooterScans = entries.mock.calls.filter(
		(call) => JSON.stringify(call.arguments) === JSON.stringify([{ images: "defer" }]),
	).length;
	assert.equal(
		postTurnFooterScans,
		0,
		"Post-turn footer reconciliation reads only the forward leaf delta without getDeferredEntries()",
	);
	assert.equal(
		entries.mock.callCount(),
		usageScans,
		"Post-turn render calls getEntries() at most for native context usage, never for footer facts",
	);
	assert.match(render(), /CH99\.9%/, "Later message_end replacements own the cache statistics");
	const settledUsage = session.getContextUsage();
	if (settledUsage === undefined || settledUsage.percent === null) {
		throw new Error("settled usage unavailable");
	}
	assert.ok(
		render().includes(`${settledUsage.percent.toFixed(1)}%/200k`),
		"Finalized usage is reconciled after persistence",
	);
	entries.mock.resetCalls();
	for (let i = 0; i < 100; i++) {
		render();
	}
	assert.equal(
		entries.mock.callCount(),
		0,
		"Settled redraws remain bounded after native append events",
	);

	// The instance toggle remains live-only; reload resets to enabled.
	await session.prompt("/clean-footer");
	assert.throws(currentFooter, /footer not installed/);

	await session.reload();
	currentFooter();

	assert.equal(
		faux.state.callCount,
		1,
		"Only the offline faux lifecycle turn; no paid provider calls",
	);
	assert.equal(
		initialScans,
		1,
		"File-wide facts bootstrap once in session_start through the public host API",
	);
	assert.equal(
		redrawScans,
		0,
		"100 unchanged redraws acquire neither usage nor full history on either host",
	);
	console.log(
		JSON.stringify({
			ok: true,
			historyEntries,
			initialBodyBytes,
			usageScans,
			initialScans,
			redrawScans,
			providerCalls: faux.state.callCount,
		}),
	);
} finally {
	try {
		try {
			await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			footer?.dispose?.();
		}
	} finally {
		try {
			await disposeSession(session);
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
			setCapabilities(previousCapabilities);
			if (previousHome === undefined) {
				delete process.env["HOME"];
			} else {
				process.env["HOME"] = previousHome;
			}
			if (previousAgentDir === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
			}
			if (previousOffline === undefined) {
				delete process.env["PI_OFFLINE"];
			} else {
				process.env["PI_OFFLINE"] = previousOffline;
			}
			rmSync(temp, { recursive: true, force: true });
		}
	}
}
