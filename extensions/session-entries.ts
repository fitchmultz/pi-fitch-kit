import type { SystemMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type DeferredImageOptions = { images: "defer" };

type DeferredEntriesManager = {
	getEntries: (options?: DeferredImageOptions) => SessionEntry[];
};

/** Read a single branch link without materializing journal images on Fitch Pi. */
export function getDeferredEntry(
	manager: { getEntry: (id: string, options?: DeferredImageOptions) => SessionEntry | undefined },
	id: string,
): SessionEntry | undefined {
	return manager.getEntry(id, { images: "defer" });
}

export type DeferredBranchManager<Entry = SessionEntry> = {
	getBranch: (fromId?: string, options?: DeferredImageOptions) => Entry[];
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
export function getDeferredBranch<Entry>(manager: DeferredBranchManager<Entry>): Entry[] {
	return manager.getBranch(undefined, { images: "defer" });
}

/** System prompt and tool deltas on the active branch, without reading image payloads. */
export function getDeferredSystemMessages(manager: DeferredBranchManager): SystemMessage[] {
	return getDeferredBranch(manager).flatMap((entry) =>
		entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
	);
}
