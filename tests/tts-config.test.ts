import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import {
	DEFAULT_PI_TTS_CONFIG,
	normalizeVoiceName,
	parseKeyId,
	readTtsConfig,
	saveTtsConfig,
	ttsConfigFile,
} from "../extensions/tts-config.ts";
import {
	DEFAULT_TTS_CONFIG,
	DEFAULT_TTS_RATE,
	isPrebuiltTtsVoice,
	PREBUILT_TTS_VOICES,
	resolvePrebuiltTtsVoice,
} from "../extensions/tts-speech.ts";
import { temp } from "./support/tts-harness.test-support.ts";

await test("TTS config defaults, validation and atomic patching preserve other settings", (t) => {
	const dir = temp(t);
	assert.deepEqual(readTtsConfig(dir), { config: DEFAULT_PI_TTS_CONFIG });
	assert.equal(readTtsConfig(dir).config.speed, 1.25);
	assert.equal(DEFAULT_TTS_CONFIG.rate, 1.25);
	assert.equal(DEFAULT_TTS_RATE, 1.25);
	assert.equal(isPrebuiltTtsVoice("Sulafat"), true);
	assert.equal(isPrebuiltTtsVoice("voicekey_ID"), false);
	assert.equal(resolvePrebuiltTtsVoice("  sULafat "), "Sulafat");
	assert.equal(resolvePrebuiltTtsVoice("voicekey_ID"), undefined);
	assert.equal(new Set(PREBUILT_TTS_VOICES.map((item) => item.name)).size, 30);
	assert.equal(normalizeVoiceName("  suLaFat "), "Sulafat");
	assert.equal(normalizeVoiceName(" voicekey_ID "), "voicekey_ID");
	const file = ttsConfigFile(dir);
	for (const raw of [
		"{",
		"null",
		"[]",
		JSON.stringify({
			speed: 10,
			voice: "",
			model: 1,
			style: [],
			shortcut: "cmd+s",
			baseUrl: "bad",
		}),
	]) {
		writeFileSync(file, raw);
		const { config, warning } = readTtsConfig(dir);
		assert.ok(warning !== undefined);
		assert.deepEqual(config, DEFAULT_PI_TTS_CONFIG);
	}
	const original = {
		model: "custom",
		style: "read slowly",
		baseUrl: "https://example.test/v1",
		shortcut: false,
		extra: { nested: 17 },
	};
	writeFileSync(file, JSON.stringify({ ...original, speed: -1 }));
	saveTtsConfig({ voice: "puck" }, dir);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		...original,
		voice: "puck",
		speed: -1,
	});
	saveTtsConfig({ speed: 1.25 }, dir);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		...original,
		voice: "puck",
		speed: 1.25,
	});
	assert.deepEqual(readTtsConfig(dir), {
		config: {
			voice: "Puck",
			model: "custom",
			style: "read slowly",
			baseUrl: original.baseUrl,
			shortcut: false,
			speed: 1.25,
		},
	});
	if (process.platform !== "win32") {
		assert.equal(statSync(file).mode & 0o777, 0o600);
	}
});

await test("TTS config saves create private directories and atomic files", (t) => {
	const dir = temp(t);
	const agentDir = join(dir, "agent");
	const file = ttsConfigFile(agentDir);
	saveTtsConfig({ speed: 1.5 }, agentDir);
	assert.equal(readTtsConfig(agentDir).config.speed, 1.5);
	if (process.platform !== "win32") {
		assert.equal(statSync(agentDir).mode & 0o777, 0o700);
		assert.equal(statSync(file).mode & 0o777, 0o600);
	}
});

await test("Only unreadable configuration or an invalid explicit destination blocks TTS", (t) => {
	const dir = temp(t);
	const file = ttsConfigFile(dir);
	assert.equal(readTtsConfig(dir).blockedReason, undefined);
	for (const raw of [
		'{"baseUrl":',
		"null",
		"[]",
		'{"baseUrl":null}',
		'{"baseUrl":" "}',
		'{"baseUrl":"not a URL"}',
	]) {
		writeFileSync(file, raw);
		const reason = readTtsConfig(dir).blockedReason ?? "";
		assert.match(reason, /tts\.json/);
		assert.ok(reason.includes(file), `blocked reason must include ${file}: ${reason}`);
	}
	writeFileSync(file, '{"baseUrl":"https://custom.example","speed":10}');
	const settings = readTtsConfig(dir);
	assert.equal(settings.blockedReason, undefined);
	assert.match(settings.warning ?? "", /speed/);
	rmSync(file);
	mkdirSync(file);
	const directoryReason = readTtsConfig(dir).blockedReason ?? "";
	assert.match(directoryReason, /tts\.json/);
	assert.ok(directoryReason.includes(file));
});

await test("Pi shortcut grammar includes punctuation, aliases and distinct modifiers in any order", () => {
	for (const key of [
		"ctrl+shift+a",
		"super+alt+ctrl+shift+pageDown",
		"esc",
		"return",
		"f12",
		"+",
		"ctrl++",
		"alt+\\",
		"shift+]",
		"!",
		"-",
		"0",
	]) {
		assert.equal(parseKeyId(key), key);
	}
	for (const key of [
		"",
		" ",
		"A",
		"ctrl+",
		"ctrl+ctrl+a",
		"a+shift",
		"super+f13",
		"cmd+p",
		"ctrl+ab",
		"ctrl+++",
		" ctrl+a",
		"pageup",
		'"',
	]) {
		assert.equal(parseKeyId(key), undefined);
	}
});

await test("TTS config retries transient reads and observes EACCES to ENOENT recovery", (t) => {
	const originalReadFileSync = fs.readFileSync;
	const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "readFileSync");
	assert.ok(originalDescriptor);
	const watched = new Set<string>();
	let mode: "EMFILE" | "EACCES" | "ENOENT" | "ok" = "ok";
	Object.defineProperty(fs, "readFileSync", {
		configurable: true,
		enumerable: originalDescriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			if (typeof path === "string" && watched.has(path) && mode !== "ok") {
				throw Object.assign(new Error(mode), { code: mode });
			}
			const result: unknown = Reflect.apply(originalReadFileSync, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	t.after(() => {
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
	});
	const emfileDir = temp(t);
	const emfilePath = ttsConfigFile(emfileDir);
	writeFileSync(emfilePath, JSON.stringify({ speed: 1.5 }));
	watched.add(emfilePath);
	mode = "EMFILE";
	const emfileReason = readTtsConfig(emfileDir).blockedReason ?? "";
	assert.match(emfileReason, /tts\.json/);
	assert.ok(emfileReason.includes(emfilePath) && emfileReason.includes("EMFILE"));
	mode = "ok";
	const recovered = readTtsConfig(emfileDir);
	assert.equal(recovered.blockedReason, undefined);
	assert.equal(recovered.config.speed, 1.5);
	const eaccesDir = temp(t);
	const eaccesPath = ttsConfigFile(eaccesDir);
	writeFileSync(eaccesPath, JSON.stringify({ speed: 2 }));
	watched.add(eaccesPath);
	mode = "EACCES";
	const eaccesReason = readTtsConfig(eaccesDir).blockedReason ?? "";
	assert.match(eaccesReason, /tts\.json/);
	assert.ok(eaccesReason.includes(eaccesPath) && eaccesReason.includes("EACCES"));
	mode = "ENOENT";
	const missing = readTtsConfig(eaccesDir);
	assert.equal(missing.blockedReason, undefined);
	assert.equal(missing.config.speed, DEFAULT_PI_TTS_CONFIG.speed);
});

await test("TTS config reports stat access failures instead of cached missing defaults", (t) => {
	const dir = temp(t);
	const file = ttsConfigFile(dir);
	assert.equal(readTtsConfig(dir).blockedReason, undefined, "missing tts.json caches defaults");
	const originalStatSync = fs.statSync;
	const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "statSync");
	assert.ok(originalDescriptor);
	let failStat = true;
	Object.defineProperty(fs, "statSync", {
		configurable: true,
		enumerable: originalDescriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			if (failStat && path === file) {
				throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
			}
			const result: unknown = Reflect.apply(originalStatSync, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	t.after(() => {
		Object.defineProperty(fs, "statSync", originalDescriptor);
		syncBuiltinESMExports();
	});
	const statReason = readTtsConfig(dir).blockedReason ?? "";
	assert.match(statReason, /tts\.json/, "stat EACCES must not hit the cached missing defaults");
	assert.ok(statReason.includes(file) && statReason.includes("EACCES"));
	failStat = false;
	assert.equal(readTtsConfig(dir).blockedReason, undefined, "stat recovery returns defaults");
});

await test("TTS config cache retains entries across more than 64 paths without arbitrary eviction", (t) => {
	const root = temp(t);
	const dirs = Array.from({ length: 70 }, (_, index) => {
		const dir = join(root, `agent-${String(index)}`);
		mkdirSync(dir);
		writeFileSync(ttsConfigFile(dir), JSON.stringify({ speed: 1.5 }));
		return dir;
	});
	for (const dir of dirs) {
		assert.equal(readTtsConfig(dir).config.speed, 1.5);
	}
	const firstDir = dirs[0];
	assert.ok(firstDir !== undefined);
	const firstFile = ttsConfigFile(firstDir);
	const originalReadFileSync = fs.readFileSync;
	const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "readFileSync");
	assert.ok(originalDescriptor);
	let firstReads = 0;
	Object.defineProperty(fs, "readFileSync", {
		configurable: true,
		enumerable: originalDescriptor.enumerable ?? true,
		writable: true,
		value: (path: unknown, ...args: unknown[]): unknown => {
			if (path === firstFile) {
				firstReads += 1;
			}
			const result: unknown = Reflect.apply(originalReadFileSync, fs, [path, ...args]);
			return result;
		},
	});
	syncBuiltinESMExports();
	t.after(() => {
		Object.defineProperty(fs, "readFileSync", originalDescriptor);
		syncBuiltinESMExports();
	});
	assert.equal(readTtsConfig(firstDir).config.speed, 1.5);
	assert.equal(firstReads, 0, "oldest cached config path should remain cached without eviction");
});
