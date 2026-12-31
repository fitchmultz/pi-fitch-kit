import assert from "node:assert/strict";
import { test } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { buildBreakdown } from "../extensions/ctx-info/breakdown.ts";
import {
	CtxOverlay,
	type CtxOverlayOptions,
	type Snapshot,
} from "../extensions/ctx-info/overlay.ts";

function createOverlay(overrides: Partial<CtxOverlayOptions> = {}) {
	const snapshot: Snapshot = {
		breakdown: buildBreakdown({
			systemPrompt: "p".repeat(400),
			contextFiles: [{ path: "/repo/AGENTS.md", content: "a".repeat(240) }],
			skills: [{ name: "review", description: "Review carefully" }],
			tools: [{ name: "read", description: "Read files", parameters: { type: "object" } }],
			messages: [
				{ role: "user", tokens: 140, content: "hello" },
				{
					role: "assistant",
					tokens: 260,
					content: [
						{ type: "text", text: "answer text" },
						{ type: "thinking", thinking: "deep thought" },
						{ type: "toolCall", name: "read", arguments: {} },
					],
				},
				{ role: "toolResult", tokens: 80, toolName: "read" },
				{ role: "custom", tokens: 30, customType: "note" },
			],
		}),
		usage: { tokens: null, percent: null, contextWindow: 200_000 },
		modelId: "model-id-example",
		contextWindow: 200_000,
		promptSource: "current",
	};
	return new CtxOverlay({
		snapshot,
		tui: { terminal: { rows: 20 }, requestRender: () => undefined },
		theme: { fg: (_, text) => text, bg: (_, text) => text, bold: (text) => text },
		keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
		onClose: () => undefined,
		onRefresh: () => snapshot,
		...overrides,
	});
}

await test("Page Down advances by visible context rows and Page Up returns to the start", () => {
	const overlay = createOverlay();
	const first = overlay.render(100);
	const bodyStart = first.findIndex((line) => line.includes("System prompt"));
	assert.ok(bodyStart > 0);
	assert.match(first.at(-1) ?? "", /\(0\//);
	const visibleRows = first.length - bodyStart - 1;
	overlay.handleInput("\x1b[6~");
	assert.match(overlay.render(100).at(-1) ?? "", new RegExp(`\\(${visibleRows}/`));
	overlay.handleInput("\x1b[5~");
	assert.deepEqual(overlay.render(100), first);
});

await test("narrow /ctx aligns counts, retains percentages, and displays working remapped scroll controls", () => {
	const overlay = createOverlay({
		keybindings: new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.up": "k",
			"tui.select.down": "j",
		}),
	});
	const lines = overlay.render(44);
	assert.ok(lines.every((line) => visibleWidth(line) <= 44));
	const parents = lines.filter((line) => /^ [■□]/.test(line));
	assert.ok(parents.length > 1);
	const child = lines.find((line) => line.includes("context files"));
	assert.ok(child !== undefined);
	const countEnd = (line: string) => /^\D*[\d,]+/.exec(line)?.[0].length;
	for (const parent of parents) {
		assert.equal(countEnd(parent), countEnd(child), parent);
		assert.match(parent, /\d+\.\d%/);
	}
	assert.match(lines.at(-1) ?? "", /k\/j scroll/);
	assert.match(lines.at(-1) ?? "", /close.*r refresh/);

	const narrow = overlay.render(20);
	assert.ok(narrow.every((line) => visibleWidth(line) <= 20));
	assert.match(narrow.at(-1) ?? "", /k\/j/);
	overlay.handleInput("j");
	assert.notDeepEqual(overlay.render(20), narrow);
	overlay.handleInput("k");
	assert.deepEqual(overlay.render(20), narrow);
});

await test("truncation does not expose the transcript through the overlay background", () => {
	const background = "\x1b[48;5;236m";
	const overlay = createOverlay({
		theme: {
			fg: (_, text) => `\x1b[38;5;250m${text}\x1b[39m`,
			bg: (_, text) => `${background}${text}\x1b[49m`,
			bold: (text) => `\x1b[1m${text}\x1b[22m`,
		},
	});
	const lines = overlay.render(40);
	assert.ok(
		lines.some((line) => line.includes("...")),
		"fixture must exercise truncation",
	);
	for (const line of lines) {
		assert.equal(visibleWidth(line), 40);
		let painted = false;
		for (const chunk of line.match(/\x1b\[[0-?]*[ -/]*[@-~]|[^\x1b]+/g) ?? []) {
			if (chunk === background) {
				painted = true;
			} else if (chunk === "\x1b[0m" || chunk === "\x1b[49m") {
				painted = false;
			} else if (!chunk.startsWith("\x1b")) {
				assert.ok(painted, `background missing behind ${JSON.stringify(chunk)}`);
			}
		}
	}
});

await test("/ctx keeps unknown usage and current prompt provenance readable at narrow width", () => {
	const lines = createOverlay().render(68);
	assert.ok(lines.every((line) => visibleWidth(line) <= 68));
	const screen = lines.join("\n");
	assert.match(screen, /Pi context usage: unknown until next reply/);
	assert.match(screen, /current Pi prompt \(guidance may differ\)/);
});
