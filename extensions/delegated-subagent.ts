type DelegatedContext = {
	readonly hasUI?: boolean;
	readonly sessionManager?: {
		readonly getHeader: () => unknown;
		readonly getSessionId: () => string;
	};
};

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * True when running inside a headless delegated child session spawned by `pi-subagents`.
 * Interactive child panes (`hasUI === true`) remain user-visible and inherit shared toggles.
 */
export function isDelegatedSubagent(ctx: DelegatedContext | undefined): boolean {
	return ctx?.hasUI !== true && Boolean(process.env.PI_INTERCOM_PARENT_SESSION_ID);
}

/**
 * True when the session is a cache-sharing fork (`context: "fork"`) whose header links back to a
 * parent session under a distinct `cacheSessionId`.
 */
export function isCacheSharingFork(ctx: DelegatedContext | undefined): boolean {
	const manager = ctx?.sessionManager;
	if (manager === undefined) {
		return false;
	}
	const header = manager.getHeader();
	if (typeof header !== "object" || header === null) {
		return false;
	}
	const parentSession =
		"parentSession" in header ? nonEmptyString(header.parentSession) : undefined;
	const cacheSessionId =
		"cacheSessionId" in header ? nonEmptyString(header.cacheSessionId) : undefined;
	return (
		parentSession !== undefined &&
		cacheSessionId !== undefined &&
		cacheSessionId !== manager.getSessionId()
	);
}

/**
 * True when a headless delegated child should suppress shared speed/tier toggles.
 * Cache-sharing forks preserve the parent's active shared tier so provider prompt caches stay warm;
 * fresh delegated children keep shared fast/priority/ultrafast toggles suppressed.
 */
export function isFreshDelegatedSubagent(ctx: DelegatedContext | undefined): boolean {
	return isDelegatedSubagent(ctx) && !isCacheSharingFork(ctx);
}
