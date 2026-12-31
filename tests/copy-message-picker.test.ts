import assert from "node:assert/strict";
import { test } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { CopyMessagePickerState } from "../extensions/copy-message-state.ts";
import { altA, copyTheme, mouse } from "./support/copy-message-harness.test-support.ts";

const chat = [
	{ id: "user", role: "user", text: "user text marked [tool]" },
	{ id: "assistant", role: "assistant", text: "assistant reply" },
];
const tools = [
	{ id: "tool", role: "toolResult", text: "match tool" },
	{ id: "shell", role: "bashExecution", text: "shell output" },
];
const other = [
	{ id: "custom", role: "custom", text: "match custom" },
	{ id: "branch", role: "branchSummary", text: "branch summary" },
	{ id: "compaction", role: "compactionSummary", text: "compaction summary" },
	{ id: "new-role", role: "future", text: "new message type" },
];

function picker(
	messages: ConstructorParameters<typeof CopyMessagePickerState>[0],
	includeAll = false,
) {
	const state = new CopyMessagePickerState(messages, "raw", includeAll);
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	return {
		state,
		key: (key: string) => state.handleInput(key, keys),
		render: (width = 80, rows = 24) => state.render(width, copyTheme, keys, "fullscreen", rows),
	};
}

await test("copy picker defaults to chat and gives tools and other messages independent filters", () => {
	const { key, render } = picker([...chat, ...tools, ...other]);
	const text = () => render().join("\n");
	assert.match(text(), /user text marked \[tool\]/);
	assert.doesNotMatch(text(), /match tool|match custom/);
	key("\x1b[99;3u");
	for (const { text: message } of other) {
		assert.ok(text().includes(message));
	}
	assert.doesNotMatch(text(), /match tool|shell output/);
	key("\x14");
	assert.match(text(), /match tool/);
	assert.match(text(), /shell output/);
	assert.match(text(), /Alt\+A chat/);
	key(altA);
	assert.doesNotMatch(text(), /match tool|match custom/);
});

await test("copy picker returns to chat when all available roles are visible, even with no assistant messages", () => {
	const { key, render, state } = picker([...chat.slice(0, 1), ...tools], true);
	key("\x01");
	assert.match(render()[0] ?? "", /chat only/);
	key(altA);
	assert.match(render()[0] ?? "", /2 hidden/);
	assert.equal(state.selectedCopyText(), "user text marked [tool]");
});

await test("copy picker title hitbox requires a press inside the pill and never overlaps a message row", () => {
	for (const width of [80, 28]) {
		const { render, state } = picker([...chat, ...tools]);
		const lines = render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		const title = lines[0] ?? "";
		const start = title.indexOf("[");
		const last = title.indexOf("]");
		const listRow = lines.findIndex((line) => line.includes("1. user"));
		assert.ok(start > 0 && last > start && listRow > 0);
		const press = (x: number, y = 0) => state.handleMouse(mouse("press", x, y, width));
		const click = (x: number, y = 0) => state.handleMouse(mouse("click", x, y, width));
		assert.equal(click(start), "none");
		for (const [from, to, row] of [
			[start - 1, start, 0],
			[start, last + 1, 0],
			[start, start, listRow],
		] as const) {
			press(from);
			assert.equal(click(to, row), "none");
		}
		press(start, listRow);
		assert.equal(state.handleMouse(mouse("release", start, 0, width)), "none");
		assert.equal(state.selectedCopyText(), chat[0]?.text);
		press(start);
		assert.equal(click(last), "render");
		const expanded = render(width);
		assert.equal(
			expanded.length,
			lines.length,
			"the bottom-anchored title must stay under the pointer",
		);
		assert.match(expanded[0] ?? "", /chat only|\[all\]/);
		press(start);
		assert.equal(click(start), "render");
		assert.match(render(width)[0] ?? "", /2 hidden/);
	}
});

await test("copy picker keeps the selected message and screen row across filters and restores the search anchor", () => {
	const messages = Array.from({ length: 40 }, (_, index) => ({
		id: "unknown",
		role: index % 2 === 0 ? "toolResult" : "assistant",
		text: `entry ${index}`,
	}));
	const { key, render, state } = picker(messages);
	const selectedRow = () => render().findIndex((line) => line.startsWith("→"));
	for (let index = 0; index < 4; index++) {
		key("\x1b[A");
	}
	const row = selectedRow();
	assert.ok(row > 0);
	assert.equal(state.selectedCopyText(), "entry 31");
	key(altA);
	assert.equal(state.selectedCopyText(), "entry 31");
	assert.equal(selectedRow(), row);
	key("\x1b[A");
	key(altA);
	assert.equal(state.selectedCopyText(), "entry 29");
	key("\t");
	key("\x1b[109;3u");
	key("8");
	assert.match(render().join("\n"), /No matching user or assistant messages \(4 hidden/);
	key(altA);
	assert.match(render().join("\n"), /Peek metadata/);
	assert.match(state.selectedCopyText() ?? "", /entry [\d]*8$/);
	key("\x7f");
	assert.equal(state.selectedCopyText(), "assistant: entry 29");
});

await test("copy picker counts hidden search matches and never confirms an empty selection", () => {
	const { key, render, state } = picker([...tools, ...other]);
	assert.equal(key("\r"), "none");
	key("\x1b[200~match\x1b[201~");
	assert.match(render().join("\n"), /2 hidden/);
	key("z");
	assert.match(render().join("\n"), /No messages match search/);
	key("\x7f");
	key(altA);
	assert.equal(key("\r"), "copy");
	assert.match(state.selectedCopyText() ?? "", /match/);
});

await test("copy picker peek stays within short viewports and keeps selection, content and truncation visible", () => {
	const longBody = Array.from({ length: 40 }, (_, index) => `body line ${index + 1}`).join("\n");
	const messages = Array.from({ length: 8 }, (_, index) => ({
		id: String(index),
		role: "user",
		text: index === 7 ? longBody : "short",
	}));
	const state = new CopyMessagePickerState(messages);
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	state.handleInput("\t", keys);
	for (const rows of [13, 24]) {
		const lines = state.render(80, copyTheme, keys, "regular", rows);
		const text = lines.join("\n");
		assert.ok(lines.length <= rows - 3, `picker clipped at ${rows} terminal rows`);
		assert.match(text, /→ 8\./);
		assert.match(text, /Peek raw user message/);
		assert.match(text, /body line 2/);
		assert.match(text, /more wrapped lines/);
		assert.match(text, /Tab peek/);
	}
});

await test("copy picker copies the pressed message even when peek moves a different row or the title under the pointer", () => {
	for (const [first, last, underPointer] of [
		["first line\nsecond line", "short", /assistant/],
		["short", "one\ntwo\nthree", /Copy message/],
	] as const) {
		const { key, render, state } = picker([
			{ id: "first", role: "user", text: first },
			...other.slice(0, 1),
			{ id: "last", role: "assistant", text: last },
		]);
		key("\t");
		const before = render(80, 40);
		const x = before[0]?.indexOf("[") ?? -1;
		const row = before.findIndex((line) => line.includes("1. user"));
		assert.ok(x > 0 && row > 0);
		const pressed = mouse("press", x, row, 80);
		assert.equal(state.handleMouse(pressed), "render");
		const after = render(80, 40);
		const y = row + after.length - before.length;
		assert.match(after[y] ?? "", underPointer);
		assert.equal(state.handleMouse({ ...pressed, type: "click", y }), "copy");
		assert.equal(state.selectedCopyText(), first);
		assert.match(after[0] ?? "", /1 hidden/);
	}
});

await test("clicking a visible row in a long copy list does not scroll it away before release", () => {
	const messages = Array.from({ length: 20 }, (_, index) => ({
		id: String(index),
		role: "user",
		text: `message-${index + 1}`,
	}));
	const { render, state } = picker(messages);
	const before = render(100);
	const row = before.findIndex((line) => line.includes("message-13"));
	assert.ok(row > 0);
	assert.equal(state.handleMouse(mouse("press", 4, row, 100)), "render");
	assert.match(render(100)[row] ?? "", /→.*message-13/);
	assert.equal(state.handleMouse(mouse("click", 4, row, 100)), "copy");
	assert.equal(state.selectedCopyText(), "message-13");
});
