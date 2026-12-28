export type FastModel =
	| {
			id?: string;
			provider?: string;
			underlyingProvider?: string;
			api?: string;
			baseUrl?: string;
			headers?: ProviderHeaders;
	  }
	| undefined;

// Roam identifies the configured provider by Thing ID and retains its pi-ai name separately.
export const effectiveProvider = (model: FastModel): string | undefined =>
	model?.underlyingProvider ?? model?.provider;

export const ANTHROPIC_FAST_BETA = "fast-mode-2026-02-01";
const ANTHROPIC_FAST_MODEL_PREFIXES = ["claude-opus-5", "claude-opus-4-8"];
// Only the direct route and Cloudflare passthrough reach the entitlement-gated preview.
export const ANTHROPIC_FAST_PROVIDERS = ["anthropic", "cloudflare-ai-gateway"];
export const anthropicEligible = (model: FastModel): boolean =>
	model?.api === "anthropic-messages" &&
	ANTHROPIC_FAST_PROVIDERS.includes(effectiveProvider(model) ?? "") &&
	ANTHROPIC_FAST_MODEL_PREFIXES.some((prefix) => model.id?.startsWith(prefix) === true);

export function mergeAnthropicFastBetas(values: (string | null)[]): string {
	const tokens = values.flatMap((value) => value?.split(",").map((beta) => beta.trim()) ?? []);
	return [...new Set([...tokens.filter(Boolean), ANTHROPIC_FAST_BETA])].join(",");
}

export type ProviderHeaders = Record<string, string | null>;

/** Whether effective anthropic-beta header resolution ends in a null tombstone. */
export function hasAnthropicBetaTombstone(
	modelHeaders: ProviderHeaders | undefined,
	optionsHeaders?: ProviderHeaders,
): boolean {
	let beta: string | null | undefined;
	for (const headers of [modelHeaders, optionsHeaders]) {
		for (const [name, value] of Object.entries(headers ?? {})) {
			if (name.toLowerCase() === "anthropic-beta") {
				beta = value;
			}
		}
	}
	return beta === null;
}

const OPENAI = "openai";
const ROTATE = "chatgpt-rotate";
export const ULTRAFAST_PROVIDERS = [OPENAI, ROTATE];
const OPENAI_PROVIDERS = new Set([...ULTRAFAST_PROVIDERS, "openai-codex"]);
// OpenAI Fast pricing supports these o-series models, not the whole family.
const OPENAI_PRIORITY_O_MODELS = new Set(["o3", "o3-2025-04-16", "o4-mini", "o4-mini-2025-04-16"]);
export const ULTRAFAST_MODEL_IDS = new Set([
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6-astra",
	"gpt-6.1-sol",
]);
const NATIVE_OPENAI_BASE_URLS = new Set([
	"https://api.openai.com/v1",
	"https://us.api.openai.com/v1",
]);
const NATIVE_CODEX_BASE_URLS = new Set([
	"https://chatgpt.com/backend-api",
	"https://chatgpt.com/backend-api/codex",
	"https://chatgpt.com/backend-api/codex/responses",
]);

function nativeUltrafastRoute(model: NonNullable<FastModel>): boolean {
	const baseUrl = (model.baseUrl ?? "").replace(/\/+$/, "");
	switch (effectiveProvider(model) ?? "") {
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// pi-ai computes feature betas before this hook. The SDK moves betas into the header.
export function applyAnthropicFastToPayload(payload: unknown, model: FastModel): unknown {
	if (
		!anthropicEligible(model) ||
		!isRecord(payload) ||
		hasAnthropicBetaTombstone(model?.headers)
	) {
		return payload;
	}
	const existing: unknown[] = Array.isArray(payload.betas) ? payload.betas : [];
	const betas = new Set(existing);
	if (
		payload.speed === "fast" &&
		betas.has(ANTHROPIC_FAST_BETA) &&
		betas.size === existing.length
	) {
		return payload;
	}
	betas.add(ANTHROPIC_FAST_BETA);
	return { ...payload, speed: "fast", betas: [...betas] };
}

const openAIWire = (model: FastModel): boolean =>
	model?.api === "openai-responses" ||
	model?.api === "openai-completions" ||
	model?.api === "openai-codex-responses";

export const openAIEligible = (model: FastModel): boolean => {
	const provider = effectiveProvider(model);
	return (
		openAIWire(model) &&
		(OPENAI_PROVIDERS.has(provider ?? "") ||
			(provider === "cloudflare-ai-gateway" &&
				(model?.id?.startsWith("gpt-") === true || OPENAI_PRIORITY_O_MODELS.has(model?.id ?? ""))))
	);
};

export const xaiEligible = (model: FastModel): boolean => {
	const provider = effectiveProvider(model);
	return (
		openAIWire(model) &&
		(provider === "xai" ||
			(provider === "cloudflare-ai-gateway" && model?.id?.startsWith("grok-") === true))
	);
};

export function applyOpenAiOrXaiTierToPayload(
	payload: unknown,
	model: FastModel,
	tier: string | undefined,
): unknown {
	if (!isRecord(payload)) {
		return payload;
	}
	if (tier === "priority" && (openAIEligible(model) || xaiEligible(model))) {
		return { ...payload, service_tier: tier };
	}
	if (tier === "ultrafast" && ultrafastEligible(model) && payload.model === model?.id) {
		return { ...payload, service_tier: tier };
	}
	return payload;
}

export type GoogleTier = "standard" | "flex" | "priority";
export const isGoogleTier = (value: unknown): value is GoogleTier =>
	value === "standard" || value === "flex" || value === "priority";

export const googleEligible = (model: FastModel): boolean =>
	effectiveProvider(model) === "google" &&
	(model?.api === "google-generative-ai" || model?.api === "google-interactions");

export function applyGoogleTierToPayload(
	payload: unknown,
	model: FastModel,
	tier: string | undefined,
): unknown {
	if (!googleEligible(model) || !isGoogleTier(tier) || !isRecord(payload)) {
		return payload;
	}
	if (model?.api === "google-interactions") {
		return { ...payload, service_tier: tier };
	}
	// Pi's Google hook receives SDK parameters; the SDK moves this onto the wire.
	const { config } = payload;
	return config === undefined || isRecord(config)
		? { ...payload, config: { ...config, serviceTier: tier } }
		: payload;
}
