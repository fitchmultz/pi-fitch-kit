import {
	type ExtensionAPI,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { inspectShellCommand } from "./tmux-guard-inspect.ts";

/** The command of a call that hands one to the shell. */
const shellCommand = (event: ToolCallEvent): string | undefined => {
	if (isToolCallEventType("bash", event)) {
		return event.input.command;
	}
	// Fitch Pi's detached shell tool. Its status and cancel calls carry no command.
	if (
		isToolCallEventType<"background_command", { command?: unknown }>("background_command", event) &&
		typeof event.input.command === "string"
	) {
		return event.input.command;
	}
	return undefined;
};

/**
 * Refuses shell tool calls that kill an unisolated tmux server (`tmux kill-server`,
 * `tmux kill-session -a`, `pkill tmux`, `killall tmux`), including inside `sh -c`, `eval`,
 * `trap`, inline scripts, heredocs, and local script files executed by `bun`/`node`/`python`.
 *
 * Explicit non-default socket isolation (`-L <unique-name>` or `-S <temp-socket-path>`) passes.
 * `TMUX_TMPDIR` alone is intentionally NOT treated as safe because `TMUX` overrides it and
 * runtimes such as `Bun.spawnSync` ignore `process.env` mutations unless `env` is passed.
 */
export default function tmuxGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		const command = shellCommand(event);
		if (command === undefined) {
			return;
		}
		const reason = await inspectShellCommand(command, ctx.cwd);
		if (reason === undefined) {
			return;
		}
		return { block: true, reason };
	});
}
