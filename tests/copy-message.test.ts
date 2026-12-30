import assert from "node:assert/strict";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	DefaultResourceLoader,
	initTheme,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	CombinedAutocompleteProvider,
	getNativeClipboard,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	collectCopyableMessages,
	collectProjectedMessages,
	getMostRecentUserMessage,
	latestCopyableMessage,
} from "../extensions/copy-message-content.ts";
import { CopyMessagePickerState } from "../extensions/copy-message-state.ts";
import type { DeferredImageOptions } from "../extensions/session-entries.ts";
import {
	commandFor,
	drivenHandlers,
	invisibleReplies,
	soleExtension,
} from "./support/test-harness.test-support.ts";
import {
	altA,
	altC,
	copyHistory,
	copyKeys,
	copyTheme,
	mouse,
} from "./support/copy-message-harness.test-support.ts";

const root = resolve(import.meta.dirname, "..");
initTheme("dark", false);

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
	delete process.env["SSH_CONNECTION"];
	delete process.env["SSH_CLIENT"];
	delete process.env["SSH_TTY"];
	delete process.env["MOSH_CONNECTION"];
	delete process.env["PI_CLIPBOARD_OSC52"];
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
		process.env["PATH"] = `${cwd}:${process.env["PATH"] ?? ""}`;
		process.env["TERMUX_VERSION"] = "fixture";
		process.env["PI_TEST_CLIPBOARD"] = file;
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
	for (const handler of drivenHandlers(extension)["session_start"] ?? []) {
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
	process.env["PATH"] = cwd;
	const readerStub = `#!/bin/sh\nprintf '%s\\n' "$0" >> ${JSON.stringify(readbackLog)}\nprintf 'wrong'\n`;
	for (const name of ["pbpaste", "termux-clipboard-get", "wl-paste", "xclip", "xsel"]) {
		writeFileSync(join(cwd, name), readerStub, { mode: 0o700 });
	}
	for (const name of ["pbcopy", "termux-clipboard-set", "wl-copy"]) {
		writeFileSync(join(cwd, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	}
	if (process.platform === "linux") {
		process.env["TERMUX_VERSION"] = "fixture";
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
	for (const handler of drivenHandlers(ext)["session_start"] ?? []) {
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

	process.env["SSH_TTY"] = "/dev/pts/1";
	await checkUnverified(
		baseCtx,
		"SSH_TTY",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env["SSH_TTY"];

	process.env["SSH_CLIENT"] = "10.0.0.1 54321 22";
	await checkUnverified(
		baseCtx,
		"SSH_CLIENT",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env["SSH_CLIENT"];

	process.env["MOSH_CONNECTION"] = "mosh";
	await checkUnverified(
		baseCtx,
		"MOSH_CONNECTION",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env["MOSH_CONNECTION"];

	process.env["PI_CLIPBOARD_OSC52"] = "1";
	await checkUnverified(
		baseCtx,
		"PI_CLIPBOARD_OSC52",
		/Copy requested for user message; SSH session cannot verify local clipboard delivery/,
	);
	delete process.env["PI_CLIPBOARD_OSC52"];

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

	process.env["SSH_CONNECTION"] = "";
	process.env["SSH_TTY"] = "   ";
	process.env["SSH_CLIENT"] = "";
	process.env["MOSH_CONNECTION"] = "";
	process.env["PI_CLIPBOARD_OSC52"] = "0";
	await copyCmd.handler("latest", baseCtx);
	delete process.env["SSH_CONNECTION"];
	delete process.env["SSH_TTY"];
	delete process.env["SSH_CLIENT"];
	delete process.env["MOSH_CONNECTION"];
	delete process.env["PI_CLIPBOARD_OSC52"];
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
	delete process.env["TERMUX_VERSION"];
	if (process.platform === "linux") {
		process.env["DISPLAY"] = ":99";
	}
	process.env["PATH"] = emptyBin;
	await copyCmd.handler("latest", printCtx);
	assert.equal(stderr.length, 1);
	const firstError = stderr.at(0);
	assert.ok(firstError !== undefined);
	assert.match(firstError, /clipboard unavailable/i);
});
