export type ShellCall = {
	command: string;
	cwd?: string;
};

/** Extracts the shell command and optional `cwd` override from `bash` or `background_command`. */
export function extractShellCall(name: string, args: unknown): ShellCall | undefined {
	if (
		typeof args !== "object" ||
		args === null ||
		!("command" in args) ||
		typeof args.command !== "string"
	) {
		return undefined;
	}
	if (name === "bash") {
		return { command: args.command };
	}
	// Fitch Pi's detached shell tool. Only start (or omitted action) launches a command.
	if (
		name !== "background_command" ||
		("action" in args && args.action !== undefined && args.action !== "start")
	) {
		return undefined;
	}
	return "cwd" in args && typeof args.cwd === "string" && args.cwd.length > 0
		? { command: args.command, cwd: args.cwd }
		: { command: args.command };
}
