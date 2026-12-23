import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { marked, type MarkedToken, type Token, type Tokens } from "marked";
import { isRecord } from "./stash-state.ts";
import type { TtsConfig } from "./tts-config.ts";
import type { AudioChunk } from "./tts-player.ts";

function spokenUrl(url: string): string {
	const address = url.replace(/[.,!?;:)]+$/, "");
	return URL.canParse(address) ? new URL(address).hostname + url.slice(address.length) : url;
}

const entities: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

function decodeEntities(text: string): string {
	return text.replaceAll(
		/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi,
		(source, name: string) => {
			const key = name.toLowerCase();
			if (!key.startsWith("#")) {
				return entities[key] ?? source;
			}
			const point = key.startsWith("#x") ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
			return point <= 0x10ffff ? String.fromCodePoint(point) : source;
		},
	);
}

// Token also permits arbitrary extension tokens. We only use the stock GFM lexer.
function isToken<K extends MarkedToken["type"]>(
	token: Token,
	...types: K[]
): token is Extract<MarkedToken, { type: K }> {
	return types.some((type) => token.type === type);
}

function spokenRow(row: Tokens.TableCell[]): string {
	return row.map((cell) => cell.tokens.map(spokenToken).join("")).join(", ");
}

function spokenCode(text: string): string {
	const lines = text.split(/\r\n?|\n/).filter((line) => line.trim() !== "");
	return lines.length > 2 ? "Code block omitted." : text.trim();
}

function spokenInline(token: Token): string {
	if (isToken(token, "link")) {
		const label = token.tokens.map(spokenToken).join("");
		return /^https?:\/\//i.test(label) ? spokenUrl(label) : label;
	}
	if (isToken(token, "heading", "paragraph", "strong", "em", "del", "text")) {
		return token.tokens?.map(spokenToken).join("") ?? decodeEntities(token.text);
	}
	if (isToken(token, "codespan", "escape", "image")) {
		return decodeEntities(token.text);
	}
	return token.type === "br" ? "\n" : "";
}

function spokenToken(token: Token): string {
	if (isToken(token, "code")) {
		return spokenCode(token.text);
	}
	if (isToken(token, "table")) {
		return [token.header, ...token.rows].map(spokenRow).join("\n");
	}
	if (isToken(token, "list")) {
		return token.items.map(spokenToken).join("\n");
	}
	if (isToken(token, "list_item", "blockquote")) {
		return token.tokens.map(spokenToken).join("\n");
	}
	return spokenInline(token);
}

export function prepareSpeechText(markdown: string): string {
	return marked
		.lexer(markdown, { gfm: true })
		.map(spokenToken)
		.join("\n")
		.replaceAll(/\[\[([^\]\n]+)\]\]/g, "$1")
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

// Leave ample room for style instructions under gemini-3.8-flash-tts's 8,192
// input tokens for typical prose. Character count is only a token estimate.
const MAX_SPEECH_CHARS = 12_000;

export function splitSpeechChunks(text: string, maxChars = MAX_SPEECH_CHARS): string[] {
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

async function* sseLines(body: ReadableStream<string>): AsyncGenerator<string> {
	let tail = "";
	for await (const text of body) {
		const lines = (tail + text).split(/\r?\n/);
		tail = lines.pop() ?? "";
		yield* lines;
	}
	yield tail;
	// Dispatch an unterminated final event as well.
	yield "";
}

async function* sseEvents(body: ReadableStream<string>): AsyncGenerator {
	const data: string[] = [];
	for await (const line of sseLines(body)) {
		if (line.startsWith("data:")) {
			data.push(line.slice(5).trimStart());
		}
		if (line !== "") {
			continue;
		}
		const event = data.join("\n").trim();
		data.length = 0;
		if (event === "[DONE]") {
			return;
		}
		if (event !== "") {
			yield JSON.parse(event);
		}
	}
}

function decodeAudio(part: unknown): AudioChunk | undefined {
	if (!isRecord(part) || !isRecord(part.inlineData)) {
		return undefined;
	}
	const { data, mimeType } = part.inlineData;
	if (typeof data !== "string") {
		return undefined;
	}
	const audio = Buffer.from(data, "base64");
	return audio.toString("ascii", 0, 4) === "RIFF" ? decodeWav(audio) : decodePcm(audio, mimeType);
}

function decodePcm(audio: Buffer, mimeType: unknown): AudioChunk | undefined {
	if (
		audio.length === 0 ||
		typeof mimeType !== "string" ||
		!/^audio\/(?:l16|pcm)\b/i.test(mimeType)
	) {
		return undefined;
	}
	return {
		data: audio,
		rate: Number(/\brate\s*=\s*(\d+)/i.exec(mimeType)?.[1] ?? 24000),
		channels: Number(/\bchannels\s*=\s*(\d+)/i.exec(mimeType)?.[1] ?? 1),
		format: "pcm",
	};
}

function decodeWav(data: Buffer): AudioChunk | undefined {
	if (
		data.length <= 44 ||
		data.toString("ascii", 8, 16) !== "WAVEfmt " ||
		data.readUInt16LE(20) !== 1 ||
		data.readUInt16LE(34) !== 16 ||
		data.toString("ascii", 36, 40) !== "data"
	) {
		return undefined;
	}
	return { data, rate: data.readUInt32LE(24), channels: data.readUInt16LE(22), format: "wav" };
}

function checkFinish(candidate: unknown, headers: Route["headers"]): void {
	if (!isRecord(candidate)) {
		return;
	}
	const { finishReason, finishMessage } = candidate;
	if (
		typeof finishReason !== "string" ||
		finishReason === "STOP" ||
		finishReason === "FINISH_REASON_UNSPECIFIED"
	) {
		return;
	}
	const reason =
		typeof finishMessage === "string" ? `${finishReason}: ${finishMessage}` : finishReason;
	throw serviceError("Google TTS stopped", reason, headers);
}

function* responseAudio(body: unknown, headers: Route["headers"]): Generator<AudioChunk> {
	if (!isRecord(body)) {
		return;
	}
	if (isRecord(body.error)) {
		throw serviceError("Google TTS stream error", body.error.message, headers);
	}
	const candidates: unknown[] = Array.isArray(body.candidates) ? body.candidates : [];
	for (const candidate of candidates) {
		checkFinish(candidate, headers);
	}
	const candidate = candidates[0];
	const parts =
		isRecord(candidate) && isRecord(candidate.content) ? candidate.content.parts : undefined;
	if (!Array.isArray(parts)) {
		return;
	}
	for (const part of parts) {
		const audio = decodeAudio(part);
		if (audio !== undefined) {
			yield audio;
		}
	}
}

function serviceError(status: string, detail: unknown, headers: Route["headers"]): Error {
	if (typeof detail !== "string" || detail === "") {
		return new Error(status);
	}
	let message = detail;
	for (const value of Object.values(headers)) {
		const secret = value.replace(/^Bearer\s+/i, "");
		if (secret !== "") {
			message = message.replaceAll(secret, "[redacted]");
		}
	}
	return new Error(`${status}: ${message}`);
}

async function responseError(response: Response, headers: Route["headers"]): Promise<Error> {
	const body: unknown = await response.json().catch(() => undefined);
	const detail = isRecord(body) && isRecord(body.error) ? body.error.message : undefined;
	return serviceError(`Google TTS HTTP ${response.status}`, detail, headers);
}

interface SpeechRequest {
	text: string;
	voice: string;
	style: string;
	route: Route;
	signal: AbortSignal;
	fetchImpl?: typeof fetch;
}
export async function* streamSpeech({
	text,
	voice,
	style,
	route,
	signal,
	fetchImpl = fetch,
}: SpeechRequest): AsyncGenerator<AudioChunk> {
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
	let received = false;
	if (response.body !== null) {
		const body = response.body.pipeThrough(new TextDecoderStream(), { signal });
		for await (const event of sseEvents(body)) {
			for (const audio of responseAudio(event, route.headers)) {
				signal.throwIfAborted();
				received = true;
				yield audio;
			}
		}
	}
	if (!received) {
		throw new Error("Google TTS returned no supported audio");
	}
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
	const route = await resolveGoogleTtsRoute(ctx, config);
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
