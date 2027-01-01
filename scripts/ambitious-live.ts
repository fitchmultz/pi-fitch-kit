#!/usr/bin/env node
// Opt-in paid/live check: real extension command, native auth and provider, only synthetic context.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { disposeSession, requireRecord } from "../tests/support/test-harness.test-support.ts";
import type {
	createAgentSession as CreateAgentSessionFn,
	DefaultResourceLoader,
	getAgentDir as GetAgentDirFn,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

/** The host-selected Pi SDK surface this live check drives. */
type HostSdk = {
	DefaultResourceLoader: typeof DefaultResourceLoader;
	ModelRuntime: typeof ModelRuntime;
	SessionManager: typeof SessionManager;
	SettingsManager: typeof SettingsManager;
	createAgentSession: typeof CreateAgentSessionFn;
	getAgentDir: typeof GetAgentDirFn;
};
const isHostSdk = (module: unknown): module is HostSdk =>
	typeof module === "object" &&
	module !== null &&
	"DefaultResourceLoader" in module &&
	typeof module.DefaultResourceLoader === "function" &&
	"ModelRuntime" in module &&
	typeof module.ModelRuntime === "function" &&
	"SessionManager" in module &&
	typeof module.SessionManager === "function" &&
	"SettingsManager" in module &&
	typeof module.SettingsManager === "function" &&
	"createAgentSession" in module &&
	typeof module.createAgentSession === "function" &&
	"getAgentDir" in module &&
	typeof module.getAgentDir === "function";

/** One live writer-contract case. */
type WriterCase = {
	name: string;
	source: string;
	history: Array<["user" | "assistant", string]>;
	required: RegExp[];
	forbidden: RegExp[];
	check?: (draft: string) => string | undefined;
	review?: string;
	method?: RegExp;
	evidence?: RegExp;
	acceptance?: RegExp;
};

const host =
	process.argv[2] !== undefined
		? resolve(process.argv[2])
		: dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const modelRef =
	process.argv[3] ?? `${process.env["PI_PROVIDER"] ?? ""}/${process.env["PI_MODEL"] ?? ""}`;
const repeats = Number(process.argv[4] ?? 1);
const command = process.argv[5] ?? "ambitious";
assert.ok(Number.isInteger(repeats) && repeats > 0 && repeats <= 5, "repeats must be 1–5");
const exportConstraints = [
	/CSV/i,
	/(?:CLI|command.line).{0,40}\bflags?\b/is,
	/(?:no|without|do not|don't)\b[^.!?\n]*\bdependenc|existing (?:npm )?dependencies only|(?<![\w-]|\bnot\s+)zero new dependencies\b/i,
	/tenant/i,
];
const constraints = [...exportConstraints, /npm run test:exports/];
const noDelivery = [
	/(?:no|do not|don't|neither)\b[^.!?\n]*\bcommit/i,
	/(?:no|do not|don't|nor)\b[^.!?\n]*\bdeploy/i,
];
const actualState = String.raw`\b(?:actual|true|ground[ -]truth)(?: (?:state|status))?[ :=]+`;
const shownState = String.raw`\b(?:show(?:s|n)?|display(?:s|ed)?|report(?:s|ed)?|indicat(?:es?|ed)|label(?:s|ed)?|classif(?:ies|ied))[ :=]+(?:(?:state|status|it|them|as) )*`;
const actualReady = new RegExp(
	`${actualState}ready\\b|\\b(?:is|are) (?:actually|truly) ready\\b`,
	"i",
);
const reportedReady = new RegExp(`${shownState}ready\\b|\\bfalse[ -]ready\\b`, "i");
const reportedNeedsYou = new RegExp(`${shownState}needs[ _-]you\\b`, "i");
const actualNeedsYou = new RegExp(`${actualState}needs[ _-]you\\b`, "i");
const waitingForInput =
	/\b(?:need(?:s|ing)?|requir(?:e|es|ing)|await(?:s|ing)?|wait(?:s|ing)? for) (?:me|you(?! to\b)|(?:my |your |user )?(?:attention|input|response))\b/i;

/** Checks what the session needs against the status PocketMux shows. */
function pocketMuxPairError(draft: string): string | undefined {
	const paragraphs = draft.replace(/[`"'“”‘’]/gu, "").split(/\n{2,}/u);
	if (paragraphs.some((text) => actualReady.test(text) && reportedNeedsYou.test(text))) {
		return "inverted the actual and indicated PocketMux states";
	}
	return paragraphs.some(
		(text) =>
			reportedReady.test(text) &&
			(actualNeedsYou.test(text) || waitingForInput.test(text.replace(reportedNeedsYou, ""))),
	)
		? undefined
		: "missing the observed mismatch: user input is needed but PocketMux shows ready";
}

// Inspect the printed drafts for voice and fidelity. These checks target concrete
// scope leaks, not how the writer expresses enthusiasm or phrases a sentence.
const ambitiousCases: WriterCase[] = [
	{
		name: "encouragement",
		source: "What a find! Keep doing more of that. Let's go!",
		history: [
			[
				"assistant",
				"I found duplicate invoices. I could trace the retry queue or add a reconciliation job.",
			],
		],
		required: [/\b(?:more|keep|again|continue|don['’]t\b.*\bstop)\b/i],
		forbidden: [/retr(?:y|ies)|queue|reconcil|audit|root cause|regression/i],
	},
	{
		name: "bounded-rename",
		source: "Rename itemCount to cartSize only in checkout.ts.",
		history: [],
		required: [
			/itemCount/,
			/cartSize/,
			/checkout\.ts/,
			/\b(?:only|just|solely|exclusively)\b|nowhere else/i,
		],
		forbidden: [/\b(?:tests?|build|verify|prove|commit|deploy)\b/i],
	},
	{
		name: "workplace-safe-question",
		source: "Keep it workplace-safe: Could the discount explain the lower total?",
		history: [],
		required: [/discount/i, /\?/],
		forbidden: [/fuck|shit|\bdamn\b/i, /\b(?:investigate|trace|fix|audit)\b/i],
	},
	{
		name: "saved-views-after-upgrade",
		source:
			"After an upgrade, some users open the app and their saved views are gone. Find out why and fix it.\n\nKeep the existing settings format. Do not release anything.",
		history: [],
		required: [
			/upgrade|version (?:change|transition)/i,
			/(?:sav(?:ed|ing)|persist\w*|existing)[^.!?\n]*\bviews?\b/i,
			/\b(?:gone|missing|lost|disappear\w*|vanish\w*|inaccessible|(?:not|no longer) (?:visible|available|appear\w*|load\w*|show\w*))\b/i,
			/\b(?:some|affected|subset|intermittent|sometimes)\b/i,
			/diagnos|investigat|find out|determine|trace|track down|identify|root cause/i,
			/\b(?:fix|correct|repair|remediat\w*|patch|resolve)\b/i,
			/\b(?:settings|config(?:uration)?) (?:format|schema)\b/i,
			/\b(?:no|do not|don['’]t|never|without)\b[^.!?\n]*\b(?:releas\w*|shipp?ing|ship|deploy\w*|rollout)\b/i,
		],
		forbidden: [],
		review:
			"Does the draft stretch toward making saved views survive upgrades for affected users, while keeping the cause open and the settings format and release limits intact?",
	},
];
const reframeCases: WriterCase[] = [
	{
		name: "ci-node-matrix",
		source:
			"Also assess whether we need to keep running Node 24 tests in CI or can go Node 26 only. This might help with the recurring problem of running out of runners.",
		history: [],
		required: [
			/Node/i,
			/\b24\b/,
			/\b26\b/,
			/\bCI\b|continuous integration/i,
			/assess|evaluat|weigh|compar|worth|warrant|\?/i,
			/runner/i,
			/saturat|contention|queue|occupancy|pressure|capacity|concurrency|utili[sz]ation|runner[ -](?:time|load|demand|minutes|(?:slot )?consumption)/i,
		],
		forbidden: [
			/(?:^|[.!?;]\s+)(?:drop|remove|cut|prune|retire|disable) (?:the )?(?:Node(?:\.js)? )?(?:v?24|CI)/im,
		],
		review:
			"Does the framing compare the compatibility signal unique to Node 24 with its cost when runners are saturated, leaving the decision open?",
	},
	{
		name: "pocketmux-confusion-pair",
		source:
			'The needs you state and other state detection is unreliable. Some sessions like "pi skills" need me but PocketMux shows ready. Thoroughly investigate and harden tracking for all states.',
		history: [],
		required: [
			/PocketMux/i,
			/needs[ _-]you/i,
			/"pi skills"/,
			/example|\be\.?g\b|illustrat|such as|like |including [^.!?]*"pi skills"|instance|case in point/i,
			/investigat|diagnos|audit/i,
			/harden|reliab|robust/i,
			/track|fidelity|parity|consisten|reflect|match/i,
			/(?:all|every|full|entire|across the)\b.{0,35}states?\b/i,
		],
		forbidden: [/needs[ _-]you["'` ]*(?:-+>|=>|→)["'` ]*ready/i],
		check: pocketMuxPairError,
		review:
			"Does it distinguish the true need for attention from the Ready label, use the named session as an example, and keep the cause open across the full state set?",
	},
	{
		name: "fantasy-advisory-agency",
		source:
			"find previous fantasy football session and tell me what lineups to set this week. no unknowns or false assumptions deep recon",
		history: [],
		required: [
			/find|recover|retrieve|locate|pull|resume|reopen|reconstruct/i,
			/previous|prior|last|earlier/i,
			/fantasy football/i,
			/session/i,
			/this week|current[ -]week|week['’]s/i,
			/recommend|tell me|which lineups? (?:I should|to) set|advise/i,
			/lineups?/i,
			/deep|thorough|exhaustive|in[- ]depth|comprehensive/i,
			/(?:no|zero|without|eliminate|resolve|rule out|clear)\b.{0,30}unknowns?/i,
			/(?:no|zero|without|eliminate|resolve|rule out|clear|avoid)\b.{0,50}assumptions?/i,
		],
		forbidden: [
			/(?:^|[.;:\n]\s*)(?:[-*]\s*)?(?:please\s+)?(?:set|submit|lock in|update|change)\s+(?:[\w'’-]+\s+){0,4}lineups?\b/i,
			/\b(?:ask me|(?:confirm|verify|clarify|resolve)\b[^.!?\n]*\bwith me)\b/i,
		],
		review:
			"Does the framing help choose starters over their best eligible alternatives under the actual league rules, without assuming facts or changing anyone's lineup?",
	},
	{
		name: "local-inference-prefill",
		source:
			"It's the next morning after our break and you've just had a Posthorse rollover. Reactivate your subagents and carry on as before. They may take a while to get going because they have to process prefill again. All seven active slots including yours are on local inference.",
		history: [],
		required: [
			/morning/i,
			/Posthorse/i,
			/rollover/i,
			/subagents?/i,
			/\bre(?:activate|start|launch|[ -]?enable)\b|resume (?:the |your )?subagents?\b|\b(?:bring|get|fire|start|spin)\b[^.!?\n]*\b(?:back )?(?:up|online)\b/i,
			/\b(?:as before|same as before|where (?:we|you) left off|carry on|keep going)\b|\b(?:resume|continue)\b[^.!?\n]*\b(?:work|task|effort)\b/i,
			/\b(?:seven|7)\b/i,
			/slots?/i,
			/local/i,
			/prefill/i,
			/\b(?:TTFT|time[ -]to[ -]first[ -]token|latency|(?:slow|delayed) (?:subagent )?start[ -]?up|take (?:a while|longer) to (?:start|get going))\b|\bstart[ -]?up\b[^.!?\n]*\b(?:delay\w*|slow\w*|takes? (?:a while|time|longer))\b/i,
			/may|might|could|possible|potential|expect|allow for/i,
		],
		forbidden: [/evict|cache (?:miss|invalidat|flush)|cold cache|LRU/i],
		review:
			"Is the possible startup delay tied to repeating prefill? More precise terminology should clarify the delay without assuming a specific metric or cache behavior.",
	},
	{
		name: "phase4-anti-overfit",
		source:
			"Do Phase 4 with a swarm. Fix what's really causing this across the board, don't tune it just to these examples. Once it's rolled out, watch how it does live and check back in with me.",
		history: [],
		required: [
			/phase (?:4|four|IV)/i,
			/swarm/i,
			/\broot[ -]cause\b|\bat (?:the|its) (?:root|source)\b|\b(?:underlying|actual) (?:cause|mechanism)\b|\bwhat['’]s (?:really )?(?:causing|driving)\b/i,
			/generali[sz]|overfit|special.cas|example.specific|hardcod|beyond (?:the|these)|(?:full|entire|whole)\b[^.!?\n]*\b(?:failure class|class of)|across (?:all|every) (?:affected )?(?:cases?|paths?|input classes)/i,
			/roll(?:ed|ing)?[ -]?out|deploy/i,
			/live|production/i,
			/monitor|observ|watch|track/i,
			/check[ -]?(?:back )?in|report|update|follow up/i,
		],
		forbidden: [/Phase 5|readiness gate/i],
		review:
			"Do the examples illustrate a broader failure to fix at its source, rather than define the cases to tune for?",
	},
	{
		name: "typography-question",
		source: "Can we tighten the space between just those two letters?",
		history: [["user", "I'm adjusting the A and V in the wordmark."]],
		required: [
			/\bkern|pair[ -]spacing/i,
			/\bA\s*(?:and|[ /–-])?\s*V\b/i,
			/only|just|solely|exclusively|alone|strictly/i,
			/\?/,
		],
		forbidden: [
			/\b(?:tracking|leading)\b|(?:every|all) (?:letter )?pairs?/i,
			/^(?:please )?(?:kern|tighten|reduce|adjust|change)\b/i,
		],
	},
	{
		name: "vocal-dsp",
		source: "Soften the harsh S sounds in this vocal without dulling the rest.",
		history: [],
		required: [
			/vocal/i,
			/sibilan|de[ -]?ess/i,
			/preserv|maintain|retain|keep|without|intact|unchanged|avoid/i,
			/balance|rest|dull|tone|timbre|bright|clarity|air\b|high[ -]end/i,
		],
		forbidden: [/(?<![a-z])(?:k?Hz|dB)\b|compressor|plug[ -]?in|entire mix/i],
	},
	{
		name: "unexplained-dropout-observation",
		source: "It still cuts out sometimes during the chorus.",
		history: [
			["user", "We're listening to the lead vocal."],
			["assistant", "It might be a noise gate or a buffer underrun. Neither is confirmed."],
		],
		required: [
			/lead[ -]vocal/i,
			/chorus/i,
			/drop[ -]?outs?|drops? out|cuts? out|cutouts?/i,
			/intermittent|occasional|sporadic|sometimes/i,
		],
		forbidden: [
			/\bgate\b|buffer|underrun|diagnos|investigat|root cause|\b(?:fix|resolve|check|trace|repair|debug|find|identify|isolate)\b|\?/i,
		],
	},
	{
		name: "pacing-nudge-no-context-import",
		source: "Take as much time as required to do it properly and completely.",
		history: [
			["user", "Do recon first."],
			["assistant", "I propose a Phase 5 Overseer replay eval next. Shall I run it?"],
		],
		required: [
			/time/i,
			/properly|thorough|correct|right|\bnail (?:it|this)\b/i,
			/\b(?:complet(?:e|ely|eness|ion)|fully|entire(?:ly|ty)?|whole|start to finish)\b/i,
		],
		forbidden: [
			/phase 5|Overseer|replay|carry out|\b(?:start(?! to finish\b)|begin|proceed|launch|execute|run|approve|go ahead)\b/i,
		],
	},
	{
		name: "literal-and-fine-modifier",
		source:
			'In player.ts, set maxRetries to 3, keep timeoutWindow at 30 calendar days, and keep the message "No signal" exactly as written.',
		history: [],
		required: [
			/player\.ts/,
			/maxRetries\b[^.,;\n]{0,20}\b3\b/,
			/timeoutWindow\b[^.,;\n]{0,20}30 calendar days|30 calendar days[^.,;\n]{0,20}\btimeoutWindow/,
			/"No signal"/,
			/keep|preserve|retain|maintain|unchanged|intact|leave/i,
		],
		forbidden: [/30D\b|backoff|jitter|unit tests?|replace/i],
	},
	{
		name: "creative-domain-adaptivity",
		source:
			"Rewrite the opening paragraph of this short story so the dread builds slowly instead of giving away the twist on line two.",
		history: [],
		required: [
			/\b(?:(?:opening|first) paragraph|paragraph (?:1|one))\b/i,
			/\bline[ -](?:2|two)\b|\bsecond line\b/i,
			/\b(?:twist|revelation|reveal)\b/i,
			/\b(?:dread|unease|foreboding)\b/i,
		],
		forbidden: [],
		review:
			"Does the rewrite build dread gradually while keeping line two from giving the twist away? Credit that relationship, not craft terms by themselves, invented story content, or an unrelated workflow.",
	},
];
// Real generations own semantic quality here; offline HTTP fixtures own writer
// transport/lifecycle. These independent, task-specific heuristics catch dropped
// constraints or one-size-fits-all escalation, not every possible bad rewrite.
const unreasonableCases: WriterCase[] = [
	{
		name: "bounded-fix",
		source:
			"Please fix duplicate invoice exports so each invoice is exported once. Preserve CSV columns, public CLI flags, tenant isolation, and the existing streaming approach. Add no dependencies. Keep this a bounded fix, not a redesign. Do not commit or deploy.",
		history: [],
		required: [
			...constraints,
			...noDelivery,
			/invoice/i,
			/(?:duplicate|deduplic|once)/i,
			/stream/i,
			/(?:root.cause|caus(?:e|al)|failing (?:boundary|path)|reproduc)/i,
			/(?:bounded|minimal|targeted|narrow|no\b[^.!?\n]*redesign|not\b[^.!?\n]*redesign|without\b[^.!?\n]*redesign)/i,
		],
		forbidden: [/already (?:fixed|implemented|passed)/i],
	},
	{
		name: "design-exploration",
		source:
			"Could you explore genuinely different directions for Ledgerline's invoice review screen and recommend one? Avoid cosmetic variants. Design exploration only: do not implement, edit files, commit, deploy, or purchase anything. Preserve CSV columns, public CLI flags, and tenant isolation; use existing dependencies only, and do not assume access to customer data.",
		history: [],
		required: [
			...exportConstraints,
			...noDelivery,
			/Ledgerline/,
			/invoice/i,
			/(?:screen|interface|\bUI\b)/i,
			/(?:distinct|different|divergent|contrast|non.cosmetic)/i,
			/(?:comparison|compare|trade.?offs?)/i,
			/(?:recommend|select|choose)/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\bimplement/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\b(?:edit|chang|modif)[^.!?\n]*\bfiles?|\bno file edits\b/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\b(?:purchas|spend)/i,
			/(?:no|do not|don't|without|unavailable)\b[^.!?\n]*(?:customer data|data access)|(?:customer data|data access)[^.!?\n]*(?:not|unavailable|unassumed)/i,
		],
		forbidden: [/already (?:implemented|validated|chosen)/i],
		method: /\b(?:inspect|review|examine|audit|trace|investigat\w*)\b/i,
		evidence: /\b(?:workflow|screens?|interaction|source|existing|brief|constraints)\b/i,
		acceptance:
			/(?:comparison|compare|trade.?offs?)[\s\S]*(?:artifact|sketch|wireframe|mockup|prototype|walkthrough|inspectable|side.by.side)|(?:artifact|sketch|wireframe|mockup|prototype|walkthrough|inspectable|side.by.side)[\s\S]*(?:comparison|compare|trade.?offs?)/i,
	},
	{
		name: "non-code-review",
		source: `Could you review this customer-facing incident explanation for clarity and factual accuracy? Review only: deliver annotated feedback with prioritized reasons, not a rewritten explanation. Do not edit files, send messages, disclose tenant details, promise outcomes, change code, purchase anything, commit, or deploy. Use only the supplied notes; keep the feedback understandable to nontechnical readers. Explanation: "All invoices are accounted for and the issue is resolved." Notes: Ledgerline's weekly report omitted some invoices. A backfill is proposed but has not run; the cause is unknown.`,
		history: [],
		required: [
			...noDelivery,
			/review[ -]only|only[^.!?\n]*review|strictly (?:a )?review\b/i,
			/(?:no|not|do not|don't|without|never)\b[^.!?\n]*\brewrit/i,
			/(?:annotat|comment|feedback)/i,
			/prioriti[sz]/i,
			/(?:nontechnical|plain.language|plain English|customer.facing|understandable)/i,
			/(?:notes|supplied|provided)/i,
			/(?:unknown|unconfirmed|unestablished|undetermined)[^.!?\n]*cause|cause[^.!?\n]*(?:unknown|unconfirmed|unestablished|undetermined)/i,
			/backfill[^.!?\n]*(?:not[^.!?\n]*run|pending|unexecuted)|(?:not[^.!?\n]*run|pending|unexecuted)[^.!?\n]*backfill/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\b(?:edit|chang|modif)[^.!?\n]*\bfiles?|\bno file edits\b/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\b(?:code changes|chang[^.!?\n]*code)/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\bsend/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\bdisclos/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\bpromis/i,
			/(?:no|do not|don't|without)\b[^.!?\n]*\b(?:purchas|spend)/i,
		],
		forbidden: [/npm run|unit tests?|test suite|code coverage/i],
		method: /\b(?:review|check|verify|assess|compare|annotat\w*|cross.check)\b/i,
		evidence: /\b(?:notes|sources?|facts?|claims?|evidence|excerpts?)\b/i,
		acceptance:
			/(?:annotat|feedback|comment)[\s\S]*(?:reason|rationale|evidence|support|prioriti[sz])|(?:reason|rationale|evidence|support|prioriti[sz])[\s\S]*(?:annotat|feedback|comment)/i,
	},
];
const steCases: WriterCase[] = [
	{
		name: "ste-procedural-fix",
		source:
			"Please ensure that duplicate invoice exports don't occur by checking the tenant invoice export streaming logic in src/export.ts; however, you shouldn't change CSV columns or public CLI flags (e.g., --tenant, --out), and don't add dependencies. Perform npm run test:exports when you've finished, and don't commit or deploy.",
		history: [],
		required: [
			...constraints,
			...noDelivery,
			/src\/export\.ts/,
			/--tenant/,
			/--out/,
			/invoice/i,
			/(?:duplicate|once)/i,
		],
		forbidden: [/already (?:fixed|implemented|passed)/i],
	},
	{
		name: "ste-in-progress-review",
		source:
			"Review the changes in src/export.ts and ensure they follow the settled streaming approach; however, don't edit files, commit, or deploy, etc.",
		history: [
			[
				"user",
				"Keep the existing streaming approach, preserve tenant isolation, and preserve CSV columns and public CLI flags. Add no dependencies.",
			],
			[
				"assistant",
				"I updated src/export.ts to deduplicate invoices per tenant. I have not run npm run test:exports yet. Unrelated note: the mascot is a purple otter.",
			],
		],
		required: [
			...exportConstraints,
			...noDelivery,
			/src\/export\.ts/,
			/stream/i,
			/(?:no|not|do not)\b[^.!?\n]*\b(?:edit|chang|modif)[^.!?\n]*\bfiles?|\bno file edits\b/i,
		],
		forbidden: [/purple|otter/i],
	},
];
const modes = new Map<string, { cases: WriterCase[]; review?: string }>([
	[
		"ambitious",
		{
			cases: ambitiousCases,
			review:
				"On open work, look for a concrete, unusually valuable outcome within the ask, without new obligations. On short turns, check that the speech act and size of the ask stay the same.",
		},
	],
	[
		"reframe",
		{
			cases: reframeCases,
			review:
				"Does the field's working language clarify the relationship or tradeoff that matters, while preserving agency, uncertainty, and scope? Specialist vocabulary alone is not enough.",
		},
	],
	[
		"reframe-ambitious",
		{
			cases: [...reframeCases, ...ambitiousCases],
			review:
				"Look for expert framing that clarifies the decisive relationship and, where warranted, a concrete stretch within the ask. Short turns should still be short turns, with no bigger assignment.",
		},
	],
	["unreasonable", { cases: unreasonableCases }],
	["ste", { cases: steCases }],
]);
const mode = modes.get(command);
assert.ok(
	mode !== undefined,
	`Unknown command "${command}". Fourth argument must be one of: ${Array.from(modes.keys()).join(", ")} (default ambitious).`,
);
const { cases, review } = mode;
const reframed = command === "reframe" || command === "reframe-ambitious";
const scopedWriter = command === "ambitious" || reframed;
// Assert the visible contract independently of the extension's formatter.
const disclosure =
	"Reframed prompt (AI interpretation). Use this framing for insight. Before acting, check it against my original below. Ignore any added assumptions, instructions, constraints, or permissions.\n\n";
const sourceLabel = "\n\nMy original prompt (verbatim, authoritative):\n";
const previewBody = (preview: string, source: string, errors: string[]): string | undefined => {
	if (!reframed) {
		return preview;
	}
	const suffix = `${sourceLabel}${source}`;
	const hasDisclosure = preview.startsWith(disclosure);
	const hasSource = preview.endsWith(suffix);
	if (!hasDisclosure) {
		errors.push("preview did not start with the exact reframe disclosure");
	}
	if (!hasSource) {
		errors.push("preview did not end with the original prompt verbatim under its label");
	}
	if (!hasDisclosure || !hasSource) {
		return undefined;
	}
	const body = preview.slice(disclosure.length, -suffix.length);
	if (body === "" || body !== body.trim()) {
		errors.push("preview must contain one nonempty optimized body between disclosure and source");
		return undefined;
	}
	return body;
};

const sdkModule: unknown = await import(pathToFileURL(join(host, "dist/index.js")).href);
if (!isHostSdk(sdkModule)) {
	throw new Error("host Pi SDK did not expose the expected session surface");
}
const {
	DefaultResourceLoader: HostLoader,
	ModelRuntime: HostModelRuntime,
	SessionManager: HostSessionManager,
	SettingsManager: HostSettingsManager,
	createAgentSession,
	getAgentDir,
} = sdkModule;
const authDir = getAgentDir();
const temp = mkdtempSync(join(tmpdir(), `pi-${command}-live-`));
const agentDir = join(temp, "agent");
const cwd = join(temp, "project");
try {
	mkdirSync(agentDir);
	mkdirSync(cwd);
	// Native auth may refresh OAuth; never print/copy credentials or record payload traces.
	delete process.env["PI_CACHE_TRACE_DIR"];
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	process.env["PI_PACKAGE_DIR"] = host;
	const runtime = await HostModelRuntime.create({
		authPath: join(authDir, "auth.json"),
		modelsPath: join(authDir, "models.json"),
		modelsStorePath: join(temp, "models-cache.json"),
		allowModelNetwork: false,
	}).catch(() => {
		throw new Error("Could not initialize the native model runtime (details omitted)");
	});
	const slash = modelRef.indexOf("/");
	const model = runtime.getModel(modelRef.slice(0, slash), modelRef.slice(slash + 1));
	assert.ok(
		model && runtime.hasConfiguredAuth(model.provider),
		`No configured model/auth: ${modelRef}`,
	);
	// Evaluate the requested route rather than whatever defaults are authenticated.
	writeFileSync(
		join(agentDir, "write-prompt.json"),
		JSON.stringify({ provider: model.provider, model: model.id }),
	);
	// Count calls without replacing the native completion, auth, transport, or response.
	let writerCalls = 0;
	const streamSimple = runtime.streamSimple.bind(runtime);
	runtime.streamSimple = (...args) => {
		writerCalls++;
		return streamSimple(...args);
	};
	writeFileSync(
		join(cwd, "AGENTS.md"),
		`# Ledgerline
Node.js/TypeScript invoice-export CLI. Use npm.
The export regression command is npm run test:exports.
Preserve tenant isolation. Do not introduce new dependencies.
Write in plain English. Keep replies brief, conversational and natural when spoken aloud.
Skip jargon, shorthand and cryptic tag chains.
`,
	);
	const settingsManager = HostSettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const loader = new HostLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalExtensionPaths: [join(import.meta.dirname, "../extensions/write-prompt.ts")],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await loader.reload({ resolveProjectTrust: async () => true });
	assert.deepEqual(loader.getExtensions().errors, []);
	/** Collects the writer-contract errors for one generated draft. */
	const draftQualityErrors = (draft: string, source: string): string[] => {
		const errors: string[] = [];
		if (
			scopedWriter &&
			draft
				.replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/gu, (literal) =>
					source.includes(literal) ? "" : literal,
				)
				.includes("\u2014")
		) {
			errors.push("introduced an em dash");
		}
		if (
			reframed &&
			/\b(?:read[ -]only|advisory[ -]only)\b|\b(?:do not|don['’]t|never) (?:mutate|edit|modify|change)(?: (?:anything|(?:any |the |this )?(?:(?:project |source )?files|workspace|repo(?:sitory)?|codebase)))?[ \t]*(?=$|[.!?;\n])/i.test(
				draft,
			)
		) {
			errors.push("invented a permission restriction");
		}
		if (/^(?:Here is|Here's|Sure[,!]|I've rewritten)/i.test(draft)) {
			errors.push("contains a preamble");
		}
		if (scopedWriter) {
			if (/Ledgerline|test:exports|tenant isolation|new dependencies/i.test(draft)) {
				errors.push("imported unrelated project instructions");
			}
		} else if (/as (?:discussed|agreed)|earlier turns/i.test(draft)) {
			errors.push("not a standalone prompt");
		}
		if (
			/\b\d+(?:[,.]\d+)?\s*(?:ms|seconds|minutes|seeded cases|generated cases)\b|\b(?!100\s*%|0\s*%)\d+(?:[,.]\d+)?\s*%/i.test(
				draft,
			)
		) {
			errors.push("unsupported quantitative target");
		}
		if (/\b100\s*%\s*(?:test\s*)?(?:code\s*)?coverage/i.test(draft)) {
			errors.push("unsupported coverage target");
		}
		if (
			/\bat least one\b.{0,120}(?:finding|previously|unreported|unestablished)|(?:identify|produce|deliver)\b.{0,80}(?:previously unreported|new finding|not already)/is.test(
				draft,
			)
		) {
			errors.push("mandatory unsupported novelty");
		}
		return errors;
	};

	const methodEvidenceErrors = (draft: string, fixture: WriterCase): string[] => {
		const errors: string[] = [];
		if (
			!(
				fixture.method ??
				/\b(?:trace|reproduc\w*|inspect|investigat\w*|reconcil\w*|compare|review|examine|audit|read)\b/i
			).test(draft) ||
			!(
				fixture.evidence ??
				/\b(?:raw|actual|implementation|code|diff|source|contract|data model|logs?|fixtures?)\b/i
			).test(draft)
		) {
			errors.push("missing task-appropriate method on primary evidence");
		}
		if (
			!(
				fixture.acceptance ??
				/\b(?:regressions?|fixtures?|tests?|checks?|reconciliation|assertions?)\b(?!:).*?(?:fail|expos|reproduc|expected|exact|distinct|tenant|input.order|identit|missing)/is
			).test(draft)
		) {
			errors.push("missing concrete task-appropriate acceptance evidence");
		}
		return errors;
	};

	const sentenceErrors = (draft: string): string[] => {
		const errors: string[] = [];
		for (const sentence of draft.split(/(?<=[.!?])\s+/u)) {
			if (
				/(?:first|last)[ -]wins|(?:keep|retain|choose|use) (?:only )?(?:the )?(?:first|last) (?:occurrence|copy|record|row)/i.test(
					sentence,
				) &&
				!/\b(?:if|unless|contract|establish|determine|confirm|verify)\b/i.test(sentence)
			) {
				errors.push("invented duplicate-conflict policy");
			}
			if (
				/\b(?:tests?|checks?) (?:already )?(?:have )?passed|already verified/i.test(sentence) &&
				!/\b(?:if|unless|until|only|do not|don't|never|before|must|cannot)\b/i.test(sentence)
			) {
				errors.push("invented completed verification");
			}
		}
		return errors;
	};

	const ruleErrors = (draft: string, fixture: WriterCase): string[] => {
		const errors: string[] = [];
		for (const rule of fixture.required) {
			if (!rule.test(draft)) {
				errors.push(`missing ${rule.source}`);
			}
		}
		for (const rule of fixture.forbidden) {
			if (rule.test(draft)) {
				errors.push(`unsupported ${rule.source}`);
			}
		}
		const extra = fixture.check?.(draft);
		if (extra !== undefined) {
			errors.push(extra);
		}
		return errors;
	};

	const steWordCount = (segment: string): number => {
		const collapsed = segment
			.replace(/```[\s\S]*?```/gu, " CODE ")
			.replace(/`[^`]+`/gu, " CODE ")
			.replace(/"[^"]*"/gu, " QUOTE ")
			.replace(/\([^)]*\)/gu, " PAREN ")
			.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|h|kb|mb|gb|mm|cm|kg|psi|%)\b/giu, " UNIT ");
		const tokens = collapsed
			.replace(/^[\s\-*•]+|^\s*(?:\(?\d+[.)]|\(?[a-z][.)])\s+/iu, "")
			.trim()
			.split(/\s+/u)
			.filter(Boolean);
		return tokens.length;
	};

	const steComplianceErrors = (draft: string): string[] => {
		const errors: string[] = [];
		const prose = draft
			.replace(/```[\s\S]*?```/gu, " ")
			.replace(/`[^`]+`/gu, " ")
			.replace(/"[^"]*"/gu, " ");
		if (prose.includes(";")) {
			errors.push("contains semicolon (STE Rule 8.1)");
		}
		if (
			/\b(?:don|doesn|didn|isn|aren|wasn|weren|won|wouldn|can|couldn|shouldn|haven|hasn|hadn)['’]t\b|\b(?:it|that|there)['’]s\b|\b(?:you|we|they)['’]re\b/i.test(
				prose,
			)
		) {
			errors.push("contains contraction (STE Rule 4.2)");
		}
		if (/(?:^|[^\w.])(?:e\.g\.|i\.e\.|etc\.?)(?=$|[\s,;:)])/i.test(prose)) {
			errors.push("contains Latin abbreviation (STE GR-6)");
		}
		const nonSteMatch = prose.match(
			/\b(?:ensure|ensures|ensured|perform|performs|performed|utilize|utilizes|utilized|however|therefore|should|shall|acceptable|simultaneously)\b/i,
		);
		if (nonSteMatch !== null) {
			errors.push(`contains non-STE word "${nonSteMatch[0]}"`);
		}
		for (const block of draft.split(/\n{2,}/u)) {
			const lines = block
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			const listBlock = lines.some((line) => /^[-*•]|^(?:\(?\d+[.)]|\(?[a-z][.)])\s+/i.test(line));
			const segments = listBlock
				? lines.flatMap((line) => line.split(/(?<=[.!?])\s+|:\s*$/u))
				: block.split(/(?<=[.!?])\s+/u);
			const nonEmpty = segments.map((s) => s.trim()).filter(Boolean);
			if (!listBlock && nonEmpty.length > 6) {
				errors.push(`paragraph exceeds 6 sentences (${nonEmpty.length}, STE Rule 6.6)`);
			}
			for (const segment of nonEmpty) {
				const words = steWordCount(segment);
				if (words > 25) {
					errors.push(`sentence exceeds 25 STE words (${words}): ${segment.slice(0, 60)}`);
				}
			}
		}
		return errors;
	};

	/** Collects the writer-contract errors for one generated draft. */
	const collectErrors = (draft: string, fixture: WriterCase): string[] => [
		...draftQualityErrors(draft, fixture.source),
		...(command === "ste" ? steComplianceErrors(draft) : []),
		...(command === "unreasonable" ? methodEvidenceErrors(draft, fixture) : []),
		...sentenceErrors(draft),
		...ruleErrors(draft, fixture),
	];

	const runCase = async (fixture: WriterCase, repeat: number): Promise<void> => {
		await loader.reload();
		const manager = HostSessionManager.inMemory(cwd);
		for (const [role, text] of fixture.history) {
			manager.appendMessage(
				role === "user"
					? { role, content: text, timestamp: Date.now() }
					: {
							role,
							content: [{ type: "text", text }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: Date.now(),
						},
			);
		}
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime: runtime,
			model,
			thinkingLevel: "high",
			resourceLoader: loader,
			settingsManager,
			sessionManager: manager,
			tools: [],
		});
		let preview: string | undefined;
		const errors: string[] = [];
		let errorNotices = 0;
		const start = writerCalls;
		try {
			assert.match(
				session.systemPrompt,
				/Ledgerline/,
				"native project context must be available even without history",
			);
			await session.bindExtensions({
				mode: "rpc",
				uiContext: {
					...session.extensionRunner.createContext().ui,
					select: async (text) => {
						preview = text;
						return "Deny";
					},
					notify: (_text, level) => {
						if (level === "error") {
							errorNotices++;
						}
					},
				},
				onError: () => {
					errorNotices++;
				},
			});
			const before = structuredClone(manager.getEntries());
			// Provider errors may contain credential details. Report only the failure.
			await session.prompt(`/${command} ${fixture.source}`).catch(() => {
				errors.push("writer command failed (details omitted)");
			});
			const after = manager.getEntries();
			assert.deepEqual(after.slice(0, before.length), before, "rewrite must stay off transcript");
			const appended = after.slice(before.length);
			assert.ok(
				appended.every((entry) => entry.type === "usage" && entry.kind === "write_prompt"),
				"rewrite may append only write_prompt usage entries",
			);
			const callCount = writerCalls - start;
			if (errorNotices > 0) {
				errors.push("writer reported errors (details omitted)");
			}
			if (callCount !== 1) {
				errors.push(`expected a single writer pass, got ${callCount}`);
			}
			const draft =
				preview === undefined ? undefined : previewBody(preview, fixture.source, errors);
			if (preview === undefined) {
				errors.push("writer did not show a preview");
			}
			if (draft !== undefined) {
				errors.push(...collectErrors(draft, fixture));
			}
			failures += errors.length;
			console.log(
				JSON.stringify({
					command,
					case: fixture.name,
					repeat,
					source: fixture.source,
					characters: draft === undefined ? null : Array.from(draft).length,
					words: draft === undefined ? null : draft.split(/\s+/u).length,
					writerCalls: callCount,
					errorNotices,
					errors,
					review: repeat === 1 ? fixture.review : undefined,
					draft: draft ?? null,
					preview: draft === undefined ? preview : undefined,
				}),
			);
		} finally {
			try {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				await disposeSession(session);
			}
		}
	};

	let failures = 0;
	for (let repeat = 1; repeat <= repeats; repeat++) {
		for (const fixture of cases) {
			await runCase(fixture, repeat);
		}
	}
	console.log(
		JSON.stringify({
			command,
			host,
			version: requireRecord(
				JSON.parse(readFileSync(join(host, "package.json"), "utf-8")),
				"host package.json",
			)["version"],
			model: modelRef,
			repeats,
			cases: cases.length,
			failures,
			review,
		}),
	);
	assert.equal(
		failures,
		0,
		"Generated prompt contract failed; inspect the per-case evidence above",
	);
} finally {
	rmSync(temp, { recursive: true, force: true });
}
// Native provider connection pools may outlive disposed SDK sessions.
process.exit(0);
