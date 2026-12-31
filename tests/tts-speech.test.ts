import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	formatTtsRate,
	normalizeTtsRate,
	prepareSpeechText,
	splitSpeechChunks,
} from "../extensions/tts-speech.ts";
import { graphemeSegmenter, hasVisibleText, stripAnsi } from "../extensions/visible-text.ts";
import { invisibleReplies } from "./support/test-harness.test-support.ts";

await test("TTS rate normalization bounds, rounds and formats without trailing zeros", () => {
	const cases: ReadonlyArray<readonly [unknown, number | undefined]> = [
		[1.249, 1.25],
		["1.25", 1.25],
		["1.25x", 1.25],
		[" 1.249X ", 1.25],
		[".5", 0.5],
		["3X", 3],
		["1.005", 1.01],
		[Number.NaN, undefined],
		["", undefined],
		["3.001", undefined],
		["0.499", undefined],
		["1x2", undefined],
		["1e0", undefined],
		["NaN", undefined],
		["Infinity", undefined],
		["1.2.3", undefined],
	];
	for (const [input, expected] of cases) {
		assert.equal(normalizeTtsRate(input), expected, String(input));
	}
	assert.deepEqual([1, 1.25, 1.5].map(formatTtsRate), ["1x", "1.25x", "1.5x"]);
});

await test("prepareSpeechText normalizes Markdown, URLs, HTML, entities, code fences and invisible text", () => {
	const cases: ReadonlyArray<readonly [string, string, string]> = [
		[
			"mixed markdown, url queries and code blocks",
			[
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
			].join("\r\n"),
			"Pocket Mucks and Pie\nHello the docs\n\nPiKit old new\nexample.org.\nCode block omitted.\none\ntwo",
		],
		[
			"reference link in heading",
			"# [**PocketMux** *docs*][1]\n\n[1]: https://private.example/secret",
			"Pocket Mucks docs",
		],
		[
			"autolinks without query strings",
			"<https://a.example/q?a=1>,<https://b.example/path>",
			"a.example,b.example",
		],
		[
			"nested formatting, image alt and line break",
			"Read **[the *Pi* guide](https://a.org)** and ![diagram](img).  \n<https://example.org/x?s=2>",
			"Read the Pie guide and diagram.\nexample.org",
		],
		[
			"GFM table",
			"A | B\n--- | ---\n**Pi** | [docs](https://x.net)\n~~old~~ | `a &amp; b`",
			"A, B\nPie, docs\nold, a & b",
		],
		["nested lists", "- parent\n  - child\n    - **bold**", "parent\nchild\nbold"],
		[
			"indented long code block in list",
			"1. List\n\n       one\n       two\n       three\n\n   end",
			"List\n\nCode block omitted.\n\nend",
		],
		[
			"HTML blocks, comments and entities decoded once",
			"<!-- hi -->\n<div>private</div>\n\nA <b>B</b> &amp; C `&lt;Pi&gt;` &quot;Hi&quot; &#39; `&#x41;`",
			'A B & C <Pie> "Hi" \' A',
		],
		[
			"double-encoded entities and inline code operators",
			"fish & chips &amp;lt; `a < b && c > d`",
			"fish & chips &lt; a < b && c > d",
		],
		[
			"typographic and numeric HTML entities",
			"It&rsquo;s&nbsp;a &mdash; test&hellip; &nbsp;\t&#169; &#x1F30D;",
			"It’s a — test… © 🌍",
		],
		["strict entity decoding", "&copycat &copy; `&copycat`", "&copycat © &copycat"],
		["www autolink", "Visit www.example.com/path?key=SECRET.", "Visit www.example.com."],
		["balanced URL parens", "https://en.wikipedia.org/wiki/Pi_(number).", "en.wikipedia.org."],
		[
			"descriptive link text starting with URL",
			"[www.example.com/docs is the documentation](https://www.example.com/docs)",
			"www.example.com/docs is the documentation",
		],
		["formatted image alt", "![**bold** *alt*](img)", "bold alt"],
		["HTML br breaks", "one<br>two three<br />four", "one\ntwo three\nfour"],
		[
			"fence closed by longer marker",
			"Before\n  ```js\none\ntwo\nthree\n   ```` \t\nAfter",
			"Before\nCode block omitted.\nAfter",
		],
		[
			"unclosed long fence at EOF",
			"Before\n~~~sh\none\n\ntwo\nthree",
			"Before\nCode block omitted.",
		],
		[
			"nested fence markers",
			"````\none\n```\ntwo\n~~~\nthree\n`````\nAfter",
			"Code block omitted.\nAfter",
		],
		[
			"trailing text on fence does not close it",
			"~~~\none\n~~~ trailing text\ntwo\n~~~~\nAfter",
			"Code block omitted.\nAfter",
		],
		["short unclosed fence kept", "```ts\none\ntwo", "one\ntwo"],
		["short fence with blank line kept", "~~~sh\none\n\n two\n~~~~", "one\n\ntwo"],
		[
			"indented fence inside numbered list",
			"10. Example\n\n    ```ts\n    one\n    two\n    three\n    ```\nDone",
			"Example\n\nCode block omitted.\nDone",
		],
		["invisible-only code block", "```\n\u200b\n\u2063\n\u200c\n```", ""],
		["OSC 8 hyperlink", "\x1b]8;;https://example.com/path\x07Docs\x1b]8;;\x07", "Docs"],
		["terminal spacing mark kept", "\u065f", "\u065f"],
		["zero-width spacing mark stripped", "\u1734", ""],
	];
	for (const [label, input, expected] of cases) {
		assert.equal(prepareSpeechText(input), expected, label);
	}
	for (const text of invisibleReplies) {
		assert.equal(prepareSpeechText(text), "");
	}
});

await test("splitSpeechChunks splits cleanly across paragraphs, words, CJK punctuation and graphemes", () => {
	const cases: ReadonlyArray<readonly [string, number | undefined, string[]]> = [
		["One. Two.\n\nThree. Four. Five.", 13, ["One. Two.", "Three. Four.", "Five."]],
		["abc defghijklmnop", 5, ["abc", "defgh", "ijklm", "nop"]],
		["  ", undefined, []],
		["👩‍💻", undefined, ["👩‍💻"]],
		["\u200b\u200bHi\u2063\u2063", 2, ["Hi"]],
		["👩‍💻👩‍💻", 5, ["👩‍💻", "👩‍💻"]],
		["a👩‍💻b", 2, ["a", "👩‍💻", "b"]],
		["你好。世界。再见。", 5, ["你好。", "世界。", "再见。"]],
		["第一句；第二句！第三句？", 5, ["第一句；", "第二句！", "第三句？"]],
	];
	for (const [input, maxChars, expected] of cases) {
		assert.deepEqual(splitSpeechChunks(input, maxChars), expected, JSON.stringify(input));
	}
	for (const text of invisibleReplies) {
		assert.deepEqual(splitSpeechChunks(text), []);
		assert.deepEqual(splitSpeechChunks(text, 2), []);
	}
	assert.throws(() => splitSpeechChunks("a", 0), RangeError);
	const ordinary = "long paragraph sentence. ".repeat(300);
	assert.deepEqual(splitSpeechChunks(ordinary), [ordinary.trim()]);
	const long = ordinary.repeat(3);
	const chunks = splitSpeechChunks(long);
	assert.ok(chunks.every((chunk) => chunk.length <= 12_000 && chunk.endsWith(".")));
	assert.equal(chunks.join(" "), long.trim());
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
	assert.equal(hasVisibleText("\u065f"), true, "U+065F is a terminal spacing mark");
	assert.equal(hasVisibleText("\u1734"), false, "U+1734 is zero width");
	const codePointLabel = (codePoint: number) =>
		`U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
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
