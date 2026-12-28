import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ClipboardLocality, CopyOutput } from "./copy-message-clipboard.ts";
import type { CopyableMessage, CopyFormat } from "./copy-message-content.ts";
import type { CopyMessagePickerState, PickerInputResult } from "./copy-message-state.ts";
// Keep official Pi's loader in charge of resolving peers in the lazy clipboard and picker chunks.
import { isAbortError } from "./errno.ts";
import { codingAgent } from "./host.ts";
import { isSshSession } from "./ssh-env.ts";

const COPY_METADATA_FLAGS = ["--with-meta", "--with-metadata", "--with-role"];
const COPY_LATEST_SELECTORS = ["latest", "last", "newest"];

type ParsedCopyMessageArgs = {
	format: CopyFormat;
	includeAll: boolean;
	selector?: "latest" | { number: number };
};

function parseCopyArgs(args: string | undefined): ParsedCopyMessageArgs {
	const result: ParsedCopyMessageArgs = { format: "raw", includeAll: false };
	for (const token of (args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean)) {
		if (token === "--all") {
			result.includeAll = true;
			continue;
		}
		if (COPY_METADATA_FLAGS.includes(token)) {
			result.format = "metadata";
			continue;
		}
		if (COPY_LATEST_SELECTORS.includes(token)) {
			result.selector = "latest";
			continue;
		}
		if (/^\d+$/.test(token)) {
			result.selector = { number: Number.parseInt(token, 10) };
		}
	}
	return result;
}

function copyArgumentCompletions(
	prefix: string,
	includeSelectors: boolean,
): AutocompleteItem[] | null {
	// Pi replaces the whole argument prefix, not just the token at the cursor.
	const token = includeSelectors ? (/\S*$/.exec(prefix)?.[0] ?? "") : prefix;
	const prior = prefix.slice(0, prefix.length - token.length);
	const parsed = parseCopyArgs(prior);
	const candidates: string[] = [];
	if (includeSelectors && parsed.selector === undefined) {
		candidates.push(...COPY_LATEST_SELECTORS);
	}
	if (includeSelectors && !parsed.includeAll) {
		candidates.push("--all");
	}
	if (parsed.format === "raw") {
		candidates.push(...COPY_METADATA_FLAGS);
	}
	const normalized = token.toLowerCase();
	const items = candidates
		.filter((candidate) => candidate.startsWith(normalized))
		.map((candidate) => ({ value: prior + candidate, label: candidate }));
	return items.length > 0 ? items : null;
}

type PickResult = { message: CopyableMessage; text: string } | null;
type PickerComponent = Parameters<ExtensionCommandContext["ui"]["custom"]>[0];
type PickerHandles =
	Parameters<PickerComponent> extends [infer Tui, infer Theme, infer Kb, ...unknown[]]
		? { tui: Tui; theme: Theme; keybindings: Kb }
		: never;

function clipboardLocality(ctx: ExtensionCommandContext): ClipboardLocality | undefined {
	if (ctx.mode === "rpc") {
		return "rpc";
	}
	if (isSshSession()) {
		return "ssh";
	}
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		return "headless";
	}
	return undefined;
}

class PickerSession {
	private generation = 0;
	private activePicker: AbortController | undefined;

	reset(): void {
		this.generation++;
		this.activePicker?.abort();
		this.activePicker = undefined;
	}

	async loadClipboard() {
		const current = this.generation;
		const clipboard = await import("./copy-message-clipboard.ts");
		return current === this.generation ? clipboard : undefined;
	}

	output(ctx: ExtensionCommandContext): CopyOutput {
		const current = this.generation;
		const remoteReason = clipboardLocality(ctx);
		return {
			copyToClipboard: (text) => codingAgent().copyToClipboard(text),
			remoteReason,
			notify: (message, type) => {
				if (current !== this.generation) {
					return;
				}
				if (ctx.hasUI) {
					ctx.ui.notify(message, type);
					return;
				}
				if (type === "error" || type === "warning") {
					process.stderr.write(`${message}\n`);
				}
			},
		};
	}

	beginPicker(): AbortController {
		this.activePicker?.abort();
		const controller = new AbortController();
		this.activePicker = controller;
		return controller;
	}

	endPicker(controller: AbortController): void {
		if (this.activePicker === controller) {
			this.activePicker = undefined;
		}
	}
}

function pickerComponent(
	state: CopyMessagePickerState,
	finish: (result: PickResult) => void,
	signal: AbortSignal,
	handles: PickerHandles,
): ReturnType<PickerComponent> {
	let settled = false;
	const settle = (result: PickResult, defer = false): void => {
		if (settled) {
			return;
		}
		settled = true;
		if (defer) {
			queueMicrotask(() => finish(result));
		} else {
			finish(result);
		}
	};
	const abort = (): void => settle(null);
	if (signal.aborted) {
		abort();
	} else {
		signal.addEventListener("abort", abort, { once: true });
	}
	const act = (result: PickerInputResult): void => {
		if (result === "copy") {
			const selected = state.selectedMessage();
			const text = state.selectedCopyText();
			settle(selected !== undefined && text !== undefined ? { message: selected, text } : null);
			return;
		}
		if (result === "cancel") {
			settle(null);
			return;
		}
		if (result === "render") {
			handles.tui.requestRender();
		}
	};
	return {
		capturesViewportInput: true,
		render(width) {
			return state.render(
				width,
				handles.theme,
				handles.keybindings,
				handles.tui.mode,
				handles.tui.terminal.rows,
			);
		},
		invalidate(): void {
			// The picker caches no render state; every line is rebuilt from current state on demand.
		},
		handleInput(data: string): void {
			act(state.handleInput(data, handles.keybindings));
		},
		handleMouse(event) {
			const result = state.handleMouse(event);
			act(result);
			if (result !== "none") {
				return { handled: true, focus: result === "render" };
			}
			return;
		},
		dispose(): void {
			signal.removeEventListener("abort", abort);
			settle(null, true);
		},
	};
}

async function pickMessage(
	ctx: ExtensionCommandContext,
	messages: CopyableMessage[],
	parsed: ParsedCopyMessageArgs,
	signal: AbortSignal,
): Promise<PickResult> {
	const { CopyMessagePickerState } = await import("./copy-message-state.ts");
	const isCancelled = (): boolean => signal.aborted;
	if (isCancelled()) {
		return null;
	}
	try {
		return await ctx.ui.custom<PickResult>(
			(tui, theme, keybindings, done) =>
				pickerComponent(
					new CopyMessagePickerState(messages, parsed.format, parsed.includeAll),
					done,
					signal,
					{
						tui,
						theme,
						keybindings,
					},
				),
			{ blocked: { kind: "question", message: "Choose a message to copy" } },
		);
	} catch (error) {
		if (isCancelled() || isAbortError(error)) {
			return null;
		}
		throw error;
	}
}

async function copyMessageCommand(
	session: PickerSession,
	parsed: ParsedCopyMessageArgs,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const clipboard = await session.loadClipboard();
	if (clipboard === undefined) {
		return;
	}
	const output = session.output(ctx);
	const latest = parsed.selector === "latest";
	const messages = clipboard.messagesForCopy(ctx, latest);
	if (messages.length === 0) {
		output.notify(
			`No copyable messages found in the ${latest ? "active context" : "current branch"}`,
			"warning",
		);
		return;
	}
	if (parsed.selector !== undefined) {
		await clipboard.copySelectedBySelector(
			output,
			messages,
			parsed.selector,
			parsed.format,
			parsed.includeAll,
		);
		return;
	}
	if (ctx.mode !== "tui") {
		output.notify(
			"/copy-message requires interactive mode unless you pass latest/last/newest or a message number",
			"warning",
		);
		return;
	}
	const controller = session.beginPicker();
	try {
		const selected = await pickMessage(ctx, messages, parsed, controller.signal);
		if (selected === null || controller.signal.aborted) {
			return;
		}
		await clipboard.copySelectedMessage(output, selected.message, selected.text);
	} finally {
		session.endPicker(controller);
	}
}

export default function copyMessageExtension(pi: ExtensionAPI): void {
	const session = new PickerSession();
	pi.on("session_start", () => session.reset());
	pi.on("session_shutdown", () => session.reset());
	pi.on("session_tree", () => session.reset());
	pi.registerCommand("copy-message", {
		description: "Select a session message and copy its text to the clipboard",
		getArgumentCompletions: (argumentPrefix) => copyArgumentCompletions(argumentPrefix, true),
		handler: async (args, ctx) => {
			await copyMessageCommand(session, parseCopyArgs(args), ctx);
		},
	});
	pi.registerCommand("copy-user", {
		description: "Copy the most recent user message to the clipboard",
		getArgumentCompletions: (argumentPrefix) => copyArgumentCompletions(argumentPrefix, false),
		handler: async (args, ctx) => {
			const clipboard = await session.loadClipboard();
			await clipboard?.copyMostRecentUserMessage(
				ctx,
				session.output(ctx),
				parseCopyArgs(args).format,
			);
		},
	});
}
