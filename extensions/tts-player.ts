import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

interface Command {
	command: string;
	args: string[];
}
type HasCommand = (command: string) => boolean;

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
	const command = players.find(hasCommand);
	if (command === "mpv") {
		return [{ command, args: ["--no-video", "--really-quiet", `--speed=${speed}`, filePath] }];
	}
	if (command === "ffplay") {
		const filter = speed === 1 ? [] : ["-af", buildAtempoFilter(speed)];
		return [{ command, args: ["-nodisp", "-autoexit", "-loglevel", "error", ...filter, filePath] }];
	}
	if (command === "play") {
		return [{ command, args: ["-q", filePath, ...(speed === 1 ? [] : ["tempo", String(speed)])] }];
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

async function run({ command, args }: Command, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const child = spawn(command, args, {
		windowsHide: true,
		stdio: ["ignore", command === "termux-media-player" ? "pipe" : "ignore", "ignore"],
	});
	let output = "";
	child.stdout?.setEncoding("utf8").on("data", (data: string) => {
		output += data;
	});
	let timeout: NodeJS.Timeout | undefined;
	const abort = (): void => {
		child.kill("SIGTERM");
		timeout = setTimeout(() => {
			child.kill("SIGKILL");
		}, 500).unref();
	};
	signal?.addEventListener("abort", abort, { once: true });
	try {
		await once(child, "close");
		signal?.throwIfAborted();
		if (child.exitCode !== 0) {
			throw new Error(`${command} failed to play audio`);
		}
		return output;
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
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
