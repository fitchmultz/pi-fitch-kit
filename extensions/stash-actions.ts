import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	countLabel,
	errnoCode,
	isBlankDraft,
	latestDraft,
	MAX_STASHED_DRAFTS,
	previewDraft,
	pushDraft,
	withoutDraft,
	stashFile,
	loadDrafts,
} from "./stash-state.ts";
function saveDrafts(file: string, cwd: string, drafts: readonly string[]): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify({ cwd, drafts })}\n`, { mode: 0o600 });
		renameSync(temporary, file);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	}
}

async function updateDrafts(
	cwd: string,
	signal: AbortSignal,
	update: (drafts: string[]) => string[],
): Promise<string[]> {
	const file = stashFile(cwd);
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
	let drafts: string[];
	try {
		signal.throwIfAborted();
		drafts = update(loadDrafts(cwd, file));
		saveDrafts(file, cwd, drafts);
	} finally {
		await rmdir(lock);
	}
	return drafts;
}

async function stashDraft(
	cwd: string,
	ctx: ExtensionContext,
	draft: string,
	signal: AbortSignal,
): Promise<void> {
	const outcome = { dropped: false };
	const drafts = await updateDrafts(cwd, signal, (current) => {
		outcome.dropped = current.length >= MAX_STASHED_DRAFTS;
		return pushDraft(current, draft);
	});
	notify(
		ctx,
		`Stashed ${countLabel(drafts.length)}: ${previewDraft(draft)}${outcome.dropped ? " Oldest draft dropped." : ""}`,
		"info",
	);
}

export async function stashEditor(
	cwd: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<void> {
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
		const confirmed = await ctx.ui.confirm(
			"Replace editor with stashed draft?",
			"This non-TUI client cannot safely merge stashed drafts with existing editor text. Restoring will replace the current editor contents.",
			{ signal: interaction.signal },
		);
		if (interaction.signal.aborted) {
			return;
		}
		if (!confirmed) {
			notify(ctx, "Restore cancelled", "info");
			return;
		}
	}
	await updateDrafts(cwd, interaction.signal, (current) => {
		if (ctx.mode === "rpc" || isBlankDraft(ctx.ui.getEditorText())) {
			ctx.ui.setEditorText(draft);
		} else {
			ctx.ui.pasteToEditor(draft);
		}
		return withoutDraft(current, draft, preferredIndex);
	});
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
	const confirmed = await ctx.ui.confirm("Clear all stashes?", "Delete all stashed drafts?", {
		signal: interaction.signal,
	});
	if (interaction.signal.aborted) {
		return "aborted";
	}
	if (!confirmed) {
		return "kept";
	}
	await updateDrafts(cwd, interaction.signal, () => []);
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
		drafts = await updateDrafts(cwd, interaction.signal, (current) =>
			withoutDraft(current, draft, result.index),
		);
		notify(ctx, `Deleted stashed draft: ${previewDraft(draft)}`, "info");
		selectedIndex = result.index;
	}
}

export async function manageDrafts(
	env: StashSessionEnv,
	onUnsupported: "list" | "restore-latest",
): Promise<void> {
	const { cwd, ctx } = env;
	if (!ctx.hasUI) {
		return;
	}
	const drafts = loadDrafts(cwd);
	if (drafts.length === 0) {
		notify(ctx, "No stashed drafts", "info");
		return;
	}
	await browseDrafts(env, drafts, onUnsupported);
}

export async function restoreLatestOrPick(env: StashSessionEnv): Promise<void> {
	const { cwd, ctx } = env;
	if (!ctx.hasUI) {
		return;
	}
	const drafts = loadDrafts(cwd);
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

export async function runStashCommand(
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
		if (!signal.aborted && ctx.hasUI && isBlankDraft(ctx.ui.getEditorText())) {
			ctx.ui.setEditorText(args);
		}
		throw error;
	}
}
