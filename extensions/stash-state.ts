import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
} from "@earendil-works/pi-tui";

export function stashFile(cwd: string): string {
	const key = hash("sha256", cwd, "hex").slice(0, 16);
	return join(getAgentDir(), "pi-stash", `${key}.json`);
}

export function loadDrafts(cwd: string, file: string = stashFile(cwd)): string[] {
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
	const drafts = readDrafts(JSON.parse(text));
	if (drafts === undefined) {
		throw new Error(`Invalid stash file: ${file}`);
	}
	return drafts;
}

export const MAX_STASHED_DRAFTS = 10;

export function isBlankDraft(text: string | undefined): boolean {
	return text === undefined || text.trim().length === 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errnoCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("code" in error)) {
		return undefined;
	}
	const { code } = error;
	return typeof code === "string" ? code : undefined;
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
	const flattened = replaceControlCharacters(stripTerminalSequences(draft))
		.replace(/\s+/g, " ")
		.trim();
	return stripTerminalSequences(truncateToWidth(flattened, maxLength, "…"));
}

export function countLabel(count: number): string {
	return count === 1 ? "1 draft" : `${count} drafts`;
}
