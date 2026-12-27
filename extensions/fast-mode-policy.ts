import { type FSWatcher, mkdirSync, readFileSync, watch } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
	AnthropicOptions,
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { anthropicMessagesApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { getAgentDir, tui } from "./host.ts";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { fitClaudeRequest, sharedImageCache } from "./anthropic-image-guard.ts";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { getDeferredBranch, getDeferredEntries } from "./session-entries.ts";
import { errnoCode } from "./stash-state.ts";
import {
	invalidateStateFileCache,
	readStateFileCached,
	writeStateFileAtomic,
	type StateFileCache,
} from "./state-file.ts";

// Anthropic's fast-mode research preview bills double and rejects the `speed`
// field without its beta header, so payload and header must travel together.
// pi-ai assembles `anthropic-beta` (OAuth identity and feature markers) inside
// its client, after every extension header hook has run, and merges header
// sources last-write-wins. The only safe place to append the fast beta is a
// fetch wrapper on the finished request, which requires owning the provider's
// stream callback for the exact providers we vouch for.
export const ANTHROPIC_FAST_BETA = "fast-mode-2026-02-01";
const ANTHROPIC_FAST_MODEL_PREFIXES = ["claude-opus-5", "claude-opus-4-8"];
// Only routes known to reach Anthropic's entitlement-gated preview: the direct
// route and this setup's Cloudflare AI Gateway passthrough. Proxies such as
// github-copilot or opencode also serve Opus over anthropic-messages but are
// not overridden and stay stock.
export const ANTHROPIC_FAST_PROVIDERS = ["anthropic", "cloudflare-ai-gateway"];
const OPENAI = "openai";
const ROTATE = "chatgpt-rotate";
export const ULTRAFAST_PROVIDERS = [OPENAI, ROTATE];
const OPENAI_PROVIDERS = new Set([...ULTRAFAST_PROVIDERS, "openai-codex"]);
// OpenAI Fast pricing supports these o-series models, not the whole family.
const OPENAI_PRIORITY_O_MODELS = new Set(["o3", "o3-2025-04-16", "o4-mini", "o4-mini-2025-04-16"]);
const ULTRAFAST_MODEL_IDS = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]);
const NATIVE_OPENAI_BASE_URLS = new Set([
	"https://api.openai.com/v1",
	"https://us.api.openai.com/v1",
]);
const NATIVE_CODEX_BASE_URLS = new Set([
	"https://chatgpt.com/backend-api",
	"https://chatgpt.com/backend-api/codex",
	"https://chatgpt.com/backend-api/codex/responses",
]);

// Pi's provider composer routes both APIs to extension.streamSimple without
// identifying the caller. Require every native-only option here until it does.
// Fitch Pi shares thinkingDisplay with simple requests; stock Pi does not.
type FullStreamKey = Exclude<keyof AnthropicOptions, keyof SimpleStreamOptions | "thinkingDisplay">;
const FULL_STREAM_KEYS = Object.keys({
	thinkingEnabled: true,
	thinkingBudgetTokens: true,
	effort: true,
	interleavedThinking: true,
	client: true,
	claudeCodeToolNames: true,
} satisfies Record<FullStreamKey, true>);

// ponytail: Pi's Jiti root alias maps @earendil-works/pi-ai to its extension view
// (which re-exports compat) and breaks api/* subpaths. Load compat dynamically on
// the first Anthropic request so startup never touches @earendil-works/pi-ai.
type MessagesApi = ReturnType<typeof anthropicMessagesApi>;
let cachedMessagesApi: Promise<MessagesApi> | undefined;
function loadMessagesApi(): Promise<MessagesApi> {
	if (cachedMessagesApi === undefined) {
		const pending = import("@earendil-works/pi-ai/compat").then(({ anthropicMessagesApi }) =>
			anthropicMessagesApi(),
		);
		cachedMessagesApi = pending;
		pending.catch(() => {
			if (cachedMessagesApi === pending) {
				cachedMessagesApi = undefined;
			}
		});
	}
	return cachedMessagesApi;
}

function setupErrorMessage(
	model: Model<Api>,
	error: unknown,
	timestamp: number,
	aborted: boolean,
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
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
		stopReason: aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp,
	};
}

type PublicAssistantMessageEventStream = Pick<
	AssistantMessageEventStream,
	"push" | "end" | "result" | typeof Symbol.asyncIterator
>;

class FifoQueue<T> {
	private readonly incoming: T[] = [];
	private readonly outgoing: T[] = [];

	get length(): number {
		return this.incoming.length + this.outgoing.length;
	}

	enqueue(value: T): void {
		this.incoming.push(value);
	}

	dequeue(): T | undefined {
		if (this.outgoing.length === 0) {
			while (this.incoming.length > 0) {
				const item = this.incoming.pop();
				if (item !== undefined) {
					this.outgoing.push(item);
				}
			}
		}
		return this.outgoing.pop();
	}
}

type EventIteratorResult = IteratorResult<
	AssistantMessageEventStream extends AsyncIterable<infer T> ? T : never
>;
type EventPayload = Parameters<AssistantMessageEventStream["push"]>[0];

// Mirrors @earendil-works/pi-ai's AssistantMessageEventStream without statically
// importing @earendil-works/pi-ai (which Jiti aliases to compat) or its subpath
// utils/event-stream (which Jiti's root alias breaks).
class DeferredAssistantMessageEventStream implements PublicAssistantMessageEventStream {
	private readonly queue = new FifoQueue<EventPayload>();
	private readonly waiting = new FifoQueue<(value: EventIteratorResult) => void>();
	private readonly startedAt = Date.now();
	private readonly startedAtMonotonic = performance.now();
	private readonly finalResult = Promise.withResolvers<AssistantMessage>();
	private done = false;

	push(event: EventPayload): void {
		if (this.done) {
			return;
		}
		let outgoing = event;
		if (event.type === "done") {
			const message = this.time(event.message);
			outgoing = message === event.message ? event : { ...event, message };
			this.done = true;
			this.finalResult.resolve(message);
		} else if (event.type === "error") {
			const error = this.time(event.error);
			outgoing = error === event.error ? event : { ...event, error };
			this.done = true;
			this.finalResult.resolve(error);
		}
		const waiter = this.waiting.dequeue();
		if (waiter !== undefined) {
			waiter({ value: outgoing, done: false });
		} else {
			this.queue.enqueue(outgoing);
		}
	}

	end(result?: AssistantMessage): void {
		if (result !== undefined) {
			this.finalResult.resolve(this.time(result));
		}
		this.done = true;
		while (this.waiting.length > 0) {
			const waiter = this.waiting.dequeue();
			waiter?.({ value: undefined, done: true });
		}
	}

	async *[Symbol.asyncIterator](): AsyncIterator<EventPayload> {
		for (;;) {
			if (this.queue.length > 0) {
				const next = this.queue.dequeue();
				if (next !== undefined) {
					yield next;
				}
			} else if (this.done) {
				return;
			} else {
				const next = await new Promise<EventIteratorResult>((resolve) => {
					this.waiting.enqueue(resolve);
				});
				if (next.done === true) {
					return;
				}
				yield next.value;
			}
		}
	}

	result(): Promise<AssistantMessage> {
		return this.finalResult.promise;
	}

	private time(message: AssistantMessage): AssistantMessage {
		if (this.done || message.durationMs !== undefined || message.timestamp < this.startedAt) {
			return message;
		}
		return {
			...message,
			durationMs: Math.max(0, Math.round(performance.now() - this.startedAtMonotonic)),
		};
	}
}

function deferredAssistantStream(
	model: Model<Api>,
	setup: () => Promise<AssistantMessageEventStream>,
	signal: AbortSignal | undefined,
): AssistantMessageEventStream {
	const startedAt = Date.now();
	const outer = new DeferredAssistantMessageEventStream();
	void setup()
		.then(async (inner) => {
			for await (const event of inner) {
				outer.push(event);
			}
			outer.end(await inner.result());
		})
		.catch((error: unknown) => {
			const aborted = signal?.aborted === true;
			const message = setupErrorMessage(model, error, startedAt, aborted);
			outer.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
			outer.end(message);
		});
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-008: AssistantMessageEventStream carries #private and private fields; DeferredAssistantMessageEventStream implements its full public API (push, end, result, async iteration) without importing pi-ai/compat at startup.
	return outer as unknown as AssistantMessageEventStream;
}

function clonePlainValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(clonePlainValue);
	}
	if (typeof value === "object" && value !== null) {
		const copy: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			copy[key] = clonePlainValue(entry);
		}
		return copy;
	}
	return value;
}

function clonePlainRecord<T extends Record<string, unknown>>(value: T): T {
	return Array.isArray(value) ? value : { ...value };
}

function snapshotStreamOptions(
	options: SimpleStreamOptions | undefined,
): SimpleStreamOptions | undefined {
	if (options === undefined) {
		return undefined;
	}
	const snapshot: SimpleStreamOptions = { ...options };
	if (options.headers !== undefined) {
		snapshot.headers = clonePlainRecord(options.headers);
	}
	if (options.env !== undefined) {
		snapshot.env = clonePlainRecord(options.env);
	}
	if (options.metadata !== undefined) {
		snapshot.metadata = clonePlainRecord(options.metadata);
	}
	if (options.thinkingBudgets !== undefined) {
		snapshot.thinkingBudgets = { ...options.thinkingBudgets };
	}
	const rawToolChoice: unknown = options.toolChoice;
	if (
		typeof rawToolChoice === "object" &&
		rawToolChoice !== null &&
		!Array.isArray(rawToolChoice)
	) {
		Object.assign(snapshot, { toolChoice: clonePlainValue(rawToolChoice) });
	}
	return snapshot;
}

// Faithful port of pi-ai's cloudflare-stream resolveCloudflareModel. The
// override replaces the gateway provider's cloudflareStreams() wrapper, which
// is the only place these endpoint placeholders materialize from the resolved
// provider env, so the same substitution must happen before every dispatch
// here, fast or not.
const CLOUDFLARE_ENV_KEYS = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"];
function resolveCloudflareModel(
	model: Model<Api>,
	env: Record<string, string> | undefined,
): Model<Api> {
	if (env === undefined) {
		return model;
	}
	let baseUrl = model.baseUrl;
	for (const key of CLOUDFLARE_ENV_KEYS) {
		baseUrl = baseUrl.replaceAll(`{${key}}`, env[key] ?? `{${key}}`);
	}
	return baseUrl === model.baseUrl ? model : { ...model, baseUrl };
}

export type FastModel =
	| { id?: string; provider?: string; api?: string; baseUrl?: string }
	| undefined;
export type FastRates = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type OpenAIMode = "off" | "priority" | "ultrafast";
export type SessionOpenAIMode = "off" | "ultrafast";
export type OpenAIRequestPolicy = {
	shared: OpenAIMode;
	local: SessionOpenAIMode | undefined;
	delegated: boolean;
	mode: OpenAIMode;
	rejected: boolean;
};
export const SESSION_MODE_ENTRY = "openai-ultrafast";
export const ULTRAFAST_UNAVAILABLE = `Ultrafast requires one of ${[...ULTRAFAST_MODEL_IDS].join(", ")} on a native openai or chatgpt-rotate route. No mode was changed.`;
export const ULTRAFAST_NOTICE =
	"gpt-6.2-astra/gpt-6.2-sol: 3x API/credit price through 28 Feb 2027, then 6x; 6x Codex included usage (Pro $200 for gpt-6.2-sol; Pro $500 or eligible Enterprise/Edu for both). gpt-6-astra/gpt-6.1-sol: 6x API/credit price; 8x Codex included usage (Pro $500 or eligible Enterprise/Edu). Entitlement and rate limits apply; native cost accounting requires Ultrafast-capable Pi.";

export type Toggle = {
	/** Slash command name and footer status key. */
	name: string;
	/** Human label for notifications. */
	label: string;
	description: string;
	/** Shared per-user state file; other sessions watch it for footer sync. */
	statePath: string;
	/** Whether the active model honors this toggle at all. */
	eligible: (model: FastModel) => boolean;
};

export const anthropicEligible = (model: FastModel): boolean =>
	model?.provider !== undefined &&
	ANTHROPIC_FAST_PROVIDERS.includes(model.provider) &&
	ANTHROPIC_FAST_MODEL_PREFIXES.some((prefix) => model.id?.startsWith(prefix) === true);

export const ANTHROPIC_TOGGLE: Toggle = {
	name: "anthropic-fast",
	label: "Anthropic",
	description: "Toggle Anthropic Opus fast mode (2x token price)",
	get statePath(): string {
		return join(getAgentDir(), "anthropic-fast.json");
	},
	eligible: anthropicEligible,
};

export const OPENAI_TOGGLE: Toggle = {
	name: "codex-fast",
	label: "OpenAI",
	description: "Select OpenAI priority/fast or Ultrafast mode (up to 6x API/credit price)",
	get statePath(): string {
		return join(getAgentDir(), "openai-codex-fast.json");
	},
	eligible: (model) =>
		model?.provider !== undefined &&
		(OPENAI_PROVIDERS.has(model.provider) ||
			(model.provider === "cloudflare-ai-gateway" &&
				(model.id?.startsWith("gpt-") === true || OPENAI_PRIORITY_O_MODELS.has(model.id ?? "")))),
};

export const XAI_TOGGLE: Toggle = {
	name: "xai-fast",
	label: "xAI",
	description: "Toggle xAI priority/fast mode",
	get statePath(): string {
		return join(getAgentDir(), "xai-fast.json");
	},
	eligible: (model) =>
		model?.provider === "xai" ||
		(model?.provider === "cloudflare-ai-gateway" && model.id?.startsWith("grok-") === true),
};

export const TOGGLES = [ANTHROPIC_TOGGLE, OPENAI_TOGGLE, XAI_TOGGLE];
export const PRIORITY_TOGGLES = [OPENAI_TOGGLE, XAI_TOGGLE];

/** Fuzzy-matches fixed options for the current argument token. */
export function completeCommandOptions(
	options: readonly AutocompleteItem[],
	prefix: string,
): AutocompleteItem[] | null {
	const query = prefix.trimStart();
	if (/\s/.test(query)) {
		return null;
	}
	const matches = tui().fuzzyFilter([...options], query, (item) => item.label);
	return matches.length > 0 ? matches : null;
}

export type StateWatcher = {
	start: (active: boolean) => void;
	sync: () => void;
	stop: () => void;
};

const stateJsonCache: StateFileCache<unknown> = new Map();

/** Parsed JSON from a shared toggle file, reused until its stat stamp changes. */
export function readToggleState(statePath: string): unknown {
	try {
		return readStateFileCached(stateJsonCache, statePath, () => {
			let text: string;
			try {
				text = readFileSync(statePath, "utf8");
			} catch (error) {
				if (errnoCode(error) === "ENOENT") {
					return null;
				}
				throw error;
			}
			try {
				const parsed: unknown = JSON.parse(text);
				return parsed;
			} catch {
				return null;
			}
		});
	} catch {
		return null;
	}
}

/** Drop cached toggle state after a local write or watched file event. */
export function invalidateToggleState(statePath?: string): void {
	invalidateStateFileCache(stateJsonCache, statePath);
}

/** Watches shared state files in the agent directory with one non-persistent OS FSWatcher instead of stat() polling. */
export function createStateWatcher(
	getStatePaths: () => readonly string[],
	onChange: () => void,
): StateWatcher {
	let watcher: FSWatcher | undefined;
	let watchedKey: string | undefined;
	let isActive = false;
	const closeWatcher = (): void => {
		watcher?.close();
		watcher = undefined;
		watchedKey = undefined;
	};
	const sync = (): void => {
		if (!isActive) {
			return;
		}
		const statePaths = getStatePaths();
		const names = new Set(statePaths.map((statePath) => basename(statePath)));
		const dir = dirname(statePaths[0] ?? getAgentDir());
		const key = `${dir}\0${[...names].sort().join("\0")}`;
		if (watcher !== undefined && watchedKey === key) {
			return;
		}
		const changed = watchedKey !== undefined && watchedKey !== key;
		closeWatcher();
		try {
			mkdirSync(dir, { recursive: true });
			watchedKey = key;
			watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
				if (filename === null) {
					invalidateToggleState();
					onChange();
				} else if (names.has(filename)) {
					invalidateToggleState(join(dir, filename));
					onChange();
				}
			});
			watcher.on("error", closeWatcher);
		} catch {
			closeWatcher();
		}
		if (changed) {
			onChange();
		}
	};
	return {
		start(active: boolean): void {
			isActive = active;
			if (!active) {
				closeWatcher();
				return;
			}
			sync();
		},
		sync,
		stop(): void {
			isActive = false;
			closeWatcher();
		},
	};
}

function nativeUltrafastRoute(model: NonNullable<FastModel>): boolean {
	const baseUrl = (model.baseUrl ?? "").replace(/\/+$/, "");
	switch (model.provider ?? "") {
		case OPENAI:
			return (
				model.api === "openai-responses" &&
				(NATIVE_OPENAI_BASE_URLS.has(baseUrl) ||
					(model.id === "gpt-6.1-sol" && baseUrl === "https://eu.api.openai.com/v1"))
			);
		case ROTATE:
			return model.api === "openai-responses"
				? baseUrl === "https://api.openai.com/v1"
				: model.api === "openai-codex-responses" && NATIVE_CODEX_BASE_URLS.has(baseUrl);
		default:
			return false;
	}
}

export function ultrafastEligible(model: FastModel): boolean {
	return (
		model?.id !== undefined && ULTRAFAST_MODEL_IDS.has(model.id) && nativeUltrafastRoute(model)
	);
}

/** True when a request's serialized model is the selected Ultrafast-eligible model. */
export function ultrafastRequest(model: FastModel, payloadModel: unknown): boolean {
	return ultrafastEligible(model) && payloadModel === model?.id;
}

export function openAIMode(): OpenAIMode {
	const parsed = readToggleState(OPENAI_TOGGLE.statePath);
	if (typeof parsed !== "object" || parsed === null) {
		return "off";
	}
	if (!("enabled" in parsed) || parsed.enabled !== true) {
		return "off";
	}
	if (!("tier" in parsed)) {
		return "priority";
	}
	if (parsed.tier === "ultrafast") {
		return "ultrafast";
	}
	return parsed.tier === undefined || parsed.tier === "priority" ? "priority" : "off";
}

/** The session-mode override recorded in one entry, when it is this session's. */
const sessionModeFromEntry = (
	entry: SessionEntry,
	sessionId: string,
): { mode: SessionOpenAIMode | undefined } | undefined => {
	if (entry.type !== "custom" || entry.customType !== SESSION_MODE_ENTRY) {
		return undefined;
	}
	const data: unknown = entry.data;
	if (typeof data !== "object" || data === null) {
		return undefined;
	}
	if (!("sessionId" in data) || data.sessionId !== sessionId) {
		return undefined;
	}
	if (!("mode" in data)) {
		return { mode: undefined };
	}
	return { mode: data.mode === "off" || data.mode === "ultrafast" ? data.mode : undefined };
};

export function restoreSessionOpenAIMode(ctx: ExtensionContext): SessionOpenAIMode | undefined {
	const sessionId = ctx.sessionManager.getSessionId();
	// This is session policy, not branch history: /tree must not silently change
	// tiers, and copied entries in a fork must not enable its parent's override.
	const entries = getDeferredEntries(ctx.sessionManager);
	for (const entry of entries.toReversed()) {
		const recorded = sessionModeFromEntry(entry, sessionId);
		if (recorded !== undefined) {
			return recorded.mode;
		}
	}
	return undefined;
}

export function notify(
	ctx: ExtensionContext,
	message: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else {
		console.error(message);
	}
}

export function openAIStatus(
	ctx: ExtensionContext,
	{ shared, local, mode, rejected }: OpenAIRequestPolicy,
	replyStatus = "",
): string {
	const effective = rejected ? "off" : mode;
	const availability =
		effective === "ultrafast" && !ultrafastEligible(ctx.model)
			? " (unavailable on this route)"
			: "";
	const rejection = rejected ? ` ${mode} rejected for this model on this branch.` : "";
	return (
		`OpenAI shared: ${shared}; session: ${local ?? "inherit"}; effective: ${effective}${availability}.${rejection}${replyStatus}` +
		(shared === "ultrafast" || local === "ultrafast" ? ` ${ULTRAFAST_NOTICE}` : "")
	);
}

export function enabled(statePath: string): boolean {
	const parsed = readToggleState(statePath);
	if (typeof parsed !== "object" || parsed === null) {
		return false;
	}
	return "enabled" in parsed && parsed.enabled === true;
}

export function writeEnabled(statePath: string, value: boolean, tier?: "ultrafast"): void {
	const state = { enabled: value, ...(tier !== undefined ? { tier } : {}) };
	writeStateFileAtomic(statePath, `${JSON.stringify(state)}\n`);
	invalidateToggleState(statePath);
}

/** Anthropic fast mode bills double, so reported usage has to double with it. */
export function fastRates<T extends FastRates>(rates: T): T {
	return {
		...rates,
		input: rates.input * 2,
		output: rates.output * 2,
		cacheRead: rates.cacheRead * 2,
		cacheWrite: rates.cacheWrite * 2,
	};
}

function fastModel(model: Model<Api>): Model<Api> {
	const tiers = model.cost.tiers?.map(fastRates);
	const cost = tiers === undefined ? fastRates(model.cost) : { ...fastRates(model.cost), tiers };
	return { ...model, cost };
}

function fastOptions(options: SimpleStreamOptions | undefined): SimpleStreamOptions {
	const baseFetch = options?.fetch ?? globalThis.fetch;
	const callerOnPayload = options?.onPayload;
	return {
		...options,
		// ponytail: append at fetch time because pi-ai builds anthropic-beta (including OAuth markers) after option headers, so setting it earlier would drop them.
		fetch: (input, init) => {
			const headers = new Headers(init?.headers);
			const betas =
				headers
					.get("anthropic-beta")
					?.split(",")
					.map((beta) => beta.trim())
					.filter(Boolean) ?? [];
			if (!betas.includes(ANTHROPIC_FAST_BETA)) {
				headers.set("anthropic-beta", [...betas, ANTHROPIC_FAST_BETA].join(","));
			}
			return baseFetch(input, { ...init, headers });
		},
		onPayload: async (payload, requestModel) => {
			const replaced = await callerOnPayload?.(payload, requestModel);
			const body: unknown = replaced === undefined ? payload : replaced;
			if (typeof body !== "object" || body === null) {
				return { speed: "fast" };
			}
			return { ...body, speed: "fast" };
		},
	};
}

// Fitch Pi also sets thinkingDisplay on simple requests, including when
// reasoning is explicitly undefined (off). Neither display nor toolChoice sets effort.
const isFullStream = (options: SimpleStreamOptions | undefined): boolean =>
	options !== undefined &&
	(FULL_STREAM_KEYS.some((key) => key in options) ||
		(!("reasoning" in options) && ("toolChoice" in options || "thinkingDisplay" in options)));

function usesInheritedCache(
	manager: ExtensionContext["sessionManager"] & { getCacheSessionId?: () => string },
	options: SimpleStreamOptions | undefined,
): boolean {
	const cacheId = manager.getCacheSessionId?.();
	return (
		cacheId !== undefined &&
		cacheId !== "" &&
		cacheId !== manager.getSessionId() &&
		options?.sessionId === cacheId &&
		options.cacheRetention !== "none"
	);
}

// Anthropic measures cache lifetime from request start, not reply completion.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
function hasRecentCacheActivity({ timestamp, usage }: AssistantMessage): boolean {
	const ttl = (usage.cacheWrite1h ?? 0) > 0 ? 60 * 60_000 : 5 * 60_000;
	const age = Date.now() - timestamp;
	return usage.cacheRead + usage.cacheWrite > 0 && age >= 0 && age < ttl;
}

function hasFastCache(manager: ExtensionContext["sessionManager"], model: Model<Api>): boolean {
	// Initially the copied parent reply, then the fork's own latest turn. Never
	// look past a rewritten prompt or a newer reply to revive an older Fast tier.
	const latest = getDeferredBranch(manager).findLast(
		(entry) =>
			entry.type === "compaction" ||
			entry.type === "context_edit" ||
			entry.type === "branch_summary" ||
			(entry.type === "message" && entry.message.role === "assistant"),
	);
	return (
		latest?.type === "message" &&
		latest.message.role === "assistant" &&
		latest.message.provider === model.provider &&
		latest.message.model === model.id &&
		(latest.message.responseModel === undefined || latest.message.responseModel === model.id) &&
		"serviceTier" in latest.message &&
		latest.message.serviceTier === "fast" &&
		hasRecentCacheActivity(latest.message)
	);
}

const anthropicFastEnabled = (
	model: Model<Api>,
	options: (SimpleStreamOptions & { providerSummary?: unknown }) | undefined,
	ctx: ExtensionContext | undefined,
): boolean =>
	anthropicEligible(model) &&
	// Fitch Pi replays an earlier turn under the same cache ID for compaction.
	options?.providerSummary === undefined &&
	!(options !== undefined && "client" in options) &&
	(!isDelegatedSubagent(ctx) ||
		(ctx !== undefined &&
			usesInheritedCache(ctx.sessionManager, options) &&
			hasFastCache(ctx.sessionManager, model))) &&
	enabled(ANTHROPIC_TOGGLE.statePath);

export function fastStream(
	model: Model<Api>,
	context: Parameters<ReturnType<typeof anthropicMessagesApi>["streamSimple"]>[1],
	options?: SimpleStreamOptions,
	ctx?: ExtensionContext,
): AssistantMessageEventStream {
	// Snapshot mutable caller options synchronously before awaiting lazy module imports.
	const snapshot = snapshotStreamOptions(options);
	const fullStream = isFullStream(snapshot);
	const signal = snapshot?.signal;
	const cacheRetention = snapshot?.cacheRetention;
	const resolved = resolveCloudflareModel(model, snapshot?.env);
	// One snapshot per request: a mid-request toggle must not split body and header.
	// A caller-supplied client bypasses options.fetch in pi-ai, so the mandatory beta header
	// cannot be attached; never send speed without it.
	const fast = anthropicFastEnabled(resolved, snapshot, ctx);
	const target = fast ? fastModel(resolved) : resolved;
	const baseOptions = fast ? fastOptions(snapshot) : snapshot;
	const callerOnPayload = baseOptions?.onPayload;
	const streamOptions: SimpleStreamOptions = {
		...baseOptions,
		onPayload: async (payload, requestModel) => {
			const replaced = await callerOnPayload?.(payload, requestModel);
			return fitClaudeRequest(
				requestModel,
				replaced === undefined ? payload : replaced,
				sharedImageCache(),
			);
		},
	};
	const stream = deferredAssistantStream(
		target,
		async () => {
			const messagesApi = await loadMessagesApi();
			signal?.throwIfAborted();
			return fullStream
				? messagesApi.stream(target, context, streamOptions)
				: messagesApi.streamSimple(target, context, streamOptions);
		},
		signal,
	);
	if (fast && cacheRetention !== "none") {
		// Pi journals the terminal message returned by result(). Register before
		// handing the stream to Pi so the request snapshot travels with that reply.
		stream
			.result()
			.then((message) => {
				if (message.stopReason !== "error" && message.stopReason !== "aborted") {
					Object.assign(message, { serviceTier: "fast" });
				}
			})
			.catch(() => undefined); // The stream consumer owns provider failures.
	}
	return stream;
}

type FooterLabel = { text: string; color: "accent" | "muted" } | undefined;

const setStatusLabel = (ctx: ExtensionContext, key: string, label: FooterLabel): void => {
	if (label === undefined) {
		ctx.ui.setStatus(key, undefined);
		return;
	}
	ctx.ui.setStatus(key, ctx.hasUI ? ctx.ui.theme.fg(label.color, label.text) : label.text);
};

/** OpenAI footer label: session off, ultrafast request, or priority state. */
const openAIFooterLabel = (ctx: ExtensionContext, policy: OpenAIRequestPolicy): FooterLabel => {
	if (!OPENAI_TOGGLE.eligible(ctx.model)) {
		return undefined;
	}
	const { local, mode, rejected } = policy;
	if (local === "off") {
		return { text: "session OpenAI tiers off", color: "muted" };
	}
	if (mode === "off") {
		return undefined;
	}
	if (mode === "ultrafast" && !ultrafastEligible(ctx.model)) {
		return undefined;
	}
	if (rejected) {
		return { text: `OpenAI ${mode} paused`, color: "muted" };
	}
	if (mode === "ultrafast") {
		return {
			text: local === undefined ? "ultrafast requested" : "session ultrafast requested",
			color: "accent",
		};
	}
	return { text: "priority enabled", color: "accent" };
};

/** Simple shared-file toggle label: fast when eligible and enabled. */
const fastFooterLabel = (
	ctx: ExtensionContext,
	toggle: Toggle,
	selected?: boolean,
): FooterLabel => {
	if (
		isDelegatedSubagent(ctx) ||
		!toggle.eligible(ctx.model) ||
		!(selected ?? enabled(toggle.statePath))
	) {
		return undefined;
	}
	return { text: "fast", color: "accent" };
};

export function updateFooterStatus(
	ctx: ExtensionContext,
	openai: OpenAIRequestPolicy,
	selection?: { toggle: Toggle; on: boolean },
): void {
	for (const toggle of TOGGLES) {
		try {
			const label =
				toggle === OPENAI_TOGGLE
					? openAIFooterLabel(ctx, openai)
					: fastFooterLabel(ctx, toggle, selection?.toggle === toggle ? selection.on : undefined);
			setStatusLabel(ctx, toggle.name, label);
		} catch {
			// Headless hosts do not expose a footer.
		}
	}
}
