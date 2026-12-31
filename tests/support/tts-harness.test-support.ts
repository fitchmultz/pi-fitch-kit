import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
	type Extension,
	type ExtensionContext,
	initTheme,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import tts from "../../extensions/tts.ts";
import { ttsConfigFile } from "../../extensions/tts-config.ts";
import { playWavBuffer } from "../../extensions/tts-player.ts";
import type { PocketMuxIO } from "../../extensions/tts-pocketmux.ts";
import { createWavHeader } from "../../extensions/tts-speech.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./test-harness.test-support.ts";

export function temp(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "kit-tts-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const sample = fauxProvider({}).getModel();
export const google = {
	...sample,
	provider: "google",
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com",
};
export const root = "https://gateway.ai.cloudflare.com/v1/account/gateway";
export const gateway = { ...sample, provider: "cloudflare-ai-gateway", baseUrl: `${root}/compat` };
export const viaGoogle = {
	...google,
	api: "google-interactions",
	baseUrl: `${root}/google-ai-studio/`,
};

export function audioPart(
	mimeType: string,
	data: Buffer,
): { inlineData: { mimeType: string; data: string } } {
	return { inlineData: { mimeType, data: data.toString("base64") } };
}

export function audioEvent(...parts: unknown[]): string {
	return `data: ${JSON.stringify({ candidates: [{ content: { parts } }] })}\n\n`;
}

export function audioResponse(mimeType: string, data: Buffer): Response {
	return new Response(audioEvent({ text: "metadata" }, audioPart(mimeType, data)));
}

export const samples = Buffer.from([1, 2, 3, 4]);
export const sampleWav = Buffer.concat([
	createWavHeader({ sampleRate: 24000, channels: 1 }, samples.length),
	samples,
]);

export function replaceEnv(t: TestContext, key: string, value: string): void {
	const old = process.env[key];
	process.env[key] = value;
	t.after(() => {
		if (old === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = old;
		}
	});
}

export function overridePlatform(t: TestContext, platform: NodeJS.Platform): void {
	const original = Object.getOwnPropertyDescriptor(process, "platform");
	assert.ok(original !== undefined);
	Object.defineProperty(process, "platform", {
		configurable: true,
		enumerable: original.enumerable ?? true,
		writable: false,
		value: platform,
	});
	t.after(() => {
		Object.defineProperty(process, "platform", original);
	});
}

export function interceptFsSync(
	t: TestContext,
	method: "readFileSync" | "statSync",
	onCall: (path: unknown) => void,
): void {
	const original = method === "readFileSync" ? fs.readFileSync : fs.statSync;
	const descriptor = Object.getOwnPropertyDescriptor(fs, method);
	assert.ok(descriptor !== undefined);
	Object.defineProperty(fs, method, {
		configurable: true,
		enumerable: descriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			onCall(path);
			const result: unknown = Reflect.apply(original, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	t.after(() => {
		Object.defineProperty(fs, method, descriptor);
		syncBuiltinESMExports();
	});
}

export type TtsFixture = {
	dir: string;
	extension: Extension;
	ctx: ExtensionContext;
	manager: SessionManager;
	notices: Array<{ message: string; level: string | undefined }>;
	statuses: Array<string | undefined>;
	run: (args: string) => Promise<void>;
	emit: (name: string, event?: unknown, context?: ExtensionContext) => Promise<unknown>;
	command: ReturnType<typeof commandFor>;
};

export async function fixture(
	t: TestContext,
	settings?: string,
	io?: PocketMuxIO,
): Promise<TtsFixture> {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	replaceEnv(t, "TMUX", io === undefined ? "" : "fixture,1,0");
	replaceEnv(t, "TMUX_PANE", "%42");
	const dir = temp(t);
	replaceEnv(t, "PI_CODING_AGENT_DIR", dir);
	if (settings !== undefined) {
		writeFileSync(ttsConfigFile(dir), settings);
	}
	const loaded = await loadFactory(dir, (pi) => tts(pi, io));
	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	const command = commandFor(extension.commands, "tts");
	const manager = SessionManager.inMemory(dir);
	loaded.runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const base = await offlineToolContext(dir, "fixture", manager);
	base.modelRegistry.getAll = () => [google];
	base.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "fixture" });
	const notices: TtsFixture["notices"] = [];
	const statuses: TtsFixture["statuses"] = [];
	const ctx: ExtensionContext = {
		...base,
		mode: "rpc",
		hasUI: true,
		ui: {
			...base.ui,
			notify: (message, level) => {
				notices.push({ message, level });
			},
			setStatus: (key, value) => {
				assert.equal(key, "tts");
				statuses.push(value === undefined ? undefined : stripTerminalSequences(value));
			},
		},
	};
	const emit = (name: string, event: unknown = {}, context = ctx) =>
		handlerFor(handlers, name)(event, context);
	cleanup.defer(async () => {
		await emit("session_shutdown");
	});
	await emit("session_start");
	const run = (args: string) => command.handler(args, ctx);
	return { dir, extension, ctx, manager, notices, statuses, run, emit, command };
}

initTheme("dark", false);

export const local = "/dev/ttys001\tattached\tghostty\t99";
export const remote = "/dev/ttys002\tattached\txterm.js-256color\t100";

export type TmuxFixtureIO = {
	frames: string[];
	queries: string[][];
	output: string;
	query: (args: string[]) => Promise<string>;
	write: (frame: string) => Promise<void>;
};

export function tmuxIO(): TmuxFixtureIO {
	const frames: string[] = [];
	const queries: string[][] = [];
	return {
		frames,
		queries,
		output: `\t\n${local}\n${remote}\n`,
		async query(args) {
			queries.push(args);
			return this.output;
		},
		async write(frame) {
			frames.push(frame);
		},
	};
}

export function pendingResponse(init: RequestInit): Promise<Response> {
	return new Promise<Response>((_resolve, reject) => {
		init.signal?.addEventListener(
			"abort",
			() => {
				reject(new Error("cancelled"));
			},
			{ once: true },
		);
	});
}

export function requestBody(init?: RequestInit): string {
	assert.ok(typeof init?.body === "string");
	return init.body;
}

export function installPlayer(t: TestContext, dir: string, name: string, script: string): void {
	writeFileSync(join(dir, name), `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
	replaceEnv(t, "PATH", dir);
}

export function installLongRunningPlayer(
	t: TestContext,
	dir: string,
): { marker: string; stopped: string } {
	const marker = join(dir, "playing");
	const stopped = join(dir, "stopped");
	installPlayer(
		t,
		dir,
		"mpv",
		`const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.writeFileSync(${JSON.stringify(stopped)}, "stopped");
  process.exit(0);
});
process.stdin.on("data", (chunk) => fs.appendFileSync(${JSON.stringify(marker)}, chunk));
setTimeout(() => process.exit(1), 20_000);
setInterval(() => {}, 1000);`,
	);
	return { marker, stopped };
}

export type TermuxMode =
	| "normal"
	| "stop-ok"
	| "stop-hang"
	| "info-hang"
	| "poll-hang"
	| "group-kill"
	| "slow-info-stop-ok";

export type TermuxRun = {
	playback: Promise<void>;
	stoppedFile: string;
	cleanupStartedFile: string;
	helperPidFile: string;
	helperFiredFile: string;
};

/** Runs one isolated Termux playback scenario with deterministic poll synchronization and bounded child cleanup. */
export async function runTermuxSubcase(
	t: TestContext,
	mode: TermuxMode,
	abortAfterFirstPoll: boolean,
): Promise<TermuxRun> {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const dir = temp(t);
	const stateFile = join(dir, "state.json");
	const stoppedFile = join(dir, "stopped");
	const startedFile = join(dir, "started");
	const cleanupStartedFile = join(dir, "cleanup-started");
	const helperPidFile = join(dir, "helper.pid");
	const helperFiredFile = join(dir, "helper-fired");
	installPlayer(
		t,
		dir,
		"termux-media-player",
		`const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const mode = ${JSON.stringify(mode)};
const stateFile = ${JSON.stringify(stateFile)};
const stoppedFile = ${JSON.stringify(stoppedFile)};
const startedFile = ${JSON.stringify(startedFile)};
const cleanupStartedFile = ${JSON.stringify(cleanupStartedFile)};
const helperPidFile = ${JSON.stringify(helperPidFile)};
const helperFiredFile = ${JSON.stringify(helperFiredFile)};
setTimeout(() => process.exit(1), 20_000);
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  fs.writeFileSync(stateFile, JSON.stringify({ track, polls: 0 }));
  fs.writeFileSync(startedFile, track);
  process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
  process.exit(0);
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.polls += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (mode === "normal" && state.polls >= 2) {
    process.stdout.write("No track playing\\n");
    process.exit(0);
  }
  if (mode === "poll-hang" && state.polls === 1) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "info-hang" && state.polls >= 2) {
    fs.writeFileSync(cleanupStartedFile, "info");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "slow-info-stop-ok" && state.polls >= 2) {
    setTimeout(() => {
      process.stdout.write("Track: " + state.track + "\\n");
      process.exit(0);
    }, 1600);
    return;
  }
  process.stdout.write("Track: " + state.track + "\\n");
  fs.writeFileSync(startedFile, "polled:" + state.polls);
  process.exit(0);
}
if (cmd === "stop") {
  if (mode === "group-kill") {
    const helper = spawn(
      process.execPath,
      [
        "-e",
        "const fs = require('node:fs'); process.on('SIGTERM', () => {}); setTimeout(() => fs.writeFileSync(" +
          JSON.stringify(helperFiredFile) +
          ", 'fired'), 3000);",
      ],
      { stdio: "ignore" },
    );
    fs.writeFileSync(helperPidFile, String(helper.pid));
    fs.writeFileSync(cleanupStartedFile, "stop");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "stop-hang") {
    fs.writeFileSync(cleanupStartedFile, "stop");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "slow-info-stop-ok") {
    setTimeout(() => {
      fs.writeFileSync(stoppedFile, "stopped");
      process.exit(0);
    }, 800);
    return;
  }
  fs.writeFileSync(stoppedFile, "stopped");
  process.exit(0);
}`,
	);
	const controller = new AbortController();
	const playback = playWavBuffer(sampleWav, 1, controller.signal);
	const settled = Promise.allSettled([playback]);
	cleanup.defer(async () => {
		controller.abort();
		await settled;
		if (existsSync(helperPidFile)) {
			const pid = Number(readFileSync(helperPidFile, "utf8"));
			if (Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}
	});
	if (abortAfterFirstPoll) {
		await t.waitFor(
			() =>
				assert.ok(
					existsSync(startedFile) && readFileSync(startedFile, "utf8").startsWith("polled:"),
				),
			{ timeout: 5_000 },
		);
		controller.abort();
	}
	return { playback, stoppedFile, cleanupStartedFile, helperPidFile, helperFiredFile };
}
