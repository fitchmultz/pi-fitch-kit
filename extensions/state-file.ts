import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { errnoCode } from "./errno.ts";

type CacheEntry<T> = { signature: string | null; value: T };

export type StateFileCache<T> = Map<string, CacheEntry<T>>;

/** Formats stat identity and nanosecond timestamps for change detection. */
export function formatStateFileStat(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Stat identity and nanosecond timestamps; only missing paths share a null stamp. */
export function stateFileStamp(path: string): string | null {
	try {
		return formatStateFileStat(statSync(path, { bigint: true }));
	} catch (error) {
		if (errnoCode(error) === "ENOENT") {
			return null;
		}
		throw error;
	}
}

/**
 * Cache derived file state by path and stat stamp, reloading after external edits or replacement.
 * Loaders must return explicit defaults for stable states such as ENOENT and throw read
 * failures (EMFILE, EACCES, ...) so transient errors are never cached.
 */
export function readStateFileCached<T>(cache: StateFileCache<T>, path: string, load: () => T): T {
	const signature = stateFileStamp(path);
	const cached = cache.get(path);
	if (cached !== undefined && cached.signature === signature) {
		return cached.value;
	}
	try {
		const value = load();
		cache.set(path, { signature, value });
		return value;
	} catch (error) {
		cache.delete(path);
		throw error;
	}
}

export function invalidateStateFileCache<T>(cache: StateFileCache<T>, path?: string): void {
	if (path === undefined) {
		cache.clear();
	} else {
		cache.delete(path);
	}
}

const DIR_FSYNC_IGNORED = new Set(["EINVAL", "EPERM", "EBADF", "EISDIR"]);

function syncDirectoryBestEffort(dir: string): void {
	let dirFd: number | undefined;
	try {
		dirFd = openSync(dir, "r");
		fsyncSync(dirFd);
		const opened = dirFd;
		dirFd = undefined;
		closeSync(opened);
	} catch (error) {
		if (dirFd !== undefined) {
			try {
				closeSync(dirFd);
			} catch {
				// Preserve directory sync error handling.
			}
		}
		const code = errnoCode(error);
		if (code === undefined || !DIR_FSYNC_IGNORED.has(code)) {
			throw error;
		}
	}
}

/** Atomically replace a state file via a same-directory temp file, fsync, and rename. */
export function writeStateFileAtomic(statePath: string, content: string, mode = 0o600): void {
	const dir = dirname(statePath);
	mkdirSync(dir, { recursive: true });
	const temp = `${statePath}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	let created = false;
	let renamed = false;
	try {
		fd = openSync(temp, "wx", mode);
		created = true;
		writeFileSync(fd, content, "utf8");
		fsyncSync(fd);
		const opened = fd;
		fd = undefined;
		closeSync(opened);
		renameSync(temp, statePath);
		renamed = true;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Preserve primary write/sync error.
			}
		}
		if (created && !renamed) {
			try {
				rmSync(temp, { force: true });
			} catch {
				// Preserve primary write/rename error.
			}
		}
		throw error;
	}
	syncDirectoryBestEffort(dir);
}
