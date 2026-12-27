import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../session-entries.ts";

type CachedBranch = {
	manager: ExtensionContext["sessionManager"];
	leafId: string | null;
	entries: SessionEntry[];
};

const branchesByEvent = new WeakMap<object, CachedBranch>();

/** Share one deferred branch read across handlers dispatched for the same boundary event. */
export function deferredBranchForEvent(event: object, ctx: ExtensionContext): SessionEntry[] {
	const manager = ctx.sessionManager;
	const leafId = manager.getLeafId();
	const cached = branchesByEvent.get(event);
	if (cached !== undefined && cached.manager === manager && cached.leafId === leafId) {
		return cached.entries;
	}
	const entries = getDeferredBranch(manager);
	branchesByEvent.set(event, { manager, leafId, entries });
	return entries;
}
