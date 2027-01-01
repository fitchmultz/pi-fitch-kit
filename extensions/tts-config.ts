import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyId } from "@earendil-works/pi-tui";
import { errnoCode } from "./errno.ts";
import { getAgentDir } from "./host.ts";
import { isRecord } from "./record.ts";
import {
	invalidateStateFileCache,
	readStateFileCached,
	type StateFileCache,
	withStateFileLock,
	writeStateFileAtomic,
} from "./state-file.ts";
import { DEFAULT_TTS_CONFIG, normalizeTtsRate, resolvePrebuiltTtsVoice } from "./tts-core.ts";

export interface TtsConfig {
	voice: string;
	speed: number;
	model: string;
	baseUrl?: string;
	style: string;
	shortcut: KeyId | false;
}

// An absent baseUrl lets Pi route through its configured gateway.
export const DEFAULT_PI_TTS_CONFIG: Readonly<TtsConfig> = {
	voice: DEFAULT_TTS_CONFIG.voice,
	speed: DEFAULT_TTS_CONFIG.rate,
	model: DEFAULT_TTS_CONFIG.model,
	style: DEFAULT_TTS_CONFIG.style,
	shortcut: "ctrl+shift+a",
};
export const SPEED_PRESETS = [0.75, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5];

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
	return resolvePrebuiltTtsVoice(input) ?? input.trim();
}

export function ttsConfigFile(agentDir = getAgentDir()): string {
	return join(agentDir, "tts.json");
}

function parseTtsJson(raw: string | undefined, path: string): Record<string, unknown> {
	if (raw === undefined) {
		return {};
	}
	try {
		const data: unknown = JSON.parse(raw);
		if (isRecord(data)) {
			return data;
		}
		throw new SyntaxError("Expected an object");
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new Error(`Invalid ${path}. Expected a JSON object. Fix the file and retry.`, {
				cause: error,
			});
		}
		throw error;
	}
}

function readFieldsFromPath(path: string): Record<string, unknown> {
	try {
		return parseTtsJson(readFileSync(path, "utf8"), path);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") {
			return {};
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
	const rawSpeed = raw["speed"];
	const fields = {
		voice: nonempty(raw["voice"]),
		style: nonempty(raw["style"]),
		model: nonempty(raw["model"]),
		baseUrl: baseUrl(raw["baseUrl"]),
		speed: typeof rawSpeed === "number" ? normalizeTtsRate(rawSpeed) : undefined,
		shortcut: shortcut(raw["shortcut"]),
	};
	const invalid = Object.entries(fields)
		.filter(([key, value]) => key in raw && value === undefined)
		.map(([key]) => key);
	const config: TtsConfig = {
		voice: normalizeVoiceName(fields.voice ?? DEFAULT_TTS_CONFIG.voice),
		speed: fields.speed ?? DEFAULT_TTS_CONFIG.rate,
		model: fields.model ?? DEFAULT_TTS_CONFIG.model,
		style: fields.style ?? DEFAULT_TTS_CONFIG.style,
		shortcut: fields.shortcut ?? DEFAULT_PI_TTS_CONFIG.shortcut,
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

const ttsConfigCache: StateFileCache<TtsSettings> = new Map();

function readCachedTtsSettings(path: string): TtsSettings {
	return readStateFileCached(ttsConfigCache, path, (raw) => {
		const { config, invalid } = parseFields(parseTtsJson(raw, path));
		if (invalid.includes("baseUrl")) {
			return blocked(
				config,
				`Invalid baseUrl in ${path}. Set an HTTP or HTTPS URL or remove the field.`,
			);
		}
		return invalid.length === 0
			? { config }
			: {
					config,
					warning: `Invalid tts.json settings: ${invalid.join(", ")}. Using defaults for these settings.`,
				};
	});
}

function formatReadError(path: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const code = errnoCode(error);
	const suffix = code !== undefined && !message.includes(code) ? ` (${code})` : "";
	return message.includes(path)
		? `${message}${suffix}`
		: `Cannot read ${path}: ${message}${suffix}`;
}

export type SavedTtsConfigResult = { ok: true; config: TtsConfig } | { ok: false; error: string };

export function readSavedTtsConfig(agentDir = getAgentDir()): SavedTtsConfigResult {
	const path = ttsConfigFile(agentDir);
	try {
		return { ok: true, config: readCachedTtsSettings(path).config };
	} catch (error) {
		return { ok: false, error: formatReadError(path, error) };
	}
}

export function readTtsConfig(agentDir = getAgentDir()): TtsSettings {
	const path = ttsConfigFile(agentDir);
	try {
		return readCachedTtsSettings(path);
	} catch (error) {
		return blocked({ ...DEFAULT_PI_TTS_CONFIG }, formatReadError(path, error));
	}
}

export async function saveTtsConfig(
	patch: Partial<TtsConfig>,
	agentDir = getAgentDir(),
	signal?: AbortSignal,
): Promise<void> {
	const path = ttsConfigFile(agentDir);
	await withStateFileLock(
		path,
		() => {
			const raw = readFieldsFromPath(path);
			writeStateFileAtomic(path, `${JSON.stringify({ ...raw, ...patch }, null, 2)}\n`);
			invalidateStateFileCache(ttsConfigCache, path);
		},
		signal,
	);
}
