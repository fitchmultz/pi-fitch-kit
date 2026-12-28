import {
	applyGoogleTierToPayload,
	applyOpenAiOrXaiTierToPayload,
	type FastModel,
	type GoogleTier,
	xaiEligible,
} from "../extensions/fast-mode-payload.ts";
import type { PayloadHook } from "./types.ts";

export type { FastModel, GoogleTier };
export type FastModeTiers = {
	readonly openaiTier?: "priority" | "ultrafast";
	readonly xaiTier?: "priority";
	readonly googleTier?: GoogleTier;
};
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

/** Payload-only tiers are opt-in. Never set Anthropic speed: Durable cannot atomically
 * attach the matching anthropic-beta header from beforeProviderRequest. */
export function createFastModePayloadHook(options: FastModeOptions): PayloadHook {
	return {
		task: "pi.generation",
		handlers: {
			beforeProviderRequest({ payload, model }, api) {
				const tiers =
					typeof options === "function"
						? options({ conversationId: String(api.conversationId), model })
						: options;
				if (tiers === undefined) {
					return;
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
