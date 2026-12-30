import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { getInitialSystemMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type AgentSession,
	type ExtensionAPI,
	type SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import type { OverlayCustomFactory } from "../../extensions/ctx-info/overlay.ts";
import {
	isPreviewSectionsRequest,
	PREVIEW_SECTIONS_EVENT,
} from "../../extensions/system-prompt-preview.ts";
import { commandFor, jsonField, jsonString, requireRecord } from "./test-harness.test-support.ts";

export const KIT_ROOT: string = resolve(import.meta.dirname, "../..");

export const preparedPrompt: {
	readonly messageType: "user";
	readonly prompt: "Check the prepared prompt";
	readonly images: readonly [];
} = {
	messageType: "user",
	prompt: "Check the prepared prompt",
	images: [],
};

export type FoldedWorkspace = {
	cwd: string;
	cleanup: () => void;
};

/** Creates an isolated temp directory, sets PI_CODING_AGENT_DIR for the test, and cleans up via t.after. */
export function useFoldedWorkspace(t: TestContext): string {
	const workspace = createFoldedWorkspace();
	t.after(() => {
		workspace.cleanup();
	});
	return workspace.cwd;
}

/** Creates an isolated temp directory and binds PI_CODING_AGENT_DIR until cleanup(). */
export function createFoldedWorkspace(): FoldedWorkspace {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-folded-"));
	const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
	process.env["PI_CODING_AGENT_DIR"] = cwd;
	let cleaned = false;
	return {
		cwd,
		cleanup: () => {
			if (cleaned) {
				return;
			}
			cleaned = true;
			if (previousAgentDir === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
			}
			rmSync(cwd, { recursive: true, force: true });
		},
	};
}

export function posthorseFixture(pi: ExtensionAPI): void {
	pi.events.on(PREVIEW_SECTIONS_EVENT, (request) => {
		if (isPreviewSectionsRequest(request)) {
			const { sections } = request;
			sections["posthorse"] = "Idle guidance preview";
		}
	});
	pi.on("context_with_system", (event) => {
		const head = getInitialSystemMessage(event.messages);
		if (head !== undefined) {
			head.sections = {
				...head.sections,
				posthorse: "<posthorse>\nPrepared guidance with a different length\n</posthorse>",
			};
		}
	});
}

export async function makeSession(
	cwd: string,
	journal: SessionManager,
	extensions: string[],
	fixtures: ((pi: ExtensionAPI) => void)[] = [],
): Promise<{ session: AgentSession; loader: DefaultResourceLoader }> {
	const settingsManager = SettingsManager.inMemory({
		defaultTools: ["read", "codemode", "ask_question", "calculator"],
	});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [
			...extensions.map((name) => join(process.cwd(), `extensions/${name}.ts`)),
			"builtin:codemode",
		],
		extensionFactories: [
			{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
			posthorseFixture,
			...fixtures,
		],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		resourceLoader: loader,
		sessionManager: journal,
		settingsManager,
	});
	return { session, loader };
}

export function runPrint(
	cwd: string,
	agentDir: string,
	args: string[],
	command: string,
): SpawnSyncReturns<string> {
	const host = fileURLToPath(new URL("..", import.meta.resolve("@earendil-works/pi-coding-agent")));
	const manifest = requireRecord(
		JSON.parse(readFileSync(join(host, "package.json"), "utf8")),
		"Pi package",
	);
	const cli = jsonString(jsonField(manifest, "bin", "Pi package bin")["pi"], "Pi package bin.pi");
	return spawnSync(
		process.execPath,
		[
			resolve(host, cli),
			"--offline",
			"--no-session",
			"--no-approve",
			"--no-skills",
			"--no-context-files",
			"--no-prompt-templates",
			"--provider",
			"openai",
			"--model",
			"gpt-6-astra",
			"--api-key",
			"fixture-only",
			...args,
			"-p",
			command,
		],
		{
			cwd,
			env: { PATH: process.env["PATH"], HOME: cwd, PI_CODING_AGENT_DIR: agentDir },
			encoding: "utf8",
			timeout: 15_000,
		},
	);
}

export function removedCwd(pi: ExtensionAPI): void {
	pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
		const record = requireRecord(request, "cwd request");
		record["result"] = {
			error: "Working directory unavailable",
		};
	});
}

export type BlockingPromptRecorder = {
	events: unknown[];
	observe: (pi: ExtensionAPI) => void;
	started: (summary: string, handoff: boolean) => string;
	ended: (id: string) => void;
};

export function recordBlockingPrompts(): BlockingPromptRecorder {
	const events: unknown[] = [];
	return {
		events,
		observe: (pi: ExtensionAPI) => {
			pi.events.on("pi-fitch-kit:blocking-prompt", (event) => {
				events.push(event);
			});
		},
		started(summary: string, handoff: boolean): string {
			const id = jsonString(requireRecord(events[0], "blocking prompt")["id"], "prompt ID");
			assert.notEqual(id, "");
			assert.deepEqual(events, [{ active: true, id, summary, handoff }]);
			return id;
		},
		ended(id: string): void {
			assert.deepEqual(events.slice(1), [{ active: false, id }]);
			events.length = 0;
		},
	};
}

export async function readOverlay(
	loader: DefaultResourceLoader,
	session: AgentSession,
	overrides: object = {},
): Promise<string> {
	const extension = loader.getExtensions().extensions.find(({ commands }) => commands.has("ctx"));
	assert.ok(extension);
	const ctx = session.extensionRunner.createCommandContext();
	let screen = "";
	const overlayContext = {
		...ctx,
		...overrides,
		mode: "tui",
		hasUI: true,
		ui: {
			...ctx.ui,
			custom: async (factory: OverlayCustomFactory) => {
				const theme = {
					fg: (_name: unknown, text: string) => text,
					bg: (_name: unknown, text: string) => text,
					bold: (text: string) => text,
				};
				const overlay = factory(
					{
						requestRender() {
							return;
						},
						terminal: { rows: 100 },
					},
					theme,
					{ getKeys: () => [], matches: () => false },
					() => {
						return;
					},
				);
				overlay.handleInput?.("e");
				screen = stripTerminalSequences(overlay.render(100).join("\n"));
				return null;
			},
		},
	};
	await commandFor(extension.commands, "ctx").handler("", overlayContext);
	return screen;
}

export type MemoryTerminalDevice = {
	terminal: Terminal;
	send: (data: string) => void;
	resize: (nextColumns: number) => void;
	output: () => string;
	clear: () => void;
};

// Native Pi owns dispatch, focus, and mouse hit testing; only terminal I/O is in memory.
export function memoryTerminal(): MemoryTerminalDevice {
	let input: ((data: string) => void) | undefined;
	let resize: (() => void) | undefined;
	let columns = 80;
	let output = "";
	const terminal: Terminal = {
		get columns() {
			return columns;
		},
		rows: 24,
		kittyProtocolActive: false,
		start(onInput, onResize) {
			input = onInput;
			resize = onResize;
		},
		stop() {
			input = undefined;
			resize = undefined;
		},
		async drainInput() {
			return;
		},
		write(data) {
			output += data;
		},
		moveBy() {
			return;
		},
		hideCursor() {
			return;
		},
		showCursor() {
			return;
		},
		clearLine() {
			return;
		},
		clearFromCursor() {
			return;
		},
		clearScreen() {
			return;
		},
		setTitle() {
			return;
		},
		setProgress() {
			return;
		},
		setProgramStatus() {
			return;
		},
	};
	return {
		terminal,
		send(data: string) {
			assert.ok(input, "Pi started terminal input");
			input(data);
		},
		resize(nextColumns: number) {
			assert.ok(resize, "Pi started terminal resize");
			columns = nextColumns;
			resize();
		},
		output: () => stripTerminalSequences(output),
		clear() {
			output = "";
		},
	};
}

export async function stopInteractive(mode: { stop: () => void | Promise<void> }): Promise<void> {
	await mode.stop();
}
