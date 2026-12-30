import { KeybindingsManager, TUI_KEYBINDINGS, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
	type CopyableMessage,
	collectCopyableMessages,
} from "../../extensions/copy-message-content.ts";
import type { CopyMessageTheme } from "../../extensions/copy-message-view.ts";

export const copyTheme: CopyMessageTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};
export const copyKeys = new KeybindingsManager(TUI_KEYBINDINGS);
export const altA = "\x1b[97;3u";
export const altC = "\x1b[99;3u";

export function mouse(
	type: "press" | "release" | "click",
	x: number,
	y: number,
	width: number,
): TuiMouseEvent {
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
	};
}

export function copyHistory(): CopyableMessage[] {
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
