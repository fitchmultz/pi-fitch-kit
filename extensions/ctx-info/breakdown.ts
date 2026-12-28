/**
 * Pure context-composition logic for the /ctx command.
 * Structural input types keep this module unit-testable with node:test; display
 * labels are sanitized via pi-tui's stripTerminalSequences and replaceControlCharacters.
 * Per-message totals come from pi's estimateTokens; category splits use the same chars/4 heuristic.
 */
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";

export function sanitizeLabel(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}

export interface ContentBlock {
	type: string;
	text?: string;
	textSignature?: string;
	thinking?: string;
	thinkingSignature?: string;
	name?: string;
	arguments?: unknown;
	thoughtSignature?: string;
}

export interface MessageLike {
	role: string;
	/** pi's estimateTokens for the whole message. */
	tokens: number;
	customType?: string;
	content?: string | ContentBlock[];
	excludeFromContext?: boolean;
	toolName?: string;
}

export interface ContextFileLike {
	path: string;
	content: string;
}

export interface SkillLike {
	name: string;
	description?: string;
}

export interface ToolLike {
	name: string;
	description?: string;
	parameters?: unknown;
}

export interface BreakdownInput {
	systemPrompt: string;
	contextFiles: ContextFileLike[];
	skills: SkillLike[];
	/** Exact rendered project-context section text when known. */
	projectContextSection?: string;
	/** Exact rendered skills section or formatted prompt text when known. */
	skillsSection?: string;
	/** All structured sections Pi will give the model, including extension contributions. */
	sections?: Readonly<Record<string, string | null>>;
	/** Active tools only — inactive tool schemas are not sent. */
	tools: ToolLike[];
	/** Messages from Pi's native context-entry projection. */
	messages: MessageLike[];
}

export interface SubRow {
	label: string;
	tokens: number;
}

export interface CategoryRow {
	key: string;
	label: string;
	tokens: number;
	/** Compact sub-rows for the collapsed view. */
	subs: SubRow[];
	/** Full per-item sub-rows for the expanded view. */
	expandedSubs: SubRow[];
}

export interface LargestEntry {
	label: string;
	tokens: number;
}

export interface Breakdown {
	categories: CategoryRow[];
	largest: LargestEntry[];
	estimatedTotal: number;
}

const tokensOf = (text: string): number => Math.ceil(text.length / 4);

const CATEGORY_ORDER = [
	"system",
	"tools",
	"user",
	"assistant",
	"thinking",
	"toolcalls",
	"toolresults",
	"custom",
	"summaries",
	"bash",
] as const;

const CATEGORY_LABELS: Record<string, string> = {
	system: "System prompt",
	tools: "Tool definitions",
	user: "User messages",
	assistant: "Assistant text",
	thinking: "Thinking",
	toolcalls: "Tool calls",
	toolresults: "Tool results",
	custom: "Extension messages",
	summaries: "Summaries",
	bash: "Bash executions",
};

type AddTokens = (key: string, tokens: number) => void;

function sectionSubRow(
	rows: readonly SubRow[],
	sectionText: string | undefined,
	countedPrefix: string,
	bareLabel: string,
): SubRow | undefined {
	const tokens =
		sectionText !== undefined
			? tokensOf(sectionText)
			: rows.reduce((sum, row) => sum + row.tokens, 0);
	if (tokens === 0 && (sectionText !== undefined || rows.length === 0)) {
		return undefined;
	}
	return {
		label: rows.length > 0 ? `${countedPrefix} ×${rows.length}` : bareLabel,
		tokens,
	};
}

/** Compact and full sub-rows for the system-prompt category (context files and skills). */
function buildSystemRows(input: BreakdownInput): { subs: SubRow[]; expandedSubs: SubRow[] } {
	const fileRows = input.contextFiles
		.map((f) => ({
			label: sanitizeLabel(f.path.split("/").slice(-2).join("/")),
			tokens: tokensOf(f.content),
		}))
		.sort((a, b) => b.tokens - a.tokens);
	const skillRows = input.skills
		.map((s) => ({
			label: sanitizeLabel(s.name),
			tokens: tokensOf(s.name + (s.description ?? "")),
		}))
		.sort((a, b) => b.tokens - a.tokens);
	const subs = [
		sectionSubRow(fileRows, input.projectContextSection, "context files", "project context"),
		sectionSubRow(skillRows, input.skillsSection, "skills", "skills"),
	].filter((row): row is SubRow => row !== undefined);
	const sectionRows = Object.entries(input.sections ?? {}).flatMap(([name, text]) => {
		if (text === null || text.length === 0) {
			return [];
		}
		if (
			(name === "project_context" && fileRows.length > 0) ||
			(name === "skills" && skillRows.length > 0)
		) {
			return [];
		}
		return [{ label: sanitizeLabel(name), tokens: tokensOf(text) }];
	});
	const expandedSubs = [...sectionRows, ...fileRows, ...skillRows];
	const residual =
		tokensOf(input.systemPrompt) - expandedSubs.reduce((sum, row) => sum + row.tokens, 0);
	if (residual > 0) {
		expandedSubs.push({ label: "base prompt / other", tokens: residual });
	}
	return { subs, expandedSubs };
}

/** Sub-rows and total for the active tool definitions. */
function buildToolRows(input: BreakdownInput): {
	subs: SubRow[];
	expandedSubs: SubRow[];
	total: number;
} {
	const toolRows = input.tools
		.map((t) => ({
			label: sanitizeLabel(t.name),
			tokens: tokensOf(t.name + (t.description ?? "") + JSON.stringify(t.parameters ?? {})),
		}))
		.sort((a, b) => b.tokens - a.tokens);
	return {
		subs: toolRows.slice(0, 3).map((r) => ({ label: r.label, tokens: r.tokens })),
		expandedSubs: toolRows,
		total: toolRows.reduce((a, b) => a + b.tokens, 0),
	};
}

/** Split one assistant message into text, thinking, and tool-call categories. */
function assistantBlockChars(
	block: ContentBlock,
): { key: string; visible: number; signature: number } | undefined {
	switch (block.type) {
		case "text":
			return block.text === undefined
				? undefined
				: {
						key: "assistant",
						visible: block.text.length,
						signature: block.textSignature?.length ?? 0,
					};
		case "thinking":
			return block.thinking === undefined
				? undefined
				: {
						key: "thinking",
						visible: block.thinking.length,
						signature: block.thinkingSignature?.length ?? 0,
					};
		case "toolCall":
			return {
				key: "toolcalls",
				visible: (block.name ?? "").length + JSON.stringify(block.arguments ?? null).length,
				signature: block.thoughtSignature?.length ?? 0,
			};
		default:
			return undefined;
	}
}

type Allocation = { key: string; chars: number };

function allocateTokens(parts: readonly Allocation[], tokens: number, add: AddTokens): void {
	const totalChars = parts.reduce((sum, part) => sum + part.chars, 0);
	if (tokens <= 0 || totalChars <= 0) {
		return;
	}
	let allocatedChars = 0;
	let allocatedTokens = 0;
	for (const part of parts) {
		allocatedChars += part.chars;
		const cumulativeTokens = Math.round((tokens * allocatedChars) / totalChars);
		add(part.key, cumulativeTokens - allocatedTokens);
		allocatedTokens = cumulativeTokens;
	}
}

function accountAssistantBlocks(message: MessageLike, add: AddTokens): void {
	if (!Array.isArray(message.content) || message.tokens <= 0) {
		return;
	}
	const blocks: Array<{ key: string; visible: number; signature: number }> = [];
	let visibleChars = 0;
	let signatureChars = 0;
	for (const block of message.content) {
		const entry = assistantBlockChars(block);
		if (entry !== undefined && entry.visible + entry.signature > 0) {
			blocks.push(entry);
			visibleChars += entry.visible;
			signatureChars += entry.signature;
		}
	}
	if (visibleChars === 0 && signatureChars === 0) {
		return;
	}
	const visibleParts = blocks
		.filter((block) => block.visible > 0)
		.map((block) => ({ key: block.key, chars: block.visible }));
	const signatureParts = blocks
		.filter((block) => block.signature > 0)
		.map((block) => ({ key: block.key, chars: block.signature }));
	const visibleTokens = Math.min(message.tokens, Math.ceil(visibleChars / 4));
	allocateTokens(visibleParts, visibleTokens, add);
	const excessTokens = Math.max(0, message.tokens - visibleTokens);
	if (excessTokens > 0) {
		allocateTokens(signatureChars > 0 ? signatureParts : visibleParts, excessTokens, add);
	}
}

/** Add one native context message to its categories and the largest-entries list. */
function accountMessage(message: MessageLike, add: AddTokens, largest: LargestEntry[]): void {
	const { tokens } = message;
	switch (message.role) {
		case "user":
			add("user", tokens);
			largest.push({ label: "user message", tokens });
			break;
		case "assistant":
			accountAssistantBlocks(message, add);
			largest.push({ label: "assistant message", tokens });
			break;
		case "toolResult":
			add("toolresults", tokens);
			largest.push({
				label: `tool result: ${sanitizeLabel(message.toolName ?? "?")}`,
				tokens,
			});
			break;
		case "bashExecution":
			add("bash", tokens);
			largest.push({ label: "bash execution", tokens });
			break;
		case "custom":
			add("custom", tokens);
			largest.push({
				label: `extension: ${sanitizeLabel(message.customType ?? "?")}`,
				tokens,
			});
			break;
		case "branchSummary":
		case "compactionSummary":
			add("summaries", tokens);
			largest.push({ label: message.role, tokens });
			break;
	}
}

export function buildBreakdown(input: BreakdownInput): Breakdown {
	const totals = new Map<string, number>();
	const subs = new Map<string, SubRow[]>();
	const expandedSubs = new Map<string, SubRow[]>();
	const largest: LargestEntry[] = [];
	const add: AddTokens = (key, tokens) => {
		if (tokens > 0) {
			totals.set(key, (totals.get(key) ?? 0) + tokens);
		}
	};

	// System prompt + structural sub-rows.
	add("system", tokensOf(input.systemPrompt));
	const systemRows = buildSystemRows(input);
	subs.set("system", systemRows.subs);
	expandedSubs.set("system", systemRows.expandedSubs);

	// Active tool definitions.
	const toolRows = buildToolRows(input);
	add("tools", toolRows.total);
	subs.set("tools", toolRows.subs);
	expandedSubs.set("tools", toolRows.expandedSubs);

	// Native context messages. System checkpoints are already counted above.
	for (const message of input.messages) {
		if (message.role === "bashExecution" && message.excludeFromContext === true) {
			continue;
		}
		accountMessage(message, add, largest);
	}

	const categories: CategoryRow[] = [];
	for (const key of CATEGORY_ORDER) {
		const tokens = totals.get(key) ?? 0;
		if (tokens === 0) {
			continue;
		}
		categories.push({
			key,
			label: CATEGORY_LABELS[key] ?? key,
			tokens,
			subs: subs.get(key) ?? [],
			expandedSubs: expandedSubs.get(key) ?? [],
		});
	}

	const estimatedTotal = categories.reduce((sum, c) => sum + c.tokens, 0);
	largest.sort((a, b) => b.tokens - a.tokens);
	return { categories, largest: largest.slice(0, 10), estimatedTotal };
}

export function formatTokens(tokens: number): string {
	return tokens.toLocaleString("en-US");
}
