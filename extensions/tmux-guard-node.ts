import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { TmuxGuardEnv } from "./tmux-guard-inspect.ts";

/** Reads a regular file (following symlinks) from disk up to `maxBytes`. */
const readDiskScript = (fullPath: string, maxBytes: number): string | undefined => {
	let fd: number | undefined;
	let script: string | undefined;
	try {
		// Open without waiting for a writer if the path resolves to a FIFO.
		fd = openSync(fullPath, constants.O_RDONLY | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) {
			return undefined;
		}
		const buffer = Buffer.alloc(maxBytes + 1);
		let size = 0;
		while (size < buffer.length) {
			const read = readSync(fd, buffer, size, buffer.length - size, null);
			if (read === 0) {
				break;
			}
			size += read;
		}
		if (size <= maxBytes) {
			script = buffer.toString("utf8", 0, size);
		}
	} catch {
		// Missing or unreadable scripts have no source to inspect.
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				script = undefined;
			}
		}
	}
	return script;
};

/** Creates a Node-backed `TmuxGuardEnv` for coding-agent and local script inspection. */
export const createNodeTmuxGuardEnv = (cwd: string): TmuxGuardEnv => ({
	cwd,
	homeDir: homedir(),
	resolvePath: (baseDir: string, target: string): string => resolve(baseDir, target),
	isDirectory: (targetPath: string): boolean => {
		try {
			return statSync(targetPath, { throwIfNoEntry: false })?.isDirectory() === true;
		} catch {
			return false;
		}
	},
	readScript: readDiskScript,
});
