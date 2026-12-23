import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyId } from "@earendil-works/pi-tui";
import { getAgentDir } from "./host.ts";
import { errnoCode, isRecord } from "./stash-state.ts";

export interface TtsConfig {
	voice: string;
	speed: number;
	model: string;
	baseUrl?: string;
	style: string;
	shortcut: KeyId | false;
}

export const DEFAULT_TTS_CONFIG: Readonly<TtsConfig> = {
	voice: "Sulafat",
	speed: 1,
	model: "gemini-3.8-flash-tts",
	style:
		"Warm, grounded American English. Conversational, clear, and precise at about 155 words per minute. Connect thoughts fluidly with easy breaths. Consistent close-mic studio tone, never salesy or theatrical. Clearly articulate product names, model numbers, and individual letters.",
	shortcut: "ctrl+shift+a",
};
export const SPEED_PRESETS = [0.75, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5];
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
];

// Consume modifier prefixes, not split("+"): `+` is itself a valid base key.
function isKeyId(value: string): value is KeyId {
	let key = value;
	const modifiers = new Set(["ctrl", "shift", "alt", "super"]);
	while (key.length > 1 && key.includes("+")) {
		const plus = key.indexOf("+");
		if (!modifiers.delete(key.slice(0, plus))) {
			return false;
		}
		key = key.slice(plus + 1);
	}
	return /^(?:[a-z0-9`=[\]\\;',./!@#$%^&*()_+|~{}:<>?-]|escape|esc|enter|return|tab|space|backspace|delete|insert|clear|home|end|pageUp|pageDown|up|down|left|right|f(?:[1-9]|1[012]))$/.test(
		key,
	);
}

export function parseKeyId(raw: string): KeyId | undefined {
	return isKeyId(raw) ? raw : undefined;
}

export function normalizeVoiceName(input: string): string {
	const voice = input.trim();
	return (
		PREBUILT_TTS_VOICES.find(({ name }) => name.toLowerCase() === voice.toLowerCase())?.name ??
		voice
	);
}

export function parseSpeedValue(input: string): number | undefined {
	const match = /^(\d*\.?\d+)x?$/i.exec(input.trim());
	const value = Number(match?.[1]);
	return value >= 0.5 && value <= 3 ? Math.round((value + Number.EPSILON) * 100) / 100 : undefined;
}

export function formatSpeed(speed: number): string {
	return `${speed}x`;
}

export function ttsConfigFile(agentDir = getAgentDir()): string {
	return join(agentDir, "tts.json");
}

function readFields(agentDir: string): Record<string, unknown> {
	try {
		const data: unknown = JSON.parse(readFileSync(ttsConfigFile(agentDir), "utf8"));
		if (isRecord(data)) {
			return data;
		}
		throw new SyntaxError("Expected an object");
	} catch (error) {
		if (errnoCode(error) === "ENOENT") {
			return {};
		}
		if (error instanceof SyntaxError) {
			throw new Error(
				`Invalid ${ttsConfigFile(agentDir)}. Expected a JSON object. Fix the file and retry.`,
				{ cause: error },
			);
		}
		throw error;
	}
}

function shortcut(value: unknown): KeyId | false | undefined {
	if (value === false) {
		return false;
	}
	return typeof value === "string" ? parseKeyId(value) : undefined;
}

function nonempty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function baseUrl(value: unknown): string | undefined {
	const url = nonempty(value);
	return url !== undefined && /^https?:\/\//i.test(url) && URL.canParse(url) ? url : undefined;
}

function parseFields(raw: Record<string, unknown>): { config: TtsConfig; invalid: string[] } {
	const fields = {
		voice: nonempty(raw.voice),
		style: nonempty(raw.style),
		model: nonempty(raw.model),
		baseUrl: baseUrl(raw.baseUrl),
		speed: typeof raw.speed === "number" ? parseSpeedValue(String(raw.speed)) : undefined,
		shortcut: shortcut(raw.shortcut),
	};
	const invalid = Object.entries(fields)
		.filter(([key, value]) => key in raw && value === undefined)
		.map(([key]) => key);
	const config: TtsConfig = {
		voice: normalizeVoiceName(fields.voice ?? DEFAULT_TTS_CONFIG.voice),
		speed: fields.speed ?? DEFAULT_TTS_CONFIG.speed,
		model: fields.model ?? DEFAULT_TTS_CONFIG.model,
		style: fields.style ?? DEFAULT_TTS_CONFIG.style,
		shortcut: fields.shortcut ?? DEFAULT_TTS_CONFIG.shortcut,
	};
	if (fields.baseUrl !== undefined) {
		config.baseUrl = fields.baseUrl;
	}
	return { config, invalid };
}

export interface TtsSettings {
	config: TtsConfig;
	warning?: string;
	blockedReason?: string;
}

function blocked(config: TtsConfig, reason: string): TtsSettings {
	return { config, warning: `TTS readout blocked: ${reason}`, blockedReason: reason };
}

export function readTtsConfig(agentDir = getAgentDir()): TtsSettings {
	try {
		const { config, invalid } = parseFields(readFields(agentDir));
		if (invalid.includes("baseUrl")) {
			return blocked(
				config,
				"Invalid baseUrl in tts.json. Set an HTTP or HTTPS URL or remove the field.",
			);
		}
		return invalid.length === 0
			? { config }
			: {
					config,
					warning: `Invalid tts.json settings: ${invalid.join(", ")}. Using defaults for these settings.`,
				};
	} catch {
		return blocked(
			{ ...DEFAULT_TTS_CONFIG },
			"Cannot read tts.json. Check file access and JSON object syntax.",
		);
	}
}

export function saveTtsConfig(patch: Partial<TtsConfig>, agentDir = getAgentDir()): void {
	const raw = readFields(agentDir);
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	const path = ttsConfigFile(agentDir);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify({ ...raw, ...patch }, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}
