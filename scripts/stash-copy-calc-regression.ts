#!/usr/bin/env node
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { hash } from "node:crypto";
import { on, once } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	DefaultResourceLoader,
	initTheme,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	getNativeClipboard,
	KeybindingsManager,
	matchesKey,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import { evaluateExpression } from "../extensions/calculator-eval.ts";
import {
	collectCopyableMessages,
	getMostRecentUserMessage,
} from "../extensions/copy-message-content.ts";
import { CopyMessagePickerState } from "../extensions/copy-message-state.ts";
import { EXECUTION_CWD_CHANGED_EVENT } from "../extensions/execution-cwd.ts";
import type { DeferredImageOptions } from "../extensions/session-entries.ts";
import {
	commandFor,
	drivenHandlers,
	invisibleReplies,
	requireRecord,
	soleExtension,
} from "./test-harness.ts";

const root = resolve(import.meta.dirname, "..");
initTheme("dark", false);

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

await test("copy-message skips invisible assistant replies and preserves visible text verbatim", () => {
	const visible = " \u200b\x1b[32mDone 👩‍💻\x1b[0m\n";
	const entries = [visible, ...invisibleReplies].map((text) => ({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }] },
	}));
	const messages = collectCopyableMessages({ sessionManager: { getBranch: () => entries } });
	assert.deepEqual(
		messages.map((message) => message.text),
		[visible],
	);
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
	const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
	const initialLines = state.render(100, theme, keybindings);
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
	const afterPressLines = state.render(100, theme, keybindings);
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

await test(
	"stash serializes independent writers without losing drafts",
	{ timeout: 30_000 },
	async (t) => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-stash-writers-"));
		const children = Array.from({ length: 4 }, () =>
			fork(join(import.meta.dirname, "stash-process-fixture.ts"), [], {
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				stdio: ["ignore", "inherit", "inherit", "ipc"],
			}),
		);
		t.after(async () => {
			await Promise.all(
				children.map(async (child) => {
					if (child.exitCode === null && child.signalCode === null) {
						const closed = once(child, "close");
						child.kill();
						await closed;
					}
				}),
			);
			rmSync(agentDir, { recursive: true, force: true });
		});
		const responses = children.map((child) =>
			on(child, "message", { signal: t.signal, close: ["exit"] }),
		);
		const receive = async (index: number, expected: string): Promise<void> => {
			const response = await responses[index]?.next();
			assert.equal(response?.done, false, `writer ${index} exited before ${expected}`);
			const message: unknown = response.value[0];
			assert.equal(message, expected);
		};
		await Promise.all(children.map((_, index) => receive(index, "ready")));
		let savedCount = 0;
		for (let round = 0; round < 4; round++) {
			const cwd = join(agentDir, `project-${round}`);
			const drafts = children.map((_, index) => `worker-${index}`);
			const key = hash("sha256", cwd, "hex").slice(0, 16);
			const file = join(agentDir, "pi-stash", `${key}.json`);
			const lock = `${file}.lock`;
			await Promise.all(
				children.map(async (child, index) => {
					const saved = receive(index, "saved");
					child.send({ cwd, draft: drafts[index] });
					await saved;
				}),
			);
			assert.equal(existsSync(lock), false);
			const stored = requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash");
			assert.equal(stored.cwd, cwd);
			assert.ok(Array.isArray(stored.drafts));
			assert.equal(new Set(stored.drafts).size, stored.drafts.length);
			assert.ok(
				stored.drafts.every(
					(draft: unknown) => typeof draft === "string" && drafts.includes(draft),
				),
			);
			assert.equal(stored.drafts.length, drafts.length, `round ${round}`);
			savedCount += stored.drafts.length;
		}
		t.diagnostic(`${savedCount} of 16 drafts saved across 4 processes × 4 rounds`);
		assert.equal(savedCount, 16);
	},
);

await test("copy-message latest aliases copy the active projection rather than the stored branch", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-copy-projection-"));
	const envKeys = [
		"SSH_CONNECTION",
		"SSH_CLIENT",
		"MOSH_CONNECTION",
		"PI_CLIPBOARD_OSC52",
		"PATH",
		"TERMUX_VERSION",
		"PI_TEST_CLIPBOARD",
	] as const;
	const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
	t.after(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		rmSync(cwd, { recursive: true, force: true });
	});
	const clipboard = getNativeClipboard();
	delete process.env.SSH_CONNECTION;
	delete process.env.SSH_CLIENT;
	delete process.env.MOSH_CONNECTION;
	delete process.env.PI_CLIPBOARD_OSC52;
	let readClipboard: () => string;
	if (process.platform !== "linux" && clipboard?.setText !== undefined) {
		let text = "";
		const setText = clipboard.setText.bind(clipboard);
		t.after(() => {
			clipboard.setText = setText;
		});
		clipboard.setText = (value) => {
			text = value;
			return Promise.resolve();
		};
		t.mock.method(clipboard, "getText", () => Promise.resolve(text));
		readClipboard = () => text;
	} else {
		const file = join(cwd, "clipboard");
		const linux = process.platform === "linux";
		process.env.PATH = `${cwd}:${process.env.PATH ?? ""}`;
		process.env.TERMUX_VERSION = "fixture";
		process.env.PI_TEST_CLIPBOARD = file;
		writeFileSync(
			join(cwd, linux ? "termux-clipboard-set" : "pbcopy"),
			'#!/bin/sh\n/bin/cat > "$PI_TEST_CLIPBOARD"\n',
			{ mode: 0o700 },
		);
		writeFileSync(
			join(cwd, linux ? "termux-clipboard-get" : "pbpaste"),
			'#!/bin/sh\n/bin/cat "$PI_TEST_CLIPBOARD"\n',
			{ mode: 0o700 },
		);
		readClipboard = () => readFileSync(file, "utf8");
	}
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory({}),
		additionalExtensionPaths: [join(root, "extensions/copy-message.ts")],
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	loaded.runtime.getCommands = () => [];
	const extension = soleExtension(loaded);
	const sessionManager = SessionManager.inMemory(cwd);
	const id = sessionManager.appendMessage({
		role: "user",
		content: "stored branch text",
		timestamp: 1,
	});
	sessionManager.appendContextEdit(id, { content: "projected active text" });
	const branch = t.mock.method(sessionManager, "getBranch");
	const ctx = { cwd, hasUI: false, mode: "tui", sessionManager } as const;
	for (const handler of drivenHandlers(extension).session_start ?? []) {
		await handler({}, ctx);
	}
	const copy = commandFor(extension.commands, "copy-message");
	for (const selector of ["latest", "last", "newest"]) {
		await copy.handler(selector, ctx);
		assert.equal(readClipboard(), "projected active text", selector);
	}
	assert.equal(branch.mock.callCount(), 0);
	await copy.handler("1", ctx);
	assert.equal(readClipboard(), "stored branch text");
	await commandFor(extension.commands, "copy-user").handler("", ctx);
	assert.equal(readClipboard(), "stored branch text");
	assert.deepEqual(
		branch.mock.calls.map((call) => call.arguments),
		[
			[undefined, { images: "defer" }],
			[undefined, { images: "defer" }],
		],
	);
});

await test("stash atomically saves by virtual cwd, updates its footer, avoids branch scans on startup, and wires TUI mouse", async (t) => {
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
		writeFileSync(
			join(agentDir, "pi-stash.json"),
			JSON.stringify({ shortcuts: { stash: "ctrl+s", restore: false } }),
		);
		const cwdState: { virtualCwd?: string; error?: string } = {};
		let emitCwdChanged: (() => void) | undefined;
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
					emitCwdChanged = () => pi.events.emit(EXECUTION_CWD_CHANGED_EVENT, {});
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
		assert.deepEqual([...stashExt.shortcuts.keys()], ["ctrl+s"]);
		const binding = stashExt.shortcuts.get("ctrl+s");
		assert.ok(binding);
		assert.equal(matchesKey("\x13", binding.shortcut), true);

		const stashFile = (dir: string): string =>
			join(agentDir, "pi-stash", `${hash("sha256", dir, "hex").slice(0, 16)}.json`);
		let editorText = "draft in project A";
		const statuses = new Map<string, string | undefined>();
		const notifications: string[] = [];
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
		let setWidgetCalls = 0;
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
				setWidget: () => {
					setWidgetCalls += 1;
				},
				notify: (message: string) => {
					notifications.push(message);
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
					await new Promise((done) => {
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
							done,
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

		const runStashHandlers = async (
			eventName: string,
			event: Record<string, unknown> = {},
		): Promise<void> => {
			for (const handler of drivenHandlers(stashExt)[eventName] ?? []) {
				await handler(event, makeCtx());
			}
		};
		extensions.runtime.getCommands = () => [];
		const intervalSpy = t.mock.method(globalThis, "setInterval");
		await runStashHandlers("session_start");
		for (const handler of drivenHandlers(copyExt).session_start ?? []) {
			await handler({}, makeCtx());
		}
		assert.equal(setWidgetCalls, 0, "stash must not install a polling widget");
		assert.equal(intervalSpy.mock.callCount(), 0, "stash must not start any setInterval timer");
		intervalSpy.mock.restore();
		t.after(async () => {
			await runStashHandlers("session_shutdown");
		});
		assert.equal(branchOptions.length, 0, "stash startup must not scan session branch entries");

		const stashCmd = commandFor(stashExt.commands, "stash");
		const stashListCmd = commandFor(stashExt.commands, "stash-list");

		const standaloneLock = `${stashFile(cwdA)}.lock`;
		mkdirSync(standaloneLock, { recursive: true, mode: 0o700 });
		const save = stashCmd.handler("", makeCtx());
		const releaseLiveLock = delay(50).then(() => {
			assert.equal(editorText, "draft in project A");
			assert.equal(existsSync(stashFile(cwdA)), false);
			rmdirSync(standaloneLock);
			return null;
		});
		await Promise.all([save, releaseLiveLock]);
		assert.equal(editorText, "");
		assert.match(statuses.get("pi-stash") ?? "", /1 draft/);
		assert.equal(existsSync(`${stashFile(cwdA)}.lock`), false);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});

		for (const lockAgeMs of [11_000, 1_500]) {
			mkdirSync(standaloneLock);
			const liveSince = new Date(Date.now() - lockAgeMs);
			utimesSync(standaloneLock, liveSince, liveSince);
			editorText = "draft blocked by a slow standalone writer";
			await assert.rejects(stashCmd.handler("", makeCtx()), (error) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /close every Pi process/i);
				assert.ok(error.message.includes(`remove the empty lock directory ${standaloneLock}`));
				return true;
			});
			assert.equal(editorText, "draft blocked by a slow standalone writer");
			assert.equal(existsSync(standaloneLock), true);
			assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
				cwd: cwdA,
				drafts: ["draft in project A"],
			});
			rmdirSync(standaloneLock);
		}

		cwdState.virtualCwd = cwdB;
		await stashListCmd.handler("", makeCtx());
		assert.equal(notifications.at(-1), "No stashed drafts");
		assert.equal(statuses.get("pi-stash"), undefined);
		cwdState.virtualCwd = cwdA;
		assert.ok(emitCwdChanged !== undefined);
		emitCwdChanged();
		assert.match(
			statuses.get("pi-stash") ?? "",
			/1 draft/,
			"execution-cwd-changed event must refresh stash status without polling",
		);
		cwdState.virtualCwd = cwdB;
		await runStashHandlers("tool_execution_end", {
			toolName: "change_dir",
			toolCallId: "cd-1",
			result: {},
			isError: false,
		});
		assert.equal(
			statuses.get("pi-stash"),
			undefined,
			"change_dir tool_execution_end must refresh stash status",
		);
		cwdState.virtualCwd = cwdA;
		await runStashHandlers("before_agent_start");
		assert.match(
			statuses.get("pi-stash") ?? "",
			/1 draft/,
			"before_agent_start must refresh stash status",
		);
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
		const confirmClear = {
			...clearCtx,
			ui: {
				...clearCtx.ui,
				custom: async () => ({ action: "clear" }),
				confirm: async () => {
					cwdState.virtualCwd = cwdA;
					return true;
				},
			},
		};
		await stashListCmd.handler("", confirmClear);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdB), "utf8")), { cwd: cwdB, drafts: [] });
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});
		assert.match(statuses.get("pi-stash") ?? "", /1 draft/);
		cwdState.error = "directory owner unavailable";
		await assert.rejects(stashCmd.handler("do not save", makeCtx()), /directory owner unavailable/);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});

		const copyCmd = commandFor(copyExt.commands, "copy-message");
		branchOptions.length = 0;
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
					await new Promise((done) => {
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
								done,
							),
							"copy picker component",
						);
						copyCapturesViewport = comp.capturesViewportInput;
						done(null);
					}),
			},
		};
		await copyCmd.handler("", copyCtx);
		assert.equal(copyCapturesViewport, true);
		assert.deepEqual(branchOptions, [{ images: "defer" }]);

		// Unsubscribing on session_shutdown must detach the execution-cwd-changed listener.
		delete cwdState.error;
		cwdState.virtualCwd = cwdA;
		await runStashHandlers("session_shutdown");
		assert.equal(statuses.get("pi-stash"), undefined);
		emitCwdChanged();
		assert.equal(
			statuses.get("pi-stash"),
			undefined,
			"execution-cwd-changed after session_shutdown must not update status",
		);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});
