import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import type * as Entities from "entities/decode";
import type { marked, MarkedToken, Token, Tokens } from "marked";
import { errnoCode } from "./errno.ts";
import { isRecord } from "./record.ts";
import { graphemeSegmenter, hasVisibleText, stripAnsi } from "./visible-text.ts";

export const DEFAULT_TTS_VOICE = "Sulafat";
export const DEFAULT_TTS_RATE = 1.25;
export const MIN_TTS_RATE = 0.5;
export const MAX_TTS_RATE = 3;
export const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
export const DEFAULT_TTS_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export interface SpeechConfig {
	voice: string;
	rate: number;
	model: string;
	baseUrl: string;
	style: string;
}

export const DEFAULT_TTS_CONFIG: Readonly<SpeechConfig> = {
	voice: DEFAULT_TTS_VOICE,
	rate: DEFAULT_TTS_RATE,
	model: DEFAULT_TTS_MODEL,
	baseUrl: DEFAULT_TTS_BASE_URL,
	style:
		"Warm, grounded American English. Conversational, clear, and precise at about 155 words per minute. Connect thoughts fluidly with easy breaths. Consistent close-mic studio tone, never salesy or theatrical. Clearly articulate product names, model numbers, and individual letters.",
};

export const PREBUILT_TTS_VOICES = [
	{ name: "Achernar", trait: "Soft", gender: "Female" },
	{ name: "Achird", trait: "Friendly", gender: "Male" },
	{ name: "Algenib", trait: "Gravelly", gender: "Male" },
	{ name: "Algieba", trait: "Smooth", gender: "Male" },
	{ name: "Alnilam", trait: "Firm", gender: "Male" },
	{ name: "Aoede", trait: "Breezy", gender: "Female" },
	{ name: "Autonoe", trait: "Bright", gender: "Female" },
	{ name: "Callirrhoe", trait: "Easy-going", gender: "Female" },
	{ name: "Charon", trait: "Informative", gender: "Male" },
	{ name: "Despina", trait: "Smooth", gender: "Female" },
	{ name: "Enceladus", trait: "Breathy", gender: "Male" },
	{ name: "Erinome", trait: "Clear", gender: "Female" },
	{ name: "Fenrir", trait: "Excitable", gender: "Male" },
	{ name: "Gacrux", trait: "Mature", gender: "Female" },
	{ name: "Iapetus", trait: "Clear", gender: "Male" },
	{ name: "Kore", trait: "Firm", gender: "Female" },
	{ name: "Laomedeia", trait: "Upbeat", gender: "Female" },
	{ name: "Leda", trait: "Youthful", gender: "Female" },
	{ name: "Orus", trait: "Firm", gender: "Male" },
	{ name: "Puck", trait: "Upbeat", gender: "Male" },
	{ name: "Pulcherrima", trait: "Forward", gender: "Female" },
	{ name: "Rasalgethi", trait: "Informative", gender: "Male" },
	{ name: "Sadachbia", trait: "Lively", gender: "Male" },
	{ name: "Sadaltager", trait: "Knowledgeable", gender: "Male" },
	{ name: "Schedar", trait: "Even", gender: "Male" },
	{ name: "Sulafat", trait: "Warm", gender: "Female" },
	{ name: "Umbriel", trait: "Easy-going", gender: "Male" },
	{ name: "Vindemiatrix", trait: "Gentle", gender: "Female" },
	{ name: "Zephyr", trait: "Bright", gender: "Female" },
	{ name: "Zubenelgenubi", trait: "Casual", gender: "Male" },
] as const;

export type PrebuiltTtsVoice = (typeof PREBUILT_TTS_VOICES)[number]["name"];

export function isPrebuiltTtsVoice(input: unknown): input is PrebuiltTtsVoice {
	return PREBUILT_TTS_VOICES.some(({ name }) => name === input);
}

export function resolvePrebuiltTtsVoice(input: string): PrebuiltTtsVoice | undefined {
	const voice = input.trim().toLowerCase();
	return PREBUILT_TTS_VOICES.find(({ name }) => name.toLowerCase() === voice)?.name;
}

export function normalizeTtsRate(input: unknown): number | undefined {
	const value =
		typeof input === "string" ? Number(/^(\d*\.?\d+)x?$/i.exec(input.trim())?.[1]) : input;
	return typeof value === "number" && value >= MIN_TTS_RATE && value <= MAX_TTS_RATE
		? Math.round((value + Number.EPSILON) * 100) / 100
		: undefined;
}

export function formatTtsRate(rate: number): string {
	return `${rate}x`;
}

// Pi reads defaults at startup. Load the synchronous Markdown dependencies only on first use.
const load: {
	(name: "marked"): { marked: typeof marked };
	(name: "entities/decode"): typeof Entities;
} = createRequire(import.meta.url);
let decode: typeof Entities.decodeHTMLStrict | undefined;
function decodeHTMLStrict(value: string): string {
	decode ??= load("entities/decode").decodeHTMLStrict;
	return decode(value);
}

function spokenUrl(url: string): string {
	const punctuation = /[.,!?;:。！？；…]+$/.exec(url)?.[0] ?? "";
	let address = url.slice(0, url.length - punctuation.length);
	let balance = 0;
	for (const char of address) {
		if (char === "(") {
			balance += 1;
		} else if (char === ")") {
			balance -= 1;
		}
	}
	while (address.endsWith(")") && balance < 0) {
		address = address.slice(0, -1);
		balance += 1;
	}
	const normalized = /^www\./i.test(address) ? `https://${address}` : address;
	return URL.canParse(normalized) ? new URL(normalized).hostname + url.slice(address.length) : url;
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
	const lines = text.split(/\r\n?|\n/).filter(hasVisibleText);
	return lines.length > 2 ? "Code block omitted." : text.trim();
}

function spokenInline(token: Token): string {
	if (isToken(token, "link")) {
		const label = token.tokens.map(spokenToken).join("");
		return /^(?:https?:\/\/|www\.)\S+$/i.test(label) ? spokenUrl(label) : label;
	}
	if (isToken(token, "heading", "paragraph", "strong", "em", "del", "text")) {
		return token.tokens?.map(spokenToken).join("") ?? decodeHTMLStrict(token.text);
	}
	if (isToken(token, "codespan", "escape")) {
		return decodeHTMLStrict(token.text);
	}
	if (isToken(token, "image")) {
		return token.tokens.map(spokenToken).join("");
	}
	if (isToken(token, "html")) {
		return /^<br\s*\/?>$/i.test(token.text) ? "\n" : "";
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
	const { marked } = load("marked");
	const text = marked
		.lexer(stripAnsi(markdown), { gfm: true })
		.map(spokenToken)
		.join("\n")
		.replaceAll(/\[\[([^\]\n]+)\]\]/g, "$1")
		.replaceAll(/https?:\/\/[^\s<>]+/gi, spokenUrl)
		.replaceAll(/\bPocketMux\b/g, "Pocket Mucks")
		.replaceAll(/\bPi\b/g, "Pie")
		.replaceAll(/[ \t\u00A0]+/g, " ")
		.replaceAll(/ *\n */g, "\n")
		.replaceAll(/\n{3,}/g, "\n\n")
		.trim();
	return hasVisibleText(text) ? text : "";
}

function graphemeBoundary(text: string, limit: number): number {
	let boundary = 0;
	for (const { index, segment } of graphemeSegmenter.segment(text)) {
		const end = index + segment.length;
		if (end > limit) {
			return boundary > 0 ? boundary : end;
		}
		boundary = end;
	}
	return boundary;
}

function chunkBoundary(text: string, maxChars: number): number {
	const window = text.slice(0, maxChars + 1);
	const paragraph = window.lastIndexOf("\n\n");
	if (paragraph > 0) {
		return paragraph;
	}
	let sentence = 0;
	const limit = window.length - 1;
	for (const match of window.matchAll(/[.!?][”"')]*\s|[。！？；…]+[”"')]*/g)) {
		const end = match.index + match[0].trimEnd().length;
		if (end <= limit) {
			sentence = end;
		}
	}
	if (sentence > 0) {
		return sentence;
	}
	const word = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\n"));
	if (word > 0) {
		return word;
	}
	return graphemeBoundary(text, limit);
}

// Leave ample room for style instructions under gemini-3.8-flash-tts's 8,192
// input tokens for typical prose. Character count is only a token estimate.
const MAX_SPEECH_CHARS = 12_000;

export function splitSpeechChunks(text: string, maxChars = MAX_SPEECH_CHARS): string[] {
	if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
		throw new RangeError("Invalid speech chunk size");
	}
	const chunks: string[] = [];
	// A chunk boundary must not split a terminal sequence into speakable fragments.
	let remaining = stripAnsi(text).trim();
	while (remaining.length > maxChars) {
		const end = chunkBoundary(remaining, maxChars);
		chunks.push(remaining.slice(0, end).trimEnd());
		remaining = remaining.slice(end).trimStart();
	}
	chunks.push(remaining);
	return chunks.filter(hasVisibleText);
}

export interface PcmAudioFormat {
	sampleRate: number;
	channels: number;
}

export interface AudioChunk {
	data: Buffer;
	format: PcmAudioFormat;
}

function isValidPcmFormat(sampleRate: number, channels: number): boolean {
	return (
		Number.isInteger(sampleRate) &&
		Number.isInteger(channels) &&
		sampleRate > 0 &&
		sampleRate <= 0xffffffff &&
		channels > 0 &&
		channels <= 0xffff &&
		channels * 2 <= 0xffff &&
		sampleRate * channels * 2 <= 0xffffffff
	);
}

export function parsePcmAudioFormat(mimeType: string): PcmAudioFormat | undefined {
	if (!/^audio\/(?:l16|pcm)\b/i.test(mimeType)) {
		return undefined;
	}
	const sampleRate = Number(/\brate\s*=\s*(\d+)/i.exec(mimeType)?.[1] ?? 24000);
	const channels = Number(/\bchannels\s*=\s*(\d+)/i.exec(mimeType)?.[1] ?? 1);
	return isValidPcmFormat(sampleRate, channels) ? { sampleRate, channels } : undefined;
}

export function createWavHeader(
	{ sampleRate: rate, channels }: PcmAudioFormat,
	size?: number,
): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.writeUInt32LE(size === undefined ? 0xffffffff : 36 + size, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * channels * 2, 28);
	header.writeUInt16LE(channels * 2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(size ?? 0xffffffff, 40);
	return header;
}

export function buildAtempoFilter(speed: number): string {
	if (!(speed >= MIN_TTS_RATE && speed <= MAX_TTS_RATE)) {
		throw new RangeError("Invalid playback speed");
	}
	// ffmpeg can skip samples above 2x in a single stage.
	return speed > 2 ? `atempo=2,atempo=${speed / 2}` : `atempo=${speed}`;
}

export interface SpeechRoute {
	url: string;
	headers: Record<string, string>;
}

function decodeAudio(part: unknown): AudioChunk | undefined {
	if (!isRecord(part)) {
		return undefined;
	}
	const inlineData = part["inlineData"];
	if (!isRecord(inlineData)) {
		return undefined;
	}
	const { data, mimeType } = inlineData;
	if (typeof data !== "string") {
		return undefined;
	}
	const audio = Buffer.from(data, "base64");
	if (audio.toString("latin1", 0, 4) === "RIFF") {
		return decodeWav(audio);
	}
	const format = typeof mimeType === "string" ? parsePcmAudioFormat(mimeType) : undefined;
	return format !== undefined && audio.length > 0 ? { data: audio, format } : undefined;
}

// RIFF chunks can include metadata and an odd-length chunk has a padding byte.
function decodeWav(wav: Buffer): AudioChunk | undefined {
	if (wav.length < 12 || wav.toString("latin1", 8, 12) !== "WAVE") {
		return undefined;
	}
	let format: PcmAudioFormat | undefined;
	for (let offset = 12; offset + 8 <= wav.length;) {
		const tag = wav.toString("latin1", offset, offset + 4);
		const size = wav.readUInt32LE(offset + 4);
		const start = offset + 8;
		if (tag === "data" && size === 0xffffffff) {
			const data = wav.subarray(start);
			return format !== undefined && data.length > 0 ? { data, format } : undefined;
		}
		if (start + size > wav.length) {
			return undefined;
		}
		const data = wav.subarray(start, start + size);
		if (tag === "fmt ") {
			format = wavFormat(data);
		}
		if (tag === "data" && format !== undefined && data.length > 0) {
			return { data, format };
		}
		offset = start + size + (size % 2);
	}
	return undefined;
}

function wavFormat(fmt: Buffer): PcmAudioFormat | undefined {
	if (fmt.length < 16 || fmt.readUInt16LE(0) !== 1 || fmt.readUInt16LE(14) !== 16) {
		return undefined;
	}
	const channels = fmt.readUInt16LE(2);
	const sampleRate = fmt.readUInt32LE(4);
	return isValidPcmFormat(sampleRate, channels) ? { sampleRate, channels } : undefined;
}

function checkFinish(candidate: unknown): void {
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
	throw serviceError("Google TTS stopped", reason);
}

function* responseAudio(body: unknown): Generator<AudioChunk> {
	if (!isRecord(body)) {
		return;
	}
	const error = body["error"];
	if (isRecord(error)) {
		throw serviceError("Google TTS stream error", error["message"]);
	}
	const rawCandidates = body["candidates"];
	const candidates: unknown[] = Array.isArray(rawCandidates) ? rawCandidates : [];
	for (const candidate of candidates) {
		checkFinish(candidate);
	}
	const candidate = candidates[0];
	const content = isRecord(candidate) ? candidate["content"] : undefined;
	const parts = isRecord(content) ? content["parts"] : undefined;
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

function serviceError(status: string, detail: unknown): Error {
	if (typeof detail !== "string" || detail === "") {
		return new Error(status);
	}
	return new Error(`${status}: ${detail}`);
}

async function responseError(response: Response): Promise<Error> {
	const body: unknown = await response.json().catch(() => undefined);
	const error = isRecord(body) ? body["error"] : undefined;
	const detail = isRecord(error) ? error["message"] : undefined;
	return serviceError(`Google TTS HTTP ${response.status}`, detail);
}

export interface SpeechRequest {
	text: string;
	voice: string;
	style: string;
	route: SpeechRoute;
	signal: AbortSignal;
	fetchImpl?: typeof fetch;
}

const SECRET_HEADER_NAME =
	/authorization|proxy-authorization|cookie|set-cookie|api-key|token|secret|key/i;

// Don't retain a transport error as a cause: its message may itself contain credentials.
function redactedError(error: unknown, headers: SpeechRoute["headers"]): Error {
	let message = error instanceof Error ? error.message : "Google TTS stream failed";
	const causeCode = error instanceof Error ? errnoCode(error.cause) : undefined;
	if (causeCode !== undefined) {
		message = `${message} (${causeCode})`;
	}
	for (const [name, value] of Object.entries(headers)) {
		if (!SECRET_HEADER_NAME.test(name)) {
			continue;
		}
		const secret = value.replace(/^Bearer\s+/i, "");
		if (secret !== "") {
			message = message.replaceAll(secret, "[redacted]");
		}
	}
	return new Error(message);
}

function parseSseJson(data: string): unknown {
	try {
		return JSON.parse(data);
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
		throw new Error(`Google TTS returned malformed SSE JSON: ${error.message}`, {
			cause: error,
		});
	}
}

export async function* streamSpeech(request: SpeechRequest): AsyncGenerator<AudioChunk> {
	try {
		yield* synthesize(request);
	} catch (error) {
		request.signal.throwIfAborted();
		throw redactedError(error, request.route.headers);
	}
}

async function* synthesize({
	text,
	voice,
	style,
	route,
	signal,
	fetchImpl = fetch,
}: SpeechRequest): AsyncGenerator<AudioChunk> {
	signal.throwIfAborted();
	const { EventSourceParserStream } = await import("eventsource-parser/stream");
	signal.throwIfAborted();
	const response = await fetchImpl(route.url, {
		method: "POST",
		headers: route.headers,
		signal,
		body: JSON.stringify({
			contents: [{ role: "user", parts: [{ text, speechMetadata: { style } }] }],
			generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice } } },
		}),
	});
	signal.throwIfAborted();
	if (!response.ok) {
		throw await responseError(response);
	}
	let received = false;
	if (response.body !== null) {
		const events = response.body
			.pipeThrough(new TextDecoderStream(), { signal })
			.pipeThrough(new EventSourceParserStream(), { signal });
		for await (const event of events) {
			const data = event.data.trim();
			if (data === "") {
				continue;
			}
			if (data === "[DONE]") {
				break;
			}
			for (const audio of responseAudio(parseSseJson(data))) {
				signal.throwIfAborted();
				received = true;
				yield audio;
			}
		}
	}
	signal.throwIfAborted();
	if (!received) {
		throw new Error("Google TTS returned no supported audio");
	}
}
