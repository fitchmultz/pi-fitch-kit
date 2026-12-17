import * as piAi from "@earendil-works/pi-ai";
import { buildSystemPrompt, effectiveOptions } from "./system-prompt-preview.ts";
export { buildSystemPrompt };
import type {
	BuildSystemPromptOptions,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { getDeferredSystemMessages } from "./session-entries.ts";
import type { WriterCandidate } from "./write-prompt-config.ts";

export type WriterKind = "write_prompt" | "side_question";

export type WriterRoute = WriterCandidate & {
	systemPrompt: string;
	prefix: piAi.Message[];
	includeImages?: boolean;
	prefixCompactionIndex?: number | undefined;
};

/** One completed writer pass (model + provider-reported or estimated input tokens). */
export type WriterPassMeta = {
	writer: Pick<WriterCandidate["model"], "provider" | "id">;
	inputTokens: number;
};

/** Metadata captured from the completed writer run for draft preview display. */
export type WriterRunMeta = {
	passes: readonly WriterPassMeta[];
};

/** The session snapshot and private follow-up history for one command invocation. */
export type WriterRequest = {
	routes: WriterRoute[];
	history: piAi.Message[];
	sessionId: string;
	boundPrefix: boolean;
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
	return `<writer_context>\n${role} ${sessionLine}\n</writer_context>`;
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
	const system = piAi.getCurrentSystemMessage(getDeferredSystemMessages(ctx.sessionManager));
	if (system === undefined) {
		return undefined;
	}
	if (system.content !== "") {
		return system.content === prompt ? { prompt, forced: true } : undefined;
	}
	let sections = { ...system.sections };
	// Refresh only to the active session model so replay matches after a model switch;
	// never overwrite <model> with the off-transcript writer model.
	if (sections.model !== undefined && current !== undefined) {
		sections.model = current;
	}
	if (piAi.getSystemMessageText({ ...system, sections }) !== prompt) {
		const entries = Object.entries(sections).filter(
			(entry): entry is PromptSection => entry[1] !== null && entry[1] !== "",
		);
		const ordered = liveSectionOrder(prompt, entries);
		if (ordered === undefined) {
			return undefined;
		}
		sections = Object.fromEntries(ordered);
	}
	delete sections.persistent_mode;
	return { prompt: piAi.getSystemMessageText({ ...system, sections }), forced: false };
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
	delete sections.persistent_mode;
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
