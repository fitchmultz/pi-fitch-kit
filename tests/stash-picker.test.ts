import assert from "node:assert/strict";

import { writeFileSync } from "node:fs";

import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	KeybindingsManager,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";

import { stripAnsi } from "../extensions/visible-text.ts";
import { readStoredDrafts, stashHarness } from "./support/stash-harness.test-support.ts";

initTheme("dark", false);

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
