import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Event emitted to resolve the active directory from `pi-change-working-dir`. */
const RESOLVE_CWD_EVENT = "pi-change-working-dir:resolve-execution-cwd";

export type ResolvedExecutionCwd =
	| { readonly ok: true; readonly cwd: string }
	| { readonly ok: false; readonly error: string };

/** Expands `~` or `~/...` and resolves relative paths against `baseDir`. */
export const resolveAgainstDir = (baseDir: string, rawPath: string): string => {
	if (rawPath === "~") {
		return homedir();
	}
	if (rawPath.startsWith("~/")) {
		return resolve(homedir(), rawPath.slice(2));
	}
	return resolve(baseDir, rawPath);
};

const parseResolvedCwdResult = (result: unknown): ResolvedExecutionCwd | undefined => {
	if (typeof result !== "object" || result === null) {
		return undefined;
	}
	if ("error" in result && typeof result.error === "string" && result.error.length > 0) {
		return { ok: false, error: result.error };
	}
	if (
		"cwd" in result &&
		typeof result.cwd === "string" &&
		isAbsolute(result.cwd) &&
		!result.cwd.includes("\0")
	) {
		return { ok: true, cwd: result.cwd };
	}
	return undefined;
};

/** Resolves the active execution directory from `pi-change-working-dir`, preserving explicit errors. */
export const resolveExecutionCwd = (
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	fallbackCwd = ctx.cwd,
): ResolvedExecutionCwd => {
	const request: { sessionManager: unknown; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit(RESOLVE_CWD_EVENT, request);
	return parseResolvedCwdResult(request.result) ?? { ok: true, cwd: fallbackCwd };
};
