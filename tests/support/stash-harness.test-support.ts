import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	type Extension,
	type ExtensionAPI,
	type ExtensionToolContext,
	initTheme,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import stash from "../../extensions/stash.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	offlineToolContext,
	requireRecord,
	soleExtension,
} from "./test-harness.test-support.ts";

initTheme("dark", false);

// The hash is part of standalone pi-stash's on-disk format, shared by both writers.
export const stashPath = (agentDir: string, cwd: string): string =>
	join(agentDir, "pi-stash", `${hash("sha256", cwd, "hex").slice(0, 16)}.json`);

export const readStoredDrafts = (file: string): unknown =>
	requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash")["drafts"];

type ContextOptions = {
	hasUI?: boolean;
	mode?: "tui" | "rpc" | "print";
	ui?: object;
};

type StashToolContext = ExtensionToolContext & { agentDir: string };

type StashHarnessOptions = {
	configure?: (pi: ExtensionAPI) => void;
	config?: string;
	ui?: object;
};

type StashHarness = {
	cwd: string;
	agentDir: string;
	configDir: string;
	manager: SessionManager;
	extension: Extension;
	editor: { text: string };
	file: string;
	stashCmd: ReturnType<typeof commandFor>;
	stashListCmd: ReturnType<typeof commandFor>;
	notices: Array<{ message: string; level: string | undefined }>;
	statuses: Map<string, string | undefined>;
	emit: (name: string, event?: object) => Promise<void>;
	makeCtx: (options?: ContextOptions) => StashToolContext;
};

async function loadStash(
	t: TestContext,
	agentDir: string,
	configure: StashHarnessOptions["configure"],
): Promise<Extension> {
	const env = t.mock.property(process, "env", { ...process.env, PI_CODING_AGENT_DIR: agentDir });
	try {
		const loaded = await loadFactory(agentDir, (pi) => {
			configure?.(pi);
			stash(pi);
		});
		return soleExtension(loaded);
	} finally {
		env.mock.restore();
	}
}

export async function stashHarness(
	t: TestContext,
	options: StashHarnessOptions = {},
): Promise<StashHarness> {
	const temp = mkdtempSync(join(tmpdir(), "pi-kit-stash-"));
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	cleanup.defer(() => rmSync(temp, { recursive: true, force: true }));
	const agentDir = join(temp, "session-agent");
	const configDir = join(temp, "config-agent");
	const cwd = join(temp, "project");
	mkdirSync(configDir);
	mkdirSync(agentDir);
	mkdirSync(cwd);
	if (options.config !== undefined) {
		writeFileSync(join(configDir, "pi-stash.json"), options.config);
	}
	const extension = await loadStash(t, configDir, options.configure);
	const manager = SessionManager.inMemory(cwd);
	const baseCtx = await offlineToolContext(cwd, "stash", manager);
	const notices: Array<{ message: string; level: string | undefined }> = [];
	const statuses = new Map<string, string | undefined>();
	const editor = { text: "" };
	const makeCtx = (ctxOptions: ContextOptions = {}): StashToolContext => ({
		...baseCtx,
		cwd,
		agentDir,
		hasUI: ctxOptions.hasUI ?? true,
		mode: ctxOptions.mode ?? "tui",
		sessionManager: manager,
		ui: {
			...baseCtx.ui,
			getEditorText: () => editor.text,
			setEditorText: (text: string) => {
				editor.text = text;
			},
			pasteToEditor: (text: string) => {
				editor.text += text;
			},
			setStatus: (key: string, value: string | undefined) => {
				statuses.set(key, value);
			},
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
			confirm: async () => true,
			...options.ui,
			...ctxOptions.ui,
		},
	});
	const handlers = drivenHandlers(extension);
	const emit = async (name: string, event: object = {}): Promise<void> => {
		await handlerFor(handlers, name)(event, makeCtx());
	};
	cleanup.defer(() => emit("session_shutdown"));
	await emit("session_start");
	return {
		cwd,
		agentDir,
		configDir,
		manager,
		extension,
		editor,
		file: stashPath(agentDir, cwd),
		stashCmd: commandFor(extension.commands, "stash"),
		stashListCmd: commandFor(extension.commands, "stash-list"),
		notices,
		statuses,
		emit,
		makeCtx,
	};
}
