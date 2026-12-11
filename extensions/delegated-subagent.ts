import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type DeferredBranchManager, getDeferredBranch } from "./session-entries.ts";

type SessionManagerLike = Partial<DeferredBranchManager> & {
	readonly getHeader: () => unknown;
	readonly getSessionId: () => string;
	readonly getCacheSessionId?: () => string;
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

export type ForkStreamRequest = {
	readonly model?: ModelRef | undefined;
	readonly sessionId?: string | undefined;
	readonly cacheRetention?: string | undefined;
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
	const branch = getDeferredBranch({ getBranch: manager.getBranch.bind(manager) });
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

function inheritedForkHeader(
	manager: SessionManagerLike,
): { readonly cacheSessionId: string; readonly timestamp?: string } | undefined {
	if (typeof manager.getCacheSessionId !== "function") {
		return undefined;
	}
	const cacheSessionId = nonEmptyString(manager.getCacheSessionId());
	if (cacheSessionId === undefined || cacheSessionId === manager.getSessionId()) {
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
	return timestamp === undefined ? { cacheSessionId } : { cacheSessionId, timestamp };
}

/**
 * True when running inside a headless delegated child session spawned by `pi-subagents`.
 * Interactive child panes (`hasUI === true`) remain user-visible and inherit shared toggles.
 */
export function isDelegatedSubagent(ctx: DelegatedContext | undefined): boolean {
	return ctx?.hasUI !== true && Boolean(process.env.PI_INTERCOM_PARENT_SESSION_ID);
}

function matchesForkRequest(
	request: ForkStreamRequest | undefined,
	cacheSessionId: string,
): boolean {
	if (request === undefined) {
		return true;
	}
	return request.cacheRetention !== "none" && nonEmptyString(request.sessionId) === cacheSessionId;
}

function sameModel(a: ModelRef | undefined, b: ModelRef): boolean {
	return a !== undefined && a.provider === b.provider && a.id === b.id;
}

/**
 * True when the host actually uses an inherited `cacheSessionId` for this forked session, the
 * outgoing stream request targets that inherited cache session with caching enabled, and the
 * requested model matches the parent's forked branch model.
 */
export function isCacheSharingFork(
	ctx: DelegatedContext | undefined,
	request?: ForkStreamRequest,
): boolean {
	const manager = ctx?.sessionManager;
	const model = request?.model ?? ctx?.model;
	if (manager === undefined || model === undefined) {
		return false;
	}
	const forkHeader = inheritedForkHeader(manager);
	if (forkHeader === undefined || !matchesForkRequest(request, forkHeader.cacheSessionId)) {
		return false;
	}
	return sameModel(parentModelAtFork(manager, forkHeader.timestamp), model);
}

/**
 * True when a headless delegated child should suppress Anthropic `speed: "fast"`.
 * Same-model cache-sharing fork turns on hosts with `getCacheSessionId()` preserve Anthropic fast
 * so prompt caches stay warm; fresh children, standalone calls with `cacheRetention: "none"` or a
 * fresh `sessionId` (such as compaction), official-Pi forks, and cross-model forks stay suppressed.
 */
export function isFreshDelegatedSubagent(
	ctx: DelegatedContext | undefined,
	request?: ForkStreamRequest,
): boolean {
	return isDelegatedSubagent(ctx) && !isCacheSharingFork(ctx, request);
}
