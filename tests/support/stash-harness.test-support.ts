import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	type Extension,
	type ExtensionToolContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import stash from "../../extensions/stash.ts";
import {
	commandFor,
	drivenHandlers,
	loadFactory,
	offlineToolContext,
	requireRecord,
	soleExtension,
} from "./test-harness.test-support.ts";

export const readStoredDrafts = (file: string): unknown =>
	requireRecord(JSON.parse(readFileSync(file, "utf8")), "stored stash")["drafts"];

type StashCtxOptions = {
	hasUI?: boolean;
	mode?: "tui" | "rpc" | "print";
	ui?: object;
};

type StashHarnessOptions = {
	prefix: string;
	cwdName?: string;
	ui?: object;
};

type StashHarness = {
	cwd: string;
	file: string;
	stashExt: Extension;
	stashCmd: ReturnType<typeof commandFor>;
	stashListCmd: ReturnType<typeof commandFor>;
	notices: Array<{ message: string; level: string | undefined }>;
	makeCtx: (options?: StashCtxOptions) => ExtensionToolContext;
};

export async function stashHarness(
	t: TestContext,
	options: StashHarnessOptions,
): Promise<StashHarness> {
	const temp = mkdtempSync(join(tmpdir(), options.prefix));
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	cleanup.defer(() => rmSync(temp, { recursive: true, force: true }));
	const agentDir = join(temp, "agent");
	const cwd = join(temp, options.cwdName ?? "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const loaded = await loadFactory(agentDir, stash);
	const stashExt = soleExtension(loaded);
	const stashCmd = commandFor(stashExt.commands, "stash");
	const stashListCmd = commandFor(stashExt.commands, "stash-list");
	const file = join(agentDir, "pi-stash", `${hash("sha256", cwd, "hex").slice(0, 16)}.json`);
	const manager = SessionManager.inMemory(cwd);
	const baseCtx = await offlineToolContext(cwd, "fixture", manager);
	const notices: StashHarness["notices"] = [];
	const makeCtx = (ctxOptions: StashCtxOptions = {}) => ({
		...baseCtx,
		cwd,
		agentDir,
		hasUI: ctxOptions.hasUI ?? true,
		mode: ctxOptions.mode ?? "tui",
		sessionManager: manager,
		ui: {
			...baseCtx.ui,
			theme: baseCtx.ui.theme,
			getEditorText: () => "",
			setEditorText: () => undefined,
			pasteToEditor: () => undefined,
			setStatus: () => undefined,
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
			confirm: async () => true,
			...options.ui,
			...ctxOptions.ui,
		},
	});
	const handlers = drivenHandlers(stashExt);
	cleanup.defer(async () => {
		for (const handler of handlers["session_shutdown"] ?? []) {
			await handler({}, makeCtx());
		}
	});
	for (const handler of handlers["session_start"] ?? []) {
		await handler({}, makeCtx());
	}
	return { cwd, file, stashExt, stashCmd, stashListCmd, notices, makeCtx };
}
