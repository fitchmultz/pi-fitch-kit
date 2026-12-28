export type GoogleApi = "google-interactions" | "google-generative-ai";

export const isGoogleApi = (api: unknown): api is GoogleApi =>
	api === "google-interactions" || api === "google-generative-ai";

export const isGeminiTelemetryModel = (model: string): boolean =>
	/(?:^|\/)gemini-(?:helium$|(?:live-)?4(?:$|[.-]))/i.test(model);
