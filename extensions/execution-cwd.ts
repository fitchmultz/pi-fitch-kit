import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Event emitted to resolve the active directory from `pi-change-working-dir`. */
const RESOLVE_CWD_EVENT = "pi-change-working-dir:resolve-execution-cwd";

/** Event emitted when `pi-change-working-dir` updates the active execution directory. */
export const EXECUTION_CWD_CHANGED_EVENT = "pi-change-working-dir:execution-cwd-changed";

export type ResolvedExecutionCwd =
	| { readonly ok: true; readonly cwd: string }
	| { readonly ok: false; readonly cwd?: string; readonly error: string };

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

const absoluteCwd = (value: unknown): string | undefined =>
	typeof value === "string" && isAbsolute(value) && !value.includes("\0") ? value : undefined;

const parseResolvedCwdResult = (result: unknown): ResolvedExecutionCwd | undefined => {
	if (typeof result !== "object" || result === null) {
		return undefined;
	}
	const cwd = "cwd" in result ? absoluteCwd(result.cwd) : undefined;
	if ("error" in result && typeof result.error === "string" && result.error.length > 0) {
		return { ok: false, ...(cwd === undefined ? {} : { cwd }), error: result.error };
	}
	if (cwd !== undefined) {
		return { ok: true, cwd };
	}
	return undefined;
};

/** Resolves the active execution directory from `pi-change-working-dir`, preserving explicit errors. */
export const resolveExecutionCwd = (
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	fallbackCwd = ctx.cwd,
): ResolvedExecutionCwd => {
	const request: {
		sessionManager: unknown;
		cwd: string;
		allowUnavailable: true;
		result?: unknown;
	} = {
		sessionManager: ctx.sessionManager,
		cwd: ctx.cwd,
		allowUnavailable: true,
	};
	pi.events.emit(RESOLVE_CWD_EVENT, request);
	return parseResolvedCwdResult(request.result) ?? { ok: true, cwd: fallbackCwd };
};
