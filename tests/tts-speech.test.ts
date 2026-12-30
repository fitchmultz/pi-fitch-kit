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
