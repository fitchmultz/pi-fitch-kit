import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import tts from "../extensions/tts.ts";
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
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./support/test-harness.test-support.ts";
import { interceptFsSync, replaceEnv, temp } from "./support/tts-harness.test-support.ts";

await test("TTS config defaults, voices, invalid fallback and private atomic patching", async (t) => {
	const dir = temp(t);
	assert.deepEqual(readTtsConfig(dir), { config: DEFAULT_PI_TTS_CONFIG });
	assert.equal(readTtsConfig(dir).config.speed, 1.25);
	assert.equal(DEFAULT_TTS_CONFIG.rate, 1.25);
	assert.equal(DEFAULT_TTS_RATE, 1.25);
	assert.equal(new Set(PREBUILT_TTS_VOICES.map((item) => item.name)).size, 30);
	assert.equal(isPrebuiltTtsVoice("Sulafat"), true);
	assert.equal(isPrebuiltTtsVoice("voicekey_ID"), false);
	assert.equal(resolvePrebuiltTtsVoice("  sULafat "), "Sulafat");
	assert.equal(resolvePrebuiltTtsVoice("voicekey_ID"), undefined);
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
	await saveTtsConfig({ voice: "puck" }, dir);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		...original,
		voice: "puck",
		speed: -1,
	});
	await saveTtsConfig({ speed: 1.25 }, dir);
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

	const nestedDir = join(dir, "agent");
	const nestedFile = ttsConfigFile(nestedDir);
	await saveTtsConfig({ speed: 1.5 }, nestedDir);
	assert.equal(readTtsConfig(nestedDir).config.speed, 1.5);
	if (process.platform !== "win32") {
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(statSync(nestedDir).mode & 0o777, 0o700);
		assert.equal(statSync(nestedFile).mode & 0o777, 0o600);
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

await test("Concurrent saves in one process preserve independent fields", async (t) => {
	const dir = temp(t);
	const patches = [
		{ voice: "Puck" },
		{ speed: 1.75 },
		{ shortcut: false as const },
		{ style: "custom" },
		{ model: "custom-model" },
	];
	await Promise.all(patches.map((patch) => saveTtsConfig(patch, dir)));
	assert.deepEqual(
		JSON.parse(readFileSync(ttsConfigFile(dir), "utf8")),
		Object.assign({}, ...patches),
	);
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
		assert.equal(parseKeyId(key), key, key);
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
		assert.equal(parseKeyId(key), undefined, key);
	}
});

await test("TTS config cache handles transient fs errors, stat failures and external edits", async (t) => {
	await t.test("retries transient EMFILE and observes EACCES to ENOENT recovery", (st) => {
		const watched = new Set<string>();
		let mode: "EMFILE" | "EACCES" | "ENOENT" | "ok" = "ok";
		interceptFsSync(st, "readFileSync", (path) => {
			if (typeof path === "string" && watched.has(path) && mode !== "ok") {
				throw Object.assign(new Error(mode), { code: mode });
			}
		});
		const emfileDir = temp(st);
		const emfilePath = ttsConfigFile(emfileDir);
		writeFileSync(emfilePath, JSON.stringify({ speed: 1.5 }));
		watched.add(emfilePath);
		mode = "EMFILE";
		const emfileReason = readTtsConfig(emfileDir).blockedReason ?? "";
		assert.ok(emfileReason.includes(emfilePath) && emfileReason.includes("EMFILE"));
		mode = "ok";
		const recovered = readTtsConfig(emfileDir);
		assert.equal(recovered.blockedReason, undefined);
		assert.equal(recovered.config.speed, 1.5);

		const eaccesDir = temp(st);
		const eaccesPath = ttsConfigFile(eaccesDir);
		writeFileSync(eaccesPath, JSON.stringify({ speed: 2 }));
		watched.add(eaccesPath);
		mode = "EACCES";
		const eaccesReason = readTtsConfig(eaccesDir).blockedReason ?? "";
		assert.ok(eaccesReason.includes(eaccesPath) && eaccesReason.includes("EACCES"));
		mode = "ENOENT";
		const missing = readTtsConfig(eaccesDir);
		assert.equal(missing.blockedReason, undefined);
		assert.equal(missing.config.speed, DEFAULT_PI_TTS_CONFIG.speed);
	});

	await t.test("reports stat access failures instead of cached missing defaults", (st) => {
		const dir = temp(st);
		const file = ttsConfigFile(dir);
		assert.equal(readTtsConfig(dir).blockedReason, undefined);
		let failStat = true;
		interceptFsSync(st, "statSync", (path) => {
			if (failStat && path === file) {
				throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
			}
		});
		const statReason = readTtsConfig(dir).blockedReason ?? "";
		assert.ok(statReason.includes(file) && statReason.includes("EACCES"));
		failStat = false;
		assert.equal(readTtsConfig(dir).blockedReason, undefined);
	});

	await t.test(
		"shares one read across factory and session_start and reloads external edits",
		async (st) => {
			const dir = temp(st);
			const watchedPath = ttsConfigFile(dir);
			let readCount = 0;
			const configReads = (): number => readCount;
			interceptFsSync(st, "readFileSync", (path) => {
				if (path === watchedPath) {
					readCount += 1;
				}
			});
			replaceEnv(st, "TMUX", "");
			replaceEnv(st, "PI_CODING_AGENT_DIR", dir);
			writeFileSync(watchedPath, JSON.stringify({ speed: 1.5 }));
			const loaded = await loadFactory(dir, tts);
			const extension = soleExtension(loaded);
			const command = commandFor(extension.commands, "tts");
			const manager = SessionManager.inMemory(dir);
			const base = await offlineToolContext(dir, "fixture", manager);
			const notices: string[] = [];
			const ctx: ExtensionContext = {
				...base,
				mode: "rpc",
				hasUI: true,
				ui: { ...base.ui, notify: (message) => notices.push(message) },
			};
			const handlers = drivenHandlers(extension);
			await handlerFor(handlers, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			assert.equal(configReads(), 1, "factory and session_start share one tts.json read");
			writeFileSync(watchedPath, JSON.stringify({ speed: 2 }));
			await command.handler("status", ctx);
			assert.equal(configReads(), 2, "external tts.json edit reloads once");
			assert.match(notices.at(-1) ?? "", /2x/);
			await command.handler("status", ctx);
			assert.equal(configReads(), 2, "unchanged tts.json stays cached");
			await command.handler("speed 1.75", ctx);
			const afterSave = configReads();
			await command.handler("status", ctx);
			assert.equal(configReads(), afterSave + 1, "saved tts.json reloads once");
			assert.match(notices.at(-1) ?? "", /1\.75x/);
		},
	);
});
