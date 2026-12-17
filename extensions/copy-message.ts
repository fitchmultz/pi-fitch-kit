import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { Notify } from "./copy-message-clipboard.ts";
import type { CopyFormat } from "./copy-message-content.ts";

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

async function copyMessageCommand(
	session: PickerSession,
	parsed: ParsedCopyMessageArgs,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const clipboard = await session.loadClipboard();
	if (clipboard === undefined) {
		return;
	}
	const notify = session.notifications(ctx);
	const latest = parsed.selector === "latest";
	const messages = clipboard.messagesForCopy(ctx, latest);
	if (messages.length === 0) {
		notify(
			`No copyable messages found in the ${latest ? "active context" : "current branch"}`,
			"warning",
		);
		return;
	}
	if (parsed.selector !== undefined) {
		await clipboard.copySelectedBySelector(notify, messages, parsed.selector, parsed.format);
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
		const { pickMessage } = await import("./copy-message-picker.ts");
		const selected = await pickMessage(ctx, messages, parsed.format, controller.signal);
		if (selected === null || controller.signal.aborted) {
			return;
		}
		await clipboard.copySelectedMessage(notify, selected.message, selected.text);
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
				session.notifications(ctx),
				parseCopyArgs(args).format,
			);
		},
	});
}
