import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyId } from "@earendil-works/pi-tui";
import { getAgentDir } from "./host.ts";
import { errnoCode, isRecord } from "./stash-state.ts";
import {
	invalidateStateFileCache,
	readStateFileCached,
	type StateFileCache,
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
		speed: typeof raw.speed === "number" ? normalizeTtsRate(raw.speed) : undefined,
		shortcut: shortcut(raw.shortcut),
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

export function readTtsConfig(agentDir = getAgentDir()): TtsSettings {
	const path = ttsConfigFile(agentDir);
	return readStateFileCached(ttsConfigCache, path, () => {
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
				{ ...DEFAULT_PI_TTS_CONFIG },
				"Cannot read tts.json. Check file access and JSON object syntax.",
			);
		}
	});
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
		invalidateStateFileCache(ttsConfigCache, path);
	} finally {
		rmSync(temp, { force: true });
	}
}
