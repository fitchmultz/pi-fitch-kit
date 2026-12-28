// Generated from extensions/tts-core.ts by `npm run types:tts`.
import type { Buffer } from "node:buffer";
export declare const DEFAULT_TTS_VOICE = "Sulafat";
export declare const DEFAULT_TTS_RATE = 1.25;
export declare const MIN_TTS_RATE = 0.5;
export declare const MAX_TTS_RATE = 3;
export declare const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
export declare const DEFAULT_TTS_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export interface SpeechConfig {
	voice: string;
	rate: number;
	model: string;
	baseUrl: string;
	style: string;
}
export declare const DEFAULT_TTS_CONFIG: Readonly<SpeechConfig>;
export declare const PREBUILT_TTS_VOICES: readonly [
	{
		readonly name: "Achernar";
		readonly trait: "Soft";
		readonly gender: "Female";
	},
	{
		readonly name: "Achird";
		readonly trait: "Friendly";
		readonly gender: "Male";
	},
	{
		readonly name: "Algenib";
		readonly trait: "Gravelly";
		readonly gender: "Male";
	},
	{
		readonly name: "Algieba";
		readonly trait: "Smooth";
		readonly gender: "Male";
	},
	{
		readonly name: "Alnilam";
		readonly trait: "Firm";
		readonly gender: "Male";
	},
	{
		readonly name: "Aoede";
		readonly trait: "Breezy";
		readonly gender: "Female";
	},
	{
		readonly name: "Autonoe";
		readonly trait: "Bright";
		readonly gender: "Female";
	},
	{
		readonly name: "Callirrhoe";
		readonly trait: "Easy-going";
		readonly gender: "Female";
	},
	{
		readonly name: "Charon";
		readonly trait: "Informative";
		readonly gender: "Male";
	},
	{
		readonly name: "Despina";
		readonly trait: "Smooth";
		readonly gender: "Female";
	},
	{
		readonly name: "Enceladus";
		readonly trait: "Breathy";
		readonly gender: "Male";
	},
	{
		readonly name: "Erinome";
		readonly trait: "Clear";
		readonly gender: "Female";
	},
	{
		readonly name: "Fenrir";
		readonly trait: "Excitable";
		readonly gender: "Male";
	},
	{
		readonly name: "Gacrux";
		readonly trait: "Mature";
		readonly gender: "Female";
	},
	{
		readonly name: "Iapetus";
		readonly trait: "Clear";
		readonly gender: "Male";
	},
	{
		readonly name: "Kore";
		readonly trait: "Firm";
		readonly gender: "Female";
	},
	{
		readonly name: "Laomedeia";
		readonly trait: "Upbeat";
		readonly gender: "Female";
	},
	{
		readonly name: "Leda";
		readonly trait: "Youthful";
		readonly gender: "Female";
	},
	{
		readonly name: "Orus";
		readonly trait: "Firm";
		readonly gender: "Male";
	},
	{
		readonly name: "Puck";
		readonly trait: "Upbeat";
		readonly gender: "Male";
	},
	{
		readonly name: "Pulcherrima";
		readonly trait: "Forward";
		readonly gender: "Female";
	},
	{
		readonly name: "Rasalgethi";
		readonly trait: "Informative";
		readonly gender: "Male";
	},
	{
		readonly name: "Sadachbia";
		readonly trait: "Lively";
		readonly gender: "Male";
	},
	{
		readonly name: "Sadaltager";
		readonly trait: "Knowledgeable";
		readonly gender: "Male";
	},
	{
		readonly name: "Schedar";
		readonly trait: "Even";
		readonly gender: "Male";
	},
	{
		readonly name: "Sulafat";
		readonly trait: "Warm";
		readonly gender: "Female";
	},
	{
		readonly name: "Umbriel";
		readonly trait: "Easy-going";
		readonly gender: "Male";
	},
	{
		readonly name: "Vindemiatrix";
		readonly trait: "Gentle";
		readonly gender: "Female";
	},
	{
		readonly name: "Zephyr";
		readonly trait: "Bright";
		readonly gender: "Female";
	},
	{
		readonly name: "Zubenelgenubi";
		readonly trait: "Casual";
		readonly gender: "Male";
	},
];
export type PrebuiltTtsVoice = (typeof PREBUILT_TTS_VOICES)[number]["name"];
export declare function isPrebuiltTtsVoice(input: unknown): input is PrebuiltTtsVoice;
export declare function resolvePrebuiltTtsVoice(input: string): PrebuiltTtsVoice | undefined;
export declare function normalizeTtsRate(input: unknown): number | undefined;
export declare function formatTtsRate(rate: number): string;
export declare function prepareSpeechText(markdown: string): string;
export declare function splitSpeechChunks(text: string, maxChars?: number): string[];
export interface PcmAudioFormat {
	sampleRate: number;
	channels: number;
}
export interface AudioChunk {
	data: Buffer;
	format: PcmAudioFormat;
}
export declare function parsePcmAudioFormat(mimeType: string): PcmAudioFormat | undefined;
export declare function createWavHeader(
	{ sampleRate: rate, channels }: PcmAudioFormat,
	size?: number,
): Buffer;
export declare function buildAtempoFilter(speed: number): string;
export interface SpeechRoute {
	url: string;
	headers: Record<string, string>;
}
export interface SpeechRequest {
	text: string;
	voice: string;
	style: string;
	route: SpeechRoute;
	signal: AbortSignal;
	fetchImpl?: typeof fetch;
}
export declare function streamSpeech(request: SpeechRequest): AsyncGenerator<AudioChunk>;
