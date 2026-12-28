import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SelectItem, TuiMouseEvent } from "@earendil-works/pi-tui";
import { codingAgent, tui } from "./host.ts";
import { SPEED_PRESETS } from "./tts-config.ts";
import { DEFAULT_TTS_CONFIG, formatTtsRate, PREBUILT_TTS_VOICES } from "./tts-core.ts";

function choices(setting: "voice" | "speed", current: string): SelectItem[] {
	const items =
		setting === "voice"
			? PREBUILT_TTS_VOICES.map(({ name, trait, gender }) => ({
					value: name,
					label: `${name} · ${trait}, ${gender}`,
				}))
			: SPEED_PRESETS.map(formatTtsRate).map((value) => ({ value, label: value }));
	const defaultValue =
		setting === "voice" ? DEFAULT_TTS_CONFIG.voice : formatTtsRate(DEFAULT_TTS_CONFIG.rate);
	if (!items.some((item) => item.value === current)) {
		items.unshift({ value: current, label: current });
	}
	return items.map(({ value, label }) => {
		const selected = value === current ? " (current)" : "";
		const preset = value === defaultValue ? " (default)" : "";
		return { value, label: label + selected + preset };
	});
}

export async function pickTtsSetting(
	ctx: ExtensionContext,
	setting: "voice" | "speed",
	current: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (!ctx.hasUI || signal.aborted) {
		return undefined;
	}
	const title = `TTS ${setting}: ${current}`;
	const items = choices(setting, current);
	if (ctx.mode !== "tui") {
		const selected = await ctx.ui.select(
			title,
			items.map((item) => item.label),
			{ signal },
		);
		return items.find((item) => item.label === selected)?.value;
	}
	return ctx.ui.custom<string | undefined>((screen, theme, keys, done) => {
		const { DynamicBorder, getSelectListTheme, rawKeyHint } = codingAgent();
		const { Container, SelectList, Text } = tui();
		let settled = false;
		const finish = (value?: string): void => {
			if (settled) {
				return;
			}
			settled = true;
			signal.removeEventListener("abort", cancel);
			done(value);
		};
		const cancel = (): void => finish();
		const accent = (text: string): string => theme.fg("accent", text);
		const dim = (text: string): string => theme.fg("dim", text);
		const list = new SelectList(items, Math.min(items.length, 10), getSelectListTheme());
		list.setSelectedIndex(items.findIndex((item) => item.value === current));
		list.onSelect = (item) => finish(item.value);
		list.onCancel = cancel;
		const container = new Container();
		container.addChild(new DynamicBorder(accent));
		container.addChild(new Text(accent(theme.bold(title))));
		container.addChild(list);
		const hint = (bound: readonly string[], description: string): string =>
			bound.length > 0 ? rawKeyHint(bound.join("/"), description) : "";
		const hints = [
			hint([...keys.getKeys("tui.select.up"), ...keys.getKeys("tui.select.down")], "navigate"),
			hint(keys.getKeys("tui.select.confirm"), "select"),
			hint(keys.getKeys("tui.select.cancel"), "cancel"),
		].filter((item) => item !== "");
		if (hints.length > 0) {
			container.addChild(new Text(dim(hints.join(" · "))));
		}
		container.addChild(new DynamicBorder(accent));
		if (signal.aborted) {
			queueMicrotask(cancel);
		} else {
			signal.addEventListener("abort", cancel, { once: true });
		}
		return {
			capturesViewportInput: true,
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput(data: string): void {
				list.handleInput(data);
				screen.requestRender();
			},
			handleMouse(event: TuiMouseEvent) {
				const dispatched = container.handleMouse(event);
				if (dispatched !== undefined) {
					return dispatched;
				}
				if (event.type === "wheel" && event.y >= 0 && event.y < event.height) {
					return list.handleMouse(event);
				}
				return;
			},
			dispose(): void {
				// Let the host finish iterating before done removes the dialog.
				if (!settled) {
					queueMicrotask(cancel);
				}
			},
		};
	});
}
