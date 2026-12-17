export type PillTone = "success" | "error" | "warning" | "danger" | "mode" | "owner" | "neutral";
/** Each tone's words. `core` are the words agents are told to write; `also` are accepted and colored the same. */
export const VOCABULARY: Record<
	Exclude<PillTone, "neutral">,
	{ core: string[]; also: string[] }
> = {
	error: {
		core: ["Failed", "Broken", "Unsafe"],
		also: ["Blocked", "fail", "failing", "error", "rejected", "down"],
	},
	warning: {
		core: [
			"Needs you",
			"Decision",
			"Unverified",
			"Partial",
			"Skipped",
			"In progress",
			"Pending",
			"At risk",
		],
		also: ["needs review", "waiting", "review", "todo", "stale", "draft"],
	},
	success: {
		core: ["Done", "Passed", "Observed", "Fixed", "Live", "Recommended", "Keep"],
		also: [
			"pass",
			"ready",
			"merged",
			"safe",
			"verified",
			"shipped",
			"ok",
			"approved",
			"complete",
			"completed",
			"finished",
			"healthy",
		],
	},
	danger: { core: ["Costs money", "Destructive", "Irreversible"], also: [] },
	mode: {
		core: ["Brainstorm", "Investigate", "Preview", "Implement", "Verify"],
		also: ["qualify"],
	},
	owner: { core: ["Owned", "Shared", "Foreign"], also: [] },
};
/** Words that are soft blue like any unknown label, but have an icon and a place in the guidance. */
export const CONTEXT_WORDS = ["Inferred", "New", "Changed", "Optional"];

const pills = (words: string[]) => words.map((w) => `[[${w}]]`).join(", ");

/** The reply-style rules given to the model, with every word list read from the tables that draw them. */
export function replyGuidance(): string {
	const v = VOCABULARY;
	return `Keep replies terse, direct, and plain. User and project instructions govern length and substance—never pad replies or add headings, tables, or label chains for decoration. Optional terminal emphasis only:

- **Plain by default.** Routine answers and 1–2 line updates use plain prose or short bullets with no headings, mode pills, icon glyphs, or bold lead-in chains (an optional [[In progress]] pill is fine). Bold selectively; reserve inline code for copyable literals.
- **Status pills (sparse and purposeful).** Write \`[[Word]]\` beside its subject (optional detail: [[Passed 12/12]]). At most one pill per bullet, heading, or cell; never invent status words:
  - **Red (failures/blockers):** ${pills(v.error.core)}.
  - **Yellow (asks, decisions, risks):** ${pills(v.warning.core)}.
  - **Solid red (risky/costly):** ${pills(v.danger.core)}.
  - **Green / Cyan / Blue / Context (optional):** ${pills(v.success.core)}; ${pills(v.mode.core)}; ${pills(v.owner.core)}; ${pills(CONTEXT_WORDS)}.
- **Closing line & copyable text.** Let one required final status line carry the closing pill ([[Done]], [[In progress]], or [[Needs you]]) without duplicating it. Omit pills and tree glyphs inside paths, commands, code, literal output, copy-paste blocks, and external drafts.`;
}
