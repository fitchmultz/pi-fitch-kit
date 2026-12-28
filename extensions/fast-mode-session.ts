import type {
	ExtensionAPI,
	ExtensionContext,
	MessageEndEvent,
	ProviderStreamEvent,
} from "@earendil-works/pi-coding-agent";
import {
	openAIMode,
	type Toggle,
	restoreSessionOpenAIMode,
	updateFooterStatus,
	type OpenAIMode,
	type OpenAIRequestPolicy,
	type SessionOpenAIMode,
} from "./fast-mode-policy.ts";
import { applyOpenAiOrXaiTierToPayload, ultrafastEligible } from "./fast-mode-payload.ts";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { getDeferredBranch } from "./session-entries.ts";

const TERMINAL_RESPONSES = new Set<unknown>([
	"response.completed",
	"response.done",
	"response.incomplete",
]);
const RETURNED_TIER_STATUS = new Map<unknown, string>([
	["ultrafast", "OpenAI confirmed Ultrafast"],
	["default", "OpenAI reported Standard"],
]);
const UNCONFIRMED_ULTRAFAST = "OpenAI did not confirm Ultrafast";

function returnedTierStatus(data: unknown): string | undefined {
	if (
		data === null ||
		typeof data !== "object" ||
		!("type" in data) ||
		!TERMINAL_RESPONSES.has(data.type)
	) {
		return undefined;
	}
	const response = "response" in data ? data.response : undefined;
	if (response === null || typeof response !== "object" || !("service_tier" in response)) {
		return UNCONFIRMED_ULTRAFAST;
	}
	return RETURNED_TIER_STATUS.get(response.service_tier) ?? UNCONFIRMED_ULTRAFAST;
}

type OpenAITier = Exclude<OpenAIMode, "off">;
type TierRequest = { provider: string; model: string; tier: OpenAITier };
type TierReply = { model: NonNullable<ExtensionContext["model"]>; status: string };
type PauseAction = { action: "clear" } | ({ action: "pause" } & TierRequest);
const PAUSE_ENTRY = "openai-tier-pause";

const tierKey = ({ provider, model, tier }: TierRequest): string =>
	JSON.stringify([provider, model, tier]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// Pi's cache warmer reuses the request callbacks without emitting message_end.
// The native hooks omit the stream options (including cacheWarm) on idle replays.
export function isCacheReplay(event: object, data: unknown, ctx: ExtensionContext): boolean {
	return (
		("cacheWarm" in event && event.cacheWarm === true) ||
		(isRecord(data) && data.cacheWarm === true) ||
		ctx.isIdle()
	);
}

const isCompactionTrigger = (payload: object): boolean => {
	if (!("input" in payload) || !Array.isArray(payload.input)) {
		return false;
	}
	const last: unknown = payload.input.at(-1);
	return isRecord(last) && last.type === "compaction_trigger";
};

function readPauseAction(data: unknown, sessionId: string): PauseAction | undefined {
	// Forks can copy the entries but have a different native session ID.
	if (!isRecord(data) || data.sessionId !== sessionId) {
		return undefined;
	}
	const { action, provider, model, tier } = data;
	if (action === "clear") {
		return { action };
	}
	if (
		action === "pause" &&
		typeof provider === "string" &&
		typeof model === "string" &&
		(tier === "priority" || tier === "ultrafast")
	) {
		return { action, provider, model, tier };
	}
	return undefined;
}

function restoreRejectedTiers(ctx: ExtensionContext): Set<string> {
	const rejected = new Set<string>();
	const sessionId = ctx.sessionManager.getSessionId();
	for (const entry of getDeferredBranch(ctx.sessionManager)) {
		if (entry.type !== "custom" || entry.customType !== PAUSE_ENTRY) {
			continue;
		}
		const data = readPauseAction(entry.data, sessionId);
		if (data?.action === "clear") {
			rejected.clear();
		} else if (data?.action === "pause") {
			rejected.add(tierKey(data));
		}
	}
	return rejected;
}

// Official Pi's Codex transport can flatten the error into just the workspace message.
const TIER_NOT_ALLOWED =
	/\bservice_tier_not_allowed\b|\b(?:Ultrafast|Fast) mode isn't available for the selected model in your workspace\b/;

function fallbackRejectedTier(value: unknown, tier: OpenAITier): boolean {
	if (!isRecord(value) || value.type !== "service_tier_fallback") {
		return false;
	}
	const { error, details } = value;
	if (!isRecord(error) || error.code !== "service_tier_not_allowed") {
		return false;
	}
	const rejected = isRecord(details) ? details.rejectedTier : undefined;
	return rejected === undefined || rejected === tier;
}

function tierWasRejected(
	message: Extract<MessageEndEvent["message"], { role: "assistant" }>,
	tier: OpenAITier,
): boolean {
	if (message.stopReason === "error" && TIER_NOT_ALLOWED.test(message.errorMessage ?? "")) {
		return true;
	}
	return (
		"diagnostics" in message &&
		Array.isArray(message.diagnostics) &&
		message.diagnostics.some((diagnostic) => fallbackRejectedTier(diagnostic, tier))
	);
}

/** OpenAI policy and request observations for the active session. */
export class FastModeSession {
	private readonly appendEntry: ExtensionAPI["appendEntry"];
	private sessionId: string | undefined;
	private launchError: string | undefined;
	private localMode: SessionOpenAIMode | undefined;
	private lastContext: ExtensionContext | undefined;
	private lastReply: TierReply | undefined;
	private pending: { request: TierRequest; reply?: TierReply } | undefined;
	private rejected = new Set<string>();

	constructor(appendEntry: ExtensionAPI["appendEntry"]) {
		this.appendEntry = appendEntry;
	}

	adoptSession(ctx: ExtensionContext, startupError?: string): void {
		this.sessionId = ctx.sessionManager.getSessionId();
		this.launchError = startupError;
		this.localMode = restoreSessionOpenAIMode(ctx);
		this.lastReply = undefined;
		this.adoptBranch(ctx);
	}

	adoptBranch(ctx: ExtensionContext): void {
		this.lastContext = ctx;
		this.rejected = restoreRejectedTiers(ctx);
		this.pending = undefined;
	}

	release(): void {
		this.lastContext = undefined;
		this.pending = undefined;
	}

	endRun(): void {
		this.pending = undefined;
	}

	get requestContext(): ExtensionContext | undefined {
		return this.lastContext;
	}

	get startupError(): string | undefined {
		return this.launchError;
	}

	policy(ctx: ExtensionContext, shared?: OpenAIMode): OpenAIRequestPolicy {
		this.lastContext = ctx;
		if (this.sessionId !== ctx.sessionManager.getSessionId()) {
			this.adoptSession(ctx);
		}
		// Only explicit status/notification consumers need shared state when inheritance is disabled.
		let snapshot = shared;
		const readShared = (): OpenAIMode => {
			snapshot ??= openAIMode(ctx);
			return snapshot;
		};
		const local = this.localMode;
		// pi-subagents sets this on spawned child actors, which bind in print mode.
		// OpenAI service_tier does not split prompt caches, so keep all headless children suppressed.
		const delegated = isDelegatedSubagent(ctx);
		const model = ctx.model;
		const pauses = this.rejected;
		return {
			get shared() {
				return readShared();
			},
			local,
			delegated,
			get mode() {
				return local ?? (delegated ? "off" : readShared());
			},
			get rejected() {
				const mode = this.mode;
				return (
					mode !== "off" &&
					model !== undefined &&
					pauses.has(tierKey({ provider: model.provider, model: model.id, tier: mode }))
				);
			},
		};
	}

	applyTier(payload: object, ctx: ExtensionContext): unknown {
		// Background provider-summary compaction requests never emit message_end
		// and should stay on standard billing without disturbing pending tracking.
		if (isCompactionTrigger(payload)) {
			return undefined;
		}
		const { mode, rejected } = this.policy(ctx);
		this.pending = undefined;
		const model = ctx.model;
		if (model === undefined || mode === "off" || rejected) {
			return undefined;
		}
		const result = applyOpenAiOrXaiTierToPayload(payload, model, mode);
		if (result === payload) {
			return undefined;
		}
		this.pending = { request: { provider: model.provider, model: model.id, tier: mode } };
		return result;
	}

	observeMessage({ message }: MessageEndEvent, ctx: ExtensionContext): void {
		if (message.role !== "assistant") {
			return;
		}
		const pending = this.pending;
		this.pending = undefined;
		if (
			pending === undefined ||
			this.sessionId !== ctx.sessionManager.getSessionId() ||
			message.provider !== pending.request.provider ||
			message.model !== pending.request.model
		) {
			return;
		}
		if (pending.reply !== undefined) {
			this.lastReply = pending.reply;
		}
		const sent = pending.request;
		if (!tierWasRejected(message, sent.tier)) {
			return;
		}
		this.recordPauseAction(ctx, { action: "pause", ...sent });
		this.rejected.add(tierKey(sent));
		if (ctx.hasUI) {
			this.updateFooter(ctx);
			ctx.ui.notify(
				`OpenAI rejected ${sent.tier} for ${sent.model}. Later requests on this branch will omit that tier unless you reselect a mode.`,
				"warning",
			);
		}
	}

	observeReply(event: ProviderStreamEvent, ctx: ExtensionContext): void {
		const { data, provider, api, model: id } = event;
		const pending = this.pending;
		if (pending?.request.tier !== "ultrafast" || isCacheReplay(event, data, ctx)) {
			return;
		}
		const status = returnedTierStatus(data);
		if (status === undefined) {
			return;
		}
		const model = ctx.model;
		if (
			pending.request.model !== id ||
			pending.request.provider !== provider ||
			model?.id !== id ||
			model.provider !== provider ||
			model.api !== api ||
			!ultrafastEligible(model)
		) {
			return;
		}
		pending.reply = { model, status };
	}

	replyStatus(ctx: ExtensionContext, { mode, rejected }: OpenAIRequestPolicy): string {
		const model = ctx.model;
		if (mode !== "ultrafast" || rejected || model === undefined || !ultrafastEligible(model)) {
			return "";
		}
		const reply = this.lastReply;
		if (
			reply?.model.id === model.id &&
			reply.model.provider === model.provider &&
			reply.model.api === model.api &&
			reply.model.baseUrl === model.baseUrl
		) {
			return ` Last reply: ${reply.status}.`;
		}
		return " No reply observed for this model with Ultrafast enabled in this Pi run.";
	}

	setLocalMode(mode: SessionOpenAIMode | undefined): void {
		this.localMode = mode;
	}

	private recordPauseAction(ctx: ExtensionContext, action: PauseAction): void {
		this.appendEntry(PAUSE_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), ...action });
	}

	clearModeErrors(ctx: ExtensionContext): void {
		this.recordPauseAction(ctx, { action: "clear" });
		this.launchError = undefined;
		this.rejected.clear();
		this.pending = undefined;
	}

	updateFooter(
		ctx: ExtensionContext,
		policy = this.policy(ctx),
		selection?: { toggle: Toggle; on: boolean },
	): void {
		this.lastContext = ctx;
		updateFooterStatus(ctx, policy, selection);
	}

	refreshFooter(ctx = this.lastContext): void {
		if (ctx !== undefined) {
			updateFooterStatus(ctx, this.policy(ctx));
		}
	}
}
