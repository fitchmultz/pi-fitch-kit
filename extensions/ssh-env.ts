const REMOTE_ENV_KEYS = ["SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT", "MOSH_CONNECTION"] as const;

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		env["PI_CLIPBOARD_OSC52"] === "1" ||
		REMOTE_ENV_KEYS.some((key) => (env[key] ?? "").trim() !== "")
	);
}
