import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errnoCode } from "./stash-state.ts";

type CacheEntry<T> = { signature: string | null; value: T };

export type StateFileCache<T> = Map<string, CacheEntry<T>>;

/** Stat identity and nanosecond timestamps; only missing paths share a null stamp. */
export function stateFileStamp(path: string): string | null {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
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

/** Atomically replace a state file via a same-directory temp file and rename. */
export function writeStateFileAtomic(statePath: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(statePath), { recursive: true });
	const temp = `${statePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, content, { flag: "wx", mode });
		renameSync(temp, statePath);
	} finally {
		rmSync(temp, { force: true });
	}
}
