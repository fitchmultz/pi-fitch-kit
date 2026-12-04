import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type DeferredEntriesManager = {
	getEntries: (options?: { images: "defer" }) => SessionEntry[];
};

type DeferredBranchManager = {
	getBranch: (fromId?: string, options?: { images: "defer" }) => SessionEntry[];
};

/**
 * Reads all session entries for metadata-only scans while passing Fitch Pi's
 * `{ images: "defer" }` option to avoid hydrating disk-backed image strings.
 * Official Pi ignores the extra argument and behaves identically.
 */
export function getDeferredEntries(manager: DeferredEntriesManager): SessionEntry[] {
	return manager.getEntries({ images: "defer" });
}

/**
 * Reads the active branch for metadata-only scans while passing Fitch Pi's
 * `{ images: "defer" }` option to avoid hydrating disk-backed image strings.
 * Official Pi ignores the extra argument and behaves identically.
 */
export function getDeferredBranch(manager: DeferredBranchManager): SessionEntry[] {
	return manager.getBranch(undefined, { images: "defer" });
}
