import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { graphemeSegmenter } from "./visible-text.ts";

export function splitGraphemes(text: string): string[] {
	return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

function truncateGraphemes(text: string, max: number): string {
	if (max <= 0) {
		return "";
	}
	let count = 0;
	let prefixEnd = 0;
	for (const { index } of graphemeSegmenter.segment(text)) {
		if (count === max) {
			return `${text.slice(0, prefixEnd)}…`;
		}
		if (count === max - 1) {
			prefixEnd = index;
		}
		count++;
	}
	return text;
}

function isDisallowedControlCode(code: number): boolean {
	if (code >= 0x7f && code <= 0x9f) {
		return true;
	}
	return code < 0x20 && code !== 0x09 && code !== 0x0a;
}

export function safeDisplayText(text: string): string {
	const normalized = stripTerminalSequences(text).replace(/\r\n?/gu, "\n");
	let out = "";
	for (const char of normalized) {
		const code = char.codePointAt(0) ?? 0;
		if (!isDisallowedControlCode(code)) {
			out += char;
		}
	}
	return out;
}

export function compactPreview(text: string, max = 96): string {
	const preview = safeDisplayText(text).replace(/\s+/gu, " ").trim();
	return truncateGraphemes(preview, max);
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
	assistant: "assistant",
	user: "user",
	toolResult: "tool",
	bashExecution: "bash",
	custom: "custom",
	branchSummary: "branch-summary",
	compactionSummary: "compaction",
};

export function roleLabel(role: string): string {
	const mapped = Object.hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : undefined;
	if (mapped !== undefined) {
		return mapped;
	}
	const label = safeDisplayText(role).replace(/\s+/gu, " ").trim();
	return label === "" ? "message" : label;
}

export function formatTime(timestamp: unknown): string {
	if (typeof timestamp !== "string") {
		return "";
	}
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) {
		return "";
	}
	return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function isPrintableSearchInput(data: string): boolean {
	return (
		data.length > 0 &&
		Array.from(data).every((char) => {
			const code = char.charCodeAt(0);
			return code >= 32 && code !== 127 && !(code >= 0x80 && code <= 0x9f);
		})
	);
}
