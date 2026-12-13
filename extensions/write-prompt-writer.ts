import * as piAi from "@earendil-works/pi-ai";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import {
	BorderedLoader,
	type BuildSystemPromptOptions,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
	fitClaudeRequest,
	prepareClaudeImages,
	sharedImageCache,
} from "./anthropic-image-guard.ts";
import { getDeferredSystemMessages } from "./session-entries.ts";
import { hostBuildSystemPromptSections } from "./system-prompt-preview.ts";
import type { WriterCandidate } from "./write-prompt-config.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isUserMessage = (value: unknown): value is piAi.UserMessage =>
	isRecord(value) &&
	value.role === "user" &&
	(typeof value.content === "string" || Array.isArray(value.content)) &&
	typeof value.timestamp === "number";

type StandInResolver = (messages: readonly piAi.Message[]) => unknown;

const isStandInResolver = (value: unknown): value is StandInResolver => typeof value === "function";

/**
 * Returns the stand-in user message for a leading system message's provider summary
 * when the host exports `getProviderSummaryStandIn`.
 */
function providerSummaryStandIn(messages: readonly piAi.Message[]): piAi.UserMessage | undefined {
	const resolver: unknown = Reflect.get(piAi, "getProviderSummaryStandIn");
	if (!isStandInResolver(resolver)) {
		return undefined;
	}
	const standIn = resolver(messages);
	return isUserMessage(standIn) ? standIn : undefined;
}

export type WriterRoute = WriterCandidate & { systemPrompt: string; prefix: piAi.Message[] };

/** The session snapshot and private follow-up history for one command invocation. */
export type WriterRequest = {
	routes: WriterRoute[];
	history: piAi.Message[];
	sessionId: string;
	recordUsage: (response: piAi.AssistantMessage) => void;
};

function modelSection({
	name,
	id,
	provider,
}: Pick<WriterCandidate["model"], "name" | "id" | "provider">): string {
	const identity =
		name !== "" && name !== id
			? `${name} (id: ${id}, provider: ${provider})`
			: `${id} (provider: ${provider})`;
	return `<model>\nYou are powered by the model ${identity}.\n</model>`;
}

type WriterPromptContext = {
	readonly getSystemPrompt: () => string;
	readonly getSystemPromptOptions?: ExtensionCommandContext["getSystemPromptOptions"];
	readonly isIdle?: () => boolean;
	readonly model: Pick<WriterCandidate["model"], "id" | "name" | "provider"> | undefined;
	readonly sessionManager: Parameters<typeof getDeferredSystemMessages>[0];
};

function customSection(name: string, content: string): string {
	return `\n\n<${name}>\n${content}\n</${name}>`;
}

function splitIdlePrompt(
	prompt: string,
	options: ReturnType<ExtensionCommandContext["getSystemPromptOptions"]> | undefined,
): { prefix: string; tail: string; cwd: string } | undefined {
	if (options === undefined) {
		return { prefix: prompt, tail: "", cwd: "" };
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
	if (prefix.endsWith("\n</host>")) {
		const hostOpen = prefix.lastIndexOf("\n\n<host>\n");
		if (hostOpen !== -1 && prefix.indexOf("\n</host>", hostOpen + 9) === prefix.length - 8) {
			tail = prefix.slice(hostOpen) + tail;
			prefix = prefix.slice(0, hostOpen);
		}
	}
	return { prefix, tail, cwd: `\n\n<cwd>\n${options.cwd.replaceAll("\\", "/")}\n</cwd>` };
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
	replacement: string,
): string | undefined {
	const system = piAi.getCurrentSystemMessage(getDeferredSystemMessages(ctx.sessionManager));
	if (system === undefined) {
		return undefined;
	}
	let sections = { ...system.sections };
	const hasModel = sections.model !== undefined && current !== undefined;
	if (hasModel) {
		sections.model = current;
	}
	if (piAi.getSystemMessageText({ ...system, sections }) !== prompt) {
		if (system.content !== "") {
			return undefined;
		}
		const entries = Object.entries(sections).filter(
			(entry): entry is PromptSection => entry[1] !== null && entry[1] !== "",
		);
		const ordered = liveSectionOrder(prompt, entries);
		if (ordered === undefined) {
			return undefined;
		}
		sections = Object.fromEntries(ordered);
	}
	if (hasModel) {
		sections.model = replacement;
	}
	delete sections.persistent_mode;
	return piAi.getSystemMessageText({ ...system, sections });
}

function idleWriterPrompt(
	prompt: string,
	options: ReturnType<ExtensionCommandContext["getSystemPromptOptions"]> | undefined,
	current: string | undefined,
	replacement: string,
): string {
	const parts = splitIdlePrompt(prompt, options);
	if (parts === undefined) {
		return prompt;
	}
	const { prefix, tail, cwd } = parts;
	if (current !== undefined && prefix.endsWith(`\n\n${current}${cwd}`)) {
		return prefix.slice(0, -current.length - cwd.length) + replacement + cwd + tail;
	}
	return prefix + tail;
}

export type WriterRunPrompt = {
	options: BuildSystemPromptOptions;
	render: () => string;
	activeTools?: () => string[];
};

const isPromptBuilder = (value: unknown): value is (options: BuildSystemPromptOptions) => string =>
	typeof value === "function";
const buildSystemPrompt: unknown = Reflect.get(codingAgent, "buildSystemPrompt");

function effectiveOptions(ctx: WriterPromptContext): BuildSystemPromptOptions | undefined {
	const get: unknown = Reflect.get(ctx, "getEffectiveSystemPromptOptions");
	if (typeof get !== "function") {
		return undefined;
	}
	const options: unknown = Reflect.apply(get, ctx, []);
	return isRecord(options) && typeof options.cwd === "string"
		? { ...options, cwd: options.cwd }
		: undefined;
}

function continuationOptions(
	ctx: WriterPromptContext,
	run: WriterRunPrompt,
): BuildSystemPromptOptions {
	const base = ctx.getSystemPromptOptions?.();
	const { options } = run;
	const sections = { ...options.sections };
	delete sections.persistent_mode;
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
	rendered: string | Record<string, string>,
	sections: BuildSystemPromptOptions["sections"],
): boolean {
	const clean =
		typeof rendered === "string"
			? rendered
			: Object.values(rendered)
					.filter((text) => text !== "")
					.join("\n\n");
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
	model: Pick<WriterCandidate["model"], "id" | "name" | "provider">,
): string | undefined {
	const parts = splitIdlePrompt(rendered, options);
	if (
		parts === undefined ||
		!matchesContinuation(prompt, parts.prefix + parts.tail, options.sections)
	) {
		return undefined;
	}
	const current = options.model === undefined ? undefined : modelSection(options.model);
	return idleWriterPrompt(rendered, options, current, modelSection(model));
}

function liveWriterPrompt(
	ctx: WriterPromptContext,
	run: WriterRunPrompt,
	prompt: string,
	model: Pick<WriterCandidate["model"], "id" | "name" | "provider">,
): string | undefined {
	let options = effectiveOptions(ctx) ?? run.options;
	if (options.forceSystemPrompt !== undefined) {
		return options.forceSystemPrompt === prompt ? prompt : undefined;
	}
	if (!isPromptBuilder(buildSystemPrompt)) {
		return hookWriterPrompt(options, run.render(), prompt, model);
	}
	if (buildSystemPrompt(options) !== prompt) {
		const refreshed = continuationOptions(ctx, run);
		const clean = hostBuildSystemPromptSections?.(refreshed) ?? buildSystemPrompt(refreshed);
		if (!matchesContinuation(prompt, clean, run.options.sections)) {
			return undefined;
		}
		options = refreshed;
	}
	const sections = { ...options.sections };
	delete sections.persistent_mode;
	const { id, name, provider } = model;
	return buildSystemPrompt({ ...options, model: { id, name, provider }, sections });
}

/** Change only verified host sections; quoted examples and opaque prompts stay verbatim. */
export function writerSystemPrompt(
	ctx: WriterPromptContext,
	model: Pick<WriterCandidate["model"], "id" | "name" | "provider">,
	run?: WriterRunPrompt,
): string {
	const prompt = ctx.getSystemPrompt();
	if (run !== undefined) {
		const live = liveWriterPrompt(ctx, run, prompt, model);
		if (live !== undefined) {
			return live;
		}
	}
	const options = ctx.getSystemPromptOptions?.();
	if (options?.forceSystemPrompt !== undefined) {
		return prompt;
	}
	const current = ctx.model === undefined ? undefined : modelSection(ctx.model);
	const replacement = modelSection(model);
	const transcript = transcriptWriterPrompt(ctx, prompt, current, replacement);
	if (transcript !== undefined) {
		return transcript;
	}
	return ctx.isIdle?.() === false
		? prompt
		: idleWriterPrompt(prompt, options, current, replacement);
}

function userMessage({ content, timestamp }: piAi.UserMessage): piAi.UserMessage {
	return { role: "user", content, timestamp };
}

/** Flattens one assistant message to plain text, dropping thinking blocks and tool calls. */
function assistantMessage(message: piAi.AssistantMessage): piAi.AssistantMessage {
	// Responses infers hosted Persistent mode from replay/deadline fields even
	// with fixed effort. Only carry portable fields into the private request.
	const { role, api, provider, model, usage, stopReason, timestamp } = message;
	const base = { role, api, provider, model, usage, stopReason, timestamp };
	if (!Array.isArray(message.content)) {
		return { ...base, content: message.content };
	}
	const parts: piAi.TextContent[] = [];
	const calls: string[] = [];
	for (const part of message.content) {
		switch (part.type) {
			case "thinking":
				break;
			case "toolCall": {
				const args = part.arguments;
				const extra = Object.keys(args).length > 0 ? ` ${JSON.stringify(args)}` : "";
				calls.push(`${part.name}${extra}`);
				break;
			}
			case "text":
				parts.push({ type: "text", text: part.text });
				break;
		}
	}
	if (calls.length > 0) {
		parts.push({ type: "text", text: `[called ${calls.join(", ")}]` });
	}
	return {
		...base,
		content: parts.length > 0 ? parts : [{ type: "text", text: "[empty]" }],
	};
}

export function flattenToolHistory(messages: piAi.Message[]): piAi.Message[] {
	const out: piAi.Message[] = [];
	const standIn = providerSummaryStandIn(messages);
	if (standIn !== undefined) {
		out.push(userMessage(standIn));
	}
	for (const message of messages) {
		// Current instructions come from getSystemPrompt(), once. Transcript hosts
		// also retain historical system messages with tool declarations; those are
		// not conversation and must not enable tools in this off-transcript writer.
		if (message.role === "user") {
			// Image preparation replaces only message.content; a shallow copy keeps history intact.
			out.push(userMessage(message));
			continue;
		}
		if (message.role === "assistant") {
			out.push(assistantMessage(message));
			continue;
		}
		if (message.role === "toolResult") {
			const label = message.isError ? `${message.toolName} error` : `${message.toolName} result`;
			out.push({
				role: "user",
				content: [{ type: "text", text: `[${label}]` }, ...message.content],
				timestamp: message.timestamp,
			});
		}
	}
	return out;
}

function writerThinking(ctx: ExtensionCommandContext, route: WriterRoute) {
	const { model, requestedThinking, announce } = route;
	const level = piAi.clampThinkingLevel(model, requestedThinking);
	const name = `${model.provider}/${model.id}`;
	if (level !== requestedThinking) {
		ctx.ui.notify(
			`${name} does not support ${requestedThinking} thinking; using ${level}`,
			"warning",
		);
	}
	if (announce) {
		ctx.ui.notify(`Using ${name} (${level} thinking)`, "info");
	}
	return level;
}

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

async function completeCandidate(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	route: WriterRoute,
	pending: piAi.UserMessage,
	signal?: AbortSignal,
): Promise<piAi.AssistantMessage | undefined> {
	const thinkingLevel = writerThinking(ctx, route);
	const outgoing = flattenToolHistory([...route.prefix, ...request.history, pending]);
	await prepareClaudeImages(route.model, outgoing, sharedImageCache());
	if (isAborted(signal)) {
		return undefined;
	}
	const context = { systemPrompt: route.systemPrompt, messages: outgoing };
	const options = {
		cacheRetention: "short" as const,
		reasoningSummary: null,
		sessionId: request.sessionId,
		onPayload: (payload: unknown) => fitClaudeRequest(route.model, payload, sharedImageCache()),
		...(signal !== undefined ? { signal } : {}),
		...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
	};
	return await ctx.modelRegistry.streamSimple(route.model, context, options).result();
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

async function runCandidate(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	route: WriterRoute,
	pending: piAi.UserMessage,
	signal?: AbortSignal,
): Promise<string | Error | undefined> {
	let response: piAi.AssistantMessage | undefined;
	try {
		response = await completeCandidate(ctx, request, route, pending, signal);
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
	return response === undefined ? undefined : acceptResponse(request, pending, response, signal);
}

function acceptResponse(
	request: WriterRequest,
	pending: piAi.UserMessage,
	response: piAi.AssistantMessage,
	signal?: AbortSignal,
): string | Error | undefined {
	const wasCancelled = isAborted(signal) || response.stopReason === "aborted";
	const text = response.stopReason === "stop" ? piAi.contentText(response.content).trim() : "";
	// Never retry an accounting failure on a second paid provider.
	if ((!wasCancelled && text !== "") || hasUsage(response)) {
		request.recordUsage(response);
	}
	if (wasCancelled) {
		return undefined;
	}
	if (text === "") {
		return new Error(
			response.stopReason === "stop"
				? "Writer returned no text"
				: (response.errorMessage ?? `Writer stopped (${response.stopReason})`),
		);
	}
	request.history.push(pending, response);
	return text;
}

/** Loader and failure labels for one writer run. */
type WriterStatus = { loader: string; failure: string };

async function completeWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	signal?: AbortSignal,
): Promise<{ text: string; route: WriterRoute } | undefined> {
	const pending: piAi.UserMessage = {
		role: "user",
		content: [{ type: "text", text: userText }],
		timestamp: Date.now(),
	};
	for (const [index, route] of request.routes.entries()) {
		if (isAborted(signal)) {
			return undefined;
		}
		const result = await runCandidate(ctx, request, route, pending, signal);
		if (isAborted(signal)) {
			return undefined;
		}
		if (result === undefined) {
			return undefined;
		}
		if (!(result instanceof Error)) {
			return { text: result, route };
		}
		const next = request.routes[index + 1];
		if (next === undefined) {
			throw result;
		}
		ctx.ui.notify(
			`Writer failed on ${route.model.provider}/${route.model.id}; trying ${next.model.provider}/${next.model.id}`,
			"warning",
		);
	}
	return undefined;
}

function compositionRequest(request: WriterRequest, winner: WriterRoute): WriterRequest {
	const routes: WriterRoute[] = [{ ...winner, prefix: [] }];
	for (const route of request.routes) {
		if (route !== winner) {
			routes.push({ ...route, prefix: [] });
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
		try {
			if (composeFromBrief) {
				// Only extraction sees the conversation. Compose from the brief, even on Tweak.
				const brief = await completeWriter(ctx, { ...request, history: [] }, userText, signal);
				if (brief === undefined || isAborted(signal)) {
					return undefined;
				}
				const composition = compositionRequest(request, brief.route);
				return (await completeWriter(ctx, composition, composeFromBrief(brief.text), signal))?.text;
			}
			return (await completeWriter(ctx, request, userText, signal))?.text;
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
