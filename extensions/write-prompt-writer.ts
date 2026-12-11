import * as piAi from "@earendil-works/pi-ai";
import { BorderedLoader, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	fitClaudeRequest,
	prepareClaudeImages,
	sharedImageCache,
} from "./anthropic-image-guard.ts";
import { getDeferredSystemMessages } from "./session-entries.ts";
import type { ThinkingLevel } from "./write-prompt-config.ts";

/** A cancelled dialog result. */
const cancelled = (): string | undefined => undefined;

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

/** Everything one writer run needs, resolved once per command invocation. */
export type WriterRequest = {
	model: piAi.Model<piAi.Api>;
	thinkingLevel: ThinkingLevel;
	systemPrompt: string;
	messages: piAi.Message[];
	sessionId: string;
	recordUsage: (response: piAi.AssistantMessage) => void;
};

function modelSection({
	name,
	id,
	provider,
}: Pick<WriterRequest["model"], "name" | "id" | "provider">): string {
	const identity =
		name !== "" && name !== id
			? `${name} (id: ${id}, provider: ${provider})`
			: `${id} (provider: ${provider})`;
	return `<model>\nYou are powered by the model ${identity}.\n</model>`;
}

function stripTrailingHostAndSections(
	prompt: string,
	options: ReturnType<ExtensionCommandContext["getSystemPromptOptions"]>,
): string | undefined {
	let prefix = prompt;
	for (const [name, content] of Object.entries(options.sections ?? {}).reverse()) {
		if (content === "") {
			continue;
		}
		const suffix = `\n\n<${name}>\n${content}\n</${name}>`;
		if (!prefix.endsWith(suffix)) {
			return undefined;
		}
		prefix = prefix.slice(0, -suffix.length);
	}
	if (prefix.endsWith("\n</host>")) {
		const hostOpen = prefix.lastIndexOf("\n\n<host>\n");
		if (hostOpen !== -1 && prefix.indexOf("\n</host>", hostOpen + 9) === prefix.length - 8) {
			prefix = prefix.slice(0, hostOpen);
		}
	}
	return prefix;
}

type WriterPromptContext = {
	readonly getSystemPrompt: () => string;
	readonly getSystemPromptOptions?: ExtensionCommandContext["getSystemPromptOptions"];
	readonly isIdle?: () => boolean;
	readonly model: Pick<WriterRequest["model"], "id" | "name" | "provider"> | undefined;
	readonly sessionManager: Parameters<typeof getDeferredSystemMessages>[0];
};

function retargetFromTranscript(
	ctx: WriterPromptContext,
	prompt: string,
	current: string,
	replacement: string,
): { matched: true; value: string } | { matched: false } {
	const system = piAi.getCurrentSystemMessage(getDeferredSystemMessages(ctx.sessionManager));
	if (system === undefined) {
		return { matched: false };
	}
	if (system.sections?.model === undefined) {
		return system.content === prompt ? { matched: true, value: prompt } : { matched: false };
	}
	const expected = piAi.getSystemMessageText({
		...system,
		sections: { ...system.sections, model: current },
	});
	if (expected !== prompt) {
		return { matched: false };
	}
	return {
		matched: true,
		value: piAi.getSystemMessageText({
			...system,
			sections: { ...system.sections, model: replacement },
		}),
	};
}

function retargetIdlePrompt(
	ctx: WriterPromptContext,
	prompt: string,
	current: string,
	replacement: string,
): string {
	if (typeof ctx.getSystemPromptOptions !== "function") {
		const trailing = `\n\n${current}`;
		return prompt.endsWith(trailing) ? `${prompt.slice(0, -current.length)}${replacement}` : prompt;
	}
	const options = ctx.getSystemPromptOptions();
	if (options.forceSystemPrompt !== undefined) {
		return prompt;
	}
	const beforeTail = stripTrailingHostAndSections(prompt, options);
	const modelAndCwd = `\n\n${current}\n\n<cwd>\n${options.cwd.replaceAll("\\", "/")}\n</cwd>`;
	if (beforeTail === undefined || !beforeTail.endsWith(modelAndCwd)) {
		return prompt;
	}
	const modelStart = beforeTail.length - modelAndCwd.length + 2;
	return `${prompt.slice(0, modelStart)}${replacement}${prompt.slice(modelStart + current.length)}`;
}

/** Retarget Pi's host-owned `<model>` section without touching quoted examples or forced prompts. */
export function writerSystemPrompt(
	ctx: WriterPromptContext,
	model: Pick<WriterRequest["model"], "id" | "name" | "provider">,
): string {
	const prompt = ctx.getSystemPrompt();
	if (ctx.model === undefined || ctx.model === model) {
		return prompt;
	}
	const current = modelSection(ctx.model);
	const replacement = modelSection(model);
	const fromTranscript = retargetFromTranscript(ctx, prompt, current, replacement);
	if (fromTranscript.matched) {
		return fromTranscript.value;
	}
	return ctx.isIdle?.() === false ? prompt : retargetIdlePrompt(ctx, prompt, current, replacement);
}

/** Flattens one assistant message to plain text, dropping thinking blocks and tool calls. */
function assistantMessage(message: piAi.Message & { role: "assistant" }): piAi.Message {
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
		...message,
		content: parts.length > 0 ? parts : [{ type: "text", text: "[empty]" }],
	};
}

export function flattenToolHistory(messages: piAi.Message[]): piAi.Message[] {
	const out: piAi.Message[] = [];
	const standIn = providerSummaryStandIn(messages);
	if (standIn !== undefined) {
		out.push(standIn);
	}
	for (const message of messages) {
		// Current instructions come from getSystemPrompt(), once. Transcript hosts
		// also retain historical system messages with tool declarations; those are
		// not conversation and must not enable tools in this off-transcript writer.
		if (message.role === "user") {
			// Image preparation replaces only message.content; a shallow copy keeps history intact.
			out.push({ ...message });
			continue;
		}
		if (message.role === "assistant") {
			if (Array.isArray(message.content)) {
				out.push(assistantMessage(message));
				continue;
			}
			out.push({ ...message });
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

async function completeWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const pending: piAi.UserMessage = {
		role: "user",
		content: [{ type: "text", text: userText }],
		timestamp: Date.now(),
	};
	const outgoing = flattenToolHistory([...request.messages, pending]);
	await prepareClaudeImages(request.model, outgoing, sharedImageCache());
	if (signal !== undefined && signal.aborted) {
		return undefined;
	}
	const context = { systemPrompt: request.systemPrompt, messages: outgoing };
	const options = {
		cacheRetention: "short" as const,
		reasoningSummary: null,
		sessionId: request.sessionId,
		onPayload: (payload: unknown) => fitClaudeRequest(request.model, payload, sharedImageCache()),
		...(signal !== undefined ? { signal } : {}),
		...(request.thinkingLevel !== "off" ? { reasoning: request.thinkingLevel } : {}),
	};
	const response = await ctx.modelRegistry.streamSimple(request.model, context, options).result();
	request.recordUsage(response);
	if (response.stopReason === "aborted") {
		return undefined;
	}
	if (response.stopReason !== "stop") {
		ctx.ui.notify(response.errorMessage ?? `Writer stopped (${response.stopReason})`, "error");
		return undefined;
	}
	const text = piAi.contentText(response.content).trim();
	if (text === "") {
		ctx.ui.notify("Writer returned no text", "error");
		return undefined;
	}
	request.messages.push(pending, response);
	return text;
}

/** Loader and failure labels for one writer run. */
type WriterStatus = { loader: string; failure: string };

export async function runWriter(
	ctx: ExtensionCommandContext,
	request: WriterRequest,
	userText: string,
	status: WriterStatus,
): Promise<string | undefined> {
	if (ctx.mode !== "tui") {
		try {
			return await completeWriter(ctx, request, userText, ctx.signal);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : status.failure, "error");
			return undefined;
		}
	}
	return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
		const view = new BorderedLoader(tui, theme, status.loader);
		view.onAbort = () => done(cancelled());
		const settle = async (): Promise<void> => {
			try {
				done(await completeWriter(ctx, request, userText, view.signal));
			} catch (error) {
				if (view.signal.aborted) {
					return;
				}
				ctx.ui.notify(error instanceof Error ? error.message : status.failure, "error");
				done(cancelled());
			}
		};
		settle().catch(() => {
			// settle() reports its own failures and resolves done itself.
		});
		return view;
	});
}
