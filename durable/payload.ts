import {
	applyAnthropicFastToPayload,
	applyGoogleTierToPayload,
	applyOpenAiOrXaiTierToPayload,
	type FastModel,
	type GoogleTier,
	xaiEligible,
} from "../extensions/fast-mode-payload.ts";
import type { PayloadHook } from "./types.ts";

export type { FastModel, GoogleTier } from "../extensions/fast-mode-payload.ts";
export type FitchKitFastModeOptions = {
	readonly anthropicFast?: boolean;
	readonly openaiTier?: "priority" | "ultrafast";
	readonly xaiTier?: "priority";
	readonly googleTier?: GoogleTier;
};
export type FastModeTiers = FitchKitFastModeOptions;
export type FastModeOptions =
	| FastModeTiers
	| ((info: {
			readonly conversationId: string;
			readonly model: FastModel;
	  }) => FastModeTiers | undefined);

function currentTier(payload: unknown, model: FastModel): unknown {
	if (typeof payload !== "object" || payload === null) {
		return;
	}
	if (model?.api === "google-generative-ai") {
		const config = "config" in payload ? payload.config : undefined;
		return typeof config === "object" && config !== null && "serviceTier" in config
			? config.serviceTier
			: undefined;
	}
	return "service_tier" in payload ? payload.service_tier : undefined;
}

export function createFastModePayloadHook(options: FastModeOptions): PayloadHook {
	return {
		task: "pi.generation",
		handlers: {
			beforeProviderRequest({ payload, model: source }, api) {
				const model =
					source.underlyingProvider === undefined
						? source
						: { ...source, provider: source.underlyingProvider };
				const tiers =
					typeof options === "function"
						? options({ conversationId: String(api.conversationId), model })
						: options;
				if (tiers === undefined) {
					return;
				}
				if (tiers.anthropicFast === true) {
					const fast = applyAnthropicFastToPayload(payload, model);
					if (fast !== payload) {
						return { payload: fast };
					}
				}
				const tier = xaiEligible(model) ? tiers.xaiTier : tiers.openaiTier;
				const updated = applyGoogleTierToPayload(
					applyOpenAiOrXaiTierToPayload(payload, model, tier),
					model,
					tiers.googleTier,
				);
				return updated === payload || currentTier(updated, model) === currentTier(payload, model)
					? undefined
					: { payload: updated };
			},
		},
	};
}
