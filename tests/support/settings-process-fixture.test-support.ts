import assert from "node:assert/strict";
import fs, { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fastMode from "../../extensions/fast-mode.ts";
import tts from "../../extensions/tts.ts";
import {
	commandFor,
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./test-harness.test-support.ts";

export async function runSettingCommand(
	dir: string,
	input: string,
	onReady?: () => void,
): Promise<void> {
	const [name, ...args] = input.split(" ");
	assert.ok(name !== undefined);
	const loaded = await loadFactory(dir, name === "tts" ? tts : fastMode);
	const extension = soleExtension(loaded);
	const manager = SessionManager.inMemory(dir);
	loaded.runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const base = await offlineToolContext(dir, "settings", manager);
	const ctx = {
		...base,
		agentDir: dir,
		model: {
			...fauxProvider({}).getModel(),
			id: "gpt-6-astra",
			provider: "openai",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
		},
	};
	onReady?.();
	await commandFor(extension.commands, name).handler(args.join(" "), ctx);
}

if (import.meta.main) {
	const [dir, file, command] = process.argv.slice(2);
	assert.ok(dir !== undefined && file !== undefined && command !== undefined);
	const rename = fs.renameSync;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	fs.renameSync = (from, to) => {
		if (to === file) {
			writeFileSync(join(dir, "publishing"), "");
			const deadline = Date.now() + 10_000;
			while (!existsSync(join(dir, "release"))) {
				assert.ok(Date.now() < deadline, "test did not release the writer");
				Atomics.wait(wait, 0, 0, 5);
			}
		}
		rename(from, to);
	};
	syncBuiltinESMExports();
	await runSettingCommand(dir, command);
}
