import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	CombinedAutocompleteProvider,
	KeybindingsManager,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import copyMessage from "../extensions/copy-message.ts";
import { clipboardFixture, copyTheme } from "./support/copy-message-harness.test-support.ts";
import { commandFor, loadFactory, soleExtension } from "./support/test-harness.test-support.ts";

async function commandFixture(t: TestContext) {
	const clipboard = clipboardFixture(t);
	const extension = soleExtension(await loadFactory(clipboard.cwd, copyMessage));
	const sessionManager = SessionManager.inMemory(clipboard.cwd);
	const notices: Array<{ message: string; level: string | undefined }> = [];
	const ctx = {
		cwd: clipboard.cwd,
		hasUI: true,
		mode: "tui",
		sessionManager,
		ui: {
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
		},
	};
	return {
		clipboard,
		extension,
		sessionManager,
		notices,
		ctx,
		copy: commandFor(extension.commands, "copy-message"),
	};
}

await test("copy-message latest uses edited context, but numeric selectors and copy-user read the stored branch", async (t) => {
	const { clipboard, copy, ctx, extension, sessionManager } = await commandFixture(t);
	const id = sessionManager.appendMessage({ role: "user", content: "stored text", timestamp: 1 });
	sessionManager.appendContextEdit(id, { content: "edited context" });
	const branch = t.mock.method(sessionManager, "getBranch");
	const projection = t.mock.method(sessionManager, "buildSessionProjection");
	for (const selector of ["latest", "last", "newest"]) {
		await copy.handler(selector, ctx);
		assert.equal(clipboard.text(), "edited context", selector);
	}
	await copy.handler("1", ctx);
	assert.equal(clipboard.text(), "stored text");
	await commandFor(extension.commands, "copy-user").handler("", ctx);
	assert.equal(clipboard.text(), "stored text");
	assert.equal(
		projection.mock.callCount(),
		0,
		"text-only projection must not hydrate archived images",
	);
	assert.deepEqual(
		branch.mock.calls.map(({ arguments: args }) => args),
		Array.from({ length: 5 }, () => [undefined, { images: "defer" }]),
	);
});

await test("copy-message numbers match the selected scope and only suggest --all when it can find a match", async (t) => {
	const { clipboard, copy, ctx, notices, sessionManager } = await commandFixture(t);
	sessionManager.appendMessage({ role: "user", content: "first user", timestamp: 1 });
	sessionManager.appendCustomMessageEntry("test", "visible notice", true);
	sessionManager.appendMessage({ role: "user", content: "second user", timestamp: 2 });
	await copy.handler("2", ctx);
	assert.equal(clipboard.text(), "second user");
	await copy.handler("2 --with-role --all", ctx);
	assert.match(clipboard.text(), /^custom at .*: visible notice$/);
	const before = clipboard.text();
	for (const [args, message] of [
		["0", /No user or assistant message #0 \(found 2\)$/],
		["3", /pass --all to include all 3 messages/],
		["4", /No user or assistant message #4 \(found 2\)$/],
		["4 --all", /No copyable message #4 \(found 3\)$/],
	] as const) {
		await copy.handler(args, ctx);
		assert.match(notices.at(-1)?.message ?? "", message);
		assert.equal(clipboard.text(), before);
	}
});

await test("copy-message latest does not silently copy non-chat entries from compacted context", async (t) => {
	const { clipboard, copy, ctx, notices, sessionManager } = await commandFixture(t);
	sessionManager.appendMessage({ role: "user", content: "chat text", timestamp: 1 });
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "tool",
		toolName: "test",
		content: [{ type: "text", text: "trailing tool" }],
		isError: false,
		timestamp: 2,
	});
	await copy.handler("latest", ctx);
	assert.equal(clipboard.text(), "chat text");
	await copy.handler("--all latest", ctx);
	assert.equal(clipboard.text(), "trailing tool");
	sessionManager.appendCompaction("summary only", null, 100);
	await copy.handler("latest", ctx);
	assert.match(notices.at(-1)?.message ?? "", /No user or assistant messages.*pass --all/);
	assert.equal(clipboard.text(), "trailing tool");
	await copy.handler("latest --all", ctx);
	assert.equal(clipboard.text(), "summary only");
});

await test("Pi completions replace the current copy-message argument without losing earlier arguments", async (t) => {
	const {
		clipboard: { cwd },
		extension,
	} = await commandFixture(t);
	const provider = new CombinedAutocompleteProvider([...extension.commands.values()], cwd);
	for (const [line, expected] of [
		["/copy-message latest --a", "/copy-message latest --all"],
		["/copy-message --all  ne", "/copy-message --all  newest"],
		["/copy-message 2 --all --with-r", "/copy-message 2 --all --with-role"],
	] as const) {
		const suggestions = await provider.getSuggestions([line], 0, line.length, { signal: t.signal });
		const item = suggestions?.items[0];
		assert.ok(suggestions && item, line);
		assert.deepEqual(
			provider.applyCompletion([line], 0, line.length, item, suggestions.prefix).lines,
			[expected],
		);
	}
	assert.equal(
		await commandFor(extension.commands, "copy-user").getArgumentCompletions?.("--a"),
		null,
	);
});

await test("the copy-message command opens a fullscreen picker even when all available messages are initially hidden", async (t) => {
	const { clipboard, copy, ctx, sessionManager } = await commandFixture(t);
	sessionManager.appendCustomMessageEntry("test", "only notice", true);
	const custom = async (
		factory: (
			tui: { mode: "fullscreen"; terminal: { rows: number }; requestRender: () => void },
			theme: typeof copyTheme,
			keys: KeybindingsManager,
			done: (result: unknown) => void,
		) => {
			capturesViewportInput: boolean;
			render: (width: number) => readonly string[];
			handleInput: (key: string) => void;
		},
		options?: { blocked?: { kind?: string } },
	): Promise<unknown> =>
		await new Promise((done) => {
			assert.equal(options?.blocked?.kind, "question");
			const picker = factory(
				{ mode: "fullscreen", terminal: { rows: 24 }, requestRender: () => undefined },
				copyTheme,
				new KeybindingsManager(TUI_KEYBINDINGS),
				done,
			);
			assert.equal(picker.capturesViewportInput, true);
			assert.match(picker.render(80).join("\n"), /1 hidden/);
			picker.handleInput("\x1b[97;3u");
			picker.handleInput("\r");
		});
	const pickerCtx = { ...ctx, ui: { ...ctx.ui, custom } };
	await copy.handler("", pickerCtx);
	assert.equal(clipboard.text(), "only notice");
});

await test("copy-message ignores an aborted picker without a clipboard write or notice", async (t) => {
	const { clipboard, copy, ctx, notices, sessionManager } = await commandFixture(t);
	sessionManager.appendMessage({ role: "user", content: "not copied", timestamp: 1 });
	const custom = async (): Promise<never> => {
		throw new DOMException("Dialog cancelled", "AbortError");
	};
	const pickerCtx = { ...ctx, ui: { ...ctx.ui, custom } };
	await copy.handler("", pickerCtx);
	assert.equal(clipboard.text(), "");
	assert.deepEqual(notices, []);
});

await test("copy-message verifies locally but never reads back a clipboard in RPC, remote, or headless mode", async (t) => {
	const { clipboard, copy, ctx, notices, sessionManager } = await commandFixture(t);
	const { env } = clipboard;
	sessionManager.appendMessage({ role: "user", content: "copied text", timestamp: 1 });
	const output = t.mock.method(process.stdout, "write", () => true);
	try {
		for (const [mode, remoteKey, value, message] of [
			["rpc", undefined, "", /RPC mode cannot verify/],
			["tui", "SSH_TTY", "/dev/pts/1", /SSH session cannot verify/],
			["tui", "SSH_CLIENT", "10.0.0.1 54321 22", /SSH session cannot verify/],
			["tui", "MOSH_CONNECTION", "mosh", /SSH session cannot verify/],
			["tui", "PI_CLIPBOARD_OSC52", "1", /SSH session cannot verify/],
		] as const) {
			if (remoteKey !== undefined) {
				env[remoteKey] = value;
			}
			const remoteCtx = { ...ctx, mode };
			await copy.handler("latest", remoteCtx);
			if (remoteKey !== undefined) {
				delete env[remoteKey];
			}
			assert.equal(clipboard.wasRead(), false, remoteKey ?? mode);
			assert.equal(notices.at(-1)?.level, "warning");
			assert.match(notices.at(-1)?.message ?? "", message);
		}
	} finally {
		output.mock.restore();
	}
	const stderr: string[] = [];
	const stderrMock = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	const headless = { ...ctx, hasUI: false, mode: "print" };
	try {
		await copy.handler("latest", headless);
		assert.match(stderr.at(-1) ?? "", /non-interactive mode cannot verify.*Paste to verify/);
		assert.equal(clipboard.wasRead(), false);
		assert.equal(clipboard.text(), "copied text");

		Object.assign(env, {
			SSH_CONNECTION: "",
			SSH_TTY: "   ",
			PI_CLIPBOARD_OSC52: "0",
			PI_TEST_CLIPBOARD_READBACK: "private clipboard text",
		});
		await copy.handler("latest", ctx);
		assert.equal(clipboard.wasRead(), true);
		assert.equal(notices.at(-1)?.level, "warning");
		assert.match(notices.at(-1)?.message ?? "", /delivery could not be verified/);
		assert.doesNotMatch(notices.at(-1)?.message ?? "", /private clipboard text/);

		clipboard.failWrites();
		await copy.handler("latest", headless);
		assert.match(stderr.at(-1) ?? "", /clipboard unavailable/i);
	} finally {
		stderrMock.mock.restore();
	}
});
