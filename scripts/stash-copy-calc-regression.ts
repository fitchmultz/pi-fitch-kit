#!/usr/bin/env node
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { hash } from "node:crypto";
import { on, once } from "node:events";
import fs, {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
	DefaultResourceLoader,
	initTheme,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	CombinedAutocompleteProvider,
	getKeybindings,
	getNativeClipboard,
	KeybindingsManager,
	matchesKey,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	CALCULATOR_DESCRIPTION,
	CALCULATOR_EXPRESSION_DESCRIPTION,
	evaluateExpression,
} from "../extensions/calculator-eval.ts";
import calculator from "../extensions/calculator.ts";
import {
	collectCopyableMessages,
	collectProjectedMessages,
	getMostRecentUserMessage,
	latestCopyableMessage,
} from "../extensions/copy-message-content.ts";
import { CopyMessagePickerState } from "../extensions/copy-message-state.ts";
import { EXECUTION_CWD_CHANGED_EVENT } from "../extensions/execution-cwd.ts";
import stash from "../extensions/stash.ts";
import type { DeferredImageOptions } from "../extensions/session-entries.ts";
import { stripAnsi } from "../extensions/visible-text.ts";
import {
	commandFor,
	drivenHandlers,
	invisibleReplies,
	loadFactory,
	offlineToolContext,
	requireRecord,
	soleExtension,
} from "./test-harness.ts";

const root = resolve(import.meta.dirname, "..");
initTheme("dark", false);

const readStoredDrafts = (file: string): unknown =>
	requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash").drafts;

type StashCtxOptions = {
	hasUI?: boolean;
	mode?: "tui" | "rpc" | "print";
	ui?: object;
};

type StashHarnessOptions = {
	prefix: string;
	cwdName?: string;
	ui?: object;
};

async function stashHarness(t: TestContext, options: StashHarnessOptions) {
	const temp = mkdtempSync(join(tmpdir(), options.prefix));
	const agentDir = join(temp, "agent");
	const cwd = join(temp, options.cwdName ?? "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => {
		rmSync(temp, { recursive: true, force: true });
	});
	const loaded = await loadFactory(agentDir, stash);
	const stashExt = soleExtension(loaded);
	const stashCmd = commandFor(stashExt.commands, "stash");
	const stashListCmd = commandFor(stashExt.commands, "stash-list");
	const file = join(agentDir, "pi-stash", `${hash("sha256", cwd, "hex").slice(0, 16)}.json`);
	const manager = SessionManager.inMemory(cwd);
	const baseCtx = await offlineToolContext(cwd, "fixture", manager);
	const notices: Array<{ message: string; level: string | undefined }> = [];
	const makeCtx = (ctxOptions: StashCtxOptions = {}) => ({
		...baseCtx,
		cwd,
		agentDir,
		hasUI: ctxOptions.hasUI ?? true,
		mode: ctxOptions.mode ?? "tui",
		sessionManager: manager,
		ui: {
			...baseCtx.ui,
			theme: baseCtx.ui.theme,
			getEditorText: () => "",
			setEditorText: () => undefined,
			pasteToEditor: () => undefined,
			setStatus: () => undefined,
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
			confirm: async () => true,
			...options.ui,
			...ctxOptions.ui,
		},
	});
	for (const handler of drivenHandlers(stashExt).session_start ?? []) {
		await handler({}, makeCtx());
	}
	t.after(async () => {
		for (const handler of drivenHandlers(stashExt).session_shutdown ?? []) {
			await handler({}, makeCtx());
		}
	});
	return {
		temp,
		agentDir,
		cwd,
		file,
		stashExt,
		stashCmd,
		stashListCmd,
		manager,
		baseCtx,
		notices,
		makeCtx,
	};
}

await test("calculator is registered for on-demand discovery", async () => {
	const extension = soleExtension(await loadFactory(root, calculator));
	const definition = extension.tools.get("calculator")?.definition;
	assert.ok(definition);
	assert.equal(definition.exposure, "deferred");
	assert.equal(definition.description, CALCULATOR_DESCRIPTION);
	const expression = requireRecord(
		requireRecord(definition.parameters, "calculator parameters").properties,
		"calculator properties",
	).expression;
	assert.equal(
		requireRecord(expression, "calculator expression").description,
		CALCULATOR_EXPRESSION_DESCRIPTION,
	);
});

await test("calculator evaluates 40-digit decimals, exact sparse sums, statistics, arrays, and safety bounds", () => {
	assert.equal(evaluateExpression("0.1 + 0.2").value, "0.3");
	assert.equal(evaluateExpression("sin(1)").value, "0.8414709848078965066525023216302989996226");
	assert.equal(evaluateExpression("cos(1)").value, "0.5403023058681397174009366074429766037323");
	assert.equal(evaluateExpression("log(2)").value, "0.6931471805599453094172321214581765680755");
	assert.equal(evaluateExpression("PI").value, "3.141592653589793238462643383279502884197");
	assert.equal(
		evaluateExpression("radians(90)").value,
		"1.570796326794896619231321691639751442099",
	);
	assert.equal(evaluateExpression("E").value, "2.718281828459045235360287471352662497757");
	assert.equal(evaluateExpression("sum([1e100, 1, -1e100])").value, "1");
	assert.equal(evaluateExpression("roundTo(2.345, 2)").value, "2.35");
	assert.equal(evaluateExpression("percent(12.5, 80)").value, "10");
	assert.equal(evaluateExpression("median([10, 2, 6, 4])").value, "5");
	assert.deepEqual(evaluateExpression("[2 + 2, 3 ** 4]").value, ["4", "81"]);
	assert.equal(evaluateExpression("5!").value, "120");
	assert.throws(() => evaluateExpression("1 / 0"), /division by zero/);
	assert.throws(() => evaluateExpression("1; 2"), /multiple expressions/);
	assert.throws(() => evaluateExpression("1 /* comment */ + 2"), /comments/);
	assert.throws(() => evaluateExpression("1.2.3"), {
		message: /^Invalid expression: Expected EOF$/,
	});
	assert.throws(() => evaluateExpression("(42 + 4"), {
		message: /^Invalid expression: Expected \)$/,
	});
	assert.throws(() => evaluateExpression("1001!"), /factorial operand too large/);
	assert.throws(
		() => evaluateExpression("[[1]]"),
		/Nested arrays are not supported; return a flat array of numbers/,
	);
	const atan = evaluateExpression("atan2(1, 1)").value;
	assert.equal(typeof atan === "string" && atan.startsWith("0.78539816"), true);
	assert.equal(evaluateExpression("hypot(3, 4)").value, "5");
	assert.equal(evaluateExpression("min(3, 1, 2)").value, "1");
	assert.equal(evaluateExpression("max([3, 1, 2])").value, "3");
	assert.equal(evaluateExpression("abs(-5)").value, "5");
	assert.equal(evaluateExpression("ceil(1.2)").value, "2");
	assert.equal(evaluateExpression("floor(1.8)").value, "1");
	assert.equal(evaluateExpression("round(2.5)").value, "3");
});

await test("copy-message skips invisible assistant replies and preserves visible text verbatim", () => {
	const visible = " \u200b\x1b[32mDone 👩‍💻\x1b[0m\n";
	const entries = [visible, ...invisibleReplies].map((text) => ({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }] },
	}));
	const messages = collectCopyableMessages({ sessionManager: { getBranch: () => entries } });
	assert.deepEqual(
		messages.map((message) => message.text),
		[visible],
	);
});

const copyTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};
const copyKeys = new KeybindingsManager(TUI_KEYBINDINGS);
const altA = "\x1b[97;3u";
const altC = "\x1b[99;3u";

function mouse(type: "press" | "release" | "click", x: number, y: number, width: number) {
	return {
		type,
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: 20,
		shift: false,
		alt: false,
		ctrl: false,
	} as const;
}

function copyHistory() {
	const entries = [
		{ type: "message", message: { role: "user", content: "[tool] user text" } },
		{ type: "message", message: { role: "system", content: "system" } },
		{ type: "message", message: { role: "toolResult", content: "match tool" } },
		{ type: "message", message: { role: "bashExecution", command: "pwd", output: "root" } },
		{ type: "message", message: { role: "assistant", content: "reply" } },
		{ type: "custom_message", display: false, content: "private" },
		{ type: "custom_message", display: true, content: "match custom" },
		{ type: "branch_summary", summary: "branch" },
		{ type: "compaction", summary: "compacted" },
		{ type: "message", message: { role: "future", content: "future" } },
		{ type: "message", message: { content: "role missing" } },
	];
	return collectCopyableMessages({ sessionManager: { getBranch: () => entries } });
}

await test("copy-message allows only chat by default and separates tools from all other roles", () => {
	const messages = copyHistory();
	const state = new CopyMessagePickerState(messages);
	const roles = () => state.visibleMessages.map((message) => message.role);
	assert.deepEqual(roles(), ["user", "assistant"]);
	assert.equal(state.visibleMessages[0]?.text, "[tool] user text");
	state.handleInput(altC, copyKeys);
	assert.deepEqual(roles(), [
		"user",
		"assistant",
		"custom",
		"branchSummary",
		"compactionSummary",
		"future",
		"message",
	]);
	state.handleInput("\x14", copyKeys);
	assert.deepEqual(roles(), [
		"user",
		"toolResult",
		"bashExecution",
		"assistant",
		"custom",
		"branchSummary",
		"compactionSummary",
		"future",
		"message",
	]);
	state.handleInput(altA, copyKeys);
	assert.deepEqual(roles(), ["user", "assistant"]);
	state.handleInput("\x14", copyKeys);
	assert.deepEqual(roles(), ["user", "toolResult", "bashExecution", "assistant"]);
	state.handleInput(altA, copyKeys);
	assert.deepEqual(state.visibleMessages, messages);
	state.handleInput("\x15", copyKeys);
	state.handleInput(altA, copyKeys);
	assert.deepEqual(state.visibleMessages, messages);
});

await test("copy-message uses only present buckets for both the title action and Alt+A", () => {
	for (const [role, key] of [
		["assistant", "\x01"],
		["user", "\x15"],
		["custom", altC],
		["toolResult", "\x14"],
	] as const) {
		const messages = copyHistory().filter(
			(message) =>
				["user", "assistant", "custom", "toolResult"].includes(message.role) &&
				message.role !== role,
		);
		const state = new CopyMessagePickerState(messages, "raw", true);
		state.handleInput(key, copyKeys);
		assert.match(state.render(80, copyTheme, copyKeys)[0] ?? "", /Alt\+A chat only/);
		state.handleInput(altA, copyKeys);
		assert.deepEqual(
			state.visibleMessages,
			messages.filter((message) => ["user", "assistant"].includes(message.role)),
		);
	}
	const chat = new CopyMessagePickerState(
		copyHistory().filter((message) => message.role === "user"),
	);
	assert.equal(chat.render(80, copyTheme, copyKeys)[0], "Copy message");
	chat.handleInput("\x15", copyKeys);
	assert.match(chat.render(80, copyTheme, copyKeys)[0] ?? "", /1 hidden/);
	chat.handleInput(altA, copyKeys);
	assert.equal(chat.positionLabel(), "1/1");
});

await test("copy-message title pill has exact click bounds, separate from list row 2 at every width", () => {
	const state = new CopyMessagePickerState(copyHistory());
	for (const width of [80, 48, 28]) {
		const render = () => state.render(width, copyTheme, copyKeys, "fullscreen");
		const lines = render();
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		const title = lines[0] ?? "";
		const start = title.indexOf("[");
		const end = title.indexOf("]") + 1;
		assert.ok(start > 0 && end > start, title);
		assert.match(title, /7 hidden/);
		assert.match(lines[2] ?? "", /1\. user/);
		const press = (x: number, y = 0) => state.handleMouse(mouse("press", x, y, width));
		const click = (x: number, y = 0) => state.handleMouse(mouse("click", x, y, width));
		assert.equal(click(start), "none");
		press(start - 1);
		assert.equal(click(start), "none");
		press(start - 1);
		assert.equal(click(start - 1, 2), "none");
		press(start);
		assert.equal(click(end), "none");
		assert.equal(press(start), "render");
		assert.equal(click(start, 2), "none");
		assert.equal(state.visibleMessages.length, 2);
		assert.equal(press(start, 2), "render");
		// Pi sends only a release when the pointer moves to a different terminal cell.
		assert.equal(state.handleMouse(mouse("release", start, 0, width)), "none");
		assert.equal(state.visibleMessages.length, 2);
		press(start);
		assert.equal(click(end - 1), "render");
		assert.equal(state.visibleMessages.length, 9);
		const expanded = render();
		assert.equal(
			expanded.length,
			lines.length,
			"Pi anchors the picker at the bottom of the screen",
		);
		assert.match(expanded[0] ?? "", /chat only|\[all\]/);
		press(start);
		assert.equal(click(start), "render");
		assert.equal(state.visibleMessages.length, 2);
	}
});

await test("copy-message preserves the screen row and object identity across filters and search", () => {
	const messages = Array.from({ length: 40 }, (_, i) => ({
		id: "unknown",
		role: i % 2 === 0 ? "toolResult" : "assistant",
		text: `entry ${i}`,
	}));
	const state = new CopyMessagePickerState(messages);
	const row = () => state.render(80, copyTheme, copyKeys).findIndex((line) => line.startsWith("→"));
	assert.equal(row(), 9);
	for (let i = 0; i < 4; i++) {
		state.handleInput("\x1b[A", copyKeys);
	}
	assert.equal(row(), 5);
	assert.equal(state.selectedMessage(), messages[31]);
	state.handleInput(altA, copyKeys);
	assert.equal(state.selectedMessage(), messages[31]);
	assert.equal(row(), 5);
	state.handleInput("\x1b[A", copyKeys);
	state.handleInput(altA, copyKeys);
	assert.equal(state.selectedMessage(), messages[29]);
	state.handleInput(altA, copyKeys);
	state.handleInput("\x1b[H", copyKeys);
	state.handleInput(altA, copyKeys);
	assert.equal(state.selectedMessage(), messages[1]);
	state.handleInput("\t", copyKeys);
	state.handleInput("\x1b[109;3u", copyKeys);
	state.handleInput("8", copyKeys);
	assert.match(
		state.render(80, copyTheme, copyKeys)[2] ?? "",
		/No matching user or assistant messages \(4 hidden: Alt\+A for all\)/,
	);
	assert.doesNotMatch(state.render(80, copyTheme, copyKeys)[0] ?? "", /20 hidden/);
	state.handleInput(altA, copyKeys);
	assert.equal(state.positionLabel(), "4/4");
	assert.equal(state.search, "8");
	assert.equal(state.peek, true);
	assert.equal(state.format, "metadata");
	state.handleInput("\x7f", copyKeys);
	assert.equal(state.selectedMessage(), messages[1]);
});

await test("copy-message recovers from an empty chat by key or click and counts only hidden matches", () => {
	const state = new CopyMessagePickerState(
		copyHistory().filter((message) => !["user", "assistant"].includes(message.role)),
	);
	const render = () => state.render(80, copyTheme, copyKeys);
	assert.equal(state.positionLabel(), "0/0");
	assert.equal(state.handleInput("\r", copyKeys), "none");
	assert.match(render()[2] ?? "", /No user or assistant messages \(7 hidden: Alt\+A for all\)/);
	const x = render()[0]?.indexOf("[") ?? -1;
	state.handleMouse(mouse("press", x, 0, 80));
	assert.equal(state.handleMouse(mouse("click", x, 0, 80)), "render");
	assert.equal(state.positionLabel(), "7/7");
	state.handleInput(altA, copyKeys);
	state.handleInput("\x1b[200~match\x1b[201~", copyKeys);
	assert.match(render()[2] ?? "", /2 hidden/);
	state.handleInput("z", copyKeys);
	assert.equal(render()[2], "No messages match search.");
	state.handleInput("\x7f", copyKeys);
	state.handleInput(altA, copyKeys);
	assert.equal(state.positionLabel(), "2/2");
});

await test("copy-message keeps filters, format and help readable at 80 columns", () => {
	const messages = Array.from({ length: 1000 }, (_, i) => ({
		id: String(i),
		role: "user",
		text: "chat",
	}));
	const state = new CopyMessagePickerState(
		[...messages, { id: "extra", role: "custom", text: "notice" }],
		"metadata",
	);
	const lines = state.render(80, copyTheme, copyKeys);
	assert.match(lines.join("\n"), /\(1000\/1000\).*other.*filter.*meta/);
	for (const hint of [
		"Alt+A all",
		"Ctrl+U/A/T filters",
		"Alt+C other",
		"Tab peek",
		"Alt+M meta",
		"Home/End jump",
	]) {
		assert.ok(
			lines.some((line) => line.includes(hint)),
			hint,
		);
	}
});

await test("copy-message matches the title action in help when every present bucket is visible", () => {
	const state = new CopyMessagePickerState(copyHistory(), "raw", true);
	const lines = state.render(80, copyTheme, copyKeys);
	assert.match(lines[0] ?? "", /Alt\+A chat only/);
	assert.ok(lines.some((line) => line.includes("Alt+A chat")));
	assert.ok(!lines.some((line) => line.includes("Alt+A all")));
});

await test("copy-message caches compact previews per message across renders", () => {
	let reads = 0;
	const message = { id: "cached", role: "user", text: "" };
	Object.defineProperty(message, "text", {
		configurable: true,
		get() {
			reads += 1;
			return "large body\n".repeat(100);
		},
	});
	const state = new CopyMessagePickerState([message]);
	state.render(120, copyTheme, copyKeys);
	state.render(120, copyTheme, copyKeys);
	state.render(120, copyTheme, copyKeys);
	assert.equal(reads, 1);
});

await test("copy-message bounds peek at 80x24 and keeps its truncation notice visible", () => {
	const body = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n");
	const state = new CopyMessagePickerState([{ id: "1", role: "assistant", text: body }]);
	state.handleInput("\t", copyKeys);
	const unbounded = state.render(80, copyTheme, copyKeys);
	const visibleBodyLines = (lines: readonly string[]): number =>
		lines.filter((line) => /^  line \d+$/.test(line)).length;
	assert.equal(visibleBodyLines(unbounded), 16);
	const bounded = state.render(80, copyTheme, copyKeys, "regular", 24);
	assert.ok(bounded.length <= 21, `expected at most 21 rows, got ${bounded.length}`);
	assert.ok(visibleBodyLines(bounded) < 16);
	const text = bounded.join("\n");
	assert.match(text, /Peek raw assistant message/);
	assert.match(text, /… more wrapped lines|… \d+ more wrapped lines/);
	assert.match(text, /\(1\/1\)/);
	assert.match(text, /Tab peek/);
	assert.match(text, /Alt\+M meta/);
});

await test("copy-message shrinks the list window to keep peek chrome visible on short viewports", () => {
	const messages = Array.from({ length: 8 }, (_, index) => ({
		id: String(index),
		role: "user",
		text:
			index === 7
				? Array.from({ length: 40 }, (_entry, line) => `line ${line + 1}`).join("\n")
				: "short",
	}));
	const state = new CopyMessagePickerState(messages);
	state.handleInput("\t", copyKeys);
	const rows = 18;
	const lines = state.render(80, copyTheme, copyKeys, "regular", rows);
	const text = lines.join("\n");
	assert.ok(
		lines.length <= rows - 3,
		`expected picker to stay within ${rows - 3} rows, got ${lines.length}`,
	);
	assert.match(text, /Peek raw user message/);
	assert.match(text, /… more wrapped lines|… \d+ more wrapped lines/);
	assert.match(text, /\(8\/8\)/);
	assert.match(text, /Tab peek/);
	assert.ok(
		lines.some((line) => line.startsWith("→ 8.")),
		"selected message must remain visible after shrinking the list",
	);
	for (const shortRows of [13, 17]) {
		const shortLines = state.render(80, copyTheme, copyKeys, "regular", shortRows);
		const shortText = shortLines.join("\n");
		const bodyLines = shortLines.filter((line) => /^  line \d+$/.test(line)).length;
		assert.ok(
			shortLines.length <= shortRows - 3,
			`expected picker to stay within ${shortRows - 3} rows at ${shortRows} rows, got ${shortLines.length}`,
		);
		assert.ok(
			bodyLines >= 2,
			`expected at least 2 Peek content lines at ${shortRows} rows, got ${bodyLines}`,
		);
		assert.match(shortText, /Peek raw user message/);
		assert.match(shortText, /\(8\/8\)/);
		assert.ok(
			shortLines.some((line) => line.startsWith("→ 8.")),
			`selected message must remain visible at ${shortRows} rows`,
		);
	}
});

await test("copy-message copies the pressed row when a taller peek shifts the picker under the pointer", () => {
	const state = new CopyMessagePickerState([
		{ id: "first", role: "user", text: "first line\nsecond line" },
		{ id: "last", role: "assistant", text: "short" },
	]);
	state.handleInput("\t", copyKeys);
	const before = state.render(80, copyTheme, copyKeys, "fullscreen");
	const press = mouse("press", 4, 2, 80);
	assert.equal(state.handleMouse(press), "render");
	const after = state.render(80, copyTheme, copyKeys, "fullscreen");
	const y = press.y + after.length - before.length;
	assert.match(after[y] ?? "", /2\. assistant/);
	assert.equal(state.handleMouse({ ...press, type: "click", y }), "copy");
	assert.equal(state.selectedCopyText(), "first line\nsecond line");
	assert.equal(state.handleMouse(mouse("click", 4, 3, 80)), "copy");
	assert.equal(state.selectedCopyText(), "short");
});

await test("copy-message copies a pressed list row even when a shrinking peek puts the pill under the pointer", () => {
	const state = new CopyMessagePickerState([
		{ id: "first", role: "user", text: "short" },
		{ id: "extra", role: "custom", text: "notice" },
		{ id: "last", role: "assistant", text: "one\ntwo\nthree" },
	]);
	state.handleInput("\t", copyKeys);
	const before = state.render(80, copyTheme, copyKeys, "fullscreen");
	const x = before[0]?.indexOf("[") ?? -1;
	assert.ok(x > 0);
	const press = mouse("press", x, 2, 80);
	assert.equal(state.handleMouse(press), "render");
	const after = state.render(80, copyTheme, copyKeys, "fullscreen");
	const y = press.y + after.length - before.length;
	assert.equal(y, 0);
	assert.equal(after[y]?.[x], "[");
	assert.equal(state.handleMouse({ ...press, type: "click", y }), "copy");
	assert.equal(state.selectedCopyText(), "short");
	assert.equal(state.visibleMessages.length, 2);
});

await test("copy-message preserves visible window on mouse press-and-click (>8 messages) and defers branch images", () => {
	const messages = Array.from({ length: 20 }, (_, index) => ({
		id: `m-${index + 1}`,
		role: index % 2 === 0 ? "user" : "assistant",
		timestamp: "2026-12-04T12:00:00.000Z",
		text: `message-${index + 1}`,
	}));
	const state = new CopyMessagePickerState(messages);
	const initialLines = state.render(100, copyTheme, copyKeys);
	assert.match(initialLines[2] ?? "", /13\..*message-13/);
	assert.equal(state.selectedMessage()?.text, "message-20");

	assert.equal(state.handleMouse(mouse("press", 4, 2, 100)), "render");
	const afterPressLines = state.render(100, copyTheme, copyKeys);
	assert.match(
		afterPressLines[2] ?? "",
		/→ 13\..*message-13/,
		"visible window must stay anchored when clicking an already-visible message",
	);
	assert.equal(state.handleMouse(mouse("click", 4, 2, 100)), "copy");
	assert.equal(state.selectedCopyText(), "message-13");

	const branchCalls: Array<[string | undefined, DeferredImageOptions | undefined]> = [];
	const deferredCtx = {
		sessionManager: {
			getBranch: (fromId?: string, options?: DeferredImageOptions) => {
				branchCalls.push([fromId, options]);
				return [
					{
						type: "message",
						id: "u-1",
						timestamp: "2026-12-04T12:00:00.000Z",
						message: {
							role: "user",
							content: [
								{ type: "text", text: "hello world" },
								{ type: "image", mimeType: "image/png", data: "" },
							],
						},
					},
				];
			},
		},
	};
	assert.equal(collectCopyableMessages(deferredCtx)[0]?.text, "hello world");
	const recent = getMostRecentUserMessage(deferredCtx);
	assert.equal(recent.kind, "message");
	assert.deepEqual(branchCalls, [
		[undefined, { images: "defer" }],
		[undefined, { images: "defer" }],
	]);
});

await test(
	"stash serializes independent writers without losing drafts",
	{ timeout: 30_000 },
	async (t) => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-stash-writers-"));
		const children = Array.from({ length: 4 }, () =>
			fork(join(import.meta.dirname, "stash-process-fixture.ts"), [], {
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				stdio: ["ignore", "inherit", "inherit", "ipc"],
			}),
		);
		t.after(async () => {
			await Promise.all(
				children.map(async (child) => {
					if (child.exitCode === null && child.signalCode === null) {
						const closed = once(child, "close");
						child.kill();
						await closed;
					}
				}),
			);
			rmSync(agentDir, { recursive: true, force: true });
		});
		const responses = children.map((child) =>
			on(child, "message", { signal: t.signal, close: ["exit"] }),
		);
		const receive = async (index: number, expected: string): Promise<void> => {
			const response = await responses[index]?.next();
			assert.equal(response?.done, false, `writer ${index} exited before ${expected}`);
			const message: unknown = response.value[0];
			assert.equal(message, expected);
		};
		await Promise.all(children.map((_, index) => receive(index, "ready")));
		let savedCount = 0;
		for (let round = 0; round < 4; round++) {
			const cwd = join(agentDir, `project-${round}`);
			const drafts = children.map((_, index) => `worker-${index}`);
			const key = hash("sha256", cwd, "hex").slice(0, 16);
			const file = join(agentDir, "pi-stash", `${key}.json`);
			const lock = `${file}.lock`;
			await Promise.all(
				children.map(async (child, index) => {
					const saved = receive(index, "saved");
					child.send({ cwd, draft: drafts[index] });
					await saved;
				}),
			);
			assert.equal(existsSync(lock), false);
			const stored = requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash");
			assert.equal(stored.cwd, cwd);
			assert.ok(Array.isArray(stored.drafts));
			assert.equal(new Set(stored.drafts).size, stored.drafts.length);
			assert.ok(
				stored.drafts.every(
					(draft: unknown) => typeof draft === "string" && drafts.includes(draft),
				),
			);
			assert.equal(stored.drafts.length, drafts.length, `round ${round}`);
			savedCount += stored.drafts.length;
		}
		t.diagnostic(`${savedCount} of 16 drafts saved across 4 processes × 4 rounds`);
		assert.equal(savedCount, 16);
	},
);

await test("copy-message selectors and completions use the requested scope and source", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-copy-projection-"));
	const envKeys = [
		"SSH_CONNECTION",
		"SSH_CLIENT",
		"SSH_TTY",
		"MOSH_CONNECTION",
		"PI_CLIPBOARD_OSC52",
		"PATH",
		"TERMUX_VERSION",
		"PI_TEST_CLIPBOARD",
	] as const;
	const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
	t.after(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		rmSync(cwd, { recursive: true, force: true });
	});
	const clipboard = getNativeClipboard();
	delete process.env.SSH_CONNECTION;
	delete process.env.SSH_CLIENT;
	delete process.env.SSH_TTY;
	delete process.env.MOSH_CONNECTION;
	delete process.env.PI_CLIPBOARD_OSC52;
	let readClipboard: () => string;
	if (process.platform !== "linux" && clipboard?.setText !== undefined) {
		let text = "";
		const setText = clipboard.setText.bind(clipboard);
		t.after(() => {
			clipboard.setText = setText;
		});
		clipboard.setText = (value) => {
			text = value;
			return Promise.resolve();
		};
		t.mock.method(clipboard, "getText", () => Promise.resolve(text));
		readClipboard = () => text;
	} else {
		const file = join(cwd, "clipboard");
		const linux = process.platform === "linux";
		process.env.PATH = `${cwd}:${process.env.PATH ?? ""}`;
		process.env.TERMUX_VERSION = "fixture";
		process.env.PI_TEST_CLIPBOARD = file;
		writeFileSync(
			join(cwd, linux ? "termux-clipboard-set" : "pbcopy"),
			'#!/bin/sh\n/bin/cat > "$PI_TEST_CLIPBOARD"\n',
			{ mode: 0o700 },
		);
		writeFileSync(
			join(cwd, linux ? "termux-clipboard-get" : "pbpaste"),
			'#!/bin/sh\n/bin/cat "$PI_TEST_CLIPBOARD"\n',
			{ mode: 0o700 },
		);
		readClipboard = () => readFileSync(file, "utf8");
	}
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory({}),
		additionalExtensionPaths: [join(root, "extensions/copy-message.ts")],
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	loaded.runtime.getCommands = () => [];
	const extension = soleExtension(loaded);
	const sessionManager = SessionManager.inMemory(cwd);
	const id = sessionManager.appendMessage({
		role: "user",
		content: "stored branch text",
		timestamp: 1,
	});
	sessionManager.appendContextEdit(id, { content: "projected active text" });
	const branch = t.mock.method(sessionManager, "getBranch");
	const projection = t.mock.method(sessionManager, "buildSessionProjection");
	t.mock.method(process.stderr, "write", () => true);
	const ctx = { cwd, hasUI: false, mode: "tui", sessionManager } as const;
	for (const handler of drivenHandlers(extension).session_start ?? []) {
		await handler({}, ctx);
	}
	const copy = commandFor(extension.commands, "copy-message");
	for (const selector of ["latest", "last", "newest"]) {
		await copy.handler(selector, ctx);
		assert.equal(readClipboard(), "projected active text", selector);
	}
	assert.equal(projection.mock.callCount(), 0);
	await copy.handler("1", ctx);
	assert.equal(readClipboard(), "stored branch text");
	await commandFor(extension.commands, "copy-user").handler("", ctx);
	assert.equal(readClipboard(), "stored branch text");
	assert.equal(projection.mock.callCount(), 0);
	assert.deepEqual(
		branch.mock.calls.map((call) => call.arguments),
		Array.from({ length: 5 }, () => [undefined, { images: "defer" }]),
	);
	await t.test("Pi applies completions without losing earlier arguments", async () => {
		const provider = new CombinedAutocompleteProvider([...extension.commands.values()], cwd);
		for (const [line, expected] of [
			["/copy-message latest --a", "/copy-message latest --all"],
			["/copy-message --all  ne", "/copy-message --all  newest"],
			["/copy-message 2 --all --with-r", "/copy-message 2 --all --with-role"],
		] as const) {
			const suggestions = await provider.getSuggestions([line], 0, line.length, {
				signal: new AbortController().signal,
			});
			const item = suggestions?.items[0];
			assert.ok(suggestions && item, line);
			assert.deepEqual(
				provider.applyCompletion([line], 0, line.length, item, suggestions.prefix).lines,
				[expected],
			);
		}
		assert.equal(
			await commandFor(extension.commands, "copy-user").getArgumentCompletions?.("--a"),
			null,
		);
	});
	const notices: string[] = [];
	const context = {
		...ctx,
		hasUI: true,
		ui: { notify: (text: string) => notices.push(text) },
	};
	async function warning(args: string, expected: string) {
		const before = readClipboard();
		notices.length = 0;
		await copy.handler(args, context);
		assert.deepEqual(notices, [expected]);
		assert.equal(readClipboard(), before);
	}
	await t.test("numbers match picker order and out-of-range warnings explain --all", async () => {
		await warning("2", "No user or assistant message #2 (found 1)");
		sessionManager.appendCustomMessageEntry("test", "extra", true);
		sessionManager.appendMessage({ role: "user", content: "second user", timestamp: 2 });
		await copy.handler("2", context);
		assert.equal(readClipboard(), "second user");
		await copy.handler("--all 2", context);
		assert.equal(readClipboard(), "extra");
		await copy.handler("2 --with-role --all", context);
		assert.match(readClipboard(), /^custom at .*: extra$/);
		await warning("0", "No user or assistant message #0 (found 2)");
		await warning("4", "No user or assistant message #4 (found 2)");
		await warning(
			"3",
			"No user or assistant message #3 (found 2); pass --all to include all 3 messages",
		);
		await warning("4 --all", "No copyable message #4 (found 3)");
	});
	await t.test(
		"latest skips projected non-chat messages and never falls back silently",
		async () => {
			sessionManager.appendCustomMessageEntry("test", "trailing notice", true);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "tool",
				toolName: "test",
				content: [{ type: "text", text: "trailing tool" }],
				isError: false,
				timestamp: 3,
			});
			for (const selector of ["latest", "last", "newest"]) {
				await copy.handler(`--all ${selector}`, context);
				assert.equal(readClipboard(), "trailing tool");
				await copy.handler(selector, context);
				assert.equal(readClipboard(), "second user");
			}
			sessionManager.appendCompaction("summary only", null, 100);
			await warning(
				"latest",
				"No user or assistant messages found in the active context; pass --all to include other messages",
			);
			await copy.handler("latest --all", context);
			assert.equal(readClipboard(), "summary only");
			context.sessionManager = SessionManager.inMemory(cwd);
			await warning("last", "No copyable messages found in the active context");
			await warning("newest --all", "No copyable messages found in the active context");
		},
	);
	await t.test("a non-chat branch opens the picker in either scope", async () => {
		const manager = SessionManager.inMemory(cwd);
		manager.appendCustomMessageEntry("test", "only notice", true);
		const rendered: string[] = [];
		const picker = {
			...context,
			sessionManager: manager,
			ui: {
				...context.ui,
				custom: (
					factory: (
						tui: { mode: string; terminal: { rows: number } },
						theme: typeof copyTheme,
						keys: typeof copyKeys,
						done: (result: null) => void,
					) => { render: (width: number) => string[] },
					options?: unknown,
				) => {
					assert.deepEqual(options, {
						blocked: { kind: "question", message: "Choose a message to copy" },
					});
					const component = factory(
						{ mode: "fullscreen", terminal: { rows: 24 } },
						copyTheme,
						copyKeys,
						() => assert.fail("unexpected picker completion"),
					);
					rendered.push(component.render(80).join("\n"));
					return Promise.resolve(null);
				},
			},
		};
		await copy.handler("", picker);
		await copy.handler("--all", picker);
		assert.match(rendered[0] ?? "", /1 hidden.*[\s\S]*\(0\/0\)/);
		assert.match(rendered[1] ?? "", /only notice.*[\s\S]*\(1\/1\)/);
	});
});

await test("stash atomically saves by virtual cwd, updates its footer, avoids branch scans on startup, and wires TUI mouse", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(temp, "agent");
	const cwdA = join(temp, "project-a");
	const cwdB = join(temp, "project-b");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwdA, { recursive: true });
	mkdirSync(cwdB, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;

	try {
		writeFileSync(
			join(agentDir, "pi-stash.json"),
			JSON.stringify({ shortcuts: { stash: "ctrl+s", restore: false } }),
		);
		const cwdState: { virtualCwd?: string; error?: string } = {};
		let emitCwdChanged: (() => void) | undefined;
		const loader = new DefaultResourceLoader({
			cwd: cwdA,
			agentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [
				join(root, "extensions/stash.ts"),
				join(root, "extensions/copy-message.ts"),
			],
			extensionFactories: [
				(pi) => {
					emitCwdChanged = () => pi.events.emit(EXECUTION_CWD_CHANGED_EVENT, {});
					pi.events.on("pi-change-working-dir:resolve-execution-cwd", (payload) => {
						if (
							(cwdState.virtualCwd !== undefined || cwdState.error !== undefined) &&
							typeof payload === "object" &&
							payload !== null
						) {
							Reflect.set(
								payload,
								"result",
								cwdState.error !== undefined
									? { error: cwdState.error }
									: { cwd: cwdState.virtualCwd },
							);
						}
					});
				},
			],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const extensions = loader.getExtensions();
		assert.deepEqual(extensions.errors, []);
		const stashExt = extensions.extensions.find((ext) => ext.path.endsWith("/extensions/stash.ts"));
		const copyExt = extensions.extensions.find((ext) =>
			ext.path.endsWith("/extensions/copy-message.ts"),
		);
		assert.ok(stashExt !== undefined && copyExt !== undefined);
		assert.deepEqual([...stashExt.shortcuts.keys()], ["ctrl+s"]);
		const binding = stashExt.shortcuts.get("ctrl+s");
		assert.ok(binding);
		assert.equal(matchesKey("\x13", binding.shortcut), true);

		const stashFile = (dir: string): string =>
			join(agentDir, "pi-stash", `${hash("sha256", dir, "hex").slice(0, 16)}.json`);
		let editorText = "draft in project A";
		const statuses = new Map<string, string | undefined>();
		const notifications: string[] = [];
		const branchOptions: unknown[] = [];
		const baseManager = SessionManager.inMemory(cwdA);
		const origGetBranch = baseManager.getBranch.bind(baseManager);
		baseManager.getBranch = (
			fromIdOrOptions?: string | DeferredImageOptions,
			options?: DeferredImageOptions,
		) => {
			branchOptions.push(typeof fromIdOrOptions === "object" ? fromIdOrOptions : options);
			return origGetBranch(typeof fromIdOrOptions === "string" ? fromIdOrOptions : undefined);
		};

		let capturedPicker: Record<string, unknown> | undefined;
		let setWidgetCalls = 0;
		const makeCtx = () => ({
			cwd: cwdA,
			hasUI: true,
			mode: "tui",
			sessionManager: baseManager,
			ui: {
				theme: {
					fg: (_c: string, text: string) => text,
					bold: (text: string) => text,
				},
				getEditorText: () => editorText,
				setEditorText: (text: string) => {
					editorText = text;
				},
				pasteToEditor: (text: string) => {
					editorText += text;
				},
				setStatus: (key: string, text: string | undefined) => {
					statuses.set(key, text);
				},
				setWidget: () => {
					setWidgetCalls += 1;
				},
				notify: (message: string) => {
					notifications.push(message);
				},
				confirm: async () => true,
				custom: async (
					factory: (
						tui: {
							requestRender: () => void;
							mode: "fullscreen";
							terminal: { rows: number; columns: number };
						},
						theme: { fg: (_c: string, t: string) => string; bold: (t: string) => string },
						kb: typeof copyKeys,
						done: (value: unknown) => void,
					) => Record<string, unknown>,
					options?: { blocked?: { kind?: string; message?: string } },
				) =>
					await new Promise((done) => {
						const blocked = options?.blocked;
						assert.ok(blocked);
						assert.equal(blocked.kind, "question");
						assert.match(blocked.message ?? "", /stashed draft/);
						const comp = factory(
							{
								requestRender: () => {
									return;
								},
								mode: "fullscreen",
								terminal: { rows: 24, columns: 80 },
							},
							{
								fg: (_c: string, text: string) => text,
								bold: (text: string) => text,
							},
							copyKeys,
							done,
						);
						capturedPicker = comp;
						const renderFn = comp.render;
						const mouseFn = comp.handleMouse;
						assert.equal(comp.capturesViewportInput, true);
						assert.equal(typeof renderFn, "function");
						assert.equal(typeof mouseFn, "function");
						if (typeof renderFn === "function" && typeof mouseFn === "function") {
							const lines: unknown = Reflect.apply(renderFn, comp, [80]);
							assert.ok(Array.isArray(lines));
							assert.ok(
								lines.some((line) => String(line).includes("Stashed Drafts (2)")),
								"expected picker title",
							);
							assert.ok(
								lines.some((line) => String(line).includes("project-b")),
								"expected picker scope subtitle",
							);
							const item1Row = lines.findIndex((line) => String(line).includes("2. first B draft"));
							assert.ok(item1Row >= 0, "expected second stashed item in rendered picker");
							Reflect.apply(mouseFn, comp, [
								{
									type: "press",
									button: "left",
									x: 4,
									y: item1Row,
									screenX: 4,
									screenY: item1Row,
									width: 80,
									height: lines.length,
									shift: false,
									alt: false,
									ctrl: false,
								},
							]);
							Reflect.apply(mouseFn, comp, [
								{
									type: "click",
									button: "left",
									x: 4,
									y: item1Row,
									screenX: 4,
									screenY: item1Row,
									width: 80,
									height: lines.length,
									shift: false,
									alt: false,
									ctrl: false,
								},
							]);
						}
					}),
			},
		});

		const runStashHandlers = async (
			eventName: string,
			event: Record<string, unknown> = {},
		): Promise<void> => {
			for (const handler of drivenHandlers(stashExt)[eventName] ?? []) {
				await handler(event, makeCtx());
			}
		};
		extensions.runtime.getCommands = () => [];
		const intervalSpy = t.mock.method(globalThis, "setInterval");
		await runStashHandlers("session_start");
		for (const handler of drivenHandlers(copyExt).session_start ?? []) {
			await handler({}, makeCtx());
		}
		assert.equal(setWidgetCalls, 0, "stash must not install a polling widget");
		assert.equal(intervalSpy.mock.callCount(), 0, "stash must not start any setInterval timer");
		intervalSpy.mock.restore();
		t.after(async () => {
			await runStashHandlers("session_shutdown");
		});
		assert.equal(branchOptions.length, 0, "stash startup must not scan session branch entries");

		const stashCmd = commandFor(stashExt.commands, "stash");
		const stashListCmd = commandFor(stashExt.commands, "stash-list");

		const standaloneLock = `${stashFile(cwdA)}.lock`;
		mkdirSync(standaloneLock, { recursive: true, mode: 0o700 });
		const originalMkdir = fs.promises.mkdir;
		const mkdirDesc = Object.getOwnPropertyDescriptor(fs.promises, "mkdir");
		assert.ok(mkdirDesc);
		let markLockAttempted: (() => void) | undefined;
		const lockAttempted = new Promise<void>((settle) => {
			markLockAttempted = settle;
		});
		Object.defineProperty(fs.promises, "mkdir", {
			configurable: true,
			enumerable: mkdirDesc.enumerable ?? true,
			writable: true,
			value: async (
				path: string,
				options?: { recursive?: boolean; mode?: number },
			): Promise<unknown> => {
				try {
					return await Reflect.apply(originalMkdir, fs.promises, [path, options]);
				} catch (error) {
					if (path === standaloneLock && options?.recursive !== true) {
						markLockAttempted?.();
					}
					throw error;
				}
			},
		});
		syncBuiltinESMExports();
		try {
			const save = stashCmd.handler("", makeCtx());
			await lockAttempted;
			assert.equal(editorText, "draft in project A");
			assert.equal(existsSync(stashFile(cwdA)), false);
			rmdirSync(standaloneLock);
			await save;
		} finally {
			Object.defineProperty(fs.promises, "mkdir", mkdirDesc);
			syncBuiltinESMExports();
		}
		assert.equal(editorText, "");
		assert.match(statuses.get("pi-stash") ?? "", /1 draft/);
		assert.equal(existsSync(`${stashFile(cwdA)}.lock`), false);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});

		for (const lockAgeMs of [11_000, 1_500]) {
			mkdirSync(standaloneLock);
			const liveSince = new Date(Date.now() - lockAgeMs);
			utimesSync(standaloneLock, liveSince, liveSince);
			editorText = "draft blocked by a slow standalone writer";
			await assert.rejects(stashCmd.handler("", makeCtx()), (error) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /close every Pi process/i);
				assert.ok(error.message.includes(`remove the empty lock directory ${standaloneLock}`));
				return true;
			});
			assert.equal(editorText, "draft blocked by a slow standalone writer");
			assert.equal(existsSync(standaloneLock), true);
			assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
				cwd: cwdA,
				drafts: ["draft in project A"],
			});
			rmdirSync(standaloneLock);
		}

		cwdState.virtualCwd = cwdB;
		await stashListCmd.handler("", makeCtx());
		assert.equal(notifications.at(-1), "No stashed drafts in project-b");
		assert.equal(statuses.get("pi-stash"), undefined);
		cwdState.virtualCwd = cwdA;
		assert.ok(emitCwdChanged !== undefined);
		emitCwdChanged();
		assert.match(
			statuses.get("pi-stash") ?? "",
			/1 draft/,
			"execution-cwd-changed event must refresh stash status without polling",
		);
		cwdState.virtualCwd = cwdB;
		await runStashHandlers("tool_execution_end", {
			toolName: "change_dir",
			toolCallId: "cd-1",
			result: {},
			isError: false,
		});
		assert.equal(
			statuses.get("pi-stash"),
			undefined,
			"change_dir tool_execution_end must refresh stash status",
		);
		cwdState.virtualCwd = cwdA;
		await runStashHandlers("before_agent_start");
		assert.match(
			statuses.get("pi-stash") ?? "",
			/1 draft/,
			"before_agent_start must refresh stash status",
		);
		cwdState.virtualCwd = cwdB;
		await stashCmd.handler("first B draft", makeCtx());
		const previousDrafts = openSync(stashFile(cwdB), "r");
		try {
			await stashCmd.handler("second B draft", makeCtx());
			assert.deepEqual(JSON.parse(readFileSync(previousDrafts, "utf8")), {
				cwd: cwdB,
				drafts: ["first B draft"],
			});
		} finally {
			closeSync(previousDrafts);
		}
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdB), "utf8")), {
			cwd: cwdB,
			drafts: ["second B draft", "first B draft"],
		});
		assert.match(statuses.get("pi-stash") ?? "", /2 drafts/);

		editorText = "";
		await stashListCmd.handler("", makeCtx());
		assert.ok(capturedPicker !== undefined);
		assert.equal(editorText, "first B draft");

		const clearCtx = makeCtx();
		const confirmClear = {
			...clearCtx,
			ui: {
				...clearCtx.ui,
				custom: async () => ({ action: "clear" }),
				confirm: async () => {
					cwdState.virtualCwd = cwdA;
					return true;
				},
			},
		};
		await stashListCmd.handler("", confirmClear);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdB), "utf8")), { cwd: cwdB, drafts: [] });
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});
		assert.match(statuses.get("pi-stash") ?? "", /1 draft/);
		cwdState.error = "directory owner unavailable";
		await assert.rejects(stashCmd.handler("do not save", makeCtx()), /directory owner unavailable/);
		assert.deepEqual(JSON.parse(readFileSync(stashFile(cwdA), "utf8")), {
			cwd: cwdA,
			drafts: ["draft in project A"],
		});

		const copyCmd = commandFor(copyExt.commands, "copy-message");
		branchOptions.length = 0;
		baseManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "copy target" }],
			timestamp: 1,
		});
		let copyCapturesViewport: unknown;
		const base = makeCtx();
		const copyCtx = {
			...base,
			ui: {
				...base.ui,
				custom: async (
					factory: (
						tui: {
							requestRender: () => void;
							mode: "fullscreen";
							terminal: { rows: number; columns: number };
						},
						theme: { fg: (_c: string, t: string) => string; bold: (t: string) => string },
						kb: undefined,
						done: (value: unknown) => void,
					) => unknown,
				) =>
					await new Promise((done) => {
						const comp = requireRecord(
							factory(
								{
									requestRender: () => {
										return;
									},
									mode: "fullscreen",
									terminal: { rows: 24, columns: 80 },
								},
								{
									fg: (_c: string, text: string) => text,
									bold: (text: string) => text,
								},
								undefined,
								done,
							),
							"copy picker component",
						);
						copyCapturesViewport = comp.capturesViewportInput;
						done(null);
					}),
			},
		};
		await copyCmd.handler("", copyCtx);
		assert.equal(copyCapturesViewport, true);
		assert.deepEqual(branchOptions, [{ images: "defer" }]);

		// Unsubscribing on session_shutdown must detach the execution-cwd-changed listener.
		delete cwdState.error;
		cwdState.virtualCwd = cwdA;
		await runStashHandlers("session_shutdown");
		assert.equal(statuses.get("pi-stash"), undefined);
		emitCwdChanged();
		assert.equal(
			statuses.get("pi-stash"),
			undefined,
			"execution-cwd-changed after session_shutdown must not update status",
		);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("stash falls back to default shortcuts and warns once on corrupt pi-stash.json at factory load", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-corrupt-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(temp, "agent");
	const cwd = join(temp, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		writeFileSync(join(agentDir, "pi-stash.json"), "{broken");
		const { resolveShortcuts } = await import("../extensions/stash.ts");
		assert.throws(() => resolveShortcuts(agentDir), /Failed to parse/);

		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [join(root, "extensions/stash.ts")],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		assert.deepEqual(loaded.errors, []);
		const stashExt = soleExtension(loaded);
		assert.deepEqual([...stashExt.shortcuts.keys()].sort(), ["ctrl+shift+r", "ctrl+shift+s"]);

		const notifications: Array<{ message: string; level: string | undefined }> = [];
		const manager = SessionManager.inMemory(cwd);
		const ctx = {
			cwd,
			hasUI: true,
			mode: "tui",
			sessionManager: manager,
			ui: {
				theme: { fg: (_c: string, text: string) => text, bold: (text: string) => text },
				getEditorText: () => "",
				setEditorText: () => undefined,
				pasteToEditor: () => undefined,
				setStatus: () => undefined,
				notify: (message: string, level?: string) => {
					notifications.push({ message, level });
				},
				confirm: async () => true,
			},
		};
		for (const handler of drivenHandlers(stashExt).session_start ?? []) {
			await handler({}, ctx);
		}
		assert.equal(notifications.length, 1);
		const warning = notifications[0];
		assert.ok(warning !== undefined);
		assert.equal(warning.level, "warning");
		assert.match(warning.message, /pi-stash\.json.*default stash shortcuts/);

		for (const handler of drivenHandlers(stashExt).session_start ?? []) {
			await handler({}, ctx);
		}
		assert.equal(notifications.length, 1, "corrupt config warning should fire once");

		await commandFor(stashExt.commands, "stash").handler("saved despite bad config", ctx);
		assert.equal(notifications.at(-1)?.level, "info");
		assert.match(notifications.at(-1)?.message ?? "", /Stashed 1 draft/);
		for (const handler of drivenHandlers(stashExt).session_shutdown ?? []) {
			await handler({}, ctx);
		}
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("copy-message deferred projection matches compaction and context_edit rules", () => {
	const entries = [
		{ id: "u1", type: "message", message: { role: "user", content: "old user" } },
		{ id: "s1", type: "message", message: { role: "system", content: "sys" } },
		{ id: "u2", type: "message", message: { role: "user", content: "kept user" } },
		{ id: "c1", type: "compaction", summary: "older summary", firstKeptEntryId: "u1" },
		{ id: "cm1", type: "custom_message", display: true, content: "old custom" },
		{ id: "a1", type: "message", message: { role: "assistant", content: "deleted reply" } },
		{ id: "c2", type: "compaction", summary: "latest summary", firstKeptEntryId: "u2" },
		{ id: "e1", type: "context_edit", targetId: "cm1", replacement: { content: "edited custom" } },
		{ id: "e2", type: "context_edit", targetId: "a1", replacement: null },
		{ id: "a2", type: "message", message: { role: "assistant", content: "final reply" } },
	];
	const calls: Array<[string | undefined, DeferredImageOptions | undefined]> = [];
	const projected = collectProjectedMessages({
		sessionManager: {
			getBranch: (fromId?: string, options?: DeferredImageOptions) => {
				calls.push([fromId, options]);
				return entries;
			},
		},
	});
	assert.deepEqual(calls, [[undefined, { images: "defer" }]]);
	assert.deepEqual(
		projected.map((message) => [message.role, message.text]),
		[
			["compactionSummary", "latest summary"],
			["user", "kept user"],
			["custom", "edited custom"],
			["assistant", "final reply"],
		],
	);

	// Fitch Pi summary-block compaction orders kept entries before the compaction summary
	// only when both providerSummary.block and systemMessage are defined.
	const providerSummaryEntries = [
		{ id: "u1", type: "message", message: { role: "user", content: "old user" } },
		{ id: "s1", type: "message", message: { role: "system", content: "sys" } },
		{ id: "u2", type: "message", message: { role: "user", content: "kept user" } },
		{ id: "a1", type: "message", message: { role: "assistant", content: "kept reply" } },
		{
			id: "c-provider",
			type: "compaction",
			summary: "provider summary",
			firstKeptEntryId: "u2",
			systemMessage: { role: "system", content: "sys" },
			providerSummary: { block: { type: "compaction", content: "opaque" } },
		},
	];
	const providerCalls: Array<[string | undefined, DeferredImageOptions | undefined]> = [];
	const providerProjected = collectProjectedMessages({
		sessionManager: {
			getBranch: (fromId?: string, options?: DeferredImageOptions) => {
				providerCalls.push([fromId, options]);
				return providerSummaryEntries;
			},
		},
	});
	assert.deepEqual(providerCalls, [[undefined, { images: "defer" }]]);
	assert.deepEqual(
		providerProjected.map((message) => [message.role, message.text]),
		[
			["user", "kept user"],
			["assistant", "kept reply"],
			["compactionSummary", "provider summary"],
		],
	);
	assert.equal(latestCopyableMessage(providerProjected, true)?.text, "provider summary");
	assert.equal(latestCopyableMessage(providerProjected, false)?.text, "kept reply");

	// A no-block providerSummary compaction (or one without systemMessage) keeps the standard
	// [compaction, ...kept, ...after] ordering so /copy-message latest --all copies the kept reply.
	for (const compactionEntry of [
		{
			id: "c-no-block",
			type: "compaction",
			summary: "no-block summary",
			firstKeptEntryId: "u2",
			systemMessage: { role: "system", content: "sys" },
			providerSummary: { provider: "openai", scope: "prefix" },
		},
		{
			id: "c-no-system",
			type: "compaction",
			summary: "no-system summary",
			firstKeptEntryId: "u2",
			providerSummary: { block: { type: "compaction", content: "opaque" } },
		},
	]) {
		const nonBlockProjected = collectProjectedMessages({
			sessionManager: {
				getBranch: () => [
					{ id: "u1", type: "message", message: { role: "user", content: "old user" } },
					{ id: "u2", type: "message", message: { role: "user", content: "kept user" } },
					{ id: "a1", type: "message", message: { role: "assistant", content: "kept reply" } },
					compactionEntry,
				],
			},
		});
		assert.deepEqual(
			nonBlockProjected.map((message) => [message.role, message.text]),
			[
				["compactionSummary", compactionEntry.summary],
				["user", "kept user"],
				["assistant", "kept reply"],
			],
		);
		assert.equal(latestCopyableMessage(nonBlockProjected, true)?.text, "kept reply");
	}
});

await test("copy-message handles AbortError, avoids remote readback, and writes print-mode errors to stderr", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-copy-compat-"));
	const emptyBin = join(cwd, "empty-bin");
	mkdirSync(emptyBin, { recursive: true });
	const readbackLog = join(cwd, "readback.log");
	const envKeys = [
		"SSH_CONNECTION",
		"SSH_TTY",
		"SSH_CLIENT",
		"MOSH_CONNECTION",
		"PI_CLIPBOARD_OSC52",
		"PATH",
		"TERMUX_VERSION",
		"WAYLAND_DISPLAY",
		"DISPLAY",
	] as const;
	const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
	t.after(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		rmSync(cwd, { recursive: true, force: true });
	});
	for (const key of envKeys) {
		delete process.env[key];
	}
	process.env.PATH = cwd;
	const readerStub = `#!/bin/sh\nprintf '%s\\n' "$0" >> ${JSON.stringify(readbackLog)}\nprintf 'wrong'\n`;
	for (const name of ["pbpaste", "termux-clipboard-get", "wl-paste", "xclip", "xsel"]) {
		writeFileSync(join(cwd, name), readerStub, { mode: 0o700 });
	}
	for (const name of ["pbcopy", "termux-clipboard-set", "wl-copy"]) {
		writeFileSync(join(cwd, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	}
	if (process.platform === "linux") {
		process.env.TERMUX_VERSION = "fixture";
	}
	const clipboard = getNativeClipboard();
	let getTextCalls = 0;
	const readGetTextCalls = (): number => getTextCalls;
	let failSet = false;
	if (process.platform !== "linux" && clipboard?.setText !== undefined) {
		const origSet = clipboard.setText.bind(clipboard);
		const origGet = clipboard.getText.bind(clipboard);
		t.after(() => {
			clipboard.setText = origSet;
			clipboard.getText = origGet;
		});
		clipboard.setText = async () => {
			if (failSet) {
				throw new Error("clipboard offline");
			}
		};
		clipboard.getText = async () => {
			getTextCalls += 1;
			return "wrong";
		};
	}
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory({}),
		additionalExtensionPaths: [join(root, "extensions/copy-message.ts")],
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	const ext = soleExtension(loaded);
	const copyCmd = commandFor(ext.commands, "copy-message");
	const manager = SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	const notices: Array<{ message: string; level: string | undefined }> = [];
	const baseCtx = {
		cwd,
		hasUI: true,
		mode: "tui",
		sessionManager: manager,
		ui: {
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
			custom: async () => {
				throw Object.assign(new Error("dialog aborted"), { name: "AbortError" });
			},
		},
	};
	for (const handler of drivenHandlers(ext).session_start ?? []) {
		await handler({}, baseCtx);
	}
	await copyCmd.handler("", baseCtx);
	assert.equal(notices.length, 0);

	const checkUnverified = async (
		ctx: typeof baseCtx,
		label: string,
		pattern: RegExp,
	): Promise<void> => {
		await copyCmd.handler("latest", ctx);
		assert.equal(readGetTextCalls(), 0);
		assert.equal(existsSync(readbackLog), false, `${label} must not invoke clipboard readers`);
		const notice = notices.at(-1);
		assert.ok(notice !== undefined, `${label} must emit an unverified notice`);
		assert.match(notice.message, pattern);
		assert.match(notice.message, / Paste to verify\.$/);
		assert.equal(notice.level, "warning");
	};

	await checkUnverified(
		{ ...baseCtx, mode: "rpc" },
		"RPC mode",
		/Copy requested for user message; RPC mode cannot verify clipboard delivery/,
	);

	process.env.SSH_TTY = "/dev/pts/1";
	await checkUnverified(
		baseCtx,
		"SSH_TTY",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env.SSH_TTY;

	process.env.SSH_CLIENT = "10.0.0.1 54321 22";
	await checkUnverified(
		baseCtx,
		"SSH_CLIENT",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env.SSH_CLIENT;

	process.env.MOSH_CONNECTION = "mosh";
	await checkUnverified(
		baseCtx,
		"MOSH_CONNECTION",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env.MOSH_CONNECTION;

	process.env.PI_CLIPBOARD_OSC52 = "1";
	await checkUnverified(
		baseCtx,
		"PI_CLIPBOARD_OSC52",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env.PI_CLIPBOARD_OSC52;

	await checkUnverified(
		{ ...baseCtx, hasUI: true, mode: "print" },
		"non-interactive mode",
		/Copy requested for user message; non-interactive mode cannot verify clipboard delivery/,
	);

	const printCtx = { ...baseCtx, hasUI: false, mode: "print" };
	const stderr: string[] = [];
	t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	await copyCmd.handler("latest", printCtx);
	assert.equal(readGetTextCalls(), 0);
	assert.equal(existsSync(readbackLog), false, "print mode must not invoke clipboard readers");
	assert.equal(stderr.length, 1);
	assert.equal(
		stderr[0],
		"Copy requested for user message; non-interactive mode cannot verify clipboard delivery. Paste to verify.\n",
	);
	stderr.length = 0;

	process.env.SSH_CONNECTION = "";
	process.env.SSH_TTY = "   ";
	process.env.SSH_CLIENT = "";
	process.env.MOSH_CONNECTION = "";
	process.env.PI_CLIPBOARD_OSC52 = "0";
	await copyCmd.handler("latest", baseCtx);
	delete process.env.SSH_CONNECTION;
	delete process.env.SSH_TTY;
	delete process.env.SSH_CLIENT;
	delete process.env.MOSH_CONNECTION;
	delete process.env.PI_CLIPBOARD_OSC52;
	assert.equal(
		readGetTextCalls() > 0 || existsSync(readbackLog),
		true,
		"local TUI with blank SSH env vars still verifies clipboard readback",
	);
	assert.equal(
		notices.at(-1)?.message,
		"Clipboard command completed, but delivery could not be verified. Paste to verify.",
	);
	assert.equal(notices.at(-1)?.level, "warning");

	failSet = true;
	delete process.env.TERMUX_VERSION;
	if (process.platform === "linux") {
		process.env.DISPLAY = ":99";
	}
	process.env.PATH = emptyBin;
	await copyCmd.handler("latest", printCtx);
	assert.equal(stderr.length, 1);
	const firstError = stderr.at(0);
	assert.ok(firstError !== undefined);
	assert.match(firstError, /clipboard unavailable/i);
});

await test("stash trims shortcuts, uses ctx.agentDir, catches AbortError, rejects corrupt stash JSON, and guards RPC error recovery", async () => {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-compat-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const globalAgentDir = join(temp, "global-agent");
	const sessionAgentDir = join(temp, "session-agent");
	const cwd = join(temp, "project");
	mkdirSync(globalAgentDir, { recursive: true });
	mkdirSync(sessionAgentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = globalAgentDir;
	try {
		writeFileSync(
			join(globalAgentDir, "pi-stash.json"),
			JSON.stringify({ shortcuts: { stash: " ctrl+s ", restore: " ctrl+r " } }),
		);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: globalAgentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [join(root, "extensions/stash.ts")],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		assert.deepEqual(loaded.errors, []);
		const stashExt = soleExtension(loaded);
		assert.deepEqual([...stashExt.shortcuts.keys()].sort(), ["ctrl+r", "ctrl+s"]);

		const notifications: Array<{ message: string; level: string | undefined }> = [];
		let editorText = "";
		let setEditorCalls = 0;
		const manager = SessionManager.inMemory(cwd);
		const makeCtx = (mode: "tui" | "rpc", customImpl?: () => Promise<unknown>) => ({
			cwd,
			agentDir: sessionAgentDir,
			hasUI: true,
			mode,
			sessionManager: manager,
			ui: {
				theme: { fg: (_c: string, text: string) => text, bold: (text: string) => text },
				getEditorText: () => editorText,
				setEditorText: (text: string) => {
					setEditorCalls += 1;
					editorText = text;
				},
				pasteToEditor: (text: string) => {
					editorText += text;
				},
				setStatus: () => undefined,
				notify: (message: string, level?: string) => {
					notifications.push({ message, level });
				},
				confirm: async () => {
					throw Object.assign(new Error("confirm aborted"), { name: "AbortError" });
				},
				custom:
					customImpl ??
					(async () => {
						throw Object.assign(new Error("picker aborted"), { name: "AbortError" });
					}),
			},
		});
		const stashCmd = commandFor(stashExt.commands, "stash");
		const stashListCmd = commandFor(stashExt.commands, "stash-list");
		const sessionFile = join(
			sessionAgentDir,
			"pi-stash",
			`${hash("sha256", cwd, "hex").slice(0, 16)}.json`,
		);
		const globalFile = join(
			globalAgentDir,
			"pi-stash",
			`${hash("sha256", cwd, "hex").slice(0, 16)}.json`,
		);

		for (const handler of drivenHandlers(stashExt).session_start ?? []) {
			await handler({}, makeCtx("tui"));
		}
		notifications.length = 0;
		editorText = "unsent rpc editor";
		await stashCmd.handler("", makeCtx("rpc"));
		assert.equal(notifications.at(-1)?.level, "warning");
		assert.match(
			notifications.at(-1)?.message ?? "",
			/RPC mode cannot read the editor.*\/stash <text>/,
		);
		assert.equal(editorText, "unsent rpc editor");
		await stashCmd.handler("scoped draft", makeCtx("tui"));
		assert.equal(existsSync(sessionFile), true);
		assert.equal(existsSync(globalFile), false);

		await stashListCmd.handler("", makeCtx("tui"));
		await stashListCmd.handler(
			"",
			makeCtx("tui", async () => ({ action: "clear" })),
		);
		assert.deepEqual(JSON.parse(readFileSync(sessionFile, "utf8")), {
			cwd,
			drafts: ["scoped draft"],
		});

		writeFileSync(sessionFile, "{corrupt");
		await assert.rejects(stashListCmd.handler("", makeCtx("tui")), (error) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(sessionFile));
			return true;
		});
		editorText = "";
		setEditorCalls = 0;
		await assert.rejects(stashCmd.handler("rpc draft", makeCtx("rpc")), (error) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(sessionFile));
			return true;
		});
		assert.equal(setEditorCalls, 0, "RPC failed /stash <text> must not overwrite client editor");

		for (const handler of drivenHandlers(stashExt).session_shutdown ?? []) {
			await handler({}, makeCtx("tui"));
		}
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(temp, { recursive: true, force: true });
	}
});

await test("stash restore is crash-safe across delivery, save, rollback, missing draft, and RPC durability", async (t) => {
	let editorText = "existing unsent text";
	let failDeliver = false;
	let failRollback = false;
	let setCalls = 0;
	const pasteInputs: string[] = [];
	const {
		cwd,
		file,
		stashExt,
		stashCmd,
		stashListCmd,
		notices,
		makeCtx: makeHarnessCtx,
	} = await stashHarness(t, {
		prefix: "pi-kit-stash-restore-",
		ui: {
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				setCalls += 1;
				if (failDeliver && text.includes("keep me")) {
					throw new Error("editor delivery failed");
				}
				if (failRollback && text === "existing unsent text") {
					throw new Error("rollback failed");
				}
				editorText = text;
			},
			pasteToEditor: (text: string) => {
				pasteInputs.push(text);
				if (failDeliver) {
					throw new Error("editor delivery failed");
				}
				editorText += text;
			},
		},
	});
	const makeCtx = (mode: "tui" | "rpc", onConfirm?: () => Promise<boolean>) =>
		makeHarnessCtx({
			mode,
			ui: { confirm: onConfirm ?? (async () => true) },
		});
	const makePickerCtx = (onPick: () => Promise<unknown>) => {
		const ctx = makeCtx("tui");
		return { ...ctx, ui: { ...ctx.ui, custom: onPick } };
	};
	const defaultPick = async () => ({ action: "restore", index: 0 });

	await stashCmd.handler("keep me", makeCtx("tui"));

	// 1. Editor-delivery failure leaves stash intact and surfaces the error.
	failDeliver = true;
	await assert.rejects(
		stashListCmd.handler("", makePickerCtx(defaultPick)),
		/editor delivery failed/,
	);
	failDeliver = false;
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });
	assert.equal(editorText, "existing unsent text");
	assert.equal(pasteInputs.at(-1), "keep me");

	// 2. Save failure rolls back TUI editor text and retains the durable stash copy.
	const origRenameSync = fs.renameSync;
	const renameDesc = Object.getOwnPropertyDescriptor(fs, "renameSync");
	assert.ok(renameDesc);
	const setFailRename = (fail: boolean) => {
		Object.defineProperty(fs, "renameSync", {
			configurable: true,
			enumerable: renameDesc.enumerable ?? true,
			writable: true,
			value: (from: string, to: string): void => {
				if (fail && to === file) {
					throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
				}
				origRenameSync(from, to);
			},
		});
		syncBuiltinESMExports();
	};
	t.after(() => {
		Object.defineProperty(fs, "renameSync", renameDesc);
		syncBuiltinESMExports();
	});
	setFailRename(true);
	await assert.rejects(stashListCmd.handler("", makePickerCtx(defaultPick)), /ENOSPC/);
	assert.equal(editorText, "existing unsent text");
	assert.equal(pasteInputs.at(-1), "keep me");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });

	// 3. Save failure plus rollback failure keeps editor draft, retains stash copy, and warns.
	failRollback = true;
	notices.length = 0;
	await assert.rejects(stashListCmd.handler("", makePickerCtx(defaultPick)), /ENOSPC/);
	failRollback = false;
	setFailRename(false);
	assert.equal(editorText, "existing unsent textkeep me");
	assert.equal(pasteInputs.at(-1), "keep me");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });
	assert.match(notices.at(-1)?.message ?? "", /kept in stash/);
	assert.equal(notices.at(-1)?.level, "warning");

	// 4. RPC restore keeps the durable stash copy because RPC delivery is unacknowledged.
	const restoreShortcut = stashExt.shortcuts.get("ctrl+shift+r");
	assert.ok(restoreShortcut);
	editorText = "";
	notices.length = 0;
	await restoreShortcut.handler(makeCtx("rpc"));
	assert.equal(editorText, "keep me");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { cwd, drafts: ["keep me"] });
	assert.match(notices.at(-1)?.message ?? "", /kept it in stash.*unacknowledged/i);

	// 5. Missing draft before delivery (TUI and RPC) does not mutate editor or report success.
	setCalls = 0;
	pasteInputs.length = 0;
	notices.length = 0;
	await stashListCmd.handler(
		"",
		makePickerCtx(async () => {
			writeFileSync(file, JSON.stringify({ cwd, drafts: [] }));
			return { action: "restore", index: 0 };
		}),
	);
	assert.equal(setCalls, 0);
	assert.equal(pasteInputs.length, 0);
	assert.equal(notices.at(-1)?.message, "Draft is no longer in stash");
	assert.equal(notices.at(-1)?.level, "warning");

	await stashCmd.handler("rpc race", makeCtx("tui"));
	setCalls = 0;
	notices.length = 0;
	await restoreShortcut.handler(
		makeCtx("rpc", async () => {
			writeFileSync(file, JSON.stringify({ cwd, drafts: [] }));
			return true;
		}),
	);
	assert.equal(setCalls, 0);
	assert.equal(notices.at(-1)?.message, "Draft is no longer in stash");
	assert.equal(notices.at(-1)?.level, "warning");
});

await test("stash reports the dropped oldest draft when capacity is reached", async (t) => {
	const { file, notices, stashCmd, makeCtx } = await stashHarness(t, {
		prefix: "pi-kit-stash-capacity-",
	});
	for (let index = 1; index <= 10; index++) {
		await stashCmd.handler(`draft ${index}`, makeCtx());
	}
	notices.length = 0;
	await stashCmd.handler("draft 11", makeCtx());
	assert.equal(
		notices.at(-1)?.message,
		"Stash full (10 drafts); stashed: draft 11; dropped oldest: draft 1",
	);
	assert.equal(notices.at(-1)?.level, "info");
	const stored = requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash");
	assert.deepEqual(stored.drafts, [
		"draft 11",
		"draft 10",
		"draft 9",
		"draft 8",
		"draft 7",
		"draft 6",
		"draft 5",
		"draft 4",
		"draft 3",
		"draft 2",
	]);
});

await test("stash-list supports restore, delete, clear, scoped notices, and headless summaries", async (t) => {
	let editorText = "";
	const pasteInputs: string[] = [];
	let confirmCalls = 0;
	const { file, stashCmd, stashListCmd, notices, makeCtx } = await stashHarness(t, {
		prefix: "pi-kit-stash-list-",
		cwdName: "project-scope",
		ui: {
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				editorText = text;
			},
			pasteToEditor: (text: string) => {
				pasteInputs.push(text);
				editorText += text;
			},
			confirm: async () => {
				confirmCalls += 1;
				return true;
			},
		},
	});
	await stashCmd.handler("first draft", makeCtx());
	await stashCmd.handler("second draft", makeCtx());

	editorText = "old";
	notices.length = 0;
	await stashListCmd.handler("restore", makeCtx({ mode: "rpc" }));
	assert.equal(editorText, "second draft");
	assert.deepEqual(readStoredDrafts(file), ["second draft", "first draft"]);
	assert.match(notices.at(-1)?.message ?? "", /kept it in stash.*unacknowledged/i);

	editorText = "";
	await stashListCmd.handler("restore 2", makeCtx({ mode: "rpc" }));
	assert.equal(editorText, "first draft");
	notices.length = 0;
	await stashListCmd.handler("restore 3", makeCtx({ mode: "rpc" }));
	assert.equal(notices.at(-1)?.message, "No stashed draft #3 (found 2)");
	assert.equal(notices.at(-1)?.level, "warning");

	editorText = "";
	notices.length = 0;
	await stashListCmd.handler("restore 1", makeCtx());
	assert.equal(editorText, "second draft");
	assert.equal(pasteInputs.length, 0, "blank editor restore should replace editor text");
	assert.deepEqual(readStoredDrafts(file), ["first draft"]);
	editorText = "existing";
	await stashListCmd.handler("restore", makeCtx());
	assert.equal(editorText, "existingfirst draft");
	assert.equal(pasteInputs.at(-1), "first draft");
	assert.deepEqual(readStoredDrafts(file), []);
	notices.length = 0;
	await stashListCmd.handler("restore", makeCtx());
	assert.equal(notices.at(-1)?.message, "No stashed drafts in project-scope");
	assert.equal(notices.at(-1)?.level, "warning");

	await stashCmd.handler("after newline", makeCtx());
	editorText = "existing\n";
	await stashListCmd.handler("restore", makeCtx());
	assert.equal(editorText, "existing\nafter newline");
	assert.equal(pasteInputs.at(-1), "after newline");
	assert.deepEqual(readStoredDrafts(file), []);

	await stashCmd.handler("alpha", makeCtx());
	await stashCmd.handler("beta", makeCtx());
	notices.length = 0;
	await stashListCmd.handler("", makeCtx({ mode: "rpc" }));
	assert.equal(
		notices.at(-1)?.message,
		"Stashed drafts in project-scope (latest first):\n1. beta\n2. alpha\nUse /stash-list restore [N], /stash-list delete <N>, or /stash-list clear.",
	);
	assert.equal(notices.at(-1)?.level, "info");
	confirmCalls = 0;
	notices.length = 0;
	await stashListCmd.handler("delete 2", makeCtx({ mode: "rpc" }));
	assert.equal(confirmCalls, 0);
	assert.deepEqual(readStoredDrafts(file), ["beta"]);
	assert.equal(notices.at(-1)?.message, "Deleted stashed draft: alpha");
	notices.length = 0;
	await stashListCmd.handler("delete 5", makeCtx());
	assert.equal(notices.at(-1)?.message, "No stashed draft #5 (found 1)");
	notices.length = 0;
	await stashListCmd.handler("bogus", makeCtx());
	assert.match(notices.at(-1)?.message ?? "", /Unknown \/stash-list action/);
	assert.equal(notices.at(-1)?.level, "warning");

	const stderr: string[] = [];
	const stderrMock = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	await stashListCmd.handler("", makeCtx({ hasUI: false, mode: "print" }));
	assert.equal(
		stderr[0],
		"Stashed drafts in project-scope (latest first):\n1. beta\nUse /stash-list delete <N> to remove a draft.\n",
	);

	await stashCmd.handler("", makeCtx({ hasUI: false, mode: "print" }));
	assert.equal(
		stderr[1],
		"Headless mode cannot read the editor; use /stash <text> to stash text.\n",
	);
	await stashListCmd.handler("bogus", makeCtx({ hasUI: false, mode: "print" }));
	assert.match(stderr[2] ?? "", /^Unknown \/stash-list action/);
	await stashListCmd.handler("restore 1", makeCtx({ hasUI: false, mode: "print" }));
	assert.equal(stderr[3], "Restore requires an interactive editor; nothing restored.\n");
	assert.deepEqual(readStoredDrafts(file), ["beta"]);
	await stashListCmd.handler("clear", makeCtx({ hasUI: false, mode: "print" }));
	assert.equal(stderr[4], "Clear requires an interactive UI to confirm; nothing cleared.\n");
	assert.deepEqual(readStoredDrafts(file), ["beta"]);
	await stashListCmd.handler("delete 1", makeCtx({ hasUI: false, mode: "print" }));
	assert.equal(stderr[5], "Deleted stashed draft: beta\n");
	assert.deepEqual(readStoredDrafts(file), []);

	await stashCmd.handler("gamma", makeCtx());
	await stashCmd.handler("delta", makeCtx());
	confirmCalls = 0;
	notices.length = 0;
	await stashListCmd.handler("clear", makeCtx({ mode: "rpc" }));
	assert.equal(confirmCalls, 1);
	assert.deepEqual(readStoredDrafts(file), []);
	assert.equal(notices.at(-1)?.message, "Cleared stashed drafts");
	confirmCalls = 0;
	notices.length = 0;
	await stashListCmd.handler("clear", makeCtx({ mode: "rpc" }));
	assert.equal(confirmCalls, 0, "clearing an empty stash must not prompt");
	assert.deepEqual(notices.at(-1), {
		message: "No stashed drafts in project-scope",
		level: "warning",
	});
	await stashListCmd.handler("clear", makeCtx({ hasUI: false, mode: "print" }));
	await stashListCmd.handler("", makeCtx({ hasUI: false, mode: "print" }));
	stderrMock.mock.restore();
	assert.equal(stderr[6], "No stashed drafts in project-scope\n");
	assert.equal(stderr[7], "No stashed drafts in project-scope\n");
});

await test("stash picker confirms deletes, handles aborts, and detects stale deletes", async (t) => {
	const confirms: Array<{ title: string; message: string; signal: AbortSignal | undefined }> = [];
	const statuses = new Map<string, string | undefined>();
	let confirmResult = true;
	let confirmError: Error | undefined;
	let customImpl: () => Promise<{ action: string; index?: number }> = async () => ({
		action: "cancel",
	});
	const { cwd, file, stashCmd, stashListCmd, notices, makeCtx } = await stashHarness(t, {
		prefix: "pi-kit-stash-delete-",
		ui: {
			setStatus: (key: string, text: string | undefined) => {
				statuses.set(key, text);
			},
			confirm: async (title: string, message: string, options?: { signal?: AbortSignal }) => {
				confirms.push({ title, message, signal: options?.signal });
				if (confirmError !== undefined) {
					throw confirmError;
				}
				return confirmResult;
			},
			custom: async () => await customImpl(),
		},
	});
	await stashCmd.handler("only draft", makeCtx());

	let picks = 0;
	customImpl = async () => (picks++ === 0 ? { action: "delete", index: 0 } : { action: "cancel" });
	confirmResult = false;
	confirms.length = 0;
	await stashListCmd.handler("", makeCtx());
	assert.equal(confirms.length, 1);
	const confirmation = confirms[0];
	assert.ok(confirmation);
	assert.equal(confirmation.title, "Delete stashed draft?");
	assert.match(confirmation.message, /only draft/);
	assert.ok(confirmation.signal instanceof AbortSignal);
	assert.deepEqual(readStoredDrafts(file), ["only draft"]);

	confirmResult = true;
	picks = 0;
	notices.length = 0;
	await stashListCmd.handler("", makeCtx());
	assert.deepEqual(readStoredDrafts(file), []);
	assert.equal(notices.at(-1)?.message, "Deleted stashed draft: only draft");

	await stashCmd.handler("abort draft", makeCtx());
	confirmError = Object.assign(new Error("confirm aborted"), { name: "AbortError" });
	customImpl = async () => ({ action: "delete", index: 0 });
	notices.length = 0;
	await stashListCmd.handler("", makeCtx());
	assert.deepEqual(readStoredDrafts(file), ["abort draft"]);
	assert.equal(notices.length, 0);

	confirmError = undefined;
	confirmResult = true;
	customImpl = async () => {
		writeFileSync(file, JSON.stringify({ cwd, drafts: [] }));
		return { action: "delete", index: 0 };
	};
	notices.length = 0;
	await stashListCmd.handler("", makeCtx());
	assert.equal(notices.at(-1)?.message, "Draft is no longer in stash");
	assert.equal(notices.at(-1)?.level, "warning");

	await stashCmd.handler("live one", makeCtx());
	await stashCmd.handler("live two", makeCtx());
	confirmResult = true;
	confirmError = undefined;
	picks = 0;
	let reopenedStatus: string | undefined;
	customImpl = async () => {
		if (picks++ === 0) {
			return { action: "delete", index: 0 };
		}
		reopenedStatus = statuses.get("pi-stash");
		return { action: "cancel" };
	};
	await stashListCmd.handler("", makeCtx());
	assert.match(reopenedStatus ?? "", /1 draft/);
});

await test("stash picker fits small terminals, resizes with selection, truncates labels, and honors custom keybindings", async (t) => {
	let restoredText = "";
	const {
		stashCmd,
		stashListCmd,
		makeCtx: makeBaseCtx,
	} = await stashHarness(t, {
		prefix: "pi-kit-stash-picker-",
		ui: {
			setEditorText: (text: string) => {
				restoredText = text;
			},
		},
	});
	for (let index = 1; index <= 8; index++) {
		await stashCmd.handler(`draft ${index}`, makeBaseCtx());
	}
	await stashCmd.handler(`long ${"word ".repeat(40)}`, makeBaseCtx());

	const globalKeys = getKeybindings();
	const previousBindings = globalKeys.getUserBindings();
	let terminalRows = 15;
	let rendered: readonly string[] = [];
	let resized: readonly string[] = [];
	const pickerCtxFor = (
		keys: KeybindingsManager,
		drive: (component: {
			render: (width: number) => readonly string[];
			handleInput: (data: string) => void;
		}) => void,
	) => ({
		...makeBaseCtx(),
		ui: {
			...makeBaseCtx().ui,
			custom: async (
				factory: (
					tui: {
						requestRender: () => void;
						mode: "fullscreen";
						terminal: { rows: number; columns: number };
					},
					theme: { fg: (_c: string, text: string) => string; bold: (text: string) => string },
					keybindings: KeybindingsManager,
					done: (value: unknown) => void,
				) => {
					render: (width: number) => readonly string[];
					handleInput: (data: string) => void;
					capturesViewportInput: boolean;
				},
				options?: { blocked?: { kind?: string; message?: string } },
			) =>
				await new Promise<unknown>((settle) => {
					const blocked = options?.blocked;
					assert.ok(blocked);
					assert.equal(blocked.kind, "question");
					assert.match(blocked.message ?? "", /Choose a stashed draft in project/);
					const component = factory(
						{
							requestRender: () => undefined,
							mode: "fullscreen",
							terminal: {
								get rows() {
									return terminalRows;
								},
								columns: 80,
							},
						},
						{ fg: (_c: string, text: string) => text, bold: (text: string) => text },
						keys,
						settle,
					);
					drive(component);
				}),
		},
	});
	try {
		globalKeys.setUserBindings({
			...previousBindings,
			"tui.select.up": "k",
			"tui.select.down": "j",
			"tui.select.confirm": "space",
			"tui.select.cancel": "x",
		});
		await stashListCmd.handler(
			"",
			pickerCtxFor(globalKeys, (component) => {
				rendered = component.render(80);
				component.handleInput("j");
				terminalRows = 12;
				resized = component.render(80);
				component.handleInput("x");
			}),
		);
		await stashListCmd.handler(
			"",
			pickerCtxFor(globalKeys, (component) => {
				component.render(80);
				component.handleInput("j");
				component.handleInput(" ");
			}),
		);
		assert.equal(restoredText, "draft 8", "custom confirm key (space) restores the selected draft");

		globalKeys.setUserBindings({
			...previousBindings,
			"tui.select.up": [],
			"tui.select.down": [],
			"tui.select.confirm": [],
			"tui.select.cancel": "x",
		});
		let unboundHints = "";
		await stashListCmd.handler(
			"",
			pickerCtxFor(globalKeys, (component) => {
				unboundHints = stripAnsi(component.render(80).join("\n"));
				component.handleInput("x");
			}),
		);
		assert.doesNotMatch(unboundHints, /unbound/);
		assert.doesNotMatch(unboundHints, /navigate/);
		assert.doesNotMatch(unboundHints, /restore/);
		assert.match(unboundHints, /x cancel/);
	} finally {
		globalKeys.setUserBindings(previousBindings);
	}

	assert.ok(
		rendered.length <= 12,
		`expected picker to leave 3 footer rows at 80x15, got ${rendered.length} rows`,
	);
	const text = stripAnsi(rendered.join("\n"));
	assert.ok(text.includes("Stashed Drafts (9) · project"));
	assert.ok(rendered.every((line) => visibleWidth(line) <= 80));
	assert.ok(text.includes("…"), "long latest draft should truncate with an ellipsis");
	assert.ok(text.includes("(1/9)"), "the scroll row should be budgeted into the picker height");
	assert.ok(
		rendered.some((line) => stripAnsi(line).startsWith("→ 1.")),
		"the selected latest draft should stay visible",
	);
	assert.match(text, /k\/j navigate/);
	assert.match(text, /space restore/);
	assert.match(text, /x cancel/);
	assert.match(text, /ctrl\+d delete/);
	assert.ok(
		rendered.every((line) => !line.trim().startsWith("•") && !line.trim().endsWith("•")),
		"hints should wrap on hint boundaries without splitting separators",
	);
	assert.ok(
		resized.length <= 9,
		`expected picker to leave 3 footer rows at 80x12, got ${resized.length} rows`,
	);
	assert.ok(
		resized.some((line) => line.startsWith("→ 2. draft 8")),
		"resizing should preserve the selected draft",
	);

	const defaultKeys = new KeybindingsManager(TUI_KEYBINDINGS);
	const defaultShortRenders: Array<{ width: number; lines: readonly string[] }> = [];
	await stashListCmd.handler(
		"",
		pickerCtxFor(defaultKeys, (component) => {
			terminalRows = 15;
			defaultShortRenders.push({ width: 80, lines: component.render(80) });
			defaultShortRenders.push({ width: 66, lines: component.render(66) });
			defaultShortRenders.push({ width: 40, lines: component.render(40) });
			component.handleInput("\x1b");
		}),
	);
	for (const shortRender of defaultShortRenders) {
		const shortText = stripAnsi(shortRender.lines.join("\n"));
		assert.ok(
			shortRender.lines.length <= 12,
			`expected picker to leave 3 footer rows at ${shortRender.width}x15, got ${shortRender.lines.length} rows`,
		);
		assert.ok(shortRender.lines.every((line) => visibleWidth(line) <= shortRender.width));
		assert.match(shortText, /Stashed Drafts \(8\) · project/);
		assert.match(shortText, /up\/down navigate/);
		assert.match(shortText, /escape\/ctrl\+c cancel/);
		assert.match(shortText, /\(1\/8\)/);
		assert.ok(
			shortRender.lines.some((line) => stripAnsi(line).startsWith("→ 1.")),
			`the selected draft should stay visible at ${shortRender.width}x15`,
		);
	}
	const narrowRender = defaultShortRenders.find((render) => render.width === 66);
	assert.ok(narrowRender !== undefined);
	assert.match(stripAnsi(narrowRender.lines.join("\n")), /1 line • 205 chars • latest/);
});
