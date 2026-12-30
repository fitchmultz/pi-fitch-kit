import assert from "node:assert/strict";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import tts from "../extensions/tts.ts";
import { readTtsConfig, saveTtsConfig, ttsConfigFile } from "../extensions/tts-config.ts";
import {
	commandFor,
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./support/test-harness.test-support.ts";
import {
	fixture,
	pendingResponse,
	replaceEnv,
	requestBody,
	temp,
} from "./support/tts-harness.test-support.ts";

await test("Malformed or non-object tts.json survives voice and speed saves unchanged", async (t) => {
	const f = await fixture(t, '{"style":');
	const file = ttsConfigFile(f.dir);
	for (const raw of ['{"style":', "[]", "null", '"keep this"']) {
		writeFileSync(file, raw);
		assert.throws(() => saveTtsConfig({ speed: 2 }, f.dir), /tts\.json/);
		for (const input of ["voice Puck", "speed 2"]) {
			await f.run(input);
			assert.equal(f.notices.at(-1)?.level, "error");
			assert.match(f.notices.at(-1)?.message ?? "", /tts\.json/);
			assert.equal(readFileSync(file, "utf8"), raw);
		}
	}
	await f.run("status");
	assert.match(f.notices.at(-1)?.message ?? "", /Sulafat.*1\.25x/);
});
await test("Real factory: config warning once, shortcut, help, settings, RPC selections and headless output", async (t) => {
	const f = await fixture(t, '{"style":false,"shortcut":"alt+f2"}');
	await f.emit("session_start");
	assert.equal(f.notices.filter((item) => item.level === "warning").length, 1);
	assert.deepEqual([...f.extension.shortcuts.keys()], ["alt+f2"]);
	assert.equal(
		f.extension.shortcuts.get("alt+f2")?.description,
		"Speak the latest assistant message, or stop active host playback",
	);
	assert.deepEqual(
		(await f.command.getArgumentCompletions?.("voice sul"))?.map((item) => item.value),
		["voice Sulafat"],
	);
	await f.run("status");
	assert.match(
		f.notices.at(-1)?.message ?? "",
		/idle.*Sulafat.*1\.25x.*gemini-3.8-flash-tts.*off.*alt\+f2/,
	);
	for (const arg of ["play 0", "play -2", "auto once", "off now", "status 2", "unknown"]) {
		await f.run(arg);
		assert.equal(f.notices.at(-1)?.level, "warning");
		assert.match(f.notices.at(-1)?.message ?? "", /^Usage: \/tts/);
	}
	await f.run("speed 3.01");
	assert.deepEqual(f.notices.at(-1), {
		message: "TTS speed must be between 0.5x and 3x.",
		level: "warning",
	});
	await f.run("voice puck");
	await f.run("speed 1.25x");
	assert.deepEqual(
		f.notices.slice(-2).map((item) => item.message),
		["TTS voice: Puck", "TTS speed: 1.25x"],
	);
	f.ctx.ui.select = async (title, options) => {
		if (title.includes("voice")) {
			assert.equal(options.length, 30);
			assert.ok(options.includes("Puck · Upbeat, Male (current)"));
			return options.find((item) => item.startsWith("Sulafat"));
		}
		assert.equal(options.length, 9);
		assert.ok(options.includes("1.25x (current) (default)"));
		return options.find((item) => item.startsWith("2.5x"));
	};
	await f.run("voice");
	await f.run("speed");
	assert.equal(readTtsConfig(f.dir).config.speed, 2.5);
	assert.equal(readTtsConfig(f.dir).config.voice, "Sulafat");
	const log: string[] = [];
	t.mock.method(console, "log", (message: string) => {
		log.push(message);
	});
	f.ctx.hasUI = false;
	for (const arg of ["voice", "speed", "status"]) {
		await f.run(arg);
	}
	assert.deepEqual(log.slice(0, 2), ["TTS voice: Sulafat", "TTS speed: 2.5x"]);
	assert.match(log[2] ?? "", /idle.*2.5x/);
	saveTtsConfig({ shortcut: false }, f.dir);
	assert.equal(soleExtension(await loadFactory(f.dir, tts)).shortcuts.size, 0);
});

function mouse(type: TuiMouseEvent["type"], y: number, height: number): TuiMouseEvent {
	return {
		type,
		button: "left",
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width: 85,
		height,
		ctrl: false,
		shift: false,
		alt: false,
		wheelDelta: 1,
	};
}

await test("TUI picker preselects, scrolls from the header, accepts row taps and keys, and dismisses on shutdown", async (t) => {
	const f = await fixture(t);
	const open = async (
		setting: string,
		interact: (component: Component) => Promise<unknown>,
		getKeys: (action: string) => string[] = (action) => {
			switch (action) {
				case "tui.select.up":
					return ["up"];
				case "tui.select.down":
					return ["down"];
				case "tui.select.confirm":
					return ["f5"];
				case "tui.select.cancel":
					return ["f6"];
				default:
					return [];
			}
		},
	): Promise<void> => {
		type Factory = (
			tui: { requestRender: () => void },
			theme: ExtensionContext["ui"]["theme"],
			keys: { getKeys: (action: string) => string[] },
			done: (value: unknown) => void,
		) => Component;
		const custom = async (factory: Factory) => {
			const { resolve, promise } = Promise.withResolvers<unknown>();
			const component = factory(
				{ requestRender: () => undefined },
				f.ctx.ui.theme,
				{ getKeys },
				resolve,
			);
			assert.equal(component.capturesViewportInput, true);
			component.invalidate();
			await interact(component);
			return promise;
		};
		const ctx = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, custom } };
		await f.command.handler(setting, ctx);
	};
	await open("voice", async (component) => {
		const render = () => component.render(85).map((line) => stripTerminalSequences(line));
		const lines = render();
		assert.match(lines.join("\n"), /→ Sulafat · Warm, Female/);
		assert.match(lines.join("\n"), /up\/down navigate · f5 select · f6 cancel/i);
		assert.equal(component.handleMouse?.(mouse("wheel", 0, lines.length))?.handled, true);
		assert.match(render().join("\n"), /→ Umbriel/);
		const y = render().findIndex((line) => line.includes("Zephyr"));
		assert.ok(y > 0);
		component.handleMouse(mouse("press", y, lines.length));
		component.handleMouse(mouse("click", y, lines.length));
	});
	assert.equal(readTtsConfig(f.dir).config.voice, "Zephyr");
	await open("speed", async (component) => {
		assert.match(stripTerminalSequences(component.render(40).join("\n")), /→ 1\.25x/);
		component.handleInput?.("\x1b[B");
		component.handleInput?.("\r");
	});
	assert.equal(readTtsConfig(f.dir).config.speed, 1.5);
	await open("voice", async (component) => component.handleInput?.("\x1b"));
	await open(
		"voice",
		async (component) => {
			const text = stripTerminalSequences(component.render(85).join("\n"));
			assert.doesNotMatch(text, /unbound/);
			assert.doesNotMatch(text, /navigate/);
			assert.match(text, /f5 select · f6 cancel/i);
			component.handleInput?.("\x1b");
		},
		(action) => {
			if (action === "tui.select.confirm") {
				return ["f5"];
			}
			if (action === "tui.select.cancel") {
				return ["f6"];
			}
			return [];
		},
	);
	await open("speed", () => f.emit("session_shutdown"));
	assert.equal(f.notices.length, 2);
});

await test("Commands, shortcuts and automatic readout follow live settings but keep the registered shortcut", async (t) => {
	const f = await fixture(t);
	const second = soleExtension(await loadFactory(f.dir, tts));
	const other = commandFor(second.commands, "tts");
	await other.handler("voice puck", f.ctx);
	await other.handler("speed 1.5", f.ctx);
	await f.run("status");
	assert.match(f.notices.at(-1)?.message ?? "", /Puck.*1\.5x/);
	const file = ttsConfigFile(f.dir);
	const settings = {
		shortcut: false,
		voice: "Kore",
		model: "studio",
		style: "slow",
		baseUrl: "https://custom.example/v1",
	};
	writeFileSync(file, JSON.stringify(settings));
	const requests: Array<{ url: unknown; body: string }> = [];
	t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
		requests.push({ url, body: requestBody(init) });
		return pendingResponse(init);
	});
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	f.manager.appendMessage(fauxAssistantMessage("Latest"));
	await shortcut.handler(f.ctx);
	await t.waitFor(() => assert.equal(requests.length, 1));
	assert.equal(
		requests[0]?.url,
		"https://custom.example/v1/models/studio:streamGenerateContent?alt=sse",
	);
	assert.match(requests[0].body, /"style":"slow".*"voice":"Kore"/);
	await f.run("status");
	assert.match(f.notices.at(-1)?.message ?? "", /Kore.*1\.25x.*studio.*ctrl\+shift\+a/);
	await f.run("auto on");
	writeFileSync(file, JSON.stringify({ ...settings, voice: "Zephyr", style: "bright" }));
	await f.emit("agent_end", { messages: [fauxAssistantMessage("Next")] });
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.match(requests[1]?.body ?? "", /"style":"bright".*"voice":"Zephyr"/);
	await f.emit("session_shutdown");
});

await test("Broken tts.json blocks commands, shortcuts and auto-readout before routing; stop and recovery still work", async (t) => {
	const valid = '{"baseUrl":"https://private.example/v1"}';
	const f = await fixture(t, valid);
	const file = ttsConfigFile(f.dir);
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll");
	for (const raw of ['{"baseUrl":', '{"baseUrl":"invalid"}']) {
		const count = requests.length + 1;
		writeFileSync(file, valid);
		await f.run("play");
		await t.waitFor(() => assert.equal(requests.length, count));
		writeFileSync(file, raw);
		await f.run("stop");
		assert.equal(requests.at(-1)?.signal?.aborted, true);
		assert.equal(f.notices.at(-1)?.message, "TTS: stopped");
		await f.run("auto on");
		assert.equal(f.notices.at(-1)?.message, "TTS auto-readout: on");
		const before = f.notices.length;
		await f.run("play");
		await f.run("");
		await shortcut.handler(f.ctx);
		await f.emit("agent_end", {
			messages: [fauxAssistantMessage("Private reply", { responseId: `reply-${count}` })],
		});
		const errors = f.notices.slice(before);
		assert.equal(errors.length, 4);
		for (const error of errors) {
			assert.equal(error.level, "error");
			assert.match(error.message, /tts\.json/);
		}
		await f.run("status");
		assert.match(f.notices.at(-1)?.message ?? "", /blocked.*tts\.json/i);
		assert.equal(f.statuses.at(-1), "tts: auto");
		assert.equal(catalog.mock.callCount(), count);
		assert.equal(requests.length, count);
	}
});

await test("TTS shares one tts.json read across factory and session_start and reloads external edits", async (t) => {
	const reads = t.mock.method(fs, "readFileSync");
	syncBuiltinESMExports();
	t.after(() => {
		reads.mock.restore();
		syncBuiltinESMExports();
	});
	const f = await fixture(t, JSON.stringify({ speed: 1.5 }));
	const file = ttsConfigFile(f.dir);
	const configReads = () =>
		reads.mock.calls.filter(({ arguments: [path] }) => path === file).length;
	assert.equal(configReads(), 1, "factory and session_start share one tts.json read");
	writeFileSync(file, JSON.stringify({ speed: 2 }));
	await f.run("status");
	assert.equal(configReads(), 2, "external tts.json edit reloads once");
	assert.match(f.notices.at(-1)?.message ?? "", /2x/);
	await f.run("status");
	assert.equal(configReads(), 2, "unchanged tts.json stays cached");
	await f.run("speed 1.75");
	const afterSave = configReads();
	await f.run("status");
	assert.equal(configReads(), afterSave + 1, "saved tts.json reloads once");
	assert.match(f.notices.at(-1)?.message ?? "", /1\.75x/);
});

await test("An invalid setting warns again only after the warning changes or clears", async (t) => {
	const f = await fixture(t);
	const file = ttsConfigFile(f.dir);
	for (const settings of [{ speed: 10 }, { speed: 10 }, { model: null }, {}, { model: null }]) {
		writeFileSync(file, JSON.stringify(settings));
		await f.run("status");
	}
	const warnings = f.notices.filter((item) => item.level === "warning");
	assert.equal(warnings.length, 3);
	assert.match(warnings[0]?.message ?? "", /speed/);
	assert.match(warnings[1]?.message ?? "", /model/);
	assert.deepEqual(warnings[1], warnings[2]);
	const statuses = f.notices.filter((item) => item.level === "info").map((item) => item.message);
	assert.match(statuses[0] ?? "", /warning: Invalid tts\.json settings: speed/);
	assert.match(statuses[2] ?? "", /warning: Invalid tts\.json settings: model/);
	assert.doesNotMatch(statuses[3] ?? "", /warning:/);
});

await test("TTS uses per-session ctx.agentDir for config reads and writes", async (t) => {
	const globalDir = temp(t);
	const sessionDir = temp(t);
	replaceEnv(t, "TMUX", "");
	replaceEnv(t, "PI_CODING_AGENT_DIR", globalDir);
	writeFileSync(ttsConfigFile(sessionDir), JSON.stringify({ voice: "Kore", speed: 2 }));
	const loaded = await loadFactory(globalDir, tts);
	const extension = soleExtension(loaded);
	const command = commandFor(extension.commands, "tts");
	const manager = SessionManager.inMemory(sessionDir);
	const base = await offlineToolContext(sessionDir, "fixture", manager);
	const notices: string[] = [];
	const ctx: ExtensionContext & { agentDir: string } = {
		...base,
		agentDir: sessionDir,
		hasUI: true,
		ui: { ...base.ui, notify: (message) => notices.push(message) },
	};
	await command.handler("status", ctx);
	assert.match(notices.at(-1) ?? "", /Kore.*2x/);
	await command.handler("voice Puck", ctx);
	assert.equal(readTtsConfig(sessionDir).config.voice, "Puck");
	assert.equal(existsSync(ttsConfigFile(globalDir)), false);
});
