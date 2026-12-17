import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { EXECUTION_CWD_CHANGED_EVENT, resolveExecutionCwd } from "./execution-cwd.ts";
import { countLabel, errnoCode, isRecord, loadDrafts } from "./stash-state.ts";

export const DEFAULT_SHORTCUTS = {
	stash: "ctrl+shift+s",
	restore: "ctrl+shift+r",
} satisfies Record<string, KeyId>;

export interface StashShortcutsConfig {
	shortcuts?: {
		stash?: KeyId | false;
		restore?: KeyId | false;
	};
}

export function stashConfigFile(agentDir: string = getAgentDir()): string {
	return join(agentDir, "pi-stash.json");
}

function resolveShortcut(
	value: unknown,
	fallback: KeyId,
	name: string,
	file: string,
): KeyId | false {
	if (value === undefined) {
		return fallback;
	}
	if (value === false) {
		return false;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-007: Pi exposes no keybinding-ID parser; forward the configured string to Pi's matcher.
		return value as KeyId;
	}
	throw new Error(`Invalid shortcuts.${name} in ${file}: expected a keybinding string or false`);
}

function readConfig(file: string): unknown {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if (errnoCode(error) !== "ENOENT") {
			throw error;
		}
		return undefined;
	}
	try {
		return JSON.parse(raw);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to parse ${file}: ${message}`, { cause: error });
	}
}

export function resolveShortcuts(agentDir: string = getAgentDir()): {
	stash: KeyId | false;
	restore: KeyId | false;
} {
	const file = stashConfigFile(agentDir);
	const parsed = readConfig(file);
	if (parsed === undefined) {
		return { ...DEFAULT_SHORTCUTS };
	}
	if (!isRecord(parsed)) {
		throw new Error(`Invalid config in ${file}: expected a JSON object`);
	}
	const shortcuts = "shortcuts" in parsed ? parsed.shortcuts : undefined;
	if (shortcuts === undefined || shortcuts === null) {
		return { ...DEFAULT_SHORTCUTS };
	}
	if (!isRecord(shortcuts)) {
		throw new Error(`Invalid shortcuts in ${file}: expected an object`);
	}
	return {
		stash: resolveShortcut(shortcuts.stash, DEFAULT_SHORTCUTS.stash, "stash", file),
		restore: resolveShortcut(shortcuts.restore, DEFAULT_SHORTCUTS.restore, "restore", file),
	};
}

function activeStashCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
	const resolved = resolveExecutionCwd(pi, ctx, ctx.cwd);
	if (!resolved.ok) {
		throw new Error(resolved.error);
	}
	return resolved.cwd;
}

function updateStatus(ctx: ExtensionContext, count: number): void {
	if (!ctx.hasUI) {
		return;
	}
	ctx.ui.setStatus(
		"pi-stash",
		count === 0 ? undefined : ctx.ui.theme.fg("accent", `📦 ${countLabel(count)}`),
	);
}

export default function stashExtension(pi: ExtensionAPI): void {
	let generation = 0;
	let sessionController = new AbortController();
	let pendingInteraction: AbortController | undefined;
	let pendingOperation: Promise<null> = Promise.resolve(null);
	let statusCwd: string | undefined;
	let lastContext: ExtensionContext | undefined;
	let unsubscribeCwdChange: (() => void) | undefined;

	const refreshStatus = (ctx: ExtensionContext, force = false): void => {
		lastContext = ctx;
		if (!ctx.hasUI) {
			return;
		}
		const resolved = resolveExecutionCwd(pi, ctx);
		const cwd = resolved.ok ? resolved.cwd : undefined;
		if (!force && cwd === statusCwd) {
			return;
		}
		statusCwd = cwd;
		let count = 0;
		try {
			count = cwd === undefined ? 0 : loadDrafts(cwd).length;
		} catch {
			// Commands still report storage errors; status must not display a previous count.
		}
		updateStatus(ctx, count);
	};

	const ensureCwdSubscription = (): void => {
		if (unsubscribeCwdChange !== undefined) {
			return;
		}
		unsubscribeCwdChange = pi.events.on(EXECUTION_CWD_CHANGED_EVENT, () => {
			if (lastContext !== undefined) {
				refreshStatus(lastContext);
			}
		});
	};
	ensureCwdSubscription();

	const enqueue = (
		ctx: ExtensionContext,
		operation: (signal: AbortSignal) => Promise<void>,
	): Promise<void> => {
		const requestedGeneration = generation;
		const { signal } = sessionController;
		const run = async (): Promise<void> => {
			if (requestedGeneration !== generation) {
				return;
			}
			try {
				await operation(signal);
			} catch (error) {
				if (!signal.aborted) {
					throw error;
				}
			} finally {
				if (!signal.aborted) {
					refreshStatus(ctx, true);
				}
			}
		};
		const result = pendingOperation.then(run, run);
		// The serialization token settles to null regardless of outcome so later enqueues always run.
		const settle = (): null => null;
		pendingOperation = result.then(settle, settle);
		return result;
	};

	const enqueueInteraction = (
		ctx: ExtensionContext,
		operation: (interaction: AbortController) => Promise<void>,
	): Promise<void> =>
		enqueue(ctx, async () => {
			const interaction = new AbortController();
			pendingInteraction = interaction;
			try {
				await operation(interaction);
			} finally {
				if (pendingInteraction === interaction) {
					pendingInteraction = undefined;
					// Native disposal can cancel before the host emits session_shutdown.
					if (interaction.signal.aborted) {
						generation++;
					}
				}
			}
		});

	const reset = (): void => {
		generation++;
		sessionController.abort();
		sessionController = new AbortController();
		pendingInteraction?.abort();
		pendingInteraction = undefined;
	};

	pi.on("session_shutdown", (_event, ctx) => {
		reset();
		lastContext = undefined;
		statusCwd = undefined;
		unsubscribeCwdChange?.();
		unsubscribeCwdChange = undefined;
		updateStatus(ctx, 0);
	});

	pi.on("session_tree", (_event, ctx) => {
		reset();
		refreshStatus(ctx, true);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName === "change_dir") {
			refreshStatus(ctx);
		}
	});

	pi.on("before_agent_start", (_event, ctx) => {
		refreshStatus(ctx);
	});

	const shortcuts = resolveShortcuts();

	if (shortcuts.stash !== false) {
		pi.registerShortcut(shortcuts.stash, {
			description: "Stash the current draft and clear the editor",
			handler: async (ctx) => {
				const cwd = activeStashCwd(pi, ctx);
				await enqueue(ctx, async (signal) =>
					(await import("./stash-actions.ts")).stashEditor(cwd, ctx, signal),
				);
			},
		});
	}

	if (shortcuts.restore !== false) {
		pi.registerShortcut(shortcuts.restore, {
			description: "Restore the latest stashed draft, or pick from multiple drafts",
			handler: async (ctx) => {
				const cwd = activeStashCwd(pi, ctx);
				await enqueueInteraction(ctx, async (interaction) =>
					(await import("./stash-actions.ts")).restoreLatestOrPick({ cwd, ctx, interaction }),
				);
			},
		});
	}

	pi.registerCommand("stash", {
		description: "Stash the current editor draft, or stash the provided text",
		handler: async (args, ctx) => {
			const cwd = activeStashCwd(pi, ctx);
			await enqueue(ctx, async (signal) =>
				(await import("./stash-actions.ts")).runStashCommand(cwd, args, ctx, signal),
			);
		},
	});

	pi.registerCommand("stash-list", {
		description: "Browse stashed drafts, restore one, delete one, or clear all",
		handler: async (_args, ctx) => {
			refreshStatus(ctx, true);
			const cwd = activeStashCwd(pi, ctx);
			await enqueueInteraction(ctx, async (interaction) =>
				(await import("./stash-actions.ts")).manageDrafts({ cwd, ctx, interaction }, "list"),
			);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		reset();
		lastContext = ctx;
		ensureCwdSubscription();
		refreshStatus(ctx, true);
	});
}
