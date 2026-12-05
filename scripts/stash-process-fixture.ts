import assert from "node:assert/strict";
import { on } from "node:events";
import { fileURLToPath } from "node:url";
import {
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	commandFor,
	drivenCommands,
	drivenHandlers,
	jsonString,
	requireRecord,
	soleExtension,
} from "./test-harness.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR;
assert.ok(agentDir !== undefined);
const loader = new DefaultResourceLoader({
	cwd: agentDir,
	agentDir,
	settingsManager: SettingsManager.inMemory({}),
	additionalExtensionPaths: [fileURLToPath(new URL("../extensions/stash.ts", import.meta.url))],
	noExtensions: true,
	noSkills: true,
	noContextFiles: true,
});
await loader.reload();
const loaded = loader.getExtensions();
assert.deepEqual(loaded.errors, []);
loaded.runtime.getCommands = () => [];
const extension = soleExtension(loaded);
const requests = on(process, "message", { close: ["disconnect"] });
process.send?.("ready");
for await (const args of requests) {
	const request = requireRecord(args[0], "stash writer request");
	const cwd = jsonString(request.cwd, "stash writer cwd");
	let editor = jsonString(request.draft, "stash writer draft");
	const ctx = {
		cwd,
		hasUI: true,
		mode: "rpc",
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
	for (const handler of drivenHandlers(extension).session_start ?? []) {
		await handler({}, ctx);
	}
	await commandFor(drivenCommands(extension), "stash").handler("", ctx);
	assert.equal(editor, "");
	process.send?.("saved");
}
