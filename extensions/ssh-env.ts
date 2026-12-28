const SSH_ENV_KEYS = ["SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT"] as const;

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return SSH_ENV_KEYS.some((key) => (env[key] ?? "").trim() !== "");
}
