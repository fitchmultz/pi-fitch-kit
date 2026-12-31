import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { copyToClipboard, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import {
	collectCopyableMessages,
	collectProjectedMessages,
	type CopyableMessage,
	type CopyBranchManager,
	type CopyFormat,
	DEFAULT_MESSAGE_VISIBILITY,
	filteredMessages,
	formatMessageForCopy,
	getMostRecentUserMessage,
	latestCopyableMessage,
	messageByNumber,
} from "./copy-message-content.ts";
import { compactPreview, roleLabel } from "./copy-message-display.ts";
import { isSshSession } from "./ssh-env.ts";

const runClipboardReader = promisify(execFile);
const READER_TIMEOUT_MS = 3000;

type Reader = [command: string, args: string[]];

export type ClipboardLocality = "rpc" | "ssh" | "headless";

export type CopyOutput = {
	copyToClipboard: typeof copyToClipboard;
	notify: ExtensionCommandContext["ui"]["notify"];
	remoteReason?: ClipboardLocality | undefined;
};

function copyNotificationText(selected: CopyableMessage): string {
	return `Copied ${roleLabel(selected.role)} message: “${compactPreview(selected.text, 48)}”`;
}

/** Platform readers that can show what the clipboard holds now on macOS and Linux. */
function clipboardReaders(): Reader[] {
	if (process.platform === "darwin") {
		return [["pbpaste", []]];
	}
	const readers: Reader[] = [];
	if (process.env["TERMUX_VERSION"] !== undefined) {
		readers.push(["termux-clipboard-get", []]);
	}
	if (process.env["WAYLAND_DISPLAY"] !== undefined) {
		readers.push(["wl-paste", ["--no-newline", "--type", "text"]]);
	}
	if (process.env["DISPLAY"] !== undefined) {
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
			killSignal: "SIGKILL",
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

function resolveRemoteReason(output: CopyOutput): ClipboardLocality | undefined {
	if (output.remoteReason !== undefined) {
		return output.remoteReason;
	}
	if (isSshSession()) {
		return "ssh";
	}
	return undefined;
}

function unverifiedRemoteNotice(selected: CopyableMessage, locality: ClipboardLocality): string {
	const role = roleLabel(selected.role);
	if (locality === "rpc") {
		return `Copy requested for ${role} message; RPC mode cannot verify clipboard delivery. Paste to verify.`;
	}
	if (locality === "ssh") {
		return `Copy requested for ${role} message; SSH session cannot verify local clipboard delivery. Paste to verify.`;
	}
	return `Copy requested for ${role} message; non-interactive mode cannot verify clipboard delivery. Paste to verify.`;
}

export async function copySelectedMessage(
	output: CopyOutput,
	selected: CopyableMessage,
	text = selected.text,
): Promise<void> {
	try {
		await output.copyToClipboard(text);
		const locality = resolveRemoteReason(output);
		if (locality !== undefined) {
			output.notify(unverifiedRemoteNotice(selected, locality), "warning");
			return;
		}
		const actual = await readCopiedText(text);
		if (actual === undefined && process.env["TERMUX_VERSION"] !== undefined) {
			output.notify(
				`Sent ${roleLabel(selected.role)} message to terminal clipboard; paste to verify.`,
				"info",
			);
			return;
		}
		if (actual !== text) {
			output.notify(
				"Clipboard command completed, but delivery could not be verified. Paste to verify.",
				"warning",
			);
			return;
		}
		output.notify(copyNotificationText(selected), "info");
	} catch (error) {
		output.notify(error instanceof Error ? error.message : "Failed to copy to clipboard", "error");
	}
}

export function messagesForCopy(ctx: ExtensionCommandContext, latest: boolean): CopyableMessage[] {
	return latest ? collectProjectedMessages(ctx) : collectCopyableMessages(ctx);
}

export async function copySelectedBySelector(
	output: CopyOutput,
	messages: CopyableMessage[],
	selector: "latest" | { number: number },
	format: CopyFormat,
	includeAll: boolean,
): Promise<void> {
	if (selector === "latest") {
		const latest = latestCopyableMessage(messages, includeAll);
		if (latest !== undefined) {
			await copySelectedMessage(output, latest, formatMessageForCopy(latest, format));
		} else {
			output.notify(
				"No user or assistant messages found in the active context; pass --all to include other messages",
				"warning",
			);
		}
		return;
	}
	const selected = messageByNumber(messages, selector.number, includeAll);
	if (selected === undefined) {
		const count = includeAll
			? messages.length
			: filteredMessages(messages, DEFAULT_MESSAGE_VISIBILITY).length;
		const scope = includeAll ? "copyable" : "user or assistant";
		const hint =
			selector.number >= 1 && selector.number <= messages.length && messages.length > count
				? `; pass --all to include all ${messages.length} messages`
				: "";
		output.notify(`No ${scope} message #${selector.number} (found ${count})${hint}`, "warning");
		return;
	}
	await copySelectedMessage(output, selected, formatMessageForCopy(selected, format));
}

export async function copyMostRecentUserMessage(
	ctx: { sessionManager: CopyBranchManager },
	output: CopyOutput,
	format: CopyFormat,
): Promise<void> {
	const result = getMostRecentUserMessage(ctx);
	if (result.kind === "no-user-message") {
		output.notify("No user messages found", "warning");
		return;
	}
	if (result.kind === "no-text") {
		output.notify("No user message text found", "warning");
		return;
	}
	await copySelectedMessage(output, result.message, formatMessageForCopy(result.message, format));
}
