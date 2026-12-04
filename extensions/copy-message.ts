import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
	copyMostRecentUserMessage,
	copySelectedMessage,
	type Notify,
} from "./copy-message-clipboard.ts";
import {
	collectCopyableMessages,
	collectProjectedMessages,
	type CopyableMessage,
	type CopyFormat,
	defaultVisibleMessages,
	formatMessageForCopy,
	latestDefaultMessage,
	messageByDefaultNumber,
} from "./copy-message-content.ts";
import { CopyMessagePickerState, type PickerInputResult } from "./copy-message-state.ts";
import { onStandaloneAbsent } from "./retired-standalone.ts";

const COPY_METADATA_FLAGS = ["--with-meta", "--with-metadata", "--with-role"];
const COPY_LATEST_SELECTORS = ["latest", "last", "newest"];

type ParsedCopyMessageArgs = {
	format: CopyFormat;
	selector?: "latest" | { number: number };
};

function parseCopyArgs(args: string | undefined): ParsedCopyMessageArgs {
	const result: ParsedCopyMessageArgs = { format: "raw" };
	for (const token of (args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean)) {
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
	if (/^\d+$/.test(prefix)) {
		return null;
	}
	const candidates = includeSelectors
		? [...COPY_LATEST_SELECTORS, ...COPY_METADATA_FLAGS]
		: COPY_METADATA_FLAGS;
	const normalized = prefix.toLowerCase();
	const items = candidates
		.filter((candidate) => candidate.startsWith(normalized))
		.map((candidate) => ({ value: candidate, label: candidate }));
	return items.length > 0 ? items : null;
}

type PickResult = { message: CopyableMessage; text: string } | null;
type PickerComponent = Parameters<ExtensionCommandContext["ui"]["custom"]>[0];
type PickerHandles =
	Parameters<PickerComponent> extends [infer Tui, infer Theme, infer Kb, ...unknown[]]
		? { tui: Tui; theme: Theme; keybindings: Kb }
		: never;

class PickerSession {
	private generation = 0;
	private activePicker: AbortController | undefined;

	reset(): void {
		this.generation++;
		this.activePicker?.abort();
		this.activePicker = undefined;
	}

	notifications(ctx: ExtensionCommandContext): Notify {
		const current = this.generation;
		return (message, type) => {
			if (current === this.generation && ctx.hasUI) {
				ctx.ui.notify(message, type);
			}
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
			return state.render(width, handles.theme, handles.keybindings, handles.tui.mode);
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
	initialFormat: CopyFormat,
	signal: AbortSignal,
): Promise<PickResult> {
	if (signal.aborted) {
		return null;
	}
	return ctx.ui.custom<PickResult>((tui, theme, keybindings, done) =>
		pickerComponent(new CopyMessagePickerState(messages, initialFormat), done, signal, {
			tui,
			theme,
			keybindings,
		}),
	);
}

async function copySelectedBySelector(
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

async function copyMessageCommand(
	session: PickerSession,
	parsed: ParsedCopyMessageArgs,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const notify = session.notifications(ctx);
	const latest = parsed.selector === "latest";
	const messages = latest ? collectProjectedMessages(ctx) : collectCopyableMessages(ctx);
	if (messages.length === 0) {
		notify(
			`No copyable messages found in the ${latest ? "active context" : "current branch"}`,
			"warning",
		);
		return;
	}
	if (parsed.selector !== undefined) {
		await copySelectedBySelector(notify, messages, parsed.selector, parsed.format);
		return;
	}
	if (ctx.mode !== "tui") {
		notify(
			"/copy-message requires interactive mode unless you pass latest/last/newest or a message number",
			"warning",
		);
		return;
	}
	const controller = session.beginPicker();
	try {
		const selected = await pickMessage(ctx, messages, parsed.format, controller.signal);
		if (selected === null || controller.signal.aborted) {
			return;
		}
		await copySelectedMessage(notify, selected.message, selected.text);
	} finally {
		session.endPicker(controller);
	}
}

export default function copyMessageExtension(pi: ExtensionAPI): void {
	onStandaloneAbsent(pi, "pi-copy-message", () => {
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
				await copyMostRecentUserMessage(
					ctx,
					session.notifications(ctx),
					parseCopyArgs(args).format,
				);
			},
		});
	});
}
