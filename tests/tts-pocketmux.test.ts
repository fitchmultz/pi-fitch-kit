import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { readTtsConfig, ttsConfigFile } from "../extensions/tts-config.ts";
import { pocketMuxTarget, pocketMuxTty } from "../extensions/tts-pocketmux.ts";
import {
	audioResponse,
	fixture,
	installLongRunningPlayer,
	local,
	pendingResponse,
	remote,
	replaceEnv,
	requestBody,
	samples,
	tmuxIO,
} from "./support/tts-harness.test-support.ts";

await test("pocketMuxTty prefers live hook, then highest activity, breaking ties by last row", () => {
	const cases: ReadonlyArray<readonly [string, string[], string | undefined]> = [
		["hook picks local client", ["/dev/ttys001\t", local, remote], undefined],
		[
			"hook beats higher activity",
			["/dev/ttys002\t", remote, local.replace("99", "120")],
			"/dev/ttys002",
		],
		["stale hook falls back to highest activity", ["/dev/gone\t", remote, local], "/dev/ttys002"],
		["highest activity wins", ["\t", local, remote], "/dev/ttys002"],
		["tie picks last row (local)", ["\t", remote, local.replace("99", "100")], undefined],
		["tie picks last row (remote)", ["\t", local.replace("99", "100"), remote], "/dev/ttys002"],
		[
			"comma/space tty allowlist matches exact tty",
			["\t/dev/a,/dev/ttys001 /dev/b", local],
			"/dev/ttys001",
		],
		["allowlist rejects prefix substring", ["\t/dev/ttys0010", local], undefined],
		[
			"case-insensitive xterm.js termtype",
			["\t", remote.replace("xterm.js", "XTERM.JS")],
			"/dev/ttys002",
		],
		[
			"xterm.js requires word boundary",
			["\t", remote.replace("xterm.js", "xterm.jsfake")],
			undefined,
		],
		["empty tty row ignored", ["\t", remote, "\tattached\tghostty\t500"], "/dev/ttys002"],
	];
	for (const [label, lines, expected] of cases) {
		assert.equal(pocketMuxTty(lines.join("\n")), expected, label);
	}
	for (const flag of ["no-output", "control-mode"]) {
		const disabled = remote.replace("attached", `attached,${flag}`);
		assert.equal(
			pocketMuxTty(["/dev/ttys002\t/dev/ttys002", disabled, local].join("\n")),
			undefined,
		);
		assert.throws(
			() => pocketMuxTty(["\t", disabled].join("\n")),
			/Could not identify the active tmux client/,
		);
	}
});

await test("Detached and control-only tmux sessions refuse host readout; piped RPC bypasses tmux", async (t) => {
	await t.test("detached and control-only panes block manual and auto host readout", async (st) => {
		const io = tmuxIO();
		io.output = `\t\n${local}`;
		const f = await fixture(st, undefined, io);
		const catalog = st.mock.method(f.ctx.modelRegistry, "getAll", () => []);
		f.manager.appendMessage(fauxAssistantMessage("Private reply"));
		await f.run("auto on");
		const error = { message: "TTS: Could not identify the active tmux client", level: "error" };
		for (const row of ["", remote.replace("attached", "control-mode")]) {
			io.output = `/dev/ttys002\t/dev/ttys002\n${row}`;
			await f.run("");
			assert.deepEqual(f.notices.at(-1), error);
			const before = f.notices.length;
			await f.emit("agent_end", { messages: [fauxAssistantMessage("Private reply")] });
			assert.deepEqual(f.notices.slice(before), [error]);
		}
		assert.equal(catalog.mock.callCount(), 0);
		assert.equal(f.statuses.includes("tts: synthesizing"), false);
		assert.deepEqual(io.frames, []);
		await f.run("speed 1.5");
		assert.equal(readTtsConfig(f.dir).config.speed, 1.5);
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: setting saved locally, but PocketMux tmux lookup failed",
			level: "error",
		});
	});

	await t.test("piped RPC stdout ignores inherited tmux env and emits no frames", async (st) => {
		const io = { ...tmuxIO(), isTTY: false };
		const f = await fixture(st, undefined, io);
		await f.run("auto on");
		await f.run("stop");
		assert.deepEqual(io.frames, []);
		assert.deepEqual(io.queries, []);
		assert.equal(f.statuses.at(-1), "tts: auto");
	});
});

await test("PocketMux forwards addressed OSC 7780 actions, enforces bounds/voice guards and skips host playback", async (t) => {
	const io = tmuxIO();
	const f = await fixture(t, undefined, io);
	const shortcut = f.extension.shortcuts.get("ctrl+shift+a");
	assert.ok(shortcut);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	const leaf = f.manager.getLeafId();
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll");

	await f.run("status");
	assert.match(
		f.notices.at(-1)?.message ?? "",
		/^TTS: PocketMux · voice: Sulafat · speed: 1\.25x · model: gemini-3\.8-flash-tts · auto-readout: managed by PocketMux · shortcut: ctrl\+shift\+a$/,
	);
	await f.run("auto status");
	assert.match(f.notices.at(-1)?.message ?? "", /managed by PocketMux per workspace tab/);
	assert.deepEqual(io.frames, []);

	// Detached or control-only panes fall back cleanly to local session.auto for auto status.
	io.output = "/dev/ttys002\t/dev/ttys002\n";
	await f.run("auto status");
	assert.deepEqual(f.notices.at(-1), { message: "TTS auto-readout: off", level: "info" });
	io.output = `\t\n${local}`;
	await f.run("auto on");
	io.output = `/dev/ttys002\t/dev/ttys002\n${remote.replace("attached", "control-mode")}`;
	await f.run("auto status");
	assert.deepEqual(f.notices.at(-1), { message: "TTS auto-readout: on", level: "info" });
	io.output = `\t\n${local}`;
	await f.run("auto off");
	io.output = `\t\n${local}\n${remote}\n`;
	const leafAfterAutoToggle = f.manager.getLeafId();
	assert.notEqual(leafAfterAutoToggle, leaf);
	const statusesBeforePocketMux = f.statuses.length;

	await f.run("");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS to PocketMux");
	await shortcut.handler(f.ctx);
	await f.run("play 2");
	await f.run("play 50");
	await f.run("stop");
	assert.equal(f.notices.at(-1)?.message, "Stopped TTS in PocketMux");
	await f.run("auto");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS auto-readout toggle to PocketMux");
	await f.run("auto off");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS auto-readout off to PocketMux");
	await f.run("on");
	assert.equal(f.notices.at(-1)?.message, "Sent TTS auto-readout on to PocketMux");
	await f.emit("agent_end", { messages: [fauxAssistantMessage("New reply")] });
	await f.run("voice puck");
	assert.equal(f.notices.at(-1)?.message, "Saved TTS voice Puck and sent it to PocketMux");
	await f.run("speed 1.75x");
	assert.equal(f.notices.at(-1)?.message, "Saved TTS speed 1.75x and sent it to PocketMux");
	assert.deepEqual(JSON.parse(readFileSync(ttsConfigFile(f.dir), "utf8")), {
		voice: "Puck",
		speed: 1.75,
	});

	const actions = [
		{ action: "play", index: 1 },
		{ action: "play", index: 1 },
		{ action: "play", index: 2 },
		{ action: "play", index: 50 },
		{ action: "stop" },
		{ action: "auto", enabled: "toggle" },
		{ action: "auto", enabled: false },
		{ action: "auto", enabled: true },
		{ action: "config", voice: "Puck" },
		{ action: "config", rate: 1.75 },
	];
	assert.deepEqual(
		io.frames,
		actions.map((action) => {
			const json = JSON.stringify({ v: 1, tty: "/dev/ttys002", paneId: "%42", ...action });
			return `\x1bPtmux;\x1b\x1b]7780;${json}\x07\x1b\\`;
		}),
	);
	assert.deepEqual(io.queries[0], [
		"display-message",
		"-p",
		"-t",
		"%42",
		"#{@pocketmux_active_client}\t#{@pocketmux_ttys}",
		";",
		"list-clients",
		"-t",
		"%42",
		"-O",
		"activity",
		"-F",
		"#{client_tty}\t#{client_flags}\t#{client_termtype}\t#{client_activity}",
	]);
	assert.equal(f.manager.getLeafId(), leafAfterAutoToggle);
	assert.equal(catalog.mock.callCount(), 0);
	assert.equal(
		f.statuses.slice(statusesBeforePocketMux).every((status) => status === undefined),
		true,
	);

	// PocketMux play index > 50 and custom voices stay guarded and unsent.
	const framesBeforeGuards = io.frames.length;
	await f.run("play 51");
	assert.equal(f.notices.at(-1)?.level, "warning");
	assert.match(f.notices.at(-1)?.message ?? "", /1-50.*51/);
	await f.run("voice voicekey_custom");
	assert.equal(readTtsConfig(f.dir).config.voice, "voicekey_custom");
	assert.equal(f.notices.at(-1)?.level, "warning");
	assert.match(f.notices.at(-1)?.message ?? "", /built-in voices.*not sent to PocketMux/);
	const send = await pocketMuxTarget(io);
	assert.ok(send);
	await assert.rejects(send({ action: "play", index: 51 }), /1-50/);
	await assert.rejects(send({ action: "config", voice: "voicekey_custom" }), /built-in voices/);
	assert.equal(io.frames.length, framesBeforeGuards);

	// Host playback allows play index > 50 outside tmux.
	replaceEnv(t, "TMUX", "");
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	for (let i = 0; i < 51; i++) {
		f.manager.appendMessage(fauxAssistantMessage(`Reply ${i}`));
	}
	await f.run("play 51");
	await t.waitFor(() => assert.equal(requests.length, 1));
});

await test("Failed PocketMux write or tmux lookup redacts errors and never falls back to host audio", async (t) => {
	const io = tmuxIO();
	const f = await fixture(t, undefined, io);
	f.manager.appendMessage(fauxAssistantMessage("Private reply"));
	const catalog = t.mock.method(f.ctx.modelRegistry, "getAll");
	io.write = async () => {
		throw new Error("broken pipe");
	};
	await f.run("play");
	assert.match(f.notices.at(-1)?.message ?? "", /could not send to PocketMux: broken pipe/);
	await f.run("speed 2");
	assert.equal(readTtsConfig(f.dir).config.speed, 2);
	assert.match(
		f.notices.at(-1)?.message ?? "",
		/setting saved locally, but could not send to PocketMux: broken pipe/,
	);

	io.query = async () => {
		throw new Error("timeout");
	};
	const framesBeforeLookup = io.frames.length;
	await f.run("speed 2.5");
	assert.equal(readTtsConfig(f.dir).config.speed, 2.5);
	assert.deepEqual(f.notices.at(-1), {
		message: "TTS: setting saved locally, but PocketMux tmux lookup failed",
		level: "error",
	});
	assert.equal(io.frames.length, framesBeforeLookup);
	for (const command of ["", "auto status"]) {
		await f.run(command);
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: PocketMux tmux lookup failed",
			level: "error",
		});
	}
	assert.equal(catalog.mock.callCount(), 0);
	assert.equal(f.statuses.includes("tts: synthesizing"), false);

	const lookupCases: ReadonlyArray<readonly [Error, string]> = [
		[new Error("timeout"), "TTS: PocketMux tmux lookup failed"],
		[
			new SyntaxError('Unexpected token "{" in JSON at position 0: {"token":"SECRET"}'),
			"TTS: PocketMux tmux lookup failed",
		],
		[
			Object.assign(new Error("Command failed: tmux raw log\nSECRET CONFIG"), {
				code: null,
				killed: true,
				signal: "SIGTERM",
			}),
			"TTS: PocketMux tmux lookup failed: timed out",
		],
		[
			Object.assign(new Error("Command failed: tmux raw log\nSECRET CONFIG"), { code: "ENOENT" }),
			"TTS: PocketMux tmux lookup failed: ENOENT",
		],
		[
			Object.assign(new Error("Command failed: tmux raw log\nSECRET CONFIG"), { code: 2 }),
			"TTS: PocketMux tmux lookup failed: exit code 2",
		],
	];
	for (const [error, expected] of lookupCases) {
		io.query = async () => {
			throw error;
		};
		const before = f.notices.length;
		await f.run("status");
		const added = f.notices.slice(before);
		assert.equal(added.length, 2);
		assert.deepEqual(added[0], { message: expected, level: "error" });
		assert.equal(added[1]?.level, "info");
		assert.match(added[1].message, /^TTS: idle · voice: .* · speed: 2\.5x · /);
	}
});

await test("Ghostty plays locally while PocketMux switches suppress host auto without forwarding", async (t) => {
	const io = tmuxIO();
	io.output = `/dev/ttys001\t/dev/ttys002\n${local}\n${remote}`;
	const f = await fixture(t, undefined, io);
	const requests: RequestInit[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		requests.push(init);
		return pendingResponse(init);
	});
	f.manager.appendMessage(fauxAssistantMessage("Local"));
	await f.run("play");
	await t.waitFor(() => assert.equal(requests.length, 1));
	await f.run("stop");
	assert.equal(requests[0]?.signal?.aborted, true);
	await f.run("auto on");
	io.output = `\t\n${remote}\n${local}`;
	await f.emit("agent_end", { messages: [fauxAssistantMessage("Skip")] });
	assert.equal(f.statuses.at(-1), "tts: auto");
	io.output = `\t\n${local}`;
	await f.emit("agent_end", { messages: [fauxAssistantMessage("Speak")] });
	await t.waitFor(() => assert.equal(requests.length, 2));
	assert.match(requestBody(requests[1]), /"text":"Speak"/);
	assert.deepEqual(io.frames, []);
});

await test(
	"Explicit stop cancels a speaking host player before a failed tmux lookup settles",
	{ skip: process.platform === "win32" },
	async (t) => {
		const io = tmuxIO();
		io.output = `\t\n${local}`;
		const f = await fixture(t, undefined, io);
		const { marker, stopped } = installLongRunningPlayer(t, f.dir);
		t.mock.method(globalThis, "fetch", async () => audioResponse("audio/pcm", samples));
		f.manager.appendMessage(fauxAssistantMessage("Local"));
		await f.run("play");
		await t.waitFor(() => assert.ok(existsSync(marker)));
		assert.equal(f.statuses.at(-1), "tts: speaking");
		const lookup = Promise.withResolvers<string>();
		io.query = () => lookup.promise;
		const stop = f.run("stop");
		try {
			assert.equal(f.statuses.at(-1), undefined);
			await t.waitFor(() => assert.ok(existsSync(stopped)));
		} finally {
			lookup.reject(new Error("timeout"));
			await stop;
		}
		assert.deepEqual(f.notices.at(-1), {
			message: "TTS: PocketMux tmux lookup failed",
			level: "error",
		});
		assert.deepEqual(io.frames, []);
	},
);
