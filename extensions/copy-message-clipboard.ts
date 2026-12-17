import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyToClipboard, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import {
	collectCopyableMessages,
	collectProjectedMessages,
	type CopyableMessage,
	type CopyBranchManager,
	type CopyFormat,
	defaultVisibleMessages,
	formatMessageForCopy,
	getMostRecentUserMessage,
	latestDefaultMessage,
	messageByDefaultNumber,
} from "./copy-message-content.ts";
import { compactPreview, roleLabel } from "./copy-message-display.ts";

const runClipboardReader = promisify(execFile);
const READER_TIMEOUT_MS = 3000;

type Reader = [command: string, args: string[]];

export type Notify = (message: string, type?: "info" | "warning" | "error") => void;

function copyNotificationText(selected: CopyableMessage): string {
	return `Copied ${roleLabel(selected.role)} message: “${compactPreview(selected.text, 48)}”`;
}

/** Platform readers that can show what the clipboard holds now on macOS and Linux. */
function clipboardReaders(): Reader[] {
	if (process.platform === "darwin") {
		return [["pbpaste", []]];
	}
	const readers: Reader[] = [];
	if (process.env.TERMUX_VERSION !== undefined) {
		readers.push(["termux-clipboard-get", []]);
	}
	if (process.env.WAYLAND_DISPLAY !== undefined) {
		readers.push(["wl-paste", ["--no-newline", "--type", "text"]]);
	}
	if (process.env.DISPLAY !== undefined) {
		readers.push(
			["xclip", ["-selection", "clipboard", "-out"]],
			["xsel", ["--clipboard", "--output"]],
		);
	}
	return readers;
}

async function readViaNativeHelper(): Promise<string | null | undefined> {
	try {
		return await getNativeClipboard()?.getText();
	} catch {
		// A platform command can still work when the native helper fails.
		return undefined;
	}
}

async function readViaReader(reader: Reader, expected: string): Promise<string | null | undefined> {
	const [command, args] = reader;
	try {
		const { stdout } = await runClipboardReader(command, args, {
			encoding: "utf8",
			timeout: READER_TIMEOUT_MS,
			maxBuffer: Math.max(1024 * 1024, Buffer.byteLength(expected) + 4096),
		});
		return stdout === "" ? null : stdout;
	} catch {
		// Unavailable readers are skipped; failure never echoes clipboard contents.
		return undefined;
	}
}

async function readCopiedText(expected: string): Promise<string | null | undefined> {
	if (process.platform !== "linux") {
		const native = await readViaNativeHelper();
		if (native !== undefined) {
			return native;
		}
	}
	for (const reader of clipboardReaders()) {
		const text = await readViaReader(reader, expected);
		if (text !== undefined) {
			return text;
		}
	}
	return undefined;
}

export async function copySelectedMessage(
	notify: Notify,
	selected: CopyableMessage,
	text = selected.text,
): Promise<void> {
	try {
		await copyToClipboard(text);
		const actual = await readCopiedText(text);
		if (actual === undefined && process.env.TERMUX_VERSION !== undefined) {
			notify(
				`Sent ${roleLabel(selected.role)} message to terminal clipboard; paste to verify.`,
				"info",
			);
			return;
		}
		if (actual !== text) {
			notify("Clipboard command completed, but delivery could not be verified.", "warning");
			return;
		}
		notify(copyNotificationText(selected), "info");
	} catch (error) {
		notify(error instanceof Error ? error.message : "Failed to copy to clipboard", "error");
	}
}

export function messagesForCopy(ctx: ExtensionCommandContext, latest: boolean): CopyableMessage[] {
	return latest ? collectProjectedMessages(ctx) : collectCopyableMessages(ctx);
}

export async function copySelectedBySelector(
	notify: Notify,
	messages: CopyableMessage[],
	selector: "latest" | { number: number },
	format: CopyFormat,
): Promise<void> {
	if (selector === "latest") {
		const latest = latestDefaultMessage(messages);
		if (latest !== undefined) {
			await copySelectedMessage(notify, latest, formatMessageForCopy(latest, format));
		}
		return;
	}
	const selected = messageByDefaultNumber(messages, selector.number);
	if (selected === undefined) {
		notify(
			`No default visible message #${selector.number} (found ${defaultVisibleMessages(messages).length})`,
			"warning",
		);
		return;
	}
	await copySelectedMessage(notify, selected, formatMessageForCopy(selected, format));
}

export async function copyMostRecentUserMessage(
	ctx: { sessionManager: CopyBranchManager },
	notify: Notify,
	format: CopyFormat,
): Promise<void> {
	const result = getMostRecentUserMessage(ctx);
	if (result.kind === "no-user-message") {
		notify("No user messages found", "warning");
		return;
	}
	if (result.kind === "no-text") {
		notify("No user message text found", "warning");
		return;
	}
	await copySelectedMessage(notify, result.message, formatMessageForCopy(result.message, format));
}
