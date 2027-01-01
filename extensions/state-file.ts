import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errnoCode } from "./errno.ts";
import { isRecord } from "./record.ts";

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
 * Parsers receive `undefined` when the path is missing (`ENOENT`) and throw transient read
 * failures (`EMFILE`, `EACCES`, ...) so errors are never cached.
 */
export function readStateFileCached<T>(
	cache: StateFileCache<T>,
	path: string,
	parse: (raw: string | undefined) => T,
): T {
	const before = stateFileStamp(path);
	const cached = cache.get(path);
	if (cached !== undefined && cached.signature === before) {
		return cached.value;
	}
	try {
		let raw: string | undefined;
		try {
			raw = readFileSync(path, "utf8");
		} catch (error) {
			if (errnoCode(error) !== "ENOENT") {
				throw error;
			}
		}
		const value = parse(raw);
		const presenceMatches = (raw === undefined) === (before === null);
		if (presenceMatches && stateFileStamp(path) === before) {
			cache.set(path, { signature: before, value });
		} else {
			cache.delete(path);
		}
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

const stateFileQueues = new Map<string, Promise<undefined>>();

async function awaitTurn(previous: Promise<undefined>, signal?: AbortSignal): Promise<void> {
	if (signal === undefined) {
		await previous;
		return;
	}
	signal.throwIfAborted();
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			previous,
			new Promise<undefined>((resolveTurn) => {
				onAbort = (): void => {
					resolveTurn(undefined);
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (onAbort !== undefined) {
			signal.removeEventListener("abort", onAbort);
		}
	}
	signal.throwIfAborted();
}

async function acquireStateFileLock(
	statePath: string,
	update: () => undefined,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const { DatabaseSync } = await import("node:sqlite");
	signal?.throwIfAborted();
	mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
	// Never reopen this inode outside SQLite: closing another descriptor can drop its POSIX locks.
	const lockPath = `${statePath}.lock`;
	try {
		closeSync(openSync(lockPath, "wx", 0o600));
	} catch (error) {
		if (errnoCode(error) !== "EEXIST") {
			throw error;
		}
	}
	using lock = new DatabaseSync(lockPath);
	lock.exec("PRAGMA journal_mode = MEMORY");
	for (;;) {
		signal?.throwIfAborted();
		try {
			lock.exec("BEGIN IMMEDIATE");
			break;
		} catch (error) {
			if (!isRecord(error) || error["errcode"] !== 5) {
				throw error;
			}
			// SQLITE_BUSY: wait without blocking this Pi process or expiring the live owner.
			if (signal === undefined) {
				await delay(20);
			} else {
				await delay(20, undefined, { signal });
			}
		}
	}
	signal?.throwIfAborted();
	// BEGIN can succeed on a read-only connection. Require a real write, then roll it back on close.
	lock.exec("PRAGMA user_version = 0");
	update();
}

/** Serialize a synchronous state update across processes and in-process callers without locking readers. */
export async function withStateFileLock(
	statePath: string,
	update: () => undefined,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const key = resolve(statePath);
	const previous = stateFileQueues.get(key);
	const finished = Promise.withResolvers<undefined>();
	const clear = (): undefined => {
		if (stateFileQueues.get(key) === tail) {
			stateFileQueues.delete(key);
		}
	};
	const tail = (
		previous === undefined ? finished.promise : previous.then(() => finished.promise)
	).then(clear, clear);
	stateFileQueues.set(key, tail);
	try {
		if (previous !== undefined) {
			await awaitTurn(previous, signal);
		}
		await acquireStateFileLock(statePath, update, signal);
	} finally {
		finished.resolve(undefined);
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
