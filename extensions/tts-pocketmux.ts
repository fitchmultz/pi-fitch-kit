import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { errnoCode } from "./errno.ts";
import { isPrebuiltTtsVoice, PREBUILT_TTS_VOICES } from "./tts-core.ts";

const POCKETMUX_MAX_PLAY_INDEX = 50;

export type PocketMuxAction =
	| { action: "play"; index: number }
	| { action: "stop" }
	| { action: "auto"; enabled: boolean | "toggle" }
	| { action: "config"; voice: string }
	| { action: "config"; rate: number };

export interface PocketMuxIO {
	isTTY?: boolean;
	query: (args: string[]) => Promise<string>;
	write: (frame: string) => Promise<void>;
}

const NO_ACTIVE_CLIENT = "Could not identify the active tmux client";
export const POCKETMUX_LOOKUP_FAILED = "PocketMux tmux lookup failed";

function pocketMuxQuerySuffix(cause: unknown): string {
	if (!(cause instanceof Error)) {
		return "";
	}
	if (
		"killed" in cause &&
		cause.killed === true &&
		"signal" in cause &&
		typeof cause.signal === "string"
	) {
		return ": timed out";
	}
	const code = errnoCode(cause);
	if (code !== undefined) {
		return `: ${code}`;
	}
	if ("code" in cause && typeof cause.code === "number") {
		return `: exit code ${cause.code}`;
	}
	return "";
}

const run = promisify(execFile);
const terminal: PocketMuxIO = {
	async query(args) {
		const { stdout } = await run("tmux", args, { timeout: 1500, killSignal: "SIGKILL" });
		return stdout;
	},
	write(frame) {
		return new Promise<void>((resolve, reject) => {
			// Node emits 'error' after calling the write callback on failure.
			process.stdout.once("error", reject);
			try {
				process.stdout.write(frame, (error) => {
					if (error) {
						reject(error);
						return;
					}
					process.stdout.off("error", reject);
					resolve();
				});
			} catch (error) {
				process.stdout.off("error", reject);
				reject(error);
			}
		});
	},
};

interface Client {
	tty: string;
	term: string;
	activity: number;
}

function parseClient(row: string): Client | undefined {
	const [tty = "", flags = "", term = "", timestamp] = row.split("\t");
	if (tty === "" || /control-mode|no-output/.test(flags)) {
		return undefined;
	}
	return { tty, term, activity: Number(timestamp) };
}

function activeClient(rows: string[], hook: string): Client | undefined {
	let latest: Client | undefined;
	for (const row of rows) {
		const client = parseClient(row);
		if (client === undefined) {
			continue;
		}
		if (client.tty === hook) {
			return client;
		}
		// tmux sort direction varies. The last row wins if activity times tie.
		if (
			Number.isFinite(client.activity) &&
			(latest === undefined || client.activity >= latest.activity)
		) {
			latest = client;
		}
	}
	return latest;
}

export function pocketMuxTty(output: string): string | undefined {
	const [options = "", ...rows] = output.split(/\r?\n/);
	const [hook = "", ttys = ""] = options.split("\t");
	const active = activeClient(rows, hook);
	if (active === undefined) {
		throw new Error(NO_ACTIVE_CLIENT);
	}
	return ttys.split(/[\s,]+/).includes(active.tty) || /^xterm\.js\b/i.test(active.term)
		? active.tty
		: undefined;
}

export function pocketMuxActionError(action: PocketMuxAction): string | undefined {
	if (
		action.action === "play" &&
		(!Number.isSafeInteger(action.index) ||
			action.index < 1 ||
			action.index > POCKETMUX_MAX_PLAY_INDEX)
	) {
		return `TTS: PocketMux supports playing replies 1-${POCKETMUX_MAX_PLAY_INDEX} (requested ${action.index}); command not sent to PocketMux`;
	}
	if (action.action === "config" && "voice" in action && !isPrebuiltTtsVoice(action.voice)) {
		return `TTS: saved voice "${action.voice}" locally, but PocketMux only supports the ${PREBUILT_TTS_VOICES.length} built-in voices so it was not sent to PocketMux`;
	}
	return undefined;
}

type Send = (action: PocketMuxAction) => Promise<void>;

export async function pocketMuxTarget(io?: PocketMuxIO): Promise<Send | undefined> {
	const { TMUX = "", TMUX_PANE: paneId = "" } = process.env;
	const isTTY = io === undefined ? process.stdout.isTTY : (io.isTTY ?? true);
	if (TMUX === "" || paneId === "" || !isTTY) {
		return undefined;
	}
	const transport = io ?? terminal;
	let output: string;
	try {
		output = await transport.query([
			"display-message",
			"-p",
			"-t",
			paneId,
			"#{@pocketmux_active_client}\t#{@pocketmux_ttys}",
			";",
			"list-clients",
			"-t",
			paneId,
			"-O",
			"activity",
			"-F",
			"#{client_tty}\t#{client_flags}\t#{client_termtype}\t#{client_activity}",
		]);
	} catch (error) {
		throw new Error(`${POCKETMUX_LOOKUP_FAILED}${pocketMuxQuerySuffix(error)}`, { cause: error });
	}
	const tty = pocketMuxTty(output);
	if (tty === undefined) {
		return undefined;
	}
	return async (action) => {
		const error = pocketMuxActionError(action);
		if (error !== undefined) {
			throw new Error(error);
		}
		const payload = JSON.stringify({ v: 1, tty, paneId, ...action });
		await transport.write(`\x1bPtmux;\x1b\x1b]7780;${payload}\x07\x1b\\`);
	};
}
