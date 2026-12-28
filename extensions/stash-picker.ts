import {
	DynamicBorder,
	type ExtensionContext,
	keyHint,
	rawKeyHint,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	Text,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { clampSelectedIndex, previewDraft } from "./stash-state.ts";
import { isAbortError } from "./errno.ts";

export type DraftPickerResult =
	| { action: "restore"; index: number }
	| { action: "delete"; index: number }
	| { action: "clear" }
	| { action: "cancel" }
	| { action: "unsupported" };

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

export async function showDraftPicker(
	ctx: ExtensionContext,
	drafts: readonly string[],
	selectedIndex: number,
	interaction: AbortController,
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
		return await ctx.ui.custom<DraftPickerResult>((tui, theme, _keybindings, done) => {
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
			container.addChild(
				new Text(theme.fg("accent", theme.bold(`Stashed Drafts (${drafts.length})`))),
			);

			const selectList = new SelectList(items, Math.min(items.length, 10), {
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			});
			selectList.setSelectedIndex(clampSelectedIndex(selectedIndex, items.length));
			selectList.onSelect = (item) => finish({ action: "restore", index: Number(item.value) });
			selectList.onCancel = () => finish({ action: "cancel" });
			container.addChild(selectList);

			const hints = [
				rawKeyHint("up/down", "navigate"),
				keyHint("tui.select.confirm", "restore"),
				rawKeyHint("ctrl+d", "delete"),
				rawKeyHint("ctrl+x", "clear all"),
				keyHint("tui.select.cancel", "cancel"),
			];
			container.addChild(new Text(theme.fg("dim", hints.join(" • "))));
			container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

			return {
				capturesViewportInput: true,
				render(width: number): readonly string[] {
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
		});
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
