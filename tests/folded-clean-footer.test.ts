import assert from "node:assert/strict";
import { test } from "node:test";
import { useFoldedWorkspace } from "./support/folded-extensions-harness.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("clean footer notifies outside the TUI and reconciles once after disabled updates", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { default: cleanFooter } = await import("../extensions/clean-footer.ts");
	const loaded = await loadFactory(cwd, cleanFooter);
	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	const notices: Array<[string, string | undefined]> = [];
	const footerFactories: unknown[] = [];
	const entries = [
		{
			type: "session_info",
			id: "i1",
			parentId: null,
			timestamp: "2026-12-28T00:00:00.000Z",
			name: "While disabled",
		},
		{
			type: "message",
			id: "m1",
			parentId: "i1",
			timestamp: "2026-12-28T00:00:01.000Z",
			message: { role: "assistant", usage: { input: 10, cacheRead: 90, cacheWrite: 0 } },
		},
	];
	let entryScans = 0;
	const sessionManager = {
		getSessionId: () => "s1",
		getSessionFile: () => "s1.jsonl",
		getLeafId: () => "m1",
		getCwd: () => cwd,
		getBranch: () => entries,
		getEntries: () => {
			entryScans += 1;
			return entries;
		},
		getEntry: () => entries[1],
	};
	const notify = (message: string, level?: string): void => {
		notices.push([message, level]);
	};
	const tuiCtx = {
		mode: "tui",
		hasUI: true,
		sessionManager,
		ui: {
			setFooter: (factory: unknown) => {
				footerFactories.push(factory);
			},
			notify,
		},
	};
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		sessionManager,
		ui: { notify },
	};
	const printCtx = {
		mode: "print",
		hasUI: false,
		sessionManager,
		ui: { notify },
	};
	const command = commandFor(extension.commands, "clean-footer");
	await command.handler("", rpcCtx);
	assert.deepEqual(notices.at(-1), ["Clean footer requires interactive mode", "warning"]);

	const stderr: string[] = [];
	const stderrMock = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	const noticesBeforePrint = notices.length;
	await command.handler("", printCtx);
	stderrMock.mock.restore();
	assert.deepEqual(stderr, ["Clean footer requires interactive mode\n"]);
	assert.equal(notices.length, noticesBeforePrint);

	await handlerFor(handlers, "session_start")({ type: "session_start", reason: "startup" }, tuiCtx);
	assert.equal(entryScans, 1);
	await command.handler("", tuiCtx);
	assert.equal(footerFactories.at(-1), undefined);

	entryScans = 0;
	await handlerFor(handlers, "message_end")(
		{
			type: "message_end",
			message: { role: "assistant", usage: { input: 1, cacheRead: 9, cacheWrite: 0 } },
		},
		tuiCtx,
	);
	await handlerFor(handlers, "session_info_changed")(
		{ type: "session_info_changed", name: "Renamed while disabled" },
		tuiCtx,
	);
	await handlerFor(handlers, "model_select")({ type: "model_select" }, tuiCtx);
	await handlerFor(handlers, "session_tree")({ type: "session_tree" }, tuiCtx);
	await handlerFor(handlers, "session_compact")({ type: "session_compact" }, tuiCtx);
	await handlerFor(handlers, "agent_settled")({ type: "agent_settled" }, tuiCtx);
	assert.equal(entryScans, 0, "disabled footer events must not scan session history");

	await command.handler("", tuiCtx);
	assert.equal(entryScans, 1, "re-enabling reconciles stale footer facts once");
	assert.equal(notices.at(-1)?.[0], "Clean footer enabled");
});
