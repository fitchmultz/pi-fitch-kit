import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { TtsConfig } from "./tts-config.ts";
import { DEFAULT_TTS_BASE_URL, type SpeechRoute, streamSpeech } from "./tts-core.ts";

export * from "./tts-core.ts";

type Registry = Pick<ModelRegistry, "getAll" | "getApiKeyAndHeaders">;
type Catalog = ReturnType<Registry["getAll"]>;
type RouteConfig = Pick<TtsConfig, "baseUrl" | "model">;
type Auth = Awaited<ReturnType<Registry["getApiKeyAndHeaders"]>>;
type RouteResult = ({ ok: true } & SpeechRoute) | { ok: false; error: string };
const NO_CREDENTIALS: RouteResult = {
	ok: false,
	error:
		"No Google or Cloudflare AI Gateway credentials configured. Configure Google or Cloudflare AI Gateway credentials in Pi.",
};
const UNRESOLVED_GATEWAY: RouteResult = {
	ok: false,
	error:
		"Cloudflare AI Gateway URL has unresolved {CLOUDFLARE_ACCOUNT_ID} or {CLOUDFLARE_GATEWAY_ID} placeholders. Configure Cloudflare AI Gateway credentials in Pi or set baseUrl in tts.json.",
};
const GOOGLE = new URL(DEFAULT_TTS_BASE_URL).origin;
const GATEWAY = /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/[^/]+\/[^/]+(?=\/|$)/i;

function requestHeaders(auth: Extract<Auth, { ok: true }>): Record<string, string> {
	const headers = new Headers({ "Content-Type": "application/json" });
	if (auth.apiKey !== undefined) {
		headers.set("x-goog-api-key", auth.apiKey);
	}
	for (const [name, value] of Object.entries(auth.headers ?? {})) {
		if (value === null) {
			headers.delete(name);
		} else {
			headers.set(name, value);
		}
	}
	return Object.fromEntries(headers.entries());
}

function makeRoute(base: string | undefined, model: string, auth: Auth): RouteResult {
	if (!auth.ok) {
		return NO_CREDENTIALS;
	}
	const headers = requestHeaders(auth);
	if (
		!["x-goog-api-key", "cf-aig-authorization", "authorization"].some((key) =>
			Boolean(headers[key]),
		)
	) {
		return NO_CREDENTIALS;
	}
	let url = (base ?? GOOGLE).replace(/\/+$/, "");
	if (GATEWAY.test(url)) {
		// Pi resolves its built-in gateway catalog placeholders at stream time. We use fetch.
		url = url.replaceAll(
			/\{(CLOUDFLARE_ACCOUNT_ID|CLOUDFLARE_GATEWAY_ID)\}/g,
			(token, key: string) => auth.env?.[key] ?? token,
		);
		if (url.includes("{")) {
			return UNRESOLVED_GATEWAY;
		}
	}
	if (url === GOOGLE || url.endsWith("/google-ai-studio")) {
		url += "/v1beta";
	}
	return {
		ok: true,
		headers,
		url: `${url}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
	};
}

async function gatewayRoute(
	registry: Registry,
	models: Catalog,
	modelId: string,
	signal: AbortSignal | undefined,
): Promise<RouteResult> {
	let unresolved: RouteResult | undefined;
	for (const model of models) {
		if (model.provider !== "cloudflare-ai-gateway" || typeof model.baseUrl !== "string") {
			continue;
		}
		const root = GATEWAY.exec(model.baseUrl)?.[0];
		if (root === undefined) {
			continue;
		}
		signal?.throwIfAborted();
		const auth = await registry.getApiKeyAndHeaders(model);
		signal?.throwIfAborted();
		const route = makeRoute(`${root}/google-ai-studio`, modelId, auth);
		if (route.ok) {
			return route;
		}
		if (route === UNRESOLVED_GATEWAY) {
			unresolved = route;
		}
	}
	return unresolved ?? NO_CREDENTIALS;
}

function apiPriority({ api }: Catalog[number]): number {
	return api === "google-generative-ai" || api === "google-interactions" ? 0 : 1;
}

function usesGateway(model: Catalog[number]): boolean {
	return typeof model.baseUrl === "string" && GATEWAY.test(model.baseUrl);
}

async function googleRoute(
	registry: Registry,
	models: Catalog,
	config: RouteConfig,
	signal: AbortSignal | undefined,
): Promise<RouteResult> {
	let unresolved: RouteResult | undefined;
	for (const model of models) {
		signal?.throwIfAborted();
		const auth = await registry.getApiKeyAndHeaders(model);
		signal?.throwIfAborted();
		if (!auth.ok) {
			continue;
		}
		const route = makeRoute(config.baseUrl ?? auth.baseUrl ?? model.baseUrl, config.model, auth);
		if (route.ok) {
			return route;
		}
		if (route === UNRESOLVED_GATEWAY) {
			unresolved = route;
		}
	}
	return unresolved ?? NO_CREDENTIALS;
}

export async function resolveGoogleTtsRoute(
	{ modelRegistry }: { modelRegistry: Registry },
	config: RouteConfig,
	signal?: AbortSignal,
): Promise<RouteResult> {
	signal?.throwIfAborted();
	const models = modelRegistry.getAll();
	const google = models
		.filter((model) => model.provider === "google")
		.sort((a, b) => apiPriority(a) - apiPriority(b));
	if (config.baseUrl !== undefined) {
		return googleRoute(modelRegistry, google, config, signal);
	}
	const routed = await googleRoute(modelRegistry, google.filter(usesGateway), config, signal);
	if (routed.ok) {
		return routed;
	}
	const fallback = await gatewayRoute(modelRegistry, models, config.model, signal);
	if (fallback.ok) {
		return fallback;
	}
	const direct = google.filter((model) => !usesGateway(model));
	const directRoute = await googleRoute(modelRegistry, direct, config, signal);
	if (directRoute.ok) {
		return directRoute;
	}
	for (const route of [routed, fallback, directRoute]) {
		if (route === UNRESOLVED_GATEWAY) {
			return UNRESOLVED_GATEWAY;
		}
	}
	return NO_CREDENTIALS;
}

export type Phase = "synthesizing" | "speaking";
export interface Readout {
	ctx: ExtensionContext;
	config: TtsConfig;
	signal: AbortSignal;
	phase: (state: Phase) => void;
}

export async function playSpeech(
	chunks: readonly string[],
	{ ctx, config, signal, phase }: Readout,
): Promise<void> {
	const route = await resolveGoogleTtsRoute(ctx, config, signal);
	signal.throwIfAborted();
	if (!route.ok) {
		throw new Error(route.error);
	}
	const { playAudioStream } = await import("./tts-player.ts");
	for (const [index, text] of chunks.entries()) {
		signal.throwIfAborted();
		if (index > 0) {
			phase("synthesizing");
		}
		const source = new AbortController();
		const audio = streamSpeech({
			text,
			voice: config.voice,
			style: config.style,
			route,
			signal: AbortSignal.any([signal, source.signal]),
		});
		await playAudioStream(
			audio,
			config.speed,
			signal,
			() => phase("speaking"),
			() => source.abort(),
		);
	}
}
