import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { errnoCode } from "./errno.ts";
import {
	type AudioChunk,
	buildAtempoFilter,
	createWavHeader,
	type PcmAudioFormat,
} from "./tts-core.ts";

interface Command {
	command: string;
	args: string[];
	env?: Record<string, string>;
}
type HasCommand = (command: string) => boolean;

function wrapPcm(buffers: Buffer[], format: PcmAudioFormat): Buffer {
	const size = buffers.reduce((sum, data) => sum + data.length, 0);
	return Buffer.concat([createWavHeader(format, size), ...buffers]);
}

function simplePlayer(file: string, platform: NodeJS.Platform, has: HasCommand): Command {
	if (platform === "win32") {
		const shell = ["powershell", "pwsh"].find(has);
		if (shell !== undefined) {
			return {
				command: shell,
				args: [
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`(New-Object System.Media.SoundPlayer '${file.replaceAll("'", "''")}').PlaySync()`,
				],
			};
		}
	} else {
		const command = ["paplay", "pw-play", "aplay", "termux-media-player"].find(has);
		if (command === "aplay") {
			return { command, args: ["-q", file] };
		}
		if (command === "termux-media-player") {
			return { command, args: ["play", file] };
		}
		if (command !== undefined) {
			return { command, args: [file] };
		}
	}
	throw new Error("No audio player found. Install mpv or ffplay.");
}

function ratePlayer(
	command: string | undefined,
	speed: number,
	file?: string,
): Command | undefined {
	if (command === "mpv") {
		return { command, args: ["--no-video", "--really-quiet", `--speed=${speed}`, file ?? "-"] };
	}
	if (command === "ffplay") {
		const filter = speed === 1 ? [] : ["-af", buildAtempoFilter(speed)];
		const options = ["-nodisp", "-autoexit", "-loglevel", "error", ...filter];
		if (file !== undefined) {
			return { command, args: [...options, file] };
		}
		return {
			command,
			args: ["-f", "wav", ...options, "-i", "pipe:0"],
			env: { SDL_VIDEODRIVER: "dummy" },
		};
	}
	if (command === "play") {
		const input = file === undefined ? ["-t", "wav", "-"] : [file];
		return { command, args: ["-q", ...input, ...(speed === 1 ? [] : ["tempo", String(speed)])] };
	}
	return undefined;
}

export function planStreamPlayback(
	speed: number,
	platform: NodeJS.Platform,
	hasCommand: HasCommand,
): Command | undefined {
	const players = platform === "win32" ? ["mpv", "ffplay"] : ["mpv", "ffplay", "play"];
	const player = ratePlayer(players.find(hasCommand), speed);
	if (player !== undefined || speed !== 1 || platform === "darwin" || platform === "win32") {
		return player;
	}
	const command = ["paplay", "pw-play", "aplay"].find(hasCommand);
	if (command === undefined) {
		return undefined;
	}
	if (command === "paplay") {
		return { command, args: [] };
	}
	return { command, args: command === "aplay" ? ["-q", "-"] : ["-"] };
}

export function planPlayback(
	filePath: string,
	speed: number,
	platform: NodeJS.Platform,
	hasCommand: HasCommand,
): Command[] {
	if (platform === "darwin") {
		return [
			{
				command: "afplay",
				args: speed === 1 ? [filePath] : ["-r", String(speed), "-q", "1", filePath],
			},
		];
	}
	const players = platform === "win32" ? ["ffplay", "mpv"] : ["mpv", "ffplay", "play"];
	const player = ratePlayer(players.find(hasCommand), speed, filePath);
	if (player !== undefined) {
		return [player];
	}
	if (speed === 1) {
		return [simplePlayer(filePath, platform, hasCommand)];
	}
	return preprocess(filePath, speed, platform, hasCommand);
}

function preprocess(
	file: string,
	speed: number,
	platform: NodeJS.Platform,
	has: HasCommand,
): Command[] {
	if (!has("ffmpeg")) {
		throw new Error("Install mpv, ffplay or ffmpeg for speed control, or use /tts speed 1.");
	}
	const output = `${file}.tempo.wav`;
	return [
		{
			command: "ffmpeg",
			args: ["-nostdin", "-loglevel", "error", "-i", file, "-af", buildAtempoFilter(speed), output],
		},
		simplePlayer(output, platform, has),
	];
}

function onPath(command: string): boolean {
	const name = process.platform === "win32" ? `${command}.exe` : command;
	return (process.env["PATH"] ?? "").split(delimiter).some((dir) => {
		if (dir === "") {
			return false;
		}
		const candidate = join(dir, name);
		try {
			if (!statSync(candidate).isFile()) {
				return false;
			}
			accessSync(candidate, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

async function waitForPlayer(child: ChildProcess, command: string): Promise<void> {
	await once(child, "close");
	if (child.exitCode !== 0 || child.stdin?.writableEnded === false) {
		throw new Error(`${command} failed to play audio`);
	}
}

async function writeAudio(
	child: ChildProcess,
	command: string,
	input?: AsyncIterable<Buffer>,
	signal?: AbortSignal,
): Promise<void> {
	if (input === undefined || child.stdin === null) {
		return;
	}
	try {
		// pipeline waits for drain and closes stdin at EOF.
		await pipeline(input, child.stdin, { signal });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EPIPE") {
			throw new Error(`${command} failed to play audio`, { cause: error });
		}
		throw error;
	}
}

function killChild(child: ChildProcess, signal: NodeJS.Signals, detached: boolean): void {
	if (detached && child.pid !== undefined) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch (error) {
			if (errnoCode(error) === "ESRCH") {
				return;
			}
		}
	}
	child.kill(signal);
}

function createChildAborter(child: ChildProcess, detached: boolean) {
	let timeout: NodeJS.Timeout | undefined;
	let aborted = false;
	return {
		abort(): void {
			aborted = true;
			child.stdin?.destroy();
			child.stdout?.destroy();
			if (timeout !== undefined || child.exitCode !== null || child.signalCode !== null) {
				return;
			}
			killChild(child, "SIGTERM", detached);
			timeout = setTimeout(() => {
				killChild(child, "SIGKILL", detached);
			}, SIGKILL_GRACE_MS).unref();
		},
		cleanup(): void {
			clearTimeout(timeout);
			if (aborted && detached) {
				killChild(child, "SIGKILL", true);
			}
		},
	};
}

function spawnPlayer({ command, args, env }: Command, hasInput: boolean, detached: boolean) {
	return spawn(command, args, {
		windowsHide: true,
		detached,
		env: { ...process.env, ...env },
		stdio: [
			hasInput ? "pipe" : "ignore",
			command === "termux-media-player" ? "pipe" : "ignore",
			"ignore",
		],
	});
}

const MAX_PLAYER_OUTPUT_CHARS = 64 * 1024;

async function run(
	step: Command,
	signal?: AbortSignal,
	input?: AsyncIterable<Buffer>,
): Promise<string> {
	signal?.throwIfAborted();
	const detached = process.platform !== "win32" && step.command === "termux-media-player";
	const child = spawnPlayer(step, input !== undefined, detached);
	let output = "";
	child.stdout?.setEncoding("utf8").on("data", (data: string) => {
		if (output.length >= MAX_PLAYER_OUTPUT_CHARS) {
			return;
		}
		const remaining = MAX_PLAYER_OUTPUT_CHARS - output.length;
		output += data.length <= remaining ? data : data.slice(0, remaining);
	});
	const aborter = createChildAborter(child, detached);
	const onAbort = (): void => aborter.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	const exited = waitForPlayer(child, step.command);
	try {
		await Promise.all([exited, writeAudio(child, step.command, input, signal)]);
		signal?.throwIfAborted();
		return output;
	} catch (error) {
		aborter.abort();
		await exited.catch(() => undefined);
		signal?.throwIfAborted();
		throw error;
	} finally {
		aborter.cleanup();
		signal?.removeEventListener("abort", onAbort);
	}
}

async function* pcmStream(
	first: AudioChunk,
	rest: AsyncIterator<AudioChunk>,
): AsyncGenerator<Buffer> {
	yield first.data;
	for await (const chunk of { [Symbol.asyncIterator]: () => rest }) {
		yield chunk.data;
	}
}

async function* wavStream(first: AudioChunk, pcm: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
	yield createWavHeader(first.format);
	yield* pcm;
}

export async function playAudioStream(
	chunks: AsyncIterable<AudioChunk>,
	speed: number,
	signal: AbortSignal,
	onFirstAudio?: () => void,
	abortSource?: () => void,
): Promise<void> {
	signal.throwIfAborted();
	const player = planStreamPlayback(speed, process.platform, onPath);
	const iterator = chunks[Symbol.asyncIterator]();
	let primaryFailed = false;
	try {
		const first = await iterator.next();
		if (first.done === true) {
			return;
		}
		signal.throwIfAborted();
		const pcm = pcmStream(first.value, iterator);
		if (player !== undefined) {
			onFirstAudio?.();
			await run(player, signal, wavStream(first.value, pcm));
			return;
		}
		const buffers: Buffer[] = [];
		for await (const buffer of pcm) {
			signal.throwIfAborted();
			buffers.push(buffer);
		}
		signal.throwIfAborted();
		const wav = wrapPcm(buffers, first.value.format);
		onFirstAudio?.();
		await playWavBuffer(wav, speed, signal);
	} catch (error) {
		primaryFailed = true;
		// An async generator queues return() behind any pending read.
		abortSource?.();
		throw error;
	} finally {
		if (primaryFailed) {
			try {
				await iterator.return?.();
			} catch {
				// Preserve primary playback error or abort.
			}
		} else {
			await iterator.return?.();
		}
	}
}

export const SIGKILL_GRACE_MS = 500;
const TERMUX_PLAY_TIMEOUT_MS = 2_000;
export const TERMUX_CLEANUP_INFO_TIMEOUT_MS = 2_000;
export const TERMUX_CLEANUP_STOP_TIMEOUT_MS = 2_000;
const TERMUX_POLL_TIMEOUT_MS = 2_000;
let termuxTransition: Promise<null> = Promise.resolve(null);

function runTermuxTransition<T>(operation: () => Promise<T>): Promise<T> {
	const result = termuxTransition.then(operation, operation);
	const settle = (): null => null;
	termuxTransition = result.then(settle, settle);
	return result;
}

async function startTermuxPlay(step: Command, signal: AbortSignal): Promise<string> {
	const timeout = AbortSignal.timeout(TERMUX_PLAY_TIMEOUT_MS);
	try {
		return await run(step, AbortSignal.any([signal, timeout]));
	} catch (error) {
		if (!signal.aborted && timeout.aborted) {
			throw new Error("Termux audio playback timed out while starting", { cause: error });
		}
		throw error;
	}
}

async function pollTermuxInfo(command: string, signal: AbortSignal): Promise<string> {
	const timeout = AbortSignal.timeout(TERMUX_POLL_TIMEOUT_MS);
	try {
		return await run({ command, args: ["info"] }, AbortSignal.any([signal, timeout]));
	} catch (error) {
		if (!signal.aborted && timeout.aborted) {
			throw new Error("Termux status check timed out", { cause: error });
		}
		throw error;
	}
}

async function cleanupTermux(
	command: string,
	args: string[],
	timeoutMs: number,
): Promise<string | undefined> {
	try {
		return await run({ command, args }, AbortSignal.timeout(timeoutMs));
	} catch {
		// A failed service cleanup must not mask the playback error or abort.
		return undefined;
	}
}

async function stopTermuxTrack(command: string, track: string): Promise<void> {
	const info = await cleanupTermux(command, ["info"], TERMUX_CLEANUP_INFO_TIMEOUT_MS);
	if (info !== undefined && info.includes(track)) {
		await cleanupTermux(command, ["stop"], TERMUX_CLEANUP_STOP_TIMEOUT_MS);
	}
}

// Termux hands playback to an Android service. Serialize start/stop transitions
// and stop only our unique track filename so stale cleanup can never silence a replacement.
async function playTermux(step: Command, signal: AbortSignal): Promise<void> {
	const { command } = step;
	const track = `Track: ${basename(step.args[1] ?? "")}`;
	const state = { attempted: false, finished: false };
	try {
		const result = await runTermuxTransition(() => {
			signal.throwIfAborted();
			state.attempted = true;
			return startTermuxPlay(step, signal);
		});
		if (!result.includes("Now Playing:")) {
			throw new Error("Termux could not start audio playback");
		}
		do {
			await delay(200, undefined, { signal });
		} while ((await pollTermuxInfo(command, signal)).includes(track));
		state.finished = true;
	} finally {
		if (state.attempted && !state.finished) {
			await runTermuxTransition(() => stopTermuxTrack(command, track));
		}
	}
}

export async function playWavBuffer(
	wav: Buffer,
	speed: number,
	signal: AbortSignal,
): Promise<void> {
	signal.throwIfAborted();
	const dir = mkdtempSync(join(tmpdir(), "pi-tts-"));
	try {
		const file = join(dir, `${basename(dir)}.wav`);
		writeFileSync(file, wav, { mode: 0o600 });
		for (const step of planPlayback(file, speed, process.platform, onPath)) {
			if (step.command === "termux-media-player") {
				await playTermux(step, signal);
			} else {
				await run(step, signal);
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
