import { statSync } from "node:fs";

type CacheEntry<T> = { signature: string | null; value: T };

export type StateFileCache<T> = Map<string, CacheEntry<T>>;

/** Stat identity and nanosecond timestamps; missing or unreadable paths share a null stamp. */
export function stateFileStamp(path: string): string | null {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		return null;
	}
}

/** Cache derived file state by path and stat stamp, reloading after external edits or replacement. */
export function readStateFileCached<T>(cache: StateFileCache<T>, path: string, load: () => T): T {
	const signature = stateFileStamp(path);
	const cached = cache.get(path);
	if (cached !== undefined && cached.signature === signature) {
		return cached.value;
	}
	const value = load();
	cache.set(path, { signature, value });
	return value;
}

export function invalidateStateFileCache<T>(cache: StateFileCache<T>, path?: string): void {
	if (path === undefined) {
		cache.clear();
	} else {
		cache.delete(path);
	}
}
