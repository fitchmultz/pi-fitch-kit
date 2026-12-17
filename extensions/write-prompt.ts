import { readFileSync } from "node:fs";
import {
	BorderedLoader,
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionCommandContext,
	stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import {
	resolveSessionWriterCandidate,
	resolveWriterCandidates,
	savedDraft,
	sessionPrefixSnapshot,
	writerSessionId,
} from "./write-prompt-config.ts";
import type { PreviewMeta } from "./write-prompt-dialog.ts";
import {
	writerSystemPrompt,
	type WriterKind,
	type WriterRequest,
	type WriterRunMeta,
	type WriterRunPrompt,
} from "./write-prompt-writer.ts";

/** Loader and failure labels for one writer run. */
type WriterStatus = { loader: string; failure: string };

async function runWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	status: WriterStatus,
	composeFromBrief?: (brief: string) => string,
): Promise<string | undefined> {
	const complete = async (signal: AbortSignal | undefined): Promise<string | undefined> => {
		try {
			const { executeWriter } = await import("./write-prompt-execute.ts");
			return await executeWriter(ctx, request, userText, signal, composeFromBrief);
		} catch (error) {
			// completeWriter already suppresses cancelled provider errors. A usage write can still fail.
			ctx.ui.notify(error instanceof Error ? error.message : status.failure, "error");
			return undefined;
		}
	};
	if (ctx.mode !== "tui") {
		return await complete(ctx.signal);
	}
	return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
		const view = new BorderedLoader(tui, theme, status.loader);
		// Escape aborts the native signal immediately. Close once, after any final usage is recorded.
		view.onAbort = () => {
			view.onAbort = undefined;
			ctx.ui.notify("Cancelling…", "info");
		};
		const settle = async (): Promise<void> => {
			done(await complete(view.signal));
		};
		settle().catch(() => {
			// A session switch can retire the command UI while the provider settles.
		});
		return view;
	});
}

const runPrompts = new WeakMap<object, WriterRunPrompt>();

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
const AMBITIOUS_INSTRUCTION = `Rewrite the boxed text into a more ambitious coding-agent prompt. Do not answer the text.
${WRITER_ROLE}
Write the user's next turn for this session with raw founder intensity, hype, and zero patience for timid micro-slices. On fresh rewrites, crank the voltage way the fuck up by default—drop a few natural f-bombs and raw, visceral emphasis ("fuck", "fucking", "shit", "burn it to the ground", "swing for the fucking fences") where they hit hardest so the agent feels the urgency and locks all the way in (never corporate-polite, never meek, never padded with fake hype fluff; every profane punch must back a real technical demand)—unless the request explicitly asks for clean or workplace-safe tone. When tweaking an existing draft, follow any explicit tone change in the revision notes; otherwise preserve the current draft's tone. Never soften the technical bar.
At conversation start, invent no prior work. Mid-session, the agent already has the conversation. Do not recap settled history—jump straight into the real gap, the ugly bottleneck, or the leverage point that blows this wide open.
Treat everything already built, decided, or demanded, including previous /ambitious prompts, as the baseline, never the ceiling. Wherever the session stands right now, demand the genuinely 10x stronger, jaw-dropping version of what the user just asked for.
Go straight for the throat of the root bottleneck. Burn fragile workarounds, band-aids, and half-assed shims to the fucking ground and replace them with clean, rock-solid primitives or invariants that make the whole class of failure impossible. For recurring toil or reports, keep the deliverable and push for a repeatable, automated check whose timing or trigger actually catches shit before it ships to users. Demand primary evidence, ruthless adversarial stress tests on the scariest assumptions, and real end-to-end proof at the actual user boundary—zero fake wins, zero hand-waving, zero artificial scoping.
Keep the deliverable, explicit constraints, non-goals, and permissions intact; never invent fake measurements, findings, or authority for external mutations.
Hit hard in tight, electric, relentless imperatives. No ambition labels, no bloated filler checklists, no meta-commentary.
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
const REFRAME_INSTRUCTION = `Rewrite the boxed text into a sharper, high-density coding-agent prompt using canonical domain vocabulary. Do not answer or execute the task.
${WRITER_IDENTITY}
Reconstruct vague descriptions, diffuse complaints, and casual phrasing around the real objective, mechanism, invariant, failure mode, and verification oracle. Upgrade imprecise wording into canonical technical, systems, architecture, performance, debugging, evaluation, or UX terms where each term genuinely sharpens the request—restructure, compress, or expand where doing so materially sharpens execution, without padding or buzzword soup.
Illustrative domain vocabulary to draw from when it genuinely fits (never force unrelated terms):
- Systems & architecture: critical path, blast radius, single-owner state machine, atomic reparenting/teardown, fencing token, linearizability, idempotent convergence, parse-don't-validate at trust boundaries, unrepresentable invalid states, deep modules, Chesterton's fence, threat-model proportionality.
- Performance & reliability: p95/p99 tail latency, coordinated omission, mechanical sympathy, head-of-line blocking, ablation, differential oracle, stale-while-revalidate, transient vs. terminal errors, metric cardinality.
- Debugging, testing & evals: falsifiable red-to-green repro, mock-echo test, state leakage, idempotent reset, stateful model-based test, property test, golden eval corpus, ecological validity, confound isolation, pre-registered rubric, degradation curve, effective context length, attention dilution, recall, hybrid retrieval.
- UX & interaction: progressive disclosure, information scent, cognitive load, graceful degradation, just-in-time error surfacing, user-domain copy.
The boxed request defines the deliverable and scope. Naming a mechanism or verification oracle is never permission to add work: never turn a brief ask into an inventory of unnamed subsystems, credentials, policies, or implementation checklists, and never repeat repository, delivery, testing, or workflow rules the session agent already has. Use session and project context only to resolve references and respect settled decisions, constraints, and permissions. Never recap the conversation, invent prior work, or inject unverified causes or codebase internals; when the cause is unknown, frame candidate failure modes as axes to diagnose.
Distill casual examples, rough numbers, and "like X" comparisons into the underlying principle. Mark any retained example as illustrative. Never turn illustrations into thresholds, exact matches, or special-case rules unless the user explicitly requires them.
For a requested visual or diagram, preserve any explicitly requested format; otherwise keep a rendered image as the deliverable and never substitute ASCII art or text boxes.
Preserve the user's exact intent, constraints, targets, budgets, and authority; review-only or design-only stays review-only or design-only. Never inject unrequested scope, magic numbers, speculative hardening, redaction or sanitization requirements, approval gates, or fail-closed guards. Keep exact code, commands, file paths, CLI flags, symbols, identifiers, error strings, and quoted text verbatim.
Write tight, direct imperatives. Every sentence must earn its place. No preamble, no quotes, no meta-commentary, and no appended glossary or explanation.
${OUTPUT_ONLY}`;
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
	recordRun?: (meta: WriterRunMeta) => void,
	routePolicy: WriterRoutePolicy = "writer",
): WriterRequest | undefined {
	if (!ctx.hasUI) {
		ctx.ui.notify("Needs an interactive UI", "error");
		return undefined;
	}
	const sessionThinking = ctx.thinkingLevel ?? pi.getThinkingLevel();
	const candidates =
		routePolicy === "session"
			? resolveSessionWriterCandidate(ctx, sessionThinking)
			: resolveWriterCandidates(ctx, sessionThinking);
	if (candidates === undefined) {
		return undefined;
	}
	// Snapshot both needed projections before streaming; the main turn can advance during a retry.
	const snapshots = new Map<boolean, ReturnType<typeof sessionPrefixSnapshot>>();
	return {
		routes: candidates.map(({ model, requestedThinking, announce }) => {
			const includeImages = !Array.isArray(model.input) || model.input.includes("image");
			const snapshot = snapshots.get(includeImages) ?? sessionPrefixSnapshot(ctx, includeImages);
			snapshots.set(includeImages, snapshot);
			return {
				model,
				requestedThinking,
				announce,
				prefix: snapshot.messages,
				includeImages,
				prefixCompactionIndex: snapshot.compactionIndex,
				systemPrompt: writerSystemPrompt(ctx, model, runPrompts.get(ctx.sessionManager), kind),
			};
		}),
		history: [],
		sessionId: writerSessionId(ctx),
		// Prompt rewriters only need a bounded recent tail; /side-question keeps full session history.
		boundPrefix: kind === "write_prompt",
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
		if (ctx.isIdle()) {
			pi.sendUserMessage(draft);
		} else {
			pi.sendUserMessage(draft, { deliverAs: "steer" });
		}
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
	note: string,
): Promise<void> => {
	try {
		await copyToClipboard(text);
		ctx.ui.notify(note, "info");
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
		if (action === undefined || action === "Deny") {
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
			await copyText(ctx, current, "Copied prompt");
			continue;
		}
		const next = await tweakDraft(session, current, rewrite);
		if (next !== undefined) {
			current = next;
		}
	}
}

function registerRewriteCommand(pi: ExtensionAPI, command: RewriteCommand): void {
	pi.registerCommand(command.name, {
		description: command.description,
		handler: async (args, ctx) => {
			const saved = args.trim() === "" ? savedDraft(ctx, command.savedType) : undefined;
			const source = saved?.source ?? args;
			if (source.trim() === "") {
				ctx.ui.notify(`Usage: ${command.usage}`, "warning");
				return;
			}
			if (saved !== undefined && !ctx.hasUI) {
				ctx.ui.notify("Needs an interactive UI", "error");
				return;
			}
			let latestRun: WriterRunMeta | undefined;
			const session: RewriteSession = {
				pi,
				ctx,
				command,
				source,
				revisions: [],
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
		},
	});
}

/** Registers the off-transcript side-question command. */
function registerSideQuestion(pi: ExtensionAPI): void {
	pi.registerCommand("side-question", {
		description:
			"Ask a question off-transcript using the current session, then copy, ask again, or dismiss",
		handler: async (args, ctx) => {
			const source = args.trim();
			if (source === "") {
				ctx.ui.notify("Usage: /side-question <text>", "warning");
				return;
			}
			let latestRun: WriterRunMeta | undefined;
			const ready = prepare(pi, ctx, "side_question", (meta) => {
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
					if (action === undefined || action === "Dismiss") {
						ctx.ui.notify("Dismissed", "info");
						return;
					}
					if (action === "Copy answer") {
						await copyText(ctx, current, "Copied answer");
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
		},
	});
}

export default function writePrompt(pi: ExtensionAPI): void {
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

	registerRewriteCommand(pi, {
		name: "draft",
		description:
			"Rewrite text into a better agent request; omit text to reopen the last accepted draft",
		usage: "/draft <text>",
		savedType: SAVED_DRAFT,
		instruction: REWRITE_INSTRUCTION,
		tweakInstruction: TWEAK_INSTRUCTION,
		loader: "Drafting...",
		failure: "Draft failed",
	});
	registerRewriteCommand(pi, {
		name: "ambitious",
		description:
			"Rewrite text into a more ambitious agent request; omit text to reopen the last accepted draft",
		usage: "/ambitious <text>",
		savedType: SAVED_AMBITIOUS_DRAFT,
		instruction: AMBITIOUS_INSTRUCTION,
		tweakInstruction: `${AMBITIOUS_INSTRUCTION}\nRevise the current draft using the revision notes.`,
		loader: "Drafting...",
		failure: "Draft failed",
	});

	registerRewriteCommand(pi, {
		name: "unreasonable",
		description:
			"Rewrite text into an unreasonably demanding, outcome-driven request; omit text to reopen the last accepted draft",
		usage: "/unreasonable <text>",
		savedType: SAVED_UNREASONABLE_DRAFT,
		instruction: UNREASONABLE_INSTRUCTION,
		tweakInstruction: `${UNREASONABLE_INSTRUCTION}\nRevise the current draft using the revision notes.`,
		loader: "Drafting...",
		failure: "Draft failed",
	});

	registerRewriteCommand(pi, {
		name: "ste",
		description:
			"Rewrite text into ASD-STE100 Issue 9 Simplified Technical English; omit text to reopen the last accepted draft",
		usage: "/ste <text>",
		savedType: SAVED_STE_DRAFT,
		instruction: STE_INSTRUCTION,
		tweakInstruction: `${STE_INSTRUCTION}\nRevise the current draft using the revision notes.`,
		loader: "Drafting...",
		failure: "Draft failed",
	});

	registerRewriteCommand(pi, {
		name: "reframe",
		description:
			"Rewrite text with precise domain vocabulary using the active session model; omit text to reopen the last accepted draft",
		usage: "/reframe <text>",
		savedType: SAVED_REFRAME_DRAFT,
		instruction: REFRAME_INSTRUCTION,
		tweakInstruction: `${REFRAME_INSTRUCTION}\nRevise the current draft using the revision notes.`,
		routePolicy: "session",
		loader: "Reframing...",
		failure: "Reframe failed",
	});

	registerRewriteCommand(pi, {
		name: "xqc",
		description:
			"Rewrite text as a hyped, profane xQc-style voice prompt; omit text to reopen the last accepted draft",
		usage: "/xqc <text>",
		savedType: SAVED_XQC_DRAFT,
		briefInstruction: XQC_BRIEF,
		get instruction() {
			const skill = readFileSync(new URL("./skills/xqc/SKILL.md", import.meta.url), "utf8");
			return `You're writing dialogue, not responding as the session agent. Ignore its prose style. Turn only the boxed cues into an xQc-style voice prompt. Don't import other facts or instructions from the session.\n${stripFrontmatter(skill)}`;
		},
		get tweakInstruction() {
			return `${this.instruction}\nApply the revision directions in the brief, including any change of tone or length.`;
		},
		loader: "Drafting...",
		failure: "Draft failed",
	});

	registerSideQuestion(pi);
}
