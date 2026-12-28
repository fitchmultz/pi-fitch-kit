import { DynamicBorder, type ExtensionContext, rawKeyHint } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	Text,
	truncateToWidth,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { clampSelectedIndex, compactCwdScope, previewDraft } from "./stash-state.ts";
import { isAbortError } from "./errno.ts";

export type DraftPickerResult =
	| { action: "restore"; index: number }
	| { action: "delete"; index: number }
	| { action: "clear" }
	| { action: "cancel" }
	| { action: "unsupported" };

// The picker only opens while drafts exist, so the footer includes the stash status row.
const STASHED_FOOTER_ROWS = 3;

function buildDraftItems(drafts: readonly string[]): SelectItem[] {
	return drafts.map((draft, index) => {
		const lineCount = draft.split(/\r?\n/).length;
		const latestLabel = index === 0 ? " • latest" : "";
		return {
			value: `${index}`,
			label: `${index + 1}. ${previewDraft(draft, 64)}`,
			description: `${lineCount} line${lineCount === 1 ? "" : "s"} • ${draft.length} chars${latestLabel}`,
		};
	});
}

function wrapHints(hints: readonly string[], width: number, separator: string): string {
	const lines: string[] = [];
	let current = "";
	for (const hint of hints) {
		if (current === "") {
			current = hint;
			continue;
		}
		const candidate = `${current}${separator}${hint}`;
		if (visibleWidth(candidate) <= width) {
			current = candidate;
		} else {
			lines.push(current);
			current = hint;
		}
	}
	if (current !== "") {
		lines.push(current);
	}
	return lines.join("\n");
}

export async function showDraftPicker(
	ctx: ExtensionContext,
	drafts: readonly string[],
	selectedIndex: number,
	interaction: AbortController,
	scope: string = compactCwdScope(ctx.cwd),
): Promise<DraftPickerResult> {
	const isCancelled = (): boolean => interaction.signal.aborted;
	if (isCancelled()) {
		return { action: "cancel" };
	}
	if (!ctx.hasUI || ctx.mode !== "tui") {
		return { action: "unsupported" };
	}

	const items = buildDraftItems(drafts);
	let abortListener: (() => void) | undefined;

	try {
		return await ctx.ui.custom<DraftPickerResult>(
			(tui, theme, keybindings, done) => {
				let settled = false;
				const finish = (result: DraftPickerResult, defer = false): void => {
					if (settled) {
						return;
					}
					settled = true;
					if (abortListener !== undefined) {
						interaction.signal.removeEventListener("abort", abortListener);
						abortListener = undefined;
					}
					if (defer) {
						queueMicrotask(() => {
							done(result);
						});
					} else {
						done(result);
					}
				};
				abortListener = (): void => finish({ action: "cancel" });
				if (interaction.signal.aborted) {
					abortListener();
				} else {
					interaction.signal.addEventListener("abort", abortListener, { once: true });
				}
				const container = new Container();
				container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
				const titleText = new Text(
					theme.fg("accent", theme.bold(`Stashed Drafts (${drafts.length}) · ${scope}`)),
					1,
					0,
				);
				container.addChild(titleText);

				const maxDescriptionWidth = items.reduce(
					(max, item) => Math.max(max, visibleWidth(item.description ?? "")),
					0,
				);
				const maxPrimaryForWidth = (width: number): number =>
					Math.max(1, Math.min(48, width - 4 - maxDescriptionWidth));
				let currentSelectedIndex = clampSelectedIndex(selectedIndex, items.length);
				const listTheme = {
					selectedPrefix: (text: string) => theme.fg("accent", text),
					selectedText: (text: string) => theme.fg("accent", text),
					description: (text: string) => theme.fg("muted", text),
					scrollInfo: (text: string) => theme.fg("dim", text),
					noMatch: (text: string) => theme.fg("warning", text),
				};
				const createSelectList = (maxVisible: number, maxPrimary: number): SelectList => {
					const list = new SelectList(items, maxVisible, listTheme, {
						maxPrimaryColumnWidth: maxPrimary,
						truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, "…"),
					});
					list.setSelectedIndex(currentSelectedIndex);
					list.onSelect = (item) => finish({ action: "restore", index: Number(item.value) });
					list.onCancel = () => finish({ action: "cancel" });
					list.onSelectionChange = (item) => {
						currentSelectedIndex = Number(item.value);
					};
					return list;
				};

				const hint = (bound: readonly string[], description: string): string | undefined =>
					bound.length > 0 ? rawKeyHint(bound.join("/"), description) : undefined;
				const hints = [
					hint(
						[...keybindings.getKeys("tui.select.up"), ...keybindings.getKeys("tui.select.down")],
						"navigate",
					),
					hint(keybindings.getKeys("tui.select.confirm"), "restore"),
					rawKeyHint("ctrl+d", "delete"),
					rawKeyHint("ctrl+x", "clear all"),
					hint(keybindings.getKeys("tui.select.cancel"), "cancel"),
				].filter((item): item is string => item !== undefined);
				const separator = theme.fg("dim", " • ");
				const hintText = new Text("", 1, 0);
				const maxVisibleForRows = (rows: number, width: number): number => {
					hintText.setText(wrapHints(hints, Math.max(1, width - 2), separator));
					const chromeRows = 2 + titleText.render(width).length + hintText.render(width).length;
					const listRows = rows - STASHED_FOOTER_ROWS - chromeRows;
					if (items.length <= 10 && items.length <= listRows) {
						return items.length;
					}
					return Math.max(1, Math.min(items.length, 10, listRows - 1));
				};
				let maxVisible = Math.min(items.length, 10);
				let maxPrimaryWidth = 48;
				let selectList = createSelectList(maxVisible, maxPrimaryWidth);
				container.addChild(selectList);
				container.addChild(hintText);
				container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

				return {
					capturesViewportInput: true,
					render(width: number): readonly string[] {
						const nextMaxVisible = maxVisibleForRows(tui.terminal.rows, width);
						const nextMaxPrimaryWidth = maxPrimaryForWidth(width);
						if (nextMaxVisible !== maxVisible || nextMaxPrimaryWidth !== maxPrimaryWidth) {
							maxVisible = nextMaxVisible;
							maxPrimaryWidth = nextMaxPrimaryWidth;
							const nextList = createSelectList(maxVisible, maxPrimaryWidth);
							const listIndex = container.children.indexOf(selectList);
							if (listIndex >= 0) {
								container.children[listIndex] = nextList;
							}
							selectList = nextList;
						}
						return container.render(width);
					},
					invalidate(): void {
						container.invalidate();
					},
					handleMouse(event: TuiMouseEvent) {
						const dispatched = container.handleMouse(event);
						if (dispatched !== undefined) {
							return dispatched;
						}
						if (event.type === "wheel" && event.y >= 0 && event.y < event.height) {
							return selectList.handleMouse(event);
						}
						return;
					},
					dispose(): void {
						if (settled) {
							return;
						}
						// done removes a dialog; let the host finish iterating before it runs.
						finish({ action: "cancel" }, true);
						interaction.abort();
					},
					handleInput(data: string): void {
						if (matchesKey(data, Key.ctrl("d"))) {
							const selected = selectList.getSelectedItem();
							if (selected !== null) {
								finish({ action: "delete", index: Number(selected.value) });
							}
							return;
						}
						if (matchesKey(data, Key.ctrl("x"))) {
							finish({ action: "clear" });
							return;
						}
						selectList.handleInput(data);
						tui.requestRender();
					},
				};
			},
			{ blocked: { kind: "question", message: `Choose a stashed draft in ${scope}` } },
		);
	} catch (error) {
		if (isCancelled() || isAbortError(error)) {
			interaction.abort();
			return { action: "cancel" };
		}
		throw error;
	} finally {
		if (abortListener !== undefined) {
			interaction.signal.removeEventListener("abort", abortListener);
			abortListener = undefined;
		}
	}
}
