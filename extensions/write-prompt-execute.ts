import * as piAi from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { WriterRequest, WriterRoute } from "./write-prompt-writer.ts";
import {
	fitClaudeRequest,
	prepareClaudeImages,
	sharedImageCache,
} from "./anthropic-image-guard.ts";
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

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

type CandidateCompletion = {
	response: piAi.AssistantMessage;
	estimatedInputTokens: number;
};

function reportedInputTokens(response: piAi.AssistantMessage): number {
	const usage: unknown = Reflect.get(response, "usage");
	if (!isRecord(usage)) {
		return 0;
	}
	const input = typeof usage.input === "number" ? usage.input : 0;
	const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
	const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
	return input + cacheRead + cacheWrite;
}

async function completeCandidate(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	route: WriterRoute,
	pending: piAi.UserMessage,
	signal?: AbortSignal,
): Promise<CandidateCompletion | undefined> {
	const thinkingLevel = writerThinking(ctx, route);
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
	const includeImages = route.includeImages ?? true;
	const prefixMessages = request.boundPrefix
		? compactRewriterPrefix(
				route.prefix,
				REWRITER_MAX_PREFIX_TOKENS,
				route.prefixCompactionIndex,
				includeImages,
			)
		: flattenToolHistory(route.prefix);
	const outgoing = [...prefixMessages, ...flattenToolHistory([...request.history, pending])];
	const estimatedInputTokens = estimateContextTokens(route.systemPrompt, outgoing, includeImages);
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

type CandidateOutcome = { text: string; estimatedInputTokens: number };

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
	const accepted = acceptResponse(request, pending, completion.response, signal);
	if (accepted === undefined || accepted instanceof Error) {
		return accepted;
	}
	return { text: accepted, estimatedInputTokens: completion.estimatedInputTokens };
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

type CompletedWriter = {
	text: string;
	route: WriterRoute;
	estimatedInputTokens: number;
};

async function completeWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	signal?: AbortSignal,
): Promise<CompletedWriter | undefined> {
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
		if (isAborted(signal) || result === undefined) {
			return undefined;
		}
		if (!(result instanceof Error)) {
			return { text: result.text, route, estimatedInputTokens: result.estimatedInputTokens };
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
	const stripPrefix = (route: WriterRoute): WriterRoute => ({
		model: route.model,
		requestedThinking: route.requestedThinking,
		announce: route.announce,
		systemPrompt: route.systemPrompt,
		includeImages: route.includeImages ?? true,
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

export async function executeWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	signal: AbortSignal | undefined,
	composeFromBrief?: (brief: string) => string,
): Promise<string | undefined> {
	if (composeFromBrief) {
		// Only extraction sees the conversation. Compose from the brief, even on Tweak.
		const brief = await completeWriter(ctx, { ...request, history: [] }, userText, signal);
		if (brief === undefined || isAborted(signal)) {
			return undefined;
		}
		const composition = compositionRequest(request, brief.route);
		const composed = await completeWriter(ctx, composition, composeFromBrief(brief.text), signal);
		if (composed === undefined) {
			return undefined;
		}
		request.recordRun?.({
			passes: [
				{ writer: brief.route.model, inputTokens: brief.estimatedInputTokens },
				{ writer: composed.route.model, inputTokens: composed.estimatedInputTokens },
			],
		});
		return composed.text;
	}
	const completed = await completeWriter(ctx, request, userText, signal);
	if (completed === undefined) {
		return undefined;
	}
	request.recordRun?.({
		passes: [{ writer: completed.route.model, inputTokens: completed.estimatedInputTokens }],
	});
	return completed.text;
}
