import { effectiveProvider } from "../extensions/fast-mode-payload.ts";
import {
	type GoogleApi,
	isGeminiTelemetryModel,
	isGoogleApi,
} from "../extensions/gemini-telemetry-model.ts";
import type { GenerationApi, ProviderRequest } from "./types.ts";

export { createGeminiCacheTelemetryHooks };

type Usage = {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
};
type AssistantResponse = {
	readonly model: string;
	readonly api: string;
	readonly provider: string;
	readonly underlyingProvider?: string;
	readonly usage: Usage;
};
export type GeminiCacheSample = GenerationApi & {
	readonly model: string;
	readonly api: GoogleApi;
	readonly provider: string;
} & ({ readonly phase: "request" } | { readonly phase: "response"; readonly usage: Usage });
export type GeminiCacheTelemetryOptions = {
	readonly onSample: (sample: GeminiCacheSample) => void | Promise<void>;
};
export type GeminiCacheTelemetryHook = {
	readonly task: "pi.generation";
	readonly handlers: {
		readonly beforeProviderRequest: (
			request: ProviderRequest,
			api: GenerationApi,
		) => Promise<undefined>;
		readonly afterResponse: (message: AssistantResponse, api: GenerationApi) => Promise<void>;
	};
};

/** Emit independent, content-free events keyed by conversation and generation task.
 * A retry or interrupted stream need not have a matching response. */
function createGeminiCacheTelemetryHooks({
	onSample,
}: GeminiCacheTelemetryOptions): GeminiCacheTelemetryHook {
	return {
		task: "pi.generation",
		handlers: {
			async beforeProviderRequest({ model }, { conversationId, taskId }) {
				const { api, id } = model;
				const provider = effectiveProvider(model);
				if (
					isGoogleApi(api) &&
					id !== undefined &&
					provider !== undefined &&
					isGeminiTelemetryModel(id)
				) {
					await onSample({ phase: "request", conversationId, taskId, api, provider, model: id });
				}
			},
			async afterResponse(
				{ api, model, provider, underlyingProvider, usage },
				{ conversationId, taskId },
			) {
				if (isGoogleApi(api) && isGeminiTelemetryModel(model)) {
					const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
					await onSample({
						phase: "response",
						conversationId,
						taskId,
						api,
						provider: underlyingProvider ?? provider,
						model,
						usage: { input, output, cacheRead, cacheWrite, totalTokens },
					});
				}
			},
		},
	};
}
