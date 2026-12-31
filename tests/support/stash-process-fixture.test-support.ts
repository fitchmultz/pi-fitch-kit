import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	commandFor,
	drivenHandlers,
	jsonString,
	requireRecord,
	soleExtension,
} from "./test-harness.test-support.ts";

const agentDir = process.env["PI_CODING_AGENT_DIR"];
assert.ok(agentDir !== undefined);
const loader = new DefaultResourceLoader({
	cwd: agentDir,
	agentDir,
	settingsManager: SettingsManager.inMemory({}),
	additionalExtensionPaths: [join(import.meta.dirname, "../../extensions/stash.ts")],
	noExtensions: true,
	noSkills: true,
	noContextFiles: true,
});
await loader.reload();
const loaded = loader.getExtensions();
assert.deepEqual(loaded.errors, []);
loaded.runtime.getCommands = () => [];
const extension = soleExtension(loaded);
assert.ok(process instanceof EventEmitter);
// oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- Node types declare Process as an interface; the checked native emitter owns this IPC channel.
const requests = on(process, "message", { close: ["disconnect"] });
process.send?.("ready");
for await (const args of requests) {
	const request = requireRecord(args[0], "stash writer request");
	const cwd = jsonString(request["cwd"], "stash writer cwd");
	let editor = jsonString(request["draft"], "stash writer draft");
	const ctx = {
		cwd,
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
	for (const handler of drivenHandlers(extension)["session_start"] ?? []) {
		await handler({}, ctx);
	}
	await commandFor(extension.commands, "stash").handler("", ctx);
	assert.equal(editor, "");
	process.send?.("saved");
}
