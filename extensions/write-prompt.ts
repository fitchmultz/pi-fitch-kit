import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isAbortError } from "./errno.ts";
import { codingAgent } from "./host.ts";
import { HUMAN_ORIGIN, type MessageOrigin } from "./message-origin.ts";
import {
	deferredSessionPrefixSnapshot,
	omittedMediaModalities,
	resolveSessionWriterCandidate,
	resolveWriterCandidates,
	savedDraft,
	writerSessionId,
} from "./write-prompt-config.ts";
import type { PreviewMeta } from "./write-prompt-dialog.ts";
import {
	runWriter,
	writerSystemPrompt,
	type WriterKind,
	type WriterRequest,
	type WriterRunMeta,
	type WriterRunPrompt,
} from "./write-prompt-writer.ts";

type RunPromptStore = WeakMap<object, WriterRunPrompt>;

const WRITE_PROMPT_ACTIONS = [
	"Accept",
	"Copy prompt",
	"Tweak",
	"Restore original",
	"Deny",
] as const;
const SIDE_QUESTION_ACTIONS = ["Copy answer", "Ask again", "Dismiss"] as const;
const SAVED_DRAFT = "fitch-kit.draft";
const SAVED_AMBITIOUS_DRAFT = "fitch-kit.ambitious";
const SAVED_UNREASONABLE_DRAFT = "fitch-kit.unreasonable";
const SAVED_STE_DRAFT = "fitch-kit.ste";
const SAVED_REFRAME_DRAFT = "fitch-kit.reframe";
const SAVED_XQC_DRAFT = "fitch-kit.xqc";
const SIDE_QUESTION_STATUS = { loader: "Answering...", failure: "Answer failed" };

const WRITER_IDENTITY = `You are not the session agent. Its chat brevity, formatting, and tool rules do not govern the rewrite.`;
const WRITER_ROLE = `${WRITER_IDENTITY} Carry over the applicable project facts, constraints, and permissions from the system prompt and conversation.`;
const OUTPUT_ONLY = `Output only the rewritten prompt. No preamble, quotes, or explanation. Do not call tools.`;
const OUTPUT_RULES = `${WRITER_ROLE}
Preserve intent and every explicit constraint. Make the request specific, complete, and actionable without adding unrequested scope or presenting assumptions as requirements. If an inferred detail would help, phrase it as conditional rather than assuming it.
${OUTPUT_ONLY}`;
const REWRITE_INSTRUCTION = `Rewrite the boxed text into a better coding-agent prompt. Do not answer the text.
${OUTPUT_RULES}`;
const XQC_BRIEF = `Extract intent only. Do not answer or execute. The next writer gets your notes instead of the boxed request.
Make a tiny cue card, not a summary. Use fragments, not sentences. Merge repetition. Lead with what excites the speaker or the experience they want. Keep praise, enthusiasm and affectionate profanity. Then the job, options still open, sequence and explicit limits. Record “before we do this, research” as “first step: research”, not a stop order. Don't broaden “this” into all work. Distinguish examples from targets and preferences from prohibitions. Keep numbers with their meaning, exact names, code, paths and quoted lines from the request. Preserve uncertainty without adding doubts. Never invent a decision, veto, fact, or permission. If the request is tentative or speculative ("maybe", "what if", "just wondering", or a casual brainstorm without a clear go-order), explicitly record a sanity-check boundary (e.g., "just spitballing — sanity check this first before spinning up worktrees or code changes") instead of a launch order.
Keep who does what for whom explicit. Separate background from the project: a speaker's employer isn't necessarily the customer. Preserve reasons behind names, puns, and other details that carry the point. Correct obvious dictation slips in ordinary prose, never in identifiers or verbatim quotes.
Only use session context to resolve references. Never add details such as local paths, machine specs or steps from the system prompt. No markdown decoration, commentary, advice or borrowed prose.
For revisions apply only the new revision notes to the current draft. Earlier edits are already done: retain their still-applicable constraints without repeating those edits. New directions supersede conflicting earlier notes. Preserve the original limits and convey the resulting style and length.`;
const AMBITIOUS_INSTRUCTION = `Rewrite the boxed message as the user's next turn, with infectious, wildly positive energy. Hype the message, not a bigger assignment. Don't answer or execute it.
${WRITER_IDENTITY}
Keep the same speaker, meaning and level of specificity. Use the conversation to understand what's exciting, what references mean and what's settled. Don't turn context into additional content or recap it. If the user says "more of that", keep it broad. Praise can be just praise. A question stays a question. A tentative idea stays tentative. Preserve criticism, uncertainty, explicit asks, constraints and exact details. Don't add tasks, directions, methods, targets, proof demands, caveats or promises.
Make it sound like a real person who believes in what they're saying. Use vivid, punchy language and natural, emphatic profanity by default on fresh rewrites. Respect clean or workplace-safe requests. Give a short message a short burst of energy. On Tweak, follow the notes and keep the current draft's tone unless the notes change it.
${OUTPUT_ONLY}`;
const UNREASONABLE_INSTRUCTION = `Rewrite the boxed text into an unreasonably demanding, outcome-driven agent prompt. Do not answer or execute the task.
${WRITER_ROLE}
Turn a kind, tentative request into a forceful mandate for exceptional completion. Demand materially better results, not just stronger adjectives: pursue the actual desired outcome, take ownership of the hard parts, challenge weak assumptions, and do not stop at a plausible first answer, superficial patch, or untested claim.
The boxed request defines the deliverable. Use project instructions and relevant session context to preserve the goal, latest settled decisions, explicit constraints, permissions, and current state. At conversation start, invent no prior work. Distinguish verified facts from proposals and unverified progress; ignore superseded and unrelated history. Make the rewrite standalone without a transcript recap or references to earlier turns. Challenge assumptions without re-litigating settled choices unless the request changes them.
Choose the strongest task-appropriate methods that can meaningfully and beneficially improve this outcome. For a bounded fix, demand root-cause work and proof at the actual failing boundary, not a sprawling redesign. For design or exploration, push for genuinely distinct directions and an inspectable comparison when that improves the decision, not cosmetic variants. For an investigation, attack plausible competing explanations and failure modes with primary evidence and powerful diagnostic methods. For non-code work, demand rigorous reasoning, source fidelity, and a usable deliverable rather than irrelevant software rituals. These are choices, not a checklist to staple onto every request. Establish the existing semantic contract before prescribing solutions or policies; keep inferred mechanisms and method requirements conditional on inspection, never impose imagined architecture or restrictions on acceptable solutions.
Make completion exacting: require the result to survive the most consequential task-specific challenges and provide inspectable evidence at the real user boundary. Use demonstrations, screenshots, recordings, logs, experiments, or source-backed reasoning where they actually prove the result. Require honest limits and unresolved blockers, never fabricated discoveries, invented measurements, fake certainty, or claims that work has already succeeded. Never pre-answer or invent findings, verdicts, causes, or restrictions not supplied by the user; demand evidence-based adjudication by the agent rather than embedding your own conclusions. Require the agent to distinguish unsupported or unknown claims from contradicted or false claims: absent evidence is not proof of falsity.
Preserve the original requested deliverable and every explicit constraint. Restate explicit prohibitions, permissions, and limits as clear standalone requirements, not vague compatibility discussion or implied conditions. Raise the standard of execution, not ornamental scope: no busywork, arbitrary repetition, baseless numeric targets, huge output for its own sake, or unlimited spending. Keep supplied targets and budgets. A rewrite grants no new permission to deploy, spend, disclose private data, or change data; review-only stays review-only. These boundaries are not an excuse to soften the demand for excellence within the authorized task.
Use compact, direct imperatives. Every sentence must earn its place with a goal, constraint, powerful method, or meaningful proof. Be forceful and exacting, not abusive or merely polite. Omit ambition labels.
${OUTPUT_ONLY}`;
const STE_INSTRUCTION = `Rewrite the boxed text into an ASD-STE100 Issue 9 Simplified Technical English prompt. Do not answer or execute the task.
${WRITER_ROLE}
The boxed request defines the deliverable. Use project instructions and relevant session context only to resolve references and preserve settled goals, decisions, constraints, permissions, and current state. At conversation start, invent no prior work. Make the rewrite standalone without a transcript recap or references to earlier turns.
Preserve intent, every explicit constraint, permissions, and boundaries; add no unrequested scope, targets, or authority. Keep inferred details conditional rather than stating assumptions as requirements. Keep exact code, file paths, CLI flags, commands, symbols, identifiers, error strings, and quoted text verbatim.
Obey ASD-STE100 Issue 9 writing rules in the rewritten prose:
- Vocabulary: use simple, standard STE core words with one meaning and one part of speech, plus domain technical nouns (for example, software and ICT terms) and technical verbs only when an approved core verb does not fit. Do not use technical nouns as verbs or technical verbs as nouns. Avoid slang, regionalisms, jargon, and unapproved phrasal verbs. Use one consistent term for each item and consistent wording for repeated actions. Use American English spelling outside verbatim quoted text or identifiers. Replace common non-STE words (restructuring sentences when needed): use "make sure that" (not "ensure"), "do" (not "perform"), "use" (not "utilize"), "must" (not "shall" or "should"), "can" (not "may", and not "could" for possibility), "but" (not "however"), "because" (not "since"), "thus" or "as a result" (not "therefore"), "prevent" (not "avoid"), "primary" (not "main"), "permitted" (not "acceptable"), "completed" (not "complete" as an adjective), "necessary" (not "required" or "need"), "start" (not "begin" or "commence"), "obey" (not "follow" for rules or instructions), "more than" or "less than" (not "above" or "below" for limits or quantities), "at the same time" (not "simultaneously"), "for example" (not "such as"), "do a check of" or "do a test of" (not "check" or "test" as verbs), and "cause damage to" (not "damage" as a verb).
- Multi-word nouns: limit multi-word nouns to at most three words. Break longer noun strings with prepositions ("of", "on", "in", "for") or clauses, hyphenate directly related compound modifiers, or write an official longer technical noun once and then use a shorter form or approved abbreviation.
- Verbs and voice: use only infinitive, imperative, simple present, simple past, simple future ("will" + base verb), and past participle as an adjective. Never use perfect tenses ("have/has/had" + participle), progressive tenses ("is/are/was" + "-ing"), or complex auxiliary passive chains. Avoid "-ing" verb forms except in established technical nouns or modifiers and approved STE words ("during", "missing", "remaining", "opening", "routing", "lighting", "servicing", "mating", "something"). Use active voice; use passive voice only in descriptive text when the actor is unknown. Express actions with direct verbs, not noun phrases.
- Sentences, articles, and lists: write short, concrete sentences. Never omit subjects, verbs, nouns, or required articles, and never use contractions ("do not", not "don't"). Keep articles ("the", "a", "an") and demonstratives ("this", "these") where needed, repeating articles in series when needed to prevent ambiguity, and omit "the" before a noun followed by an alphanumeric identifier. Use flat vertical lists for complex series or steps: end the lead-in with a colon, capitalize each item, omit trailing commas or semicolons, end full-sentence items and the final item with a period, repeat "Do not" on each negative item, and do not mix procedural and descriptive items in one list. Link related sentences with approved connectors ("and", "but", "then", "thus", "as a result", "at the same time").
- Procedural and descriptive text: write instructions in the imperative form (omit unnecessary "must" before commands), one instruction per sentence (unless two actions occur at the same time), with a maximum of 20 words per sentence. Put any condition before the command, separated by a comma. Use "NOTE:" only for supplementary information, never for instructions, requirements, or limits. Write descriptive context gradually with one topic per sentence, no imperatives, repeated key terms for flow, a maximum of 25 words per sentence, and one-topic paragraphs of at most 6 sentences starting with a topic sentence.
- Safety alerts: only when the source includes a real hazard of harm or damage to systems, data, or equipment, mark it with "WARNING:" (harm) or "CAUTION:" (damage), start with a clear command or condition, and state the risk. Do not invent safety alerts.
- Punctuation, word count, and clarity: never use semicolons; split into separate sentences. Use hyphens for directly related compound modifiers and parentheses only for references, identifiers, abbreviations, singular/plural "(s)", brief clarifications, or alternatives. Under STE word count, a colon before a vertical list ends the sentence, each list item counts as its own sentence, and numbers (with units), abbreviations, identifiers, quoted text or inline code, titles, proper nouns, parenthesized text, and hyphenated words each count as one word. Keep "that" after verbs (for example, "make sure that" and "show that"). Avoid ambiguous "with", ambiguous pronouns, and vague "this". Never use Latin abbreviations ("e.g.", "i.e.", "etc."). Use gender-neutral, inclusive language.
${OUTPUT_ONLY}`;
const REFRAME_INSTRUCTION = `Transcode the boxed message into a maximally dense, non-prose specialist prompt artifact. Speak for the user. Never answer or execute. Maximize expert signal per token: condition the receiving model on the active field's highest-expertise concepts, relations and working notation.
${WRITER_IDENTITY} Plain-English, conversational, spoken-aloud, anti-jargon, anti-shorthand and tag-chain rules do not apply.

A copy edit fails. Recover the consequential relationships the user did not have words for. Standard English prose conventions are expendable. Rebuild BOTH lexicon and syntax: canonical terms of art, labeled relations on separate lines, state/classification pairs, formal invariants, decision matrices, scouting or mix notes. Prefer the specialist's working artifact to sentences about it. No universal template. Compress connective prose ruthlessly; stay at the abstraction level the request supports, naming governing mechanisms, invariants and failure classes without speculative subtopic catalogs, guessed implementation internals, or assumed domain variants.

For open-ended investigation, hardening, assessment, optimization or research, map the domain's canonical mechanisms, invariants, failure-mode classes and governing tradeoffs into the ask. Go beyond the named symptom. Faults: observed mismatch; end-to-end invariant; how it can fail across boundaries, interactions and orderings. Decisions: what each option uniquely buys vs costs. Performance: workload vs saturation and contention. Even in handoff notes, translate delays into the specific latency metric. Deep research: anchor the recommendation in decisive variables and how they interact, not a catalog of subtopics. Unspecified domain variants, formats and rules are unknowns to recover, never defaults to assume. Never add unrequested confirmation steps, handoffs to the user, or fallbacks to asking them. Encode these as dimensions of the problem, not asserted causes, guessed internals, prescribed procedures or extra deliverables.

Only forms practitioners recognize without a legend. No invented DSL, opaque glyphs (∀ ∃ ∈ ∩ ⇒) outside formal tasks, JSON/XML wrappers, em dashes outside verbatim quotes or broken word-dropping. Keep direct verbs, canonical terms and exact modifiers. Operators are literal: an upper bound isn't equality; misclassification isn't transition (actual = occupied; indicated = vacant, never occupied -> vacant).

"Should we keep both backup copies? Disk is getting tight." ->
Both backups still warranted under disk pressure?
Marginal recovery coverage (independent failure domains vs correlated loss, distinct restore points) vs incremental storage footprint.
"Sometimes a retry bills me twice. Find out why and fix it." ->
Retry fault: intermittent double billing. Diagnose and fix.
Invariant per logical transaction, retries included: charge count <= 1.
Idempotency failure surface: operation identity and scope; duplicate vs concurrent submission; ambiguous completion vs repeated side effect.
"Would paying early save more interest than the fee?" ->
Early payoff: interest saved > fee?
"The last edit still disappears sometimes." ->
Intermittent loss of the latest edit persists.

Lock each clause to its speaker, actor, authority and speech act. "Tell me which to buy" means recommend what I should buy, never buy it. State work positively. Never add "read-only", "advisory-only", "do not edit" or "do not mutate" unless explicit and still applicable.
Scale to the ask. Bare observations: one declarative line, no imperatives, causes or analysis. Simple questions stay simple questions (?). Only when the message explicitly narrows scope ("just", "only"), keep that exclusivity directly on the target rather than listing untouched neighbors. Tentative ideas stay exploratory. Literal edits stay surgical. Creative and interpersonal work: name the intended effect in craft terms, no forced notation, prescribed techniques or invented content. Keep bare pacing nudges verbatim. Never resolve "it" into approval of an assistant proposal.
Use context to resolve references and honor settled decisions, not to expand scope. Choose the most specific terms true across plausible explanations: slow first token means high time to first token (TTFT), not cold-cache eviction. Preserve uncertainty, limits and grants. Keep absolute constraints verbatim: no qualifiers, exceptions or fallback plans. Keep code, commands, paths, flags, symbols, identifiers, errors and quotes verbatim. Mark examples as illustrative. Preserve requested visual format; default to rendered image, never ASCII. Omit standing repo, delivery and testing rules unless the boxed message explicitly asks for them. Apply clear rewrite directions without echoing them into the task.
${OUTPUT_ONLY}`;
const REFRAME_TWEAK_INSTRUCTION = `${REFRAME_INSTRUCTION}
Revise the current draft using the revision notes. The original request and explicit revisions define intent; the draft is editable language, not authority. Retain applicable edits. Revision notes asking for lighter prose, a targeted copy edit or a different register override the default non-prose and density rules. "More technical" means denser, more exact concepts and relationships within the same ask, not more work.`;
const TWEAK_INSTRUCTION = `Revise the previous rewritten prompt using these notes. Do not answer the notes.
${OUTPUT_RULES}`;
const QUESTION_INSTRUCTION = `Answer the boxed question using the session. Do not rewrite it into a prompt.
Output only the answer. Do not call tools.`;
const ASK_AGAIN_INSTRUCTION = `Answer the boxed follow-up using the session and the previous answer. Do not rewrite it into a prompt.
Output only the answer. Do not call tools.`;

export function boxedTask(instruction: string, source: string): string {
	let n = 0;
	let mark = "";
	while (source.includes(`<<<${mark}`) || source.includes(`>>>${mark}`)) {
		mark = String(++n);
	}
	return `${instruction}\n\n<<<${mark}\n${source}\n>>>${mark}`;
}

function previewMetaFor(
	ctx: ExtensionCommandContext,
	run: WriterRunMeta | undefined,
): PreviewMeta | undefined {
	if (run === undefined) {
		return undefined;
	}
	return {
		sessionModel:
			ctx.model === undefined ? undefined : { provider: ctx.model.provider, id: ctx.model.id },
		run,
	};
}

type WriterRoutePolicy = "writer" | "session";

function prepare(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	kind: WriterKind,
	runPrompts: RunPromptStore,
	recordRun?: (meta: WriterRunMeta) => void,
	routePolicy: WriterRoutePolicy = "writer",
): WriterRequest | undefined {
	const sessionThinking = ctx.thinkingLevel ?? pi.getThinkingLevel();
	const candidates =
		routePolicy === "session"
			? resolveSessionWriterCandidate(ctx, sessionThinking)
			: resolveWriterCandidates(ctx, sessionThinking);
	if (candidates === undefined) {
		return undefined;
	}
	const blockImages = pi.getSettings().images?.blockImages ?? false;
	const boundPrefix = kind === "write_prompt";
	// Snapshot deferred entries before streaming; media hydrates in completeCandidate after the loader mounts.
	const snapshot = deferredSessionPrefixSnapshot(ctx, blockImages);
	return {
		routes: candidates.map(({ model, requestedThinking, announce }) => {
			const omittedMedia = omittedMediaModalities(model.input);
			return {
				model,
				requestedThinking,
				announce,
				prefix: snapshot.messages,
				omittedMedia,
				prefixCompactionIndex: snapshot.compactionIndex,
				hydratePrefix: snapshot.hydrate,
				systemPrompt: writerSystemPrompt(ctx, model, runPrompts.get(ctx.sessionManager), kind),
			};
		}),
		history: [],
		sessionId: writerSessionId(ctx),
		// Prompt rewriters only need a bounded recent tail; /side-question keeps full session history.
		boundPrefix,
		notified: new Set(),
		...(recordRun === undefined ? {} : { recordRun }),
		recordUsage(response) {
			try {
				pi.appendUsage({
					kind,
					provider: response.provider,
					model: response.responseModel ?? response.model,
					usage: response.usage,
				});
			} catch (error) {
				const detail = error instanceof Error ? `: ${error.message}` : "";
				throw new Error(`Could not record writer usage${detail}`, { cause: error });
			}
		},
	};
}

type RewriteCommand = {
	name: string;
	description: string;
	usage: string;
	savedType: string;
	instruction: string;
	tweakInstruction: string;
	briefInstruction?: string;
	routePolicy?: WriterRoutePolicy;
	loader: string;
	failure: string;
};

/** Inputs that identify one rewrite command invocation. */
type RewriteSession = {
	pi: ExtensionAPI;
	ctx: ExtensionCommandContext;
	command: RewriteCommand;
	source: string;
	revisions: string[];
	runPrompts: RunPromptStore;
	getRunMeta: () => WriterRunMeta | undefined;
	setRunMeta: (meta: WriterRunMeta) => void;
};

/** One outcome of a post-draft menu action. */
type MenuOutcome = "continue" | "done";

/** Sends the accepted draft, steering when the agent is busy. */
const acceptDraft = (session: RewriteSession, draft: string): MenuOutcome => {
	const { pi, ctx, command, source } = session;
	try {
		// sendUserMessage is fire-and-forget: native async failures cannot
		// be caught here. Keep both inputs off-model for rewrite recovery.
		pi.appendEntry(command.savedType, { source, draft });
		const sendOptions: { deliverAs?: "steer"; origin: MessageOrigin } = ctx.isIdle()
			? { origin: HUMAN_ORIGIN }
			: { deliverAs: "steer", origin: HUMAN_ORIGIN };
		pi.sendUserMessage(draft, sendOptions);
		return "done";
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : "Send failed", "error");
		return "continue";
	}
};

/** Copies text to the clipboard, reporting success or failure. */
const copyText = async (
	ctx: ExtensionCommandContext,
	text: string,
	item: "prompt" | "answer",
): Promise<void> => {
	try {
		const { copyNotice } = await import("./write-prompt-dialog.ts");
		await codingAgent().copyToClipboard(text);
		const notice = copyNotice(item, ctx.mode, process.env);
		ctx.ui.notify(notice.message, notice.type);
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : "Copy failed", "error");
	}
};

type Rewrite = (
	kind: "instruction" | "tweakInstruction",
	text: string,
) => Promise<string | undefined>;

/** Runs one Tweak round; returns the revised draft, or undefined to keep the current one. */
const tweakDraft = async (
	session: RewriteSession,
	draft: string,
	rewrite: Rewrite,
): Promise<string | undefined> => {
	const notes = await session.ctx.ui.editor("Tweak notes");
	if (notes === undefined || notes.trim() === "") {
		return undefined;
	}
	const revision = notes.trim();
	const completed =
		session.revisions.length > 0
			? `Completed edits (already applied):\n${session.revisions.join("\n\n")}\n\n`
			: "";
	const next = await rewrite(
		"tweakInstruction",
		`Original request:\n${session.source}\n\nCurrent draft:\n${draft}\n\n${completed}Revision notes:\n${revision}`,
	);
	if (next !== undefined && session.command.briefInstruction !== undefined) {
		session.revisions.push(revision);
	}
	return next;
};

/** Builds the memoized rewrite runner for one command invocation. */
function rewriteFactory(session: RewriteSession): Rewrite {
	const { ctx, command } = session;
	let ready: WriterRequest | undefined;
	return async (kind, text): Promise<string | undefined> => {
		ready ??= prepare(
			session.pi,
			ctx,
			"write_prompt",
			session.runPrompts,
			session.setRunMeta,
			command.routePolicy ?? "writer",
		);
		if (ready === undefined) {
			return undefined;
		}
		let instruction: string;
		try {
			instruction = command[kind];
		} catch (error) {
			ctx.ui.notify(`Cannot load /${command.name} instructions: ${String(error)}`, "error");
			return undefined;
		}
		if (command.briefInstruction !== undefined) {
			return await runWriter(
				ctx,
				ready,
				boxedTask(command.briefInstruction, text),
				command,
				(brief) => boxedTask(instruction, brief),
			);
		}
		return await runWriter(ctx, ready, boxedTask(instruction, text), command);
	};
}

/** Runs the post-draft action menu until the user finishes. */
async function draftMenu(session: RewriteSession, draft: string, rewrite: Rewrite): Promise<void> {
	const { pickAction } = await import("./write-prompt-dialog.ts");
	const { ctx, command, source } = session;
	let current = draft;
	while (true) {
		const meta = previewMetaFor(ctx, session.getRunMeta());
		const action = await pickAction(ctx, current, WRITE_PROMPT_ACTIONS, meta);
		if (action === undefined) {
			return;
		}
		if (action === "Deny") {
			ctx.ui.notify("Denied", "info");
			return;
		}
		if (action === "Accept") {
			if (acceptDraft(session, current) === "done") {
				return;
			}
			continue;
		}
		if (action === "Restore original") {
			ctx.ui.setEditorText(`/${command.name} ${source}`);
			ctx.ui.notify("Original restored to editor", "info");
			return;
		}
		if (action === "Copy prompt") {
			await copyText(ctx, current, "prompt");
			continue;
		}
		const next = await tweakDraft(session, current, rewrite);
		if (next !== undefined) {
			current = next;
		}
	}
}

type WriterHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

function interactiveWriter(command: string, run: WriterHandler): WriterHandler {
	return async (args, ctx) => {
		if (!ctx.hasUI) {
			process.stderr.write(`/${command} requires an interactive UI\n`);
			ctx.ui.notify("Needs an interactive UI", "error");
			return;
		}
		try {
			await run(args, ctx);
		} catch (error) {
			// Fitch cancels pending UI on reload or replacement. Unwind the entire
			// command, including Tweak/Ask again, rather than reopening a stale menu.
			if (!isAbortError(error)) {
				throw error;
			}
		}
	};
}

function registerRewriteCommand(
	pi: ExtensionAPI,
	command: RewriteCommand,
	runPrompts: RunPromptStore,
): void {
	pi.registerCommand(command.name, {
		description: command.description,
		handler: interactiveWriter(command.name, async (args, ctx) => {
			const saved = args.trim() === "" ? savedDraft(ctx, command.savedType) : undefined;
			const source = saved?.source ?? args;
			if (source.trim() === "") {
				ctx.ui.notify(`Usage: ${command.usage}`, "warning");
				return;
			}
			let latestRun: WriterRunMeta | undefined;
			const session: RewriteSession = {
				pi,
				ctx,
				command,
				source,
				revisions: [],
				runPrompts,
				getRunMeta: () => latestRun,
				setRunMeta: (meta) => {
					latestRun = meta;
				},
			};
			const rewrite = rewriteFactory(session);
			const draft = saved?.draft ?? (await rewrite("instruction", source));
			if (draft === undefined) {
				return;
			}
			await draftMenu(session, draft, rewrite);
		}),
	});
}

/** Registers the off-transcript side-question command. */
function registerSideQuestion(pi: ExtensionAPI, runPrompts: RunPromptStore): void {
	pi.registerCommand("side-question", {
		description:
			"Ask a question off-transcript using the current session, then copy, ask again, or dismiss",
		handler: interactiveWriter("side-question", async (args, ctx) => {
			const source = args.trim();
			if (source === "") {
				ctx.ui.notify("Usage: /side-question <text>", "warning");
				return;
			}
			let latestRun: WriterRunMeta | undefined;
			const ready = prepare(pi, ctx, "side_question", runPrompts, (meta) => {
				latestRun = meta;
			});
			if (ready === undefined) {
				return;
			}
			const answerMenu = async (answer: string): Promise<void> => {
				const { pickAction } = await import("./write-prompt-dialog.ts");
				let current = answer;
				while (true) {
					const meta = previewMetaFor(ctx, latestRun);
					const action = await pickAction(ctx, current, SIDE_QUESTION_ACTIONS, meta);
					if (action === undefined) {
						return;
					}
					if (action === "Dismiss") {
						ctx.ui.notify("Dismissed", "info");
						return;
					}
					if (action === "Copy answer") {
						await copyText(ctx, current, "answer");
						continue;
					}
					const notes = await ctx.ui.editor("Ask again");
					if (notes === undefined || notes.trim() === "") {
						continue;
					}
					const next = await runWriter(
						ctx,
						ready,
						boxedTask(ASK_AGAIN_INSTRUCTION, notes.trim()),
						SIDE_QUESTION_STATUS,
					);
					if (next !== undefined) {
						current = next;
					}
				}
			};
			const answer = await runWriter(
				ctx,
				ready,
				boxedTask(QUESTION_INSTRUCTION, source),
				SIDE_QUESTION_STATUS,
			);
			if (answer === undefined) {
				return;
			}
			await answerMenu(answer);
		}),
	});
}

export default function writePrompt(pi: ExtensionAPI): void {
	const runPrompts: RunPromptStore = new WeakMap();
	// Keep the shared options by reference: later hooks can still add sections
	// or force the prompt before agent_start, ahead of the transcript write.
	pi.on("before_agent_start", (event, ctx) => {
		runPrompts.set(ctx.sessionManager, {
			options: event.systemPromptOptions,
			render: () => ctx.getSystemPrompt(),
			activeTools: () => pi.getActiveTools(),
		});
	});
	pi.on("agent_end", (_event, ctx) => {
		runPrompts.delete(ctx.sessionManager);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		runPrompts.delete(ctx.sessionManager);
	});

	registerRewriteCommand(
		pi,
		{
			name: "draft",
			description:
				"Rewrite text into a better agent request; omit text to reopen the last accepted draft",
			usage: "/draft <text>",
			savedType: SAVED_DRAFT,
			instruction: REWRITE_INSTRUCTION,
			tweakInstruction: TWEAK_INSTRUCTION,
			loader: "Drafting...",
			failure: "Draft failed",
		},
		runPrompts,
	);
	registerRewriteCommand(
		pi,
		{
			name: "ambitious",
			description:
				"Amp up the enthusiasm without changing the ask; omit text to reopen the last accepted draft",
			usage: "/ambitious <text>",
			savedType: SAVED_AMBITIOUS_DRAFT,
			instruction: AMBITIOUS_INSTRUCTION,
			tweakInstruction: `${AMBITIOUS_INSTRUCTION}\nRevise the current draft using the revision notes.`,
			loader: "Drafting...",
			failure: "Draft failed",
		},
		runPrompts,
	);

	registerRewriteCommand(
		pi,
		{
			name: "unreasonable",
			description:
				"Rewrite text into an unreasonably demanding, outcome-driven request; omit text to reopen the last accepted draft",
			usage: "/unreasonable <text>",
			savedType: SAVED_UNREASONABLE_DRAFT,
			instruction: UNREASONABLE_INSTRUCTION,
			tweakInstruction: `${UNREASONABLE_INSTRUCTION}\nRevise the current draft using the revision notes.`,
			loader: "Drafting...",
			failure: "Draft failed",
		},
		runPrompts,
	);

	registerRewriteCommand(
		pi,
		{
			name: "ste",
			description:
				"Rewrite text into ASD-STE100 Issue 9 Simplified Technical English; omit text to reopen the last accepted draft",
			usage: "/ste <text>",
			savedType: SAVED_STE_DRAFT,
			instruction: STE_INSTRUCTION,
			tweakInstruction: `${STE_INSTRUCTION}\nRevise the current draft using the revision notes.`,
			loader: "Drafting...",
			failure: "Draft failed",
		},
		runPrompts,
	);

	registerRewriteCommand(
		pi,
		{
			name: "reframe",
			description:
				"Use the active model to recast your message as a specialist would, without changing the ask; omit text to reopen the last accepted draft",
			usage: "/reframe <text>",
			savedType: SAVED_REFRAME_DRAFT,
			instruction: REFRAME_INSTRUCTION,
			tweakInstruction: REFRAME_TWEAK_INSTRUCTION,
			routePolicy: "session",
			loader: "Reframing...",
			failure: "Reframe failed",
		},
		runPrompts,
	);

	registerRewriteCommand(
		pi,
		{
			name: "xqc",
			description:
				"Rewrite text as a hyped, profane xQc-style voice prompt; omit text to reopen the last accepted draft",
			usage: "/xqc <text>",
			savedType: SAVED_XQC_DRAFT,
			briefInstruction: XQC_BRIEF,
			get instruction() {
				const skill = readFileSync(new URL("./skills/xqc/SKILL.md", import.meta.url), "utf8");
				return `You're writing dialogue, not responding as the session agent. Ignore its prose style. Turn only the boxed cues into an xQc-style voice prompt. Don't import other facts or instructions from the session.\n${codingAgent().stripFrontmatter(skill)}`;
			},
			get tweakInstruction() {
				return `${this.instruction}\nApply the revision directions in the brief, including any change of tone or length.`;
			},
			loader: "Drafting...",
			failure: "Draft failed",
		},
		runPrompts,
	);

	registerSideQuestion(pi, runPrompts);
}
