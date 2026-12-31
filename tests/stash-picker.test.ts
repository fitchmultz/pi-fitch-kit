import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { stripAnsi } from "../extensions/visible-text.ts";
import { readStoredDrafts, stashHarness } from "./support/stash-harness.test-support.ts";

initTheme("dark", false);

type Picker = {
	capturesViewportInput: boolean;
	render: (width: number) => readonly string[];
	handleInput: (key: string) => void;
	handleMouse: (event: TuiMouseEvent) => void;
};
type Terminal = { rows: number; columns: number };

function drivePicker(
	terminal: Terminal,
	keys: KeybindingsManager,
	drive: (picker: Picker) => void,
) {
	return async (
		factory: (
			tui: { mode: "fullscreen"; terminal: Terminal; requestRender: () => void },
			theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
			bindings: KeybindingsManager,
			done: (result: unknown) => void,
		) => Picker,
		options?: { blocked?: { kind?: string; message?: string } },
	): Promise<unknown> =>
		await new Promise((done) => {
			const blocked = options?.blocked;
			assert.ok(blocked);
			assert.equal(blocked.kind, "question");
			assert.match(blocked.message ?? "", /stashed draft.*project/);
			const picker = factory(
				{ mode: "fullscreen", terminal, requestRender: () => undefined },
				{ fg: (_color, text) => text, bold: (text) => text },
				keys,
				done,
			);
			assert.equal(picker.capturesViewportInput, true);
			drive(picker);
		});
}

await test("stash picker restores the clicked draft in fullscreen", async (t) => {
	const { editor, file, makeCtx, stashCmd, stashListCmd } = await stashHarness(t);
	for (const draft of ["older draft", "newer draft"]) {
		await stashCmd.handler(draft, makeCtx());
	}
	const custom = drivePicker(
		{ rows: 24, columns: 80 },
		new KeybindingsManager(TUI_KEYBINDINGS),
		(picker) => {
			const lines = picker.render(80);
			const row = lines.findIndex((line) => line.includes("older draft"));
			assert.ok(row >= 0);
			for (const type of ["press", "click"] as const) {
				picker.handleMouse({
					type,
					button: "left",
					x: 4,
					y: row,
					screenX: 4,
					screenY: row,
					width: 80,
					height: lines.length,
					shift: false,
					alt: false,
					ctrl: false,
				});
			}
		},
	);
	await stashListCmd.handler("", makeCtx({ ui: { custom } }));
	assert.equal(editor.text, "older draft");
	assert.deepEqual(readStoredDrafts(file), ["newer draft"]);
});

await test("stash picker keeps its selection and keyboard hints through a short, narrow resize", async (t) => {
	const { editor, makeCtx, stashCmd, stashListCmd } = await stashHarness(t);
	for (const draft of [
		...Array.from({ length: 8 }, (_, index) => `draft ${index + 1}`),
		`long ${"word ".repeat(40)}`,
	]) {
		await stashCmd.handler(draft, makeCtx());
	}
	const terminal = { rows: 15, columns: 80 };
	const previous = getKeybindings();
	const keys = new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.select.up": "k",
		"tui.select.down": "j",
		"tui.select.confirm": "space",
		"tui.select.cancel": [],
	});
	const custom = drivePicker(terminal, keys, (picker) => {
		const initial = picker.render(terminal.columns);
		assert.ok(initial.length <= terminal.rows - 3);
		assert.match(stripAnsi(initial.join("\n")), /long word[^\n]*…/);
		picker.handleInput("j");
		terminal.rows = 12;
		terminal.columns = 40;
		const resized = picker.render(terminal.columns);
		const text = stripAnsi(resized.join("\n"));
		assert.ok(resized.length <= terminal.rows - 3);
		assert.ok(resized.every((line) => visibleWidth(line) <= terminal.columns));
		assert.match(text, /→ 2\. draft 8/);
		assert.match(text, /k\/j navigate/);
		assert.match(text, /space restore/);
		assert.doesNotMatch(text, /cancel|unbound/);
		picker.handleInput(" ");
	});
	// Pi's SelectList resolves its keyboard actions through the host's binding manager.
	setKeybindings(keys);
	try {
		await stashListCmd.handler("", makeCtx({ ui: { custom } }));
	} finally {
		setKeybindings(previous);
	}
	assert.equal(editor.text, "draft 8");
});

for (const decision of ["deny", "abort", "confirm", "stale"] as const) {
	await test(`stash picker handles a ${decision} delete without removing another draft`, async (t) => {
		const { cwd, file, makeCtx, notices, statuses, stashCmd, stashListCmd } = await stashHarness(t);
		for (const draft of ["older", "selected"]) {
			await stashCmd.handler(draft, makeCtx());
		}
		const noticeCount = notices.length;
		let opened = 0;
		let reopenedStatus: string | undefined;
		const confirm = t.mock.fn(
			async (_title: string, message: string, options?: { signal?: AbortSignal }) => {
				assert.match(message, /selected/);
				assert.ok(options?.signal instanceof AbortSignal);
				if (decision === "abort") {
					throw new DOMException("Confirmation cancelled", "AbortError");
				}
				return decision !== "deny";
			},
		);
		const ctx = makeCtx({
			ui: {
				confirm,
				custom: async () => {
					if (opened++ > 0) {
						reopenedStatus = statuses.get("pi-stash");
						return { action: "cancel" };
					}
					if (decision === "stale") {
						writeFileSync(file, JSON.stringify({ cwd, drafts: ["older"] }));
					}
					return { action: "delete", index: 0 };
				},
			},
		});
		await stashListCmd.handler("", ctx);
		assert.equal(confirm.mock.callCount(), 1);
		if (decision === "confirm" || decision === "stale") {
			assert.deepEqual(readStoredDrafts(file), ["older"]);
			assert.match(reopenedStatus ?? "", /1 draft/);
			assert.match(
				notices.at(-1)?.message ?? "",
				decision === "stale" ? /no longer in stash/ : /Deleted stashed draft: selected/,
			);
		} else {
			assert.deepEqual(readStoredDrafts(file), ["selected", "older"]);
			assert.equal(notices.length, noticeCount);
		}
	});
}

await test("stash ignores cancellation from either the picker or its clear confirmation", async (t) => {
	const { file, makeCtx, notices, stashCmd, stashListCmd } = await stashHarness(t);
	await stashCmd.handler("saved draft", makeCtx());
	const noticeCount = notices.length;
	const abort = async (): Promise<never> => {
		throw new DOMException("Dialog cancelled", "AbortError");
	};
	for (const ui of [
		{ custom: abort },
		{ custom: async () => ({ action: "clear" }), confirm: abort },
	]) {
		await stashListCmd.handler("", makeCtx({ ui }));
		assert.equal(notices.length, noticeCount);
		assert.deepEqual(readStoredDrafts(file), ["saved draft"]);
	}
});
