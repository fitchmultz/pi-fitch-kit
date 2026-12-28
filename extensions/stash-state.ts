import { basename } from "node:path";
import { tui } from "./host.ts";

export const MAX_STASHED_DRAFTS = 10;

export function isBlankDraft(text: string | undefined): boolean {
	return text === undefined || text.trim().length === 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function readDrafts(snapshot: unknown): string[] | undefined {
	if (!isRecord(snapshot) || !("drafts" in snapshot)) {
		return undefined;
	}
	const { drafts } = snapshot;
	return isStringArray(drafts) ? [...drafts] : undefined;
}

export function pushDraft(
	drafts: readonly string[],
	draft: string,
	limit = MAX_STASHED_DRAFTS,
): string[] {
	return [draft, ...drafts].slice(0, limit);
}

export function withoutDraft(
	drafts: readonly string[],
	draft: string,
	preferredIndex?: number,
): string[] {
	if (preferredIndex !== undefined && drafts[preferredIndex] === draft) {
		return drafts.toSpliced(preferredIndex, 1);
	}
	const index = drafts.indexOf(draft);
	return index < 0 ? [...drafts] : drafts.toSpliced(index, 1);
}

export function latestDraft(drafts: readonly string[]): string | undefined {
	return drafts.at(0);
}

export function clampSelectedIndex(index: number, length: number): number {
	if (length <= 0) {
		return 0;
	}
	return Math.max(0, Math.min(index, length - 1));
}

export function previewDraft(draft: string, maxLength = 72): string {
	const { replaceControlCharacters, stripTerminalSequences, truncateToWidth } = tui();
	const flattened = replaceControlCharacters(stripTerminalSequences(draft))
		.replace(/\s+/g, " ")
		.trim();
	return stripTerminalSequences(truncateToWidth(flattened, maxLength, "…"));
}

export function countLabel(count: number): string {
	return count === 1 ? "1 draft" : `${count} drafts`;
}

/** Compact scope label for a stash keyed by its active working directory. */
export function compactCwdScope(cwd: string): string {
	const base = basename(cwd);
	return base === "" ? cwd : base;
}
