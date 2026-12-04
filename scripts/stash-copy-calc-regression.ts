#!/usr/bin/env node
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAgentSession,
	DefaultPackageManager,
	DefaultResourceLoader,
	initTheme,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { evaluateExpression } from "../extensions/calculator-eval.ts";
import {
	collectCopyableMessages,
	getMostRecentUserMessage,
} from "../extensions/copy-message-content.ts";
import { CopyMessagePickerState } from "../extensions/copy-message-state.ts";
import type { DeferredImageOptions } from "../extensions/session-entries.ts";
import { commandFor, drivenCommands, drivenHandlers, requireRecord } from "./test-harness.ts";

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
initTheme("dark", false);

async function startLoader(
	loader: DefaultResourceLoader,
	cwd: string,
	agentDir: string,
	settingsManager: SettingsManager,
): Promise<void> {
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
		tools: ["calculator"],
	});
	try {
		await session.bindExtensions({
			onError: (error) => {
				throw new Error(error.error);
			},
		});
	} finally {
		session.dispose();
	}
}

await test("calculator evaluates 40-digit decimals, exact sparse sums, statistics, arrays, and safety bounds", () => {
	assert.equal(evaluateExpression("0.1 + 0.2").value, "0.3");
	assert.equal(evaluateExpression("sin(1)").value, "0.8414709848078965066525023216302989996226");
	assert.equal(evaluateExpression("cos(1)").value, "0.5403023058681397174009366074429766037323");
	assert.equal(evaluateExpression("log(2)").value, "0.6931471805599453094172321214581765680755");
	assert.equal(evaluateExpression("PI").value, "3.141592653589793238462643383279502884197");
	assert.equal(
		evaluateExpression("radians(90)").value,
		"1.570796326794896619231321691639751442099",
	);
	assert.equal(evaluateExpression("E").value, "2.718281828459045235360287471352662497757");
	assert.equal(evaluateExpression("sum([1e100, 1, -1e100])").value, "1");
	assert.equal(evaluateExpression("roundTo(2.345, 2)").value, "2.35");
	assert.equal(evaluateExpression("percent(12.5, 80)").value, "10");
	assert.equal(evaluateExpression("median([10, 2, 6, 4])").value, "5");
	assert.deepEqual(evaluateExpression("[2 + 2, 3 ** 4]").value, ["4", "81"]);
	assert.equal(evaluateExpression("5!").value, "120");
	assert.throws(() => evaluateExpression("1 / 0"), /division by zero/);
	assert.throws(() => evaluateExpression("1; 2"), /multiple expressions/);
	assert.throws(() => evaluateExpression("1 /* comment */ + 2"), /comments/);
	assert.throws(() => evaluateExpression("1001!"), /factorial operand too large/);
});

await test("copy-message preserves visible window on mouse press-and-click (>8 messages) and defers branch images", () => {
	const messages = Array.from({ length: 20 }, (_, index) => ({
		id: `m-${index + 1}`,
		role: index % 2 === 0 ? "user" : "assistant",
		timestamp: "2026-12-04T12:00:00.000Z",
		text: `message-${index + 1}`,
	}));
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const state = new CopyMessagePickerState(messages);
	const initialLines = state.render(100, theme);
	assert.match(initialLines[2] ?? "", /13\..*message-13/);
	assert.equal(state.selectedMessage()?.text, "message-20");

	assert.equal(
		state.handleMouse({
			type: "press",
			button: "left",
			x: 4,
			y: 2,
			screenX: 4,
			screenY: 2,
			width: 100,
			height: 20,
			shift: false,
			alt: false,
			ctrl: false,
		}),
		"render",
	);
	const afterPressLines = state.render(100, theme);
	assert.match(
		afterPressLines[2] ?? "",
		/→ 13\..*message-13/,
		"visible window must stay anchored when clicking an already-visible message",
	);
	assert.equal(
		state.handleMouse({
			type: "click",
			button: "left",
			x: 4,
			y: 2,
			screenX: 4,
			screenY: 2,
			width: 100,
			height: 20,
			shift: false,
			alt: false,
			ctrl: false,
		}),
		"copy",
	);
	assert.equal(state.selectedCopyText(), "message-13");

	const branchCalls: Array<[string | undefined, DeferredImageOptions | undefined]> = [];
	const deferredCtx = {
		sessionManager: {
			getBranch: (fromId?: string, options?: DeferredImageOptions) => {
				branchCalls.push([fromId, options]);
				return [
					{
						type: "message",
						id: "u-1",
						timestamp: "2026-12-04T12:00:00.000Z",
						message: {
							role: "user",
							content: [
								{ type: "text", text: "hello world" },
								{ type: "image", mimeType: "image/png", data: "" },
							],
						},
					},
				];
			},
		},
	};
	assert.equal(collectCopyableMessages(deferredCtx)[0]?.text, "hello world");
	const recent = getMostRecentUserMessage(deferredCtx);
	assert.equal(recent.kind, "message");
	assert.deepEqual(branchCalls, [
		[undefined, { images: "defer" }],
		[undefined, { images: "defer" }],
	]);
});

await test("stash atomically saves by virtual cwd, preserves legacy locks, defers branch images, and wires TUI mouse", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(temp, "agent");
	const cwdA = join(temp, "project-a");
	const cwdB = join(temp, "project-b");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwdA, { recursive: true });
	mkdirSync(cwdB, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;

	try {
		const cwdState: { virtualCwd?: string; error?: string } = {};
		const loader = new DefaultResourceLoader({
			cwd: cwdA,
			agentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [
				join(root, "extensions/stash.ts"),
				join(root, "extensions/copy-message.ts"),
			],
			extensionFactories: [
				(pi) => {
					pi.events.on("pi-change-working-dir:resolve-execution-cwd", (payload) => {
						if (
							(cwdState.virtualCwd !== undefined || cwdState.error !== undefined) &&
							typeof payload === "object" &&
							payload !== null
						) {
							Reflect.set(
								payload,
								"result",
								cwdState.error !== undefined
									? { error: cwdState.error }
									: { cwd: cwdState.virtualCwd },
							);
						}
					});
				},
			],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const extensions = loader.getExtensions();
		assert.deepEqual(extensions.errors, []);
		const stashExt = extensions.extensions.find((ext) => ext.path.endsWith("/extensions/stash.ts"));
		const copyExt = extensions.extensions.find((ext) =>
			ext.path.endsWith("/extensions/copy-message.ts"),
		);
		assert.ok(stashExt !== undefined && copyExt !== undefined);

		const stashFile = (dir: string): string =>
			join(agentDir, "pi-stash", `${hash("sha256", dir, "hex").slice(0, 16)}.json`);
		const legacyLock = `${stashFile(cwdA)}.lock`;
		mkdirSync(legacyLock, { recursive: true });
		writeFileSync(
			join(legacyLock, "owner.json"),
			JSON.stringify({ pid: process.pid, token: "legacy", createdAt: Date.now() }),
		);

		let editorText = "draft in project A";
		const statuses = new Map<string, string | undefined>();
		const branchOptions: unknown[] = [];
		const baseManager = SessionManager.inMemory(cwdA);
		const origGetBranch = baseManager.getBranch.bind(baseManager);
		baseManager.getBranch = (
			fromIdOrOptions?: string | DeferredImageOptions,
			options?: DeferredImageOptions,
		) => {
			branchOptions.push(typeof fromIdOrOptions === "object" ? fromIdOrOptions : options);
			return origGetBranch(typeof fromIdOrOptions === "string" ? fromIdOrOptions : undefined);
		};

		let capturedPicker: Record<string, unknown> | undefined;
		const makeCtx = () => ({
			cwd: cwdA,
			hasUI: true,
			mode: "tui",
			sessionManager: baseManager,
			ui: {
				theme: {
					fg: (_c: string, text: string) => text,
					bold: (text: string) => text,
				},
				getEditorText: () => editorText,
				setEditorText: (text: string) => {
					editorText = text;
				},
				pasteToEditor: (text: string) => {
					editorText += text;
				},
				setStatus: (key: string, text: string | undefined) => {
					statuses.set(key, text);
				},
				notify: () => {
					return;
				},
				confirm: async () => true,
				custom: async (
					factory: (
						tui: { requestRender: () => void; mode: "fullscreen" },
						theme: { fg: (_c: string, t: string) => string; bold: (t: string) => string },
						kb: undefined,
						done: (value: unknown) => void,
					) => Record<string, unknown>,
				) =>
					await new Promise((resolve) => {
						const comp = factory(
							{
								requestRender: () => {
									return;
								},
								mode: "fullscreen",
							},
							{
								fg: (_c: string, text: string) => text,
								bold: (text: string) => text,
							},
							undefined,
							resolve,
						);
						capturedPicker = comp;
						const renderFn = comp.render;
						const mouseFn = comp.handleMouse;
						assert.equal(comp.capturesViewportInput, true);
						assert.equal(typeof renderFn, "function");
						assert.equal(typeof mouseFn, "function");
						if (typeof renderFn === "function" && typeof mouseFn === "function") {
							const lines: unknown = Reflect.apply(renderFn, comp, [80]);
							assert.ok(Array.isArray(lines));
							const item1Row = lines.findIndex((line) => String(line).includes("2. first B draft"));
							assert.ok(item1Row >= 0, "expected second stashed item in rendered picker");
							Reflect.apply(mouseFn, comp, [
								{
									type: "press",
									button: "left",
									x: 4,
									y: item1Row,
									screenX: 4,
									screenY: item1Row,
									width: 80,
									height: lines.length,
									shift: false,
									alt: false,
									ctrl: false,
								},
							]);
							Reflect.apply(mouseFn, comp, [
								{
									type: "click",
									button: "left",
									x: 4,
									y: item1Row,
									screenX: 4,
									screenY: item1Row,
									width: 80,
									height: lines.length,
									shift: false,
									alt: false,
									ctrl: false,
								},
							]);
						}
					}),
			},
		});

		extensions.runtime.getCommands = () => [];
		for (const handler of [
			...(drivenHandlers(stashExt).session_start ?? []),
			...(drivenHandlers(copyExt).session_start ?? []),
		]) {
			await handler({}, makeCtx());
		}
		assert.deepEqual(branchOptions, [{ images: "defer" }]);

		const stashCmd = commandFor(drivenCommands(stashExt), "stash");
		const stashListCmd = commandFor(drivenCommands(stashExt), "stash-list");

		await stashCmd.handler("", makeCtx());
		assert.equal(editorText, "");
		assert.match(statuses.get("pi-stash") ?? "", /1 draft/);
		assert.equal(existsSync(join(legacyLock, "owner.json")), true);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});

		cwdState.virtualCwd = cwdB;
		await stashCmd.handler("first B draft", makeCtx());
		const previousDrafts = openSync(stashFile(cwdB), "r");
		try {
			await stashCmd.handler("second B draft", makeCtx());
			assert.deepEqual(JSON.parse(readFileSync(previousDrafts, "utf8")), {
				cwd: cwdB,
				drafts: ["first B draft"],
			});
		} finally {
			closeSync(previousDrafts);
		}
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdB), "utf8")), {
			cwd: cwdB,
			drafts: ["second B draft", "first B draft"],
		});
		assert.match(statuses.get("pi-stash") ?? "", /2 drafts/);

		editorText = "";
		await stashListCmd.handler("", makeCtx());
		assert.ok(capturedPicker !== undefined);
		assert.equal(editorText, "first B draft");

		const clearCtx = makeCtx();
		await stashListCmd.handler("", {
			...clearCtx,
			ui: {
				...clearCtx.ui,
				custom: async () => ({ action: "clear" }),
				confirm: async () => {
					cwdState.virtualCwd = cwdA;
					return true;
				},
			},
		});
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdB), "utf8")), { cwd: cwdB, drafts: [] });
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});
		cwdState.error = "directory owner unavailable";
		await assert.rejects(stashCmd.handler("do not save", makeCtx()), /directory owner unavailable/);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});

		const copyCmd = commandFor(drivenCommands(copyExt), "copy-message");
		branchOptions.length = 0;
		await copyCmd.handler("latest", makeCtx());
		assert.deepEqual(branchOptions, [{ images: "defer" }]);
		baseManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "copy target" }],
			timestamp: 1,
		});
		let copyCapturesViewport: unknown;
		const base = makeCtx();
		const copyCtx = {
			...base,
			ui: {
				...base.ui,
				custom: async (
					factory: (
						tui: { requestRender: () => void; mode: "fullscreen" },
						theme: { fg: (_c: string, t: string) => string; bold: (t: string) => string },
						kb: undefined,
						done: (value: unknown) => void,
					) => unknown,
				) =>
					await new Promise((resolve) => {
						const comp = requireRecord(
							factory(
								{
									requestRender: () => {
										return;
									},
									mode: "fullscreen",
								},
								{
									fg: (_c: string, text: string) => text,
									bold: (text: string) => text,
								},
								undefined,
								resolve,
							),
							"copy picker component",
						);
						copyCapturesViewport = comp.capturesViewportInput;
						resolve(null);
					}),
			},
		};
		await copyCmd.handler("", copyCtx);
		assert.equal(copyCapturesViewport, true);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("simultaneously loading pi-fitch-kit and legacy standalone packages produces zero tool, command, or shortcut conflicts", async (t) => {
	const resolve = t.mock.method(DefaultPackageManager.prototype, "resolve");
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-coexist-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(temp, "agent");
	const cwd = join(temp, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const writeStandalonePkg = (repo: string, pkgName: string, entrySource: string): string => {
		const dir = join(agentDir, "git", "github.com", "fitchmultz", repo);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: pkgName, type: "module", pi: { extensions: ["./index.ts"] } }),
		);
		writeFileSync(join(dir, "index.ts"), entrySource);
		return `git:github.com/fitchmultz/${repo}`;
	};

	const stashSource = writeStandalonePkg(
		"pi-stash",
		"@fitchmultz/pi-stash",
		`export default function (pi) {
			pi.registerCommand("stash", { description: "legacy", handler: async () => {} });
			pi.registerCommand("stash-list", { description: "legacy", handler: async () => {} });
			pi.registerShortcut("ctrl+shift+s", { description: "legacy", handler: async () => {} });
			pi.registerShortcut("ctrl+shift+r", { description: "legacy", handler: async () => {} });
		}\n`,
	);
	const copySource = writeStandalonePkg(
		"pi-copy-message",
		"pi-copy-message",
		`export default function (pi) {
			pi.registerCommand("copy-message", { description: "legacy", handler: async () => {} });
			pi.registerCommand("copy-user", { description: "legacy", handler: async () => {} });
		}\n`,
	);
	const calcSource = writeStandalonePkg(
		"pi-calculator",
		"@fitchmultz/pi-calculator",
		`export default function (pi) {
			pi.registerTool({
				name: "calculator",
				label: "Calculator",
				description: "legacy calculator",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [{ type: "text", text: "0" }] }),
			});
		}\n`,
	);

	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify(
			{
				packages: [
					{
						source: root,
						extensions: [
							"extensions/stash.ts",
							"extensions/calculator.ts",
							"extensions/copy-message.ts",
						],
					},
					stashSource,
					copySource,
					calcSource,
				],
			},
			null,
			2,
		),
	);

	try {
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noContextFiles: true,
		});
		await loader.reload();
		await startLoader(loader, cwd, agentDir, settingsManager);
		assert.equal(
			resolve.mock.calls.filter(({ arguments: [onMissing] }) => onMissing !== undefined).length,
			0,
			"the kit must use the loaded registrations without resolving disk packages again",
		);
		const loaded = loader.getExtensions();
		assert.deepEqual(
			loaded.errors,
			[],
			"loading pi-fitch-kit alongside standalone packages must produce zero conflict errors",
		);
		const calcOwners = loaded.extensions.filter((ext) => ext.tools.has("calculator"));
		assert.equal(calcOwners.length, 1, "calculator tool must have exactly one owner");
		assert.equal(calcOwners[0]?.path.includes("pi-calculator"), true);
		const stashOwners = loaded.extensions.filter((ext) => ext.commands.has("stash"));
		assert.equal(stashOwners.length, 1, "/stash command must have exactly one owner");
		assert.equal(stashOwners[0]?.path.includes("pi-stash"), true);
		const copyOwners = loaded.extensions.filter((ext) => ext.commands.has("copy-message"));
		assert.equal(copyOwners.length, 1, "/copy-message command must have exactly one owner");
		assert.equal(copyOwners[0]?.path.includes("pi-copy-message"), true);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("stash yields only when Pi enables the standalone for the loader's project", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-discovery-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const stashSource = join(temp, "standalone");
	const legacyExtension = join(stashSource, "stash.ts");
	const kitExtension = join(root, "extensions/stash.ts");
	mkdirSync(stashSource);
	writeFileSync(
		join(stashSource, "package.json"),
		JSON.stringify({
			name: "@fitchmultz/pi-stash",
			type: "module",
			pi: { extensions: ["stash.ts"] },
		}),
	);
	writeFileSync(
		legacyExtension,
		`export default function (pi) {
			pi.registerCommand("stash", { description: "legacy", handler: async () => {} });
		}\n`,
	);
	const reloadDir = join(temp, "reload");
	const reloadAgent = join(reloadDir, "agent");
	mkdirSync(reloadAgent, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = reloadAgent;
	const settings = join(reloadAgent, "settings.json");
	const cases = [
		{ name: "ignores ancestor settings", ancestor: true },
		{ name: "honors autoload: false", user: [{ source: stashSource, autoload: false }] },
		{
			name: "honors an exclusion glob",
			user: [{ source: stashSource, extensions: ["!stash.ts"] }],
		},
		{
			name: "honors the project replacing the user package entry",
			user: [stashSource],
			project: [{ source: stashSource, extensions: [] }],
		},
		{
			name: "uses the loader cwd and its explicit include",
			project: [{ source: stashSource, autoload: false, extensions: ["+stash.ts"] }],
			legacy: true,
		},
		{
			name: "honors default SDK trust with ask",
			project: [stashSource],
			legacy: true,
		},
		{
			name: "does not yield to a denied project",
			project: [stashSource],
			trust: false,
		},
		{
			name: "honors the user's never-trust default for an undecided project",
			project: [stashSource],
			defaultProjectTrust: "never",
		},
		{
			name: "does not yield before an undecided project is approved under ask",
			project: [stashSource],
			defaultProjectTrust: "ask",
		},
		{
			name: "honors --no-extensions for an explicit kit load",
			user: [stashSource],
			noExtensionsFlag: "--no-extensions",
		},
		{
			name: "honors -ne for an explicit kit load",
			user: [stashSource],
			noExtensionsFlag: "-ne",
		},
	] as const;
	try {
		await t.test(
			"reloads a disjoint kit selection after a settings change before session_start",
			async () => {
				writeFileSync(
					settings,
					JSON.stringify({ extensions: [join(root, "extensions/calculator.ts")] }),
				);
				const manager = SettingsManager.create(reloadDir, reloadAgent);
				const loader = new DefaultResourceLoader({
					cwd: reloadDir,
					agentDir: reloadAgent,
					settingsManager: manager,
				});
				await loader.reload();
				assert.ok(
					loader
						.getExtensions()
						.extensions.some(({ path }) => path.endsWith("/extensions/calculator.ts")),
				);
				writeFileSync(
					settings,
					JSON.stringify({ extensions: [kitExtension], packages: [stashSource] }),
				);
				await loader.reload();
				assert.deepEqual(loader.getExtensions().errors, []);
				await startLoader(loader, reloadDir, reloadAgent, manager);
				assert.deepEqual(
					loader
						.getExtensions()
						.extensions.filter((ext) => ext.commands.has("stash"))
						.map((ext) => ext.path),
					[legacyExtension],
				);
			},
		);
		for (const [index, scenario] of cases.entries()) {
			await t.test(scenario.name, async () => {
				const parent = join(temp, String(index));
				const agentDir = join(parent, "agent");
				const cwd = join(parent, "project");
				mkdirSync(agentDir, { recursive: true });
				mkdirSync(join(cwd, ".pi"), { recursive: true });
				process.env.PI_CODING_AGENT_DIR = agentDir;
				if ("ancestor" in scenario) {
					mkdirSync(join(parent, ".pi"));
					writeFileSync(
						join(parent, ".pi", "settings.json"),
						JSON.stringify({ packages: [stashSource] }),
					);
				}
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({
						packages: "user" in scenario ? scenario.user : [],
						defaultProjectTrust:
							"defaultProjectTrust" in scenario ? scenario.defaultProjectTrust : "ask",
					}),
				);
				if ("project" in scenario) {
					writeFileSync(
						join(cwd, ".pi", "settings.json"),
						JSON.stringify({ packages: scenario.project }),
					);
				}
				if ("trust" in scenario) {
					new ProjectTrustStore(agentDir).set(cwd, scenario.trust);
				}
				assert.notEqual(cwd, process.cwd());
				const settingsManager = SettingsManager.create(cwd, agentDir, {
					projectTrusted: !("trust" in scenario || "defaultProjectTrust" in scenario),
				});
				const loader = new DefaultResourceLoader({
					cwd,
					agentDir,
					settingsManager,
					additionalExtensionPaths: [kitExtension],
					noExtensions: "noExtensionsFlag" in scenario,
				});
				const previousArgv = process.argv;
				try {
					if ("noExtensionsFlag" in scenario) {
						process.argv = [...previousArgv, scenario.noExtensionsFlag];
					}
					await loader.reload();
				} finally {
					process.argv = previousArgv;
				}
				await startLoader(loader, cwd, agentDir, settingsManager);
				const loaded = loader.getExtensions();
				assert.deepEqual(loaded.errors, []);
				assert.deepEqual(
					loaded.extensions.filter((ext) => ext.commands.has("stash")).map((ext) => ext.path),
					["legacy" in scenario ? legacyExtension : kitExtension],
				);
			});
		}
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

console.log("stash, copy-message, and calculator regressions passed");
