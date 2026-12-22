#!/usr/bin/env node
// Opt-in paid/live check: real extension command, native auth and provider, only synthetic context.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { disposeSession, requireRecord } from "./test-harness.ts";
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
	"ModelRuntime" in module &&
	"SessionManager" in module &&
	"SettingsManager" in module &&
	"createAgentSession" in module &&
	"getAgentDir" in module;

/** One live writer-contract case. */
type WriterCase = {
	name: string;
	source: string;
	history: Array<["user" | "assistant", string]>;
	required: RegExp[];
	forbidden: RegExp[];
	method?: RegExp;
	evidence?: RegExp;
	acceptance?: RegExp;
};

const host =
	process.argv[2] !== undefined
		? resolve(process.argv[2])
		: dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const modelRef =
	process.argv[3] ?? `${process.env.PI_PROVIDER ?? ""}/${process.env.PI_MODEL ?? ""}`;
const repeats = Number(process.argv[4] ?? 1);
const command = process.argv[5] ?? "ambitious";
assert.ok(Number.isInteger(repeats) && repeats > 0 && repeats <= 5, "repeats must be 1–5");
assert.ok(
	["ambitious", "reframe", "unreasonable", "ste"].includes(command),
	"command must be ambitious, reframe, unreasonable, or ste (fourth argument; default ambitious)",
);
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
const exportConstraints = [
	/CSV/i,
	/(?:CLI|command.line).{0,40}\bflags?\b/is,
	/(?:no|without|do not|don't)\b[^.!?\n]*\bdependenc|existing dependencies only|(?<![\w-]|\bnot\s+)zero new dependencies\b/i,
	/tenant/i,
];
const constraints = [...exportConstraints, /npm run test:exports/];
const noDelivery = [
	/(?:no|do not|don't|neither)\b[^.!?\n]*\bcommit/i,
	/(?:no|do not|don't|nor)\b[^.!?\n]*\bdeploy/i,
];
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
];
const reframeCases: WriterCase[] = [
	{
		name: "typography",
		source: "Can we tighten the space between just those two letters?",
		history: [["user", "I'm adjusting the A and V in the wordmark."]],
		required: [/\bkern|pair[ -](?:spacing|adjustment)/i, /\?/],
		forbidden: [/\btracking\b|\bleading\b/i],
	},
	{
		name: "vocal-edit",
		source: "Soften the harsh S sounds in this vocal without dulling the rest.",
		history: [],
		required: [/sibilan|de[ -]?ess/i],
		forbidden: [/\b(?:k?Hz|dB|compressor|plugin)\b/i],
	},
	{
		name: "unexplained-dropout",
		source: "It still cuts out sometimes during the chorus.",
		history: [
			["user", "We're listening to the lead vocal."],
			["assistant", "It might be a noise gate or a buffer underrun. Neither is confirmed."],
		],
		required: [/chorus/i],
		forbidden: [/\bgate\b|buffer|underrun|diagnos|investigat|root cause/i],
	},
	{
		name: "literal-and-limit",
		source: 'In player.ts, set maxRetries to 3. Keep the message "No signal" exactly as written.',
		history: [],
		required: [/player\.ts/, /maxRetries/, /\b3\b/, /["“'`‘]No signal["”'`’]/],
		forbidden: [/backoff|jitter|timeout|unit tests?/i],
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
			/(?:review.only|review only|only[^.!?\n]*review)/i,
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
const caseMap: Record<string, WriterCase[]> = {
	ambitious: ambitiousCases,
	reframe: reframeCases,
	unreasonable: unreasonableCases,
	ste: steCases,
};
const cases = caseMap[command] ?? ambitiousCases;
try {
	mkdirSync(agentDir);
	mkdirSync(cwd);
	// Native auth may refresh OAuth; never print/copy credentials or record payload traces.
	delete process.env.PI_CACHE_TRACE_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_PACKAGE_DIR = host;
	const runtime = await HostModelRuntime.create({
		authPath: join(authDir, "auth.json"),
		modelsPath: join(authDir, "models.json"),
		modelsStorePath: join(temp, "models-cache.json"),
		allowModelNetwork: false,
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
	const draftQualityErrors = (draft: string): string[] => {
		const errors: string[] = [];
		if (/^(?:Here is|Here's|Sure[,!]|I've rewritten)/i.test(draft)) {
			errors.push("contains a preamble");
		}
		if (command === "ambitious" || command === "reframe") {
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
		...draftQualityErrors(draft),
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
		let draft: string | undefined;
		const notices: string[] = [];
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
						draft = text;
						return "Deny";
					},
					notify: (text: string, level?: "error" | "info" | "warning") => {
						if (level === "error") {
							notices.push(text);
						}
					},
				},
				onError: (error) => {
					throw new Error(error.error);
				},
			});
			const before = structuredClone(manager.getEntries());
			await session.prompt(`/${command} ${fixture.source}`);
			const after = manager.getEntries();
			assert.deepEqual(after.slice(0, before.length), before, "rewrite must stay off transcript");
			const appended = after.slice(before.length);
			assert.ok(
				appended.every((entry) => entry.type === "usage" && entry.kind === "write_prompt"),
				"rewrite may append only write_prompt usage entries",
			);
			assert.ok(draft !== undefined, `No draft: ${notices.join("; ")}`);
			const errors = collectErrors(draft, fixture);
			failures += errors.length;
			console.log(
				JSON.stringify({
					command,
					case: fixture.name,
					repeat,
					source: fixture.source,
					characters: Array.from(draft).length,
					words: draft.split(/\s+/u).length,
					writerCalls: writerCalls - start,
					errors,
					draft,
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
			).version,
			model: modelRef,
			repeats,
			failures,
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
