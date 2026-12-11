import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type SessionManagerLike = {
	readonly getHeader: () => unknown;
	readonly getSessionId: () => string;
	readonly getCacheSessionId?: () => string;
	readonly getBranch?: () => readonly SessionEntry[];
};

type ModelRef = {
	readonly provider: string;
	readonly id: string;
};

type DelegatedContext = {
	readonly hasUI?: boolean | undefined;
	readonly model?: ModelRef | undefined;
	readonly sessionManager?: SessionManagerLike | undefined;
};

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function entryAtOrBefore(
	entryTimestamp: string | undefined,
	cutoffTimestamp: string | undefined,
): boolean {
	if (entryTimestamp === undefined || cutoffTimestamp === undefined) {
		return true;
	}
	const entryMs = Date.parse(entryTimestamp);
	const cutoffMs = Date.parse(cutoffTimestamp);
	if (Number.isNaN(entryMs) || Number.isNaN(cutoffMs)) {
		return true;
	}
	return entryMs <= cutoffMs;
}

function modelFromEntry(entry: SessionEntry): ModelRef | undefined {
	if (entry.type === "model_change") {
		return { provider: entry.provider, id: entry.modelId };
	}
	if (entry.type === "message" && entry.message.role === "assistant") {
		return { provider: entry.message.provider, id: entry.message.model };
	}
	return undefined;
}

function parentModelAtFork(
	manager: SessionManagerLike,
	forkTimestamp: string | undefined,
): ModelRef | undefined {
	if (typeof manager.getBranch !== "function") {
		return undefined;
	}
	const branch = manager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry === undefined || !entryAtOrBefore(nonEmptyString(entry.timestamp), forkTimestamp)) {
			continue;
		}
		const found = modelFromEntry(entry);
		if (found !== undefined) {
			return found;
		}
	}
	return undefined;
}

/**
 * True when running inside a headless delegated child session spawned by `pi-subagents`.
 * Interactive child panes (`hasUI === true`) remain user-visible and inherit shared toggles.
 */
export function isDelegatedSubagent(ctx: DelegatedContext | undefined): boolean {
	return ctx?.hasUI !== true && Boolean(process.env.PI_INTERCOM_PARENT_SESSION_ID);
}

function inheritedForkHeader(manager: SessionManagerLike): { timestamp?: string } | undefined {
	if (typeof manager.getCacheSessionId !== "function") {
		return undefined;
	}
	const effectiveCacheId = nonEmptyString(manager.getCacheSessionId());
	if (effectiveCacheId === undefined || effectiveCacheId === manager.getSessionId()) {
		return undefined;
	}
	const header = manager.getHeader();
	if (typeof header !== "object" || header === null) {
		return undefined;
	}
	const parentSession =
		"parentSession" in header ? nonEmptyString(header.parentSession) : undefined;
	if (parentSession === undefined) {
		return undefined;
	}
	const timestamp = "timestamp" in header ? nonEmptyString(header.timestamp) : undefined;
	return timestamp === undefined ? {} : { timestamp };
}

/**
 * True when the host actually uses an inherited `cacheSessionId` for this forked session AND the
 * child is running on the same provider/model that built the parent's forked branch.
 */
export function isCacheSharingFork(ctx: DelegatedContext | undefined): boolean {
	const manager = ctx?.sessionManager;
	const model = ctx?.model;
	if (manager === undefined || model === undefined) {
		return false;
	}
	const forkHeader = inheritedForkHeader(manager);
	if (forkHeader === undefined) {
		return false;
	}
	const parentModel = parentModelAtFork(manager, forkHeader.timestamp);
	return (
		parentModel !== undefined &&
		parentModel.provider === model.provider &&
		parentModel.id === model.id
	);
}

/**
 * True when a headless delegated child should suppress shared speed/tier toggles.
 * Same-model cache-sharing forks on hosts with `getCacheSessionId()` preserve the parent's active
 * shared tier so provider prompt caches stay warm; fresh children, official-Pi forks without
 * cache-ID support, and cross-model forks keep shared fast/priority/ultrafast toggles suppressed.
 */
export function isFreshDelegatedSubagent(ctx: DelegatedContext | undefined): boolean {
	return isDelegatedSubagent(ctx) && !isCacheSharingFork(ctx);
}
