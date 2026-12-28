import { hash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAbortError } from "./errno.ts";
import { getAgentDir, resolveAgentDir } from "./host.ts";
import type { KeyId } from "@earendil-works/pi-tui";
import { EXECUTION_CWD_CHANGED_EVENT, resolveExecutionCwd } from "./execution-cwd.ts";
import {
	countLabel,
	errnoCode,
	isBlankDraft,
	isRecord,
	latestDraft,
	MAX_STASHED_DRAFTS,
	previewDraft,
	pushDraft,
	readDrafts,
	withoutDraft,
} from "./stash-state.ts";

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
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length > 0) {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-007: Pi exposes no keybinding-ID parser; forward the configured string to Pi's matcher.
			return trimmed as KeyId;
		}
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

function stashFile(cwd: string, agentDir: string = getAgentDir()): string {
	const key = hash("sha256", cwd, "hex").slice(0, 16);
	return join(agentDir, "pi-stash", `${key}.json`);
}

function loadDrafts(file: string): string[] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if (errnoCode(error) !== "ENOENT") {
			throw error;
		}
		return [];
	}
	// Refuse to overwrite a file we cannot read back; it may hold the user's only copy of a draft.
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid stash file ${file}: ${message}`, { cause: error });
	}
	const drafts = readDrafts(parsed);
	if (drafts === undefined) {
		throw new Error(`Invalid stash file: ${file}`);
	}
	return drafts;
}

function saveDrafts(file: string, cwd: string, drafts: readonly string[]): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify({ cwd, drafts })}\n`, { mode: 0o600 });
		renameSync(temporary, file);
	} finally {
		rmSync(temporary, { force: true });
	}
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

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	}
}

async function withStashLock<T>(file: string, signal: AbortSignal, run: () => T): Promise<T> {
	const lock = `${file}.lock`;
	await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		try {
			await mkdir(lock, { mode: 0o700 });
			break;
		} catch (error) {
			if (errnoCode(error) !== "EEXIST") {
				throw error;
			}
			if (attempt === 50) {
				throw new Error(
					`Stash is locked. If a crash left the lock behind, close every Pi process using this agent directory, then remove the empty lock directory ${lock}.`,
					{ cause: error },
				);
			}
			// Only mkdir grants ownership. Never reclaim by age: the owner may just be paused.
			await delay(20, undefined, { signal });
		}
	}
	try {
		signal.throwIfAborted();
		return run();
	} finally {
		await rmdir(lock);
	}
}

async function updateDrafts(
	cwd: string,
	agentDir: string,
	signal: AbortSignal,
	update: (drafts: string[]) => string[],
): Promise<string[]> {
	const file = stashFile(cwd, agentDir);
	return await withStashLock(file, signal, () => {
		const drafts = update(loadDrafts(file));
		saveDrafts(file, cwd, drafts);
		return drafts;
	});
}

async function stashDraft(
	cwd: string,
	ctx: ExtensionContext,
	draft: string,
	signal: AbortSignal,
): Promise<void> {
	const outcome = { dropped: false };
	const drafts = await updateDrafts(cwd, resolveAgentDir(ctx), signal, (current) => {
		outcome.dropped = current.length >= MAX_STASHED_DRAFTS;
		return pushDraft(current, draft);
	});
	notify(
		ctx,
		`Stashed ${countLabel(drafts.length)}: ${previewDraft(draft)}${outcome.dropped ? " Oldest draft dropped." : ""}`,
		"info",
	);
}

async function stashEditor(cwd: string, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	if (!ctx.hasUI) {
		return;
	}
	const draft = ctx.ui.getEditorText();
	if (isBlankDraft(draft)) {
		notify(ctx, "Nothing to stash", "warning");
		return;
	}
	await stashDraft(cwd, ctx, draft, signal);
	if (!signal.aborted && ctx.ui.getEditorText() === draft) {
		ctx.ui.setEditorText("");
	}
}

type StashSessionEnv = {
	cwd: string;
	ctx: ExtensionContext;
	interaction: AbortController;
};

function deliverDraftToEditor(
	ctx: ExtensionContext,
	previousEditorText: string,
	draft: string,
): void {
	if (isBlankDraft(previousEditorText)) {
		ctx.ui.setEditorText(draft);
	} else {
		ctx.ui.pasteToEditor(draft);
	}
}

function rollbackOrWarn(
	ctx: ExtensionContext,
	previousEditorText: string,
	draft: string,
	saveError: unknown,
): void {
	if (ctx.mode === "tui") {
		try {
			ctx.ui.setEditorText(previousEditorText);
			return;
		} catch {
			// Rollback failed; keep the durable stash copy and warn below.
		}
	}
	const reason = saveError instanceof Error ? saveError.message : String(saveError);
	notify(
		ctx,
		`Draft delivered to editor, but removing it from stash failed (${reason}); kept in stash: ${previewDraft(draft)}`,
		"warning",
	);
}

async function restoreRpcDraft(
	cwd: string,
	ctx: ExtensionContext,
	draft: string,
	interaction: AbortController,
	preferredIndex?: number,
): Promise<void> {
	const { signal } = interaction;
	let confirmed: boolean;
	try {
		confirmed = await ctx.ui.confirm(
			"Replace editor with stashed draft?",
			"This non-TUI client cannot safely merge stashed drafts with existing editor text. Restoring will replace the current editor contents and keep the draft in stash because RPC delivery is unacknowledged.",
			{ signal },
		);
	} catch (error) {
		if (signal.aborted || isAbortError(error)) {
			interaction.abort();
			return;
		}
		throw error;
	}
	if (signal.aborted) {
		return;
	}
	if (!confirmed) {
		notify(ctx, "Restore cancelled", "info");
		return;
	}
	const current = loadDrafts(stashFile(cwd, resolveAgentDir(ctx)));
	if (withoutDraft(current, draft, preferredIndex).length === current.length) {
		notify(ctx, "Draft is no longer in stash", "warning");
		return;
	}
	ctx.ui.setEditorText(draft);
	notify(
		ctx,
		`Sent draft to RPC editor and kept it in stash (RPC delivery is unacknowledged): ${previewDraft(draft)}`,
		"info",
	);
}

async function restoreDraft(
	env: StashSessionEnv,
	draft: string,
	preferredIndex?: number,
): Promise<void> {
	const { cwd, ctx, interaction } = env;
	if (!ctx.hasUI) {
		return;
	}
	if (ctx.mode === "rpc") {
		await restoreRpcDraft(cwd, ctx, draft, interaction, preferredIndex);
		return;
	}
	const file = stashFile(cwd, resolveAgentDir(ctx));
	// Keep the durable stash copy intact until editor delivery succeeds; roll back editor on save failure.
	const missing = await withStashLock(file, interaction.signal, () => {
		const current = loadDrafts(file);
		const nextDrafts = withoutDraft(current, draft, preferredIndex);
		if (nextDrafts.length === current.length) {
			return true;
		}
		const previousEditorText = ctx.ui.getEditorText();
		deliverDraftToEditor(ctx, previousEditorText, draft);
		try {
			saveDrafts(file, cwd, nextDrafts);
		} catch (error) {
			rollbackOrWarn(ctx, previousEditorText, draft, error);
			throw error;
		}
		return false;
	});
	if (missing) {
		notify(ctx, "Draft is no longer in stash", "warning");
		return;
	}
	notify(ctx, `Restored draft: ${previewDraft(draft)}`, "info");
}

async function handleUnsupportedClient(
	env: StashSessionEnv,
	drafts: readonly string[],
	onUnsupported: "list" | "restore-latest",
): Promise<void> {
	const { ctx } = env;
	if (onUnsupported === "restore-latest") {
		notify(
			ctx,
			"Stash picker unavailable in this client; using the latest stash for restore.",
			"info",
		);
		const latest = latestDraft(drafts);
		if (latest !== undefined) {
			await restoreDraft(env, latest);
		}
		return;
	}
	const summary = drafts
		.map((draft, index) => `${index + 1}. ${previewDraft(draft, 64)}`)
		.join("\n");
	notify(ctx, `Stashed drafts (latest first):\n${summary}`, "info");
}

async function clearStashes(env: StashSessionEnv): Promise<"cleared" | "kept" | "aborted"> {
	const { cwd, ctx, interaction } = env;
	if (!ctx.hasUI) {
		return "kept";
	}
	let confirmed: boolean;
	try {
		confirmed = await ctx.ui.confirm("Clear all stashes?", "Delete all stashed drafts?", {
			signal: interaction.signal,
		});
	} catch (error) {
		if (interaction.signal.aborted || isAbortError(error)) {
			interaction.abort();
			return "aborted";
		}
		throw error;
	}
	if (interaction.signal.aborted) {
		return "aborted";
	}
	if (!confirmed) {
		return "kept";
	}
	await updateDrafts(cwd, resolveAgentDir(ctx), interaction.signal, () => []);
	notify(ctx, "Cleared stashed drafts", "info");
	return "cleared";
}

async function browseDrafts(
	env: StashSessionEnv,
	initialDrafts: readonly string[],
	onUnsupported: "list" | "restore-latest",
): Promise<void> {
	const { cwd, ctx, interaction } = env;
	const { showDraftPicker } = await import("./stash-picker.ts");
	let drafts = [...initialDrafts];
	let selectedIndex = 0;
	while (drafts.length > 0) {
		const result = await showDraftPicker(ctx, drafts, selectedIndex, interaction);
		if (interaction.signal.aborted || result.action === "cancel") {
			return;
		}
		if (result.action === "unsupported") {
			await handleUnsupportedClient(env, drafts, onUnsupported);
			return;
		}
		if (result.action === "clear") {
			if ((await clearStashes(env)) !== "kept") {
				return;
			}
			continue;
		}
		const draft = drafts[result.index];
		if (draft === undefined) {
			notify(ctx, "No stashed draft at that position", "warning");
			selectedIndex = 0;
			continue;
		}
		if (result.action === "restore") {
			await restoreDraft(env, draft, result.index);
			return;
		}
		drafts = await updateDrafts(cwd, resolveAgentDir(ctx), interaction.signal, (current) =>
			withoutDraft(current, draft, result.index),
		);
		notify(ctx, `Deleted stashed draft: ${previewDraft(draft)}`, "info");
		selectedIndex = result.index;
	}
}

async function manageDrafts(
	env: StashSessionEnv,
	onUnsupported: "list" | "restore-latest",
): Promise<void> {
	const { cwd, ctx } = env;
	if (!ctx.hasUI) {
		return;
	}
	const drafts = loadDrafts(stashFile(cwd, resolveAgentDir(ctx)));
	if (drafts.length === 0) {
		notify(ctx, "No stashed drafts", "info");
		return;
	}
	await browseDrafts(env, drafts, onUnsupported);
}

async function restoreLatestOrPick(env: StashSessionEnv): Promise<void> {
	const { cwd, ctx } = env;
	if (!ctx.hasUI) {
		return;
	}
	const drafts = loadDrafts(stashFile(cwd, resolveAgentDir(ctx)));
	if (drafts.length === 0) {
		notify(ctx, "No stashed drafts", "warning");
		return;
	}
	const latest = latestDraft(drafts);
	if (latest === undefined) {
		return;
	}
	if (drafts.length === 1) {
		await restoreDraft(env, latest);
		return;
	}
	await browseDrafts(env, drafts, "restore-latest");
}

async function runStashCommand(
	cwd: string,
	args: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<void> {
	if (args.length === 0) {
		await stashEditor(cwd, ctx, signal);
		return;
	}
	if (isBlankDraft(args)) {
		notify(ctx, "Nothing to stash", "warning");
		return;
	}
	try {
		await stashDraft(cwd, ctx, args, signal);
	} catch (error) {
		if (
			!signal.aborted &&
			ctx.hasUI &&
			ctx.mode !== "rpc" &&
			isBlankDraft(ctx.ui.getEditorText())
		) {
			ctx.ui.setEditorText(args);
		}
		throw error;
	}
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
		const agentDir = resolveAgentDir(ctx);
		const resolved = resolveExecutionCwd(pi, ctx);
		const cwd = resolved.ok ? resolved.cwd : undefined;
		const key = cwd === undefined ? undefined : `${agentDir}\0${cwd}`;
		if (!force && key === statusCwd) {
			return;
		}
		statusCwd = key;
		let count = 0;
		try {
			count = cwd === undefined ? 0 : loadDrafts(stashFile(cwd, agentDir)).length;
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
				if (!signal.aborted && requestedGeneration === generation) {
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

	let shortcuts: { stash: KeyId | false; restore: KeyId | false };
	let configWarning: string | undefined;
	try {
		shortcuts = resolveShortcuts();
	} catch (error) {
		shortcuts = { ...DEFAULT_SHORTCUTS };
		configWarning = error instanceof Error ? error.message : String(error);
	}

	if (shortcuts.stash !== false) {
		pi.registerShortcut(shortcuts.stash, {
			description: "Stash the current draft and clear the editor",
			handler: async (ctx) => {
				const cwd = activeStashCwd(pi, ctx);
				await enqueue(ctx, (signal) => stashEditor(cwd, ctx, signal));
			},
		});
	}

	if (shortcuts.restore !== false) {
		pi.registerShortcut(shortcuts.restore, {
			description: "Restore the latest stashed draft, or pick from multiple drafts",
			handler: async (ctx) => {
				const cwd = activeStashCwd(pi, ctx);
				await enqueueInteraction(ctx, (interaction) =>
					restoreLatestOrPick({ cwd, ctx, interaction }),
				);
			},
		});
	}

	pi.registerCommand("stash", {
		description: "Stash the current editor draft, or stash the provided text",
		handler: async (args, ctx) => {
			const cwd = activeStashCwd(pi, ctx);
			await enqueue(ctx, (signal) => runStashCommand(cwd, args, ctx, signal));
		},
	});

	pi.registerCommand("stash-list", {
		description: "Browse stashed drafts, restore one, delete one, or clear all",
		handler: async (_args, ctx) => {
			refreshStatus(ctx, true);
			const cwd = activeStashCwd(pi, ctx);
			await enqueueInteraction(ctx, (interaction) =>
				manageDrafts({ cwd, ctx, interaction }, "list"),
			);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		reset();
		lastContext = ctx;
		ensureCwdSubscription();
		refreshStatus(ctx, true);
		if (configWarning !== undefined) {
			notify(ctx, `${configWarning}; using default stash shortcuts`, "warning");
			configWarning = undefined;
		}
	});
}
