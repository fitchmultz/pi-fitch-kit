import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./stash-state.ts";
import type { TtsConfig } from "./tts-config.ts";

function spokenUrl(url: string): string {
	const address = url.replace(/[.,!?;:)]+$/, "");
	return URL.canParse(address) ? new URL(address).hostname + url.slice(address.length) : url;
}

function spokenCode(lines: string[]): string {
	return lines.filter((line) => line.trim() !== "").length > 2
		? " Code block omitted. "
		: lines.join("\n").trim();
}

function unwrapFences(markdown: string): string {
	const output: string[] = [];
	const body: string[] = [];
	let fence: string | undefined;
	for (const line of markdown.split(/\r\n?|\n/)) {
		if (fence === undefined) {
			// CommonMark forbids backticks in the info string of a backtick fence.
			fence = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
			if (fence === undefined) {
				output.push(line);
			}
			continue;
		}
		const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
		if (closing === undefined || !closing.startsWith(fence)) {
			body.push(line);
			continue;
		}
		output.push(spokenCode(body));
		body.length = 0;
		fence = undefined;
	}
	if (fence !== undefined) {
		output.push(spokenCode(body));
	}
	return output.join("\n");
}

export function prepareSpeechText(markdown: string): string {
	return unwrapFences(markdown)
		.replaceAll(/\[\[([^\]\n]+)\]\]/g, "$1")
		.replaceAll(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
		.replaceAll(/`+/g, "")
		.replaceAll(/^[ \t]*(?:>[ \t]*)+/gm, "")
		.replaceAll(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, "")
		.replaceAll(/^[ \t]*(?:#{1,6}|[-*•+]|\d+[.)])[ \t]+/gm, "")
		.replaceAll(/\*\*|__|~~/g, "")
		.replaceAll(/(?<!\w)([*_])([^\n]+?)\1(?!\w)/g, "$2")
		.replaceAll(/https?:\/\/[^\s<>]+/gi, spokenUrl)
		.replaceAll(/\bPocketMux\b/g, "Pocket Mucks")
		.replaceAll(/\bPi\b/g, "Pie")
		.replaceAll(/[ \t]+/g, " ")
		.replaceAll(/ *\n */g, "\n")
		.replaceAll(/\n{3,}/g, "\n\n")
		.trim();
}

function chunkBoundary(window: string): number {
	const paragraph = window.lastIndexOf("\n\n");
	if (paragraph > 0) {
		return paragraph;
	}
	const sentence = [...window.matchAll(/[.!?][”"')]*\s/g)].at(-1);
	if (sentence !== undefined) {
		return sentence.index + sentence[0].length - 1;
	}
	const word = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\n"));
	if (word > 0) {
		return word;
	}
	const limit = window.length - 1;
	return limit > 1 && /[\uD800-\uDBFF]/.test(window.charAt(limit - 1)) ? limit - 1 : limit;
}

export function splitSpeechChunks(text: string, maxChars = 1800): string[] {
	if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
		throw new RangeError("Invalid speech chunk size");
	}
	const chunks: string[] = [];
	let remaining = text.trim();
	while (remaining.length > maxChars) {
		const end = chunkBoundary(remaining.slice(0, maxChars + 1));
		chunks.push(remaining.slice(0, end).trimEnd());
		remaining = remaining.slice(end).trimStart();
	}
	if (remaining !== "") {
		chunks.push(remaining);
	}
	return chunks;
}

type Registry = Pick<ModelRegistry, "getAll" | "getApiKeyAndHeaders">;
type Catalog = ReturnType<Registry["getAll"]>;
type RouteConfig = Pick<TtsConfig, "baseUrl" | "model">;
type Auth = Awaited<ReturnType<Registry["getApiKeyAndHeaders"]>>;
type Route = { url: string; headers: Record<string, string> };
type RouteResult = ({ ok: true } & Route) | { ok: false; error: string };
const NO_CREDENTIALS: RouteResult = {
	ok: false,
	error: "No Google or Cloudflare AI Gateway credentials configured",
};
const GOOGLE = "https://generativelanguage.googleapis.com";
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
			return NO_CREDENTIALS;
		}
	}
	if (url === GOOGLE || url.endsWith("/google-ai-studio")) {
		url += "/v1beta";
	}
	return { ok: true, headers, url: `${url}/models/${encodeURIComponent(model)}:generateContent` };
}

async function gatewayRoute(
	registry: Registry,
	models: Catalog,
	modelId: string,
): Promise<RouteResult> {
	for (const model of models) {
		if (model.provider !== "cloudflare-ai-gateway" || typeof model.baseUrl !== "string") {
			continue;
		}
		const root = GATEWAY.exec(model.baseUrl)?.[0];
		if (root === undefined) {
			continue;
		}
		const route = makeRoute(
			`${root}/google-ai-studio`,
			modelId,
			await registry.getApiKeyAndHeaders(model),
		);
		if (route.ok) {
			return route;
		}
	}
	return NO_CREDENTIALS;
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
): Promise<RouteResult> {
	for (const model of models) {
		const auth = await registry.getApiKeyAndHeaders(model);
		if (!auth.ok) {
			continue;
		}
		const route = makeRoute(config.baseUrl ?? auth.baseUrl ?? model.baseUrl, config.model, auth);
		if (route.ok) {
			return route;
		}
	}
	return NO_CREDENTIALS;
}

export async function resolveGoogleTtsRoute(
	{ modelRegistry }: { modelRegistry: Registry },
	config: RouteConfig,
): Promise<RouteResult> {
	const models = modelRegistry.getAll();
	const google = models
		.filter((model) => model.provider === "google")
		.sort((a, b) => apiPriority(a) - apiPriority(b));
	if (config.baseUrl !== undefined) {
		return googleRoute(modelRegistry, google, config);
	}
	const routed = await googleRoute(modelRegistry, google.filter(usesGateway), config);
	if (routed.ok) {
		return routed;
	}
	const fallback = await gatewayRoute(modelRegistry, models, config.model);
	if (fallback.ok) {
		return fallback;
	}
	const direct = google.filter((model) => !usesGateway(model));
	return googleRoute(modelRegistry, direct, config);
}

function wrapPcm(data: Buffer, rate: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(data.length, 40);
	return Buffer.concat([header, data]);
}

function decodeAudio(part: unknown): Buffer | undefined {
	if (!isRecord(part) || !isRecord(part.inlineData)) {
		return undefined;
	}
	const { data, mimeType } = part.inlineData;
	if (typeof data !== "string" || data === "") {
		return undefined;
	}
	return toWav(
		Buffer.from(data, "base64"),
		typeof mimeType === "string" ? mimeType.toLowerCase() : "",
	);
}

function toWav(audio: Buffer, mime: string): Buffer | undefined {
	if (audio.toString("ascii", 0, 4) === "RIFF" || /^audio\/(?:x-)?wav\b/.test(mime)) {
		return audio;
	}
	if (!/^audio\/(?:l16|pcm)\b/.test(mime)) {
		return undefined;
	}
	return wrapPcm(audio, Number(/\brate\s*=\s*(\d+)/.exec(mime)?.[1] ?? 24000));
}

function responseAudio(body: unknown): Buffer {
	const candidate: unknown =
		isRecord(body) && Array.isArray(body.candidates) ? body.candidates[0] : undefined;
	const parts =
		isRecord(candidate) && isRecord(candidate.content) ? candidate.content.parts : undefined;
	if (Array.isArray(parts)) {
		for (const part of parts) {
			const audio = decodeAudio(part);
			if (audio !== undefined) {
				return audio;
			}
		}
	}
	throw new Error("Google TTS returned no supported audio");
}

async function responseError(response: Response, headers: Route["headers"]): Promise<Error> {
	const status = `Google TTS HTTP ${response.status}`;
	const body: unknown = await response.json().catch(() => undefined);
	if (!isRecord(body) || !isRecord(body.error) || typeof body.error.message !== "string") {
		return new Error(status);
	}
	let message = body.error.message;
	for (const value of Object.values(headers)) {
		const secret = value.replace(/^Bearer\s+/i, "");
		if (secret !== "") {
			message = message.replaceAll(secret, "[redacted]");
		}
	}
	return new Error(`${status}: ${message}`);
}

interface SpeechRequest {
	text: string;
	voice: string;
	style: string;
	route: Route;
	signal: AbortSignal;
	fetchImpl?: typeof fetch;
}
export async function synthesizeSpeech({
	text,
	voice,
	style,
	route,
	signal,
	fetchImpl = fetch,
}: SpeechRequest): Promise<Buffer> {
	const response = await fetchImpl(route.url, {
		method: "POST",
		headers: route.headers,
		signal,
		body: JSON.stringify({
			contents: [{ role: "user", parts: [{ text, speechMetadata: { style } }] }],
			generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice } } },
		}),
	});
	if (!response.ok) {
		throw await responseError(response, route.headers);
	}
	return responseAudio(await response.json());
}

export type Phase = "synthesizing" | "speaking";
export interface Readout {
	ctx: ExtensionContext;
	config: TtsConfig;
	signal: AbortSignal;
	phase: (state: Phase) => void;
}

export async function playSpeech(
	first: string,
	chunks: readonly string[],
	{ ctx, config, signal, phase }: Readout,
): Promise<void> {
	const route = await resolveGoogleTtsRoute(ctx, config);
	signal.throwIfAborted();
	if (!route.ok) {
		throw new Error(route.error);
	}
	const { playWavBuffer } = await import("./tts-player.ts");
	signal.throwIfAborted();
	const synthesize = (text: string): Promise<Buffer> =>
		synthesizeSpeech({ text, voice: config.voice, style: config.style, route, signal });
	let wav = await synthesize(first);
	for (const next of chunks) {
		signal.throwIfAborted();
		phase("speaking");
		const playing = playWavBuffer(wav, config.speed, signal);
		// Observe the prefetch immediately, even if the player fails or is stopped first.
		const pending = synthesize(next).catch((error: unknown) =>
			error instanceof Error ? error : new Error("Synthesis failed"),
		);
		await playing;
		signal.throwIfAborted();
		phase("synthesizing");
		const result = await pending;
		if (result instanceof Error) {
			throw result;
		}
		wav = result;
	}
	signal.throwIfAborted();
	phase("speaking");
	await playWavBuffer(wav, config.speed, signal);
}
