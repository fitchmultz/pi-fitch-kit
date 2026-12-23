import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

interface Command {
	command: string;
	args: string[];
	env?: Record<string, string>;
}
type HasCommand = (command: string) => boolean;

export interface AudioChunk {
	data: Buffer;
	rate: number;
	channels: number;
	format: "pcm" | "wav";
}

function wavHeader(rate: number, channels: number, size?: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.writeUInt32LE(size === undefined ? 0xffffffff : 36 + size, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * channels * 2, 28);
	header.writeUInt16LE(channels * 2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(size ?? 0xffffffff, 40);
	return header;
}

export function streamingWavHeader(rate: number, channels: number): Buffer {
	return wavHeader(rate, channels);
}

function wrapPcm(buffers: Buffer[], rate: number, channels: number): Buffer {
	const size = buffers.reduce((sum, data) => sum + data.length, 0);
	return Buffer.concat([wavHeader(rate, channels, size), ...buffers]);
}

export function buildAtempoFilter(speed: number): string {
	if (!(speed >= 0.5 && speed <= 3)) {
		throw new RangeError("Invalid playback speed");
	}
	// ffmpeg can skip samples above 2x in a single stage.
	return speed > 2 ? `atempo=2,atempo=${speed / 2}` : `atempo=${speed}`;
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
	return (process.env.PATH ?? "").split(delimiter).some((dir) => {
		try {
			accessSync(join(dir, name), constants.X_OK);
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

async function run(
	{ command, args, env }: Command,
	signal?: AbortSignal,
	input?: AsyncIterable<Buffer>,
): Promise<string> {
	signal?.throwIfAborted();
	const child = spawn(command, args, {
		windowsHide: true,
		env: { ...process.env, ...env },
		stdio: [
			input === undefined ? "ignore" : "pipe",
			command === "termux-media-player" ? "pipe" : "ignore",
			"ignore",
		],
	});
	let output = "";
	child.stdout?.setEncoding("utf8").on("data", (data: string) => {
		output += data;
	});
	let timeout: NodeJS.Timeout | undefined;
	const abort = (): void => {
		child.stdin?.destroy();
		if (timeout !== undefined || child.exitCode !== null || child.signalCode !== null) {
			return;
		}
		child.kill("SIGTERM");
		timeout = setTimeout(() => {
			child.kill("SIGKILL");
		}, 500).unref();
	};
	signal?.addEventListener("abort", abort, { once: true });
	const exited = waitForPlayer(child, command);
	try {
		await Promise.all([exited, writeAudio(child, command, input, signal)]);
		signal?.throwIfAborted();
		return output;
	} catch (error) {
		abort();
		await exited.catch(() => undefined);
		signal?.throwIfAborted();
		throw error;
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
}

function pcmBytes(chunk: AudioChunk): Buffer {
	return chunk.format === "wav" ? chunk.data.subarray(44) : chunk.data;
}

async function* pcmStream(
	first: AudioChunk,
	rest: AsyncIterator<AudioChunk>,
): AsyncGenerator<Buffer> {
	yield pcmBytes(first);
	for await (const chunk of { [Symbol.asyncIterator]: () => rest }) {
		yield pcmBytes(chunk);
	}
}

async function* wavStream(first: AudioChunk, pcm: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
	yield streamingWavHeader(first.rate, first.channels);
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
		const wav = wrapPcm(buffers, first.value.rate, first.value.channels);
		onFirstAudio?.();
		await playWavBuffer(wav, speed, signal);
	} catch (error) {
		// An async generator queues return() behind any pending read.
		abortSource?.();
		throw error;
	} finally {
		await iterator.return?.();
	}
}

// Termux hands playback to an Android service. Wait for our track, not just the launcher.
async function playTermux(step: Command, signal: AbortSignal): Promise<void> {
	const { command } = step;
	const track = `Track: ${basename(step.args[1] ?? "")}`;
	const info = { command, args: ["info"] };
	try {
		const result = await run(step, signal);
		if (!result.includes("Now Playing:")) {
			throw new Error("Termux could not start audio playback");
		}
		do {
			await delay(200, undefined, { signal });
		} while ((await run(info, signal)).includes(track));
	} finally {
		try {
			if (signal.aborted && (await run(info)).includes(track)) {
				await run({ command, args: ["stop"] });
			}
		} catch {
			// A failed service cleanup must not mask the playback error or abort.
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
