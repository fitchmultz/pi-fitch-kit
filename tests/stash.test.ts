import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { hash } from "node:crypto";
import { on, once } from "node:events";
import fs, {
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
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	DefaultResourceLoader,
	initTheme,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { EXECUTION_CWD_CHANGED_EVENT } from "../extensions/execution-cwd.ts";

import type { DeferredImageOptions } from "../extensions/session-entries.ts";
import {
	commandFor,
	drivenHandlers,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";
import { copyKeys } from "./support/copy-message-harness.test-support.ts";
import { stashHarness } from "./support/stash-harness.test-support.ts";

const root = resolve(import.meta.dirname, "..");
initTheme("dark", false);

await test(
	"stash serializes independent writers without losing drafts",
	{ timeout: 30_000 },
	async (t) => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-stash-writers-"));
		const children = Array.from({ length: 4 }, () =>
			fork(join(import.meta.dirname, "support/stash-process-fixture.test-support.ts"), [], {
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
			assert.equal(stored["cwd"], cwd);
			assert.ok(Array.isArray(stored["drafts"]));
			assert.equal(new Set(stored["drafts"]).size, stored["drafts"].length);
			assert.ok(
				stored["drafts"].every(
					(draft: unknown) => typeof draft === "string" && drafts.includes(draft),
				),
			);
			assert.equal(stored["drafts"].length, drafts.length, `round ${round}`);
			savedCount += stored["drafts"].length;
		}
		t.diagnostic(`${savedCount} of 16 drafts saved across 4 processes × 4 rounds`);
		assert.equal(savedCount, 16);
	},
);

await test("stash atomically saves by virtual cwd, updates its footer, avoids branch scans on startup, and wires TUI mouse", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-"));
	const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
	const agentDir = join(temp, "agent");
	const cwdA = join(temp, "project-a");
	const cwdB = join(temp, "project-b");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwdA, { recursive: true });
	mkdirSync(cwdB, { recursive: true });
	process.env["PI_CODING_AGENT_DIR"] = agentDir;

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
						tui: {
							requestRender: () => void;
							mode: "fullscreen";
							terminal: { rows: number; columns: number };
						},
						theme: { fg: (_c: string, t: string) => string; bold: (t: string) => string },
						kb: typeof copyKeys,
						done: (value: unknown) => void,
					) => Record<string, unknown>,
					options?: { blocked?: { kind?: string; message?: string } },
				) =>
					await new Promise((done) => {
						const blocked = options?.blocked;
						assert.ok(blocked);
						assert.equal(blocked.kind, "question");
						assert.match(blocked.message ?? "", /stashed draft/);
						const comp = factory(
							{
								requestRender: () => {
									return;
								},
								mode: "fullscreen",
								terminal: { rows: 24, columns: 80 },
							},
							{
								fg: (_c: string, text: string) => text,
								bold: (text: string) => text,
							},
							copyKeys,
							done,
						);
						capturedPicker = comp;
						const renderFn = comp["render"];
						const mouseFn = comp["handleMouse"];
						assert.equal(comp["capturesViewportInput"], true);
						assert.equal(typeof renderFn, "function");
						assert.equal(typeof mouseFn, "function");
						if (typeof renderFn === "function" && typeof mouseFn === "function") {
							const lines: unknown = Reflect.apply(renderFn, comp, [80]);
							assert.ok(Array.isArray(lines));
							assert.ok(
								lines.some((line) => String(line).includes("Stashed Drafts (2)")),
								"expected picker title",
							);
							assert.ok(
								lines.some((line) => String(line).includes("project-b")),
								"expected picker scope subtitle",
							);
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
		for (const handler of drivenHandlers(copyExt)["session_start"] ?? []) {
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
		const originalMkdir = fs.promises.mkdir;
		const mkdirDesc = Object.getOwnPropertyDescriptor(fs.promises, "mkdir");
		assert.ok(mkdirDesc);
		let markLockAttempted: (() => void) | undefined;
		const lockAttempted = new Promise<void>((settle) => {
			markLockAttempted = settle;
		});
		Object.defineProperty(fs.promises, "mkdir", {
			configurable: true,
			enumerable: mkdirDesc.enumerable ?? true,
			writable: true,
			value: async (
				path: string,
				options?: { recursive?: boolean; mode?: number },
			): Promise<unknown> => {
				try {
					return await Reflect.apply(originalMkdir, fs.promises, [path, options]);
				} catch (error) {
					if (path === standaloneLock && options?.recursive !== true) {
						markLockAttempted?.();
					}
					throw error;
				}
			},
		});
		syncBuiltinESMExports();
		try {
			const save = stashCmd.handler("", makeCtx());
			await lockAttempted;
			assert.equal(editorText, "draft in project A");
			assert.equal(existsSync(stashFile(cwdA)), false);
			rmdirSync(standaloneLock);
			await save;
		} finally {
			Object.defineProperty(fs.promises, "mkdir", mkdirDesc);
			syncBuiltinESMExports();
		}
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
		assert.equal(notifications.at(-1), "No stashed drafts in project-b");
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
						tui: {
							requestRender: () => void;
							mode: "fullscreen";
							terminal: { rows: number; columns: number };
						},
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
									terminal: { rows: 24, columns: 80 },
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
						copyCapturesViewport = comp["capturesViewportInput"];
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
			delete process.env["PI_CODING_AGENT_DIR"];
		} else {
			process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("stash falls back to default shortcuts and warns once on corrupt pi-stash.json at factory load", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-corrupt-"));
	const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
	const agentDir = join(temp, "agent");
	const cwd = join(temp, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	try {
		writeFileSync(join(agentDir, "pi-stash.json"), "{broken");
		const { resolveShortcuts } = await import("../extensions/stash.ts");
		assert.throws(() => resolveShortcuts(agentDir), /Failed to parse/);

		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [join(root, "extensions/stash.ts")],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		assert.deepEqual(loaded.errors, []);
		const stashExt = soleExtension(loaded);
		assert.deepEqual([...stashExt.shortcuts.keys()].sort(), ["ctrl+shift+r", "ctrl+shift+s"]);

		const notifications: Array<{ message: string; level: string | undefined }> = [];
		const manager = SessionManager.inMemory(cwd);
		const ctx = {
			cwd,
			hasUI: true,
			mode: "tui",
			sessionManager: manager,
			ui: {
				theme: { fg: (_c: string, text: string) => text, bold: (text: string) => text },
				getEditorText: () => "",
				setEditorText: () => undefined,
				pasteToEditor: () => undefined,
				setStatus: () => undefined,
				notify: (message: string, level?: string) => {
					notifications.push({ message, level });
				},
				confirm: async () => true,
			},
		};
		for (const handler of drivenHandlers(stashExt)["session_start"] ?? []) {
			await handler({}, ctx);
		}
		assert.equal(notifications.length, 1);
		const warning = notifications[0];
		assert.ok(warning !== undefined);
		assert.equal(warning.level, "warning");
		assert.match(warning.message, /pi-stash\.json.*default stash shortcuts/);

		for (const handler of drivenHandlers(stashExt)["session_start"] ?? []) {
			await handler({}, ctx);
		}
		assert.equal(notifications.length, 1, "corrupt config warning should fire once");

		await commandFor(stashExt.commands, "stash").handler("saved despite bad config", ctx);
		assert.equal(notifications.at(-1)?.level, "info");
		assert.match(notifications.at(-1)?.message ?? "", /Stashed 1 draft/);
		for (const handler of drivenHandlers(stashExt)["session_shutdown"] ?? []) {
			await handler({}, ctx);
		}
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env["PI_CODING_AGENT_DIR"];
		} else {
			process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("stash trims shortcuts, uses ctx.agentDir, catches AbortError, rejects corrupt stash JSON, and guards RPC error recovery", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-compat-"));
	const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
	const globalAgentDir = join(temp, "global-agent");
	const sessionAgentDir = join(temp, "session-agent");
	const cwd = join(temp, "project");
	mkdirSync(globalAgentDir, { recursive: true });
	mkdirSync(sessionAgentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env["PI_CODING_AGENT_DIR"] = globalAgentDir;
	try {
		writeFileSync(
			join(globalAgentDir, "pi-stash.json"),
			JSON.stringify({ shortcuts: { stash: " ctrl+s ", restore: " ctrl+r " } }),
		);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: globalAgentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [join(root, "extensions/stash.ts")],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		assert.deepEqual(loaded.errors, []);
		const stashExt = soleExtension(loaded);
		assert.deepEqual([...stashExt.shortcuts.keys()].sort(), ["ctrl+r", "ctrl+s"]);

		const notifications: Array<{ message: string; level: string | undefined }> = [];
		let editorText = "";
		let setEditorCalls = 0;
		const manager = SessionManager.inMemory(cwd);
		const makeCtx = (mode: "tui" | "rpc", customImpl?: () => Promise<unknown>) => ({
			cwd,
			agentDir: sessionAgentDir,
			hasUI: true,
			mode,
			sessionManager: manager,
			ui: {
				theme: { fg: (_c: string, text: string) => text, bold: (text: string) => text },
				getEditorText: () => editorText,
				setEditorText: (text: string) => {
					setEditorCalls += 1;
					editorText = text;
				},
				pasteToEditor: (text: string) => {
					editorText += text;
				},
				setStatus: () => undefined,
				notify: (message: string, level?: string) => {
					notifications.push({ message, level });
				},
				confirm: async () => {
					throw Object.assign(new Error("confirm aborted"), { name: "AbortError" });
				},
				custom:
					customImpl ??
					(async () => {
						throw Object.assign(new Error("picker aborted"), { name: "AbortError" });
					}),
			},
		});
		const stashCmd = commandFor(stashExt.commands, "stash");
		const stashListCmd = commandFor(stashExt.commands, "stash-list");
		const sessionFile = join(
			sessionAgentDir,
			"pi-stash",
			`${hash("sha256", cwd, "hex").slice(0, 16)}.json`,
		);
		const globalFile = join(
			globalAgentDir,
			"pi-stash",
			`${hash("sha256", cwd, "hex").slice(0, 16)}.json`,
		);

		for (const handler of drivenHandlers(stashExt)["session_start"] ?? []) {
			await handler({}, makeCtx("tui"));
		}
		notifications.length = 0;
		editorText = "unsent rpc editor";
		await stashCmd.handler("", makeCtx("rpc"));
		assert.equal(notifications.at(-1)?.level, "warning");
		assert.match(
			notifications.at(-1)?.message ?? "",
			/RPC mode cannot read the editor.*\/stash <text>/,
		);
		assert.equal(editorText, "unsent rpc editor");
		await stashCmd.handler("scoped draft", makeCtx("tui"));
		assert.equal(existsSync(sessionFile), true);
		assert.equal(existsSync(globalFile), false);

		await stashListCmd.handler("", makeCtx("tui"));
		await stashListCmd.handler(
			"",
			makeCtx("tui", async () => ({ action: "clear" })),
		);
		assert.deepEqual(JSON.parse(readFileSync(sessionFile, "utf8")), {
			cwd,
			drafts: ["scoped draft"],
		});

		writeFileSync(sessionFile, "{corrupt");
		await assert.rejects(stashListCmd.handler("", makeCtx("tui")), (error) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(sessionFile));
			return true;
		});
		editorText = "";
		setEditorCalls = 0;
		await assert.rejects(stashCmd.handler("rpc draft", makeCtx("rpc")), (error) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(sessionFile));
			return true;
		});
		assert.equal(setEditorCalls, 0, "RPC failed /stash <text> must not overwrite client editor");

		for (const handler of drivenHandlers(stashExt)["session_shutdown"] ?? []) {
			await handler({}, makeCtx("tui"));
		}
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env["PI_CODING_AGENT_DIR"];
		} else {
			process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("stash restore is crash-safe across delivery, save, rollback, missing draft, and RPC durability", async (t) => {
	let editorText = "existing unsent text";
	let failDeliver = false;
	let failRollback = false;
	let setCalls = 0;
	const pasteInputs: string[] = [];
	const {
		cwd,
		file,
		stashExt,
		stashCmd,
		stashListCmd,
		notices,
		makeCtx: makeHarnessCtx,
	} = await stashHarness(t, {
		prefix: "pi-kit-stash-restore-",
		ui: {
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				setCalls += 1;
				if (failDeliver && text.includes("keep me")) {
					throw new Error("editor delivery failed");
				}
				if (failRollback && text === "existing unsent text") {
					throw new Error("rollback failed");
				}
				editorText = text;
			},
			pasteToEditor: (text: string) => {
				pasteInputs.push(text);
				if (failDeliver) {
					throw new Error("editor delivery failed");
				}
				editorText += text;
			},
		},
	});
	const makeCtx = (mode: "tui" | "rpc", onConfirm?: () => Promise<boolean>) =>
		makeHarnessCtx({
			mode,
			ui: { confirm: onConfirm ?? (async () => true) },
		});
	const makePickerCtx = (onPick: () => Promise<unknown>) => {
		const ctx = makeCtx("tui");
		return { ...ctx, ui: { ...ctx.ui, custom: onPick } };
	};
	const defaultPick = async () => ({ action: "restore", index: 0 });

	await stashCmd.handler("keep me", makeCtx("tui"));

	// 1. Editor-delivery failure leaves stash intact and surfaces the error.
	failDeliver = true;
	await assert.rejects(
		stashListCmd.handler("", makePickerCtx(defaultPick)),
		/editor delivery failed/,
	);
	failDeliver = false;
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });
	assert.equal(editorText, "existing unsent text");
	assert.equal(pasteInputs.at(-1), "keep me");

	// 2. Save failure rolls back TUI editor text and retains the durable stash copy.
	const origRenameSync = fs.renameSync;
	const renameDesc = Object.getOwnPropertyDescriptor(fs, "renameSync");
	assert.ok(renameDesc);
	const setFailRename = (fail: boolean) => {
		Object.defineProperty(fs, "renameSync", {
			configurable: true,
			enumerable: renameDesc.enumerable ?? true,
			writable: true,
			value: (from: string, to: string): void => {
				if (fail && to === file) {
					throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
				}
				origRenameSync(from, to);
			},
		});
		syncBuiltinESMExports();
	};
	t.after(() => {
		Object.defineProperty(fs, "renameSync", renameDesc);
		syncBuiltinESMExports();
	});
	setFailRename(true);
	await assert.rejects(stashListCmd.handler("", makePickerCtx(defaultPick)), /ENOSPC/);
	assert.equal(editorText, "existing unsent text");
	assert.equal(pasteInputs.at(-1), "keep me");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });

	// 3. Save failure plus rollback failure keeps editor draft, retains stash copy, and warns.
	failRollback = true;
	notices.length = 0;
	await assert.rejects(stashListCmd.handler("", makePickerCtx(defaultPick)), /ENOSPC/);
	failRollback = false;
	setFailRename(false);
	assert.equal(editorText, "existing unsent textkeep me");
	assert.equal(pasteInputs.at(-1), "keep me");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });
	assert.match(notices.at(-1)?.message ?? "", /kept in stash/);
	assert.equal(notices.at(-1)?.level, "warning");

	// 4. RPC restore keeps the durable stash copy because RPC delivery is unacknowledged.
	const restoreShortcut = stashExt.shortcuts.get("ctrl+shift+r");
	assert.ok(restoreShortcut);
	editorText = "";
	notices.length = 0;
	await restoreShortcut.handler(makeCtx("rpc"));
	assert.equal(editorText, "keep me");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });
	assert.match(notices.at(-1)?.message ?? "", /kept it in stash.*unacknowledged/i);

	// 5. Missing draft before delivery (TUI and RPC) does not mutate editor or report success.
	setCalls = 0;
	pasteInputs.length = 0;
	notices.length = 0;
	await stashListCmd.handler(
		"",
		makePickerCtx(async () => {
			writeFileSync(file, JSON.stringify({ cwd, drafts: [] }));
			return { action: "restore", index: 0 };
		}),
	);
	assert.equal(setCalls, 0);
	assert.equal(pasteInputs.length, 0);
	assert.equal(notices.at(-1)?.message, "Draft is no longer in stash");
	assert.equal(notices.at(-1)?.level, "warning");

	await stashCmd.handler("rpc race", makeCtx("tui"));
	setCalls = 0;
	notices.length = 0;
	await restoreShortcut.handler(
		makeCtx("rpc", async () => {
			writeFileSync(file, JSON.stringify({ cwd, drafts: [] }));
			return true;
		}),
	);
	assert.equal(setCalls, 0);
	assert.equal(notices.at(-1)?.message, "Draft is no longer in stash");
	assert.equal(notices.at(-1)?.level, "warning");
});

await test("stash reports the dropped oldest draft when capacity is reached", async (t) => {
	const { file, notices, stashCmd, makeCtx } = await stashHarness(t, {
		prefix: "pi-kit-stash-capacity-",
	});
	for (let index = 1; index <= 10; index++) {
		await stashCmd.handler(`draft ${index}`, makeCtx());
	}
	notices.length = 0;
	await stashCmd.handler("draft 11", makeCtx());
	assert.equal(
		notices.at(-1)?.message,
		"Stash full (10 drafts); stashed: draft 11; dropped oldest: draft 1",
	);
	assert.equal(notices.at(-1)?.level, "info");
	const stored = requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash");
	assert.deepEqual(stored["drafts"], [
		"draft 11",
		"draft 10",
		"draft 9",
		"draft 8",
		"draft 7",
		"draft 6",
		"draft 5",
		"draft 4",
		"draft 3",
		"draft 2",
	]);
});
