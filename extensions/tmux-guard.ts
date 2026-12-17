import { isAbsolute } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { resolveAgainstDir, resolveExecutionCwd } from "./execution-cwd.ts";
import { FAST_TRIGGER_RE } from "./tmux-guard-trigger.ts";

/** Inspects script source using `unbash` for shell-string subprocess calls and shared tmux argv checks. */
export const inspectScriptSource = async (
	source: string,
	label: string,
	cwd = process.cwd(),
	depth = 0,
): Promise<string | undefined> => {
	const { inspectScriptWithCwds } = await import("./tmux-guard-inspect.ts");
	return await inspectScriptWithCwds(source, label, [cwd], depth);
};

/** Parses a shell command with `unbash` and returns a refusal reason if it kills an unisolated tmux server. */
export const inspectShellCommand = async (
	command: string,
	cwd: string,
	depth = 0,
): Promise<string | undefined> => {
	if (!FAST_TRIGGER_RE.test(command)) {
		return undefined;
	}
	const { inspectTriggeredShell } = await import("./tmux-guard-inspect.ts");
	return await inspectTriggeredShell(command, [cwd], depth);
};

type ShellCall = { command: string; cwdOverride: string | undefined };

/** Extracts the shell command and optional `cwd` override from `bash` or `background_command`. */
const shellCall = (event: ToolCallEvent): ShellCall | undefined => {
	if (isToolCallEventType("bash", event)) {
		return { command: event.input.command, cwdOverride: undefined };
	}
	// Fitch Pi's detached shell tool. Its status and cancel calls carry no command.
	if (
		isToolCallEventType<"background_command", { command?: unknown; cwd?: unknown }>(
			"background_command",
			event,
		) &&
		typeof event.input.command === "string"
	) {
		const { cwd } = event.input;
		return {
			command: event.input.command,
			cwdOverride: typeof cwd === "string" && cwd.length > 0 ? cwd : undefined,
		};
	}
	return undefined;
};

const resolveCallTargetDir = (
	resolved: ReturnType<typeof resolveExecutionCwd>,
	fallbackCwd: string,
	cwdOverride: string | undefined,
): { ok: true; cwd: string } | { ok: false; reason: string } => {
	if (cwdOverride !== undefined && (isAbsolute(cwdOverride) || cwdOverride.startsWith("~"))) {
		return { ok: true, cwd: resolveAgainstDir(fallbackCwd, cwdOverride) };
	}
	if (!resolved.ok) {
		return { ok: false, reason: `Blocked: ${resolved.error}` };
	}
	const target =
		cwdOverride === undefined ? resolved.cwd : resolveAgainstDir(resolved.cwd, cwdOverride);
	return { ok: true, cwd: target };
};

/**
 * Refuses shell tool calls that kill an unisolated tmux server (`tmux kill-server`,
 * `tmux kill-session -a`, `pkill tmux`, `killall tmux`), including inside `sh -c`, `eval`,
 * `trap`, `env -S`, `xargs`, inline scripts, heredocs, and local script files executed by
 * `bun`/`node`/`python` across `pi-change-working-dir`, `cd`, `env -C`, and `background_command(cwd)`.
 *
 * Explicit non-default socket isolation (`-L <unique-name>` or `-S <temp-socket-path>`) passes.
 * `TMUX_TMPDIR` alone is intentionally NOT treated as safe because `TMUX` overrides it and
 * runtimes such as `Bun.spawnSync` ignore `process.env` mutations unless `env` is passed.
 */
export default function tmuxGuard(pi: ExtensionAPI): void {
	const inspectCall = async (call: ShellCall, ctx: ExtensionContext) => {
		const resolved = resolveExecutionCwd(pi, ctx);
		const target = resolveCallTargetDir(resolved, ctx.cwd, call.cwdOverride);
		const tracker = { usedRelativeLookup: false };
		const { inspectTriggeredShell } = await import("./tmux-guard-inspect.ts");
		const directHit = await inspectTriggeredShell(
			call.command,
			[target.ok ? target.cwd : ctx.cwd],
			0,
			() => {
				tracker.usedRelativeLookup = true;
			},
		);
		if (directHit !== undefined) {
			return { block: true, reason: directHit };
		}
		if (!target.ok && tracker.usedRelativeLookup) {
			return { block: true, reason: target.reason };
		}
		return;
	};

	pi.on("tool_call", (event, ctx) => {
		const call = shellCall(event);
		if (call !== undefined && FAST_TRIGGER_RE.test(call.command)) {
			return inspectCall(call, ctx);
		}
		return;
	});
}
