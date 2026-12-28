import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

/** The command of a call that hands one to the shell. */
const shellCommand = (event: ToolCallEvent): string | undefined => {
	if (
		(event.toolName === "bash" || event.toolName === "background_command") &&
		typeof event.input.command === "string"
	) {
		return event.input.command;
	}
	return undefined;
};

/** Defer the parser until a shell call actually contains a backtick. */
export async function inspectBacktickCommand(command: string): Promise<string | undefined> {
	if (!command.includes("`")) {
		return undefined;
	}
	try {
		const inspector = await import("./backtick-guard-inspect.ts");
		return inspector.inspectBacktickCommand(command);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `Blocked: bash parser unavailable (${message}). Nothing ran. Use $(...) or a quoted heredoc instead of backticks.`;
	}
}

/**
 * Refuses a shell tool call whose command contains a backtick command substitution.
 *
 * Text inside a double-quoted shell argument is still expanded, so a Markdown code span such as
 * `env` runs as a command and its output replaces the span. The unbash Bash 5.3 parser decides what
 * bash would run: backticks in single quotes, quoted heredocs, comments, and escapes pass.
 */
export default function backtickGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event) => {
		const command = shellCommand(event);
		if (command === undefined) {
			return;
		}
		const reason = await inspectBacktickCommand(command);
		if (reason === undefined) {
			return;
		}
		return { block: true, reason };
	});
}
