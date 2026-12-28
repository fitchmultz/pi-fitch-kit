import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { TmuxGuardEnv } from "./tmux-guard-inspect.ts";

/** Reads a regular file (following symlinks) from disk up to `maxBytes`. */
const readDiskScript = (fullPath: string, maxBytes: number): string | undefined => {
	try {
		const stat = statSync(fullPath, { throwIfNoEntry: false });
		if (stat === undefined || !stat.isFile() || stat.size > maxBytes) {
			return undefined;
		}
		return readFileSync(fullPath, "utf8");
	} catch {
		return undefined;
	}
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
