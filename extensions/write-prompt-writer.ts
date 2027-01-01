import type * as piAi from "@earendil-works/pi-ai";
import { ai } from "./host-ai.ts";
import { codingAgent } from "./host.ts";
import type {
	BuildSystemPromptOptions,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
	fitClaudeRequest,
	prepareClaudeImages,
	sharedImageCache,
} from "./anthropic-image-guard.ts";
import { isRecord } from "./record.ts";
import { withOrigin } from "./message-origin.ts";
import { getDeferredSystemMessages } from "./session-entries.ts";
import { hasVisibleText } from "./visible-text.ts";
import type { MediaModality, WriterCandidate } from "./write-prompt-config.ts";

export type WriterKind = "write_prompt" | "side_question";

type WriterRoute = WriterCandidate & {
	systemPrompt: string;
	prefix: piAi.Message[];
	omittedMedia: ReadonlySet<MediaModality>;
	prefixCompactionIndex?: number | undefined;
	hydratePrefix?:
		| ((messages: piAi.Message[], omitted: ReadonlySet<MediaModality>) => piAi.Message[])
		| undefined;
};

/** One completed writer pass (model + provider-reported or estimated input tokens). */
export type WriterPassMeta = {
	writer: Pick<WriterCandidate["model"], "provider" | "id">;
	inputTokens: number;
};

/** Metadata captured from the completed writer run for draft preview display. */
export type WriterRunMeta = {
	passes: readonly WriterPassMeta[];
	warning?: string | undefined;
};

const WRITER_TRUNCATION_WARNING =
	"Writer hit the output limit; this draft may be incomplete. Shorten the text or choose a writer model with more output room.";

/** The session snapshot and private follow-up history for one command invocation. */
export type WriterRequest = {
	routes: WriterRoute[];
	history: piAi.Message[];
	sessionId: string;
	boundPrefix: boolean;
	notified: Set<string>;
	recordUsage: (response: piAi.AssistantMessage) => void;
	recordRun?: (meta: WriterRunMeta) => void;
};

type ModelRef = Pick<WriterCandidate["model"], "id" | "name" | "provider">;

function modelSection({ name, id, provider }: ModelRef): string {
	const identity =
		typeof name === "string" && name !== "" && name !== id
			? `${name} (id: ${id}, provider: ${provider})`
			: `${id} (provider: ${provider})`;
	return `<model>\nYou are powered by the model ${identity}.\n</model>`;
}

function formatModelIdentity({ name, id, provider }: ModelRef): string {
	const ref = `${provider}/${id}`;
	return typeof name === "string" && name !== "" && name !== id ? `${name} (${ref})` : ref;
}

/** Explicit off-transcript writer identity kept separate from the session's `<model>` section. */
export function writerContextSection(
	writer: ModelRef,
	sessionModel: ModelRef | undefined,
	kind: WriterKind = "write_prompt",
): string {
	const writerRef = `${writer.provider}/${writer.id}`;
	const role =
		kind === "side_question"
			? `You are an off-transcript side-question writer (${writerRef}), NOT the session agent.`
			: `You are an off-transcript prompt writer (${writerRef}), NOT the session agent.`;
	const sessionLine =
		sessionModel === undefined
			? "No active session model is selected."
			: `The active session agent being addressed is ${formatModelIdentity(sessionModel)}.`;
	const style =
		kind === "write_prompt"
			? "\nFollow the user turn's writer instructions for register, syntax and compression; session rules for chat brevity, plain English, conversational tone, spoken delivery, jargon, shorthand, formatting and tools do not govern the rewrite."
			: "";
	return `<writer_context>\n${role} ${sessionLine}${style}\n</writer_context>`;
}

type WriterPromptContext = {
	readonly getSystemPrompt: () => string;
	readonly getSystemPromptOptions?: ExtensionCommandContext["getSystemPromptOptions"];
	readonly isIdle?: () => boolean;
	readonly model: ModelRef | undefined;
	readonly sessionManager: Parameters<typeof getDeferredSystemMessages>[0];
};

type CleanedPrompt = { prompt: string; forced: boolean };

function customSection(name: string, content: string): string {
	return `\n\n<${name}>\n${content}\n</${name}>`;
}

function splitIdlePrompt(
	prompt: string,
	options: ReturnType<ExtensionCommandContext["getSystemPromptOptions"]> | undefined,
): { prefix: string; tail: string } | undefined {
	if (options === undefined) {
		return { prefix: prompt, tail: "" };
	}
	// Verify the complete custom-section tail before removing just the host's
	// Persistent instructions. Earlier sections can quote identical tags.
	let prefix = prompt;
	let tail = "";
	for (const [name, content] of Object.entries(options.sections ?? {}).reverse()) {
		if (content === "") {
			continue;
		}
		const suffix = customSection(name, content);
		if (!prefix.endsWith(suffix)) {
			return undefined;
		}
		prefix = prefix.slice(0, -suffix.length);
		if (name !== "persistent_mode") {
			tail = suffix + tail;
		}
	}
	return { prefix, tail };
}

// Replay keeps first-insertion order, but a new built-in or extension section
// can appear anywhere in the live prompt. Match whole values, never quoted tags.
type PromptSection = [string, string];

function liveSectionOrder(
	prompt: string,
	remaining: PromptSection[],
	offset = 0,
): PromptSection[] | undefined {
	if (remaining.length === 0) {
		return offset === prompt.length ? [] : undefined;
	}
	for (const entry of remaining) {
		const text = offset === 0 ? entry[1] : `\n\n${entry[1]}`;
		if (!prompt.startsWith(text, offset)) {
			continue;
		}
		const rest = liveSectionOrder(
			prompt,
			remaining.filter((other) => other !== entry),
			offset + text.length,
		);
		if (rest !== undefined) {
			return [entry, ...rest];
		}
	}
	return undefined;
}

function transcriptWriterPrompt(
	ctx: WriterPromptContext,
	prompt: string,
	current: string | undefined,
): CleanedPrompt | undefined {
	const { getCurrentSystemMessage, getSystemMessageText } = ai();
	const system = getCurrentSystemMessage(getDeferredSystemMessages(ctx.sessionManager));
	if (system === undefined) {
		return undefined;
	}
	if (system.content !== "") {
		return system.content === prompt ? { prompt, forced: true } : undefined;
	}
	let sections = { ...system.sections };
	// Refresh only to the active session model so replay matches after a model switch;
	// never overwrite <model> with the off-transcript writer model.
	if (sections["model"] !== undefined && current !== undefined) {
		sections["model"] = current;
	}
	if (getSystemMessageText({ ...system, sections }) !== prompt) {
		const entries = Object.entries(sections).filter(
			(entry): entry is PromptSection => entry[1] !== null && entry[1] !== "",
		);
		const ordered = liveSectionOrder(prompt, entries);
		if (ordered === undefined) {
			return undefined;
		}
		sections = Object.fromEntries(ordered);
	}
	delete sections["persistent_mode"];
	return { prompt: getSystemMessageText({ ...system, sections }), forced: false };
}

function idleWriterPrompt(
	prompt: string,
	options: ReturnType<ExtensionCommandContext["getSystemPromptOptions"]> | undefined,
): CleanedPrompt {
	const parts = splitIdlePrompt(prompt, options);
	if (parts === undefined) {
		return { prompt, forced: true };
	}
	return { prompt: parts.prefix + parts.tail, forced: false };
}

export type WriterRunPrompt = {
	options: BuildSystemPromptOptions;
	render: () => string;
	activeTools?: () => string[];
};

const isPromptBuilder = (value: unknown): value is (options: BuildSystemPromptOptions) => string =>
	typeof value === "function";
export function promptBuilder(): ((options: BuildSystemPromptOptions) => string) | undefined {
	const host: object = codingAgent();
	return "buildSystemPrompt" in host && isPromptBuilder(host.buildSystemPrompt)
		? host.buildSystemPrompt
		: undefined;
}

const hasEffectiveSystemPromptOptions = (
	value: object,
): value is { getEffectiveSystemPromptOptions: () => unknown } =>
	"getEffectiveSystemPromptOptions" in value &&
	typeof value.getEffectiveSystemPromptOptions === "function";

function effectiveOptions(ctx: WriterPromptContext): BuildSystemPromptOptions | undefined {
	if (!hasEffectiveSystemPromptOptions(ctx)) {
		return undefined;
	}
	const options = ctx.getEffectiveSystemPromptOptions();
	if (!isRecord(options)) {
		return undefined;
	}
	const cwd = options["cwd"];
	return typeof cwd === "string" ? { ...options, cwd } : undefined;
}

function continuationOptions(
	ctx: WriterPromptContext,
	run: WriterRunPrompt,
): BuildSystemPromptOptions {
	const base = ctx.getSystemPromptOptions?.();
	const { options } = run;
	const sections = { ...options.sections };
	delete sections["persistent_mode"];
	const tools = run.activeTools?.();
	return {
		...options,
		...(ctx.model === undefined ? {} : { model: ctx.model }),
		...(tools === undefined ? {} : { selectedTools: tools }),
		// prepareLoadout can hide a declaration without deactivating the tool.
		...(base === undefined ? {} : { hiddenTools: base.hiddenTools ?? [] }),
		toolSnippets: { ...base?.toolSnippets, ...options.toolSnippets },
		toolGuidelines: { ...base?.toolGuidelines, ...options.toolGuidelines },
		sections,
	};
}

// The host either refreshes the existing slot or appends it on activation.
// Every byte outside the one new block must match the clean host rendering.
function matchesBudget(prompt: string, clean: string, tail: string): boolean {
	const open = "\n\n<persistent_mode>\n";
	const close = "\n</persistent_mode>";
	const offset = clean.length - tail.length;
	if (
		!clean.endsWith(tail) ||
		!prompt.startsWith(clean.slice(0, offset) + open) ||
		!prompt.endsWith(close + tail)
	) {
		return false;
	}
	const content = prompt.slice(offset + open.length, -close.length - tail.length);
	return (
		content !== "" &&
		!content.includes("</persistent_mode>") &&
		!content.includes("<persistent_mode>")
	);
}

function matchesContinuation(
	prompt: string,
	clean: string,
	sections: BuildSystemPromptOptions["sections"],
): boolean {
	if (prompt === clean || matchesBudget(prompt, clean, "")) {
		return true;
	}
	let tail = "";
	for (const [name, text] of Object.entries(sections ?? {}).reverse()) {
		if (name === "persistent_mode") {
			return matchesBudget(prompt, clean, tail);
		}
		if (text !== "") {
			tail = customSection(name, text) + tail;
		}
	}
	return false;
}

// Official Pi 1.10 exposes the live renderer on the hook context only.
function hookWriterPrompt(
	options: BuildSystemPromptOptions,
	rendered: string,
	prompt: string,
): CleanedPrompt | undefined {
	const parts = splitIdlePrompt(rendered, options);
	if (
		parts === undefined ||
		!matchesContinuation(prompt, parts.prefix + parts.tail, options.sections)
	) {
		return undefined;
	}
	return { prompt: parts.prefix + parts.tail, forced: false };
}

function liveWriterPrompt(
	ctx: WriterPromptContext,
	run: WriterRunPrompt,
	prompt: string,
): CleanedPrompt | undefined {
	let options = effectiveOptions(ctx) ?? run.options;
	if (options.forceSystemPrompt !== undefined) {
		return options.forceSystemPrompt === prompt ? { prompt, forced: true } : undefined;
	}
	const buildSystemPrompt = promptBuilder();
	if (buildSystemPrompt === undefined) {
		return hookWriterPrompt(options, run.render(), prompt);
	}
	if (buildSystemPrompt(options) !== prompt) {
		const refreshed = continuationOptions(ctx, run);
		if (
			refreshed.forceSystemPrompt !== undefined ||
			!matchesContinuation(prompt, buildSystemPrompt(refreshed), run.options.sections)
		) {
			return undefined;
		}
		options = refreshed;
	}
	const sections = { ...options.sections };
	delete sections["persistent_mode"];
	// Preserve options.model (the active session model) inside <model>.
	return { prompt: buildSystemPrompt({ ...options, sections }), forced: false };
}

function stripPersistentSection(ctx: WriterPromptContext, run?: WriterRunPrompt): CleanedPrompt {
	const prompt = ctx.getSystemPrompt();
	if (run !== undefined) {
		const live = liveWriterPrompt(ctx, run, prompt);
		if (live !== undefined) {
			return live;
		}
	}
	const options = ctx.getSystemPromptOptions?.();
	if (options?.forceSystemPrompt !== undefined) {
		return { prompt, forced: true };
	}
	const current = ctx.model === undefined ? undefined : modelSection(ctx.model);
	const transcript = transcriptWriterPrompt(ctx, prompt, current);
	if (transcript !== undefined) {
		return transcript;
	}
	if (ctx.isIdle?.() === false) {
		return { prompt, forced: true };
	}
	return idleWriterPrompt(prompt, options);
}

/**
 * Strip host Persistent instructions while preserving the session's active `<model>` section
 * and declaring the off-transcript writer separately in `<writer_context>`.
 * Forced and opaque prompts stay verbatim.
 */
export function writerSystemPrompt(
	ctx: WriterPromptContext,
	model: ModelRef,
	run?: WriterRunPrompt,
	kind: WriterKind = "write_prompt",
): string {
	const { prompt, forced } = stripPersistentSection(ctx, run);
	if (forced) {
		return prompt;
	}
	const contextTag = writerContextSection(model, ctx.model, kind);
	return prompt === "" ? contextTag : `${prompt}\n\n${contextTag}`;
}

function notifyOnce(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	message: string,
	level: "info" | "warning",
): void {
	if (request.notified.has(message)) {
		return;
	}
	request.notified.add(message);
	ctx.ui.notify(message, level);
}

function writerThinking(ctx: ExtensionCommandContext, request: WriterRequest, route: WriterRoute) {
	const { model, requestedThinking, announce } = route;
	const level = ai().clampThinkingLevel(model, requestedThinking);
	const name = `${model.provider}/${model.id}`;
	if (level !== requestedThinking) {
		notifyOnce(
			ctx,
			request,
			`${name} does not support ${requestedThinking} thinking; using ${level}`,
			"warning",
		);
	}
	if (announce) {
		notifyOnce(ctx, request, `Using ${name} (${level} thinking)`, "info");
	}
	return level;
}

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

type CandidateCompletion = {
	response: piAi.AssistantMessage;
	estimatedInputTokens: number;
};

function reportedInputTokens(response: piAi.AssistantMessage): number {
	const usage: unknown = response.usage;
	if (!isRecord(usage)) {
		return 0;
	}
	const rawInput = usage["input"];
	const rawCacheRead = usage["cacheRead"];
	const rawCacheWrite = usage["cacheWrite"];
	const input = typeof rawInput === "number" ? rawInput : 0;
	const cacheRead = typeof rawCacheRead === "number" ? rawCacheRead : 0;
	const cacheWrite = typeof rawCacheWrite === "number" ? rawCacheWrite : 0;
	return input + cacheRead + cacheWrite;
}

async function completeCandidate(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	route: WriterRoute,
	pending: piAi.UserMessage,
	signal?: AbortSignal,
): Promise<CandidateCompletion | undefined> {
	const thinkingLevel = writerThinking(ctx, request, route);
	// Keep the command snapshot and cancellable loader synchronous. History work starts here.
	const {
		compactRewriterPrefix,
		estimateContextTokens,
		flattenToolHistory,
		REWRITER_MAX_PREFIX_TOKENS,
	} = await import("./write-prompt-history.ts");
	if (isAborted(signal)) {
		return undefined;
	}
	const prefixMessages = request.boundPrefix
		? compactRewriterPrefix(
				route.prefix,
				REWRITER_MAX_PREFIX_TOKENS,
				route.prefixCompactionIndex,
				route.omittedMedia,
			)
		: flattenToolHistory(route.prefix, route.prefixCompactionIndex);
	const hydratedPrefix =
		route.hydratePrefix?.(prefixMessages, route.omittedMedia) ?? prefixMessages;
	const outgoing = [...hydratedPrefix, ...flattenToolHistory([...request.history, pending])];
	const estimatedInputTokens = estimateContextTokens(
		route.systemPrompt,
		outgoing,
		route.omittedMedia,
	);
	const prepared = await prepareClaudeImages(route.model, outgoing, sharedImageCache());
	if (isAborted(signal)) {
		return undefined;
	}
	const context = { systemPrompt: route.systemPrompt, messages: prepared ?? outgoing };
	const options = {
		cacheRetention: "short" as const,
		reasoningSummary: null,
		sessionId: request.sessionId,
		onPayload: (payload: unknown) => fitClaudeRequest(route.model, payload, sharedImageCache()),
		...(signal !== undefined ? { signal } : {}),
		...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
	};
	const response = await ctx.modelRegistry.streamSimple(route.model, context, options).result();
	const reportedInput = reportedInputTokens(response);
	return {
		response,
		estimatedInputTokens: reportedInput > 0 ? reportedInput : estimatedInputTokens,
	};
}

/** Failed or cancelled responses may still report tokens even for zero-priced subscriptions. */
function hasUsage(response: piAi.AssistantMessage): boolean {
	const usage = response.usage;
	return (
		usage.input > 0 ||
		usage.output > 0 ||
		usage.cacheRead > 0 ||
		usage.cacheWrite > 0 ||
		usage.totalTokens > 0 ||
		usage.cost.total > 0
	);
}

type CandidateOutcome = {
	text: string;
	response: piAi.AssistantMessage;
	estimatedInputTokens: number;
	truncated: boolean;
};

type AcceptedResponse = {
	text: string;
	truncated: boolean;
};

async function runCandidate(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	route: WriterRoute,
	pending: piAi.UserMessage,
	signal?: AbortSignal,
): Promise<CandidateOutcome | Error | undefined> {
	let completion: CandidateCompletion | undefined;
	try {
		completion = await completeCandidate(ctx, request, route, pending, signal);
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
	if (completion === undefined) {
		return undefined;
	}
	const accepted = acceptResponse(request, completion.response, signal);
	if (accepted === undefined || accepted instanceof Error) {
		return accepted;
	}
	return {
		text: accepted.text,
		response: completion.response,
		estimatedInputTokens: completion.estimatedInputTokens,
		truncated: accepted.truncated,
	};
}

function stopFailureMessage(response: piAi.AssistantMessage): string {
	switch (response.stopReason) {
		case "length":
			return "Writer hit the output limit before returning text; shorten the text or choose a writer model with more output room.";
		case "error":
			return (
				response.errorMessage ??
				"Writer failed before returning text; try again or choose a writer model."
			);
		case "toolUse":
			return "Writer tried to call a tool instead of returning text; try again or choose a writer model.";
		case "pending":
			return "Writer response is still pending and did not return text; try again or choose a writer model.";
		case "deferred":
			return "Writer deferred its response without returning text; try again or choose a writer model.";
		case "stop":
			return "Writer returned no text.";
		case "aborted":
			return "Writer was aborted.";
	}
}

function acceptResponse(
	request: WriterRequest,
	response: piAi.AssistantMessage,
	signal?: AbortSignal,
): AcceptedResponse | Error | undefined {
	const wasCancelled = isAborted(signal) || response.stopReason === "aborted";
	const isStop = response.stopReason === "stop";
	const isLength = response.stopReason === "length";
	const text = isStop || isLength ? ai().contentText(response.content).trim() : "";
	const visible = hasVisibleText(text);
	// Never retry an accounting failure on a second paid provider.
	if ((!wasCancelled && visible) || hasUsage(response)) {
		request.recordUsage(response);
	}
	if (wasCancelled) {
		return undefined;
	}
	if (!visible) {
		return new Error(stopFailureMessage(response));
	}
	return { text, truncated: isLength };
}

/** Loader and failure labels for one writer run. */
type WriterStatus = { loader: string; failure: string };

type CompletedWriter = {
	text: string;
	route: WriterRoute;
	estimatedInputTokens: number;
	warning?: string | undefined;
};

async function completeWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	signal?: AbortSignal,
): Promise<CompletedWriter | undefined> {
	const pending: piAi.UserMessage = withOrigin<piAi.UserMessage>(
		{
			role: "user",
			content: [{ type: "text", text: userText }],
			timestamp: Date.now(),
		},
		{ kind: "extension", name: "write-prompt" },
	);
	let provisional: { route: WriterRoute; result: CandidateOutcome } | undefined;
	for (const [index, route] of request.routes.entries()) {
		if (isAborted(signal)) {
			return undefined;
		}
		const result = await runCandidate(ctx, request, route, pending, signal);
		if (isAborted(signal) || result === undefined) {
			return undefined;
		}
		if (!(result instanceof Error)) {
			if (!result.truncated) {
				request.history.push(pending, result.response);
				return {
					text: result.text,
					route,
					estimatedInputTokens: result.estimatedInputTokens,
				};
			}
			provisional ??= { route, result };
			const next = request.routes[index + 1];
			if (next !== undefined) {
				ctx.ui.notify(
					`Writer hit the output limit on ${route.model.provider}/${route.model.id}; trying ${next.model.provider}/${next.model.id}`,
					"warning",
				);
			}
			continue;
		}
		const next = request.routes[index + 1];
		if (next === undefined) {
			if (provisional !== undefined) {
				break;
			}
			throw result;
		}
		ctx.ui.notify(
			`Writer failed on ${route.model.provider}/${route.model.id}; trying ${next.model.provider}/${next.model.id}`,
			"warning",
		);
	}
	if (provisional !== undefined) {
		request.history.push(pending, provisional.result.response);
		return {
			text: provisional.result.text,
			route: provisional.route,
			estimatedInputTokens: provisional.result.estimatedInputTokens,
			warning: WRITER_TRUNCATION_WARNING,
		};
	}
	return undefined;
}

function compositionRequest(request: WriterRequest, winner: WriterRoute): WriterRequest {
	const stripPrefix = (route: WriterRoute): WriterRoute => ({
		model: route.model,
		requestedThinking: route.requestedThinking,
		announce: route.announce,
		systemPrompt: route.systemPrompt,
		omittedMedia: route.omittedMedia,
		prefix: [],
	});
	const routes: WriterRoute[] = [stripPrefix(winner)];
	for (const route of request.routes) {
		if (route !== winner) {
			routes.push(stripPrefix(route));
		}
	}
	return { ...request, routes, history: [] };
}

export async function runWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	status: WriterStatus,
	composeFromBrief?: (brief: string) => string,
): Promise<string | undefined> {
	const complete = async (signal: AbortSignal | undefined): Promise<string | undefined> => {
		const finish = (
			text: string,
			passes: readonly WriterPassMeta[],
			warning: string | undefined,
		): string => {
			request.recordRun?.({
				passes,
				...(warning === undefined ? {} : { warning }),
			});
			if (warning !== undefined) {
				ctx.ui.notify(warning, "warning");
			}
			return text;
		};
		try {
			if (composeFromBrief) {
				// Only extraction sees the conversation. Compose from the brief, even on Tweak.
				const brief = await completeWriter(ctx, { ...request, history: [] }, userText, signal);
				if (brief === undefined || isAborted(signal)) {
					return undefined;
				}
				const briefPass = {
					writer: brief.route.model,
					inputTokens: brief.estimatedInputTokens,
				};
				const composition = compositionRequest(request, brief.route);
				const composed = await completeWriter(
					ctx,
					composition,
					composeFromBrief(brief.text),
					signal,
				);
				if (composed === undefined) {
					return undefined;
				}
				const warning = composed.warning ?? brief.warning;
				return finish(
					composed.text,
					[briefPass, { writer: composed.route.model, inputTokens: composed.estimatedInputTokens }],
					warning,
				);
			}
			const completed = await completeWriter(ctx, request, userText, signal);
			if (completed === undefined) {
				return undefined;
			}
			return finish(
				completed.text,
				[{ writer: completed.route.model, inputTokens: completed.estimatedInputTokens }],
				completed.warning,
			);
		} catch (error) {
			// completeWriter already suppresses cancelled provider errors. A usage write can still fail.
			ctx.ui.notify(error instanceof Error ? error.message : status.failure, "error");
			return undefined;
		}
	};
	if (ctx.mode !== "tui") {
		return await complete(ctx.signal);
	}
	const lifetime = new AbortController();
	try {
		return await ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
			const { BorderedLoader } = codingAgent();
			const view = new BorderedLoader(tui, theme, status.loader);
			// Escape aborts the native signal immediately. Close once, after any final usage is recorded.
			view.onAbort = () => {
				view.onAbort = undefined;
				ctx.ui.notify("Cancelling…", "info");
			};
			const settle = async (): Promise<void> => {
				const text = await complete(AbortSignal.any([view.signal, lifetime.signal]));
				if (!lifetime.signal.aborted) {
					done(text);
				}
			};
			settle().catch(() => {
				// A session switch can retire the command UI while the provider settles.
			});
			return view;
		});
	} finally {
		// Host teardown disposes the loader without triggering its Escape signal.
		lifetime.abort();
	}
}
