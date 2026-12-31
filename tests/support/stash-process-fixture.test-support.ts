import assert from "node:assert/strict";
import { basename } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import stash from "../../extensions/stash.ts";
import { commandFor, loadFactory, soleExtension } from "./test-harness.test-support.ts";

const agentDir = process.env["PI_CODING_AGENT_DIR"];
const [writer, ...projects] = process.argv.slice(2);
assert.ok(agentDir !== undefined && writer !== undefined && process.connected);
const extension = soleExtension(await loadFactory(agentDir, stash));
const stashCmd = commandFor(extension.commands, "stash");
const { promise, resolve, reject } = Promise.withResolvers<null>();
process.once("message", () => resolve(null));
process.once("disconnect", () =>
	reject(new Error("Parent disconnected before releasing stash writer")),
);
process.send?.("ready");
await promise;

for (const cwd of projects) {
	let editor = "";
	const ctx = {
		cwd,
		agentDir,
		hasUI: true,
		mode: "tui",
		sessionManager: SessionManager.inMemory(cwd),
		ui: {
			getEditorText: () => editor,
			setEditorText: (text: string) => {
				editor = text;
			},
			theme: { fg: (_color: string, text: string) => text },
			setStatus: () => undefined,
			notify: () => undefined,
		},
	};
	for (const round of [1, 2]) {
		editor = `${basename(cwd)}-${writer}-${round}`;
		await stashCmd.handler("", ctx);
		assert.equal(editor, "");
	}
}
process.disconnect?.();
