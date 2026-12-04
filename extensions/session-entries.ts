import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

type SessionManager = ExtensionContext["sessionManager"];

type DeferredEntriesManager = {
	getEntries: (options?: { images: "defer" }) => SessionEntry[];
};

type DeferredBranchManager = SessionManager & {
	getCacheSessionId: () => string;
	getBranch: (fromId?: string | { images: "defer" }) => SessionEntry[];
};

const supportsDeferredBranch = (manager: SessionManager): manager is DeferredBranchManager =>
	"getCacheSessionId" in manager && typeof manager.getCacheSessionId === "function";

/**
 * Reads all session entries for metadata-only scans while passing Fitch Pi's
 * `{ images: "defer" }` option to avoid hydrating disk-backed image strings.
 * Official Pi ignores the extra argument and behaves identically.
 */
export function getDeferredEntries(manager: DeferredEntriesManager): SessionEntry[] {
	return manager.getEntries({ images: "defer" });
}

/**
 * Reads the active branch for metadata-only scans while passing `{ images: "defer" }`
 * only on Fitch Pi hosts that support deferred branch reads (official Pi treats a
 * non-string `fromId` as an entry ID lookup and returns `[]`).
 */
export function getDeferredBranch(manager: SessionManager): SessionEntry[] {
	return supportsDeferredBranch(manager)
		? manager.getBranch({ images: "defer" })
		: manager.getBranch();
}
