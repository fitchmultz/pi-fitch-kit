import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	initTheme,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	stripTerminalSequences,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import tts from "../extensions/tts.ts";
import {
	DEFAULT_PI_TTS_CONFIG,
	normalizeVoiceName,
	parseKeyId,
	readTtsConfig,
	saveTtsConfig,
	ttsConfigFile,
} from "../extensions/tts-config.ts";
import { planPlayback, planStreamPlayback, playWavBuffer } from "../extensions/tts-player.ts";
import { type PocketMuxIO, pocketMuxTarget, pocketMuxTty } from "../extensions/tts-pocketmux.ts";
import {
	buildAtempoFilter,
	createWavHeader,
	DEFAULT_TTS_CONFIG,
	DEFAULT_TTS_RATE,
	formatTtsRate,
	isPrebuiltTtsVoice,
	normalizeTtsRate,
	parsePcmAudioFormat,
	playSpeech,
	PREBUILT_TTS_VOICES,
	resolvePrebuiltTtsVoice,
	prepareSpeechText,
	resolveGoogleTtsRoute,
	splitSpeechChunks,
	streamSpeech,
} from "../extensions/tts-speech.ts";
import { graphemeSegmenter, hasVisibleText, stripAnsi } from "../extensions/visible-text.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	invisibleReplies,
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./test-harness.ts";

function temp(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "kit-tts-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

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

await test("TTS rates round after bounds checking, without unnecessary zeros", () => {
	assert.equal(normalizeTtsRate(1.249), 1.25);
	assert.equal(normalizeTtsRate(Number.NaN), undefined);
	for (const input of ["1.25", "1.25x", " 1.249X "]) {
		assert.equal(normalizeTtsRate(input), 1.25);
	}
	for (const input of ["", "3.001", "0.499", "1x2", "1e0", "NaN", "Infinity", "1.2.3"]) {
		assert.equal(normalizeTtsRate(input), undefined);
	}
	assert.equal(normalizeTtsRate(".5"), 0.5);
	assert.equal(normalizeTtsRate("3X"), 3);
	assert.equal(normalizeTtsRate("1.005"), 1.01);
	assert.deepEqual([1, 1.25, 1.5].map(formatTtsRate), ["1x", "1.25x", "1.5x"]);
});

await test("Speech keeps labels, short snippets and sentences, never reads URL queries or code dumps", () => {
	const text = [
		"# [[PocketMux]] and **Pi**",
		"> *Hello* [the docs](https://docs.example/a_(b))",
		"---",
		"- `PiKit` ~~old~~ __new__",
		"- https://example.org/path?key=SECRET.",
		"```ts",
		"a",
		"b",
		"",
		"c",
		"```",
		"~~~sh",
		"one",
		"two",
		"~~~",
	].join("\r\n");
	assert.equal(
		prepareSpeechText(text),
		"Pocket Mucks and Pie\nHello the docs\n\nPiKit old new\nexample.org.\nCode block omitted.\none\ntwo",
	);
	assert.deepEqual(splitSpeechChunks("One. Two.\n\nThree. Four. Five.", 13), [
		"One. Two.",
		"Three. Four.",
		"Five.",
	]);
	assert.deepEqual(splitSpeechChunks("abc defghijklmnop", 5), ["abc", "defgh", "ijklm", "nop"]);
	assert.deepEqual(splitSpeechChunks("  "), []);
	assert.throws(() => splitSpeechChunks("a", 0));
	const ordinary = "long paragraph sentence. ".repeat(300);
	assert.deepEqual(splitSpeechChunks(ordinary), [ordinary.trim()]);
	const long = ordinary.repeat(3);
	const chunks = splitSpeechChunks(long);
	assert.ok(chunks.every((chunk) => chunk.length <= 12_000 && chunk.endsWith(".")));
	assert.equal(chunks.join(" "), long.trim());
});

await test("Speech skips invisible text in Markdown, code lines and individual chunks", () => {
	for (const text of invisibleReplies) {
		assert.equal(prepareSpeechText(text), "");
		assert.deepEqual(splitSpeechChunks(text), []);
		assert.deepEqual(splitSpeechChunks(text, 2), []);
	}
	assert.equal(prepareSpeechText("```\n\u200b\n\u2063\n\u200c\n```"), "");
	assert.equal(prepareSpeechText("\x1b]8;;https://example.com/path\x07Docs\x1b]8;;\x07"), "Docs");
	assert.deepEqual(splitSpeechChunks("👩‍💻"), ["👩‍💻"]);
	assert.deepEqual(splitSpeechChunks("\u200b\u200bHi\u2063\u2063", 2), ["Hi"]);
});

await test("hasVisibleText matches pi-tui width across every BMP and sampled astral code point", () => {
	const reference = (text: string): boolean => {
		for (const { segment } of graphemeSegmenter.segment(stripAnsi(text))) {
			const ink = segment.trim();
			if (ink.length > 0 && visibleWidth(ink) > 0) {
				return true;
			}
		}
		return false;
	};
	const corpus = [
		"",
		" ",
		"\t",
		"\n",
		...invisibleReplies,
		"a",
		"Hello, Pi!",
		"e\u0301",
		"\u0301",
		"\u065f",
		"\u0903",
		"\u1734",
		"\u302e",
		"\u302f",
		"👩‍💻",
		"❤️",
		"👍🏽",
		"🇺🇸",
		"1️⃣",
		"🏳️‍🌈",
		"\u200d",
		"\ufe0f",
		"\u200b \u200b",
		"\x1b[31m\u200b\x1b[0m",
		"\x1b]8;;https://example.com\x07Docs\x1b]8;;\x07",
		" \u200b\x1b[32mDone 👩‍💻\x1b[0m\n",
	];
	for (const text of corpus) {
		assert.equal(hasVisibleText(text), reference(text), JSON.stringify(text));
	}
	const codePointLabel = (codePoint: number) =>
		`U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
	assert.equal(hasVisibleText("\u065f"), true, "U+065F is a terminal spacing mark");
	assert.equal(hasVisibleText("\u1734"), false, "U+1734 is zero width");
	for (let codePoint = 0; codePoint <= 0xffff; codePoint += 1) {
		const char = String.fromCodePoint(codePoint);
		assert.equal(
			hasVisibleText(char),
			reference(char),
			`${codePointLabel(codePoint)} must match pi-tui visibleWidth`,
		);
	}
	for (let codePoint = 0x10000; codePoint <= 0x10ffff; codePoint += 257) {
		const char = String.fromCodePoint(codePoint);
		assert.equal(
			hasVisibleText(char),
			reference(char),
			`${codePointLabel(codePoint)} must match pi-tui visibleWidth`,
		);
	}
	assert.equal(prepareSpeechText("\u065f"), "\u065f");
	assert.equal(prepareSpeechText("\u1734"), "");
});

await test("visible-text and TTS startup never load pi-tui", () => {
	const checkout = join(import.meta.dirname, "..");
	const probeScript = [
		"import { registerHooks } from 'node:module';",
		"const loaded = [];",
		"registerHooks({",
		"  load(url, context, nextLoad) {",
		"    if (url.includes('@earendil-works/pi-tui')) loaded.push(url);",
		"    return nextLoad(url, context);",
		"  },",
		"});",
		"const { hasVisibleText } = await import('./extensions/visible-text.ts');",
		"if (!hasVisibleText('Done')) throw new Error('visible text broken');",
		"await import('./extensions/tts-core.ts');",
		"for (const target of ['./dist/tts/index.js', './dist/extensions/tts.js', './dist/extensions/write-prompt.js']) await import(target);",
		"console.log(JSON.stringify(loaded));",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: checkout,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	assert.equal(probe.stdout.trim(), "[]");
});

await test("Speech reads nested Markdown labels, reference links, lists and GFM tables", () => {
	assert.equal(
		prepareSpeechText("# [**PocketMux** *docs*][1]\n\n[1]: https://private.example/secret"),
		"Pocket Mucks docs",
	);
	assert.equal(
		prepareSpeechText("<https://a.example/q?a=1>,<https://b.example/path>"),
		"a.example,b.example",
	);
	assert.equal(
		prepareSpeechText(
			"Read **[the *Pi* guide](https://a.org)** and ![diagram](img).  \n<https://example.org/x?s=2>",
		),
		"Read the Pie guide and diagram.\nexample.org",
	);
	assert.equal(
		prepareSpeechText("A | B\n--- | ---\n**Pi** | [docs](https://x.net)\n~~old~~ | `a &amp; b`"),
		"A, B\nPie, docs\nold, a & b",
	);
	assert.equal(prepareSpeechText("- parent\n  - child\n    - **bold**"), "parent\nchild\nbold");
	assert.equal(
		prepareSpeechText("1. List\n\n       one\n       two\n       three\n\n   end"),
		"List\n\nCode block omitted.\n\nend",
	);
});

await test("Speech skips HTML and comments and decodes text and inline code entities once", () => {
	assert.equal(
		prepareSpeechText(
			"<!-- hi -->\n<div>private</div>\n\nA <b>B</b> &amp; C `&lt;Pi&gt;` &quot;Hi&quot; &#39; `&#x41;`",
		),
		'A B & C <Pie> "Hi" \' A',
	);
	assert.equal(
		prepareSpeechText("fish & chips &amp;lt; `a < b && c > d`"),
		"fish & chips &lt; a < b && c > d",
	);
	assert.equal(
		prepareSpeechText("It&rsquo;s&nbsp;a &mdash; test&hellip; &nbsp;\t&#169; &#x1F30D;"),
		"It’s a — test… © 🌍",
	);
	assert.equal(prepareSpeechText("&copycat &copy; `&copycat`"), "&copycat © &copycat");
});

await test("Speech shortens www autolinks, keeps URL parentheses balanced, formats image alt and breaks at br", () => {
	assert.equal(
		prepareSpeechText("Visit www.example.com/path?key=SECRET."),
		"Visit www.example.com.",
	);
	assert.equal(
		prepareSpeechText("https://en.wikipedia.org/wiki/Pi_(number)."),
		"en.wikipedia.org.",
	);
	assert.equal(
		prepareSpeechText("[www.example.com/docs is the documentation](https://www.example.com/docs)"),
		"www.example.com/docs is the documentation",
	);
	assert.equal(prepareSpeechText("![**bold** *alt*](img)"), "bold alt");
	assert.equal(prepareSpeechText("one<br>two three<br />four"), "one\ntwo three\nfour");
});

await test("Speech chunking is grapheme-safe and breaks on CJK sentence punctuation", () => {
	assert.deepEqual(splitSpeechChunks("👩‍💻👩‍💻", 5), ["👩‍💻", "👩‍💻"]);
	assert.deepEqual(splitSpeechChunks("a👩‍💻b", 2), ["a", "👩‍💻", "b"]);
	assert.deepEqual(splitSpeechChunks("你好。世界。再见。", 5), ["你好。", "世界。", "再见。"]);
	assert.deepEqual(splitSpeechChunks("第一句；第二句！第三句？", 5), [
		"第一句；",
		"第二句！",
		"第三句？",
	]);
});

await test("Speech omits long fences closed by longer markers or truncated at EOF", () => {
	assert.equal(
		prepareSpeechText("Before\n  ```js\none\ntwo\nthree\n   ```` \t\nAfter"),
		"Before\nCode block omitted.\nAfter",
	);
	assert.equal(
		prepareSpeechText("Before\n~~~sh\none\n\ntwo\nthree"),
		"Before\nCode block omitted.",
	);
	assert.equal(
		prepareSpeechText("````\none\n```\ntwo\n~~~\nthree\n`````\nAfter"),
		"Code block omitted.\nAfter",
	);
	assert.equal(
		prepareSpeechText("~~~\none\n~~~ trailing text\ntwo\n~~~~\nAfter"),
		"Code block omitted.\nAfter",
	);
	assert.equal(prepareSpeechText("```ts\none\ntwo"), "one\ntwo");
	assert.equal(prepareSpeechText("~~~sh\none\n\n two\n~~~~"), "one\n\ntwo");
	assert.equal(
		prepareSpeechText("10. Example\n\n    ```ts\n    one\n    two\n    three\n    ```\nDone"),
		"Example\n\nCode block omitted.\nDone",
	);
});

const sample = fauxProvider({}).getModel();
const google = {
	...sample,
	provider: "google",
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com",
};
const root = "https://gateway.ai.cloudflare.com/v1/account/gateway";
const gateway = { ...sample, provider: "cloudflare-ai-gateway", baseUrl: `${root}/compat` };
const viaGoogle = { ...google, api: "google-interactions", baseUrl: `${root}/google-ai-studio/` };
const gatewayHeaders = {
	"cf-aig-authorization": "Bearer gateway-fixture",
	Authorization: null,
	"x-api-key": null,
};

function registry(
	models: ReturnType<ModelRegistry["getAll"]>,
	getApiKeyAndHeaders: ModelRegistry["getApiKeyAndHeaders"],
) {
	return { modelRegistry: { getAll: () => models, getApiKeyAndHeaders } };
}

await test("Pi's native Cloudflare catalog supplies endpoint placeholders through resolved auth", async () => {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("cloudflare-ai-gateway", async () => ({
		type: "api_key",
		key: "test-only",
		env: { CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "gateway" },
	}));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const modelRegistry = new ModelRegistry(runtime);
	const route = await resolveGoogleTtsRoute({ modelRegistry }, { model: "audio" });
	assert.ok(route.ok);
	assert.equal(
		route.url,
		`${root}/google-ai-studio/v1beta/models/audio:streamGenerateContent?alt=sse`,
	);
	assert.equal(route.headers["cf-aig-authorization"], "Bearer test-only");
});

await test("TTS prefers a Google gateway model and respects case-insensitive header tombstones", async () => {
	const ctx = registry(
		[google, gateway, { ...viaGoogle, api: "other" }, viaGoogle],
		async (model) => {
			assert.equal(model, viaGoogle);
			return {
				ok: true,
				headers: { ...gatewayHeaders, "X-Goog-Api-Key": null },
				apiKey: "deleted",
			};
		},
	);
	assert.deepEqual(await resolveGoogleTtsRoute(ctx, { model: "audio/test" }), {
		ok: true,
		url: `${root}/google-ai-studio/v1beta/models/audio%2Ftest:streamGenerateContent?alt=sse`,
		headers: {
			"cf-aig-authorization": "Bearer gateway-fixture",
			"content-type": "application/json",
		},
	});
});

await test("Automatic routing skips unusable Google gateway models before trying Cloudflare and direct Google", async () => {
	const placeholder = {
		...viaGoogle,
		baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/gw/google-ai-studio",
	};
	const alternative = { ...viaGoogle, api: "other" };
	for (const available of [alternative, gateway, google]) {
		const attempts: string[] = [];
		const ctx = registry([google, gateway, alternative, viaGoogle, placeholder], async (model) => {
			attempts.push(model.baseUrl);
			if (model === placeholder) {
				return { ok: true, apiKey: "unresolved" };
			}
			if (model !== available) {
				return { ok: false, error: "unavailable" };
			}
			return model === gateway
				? { ok: true, headers: gatewayHeaders }
				: { ok: true, apiKey: "usable" };
		});
		const route = await resolveGoogleTtsRoute(ctx, { model: "speech" });
		assert.ok(route.ok);
		const ordered = [viaGoogle, placeholder, alternative, gateway, google];
		assert.deepEqual(
			attempts,
			ordered.slice(0, ordered.indexOf(available) + 1).map((model) => model.baseUrl),
		);
		const base = available === google ? google.baseUrl : `${root}/google-ai-studio`;
		assert.equal(route.url, `${base}/v1beta/models/speech:streamGenerateContent?alt=sse`);
	}
});

await test("Explicit TTS routing tries only Google credentials and never replaces the configured destination", async () => {
	const models = [viaGoogle, gateway, google];
	const config = { model: "speech", baseUrl: "https://override.example/v1" };
	const ctx = registry(models, async (model) => {
		assert.equal(model.provider, "google");
		return model === google
			? { ok: true, apiKey: "direct", baseUrl: "https://auth.example" }
			: { ok: false, error: "missing" };
	});
	const route = await resolveGoogleTtsRoute(ctx, config);
	assert.ok(route.ok);
	assert.equal(
		route.url,
		"https://override.example/v1/models/speech:streamGenerateContent?alt=sse",
	);
	const unavailable = registry(models, async (model) => {
		assert.equal(model.provider, "google");
		return { ok: false, error: "missing" };
	});
	assert.equal((await resolveGoogleTtsRoute(unavailable, config)).ok, false);
});

await test("Gateway BYOK fallback requires valid auth; explicit route overrides registry auth and model URLs", async () => {
	const ctx = registry([google, gateway], async (model) =>
		model === gateway
			? { ok: true, headers: gatewayHeaders }
			: { ok: true, apiKey: "fixture", baseUrl: "https://auth.example/v1" },
	);
	const fallback = await resolveGoogleTtsRoute(ctx, { model: "m" });
	assert.ok(fallback.ok);
	assert.equal(
		fallback.url,
		`${root}/google-ai-studio/v1beta/models/m:streamGenerateContent?alt=sse`,
	);
	assert.equal(fallback.headers["cf-aig-authorization"], "Bearer gateway-fixture");
	const override = await resolveGoogleTtsRoute(ctx, {
		model: "m",
		baseUrl: "https://custom.example/beta///",
	});
	assert.ok(override.ok);
	assert.equal(override.url, "https://custom.example/beta/models/m:streamGenerateContent?alt=sse");
	assert.equal(override.headers["x-goog-api-key"], "fixture");
	const authorized = await resolveGoogleTtsRoute(
		registry([google], ctx.modelRegistry.getApiKeyAndHeaders),
		{ model: "m" },
	);
	assert.ok(authorized.ok);
	assert.equal(authorized.url, "https://auth.example/v1/models/m:streamGenerateContent?alt=sse");
	const direct = await resolveGoogleTtsRoute(
		registry([gateway, google], async (model) =>
			model === google
				? { ok: true, apiKey: "discard", headers: { "X-Goog-Api-Key": "kept" } }
				: { ok: false, error: "missing" },
		),
		{ model: "m" },
	);
	assert.ok(direct.ok);
	assert.equal(direct.url, `${google.baseUrl}/v1beta/models/m:streamGenerateContent?alt=sse`);
	assert.equal(direct.headers["x-goog-api-key"], "kept");
	for (const models of [[], [google], [gateway]]) {
		const missing = registry(models, async () => ({
			ok: true,
			headers: { "x-goog-api-key": null },
			apiKey: "deleted",
		}));
		assert.deepEqual(await resolveGoogleTtsRoute(missing, { model: "m" }), {
			ok: false,
			error:
				"No Google or Cloudflare AI Gateway credentials configured. Configure Google or Cloudflare AI Gateway credentials in Pi.",
		});
	}
});

await test("Unresolved Cloudflare gateway placeholders return a distinct actionable error", async () => {
	const placeholder = {
		...viaGoogle,
		baseUrl:
			"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/google-ai-studio",
	};
	const ctx = registry([placeholder], async () => ({ ok: true, apiKey: "unresolved" }));
	const route = await resolveGoogleTtsRoute(ctx, { model: "speech" });
	if (route.ok) {
		assert.fail("expected unresolved gateway error");
	}
	assert.match(route.error, /\{CLOUDFLARE_ACCOUNT_ID\}/);
	assert.match(route.error, /\{CLOUDFLARE_GATEWAY_ID\}/);
	assert.doesNotMatch(route.error, /No Google or Cloudflare AI Gateway credentials/);
});

function audioPart(mimeType: string, data: Buffer) {
	return { inlineData: { mimeType, data: data.toString("base64") } };
}

function audioEvent(...parts: unknown[]): string {
	return `data: ${JSON.stringify({ candidates: [{ content: { parts } }] })}\n\n`;
}

function audioResponse(mimeType: string, data: Buffer): Response {
	return new Response(audioEvent({ text: "metadata" }, audioPart(mimeType, data)));
}

const request = {
	text: "Hello",
	voice: "Sulafat",
	style: "Warm",
	route: {
		url: "https://example.test",
		headers: { "x-goog-api-key": "fixture-key", "cf-aig-authorization": "Bearer gateway-key" },
	},
	signal: new AbortController().signal,
};
const samples = Buffer.from([1, 2, 3, 4]);
await test("The built ./tts export prepares and streams speech with no Pi installation", (t) => {
	const cwd = temp(t);
	const checkout = join(import.meta.dirname, "..");
	const kit = join(cwd, "node_modules/@fitchmultz/pi-fitch-kit");
	mkdirSync(kit, { recursive: true });
	cpSync(join(checkout, "package.json"), join(kit, "package.json"));
	cpSync(join(checkout, "dist"), join(kit, "dist"), { recursive: true });
	for (const name of ["marked", "entities", "eventsource-parser"]) {
		cpSync(join(checkout, "node_modules", name), join(cwd, "node_modules", name), {
			recursive: true,
		});
	}
	const hookPath = join(cwd, "tui-probe-hook.mjs");
	writeFileSync(
		hookPath,
		[
			'import { registerHooks } from "node:module";',
			"globalThis.__tuiRequests = 0;",
			"registerHooks({",
			"  resolve(specifier, context, nextResolve) {",
			'    if (specifier === "@earendil-works/pi-tui") globalThis.__tuiRequests += 1;',
			"    return nextResolve(specifier, context);",
			"  },",
			"});",
			"",
		].join("\n"),
	);
	const resolveProbePath = join(cwd, "resolve-probe.mjs");
	writeFileSync(resolveProbePath, 'import "@earendil-works/pi-tui";\n');
	const probe = spawnSync(
		process.execPath,
		["--import", pathToFileURL(hookPath).href, "--input-type=module"],
		{
			cwd,
			encoding: "utf8",
			timeout: 10_000,
			input: `
			import assert from "node:assert/strict";
			const tuiRequests = () => globalThis.__tuiRequests;
			const tts = await import("@fitchmultz/pi-fitch-kit/tts");
			assert.equal(tuiRequests(), 0, "standalone TTS must not resolve pi-tui");
			assert.throws(() => import.meta.resolve("@earendil-works/pi-coding-agent"), {code: "ERR_MODULE_NOT_FOUND"});
			assert.equal(tts.prepareSpeechText("**Pi** &amp; PocketMux"), "Pie & Pocket Mucks");
			assert.equal(tts.prepareSpeechText("\\u065F"), "\\u065F");
			assert.equal(tts.prepareSpeechText("\\u1734"), "");
			for (const text of ${JSON.stringify(invisibleReplies)}) {
				assert.equal(tts.prepareSpeechText(text), "");
				assert.deepEqual(tts.splitSpeechChunks(text), []);
			}
			const beforeControl = tuiRequests();
			await assert.rejects(import(${JSON.stringify(pathToFileURL(resolveProbePath).href)}), {code: "ERR_MODULE_NOT_FOUND"});
			assert.equal(tuiRequests(), beforeControl + 1, "resolution probe observes missing pi-tui imports");
			assert.equal(tts.DEFAULT_TTS_CONFIG.rate, 1.25);
			assert.equal(tts.DEFAULT_TTS_CONFIG.voice, "Sulafat");
			assert.equal(tts.DEFAULT_TTS_BASE_URL, "https://generativelanguage.googleapis.com/v1beta");
			assert.equal(tts.buildAtempoFilter(3), "atempo=2,atempo=1.5");
			const audio = tts.streamSpeech({
				...tts.DEFAULT_TTS_CONFIG,
				text: "Hello",
				route: {url: "https://example.test", headers: {}},
				signal: new AbortController().signal,
				fetchImpl: async () => new Response(${JSON.stringify(audioEvent(audioPart("audio/pcm", samples)))}),
			});
			assert.deepEqual(await Array.fromAsync(audio), [
				{data: Buffer.from([1, 2, 3, 4]), format: {sampleRate: 24000, channels: 1}},
			]);
		`,
		},
	);
	assert.equal(probe.status, 0, probe.stderr);
});

await test("Streaming synthesis sends Gemini speech metadata and reads all inline audio parts", async () => {
	const audio = streamSpeech({
		...request,
		fetchImpl: async (url, init) => {
			assert.equal(url, request.route.url);
			assert.equal(init?.method, "POST");
			assert.equal(init.signal, request.signal);
			assert.deepEqual(init.headers, request.route.headers);
			assert.ok(typeof init.body === "string");
			assert.deepEqual(JSON.parse(init.body), {
				contents: [{ role: "user", parts: [{ text: "Hello", speechMetadata: { style: "Warm" } }] }],
				generationConfig: {
					responseModalities: ["AUDIO"],
					speechConfig: { voiceConfig: { voice: "Sulafat" } },
				},
			});
			return new Response(
				audioEvent(
					{ text: "metadata" },
					audioPart("audio/L16;codec=pcm;rate=16000; channels=2", samples),
					audioPart("audio/pcm", samples),
				),
			);
		},
	});
	assert.deepEqual(await collectAudio(audio), [
		{ format: { sampleRate: 16000, channels: 2 }, data: samples },
		{ format: { sampleRate: 24000, channels: 1 }, data: samples },
	]);
});

async function collectAudio(audio: ReturnType<typeof streamSpeech>) {
	const chunks = [];
	for await (const chunk of audio) {
		chunks.push(chunk);
	}
	return chunks;
}

function readAudio(response: Response) {
	return collectAudio(streamSpeech({ ...request, fetchImpl: async () => response }));
}

await test("SSE handles byte-split UTF-8, CRLF and multiple data lines, discarding incomplete events at EOF", async () => {
	const part = audioPart("audio/l16; rate=24000; channels=1", samples);
	const event = audioEvent({ text: "🌍" }, part).replace('"parts":', '"parts":\ndata: ');
	const bytes = Buffer.from(
		`: keep-alive\nevent: message\n${event}${event}${event.trimEnd()}`.replaceAll("\n", "\r\n"),
	);
	const response = new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) {
					controller.enqueue(Uint8Array.of(byte));
				}
				controller.close();
			},
		}),
	);
	const expected = { format: { sampleRate: 24000, channels: 1 }, data: samples };
	assert.deepEqual(await readAudio(response), [expected, expected]);
});

await test("SSE accepts bare CR, skips whitespace and stops at [DONE]", async () => {
	const event = audioEvent(audioPart("audio/pcm", samples)).replaceAll("\n", "\r");
	const response = new Response(`data:  \t\r\r${event}data: [DONE]\r\r${event}`);
	assert.deepEqual(await readAudio(response), [
		{ format: { sampleRate: 24000, channels: 1 }, data: samples },
	]);
});

function partialAudio(event: unknown) {
	const first = audioEvent(audioPart("audio/pcm", samples));
	return streamSpeech({
		...request,
		fetchImpl: async () => new Response(`${first}data: ${JSON.stringify(event)}\n\n`),
	});
}

await test("A service error after the first audio chunk fails the stream without exposing credentials", async () => {
	const audio = partialAudio({ error: { message: "invalid fixture-key or gateway-key" } });
	assert.equal((await audio.next()).done, false);
	await assert.rejects(
		audio.next(),
		/Google TTS stream error: invalid \[redacted\] or \[redacted\]$/,
	);
});

await test("Truncated speech reports the finish reason and redacted message after partial audio", async () => {
	const audio = partialAudio({
		candidates: [{ finishReason: "MAX_TOKENS", finishMessage: "limit for fixture-key" }],
	});
	assert.equal((await audio.next()).done, false);
	await assert.rejects(audio.next(), /MAX_TOKENS.*limit for \[redacted\]$/);
	await assert.rejects(
		collectAudio(
			partialAudio({ candidates: [{ finishReason: "STOP" }, { finishReason: "SAFETY" }] }),
		),
		/SAFETY$/,
	);
	for (const finishReason of ["STOP", "FINISH_REASON_UNSPECIFIED"]) {
		assert.equal((await collectAudio(partialAudio({ candidates: [{ finishReason }] }))).length, 1);
	}
});

await test("Streaming WAV headers use open lengths and WAV events supply their own format", async () => {
	assert.deepEqual(parsePcmAudioFormat("audio/L16;rate=16000;channels=2"), {
		sampleRate: 16000,
		channels: 2,
	});
	assert.equal(parsePcmAudioFormat("audio/mpeg"), undefined);
	const header = createWavHeader({ sampleRate: 16000, channels: 2 });
	assert.equal(header.length, 44);
	assert.equal(header.toString("ascii", 0, 4), "RIFF");
	assert.equal(header.readUInt32LE(4), 0xffffffff);
	assert.equal(header.toString("ascii", 8, 16), "WAVEfmt ");
	assert.equal(header.readUInt16LE(22), 2);
	assert.equal(header.readUInt32LE(24), 16000);
	assert.equal(header.readUInt32LE(28), 64000);
	assert.equal(header.readUInt16LE(32), 4);
	assert.equal(header.readUInt16LE(34), 16);
	assert.equal(header.readUInt32LE(40), 0xffffffff);
	header.writeUInt32LE(40, 4);
	header.writeUInt32LE(4, 40);
	const wav = Buffer.concat([header, samples]);
	for (const mime of ["audio/wav", "audio/x-wav", "application/octet-stream"]) {
		assert.deepEqual(await readAudio(audioResponse(mime, wav)), [
			{ format: { sampleRate: 16000, channels: 2 }, data: samples },
		]);
	}
});

await test("Embedded WAVs strip padded metadata, headers and trailing data in each event", async () => {
	const format = { sampleRate: 24000, channels: 1 };
	const header = createWavHeader(format, samples.length);
	const junk = Buffer.from("JUNK\x01\x00\x00\x00a\x00");
	const wav = Buffer.concat([header.subarray(0, 36), junk, header.subarray(36), samples, junk]);
	wav.writeUInt32LE(wav.length - 8, 4);
	const event = audioEvent(audioPart("audio/pcm", wav));
	assert.deepEqual(await readAudio(new Response(event.repeat(2))), [
		{ data: samples, format },
		{ data: samples, format },
	]);
});

await test("Streaming honors cancellation before fetch and redacts transport failures", async () => {
	let called = false;
	const fetchImpl = async (): Promise<Response> => {
		called = true;
		throw new Error("Denied fixture-key with Bearer gateway-key");
	};
	const signal = AbortSignal.abort();
	await assert.rejects(collectAudio(streamSpeech({ ...request, signal, fetchImpl })), {
		name: "AbortError",
	});
	assert.equal(called, false);
	await assert.rejects(collectAudio(streamSpeech({ ...request, fetchImpl })), {
		message: "Denied [redacted] with Bearer [redacted]",
	});
	const offline = async (): Promise<Response> => {
		throw new TypeError("fetch failed", {
			cause: Object.assign(new Error("getaddrinfo ENOTFOUND fixture-key"), {
				code: "ENOTFOUND",
			}),
		});
	};
	await assert.rejects(collectAudio(streamSpeech({ ...request, fetchImpl: offline })), {
		message: "fetch failed (ENOTFOUND)",
	});
});

await test("Synthesis rejects missing audio and reports service errors without keys or raw non-JSON bodies", async () => {
	for (const response of [
		new Response(null),
		new Response("data: {}\n\ndata: [DONE]\n\n"),
		audioResponse("audio/pcm", Buffer.alloc(0)),
		audioResponse("audio/mpeg", samples),
	]) {
		await assert.rejects(readAudio(response), /Google TTS returned no supported audio/);
	}
	await assert.rejects(
		readAudio(Response.json({ error: { message: "bad fixture-key" } }, { status: 400 })),
		/400: bad \[redacted\]$/,
	);
	await assert.rejects(readAudio(new Response("secret", { status: 502 })), /HTTP 502$/);
});

await test("Streaming players prefer mpv, keep ffplay headless and fall back by platform and rate", () => {
	const plan = (platform: NodeJS.Platform, speed: number, ...tools: string[]) =>
		planStreamPlayback(speed, platform, (name) => tools.includes(name));
	for (const platform of ["darwin", "linux", "win32"] as const) {
		assert.deepEqual(plan(platform, 1.5, "ffplay", "mpv"), {
			command: "mpv",
			args: ["--no-video", "--really-quiet", "--speed=1.5", "-"],
		});
		assert.deepEqual(plan(platform, 2.5, "ffplay", "play"), {
			command: "ffplay",
			args: [
				"-f",
				"wav",
				"-nodisp",
				"-autoexit",
				"-loglevel",
				"error",
				"-af",
				"atempo=2,atempo=1.25",
				"-i",
				"pipe:0",
			],
			env: { SDL_VIDEODRIVER: "dummy" },
		});
		assert.equal(plan(platform, 1, "ffplay")?.args.includes("-af"), false);
	}
	assert.deepEqual(plan("linux", 1.2, "play"), {
		command: "play",
		args: ["-q", "-t", "wav", "-", "tempo", "1.2"],
	});
	assert.deepEqual(plan("darwin", 1, "play")?.args, ["-q", "-t", "wav", "-"]);
	assert.deepEqual(plan("linux", 1, "paplay", "pw-play", "aplay"), { command: "paplay", args: [] });
	assert.deepEqual(plan("linux", 1, "pw-play", "aplay"), { command: "pw-play", args: ["-"] });
	assert.deepEqual(plan("linux", 1, "aplay"), { command: "aplay", args: ["-q", "-"] });
	assert.equal(plan("linux", 1.25, "paplay", "ffmpeg"), undefined);
	assert.equal(plan("android", 1, "termux-media-player"), undefined);
	assert.equal(plan("win32", 1, "powershell", "play", "paplay"), undefined);
	assert.equal(plan("darwin", 1, "afplay"), undefined);
});

await test("Player planning chooses native rate control, chained atempo and platform fallbacks", () => {
	const plan = (platform: NodeJS.Platform, speed: number, ...tools: string[]) =>
		planPlayback("my file.wav", speed, platform, (name) => tools.includes(name));
	assert.equal(buildAtempoFilter(0.5), "atempo=0.5");
	assert.equal(buildAtempoFilter(2.5), "atempo=2,atempo=1.25");
	assert.deepEqual(plan("darwin", 1), [{ command: "afplay", args: ["my file.wav"] }]);
	assert.deepEqual(plan("darwin", 1.5)[0]?.args, ["-r", "1.5", "-q", "1", "my file.wav"]);
	assert.deepEqual(plan("linux", 2, "ffplay", "mpv")[0]?.args, [
		"--no-video",
		"--really-quiet",
		"--speed=2",
		"my file.wav",
	]);
	assert.deepEqual(plan("android", 2.5, "ffplay", "play")[0]?.args, [
		"-nodisp",
		"-autoexit",
		"-loglevel",
		"error",
		"-af",
		"atempo=2,atempo=1.25",
		"my file.wav",
	]);
	assert.deepEqual(plan("linux", 1.2, "play")[0]?.args, ["-q", "my file.wav", "tempo", "1.2"]);
	assert.deepEqual(plan("linux", 1, "pw-play", "paplay", "aplay")[0]?.command, "paplay");
	assert.deepEqual(plan("linux", 1, "aplay")[0]?.args, ["-q", "my file.wav"]);
	const steps = plan("android", 3, "ffmpeg", "termux-media-player");
	assert.deepEqual(
		steps.map((item) => item.command),
		["ffmpeg", "termux-media-player"],
	);
	assert.equal(steps[0]?.args.at(-1), steps[1]?.args[1]);
	assert.equal(steps[0]?.args.includes("atempo=2,atempo=1.5"), true);
	assert.throws(() => plan("linux", 1.2, "aplay"), /ffmpeg/);
	assert.throws(() => plan("linux", 1), /player/);
	assert.equal(plan("win32", 1, "mpv", "ffplay")[0]?.command, "ffplay");
	assert.match(plan("win32", 1, "powershell")[0]?.args.at(-1) ?? "", /SoundPlayer/);
});

function replaceEnv(t: TestContext, key: string, value: string): void {
	const old = process.env[key];
	process.env[key] = value;
	t.after(() => {
		if (old === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = old;
		}
	});
}

async function fixture(t: TestContext, settings?: string, io?: PocketMuxIO) {
	replaceEnv(t, "TMUX", io === undefined ? "" : "fixture,1,0");
	replaceEnv(t, "TMUX_PANE", "%42");
	const dir = temp(t);
	replaceEnv(t, "PI_CODING_AGENT_DIR", dir);
	if (settings !== undefined) {
		writeFileSync(ttsConfigFile(dir), settings);
	}
	const loaded = await loadFactory(dir, (pi) => tts(pi, io));
	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	const command = commandFor(extension.commands, "tts");
	const manager = SessionManager.inMemory(dir);
	loaded.runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const base = await offlineToolContext(dir, "fixture", manager);
	base.modelRegistry.getAll = () => [google];
	base.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "fixture" });
	const notices: Array<{ message: string; level: string | undefined }> = [];
	const statuses: Array<string | undefined> = [];
	const ctx: ExtensionContext = {
		...base,
		mode: "rpc",
		hasUI: true,
		ui: {
			...base.ui,
			notify: (message, level) => {
				notices.push({ message, level });
			},
			setStatus: (key, value) => {
				assert.equal(key, "tts");
				statuses.push(value === undefined ? undefined : stripTerminalSequences(value));
			},
		},
	};
	const emit = (name: string, event: unknown = {}, context = ctx) =>
		handlerFor(handlers, name)(event, context);
	await emit("session_start");
	const run = (args: string) => command.handler(args, ctx);
	return { dir, extension, ctx, manager, notices, statuses, run, emit, command };
}

initTheme("dark", false);

const local = "/dev/ttys001\tattached\tghostty\t99";
const remote = "/dev/ttys002\tattached\txterm.js-256color\t100";

await test("tmux prefers the live hook, then the highest activity and the last row on ties", () => {
	const resolve = (options: string, ...rows: string[]) =>
		pocketMuxTty([options, ...rows].join("\n"));
	assert.equal(resolve("/dev/ttys001\t", local, remote), undefined);
	assert.equal(resolve("/dev/ttys002\t", remote, local.replace("99", "120")), "/dev/ttys002");
	assert.equal(resolve("/dev/gone\t", remote, local), "/dev/ttys002");
	assert.equal(resolve("\t", local, remote), "/dev/ttys002");
	assert.equal(resolve("\t", remote, local.replace("99", "100")), undefined);
	assert.equal(resolve("\t", local.replace("99", "100"), remote), "/dev/ttys002");
	assert.equal(resolve("\t/dev/a,/dev/ttys001 /dev/b", local), "/dev/ttys001");
	assert.equal(resolve("\t/dev/ttys0010", local), undefined);
	assert.equal(resolve("\t", remote.replace("xterm.js", "XTERM.JS")), "/dev/ttys002");
	assert.equal(resolve("\t", remote.replace("xterm.js", "xterm.jsfake")), undefined);
	for (const flag of ["no-output", "control-mode"]) {
		const disabled = remote.replace("attached", `attached,${flag}`);
		assert.equal(resolve("/dev/ttys002\t/dev/ttys002", disabled, local), undefined);
		assert.throws(() => resolve("\t", disabled), /Could not identify the active tmux client/);
	}
	assert.equal(resolve("\t", remote, "\tattached\tghostty\t500"), "/dev/ttys002");
});

function tmuxIO() {
	const frames: string[] = [];
	const queries: string[][] = [];
	return {
		frames,
		queries,
		output: `\t\n${local}\n${remote}\n`,
		async query(args: string[]) {
			queries.push(args);
			return this.output;
		},
		async write(frame: string) {
			frames.push(frame);
		},
	};
}

await test("Detached and control-only tmux sessions refuse manual and automatic host readout", async (t) => {
	const io = tmuxIO();
	io.output = `\t\n${local}`;
	const f = await fixture(t, undefined, io);
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll", () => []);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	await f.run("auto on");
	const error = { message: "TTS: Could not identify the active tmux client", level: "error" };
	for (const row of ["", remote.replace("attached", "control-mode")]) {
		io.output = `/dev/ttys002\t/dev/ttys002\n${row}`;
		await f.run("");
		assert.deepEqual(f.notices.at(-1), error);
		const before = f.notices.length;
		await f.emit("agent_end", { messages: [fauxAssistantMessage("Private reply")] });
		assert.deepEqual(f.notices.slice(before), [error]);
	}
	assert.equal(catalog.mock.callCount(), 0);
	assert.equal(f.statuses.includes("tts: synthesizing"), false);
	assert.deepEqual(io.frames, []);
	await f.run("speed 1.5");
	assert.equal(readTtsConfig(f.dir).config.speed, 1.5);
	assert.deepEqual(f.notices.at(-1), {
		message: "TTS: setting saved locally, but PocketMux tmux lookup failed",
		level: "error",
	});
});

await test("Piped RPC stdout bypasses tmux and emits no terminal frames despite inherited tmux variables", async (t) => {
	const io = { ...tmuxIO(), isTTY: false };
	const f = await fixture(t, undefined, io);
	await f.run("auto on");
	await f.run("stop");
	assert.deepEqual(io.frames, []);
	assert.deepEqual(io.queries, []);
	assert.equal(f.statuses.at(-1), "tts: auto");
});

await test("PocketMux receives addressed OSC 7780 actions, never host playback or auto settings", async (t) => {
	const io = tmuxIO();
	const f = await fixture(t, undefined, io);
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	const leaf = f.manager.getLeafId();
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll");
	await f.run("");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS to PocketMux");
	await shortcut.handler(f.ctx);
	await f.run("play 2");
	await f.run("stop");
	assert.equal(f.notices.at(-1)?.message, "Stopped TTS in PocketMux");
	await f.run("auto");
	await f.run("auto off");
	await f.run("on");
	await f.emit("agent_end", { messages: [fauxAssistantMessage("New reply")] });
	await f.run("voice puck");
	await f.run("speed 1.75x");
	assert.deepEqual(JSON.parse(readFileSync(ttsConfigFile(f.dir), "utf8")), {
		voice: "Puck",
		speed: 1.75,
	});
	const actions = [
		{ action: "play", index: 1 },
		{ action: "play", index: 1 },
		{ action: "play", index: 2 },
		{ action: "stop" },
		{ action: "auto", enabled: "toggle" },
		{ action: "auto", enabled: false },
		{ action: "auto", enabled: true },
		{ action: "config", voice: "Puck" },
		{ action: "config", rate: 1.75 },
	];
	assert.deepEqual(
		io.frames,
		actions.map((action) => {
			const json = JSON.stringify({ v: 1, tty: "/dev/ttys002", paneId: "%42", ...action });
			return `\x1bPtmux;\x1b\x1b]7780;${json}\x07\x1b\\`;
		}),
	);
	assert.equal(io.queries.length, actions.length);
	assert.deepEqual(io.queries[0], [
		"display-message",
		"-p",
		"-t",
		"%42",
		"#{@pocketmux_active_client}\t#{@pocketmux_ttys}",
		";",
		"list-clients",
		"-t",
		"%42",
		"-O",
		"activity",
		"-F",
		"#{client_tty}\t#{client_flags}\t#{client_termtype}\t#{client_activity}",
	]);
	assert.equal(f.manager.getLeafId(), leaf);
	assert.equal(catalog.mock.callCount(), 0);
	assert.equal(
		f.statuses.every((status) => status === undefined),
		true,
	);
});

await test("A failed PocketMux write or tmux lookup never falls back to host audio", async (t) => {
	const io = tmuxIO();
	const f = await fixture(t, undefined, io);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll");
	io.write = async () => {
		throw new Error("broken pipe");
	};
	await f.run("play");
	assert.match(f.notices.at(-1)?.message ?? "", /could not send to PocketMux: broken pipe/);
	await f.run("speed 2");
	assert.equal(readTtsConfig(f.dir).config.speed, 2);
	assert.match(
		f.notices.at(-1)?.message ?? "",
		/setting saved locally, but could not send to PocketMux: broken pipe/,
	);
	io.query = async () => {
		throw new Error("timeout");
	};
	const framesBeforeLookup = io.frames.length;
	await f.run("speed 2.5");
	assert.equal(readTtsConfig(f.dir).config.speed, 2.5);
	assert.deepEqual(f.notices.at(-1), {
		message: "TTS: setting saved locally, but PocketMux tmux lookup failed",
		level: "error",
	});
	assert.equal(io.frames.length, framesBeforeLookup);
	for (const command of ["", "auto status"]) {
		await f.run(command);
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: PocketMux tmux lookup failed",
			level: "error",
		});
	}
	assert.equal(catalog.mock.callCount(), 0);
	assert.equal(f.statuses.includes("tts: synthesizing"), false);
	const lookupCases: Array<[Error, string]> = [
		[new Error("timeout"), "TTS: PocketMux tmux lookup failed"],
		[
			new SyntaxError('Unexpected token "{" in JSON at position 0: {"token":"SECRET"}'),
			"TTS: PocketMux tmux lookup failed",
		],
		[
			Object.assign(new Error("Command failed: tmux raw log\nSECRET CONFIG"), {
				code: null,
				killed: true,
				signal: "SIGTERM",
			}),
			"TTS: PocketMux tmux lookup failed: timed out",
		],
		[
			Object.assign(new Error("Command failed: tmux raw log\nSECRET CONFIG"), { code: "ENOENT" }),
			"TTS: PocketMux tmux lookup failed: ENOENT",
		],
		[
			Object.assign(new Error("Command failed: tmux raw log\nSECRET CONFIG"), { code: 2 }),
			"TTS: PocketMux tmux lookup failed: exit code 2",
		],
	];
	for (const [error, expected] of lookupCases) {
		io.query = async () => {
			throw error;
		};
		const before = f.notices.length;
		await f.run("status");
		const added = f.notices.slice(before);
		assert.equal(added.length, 2);
		assert.deepEqual(added.at(0), { message: expected, level: "error" });
		const status = added.at(1);
		assert.ok(status !== undefined);
		assert.equal(status.level, "info");
		assert.match(status.message, /^TTS: idle · voice: .* · speed: 2\.5x · /);
	}
});

await test("Ghostty plays locally, but a PocketMux switch suppresses host auto without forwarding", async (t) => {
	const io = tmuxIO();
	io.output = `/dev/ttys001\t/dev/ttys002\n${local}\n${remote}`;
	const f = await fixture(t, undefined, io);
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	f.manager.appendMessage(fauxAssistantMessage("Local"));
	await f.run("play");
	await t.waitFor(() => assert.equal(requests.length, 1));
	await f.run("stop");
	assert.equal(requests[0]?.signal?.aborted, true);
	await f.run("auto on");
	io.output = `\t\n${remote}\n${local}`;
	await f.emit("agent_end", { messages: [fauxAssistantMessage("Skip")] });
	assert.equal(f.statuses.at(-1), "tts: auto");
	io.output = `\t\n${local}`;
	await f.emit("agent_end", { messages: [fauxAssistantMessage("Speak")] });
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.match(requestBody(requests[1]), /"text":"Speak"/);
	assert.deepEqual(io.frames, []);
	await f.emit("session_shutdown");
});

await test("Malformed or non-object tts.json survives voice and speed saves unchanged", async (t) => {
	const f = await fixture(t, '{"style":');
	const file = ttsConfigFile(f.dir);
	for (const raw of ['{"style":', "[]", "null", '"keep this"']) {
		writeFileSync(file, raw);
		assert.throws(() => saveTtsConfig({ speed: 2 }, f.dir), /tts\.json/);
		for (const input of ["voice Puck", "speed 2"]) {
			await f.run(input);
			assert.equal(f.notices.at(-1)?.level, "error");
			assert.match(f.notices.at(-1)?.message ?? "", /tts\.json/);
			assert.equal(readFileSync(file, "utf8"), raw);
		}
	}
	await f.run("status");
	assert.match(f.notices.at(-1)?.message ?? "", /Sulafat.*1\.25x/);
});
await test("Real factory: config warning once, shortcut, help, settings, RPC selections and headless output", async (t) => {
	const f = await fixture(t, '{"style":false,"shortcut":"alt+f2"}');
	await f.emit("session_start");
	assert.equal(f.notices.filter((item) => item.level === "warning").length, 1);
	assert.deepEqual([...f.extension.shortcuts.keys()], ["alt+f2"]);
	assert.equal(
		f.extension.shortcuts.get("alt+f2")?.description,
		"Speak the latest assistant message, or stop active host playback",
	);
	assert.deepEqual(
		(await f.command.getArgumentCompletions?.("voice sul"))?.map((item) => item.value),
		["voice Sulafat"],
	);
	await f.run("status");
	assert.match(
		f.notices.at(-1)?.message ?? "",
		/idle.*Sulafat.*1\.25x.*gemini-3.8-flash-tts.*off.*alt\+f2/,
	);
	for (const arg of ["play 0", "play -2", "auto once", "off now", "status 2", "unknown"]) {
		await f.run(arg);
		assert.equal(f.notices.at(-1)?.level, "warning");
		assert.match(f.notices.at(-1)?.message ?? "", /^Usage: \/tts/);
	}
	await f.run("speed 3.01");
	assert.deepEqual(f.notices.at(-1), {
		message: "TTS speed must be between 0.5x and 3x.",
		level: "warning",
	});
	await f.run("voice puck");
	await f.run("speed 1.25x");
	assert.deepEqual(
		f.notices.slice(-2).map((item) => item.message),
		["TTS voice: Puck", "TTS speed: 1.25x"],
	);
	f.ctx.ui.select = async (title, options) => {
		if (title.includes("voice")) {
			assert.equal(options.length, 30);
			assert.ok(options.includes("Puck · Upbeat, Male (current)"));
			return options.find((item) => item.startsWith("Sulafat"));
		}
		assert.equal(options.length, 9);
		assert.ok(options.includes("1.25x (current) (default)"));
		return options.find((item) => item.startsWith("2.5x"));
	};
	await f.run("voice");
	await f.run("speed");
	assert.equal(readTtsConfig(f.dir).config.speed, 2.5);
	assert.equal(readTtsConfig(f.dir).config.voice, "Sulafat");
	const log: string[] = [];
	t.mock.method(console, "log", (message: string) => {
		log.push(message);
	});
	f.ctx.hasUI = false;
	for (const arg of ["voice", "speed", "status"]) {
		await f.run(arg);
	}
	assert.deepEqual(log.slice(0, 2), ["TTS voice: Sulafat", "TTS speed: 2.5x"]);
	assert.match(log[2] ?? "", /idle.*2.5x/);
	saveTtsConfig({ shortcut: false }, f.dir);
	assert.equal(soleExtension(await loadFactory(f.dir, tts)).shortcuts.size, 0);
});

await test("TTS auto follows the active branch, not a fork or a new session", async (t) => {
	const f = await fixture(t);
	const id = f.manager.getSessionId();
	await f.run("on");
	const entry = f.manager.getLeafEntry();
	assert.ok(entry?.type === "custom");
	assert.equal(entry.customType, "fitch-kit-tts-auto");
	assert.deepEqual(entry.data, { sessionId: id, enabled: true });
	await f.run("auto status");
	assert.equal(f.manager.getLeafId(), entry.id);
	await f.run("off");
	assert.equal(f.statuses.at(-1), undefined);
	f.manager.branch(entry.id);
	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), "tts: auto");
	await f.emit("session_shutdown");
	assert.equal(f.statuses.at(-1), undefined);
	await f.emit("session_start", { reason: "resume" });
	assert.equal(f.statuses.at(-1), "tts: auto");
	f.manager.newSession();
	f.manager.appendCustomEntry(entry.customType, entry.data);
	await f.emit("session_start", { reason: "fork" });
	assert.equal(f.statuses.at(-1), undefined);
	await f.run("auto");
	assert.equal(f.notices.at(-1)?.message, "TTS auto-readout: on");
	f.manager.newSession();
	await f.emit("session_start", { reason: "new" });
	assert.equal(f.statuses.at(-1), undefined);
});

function mouse(type: TuiMouseEvent["type"], y: number, height: number): TuiMouseEvent {
	return {
		type,
		button: "left",
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width: 85,
		height,
		ctrl: false,
		shift: false,
		alt: false,
		wheelDelta: 1,
	};
}

await test("TUI picker preselects, scrolls from the header, accepts row taps and keys, and dismisses on shutdown", async (t) => {
	const f = await fixture(t);
	const open = async (
		setting: string,
		interact: (component: Component) => Promise<unknown>,
		getKeys: (action: string) => string[] = (action) => {
			switch (action) {
				case "tui.select.up":
					return ["up"];
				case "tui.select.down":
					return ["down"];
				case "tui.select.confirm":
					return ["f5"];
				case "tui.select.cancel":
					return ["f6"];
				default:
					return [];
			}
		},
	): Promise<void> => {
		type Factory = (
			tui: { requestRender: () => void },
			theme: ExtensionContext["ui"]["theme"],
			keys: { getKeys: (action: string) => string[] },
			done: (value: unknown) => void,
		) => Component;
		const custom = async (factory: Factory) => {
			const { resolve, promise } = Promise.withResolvers<unknown>();
			const component = factory(
				{ requestRender: () => undefined },
				f.ctx.ui.theme,
				{ getKeys },
				resolve,
			);
			assert.equal(component.capturesViewportInput, true);
			component.invalidate();
			await interact(component);
			return promise;
		};
		const ctx = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, custom } };
		await f.command.handler(setting, ctx);
	};
	await open("voice", async (component) => {
		const render = () => component.render(85).map((line) => stripTerminalSequences(line));
		const lines = render();
		assert.match(lines.join("\n"), /→ Sulafat · Warm, Female/);
		assert.match(lines.join("\n"), /up\/down navigate · f5 select · f6 cancel/i);
		assert.equal(component.handleMouse?.(mouse("wheel", 0, lines.length))?.handled, true);
		assert.match(render().join("\n"), /→ Umbriel/);
		const y = render().findIndex((line) => line.includes("Zephyr"));
		assert.ok(y > 0);
		component.handleMouse(mouse("press", y, lines.length));
		component.handleMouse(mouse("click", y, lines.length));
	});
	assert.equal(readTtsConfig(f.dir).config.voice, "Zephyr");
	await open("speed", async (component) => {
		assert.match(stripTerminalSequences(component.render(40).join("\n")), /→ 1\.25x/);
		component.handleInput?.("\x1b[B");
		component.handleInput?.("\r");
	});
	assert.equal(readTtsConfig(f.dir).config.speed, 1.5);
	await open("voice", async (component) => component.handleInput?.("\x1b"));
	await open(
		"voice",
		async (component) => {
			const text = stripTerminalSequences(component.render(85).join("\n"));
			assert.doesNotMatch(text, /unbound/);
			assert.doesNotMatch(text, /navigate/);
			assert.match(text, /f5 select · f6 cancel/i);
			component.handleInput?.("\x1b");
		},
		(action) => {
			if (action === "tui.select.confirm") {
				return ["f5"];
			}
			if (action === "tui.select.cancel") {
				return ["f6"];
			}
			return [];
		},
	);
	await open("speed", () => f.emit("session_shutdown"));
	assert.equal(f.notices.length, 2);
});

function pendingResponse(init: RequestInit): Promise<Response> {
	return new Promise<Response>((_resolve, reject) => {
		init.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
	});
}

function requestBody(init?: RequestInit): string {
	assert.ok(typeof init?.body === "string");
	return init.body;
}

await test("Commands, shortcuts and automatic readout follow live settings but keep the registered shortcut", async (t) => {
	const f = await fixture(t);
	const second = soleExtension(await loadFactory(f.dir, tts));
	const other = commandFor(second.commands, "tts");
	await other.handler("voice puck", f.ctx);
	await other.handler("speed 1.5", f.ctx);
	await f.run("status");
	assert.match(f.notices.at(-1)?.message ?? "", /Puck.*1\.5x/);
	const file = ttsConfigFile(f.dir);
	const settings = {
		shortcut: false,
		voice: "Kore",
		model: "studio",
		style: "slow",
		baseUrl: "https://custom.example/v1",
	};
	writeFileSync(file, JSON.stringify(settings));
	const requests: Array<{ url: unknown; body: string }> = [];
	t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
		requests.push({ url, body: requestBody(init) });
		return pendingResponse(init);
	});
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	f.manager.appendMessage(fauxAssistantMessage("Latest"));
	await shortcut.handler(f.ctx);
	await t.waitFor(() => assert.equal(requests.length, 1));
	assert.equal(
		requests[0]?.url,
		"https://custom.example/v1/models/studio:streamGenerateContent?alt=sse",
	);
	assert.match(requests[0].body, /"style":"slow".*"voice":"Kore"/);
	await f.run("status");
	assert.match(f.notices.at(-1)?.message ?? "", /Kore.*1\.25x.*studio.*ctrl\+shift\+a/);
	await f.run("auto on");
	writeFileSync(file, JSON.stringify({ ...settings, voice: "Zephyr", style: "bright" }));
	await f.emit("agent_end", { messages: [fauxAssistantMessage("Next")] });
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.match(requests[1]?.body ?? "", /"style":"bright".*"voice":"Zephyr"/);
	await f.emit("session_shutdown");
});

await test("Broken tts.json blocks commands, shortcuts and auto-readout before routing; stop and recovery still work", async (t) => {
	const valid = '{"baseUrl":"https://private.example/v1"}';
	const f = await fixture(t, valid);
	const file = ttsConfigFile(f.dir);
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll");
	for (const raw of ['{"baseUrl":', '{"baseUrl":"invalid"}']) {
		const count = requests.length + 1;
		writeFileSync(file, valid);
		await f.run("play");
		await t.waitFor(() => assert.equal(requests.length, count));
		writeFileSync(file, raw);
		await f.run("stop");
		assert.equal(requests.at(-1)?.signal?.aborted, true);
		assert.equal(f.notices.at(-1)?.message, "TTS: stopped");
		await f.run("auto on");
		assert.equal(f.notices.at(-1)?.message, "TTS auto-readout: on");
		const before = f.notices.length;
		await f.run("play");
		await f.run("");
		await shortcut.handler(f.ctx);
		await f.emit("agent_end", {
			messages: [fauxAssistantMessage("Private reply", { responseId: `reply-${count}` })],
		});
		const errors = f.notices.slice(before);
		assert.equal(errors.length, 4);
		for (const error of errors) {
			assert.equal(error.level, "error");
			assert.match(error.message, /tts\.json/);
		}
		await f.run("status");
		assert.match(f.notices.at(-1)?.message ?? "", /blocked.*tts\.json/i);
		assert.equal(f.statuses.at(-1), "tts: auto");
		assert.equal(catalog.mock.callCount(), count);
		assert.equal(requests.length, count);
	}
});

await test("TTS shares one tts.json read across factory and session_start and reloads external edits", async (t) => {
	const reads = t.mock.method(fs, "readFileSync");
	syncBuiltinESMExports();
	t.after(() => {
		reads.mock.restore();
		syncBuiltinESMExports();
	});
	const f = await fixture(t, JSON.stringify({ speed: 1.5 }));
	const file = ttsConfigFile(f.dir);
	const configReads = () =>
		reads.mock.calls.filter(({ arguments: [path] }) => path === file).length;
	assert.equal(configReads(), 1, "factory and session_start share one tts.json read");
	writeFileSync(file, JSON.stringify({ speed: 2 }));
	await f.run("status");
	assert.equal(configReads(), 2, "external tts.json edit reloads once");
	assert.match(f.notices.at(-1)?.message ?? "", /2x/);
	await f.run("status");
	assert.equal(configReads(), 2, "unchanged tts.json stays cached");
	await f.run("speed 1.75");
	const afterSave = configReads();
	await f.run("status");
	assert.equal(configReads(), afterSave + 1, "saved tts.json reloads once");
	assert.match(f.notices.at(-1)?.message ?? "", /1\.75x/);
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

await test("An invalid setting warns again only after the warning changes or clears", async (t) => {
	const f = await fixture(t);
	const file = ttsConfigFile(f.dir);
	for (const settings of [{ speed: 10 }, { speed: 10 }, { model: null }, {}, { model: null }]) {
		writeFileSync(file, JSON.stringify(settings));
		await f.run("status");
	}
	const warnings = f.notices.filter((item) => item.level === "warning");
	assert.equal(warnings.length, 3);
	assert.match(warnings[0]?.message ?? "", /speed/);
	assert.match(warnings[1]?.message ?? "", /model/);
	assert.deepEqual(warnings[1], warnings[2]);
	const statuses = f.notices.filter((item) => item.level === "info").map((item) => item.message);
	assert.match(statuses[0] ?? "", /warning: Invalid tts\.json settings: speed/);
	assert.match(statuses[2] ?? "", /warning: Invalid tts\.json settings: model/);
	assert.doesNotMatch(statuses[3] ?? "", /warning:/);
});

await test("Manual playback uses deferred history, de-duplicates response snapshots and aborts stale synthesis", async (t) => {
	const f = await fixture(t);
	const reads = t.mock.method(f.manager, "getBranch");
	f.manager.appendMessage(fauxAssistantMessage("Older"));
	f.manager.appendMessage(
		fauxAssistantMessage("Partial", { responseId: "same", stopReason: "pending" }),
	);
	f.manager.appendMessage(fauxAssistantMessage("Earlier snapshot", { responseId: "same" }));
	f.manager.appendMessage(
		fauxAssistantMessage([fauxText("Lat"), fauxThinking("hidden"), fauxText("est Pi")], {
			responseId: "same",
		}),
	);
	for (const stopReason of ["pending", "deferred", "aborted", "error"] as const) {
		f.manager.appendMessage(fauxAssistantMessage(`Skip ${stopReason}`, { stopReason }));
	}
	f.manager.appendMessage(
		fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" }),
	);
	f.manager.appendMessage(fauxAssistantMessage("  "));
	f.manager.appendMessage(fauxAssistantMessage("\u200b \u200b"));
	f.manager.appendMessage(fauxAssistantMessage(fauxThinking("hidden")));
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	await shortcut.handler(f.ctx);
	await t.waitFor(() => assert.equal(requests.length, 1));
	assert.match(requestBody(requests[0]), /"text":"Latest Pie"/);
	assert.deepEqual(reads.mock.calls[0]?.arguments, [undefined, { images: "defer" }]);
	await f.run("play 2");
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.equal(requests[0]?.signal?.aborted, true);
	assert.match(requestBody(requests[1]), /"text":"Older"/);
	assert.equal(f.statuses.at(-1), "tts: synthesizing");
	await f.run("");
	assert.equal(requests[1]?.signal?.aborted, true);
	assert.equal(f.notices.at(-1)?.message, "TTS: stopped");
	await f.run("stop");
	assert.equal(f.notices.at(-1)?.message, "TTS: idle");
	await f.run("");
	await t.waitFor(() => assert.equal(requests.length, 3));
	await shortcut.handler(f.ctx);
	assert.equal(requests[2]?.signal?.aborted, true);
	assert.equal(f.statuses.at(-1), undefined);
	assert.equal(
		f.notices.some((item) => item.level === "error"),
		false,
	);
});

await test("Missing reply warning omits index for default /tts and names requested N > 1", async (t) => {
	const f = await fixture(t);
	await f.run("");
	await t.waitFor(() =>
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: no assistant reply to speak",
			level: "warning",
		}),
	);
	f.manager.appendMessage(fauxAssistantMessage("Only reply"));
	await f.run("play 3");
	await t.waitFor(() =>
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: no assistant reply 3 to speak",
			level: "warning",
		}),
	);
});

await test("Automatic readout skips headless, failed, aborted, blank and repeated replies and recovers from HTTP errors", async (t) => {
	const f = await fixture(t);
	// A synthesis error must not send the same text to the other available destinations.
	f.ctx.modelRegistry.getAll = () => [viaGoogle, gateway, google];
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(requestBody(init));
		return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
	});
	const event = {
		messages: [
			fauxAssistantMessage("New", { responseId: "one" }),
			fauxAssistantMessage(fauxThinking("hidden")),
		],
	};
	await f.emit("agent_end", event);
	await f.run("auto on");
	await f.emit("agent_end", event, { ...f.ctx, hasUI: false });
	for (const message of [
		fauxAssistantMessage("Oops", { stopReason: "error" }),
		fauxAssistantMessage("Stop", { stopReason: "aborted" }),
		fauxAssistantMessage("   "),
		...invisibleReplies.map((text) => fauxAssistantMessage(text)),
	]) {
		await f.emit("agent_end", { messages: [message] });
	}
	assert.equal(f.statuses.includes("tts: synthesizing"), false);
	await f.emit("agent_end", event);
	await t.waitFor(() => assert.equal(f.statuses.at(-1), "tts: auto"));
	await f.emit("agent_end", event);
	assert.equal(f.statuses.at(-1), "tts: auto");
	assert.equal(requests.length, 1);
	assert.match(requests[0] ?? "", /"text":"New"/);
	assert.deepEqual(
		f.notices.filter((item) => item.level === "error"),
		[{ level: "error", message: "TTS: Google TTS HTTP 503: Unavailable" }],
	);
});

function installPlayer(t: TestContext, dir: string, name: string, script: string): void {
	writeFileSync(join(dir, name), `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
	replaceEnv(t, "PATH", dir);
}

function installLongRunningPlayer(t: TestContext, dir: string) {
	const marker = join(dir, "playing");
	const stopped = join(dir, "stopped");
	installPlayer(
		t,
		dir,
		"mpv",
		`const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.writeFileSync(${JSON.stringify(stopped)}, "stopped");
  process.exit(0);
});
process.stdin.on("data", chunk => fs.appendFileSync(${JSON.stringify(marker)}, chunk));
setInterval(() => {}, 1000);`,
	);
	return { marker, stopped };
}

await test(
	"Explicit stop cancels a speaking host player before a failed tmux lookup settles",
	{ skip: process.platform === "win32" },
	async (t) => {
		const io = tmuxIO();
		io.output = `\t\n${local}`;
		const f = await fixture(t, undefined, io);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		t.mock.method(globalThis, "fetch", async () => audioResponse("audio/pcm", samples));
		f.manager.appendMessage(fauxAssistantMessage("Local"));
		try {
			await f.run("play");
			await t.waitFor(() => assert.ok(existsSync(marker)));
			assert.equal(f.statuses.at(-1), "tts: speaking");
			const lookup = Promise.withResolvers<string>();
			io.query = () => lookup.promise;
			const stop = f.run("stop");
			try {
				assert.equal(f.statuses.at(-1), undefined);
				await t.waitFor(() => assert.ok(existsSync(stopped)));
			} finally {
				lookup.reject(new Error("timeout"));
				await stop;
			}
			assert.deepEqual(f.notices.at(-1), {
				message: "TTS: PocketMux tmux lookup failed",
				level: "error",
			});
			assert.deepEqual(io.frames, []);
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"A player receives one WAV header and all samples in order; errors clear the status",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		const log = join(f.dir, "played");
		installPlayer(
			t,
			f.dir,
			"ffplay",
			`const fs = require("node:fs");
const buffers = [];
process.stdin.on("data", chunk => buffers.push(chunk));
process.stdin.on("end", () => {
  const wav = Buffer.concat(buffers);
  if (process.env.SDL_VIDEODRIVER !== "dummy" || process.env.PI_CODING_AGENT_DIR !== ${JSON.stringify(f.dir)}) process.exit(1);
  fs.appendFileSync(${JSON.stringify(log)}, wav);
  if (wav[44] === 3) process.exitCode = 1;
});`,
		);
		let order = 0;
		t.mock.method(globalThis, "fetch", async () => {
			const data = Buffer.from([++order, 0]);
			return new Response(
				audioEvent(audioPart("audio/pcm", data)) + audioEvent(audioPart("audio/pcm", samples)),
			);
		});
		f.manager.appendMessage(fauxAssistantMessage("One. ".repeat(2400) + "\n\nTwo."));
		await f.run("play");
		await t.waitFor(() => assert.equal(f.statuses.at(-1), undefined));
		const header = createWavHeader({ sampleRate: 24000, channels: 1 });
		assert.deepEqual(
			readFileSync(log),
			Buffer.concat([header, Buffer.from([1, 0]), samples, header, Buffer.from([2, 0]), samples]),
		);
		f.manager.appendMessage(fauxAssistantMessage("Three."));
		await f.run("play");
		await t.waitFor(() => assert.equal(f.statuses.at(-1), undefined));
		assert.equal(order, 3);
		assert.equal(f.notices.length, 1);
		assert.equal(f.notices[0]?.level, "error");
		assert.match(f.notices[0].message, /failed to play audio/);
	},
);

await test(
	"An early player exit during a backpressured write reports a playback error",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		installPlayer(t, f.dir, "mpv", "process.exit(1);");
		t.mock.method(globalThis, "fetch", async () =>
			audioResponse("audio/pcm", Buffer.alloc(1024 * 1024)),
		);
		f.manager.appendMessage(fauxAssistantMessage("Play"));
		await f.run("play");
		await t.waitFor(() => assert.equal(f.statuses.at(-1), undefined));
		assert.deepEqual(f.notices, [{ level: "error", message: "TTS: mpv failed to play audio" }]);
	},
);

async function silentAfterFirstChunk(t: TestContext) {
	let disconnected = false;
	const requests: Array<string | undefined> = [];
	const server = createServer((req, res) => {
		requests.push(req.url);
		req.resume();
		res.on("close", () => {
			disconnected = true;
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(audioEvent(audioPart("audio/l16; rate=24000; channels=1", samples)));
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	assert.ok(address !== null && typeof address !== "string");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		disconnected: () => disconnected,
	};
}

await test(
	"An early player exit aborts the pending SSE read without waiting for session cancellation",
	{ skip: process.platform === "win32", timeout: 5000 },
	async (t) => {
		const f = await fixture(t);
		const server = await silentAfterFirstChunk(t);
		installPlayer(t, f.dir, "mpv", "process.stdin.once('data', () => process.exit(0));");
		const requests = t.mock.method(globalThis, "fetch");
		const signal = AbortSignal.timeout(3000);
		await assert.rejects(
			playSpeech(["First"], {
				ctx: f.ctx,
				config: { ...DEFAULT_PI_TTS_CONFIG, baseUrl: server.baseUrl },
				signal,
				phase: () => undefined,
			}),
			/mpv failed to play audio/,
		);
		assert.equal(signal.aborted, false);
		assert.equal(requests.mock.calls[0]?.arguments[1]?.signal?.aborted, true);
		await t.waitFor(() => assert.ok(server.disconnected()));
	},
);

await test(
	"The first SSE chunk starts playback before EOF; shutdown closes the live request and player",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		const { baseUrl, requests, disconnected } = await silentAfterFirstChunk(t);
		saveTtsConfig({ baseUrl }, f.dir);
		await f.run("on");
		try {
			await f.emit("agent_end", {
				messages: [fauxAssistantMessage("First. ".repeat(300) + "\n\nSecond paragraph.")],
			});
			await t.waitFor(() => assert.deepEqual(readFileSync(marker).subarray(44), samples));
			assert.deepEqual(requests, ["/v1/models/gemini-3.8-flash-tts:streamGenerateContent?alt=sse"]);
			assert.equal(disconnected(), false);
			assert.equal(f.statuses.at(-1), "tts: speaking");
			await f.emit("session_shutdown");
			assert.equal(f.statuses.at(-1), undefined);
			await t.waitFor(() => assert.ok(disconnected() && existsSync(stopped)));
			assert.equal(
				f.notices.some((item) => item.level === "error"),
				false,
			);
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"Buffered fallback writes a private, sized WAV and cleans it up on stop",
	{ skip: process.platform === "win32" },
	async (t) => {
		const f = await fixture(t, '{"speed":1.5}');
		const marker = join(f.dir, "playing");
		if (process.platform !== "darwin") {
			writeFileSync(
				join(f.dir, "ffmpeg"),
				`#!${process.execPath}\nrequire('node:fs').copyFileSync(process.argv[process.argv.indexOf('-i')+1],process.argv.at(-1));\n`,
				{ mode: 0o700 },
			);
		}
		installPlayer(
			t,
			f.dir,
			process.platform === "darwin" ? "afplay" : "aplay",
			`require('node:fs').writeFileSync(${JSON.stringify(marker)},process.argv.at(-1));setInterval(()=>{},1000);`,
		);
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const writer = writable.getWriter();
		t.mock.method(globalThis, "fetch", async () => new Response(readable));
		f.manager.appendMessage(fauxAssistantMessage("Buffered"));
		try {
			await f.run("play");
			const wav = Buffer.concat([createWavHeader({ sampleRate: 16000, channels: 2 }), samples]);
			await writer.write(Buffer.from(audioEvent(audioPart("audio/wav", wav))));
			await writer.write(
				Buffer.from(audioEvent(audioPart("audio/pcm;rate=16000;channels=2", samples))),
			);
			assert.equal(f.statuses.at(-1), "tts: synthesizing");
			await writer.close();
			await t.waitFor(() => assert.ok(existsSync(marker)), { timeout: 5_000 });
			const path = readFileSync(marker, "utf8");
			assert.equal(f.statuses.at(-1), "tts: speaking");
			assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
			assert.equal(statSync(path).mode & 0o777, 0o600);
			const file = readFileSync(path);
			assert.equal(file.readUInt32LE(4), 44);
			assert.equal(file.readUInt16LE(22), 2);
			assert.equal(file.readUInt32LE(24), 16000);
			assert.equal(file.readUInt32LE(40), 8);
			assert.deepEqual(file.subarray(44), Buffer.concat([samples, samples]));
			await f.run("stop");
			await t.waitFor(() => assert.equal(existsSync(dirname(path)), false), { timeout: 5_000 });
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"Termux playback cleans up on abort and bounds hung info/stop service calls",
	{ skip: process.platform === "win32", timeout: 25_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const wav = Buffer.concat([createWavHeader({ sampleRate: 24000, channels: 1 }, 4), samples]);
		const runSubcase = async (
			st: TestContext,
			mode:
				| "normal"
				| "stop-ok"
				| "stop-hang"
				| "info-hang"
				| "poll-hang"
				| "group-kill"
				| "slow-info-stop-ok",
			abortAfterMs?: number,
		) => {
			const dir = temp(st);
			const stateFile = join(dir, "state.json");
			const stoppedFile = join(dir, "stopped");
			const startedFile = join(dir, "started");
			const cleanupStartedFile = join(dir, "cleanup-started");
			const helperPidFile = join(dir, "helper.pid");
			installPlayer(
				st,
				dir,
				"termux-media-player",
				`const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const mode = ${JSON.stringify(mode)};
const stateFile = ${JSON.stringify(stateFile)};
const stoppedFile = ${JSON.stringify(stoppedFile)};
const startedFile = ${JSON.stringify(startedFile)};
const cleanupStartedFile = ${JSON.stringify(cleanupStartedFile)};
const helperPidFile = ${JSON.stringify(helperPidFile)};
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  fs.writeFileSync(stateFile, JSON.stringify({ track, polls: 0 }));
  fs.writeFileSync(startedFile, track);
  process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
  process.exit(0);
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.polls += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (mode === "normal" && state.polls >= 2) {
    process.stdout.write("No track playing\\n");
    process.exit(0);
  }
  if (mode === "poll-hang" && state.polls === 1) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "info-hang" && state.polls >= 2) {
    fs.writeFileSync(cleanupStartedFile, "info");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "slow-info-stop-ok") {
    setTimeout(() => {
      process.stdout.write("Track: " + state.track + "\\n");
      process.exit(0);
    }, 1600);
    return;
  }
  process.stdout.write("Track: " + state.track + "\\n");
  fs.writeFileSync(startedFile, "polled:" + state.polls);
  process.exit(0);
}
if (cmd === "stop") {
  if (mode === "group-kill") {
    const helperFiredFile = ${JSON.stringify(join(dir, "helper-fired"))};
    const helper = spawn(process.execPath, ["-e", "const fs = require('node:fs'); process.on('SIGTERM', () => {}); setTimeout(() => fs.writeFileSync(" + JSON.stringify(helperFiredFile) + ", 'fired'), 3000);"], { stdio: "ignore" });
    fs.writeFileSync(helperPidFile, String(helper.pid));
    fs.writeFileSync(cleanupStartedFile, "stop");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "stop-hang") {
    fs.writeFileSync(cleanupStartedFile, "stop");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "slow-info-stop-ok") {
    setTimeout(() => {
      fs.writeFileSync(stoppedFile, "stopped");
      process.exit(0);
    }, 800);
    return;
  }
  fs.writeFileSync(stoppedFile, "stopped");
  process.exit(0);
}`,
			);
			const controller = new AbortController();
			const playback = playWavBuffer(wav, 1, controller.signal);
			if (abortAfterMs !== undefined) {
				const ready = () =>
					mode === "info-hang"
						? existsSync(startedFile) && readFileSync(startedFile, "utf8").startsWith("polled:")
						: existsSync(startedFile);
				await st.waitFor(() => assert.ok(ready()));
				const timer = setTimeout(() => controller.abort(), mode === "info-hang" ? 0 : abortAfterMs);
				st.after(() => clearTimeout(timer));
			}
			return { playback, stoppedFile, cleanupStartedFile, helperPidFile };
		};

		await t.test("normal completion", async (st) => {
			const normal = await runSubcase(st, "normal");
			await normal.playback;
			assert.equal(existsSync(normal.stoppedFile), false);
		});
		await t.test("stop succeeds on abort", async (st) => {
			const stopOk = await runSubcase(st, "stop-ok", 300);
			await assert.rejects(stopOk.playback, { name: "AbortError" });
			assert.equal(existsSync(stopOk.stoppedFile), true);
		});
		await t.test("cleanup stop keeps its own deadline after slow info", async (st) => {
			const slow = await runSubcase(st, "slow-info-stop-ok", 300);
			await assert.rejects(slow.playback, { name: "AbortError" });
			assert.equal(existsSync(slow.stoppedFile), true);
		});
		await t.test("hung stop is bounded", async (st) => {
			const stopHang = await runSubcase(st, "stop-hang", 300);
			const stopHangStart = performance.now();
			await assert.rejects(stopHang.playback, { name: "AbortError" });
			const stopHangElapsed = performance.now() - stopHangStart;
			assert.equal(existsSync(stopHang.cleanupStartedFile), true);
			assert.ok(stopHangElapsed < 6_000, `hung stop took ${stopHangElapsed.toFixed(0)}ms`);
		});
		await t.test("hung info cleanup is bounded", async (st) => {
			const infoHang = await runSubcase(st, "info-hang", 300);
			const infoHangStart = performance.now();
			await assert.rejects(infoHang.playback, { name: "AbortError" });
			const infoHangElapsed = performance.now() - infoHangStart;
			assert.equal(existsSync(infoHang.cleanupStartedFile), true);
			assert.ok(infoHangElapsed < 6_000, `hung info took ${infoHangElapsed.toFixed(0)}ms`);
		});
		await t.test("hung normal info poll times out and triggers cleanup", async (st) => {
			const pollHang = await runSubcase(st, "poll-hang");
			const pollHangStart = performance.now();
			await assert.rejects(pollHang.playback, /timed out|failed to play audio/i);
			const pollHangElapsed = performance.now() - pollHangStart;
			assert.equal(existsSync(pollHang.stoppedFile), true);
			assert.ok(pollHangElapsed < 6_000, `hung poll took ${pollHangElapsed.toFixed(0)}ms`);
		});
		await t.test("cleanup timeout kills the entire Termux process group", async (st) => {
			const groupKill = await runSubcase(st, "group-kill", 300);
			const helperFiredFile = join(dirname(groupKill.helperPidFile), "helper-fired");
			st.after(() => {
				if (existsSync(groupKill.helperPidFile)) {
					const pid = Number(readFileSync(groupKill.helperPidFile, "utf8"));
					if (Number.isInteger(pid) && pid > 0) {
						try {
							process.kill(pid, "SIGKILL");
						} catch {
							// Already exited.
						}
					}
				}
			});
			await assert.rejects(groupKill.playback, { name: "AbortError" });
			const helperPid = Number(readFileSync(groupKill.helperPidFile, "utf8"));
			assert.ok(Number.isInteger(helperPid) && helperPid > 0);
			await st.waitFor(
				() => {
					assert.throws(() => process.kill(helperPid, 0), { code: "ESRCH" });
				},
				{ timeout: 5_000 },
			);
			assert.equal(
				existsSync(helperFiredFile),
				false,
				"killed process-group helper must never run its delayed effect",
			);
		});
	},
);

await test(
	"Replacing TTS playback ignores stale abort failures and preserves the newer utterance status",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async (t) => {
		const f = await fixture(t);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		let requestNumber = 0;
		const firstAborted = Promise.withResolvers<null>();
		t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
			requestNumber += 1;
			if (requestNumber === 1) {
				init.signal?.addEventListener("abort", () => firstAborted.resolve(null), { once: true });
				return new Response(audioEvent(audioPart("audio/pcm", samples)));
			}
			return pendingResponse(init);
		});
		f.manager.appendMessage(fauxAssistantMessage("Older"));
		f.manager.appendMessage(fauxAssistantMessage("Newer"));
		try {
			await f.run("play 2");
			await t.waitFor(() => assert.ok(existsSync(marker)));
			assert.equal(f.statuses.at(-1), "tts: speaking");
			const beforeReplace = f.statuses.length;
			await f.run("play 1");
			await firstAborted.promise;
			await t.waitFor(() => assert.ok(existsSync(stopped)));
			assert.equal(f.statuses.at(-1), "tts: synthesizing");
			assert.equal(f.statuses.slice(beforeReplace).includes("tts: speaking"), false);
			assert.equal(f.statuses.slice(beforeReplace).includes(undefined), false);
			assert.deepEqual(
				f.notices.filter((item) => item.level === "error"),
				[],
			);
		} finally {
			await f.emit("session_shutdown");
		}
	},
);

await test(
	"Termux replacement serializes stop before the next play and skips superseded cleanup",
	{ skip: process.platform === "win32", timeout: 15_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const dir = temp(t);
		const eventsFile = join(dir, "events.log");
		const stateFile = join(dir, "state.json");
		const releaseFile = join(dir, "release-second");
		const holdFirstPlayFile = join(dir, "hold-first-play");
		const holdSecondPlayFile = join(dir, "hold-second-play");
		const hangSecondPlayFile = join(dir, "hang-second-play");
		const failSecondPlayFile = join(dir, "fail-second-play");
		const wav = Buffer.concat([createWavHeader({ sampleRate: 24000, channels: 1 }, 4), samples]);
		installPlayer(
			t,
			dir,
			"termux-media-player",
			`const fs = require("node:fs");
const path = require("node:path");
const eventsFile = ${JSON.stringify(eventsFile)};
const stateFile = ${JSON.stringify(stateFile)};
const releaseFile = ${JSON.stringify(releaseFile)};
const holdFirstPlayFile = ${JSON.stringify(holdFirstPlayFile)};
const holdSecondPlayFile = ${JSON.stringify(holdSecondPlayFile)};
const hangSecondPlayFile = ${JSON.stringify(hangSecondPlayFile)};
const failSecondPlayFile = ${JSON.stringify(failSecondPlayFile)};
const log = (line) => fs.appendFileSync(eventsFile, line + "\\n");
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { count: 0 };
  state.count += 1;
  if (state.count === 2 && fs.existsSync(failSecondPlayFile)) {
    fs.writeFileSync(stateFile, JSON.stringify(state));
    log("play:2:failed");
    process.stdout.write("Error\\n");
    process.exit(0);
  }
  if (state.count === 2 && fs.existsSync(hangSecondPlayFile)) {
    log("play:2:hung");
    setInterval(() => {}, 1000);
    return;
  }
  state.track = track;
  state.polls = 0;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  log("play:" + state.count + ":" + track);
  const finish = () => {
    process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
    process.exit(0);
  };
  const holdFile = state.count === 1 ? holdFirstPlayFile : holdSecondPlayFile;
  if (fs.existsSync(holdFile)) {
    const timer = setInterval(() => {
      if (!fs.existsSync(holdFile)) {
        clearInterval(timer);
        finish();
      }
    }, 10);
    return;
  }
  finish();
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.polls += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  log("info:" + state.count + ":" + state.polls);
  if (fs.existsSync(releaseFile) && state.count >= 2 && state.polls >= 2) {
    process.stdout.write("No track playing\\n");
    process.exit(0);
  }
  process.stdout.write("Track: " + state.track + "\\n");
  process.exit(0);
}
if (cmd === "stop") {
  const activeTrack = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")).track : "";
  log("stop:start");
  setTimeout(() => {
    log("stop:done");
    if (activeTrack) log("stopped:" + activeTrack);
    process.exit(0);
  }, 400);
}`,
		);
		const readEvents = () =>
			existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").trim().split("\n") : [];

		// Scenario A: a replacement started while the previous utterance's stop is in flight
		// must wait for stop to finish so the stale stop never silences the replacement track.
		const c1 = new AbortController();
		const p1 = playWavBuffer(wav, 1, c1.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))));
		c1.abort();
		await t.waitFor(() => assert.ok(readEvents().includes("stop:start")));
		const c2 = new AbortController();
		const p2 = playWavBuffer(wav, 1, c2.signal);
		await assert.rejects(p1, { name: "AbortError" });
		writeFileSync(releaseFile, "go");
		await p2;
		const eventsA = readEvents();
		const stopDoneIdx = eventsA.indexOf("stop:done");
		const play2Idx = eventsA.findIndex((line) => line.startsWith("play:2:"));
		assert.ok(stopDoneIdx >= 0 && play2Idx >= 0, eventsA.join(","));
		assert.ok(
			stopDoneIdx < play2Idx,
			`stale stop must complete before replacement play starts: ${eventsA.join(", ")}`,
		);

		// Scenario B: directly superseding an active utterance skips the old utterance's stop.
		rmSync(eventsFile);
		rmSync(stateFile);
		rmSync(releaseFile);
		const c3 = new AbortController();
		const p3 = playWavBuffer(wav, 1, c3.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))));
		c3.abort();
		const c4 = new AbortController();
		const p4 = playWavBuffer(wav, 1, c4.signal);
		await assert.rejects(p3, { name: "AbortError" });
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("play:2:"))));
		await new Promise((resolve) => {
			setTimeout(resolve, 300);
		});
		writeFileSync(releaseFile, "go");
		await p4;
		const eventsB = readEvents();
		const play2BIdx = eventsB.findIndex((line) => line.startsWith("play:2:"));
		assert.ok(play2BIdx >= 0, eventsB.join(","));
		assert.equal(
			eventsB.slice(play2BIdx).includes("stop:start"),
			false,
			`superseded utterance must not stop replacement track: ${eventsB.join(", ")}`,
		);

		// Scenario C: a replacement queued behind track 1 and canceled before it starts playing
		// must not strip cleanup ownership from track 1.
		rmSync(eventsFile);
		rmSync(stateFile);
		rmSync(releaseFile);
		writeFileSync(holdFirstPlayFile, "hold");
		const c5 = new AbortController();
		const p5 = playWavBuffer(wav, 1, c5.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("play:1:"))), {
			timeout: 5_000,
		});
		const c6 = new AbortController();
		let p6Settled = false;
		const p6 = playWavBuffer(wav, 1, c6.signal).finally(() => {
			p6Settled = true;
		});
		const p6Rejected = assert.rejects(p6, { name: "AbortError" });
		c6.abort();
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		assert.equal(
			p6Settled,
			false,
			"queued replacement must stay queued behind track 1 until track 1 releases",
		);
		c5.abort();
		rmSync(holdFirstPlayFile);
		await Promise.all([p6Rejected, assert.rejects(p5, { name: "AbortError" })]);
		const eventsC = readEvents();
		assert.equal(
			eventsC.some((line) => line.startsWith("play:2:")),
			false,
			`canceled queued replacement must not start: ${eventsC.join(", ")}`,
		);
		assert.ok(
			eventsC.includes("stop:done"),
			`track 1 must still be stopped after a queued replacement is canceled: ${eventsC.join(", ")}`,
		);

		// Scenario D: a replacement launch that fails without reporting "Now Playing:"
		// must leave cleanup ownership on track 1 so aborting track 1 still stops it.
		rmSync(eventsFile);
		rmSync(stateFile);
		writeFileSync(failSecondPlayFile, "fail");
		const c7 = new AbortController();
		const p7 = playWavBuffer(wav, 1, c7.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))));
		await assert.rejects(
			playWavBuffer(wav, 1, new AbortController().signal),
			/Termux could not start audio playback/,
		);
		c7.abort();
		await assert.rejects(p7, { name: "AbortError" });
		const eventsD = readEvents();
		assert.ok(eventsD.includes("play:2:failed"), eventsD.join(","));
		assert.ok(
			eventsD.includes("stop:done"),
			`track 1 must still be stopped after a failed replacement launch: ${eventsD.join(", ")}`,
		);

		// Scenario E: aborting play for track 2 after Android started track 2 (before "Now Playing:"
		// returned) must still stop track 2 via serialized info.includes(track).
		rmSync(eventsFile);
		rmSync(stateFile);
		rmSync(failSecondPlayFile);
		writeFileSync(holdSecondPlayFile, "hold");
		const c8 = new AbortController();
		const p8 = playWavBuffer(wav, 1, c8.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))));
		const c9 = new AbortController();
		const p9 = playWavBuffer(wav, 1, c9.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("play:2:"))));
		c9.abort();
		c8.abort();
		rmSync(holdSecondPlayFile);
		await Promise.all([
			assert.rejects(p9, { name: "AbortError" }),
			assert.rejects(p8, { name: "AbortError" }),
		]);
		const eventsE = readEvents();
		const play2Line = eventsE.find((line) => line.startsWith("play:2:"));
		assert.ok(play2Line !== undefined, eventsE.join(","));
		const track2 = play2Line.slice("play:2:".length);
		assert.equal(
			eventsE.filter((line) => line.startsWith("stopped:")).join(","),
			`stopped:${track2}`,
			`only track 2 should be stopped after Android started it before abort: ${eventsE.join(", ")}`,
		);

		// Scenario F: a hung replacement play must time out and free the transition queue
		// so the aborted utterance's serialized stop still completes without racing a slow play.
		rmSync(eventsFile);
		rmSync(stateFile);
		writeFileSync(hangSecondPlayFile, "hang");
		const c10 = new AbortController();
		const p10 = playWavBuffer(wav, 1, c10.signal);
		await t.waitFor(() => assert.ok(readEvents().some((line) => line.startsWith("info:1:1"))));
		c10.abort();
		const p10Check = assert.rejects(p10, { name: "AbortError" });
		void p10Check.catch(() => undefined);
		const c11 = new AbortController();
		const p11 = playWavBuffer(wav, 1, c11.signal);
		const p11Check = assert.rejects(p11, /Termux audio playback timed out while starting/);
		void p11Check.catch(() => undefined);
		try {
			await t.waitFor(() => assert.ok(readEvents().includes("play:2:hung")));
			await p10Check;
			const eventsF = readEvents();
			const play1Line = eventsF.find((line) => line.startsWith("play:1:"));
			assert.ok(play1Line !== undefined, eventsF.join(","));
			const track1 = play1Line.slice("play:1:".length);
			assert.ok(
				eventsF.includes(`stopped:${track1}`),
				`aborted utterance must still stop track 1 after hung replacement play times out: ${eventsF.join(", ")}`,
			);
			await p11Check;
		} finally {
			c11.abort();
			await p11Check.catch(() => undefined);
		}
	},
);

await test("Stale phase and completion callbacks from an aborted utterance never clobber the replacement", (t) => {
	const checkout = join(import.meta.dirname, "..");
	const agentDir = temp(t);
	const probeScript = [
		"import assert from 'node:assert/strict';",
		"import { registerHooks } from 'node:module';",
		"const stubUrl = 'data:text/javascript,' + encodeURIComponent(`",
		"  export function prepareSpeechText(text) { return text; }",
		"  export function splitSpeechChunks(text) { return text ? [text] : []; }",
		"  export function playSpeech(chunks, readout) {",
		"    const d = Promise.withResolvers();",
		"    globalThis.__ttsCalls.push({ chunks, readout, resolve: d.resolve, reject: d.reject });",
		"    return d.promise;",
		"  }",
		"`);",
		"globalThis.__ttsCalls = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (specifier === './tts-speech.ts' && context.parentURL?.endsWith('/extensions/tts.ts')) {",
		"      return { url: stubUrl, shortCircuit: true };",
		"    }",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const { default: tts } = await import('./extensions/tts.ts');",
		"let command;",
		"tts({",
		"  on() {},",
		"  registerShortcut() {},",
		"  registerCommand(_name, def) { command = def; },",
		"});",
		"const statuses = [];",
		"const notices = [];",
		"const entries = [",
		"  { type: 'message', message: { role: 'assistant', stopReason: 'stop', timestamp: 1, content: [{ type: 'text', text: 'First' }] } },",
		"  { type: 'message', message: { role: 'assistant', stopReason: 'stop', timestamp: 2, content: [{ type: 'text', text: 'Second' }] } },",
		"];",
		"const ctx = {",
		"  hasUI: true,",
		"  sessionManager: { getSessionId: () => 's1', getBranch: () => entries },",
		"  ui: {",
		"    theme: { fg: (_c, text) => text },",
		"    notify: (message, level) => notices.push({ message, level }),",
		"    setStatus: (_key, value) => statuses.push(value),",
		"  },",
		"};",
		"const waitCalls = async (n) => {",
		"  for (let i = 0; i < 100 && globalThis.__ttsCalls.length < n; i++) {",
		"    await new Promise((r) => setTimeout(r, 5));",
		"  }",
		"  assert.equal(globalThis.__ttsCalls.length, n);",
		"};",
		"await command.handler('play 2', ctx);",
		"await waitCalls(1);",
		"assert.equal(statuses.at(-1), 'tts: synthesizing');",
		"await command.handler('play 1', ctx);",
		"await waitCalls(2);",
		"const [first, second] = globalThis.__ttsCalls;",
		"const beforeFirstStale = statuses.length;",
		"first.readout.phase('speaking');",
		"first.reject(new Error('stale failure'));",
		"await new Promise((r) => setTimeout(r, 20));",
		"assert.deepEqual(statuses.slice(beforeFirstStale), [], 'stale phase must not overwrite replacement status');",
		"assert.deepEqual(notices, [], 'aborted utterance rejection must not emit an error notice');",
		"second.readout.phase('speaking');",
		"assert.equal(statuses.at(-1), 'tts: speaking');",
		"await command.handler('play 2', ctx);",
		"await waitCalls(3);",
		"const third = globalThis.__ttsCalls[2];",
		"third.readout.phase('speaking');",
		"assert.equal(statuses.at(-1), 'tts: speaking');",
		"const beforeSecondStale = statuses.length;",
		"second.readout.phase('synthesizing');",
		"second.resolve();",
		"await new Promise((r) => setTimeout(r, 20));",
		"assert.deepEqual(statuses.slice(beforeSecondStale), [], 'stale phase/completion must not revert replacement status');",
		"await command.handler('stop', ctx);",
		"const afterStop = statuses.length;",
		"third.readout.phase('speaking');",
		"third.resolve();",
		"await new Promise((r) => setTimeout(r, 20));",
		"assert.deepEqual(statuses.slice(afterStop), [], 'stale callbacks after stop must stay idle');",
		"assert.equal(statuses.at(-1), undefined);",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: checkout,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
});

await test("TTS uses per-session ctx.agentDir for config reads and writes", async (t) => {
	const globalDir = temp(t);
	const sessionDir = temp(t);
	replaceEnv(t, "TMUX", "");
	replaceEnv(t, "PI_CODING_AGENT_DIR", globalDir);
	writeFileSync(ttsConfigFile(sessionDir), JSON.stringify({ voice: "Kore", speed: 2 }));
	const loaded = await loadFactory(globalDir, tts);
	const extension = soleExtension(loaded);
	const command = commandFor(extension.commands, "tts");
	const manager = SessionManager.inMemory(sessionDir);
	const base = await offlineToolContext(sessionDir, "fixture", manager);
	const notices: string[] = [];
	const ctx: ExtensionContext & { agentDir: string } = {
		...base,
		agentDir: sessionDir,
		hasUI: true,
		ui: { ...base.ui, notify: (message) => notices.push(message) },
	};
	await command.handler("status", ctx);
	assert.match(notices.at(-1) ?? "", /Kore.*2x/);
	await command.handler("voice Puck", ctx);
	assert.equal(readTtsConfig(sessionDir).config.voice, "Puck");
	assert.equal(existsSync(ttsConfigFile(globalDir)), false);
});

await test("TTS guards async readout completion against a disposed UI context", async (t) => {
	const f = await fixture(t);
	f.manager.appendMessage(fauxAssistantMessage("Reply"));
	const rejected = Promise.withResolvers<null>();
	t.mock.method(globalThis, "fetch", async () => {
		queueMicrotask(() => rejected.resolve(null));
		return Response.json({ error: { message: "boom" } }, { status: 503 });
	});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));
	const disposedCtx: ExtensionContext = {
		...f.ctx,
		ui: {
			...f.ctx.ui,
			setStatus: () => {
				throw new Error("session disposed");
			},
			notify: () => {
				throw new Error("session disposed");
			},
		},
	};
	await f.command.handler("play", disposedCtx);
	await rejected.promise;
	await new Promise((resolve) => {
		setTimeout(resolve, 50);
	});
	assert.deepEqual(unhandled, []);
});

await test("TTS PocketMux auto status, custom voice guard, and play index bound <= 50", async (t) => {
	const io = tmuxIO();
	const f = await fixture(t, undefined, io);
	f.manager.appendMessage(fauxAssistantMessage("Reply"));
	await f.run("status");
	const pocketMuxStatus = f.notices.at(-1)?.message ?? "";
	assert.match(
		pocketMuxStatus,
		/^TTS: PocketMux · voice: Sulafat · speed: 1\.25x · model: gemini-3\.8-flash-tts · auto-readout: managed by PocketMux · shortcut: ctrl\+shift\+a$/,
	);
	assert.doesNotMatch(pocketMuxStatus, /idle|auto-readout: off/);
	await f.run("auto status");
	assert.match(f.notices.at(-1)?.message ?? "", /managed by PocketMux per workspace tab/);
	assert.deepEqual(io.frames, []);

	// Detached or control-only tmux panes fall back cleanly to reporting local session.auto.
	io.output = "/dev/ttys002\t/dev/ttys002\n";
	await f.run("auto status");
	assert.deepEqual(f.notices.at(-1), { message: "TTS auto-readout: off", level: "info" });
	io.output = `\t\n${local}`;
	await f.run("auto on");
	io.output = `/dev/ttys002\t/dev/ttys002\n${remote.replace("attached", "control-mode")}`;
	await f.run("auto status");
	assert.deepEqual(f.notices.at(-1), { message: "TTS auto-readout: on", level: "info" });
	io.output = `\t\n${local}`;
	await f.run("auto off");
	io.output = `\t\n${local}\n${remote}\n`;
	assert.deepEqual(io.frames, []);

	await f.run("play 50");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS to PocketMux");
	assert.equal(io.frames.length, 1);

	const beforeInvalidPlay = io.frames.length;
	await f.run("play 51");
	assert.equal(f.notices.at(-1)?.level, "warning");
	assert.match(f.notices.at(-1)?.message ?? "", /1-50.*51/);
	assert.equal(io.frames.length, beforeInvalidPlay);

	const send = await pocketMuxTarget(io);
	assert.ok(send);
	await assert.rejects(send({ action: "play", index: 51 }), /1-50/);
	await assert.rejects(send({ action: "config", voice: "voicekey_custom" }), /built-in voices/);
	assert.equal(io.frames.length, beforeInvalidPlay);

	await f.run("voice voicekey_custom");
	assert.equal(readTtsConfig(f.dir).config.voice, "voicekey_custom");
	assert.equal(f.notices.at(-1)?.level, "warning");
	assert.match(f.notices.at(-1)?.message ?? "", /built-in voices.*not sent to PocketMux/);
	assert.equal(io.frames.length, beforeInvalidPlay);

	await f.run("voice Sulafat");
	assert.equal(f.notices.at(-1)?.message, "Saved TTS voice Sulafat and sent it to PocketMux");
	assert.equal(io.frames.length, beforeInvalidPlay + 1);
	await f.run("auto");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS auto-readout toggle to PocketMux");
	await f.run("auto on");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS auto-readout on to PocketMux");
	await f.run("auto off");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS auto-readout off to PocketMux");
	await f.run("speed 1.75x");
	assert.equal(f.notices.at(-1)?.message, "Saved TTS speed 1.75x and sent it to PocketMux");
	assert.equal(io.frames.length, beforeInvalidPlay + 5);

	replaceEnv(t, "TMUX", "");
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	const hostManager = f.manager;
	for (let i = 0; i < 51; i++) {
		hostManager.appendMessage(fauxAssistantMessage(`Reply ${i}`));
	}
	await f.run("play 51");
	await t.waitFor(() => assert.equal(requests.length, 1));
	await f.emit("session_shutdown");
});

await test(
	"TTS session_shutdown awaits bounded Termux teardown before returning",
	{ skip: process.platform === "win32", timeout: 15_000 },
	async (t) => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform);
		Object.defineProperty(process, "platform", {
			configurable: true,
			enumerable: originalPlatform.enumerable ?? true,
			writable: false,
			value: "linux",
		});
		t.after(() => {
			Object.defineProperty(process, "platform", originalPlatform);
		});

		const runTermuxCase = async (st: TestContext, hangStop: boolean) => {
			const f = await fixture(st, '{"speed":1}');
			const stateFile = join(f.dir, "state.json");
			const polledFile = join(f.dir, "polled");
			const stoppedFile = join(f.dir, "stopped");
			installPlayer(
				st,
				f.dir,
				"termux-media-player",
				`const fs = require("node:fs");
const path = require("node:path");
const cmd = process.argv[2];
if (cmd === "play") {
  const track = path.basename(process.argv[3] || "");
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ track }));
  process.stdout.write("Now Playing: " + process.argv[3] + "\\n");
  process.exit(0);
}
if (cmd === "info") {
  const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
  fs.writeFileSync(${JSON.stringify(polledFile)}, state.track);
  process.stdout.write("Track: " + state.track + "\\n");
  process.exit(0);
}
if (cmd === "stop") {
  if (${JSON.stringify(hangStop)}) {
    process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(stoppedFile)}, "SIGTERM"));
    setInterval(() => {}, 1000);
    return;
  }
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(stoppedFile)}, "stopped");
    process.exit(0);
  }, 150);
}`,
			);
			t.mock.method(globalThis, "fetch", async () => audioResponse("audio/pcm", samples));
			f.manager.appendMessage(fauxAssistantMessage("Termux shutdown"));
			await f.run("play");
			await st.waitFor(() => assert.ok(existsSync(polledFile)), { timeout: 5_000 });
			const start = performance.now();
			await f.emit("session_shutdown");
			return { elapsed: performance.now() - start, stoppedFile };
		};

		await t.test("awaits completed stop before returning", async (st) => {
			const result = await runTermuxCase(st, false);
			assert.equal(existsSync(result.stoppedFile), true);
		});
		await t.test("bounds hung stop teardown", async (st) => {
			const result = await runTermuxCase(st, true);
			assert.equal(readFileSync(result.stoppedFile, "utf8"), "SIGTERM");
			assert.ok(result.elapsed < 6_000, `session_shutdown took ${result.elapsed.toFixed(0)}ms`);
		});
	},
);

await test("TTS reverse scans restore auto state and pick replies without allocating via toReversed()", async (t) => {
	const f = await fixture(t);
	const id = f.manager.getSessionId();
	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: true });
	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: false });
	f.manager.appendCustomEntry("fitch-kit-tts-auto", {
		sessionId: "foreign-session",
		enabled: false,
	});
	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: true });
	f.manager.appendCustomEntry("unrelated-entry", { ok: true });
	f.manager.appendMessage(fauxAssistantMessage("First reply"));
	f.manager.appendMessage(fauxAssistantMessage("Earlier snapshot", { responseId: "resp-2" }));
	f.manager.appendMessage(fauxAssistantMessage("Second reply", { responseId: "resp-2" }));
	f.manager.appendMessage(fauxAssistantMessage("Ignored error", { stopReason: "error" }));
	f.manager.appendMessage(fauxAssistantMessage("   "));

	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});

	let toReversedCalls = 0;
	const spyToReversed = <T>(items: T[]): T[] => {
		Object.defineProperty(items, "toReversed", {
			configurable: true,
			value() {
				toReversedCalls += 1;
				return [...items].reverse();
			},
		});
		return items;
	};
	const realGetBranch = f.manager.getBranch.bind(f.manager);
	t.mock.method(f.manager, "getBranch", (...args: Parameters<typeof f.manager.getBranch>) =>
		spyToReversed(realGetBranch(...args)),
	);

	await f.emit("session_start", { reason: "resume" });
	assert.equal(f.statuses.at(-1), "tts: auto");
	assert.equal(toReversedCalls, 0);

	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), "tts: auto");
	assert.equal(toReversedCalls, 0);

	const turnMessages = spyToReversed([
		fauxAssistantMessage("Turn earlier"),
		fauxAssistantMessage("Turn latest"),
		fauxAssistantMessage("   "),
	]);
	await f.emit("agent_end", { messages: turnMessages });
	await t.waitFor(() => assert.equal(requests.length, 1));
	assert.match(requestBody(requests[0]), /"text":"Turn latest"/);
	assert.equal(toReversedCalls, 0);

	f.manager.appendCustomEntry("fitch-kit-tts-auto", { sessionId: id, enabled: false });
	await f.emit("session_tree");
	assert.equal(f.statuses.at(-1), undefined);
	assert.equal(toReversedCalls, 0);

	await f.run("play");
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.match(requestBody(requests[1]), /"text":"Second reply"/);
	assert.equal(toReversedCalls, 0);

	await f.run("play 2");
	await t.waitFor(() => assert.equal(requests.length, 3));
	assert.match(requestBody(requests[2]), /"text":"First reply"/);
	assert.equal(toReversedCalls, 0);
	await f.emit("session_shutdown");
});
