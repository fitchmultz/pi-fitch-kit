import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	AgentEndEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { isAbortError } from "./errno.ts";
import { resolveAgentDir } from "./host.ts";
import { getDeferredBranch } from "./session-entries.ts";
import { isRecord } from "./record.ts";
import { formatTtsRate, normalizeTtsRate, PREBUILT_TTS_VOICES } from "./tts-core.ts";
import {
	SIGKILL_GRACE_MS,
	TERMUX_CLEANUP_INFO_TIMEOUT_MS,
	TERMUX_CLEANUP_STOP_TIMEOUT_MS,
} from "./tts-player.ts";
import {
	POCKETMUX_LOOKUP_FAILED,
	type PocketMuxAction,
	pocketMuxActionError,
	type PocketMuxIO,
	pocketMuxTarget,
} from "./tts-pocketmux.ts";
import type { Phase, Readout } from "./tts-speech.ts";
import { hasVisibleText } from "./visible-text.ts";
import {
	normalizeVoiceName,
	readSavedTtsConfig,
	readTtsConfig,
	saveTtsConfig,
	SPEED_PRESETS,
	type TtsConfig,
	type TtsSettings,
} from "./tts-config.ts";

const AUTO_ENTRY = "fitch-kit-tts-auto";
// Termux teardown may wait out an aborted play child plus cleanup info and stop,
// each bounded by its own deadline and SIGKILL grace.
const SHUTDOWN_CLEANUP_TIMEOUT_MS =
	TERMUX_CLEANUP_INFO_TIMEOUT_MS + TERMUX_CLEANUP_STOP_TIMEOUT_MS + 3 * SIGKILL_GRACE_MS + 1_500;
const USAGE =
	"Usage: /tts [play [N]|stop|auto [on|off|status]|on|off|voice [name]|speed [rate]|status]";

function notify(
	ctx: ExtensionContext,
	message: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else if (level === "info") {
		console.log(message);
	} else {
		console.error(message);
	}
}

function report(ctx: ExtensionContext, error: unknown): void {
	notify(ctx, `TTS: ${error instanceof Error ? error.message : "readout failed"}`, "error");
}

function isLookupFailure(error: unknown): error is Error {
	return error instanceof Error && error.message.startsWith(POCKETMUX_LOOKUP_FAILED);
}

function reportPocketMuxSendError(
	ctx: ExtensionContext,
	action: PocketMuxAction,
	error: unknown,
): void {
	const detail = error instanceof Error && error.message !== "" ? `: ${error.message}` : "";
	const prefix =
		action.action === "config"
			? "TTS: setting saved locally, but could not send to PocketMux"
			: "TTS: could not send to PocketMux";
	notify(ctx, `${prefix}${detail}`, "error");
}

function completions(prefix: string): AutocompleteItem[] | null {
	const query = prefix.trimStart().toLowerCase();
	let options = ["play", "stop", "auto", "on", "off", "voice", "speed", "status"];
	if (query.startsWith("auto ")) {
		options = ["auto on", "auto off", "auto status"];
	}
	if (query.startsWith("voice ")) {
		options = PREBUILT_TTS_VOICES.map(({ name }) => `voice ${name}`);
	}
	if (query.startsWith("speed ")) {
		options = SPEED_PRESETS.map((rate) => `speed ${formatTtsRate(rate)}`);
	}
	const matches = options.filter((value) => value.toLowerCase().startsWith(query));
	return matches.length === 0 ? null : matches.map((value) => ({ value, label: value }));
}

function restoreAuto(ctx: ExtensionContext): boolean {
	const sessionId = ctx.sessionManager.getSessionId();
	const entries = getDeferredBranch(ctx.sessionManager);
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry === undefined || entry.type !== "custom" || entry.customType !== AUTO_ENTRY) {
			continue;
		}
		const { data } = entry;
		if (isRecord(data) && data["sessionId"] === sessionId && typeof data["enabled"] === "boolean") {
			return data["enabled"];
		}
	}
	return false;
}

function completedText(message: AssistantMessage, automatic: boolean): string | undefined {
	switch (message.stopReason) {
		case "error":
		case "aborted":
			// Don't auto-read an earlier response when the current turn failed.
			return automatic ? undefined : "";
		case "pending":
		case "deferred":
			return "";
		case "stop":
		case "toolUse":
		case "length":
			return message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("")
				.trim();
	}
}

function lastReply(
	messages: AgentEndEvent["messages"],
	index?: number,
): { signature: string; text: string } | undefined {
	const seen = new Set<string>();
	let remaining = index ?? 1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message === undefined || message.role !== "assistant") {
			continue;
		}
		const text = completedText(message, index === undefined);
		if (text === undefined) {
			return undefined;
		}
		if (!hasVisibleText(text)) {
			continue;
		}
		if (message.responseId !== undefined) {
			if (seen.has(message.responseId)) {
				continue;
			}
			seen.add(message.responseId);
		}
		remaining--;
		if (remaining === 0) {
			return { signature: message.responseId ?? `${message.timestamp}:${text}`, text };
		}
	}
	return undefined;
}

async function speak(source: number | string, readout: Readout): Promise<void> {
	const { ctx, signal } = readout;
	const speech = await import("./tts-speech.ts");
	signal.throwIfAborted();
	let markdown: string | undefined;
	if (typeof source === "number") {
		const messages = getDeferredBranch(ctx.sessionManager).flatMap((entry) =>
			entry.type === "message" ? [entry.message] : [],
		);
		markdown = lastReply(messages, source)?.text;
	} else {
		markdown = source;
	}
	const chunks = speech.splitSpeechChunks(speech.prepareSpeechText(markdown ?? ""));
	if (chunks.length === 0) {
		let message = "TTS: no assistant message to speak";
		if (typeof source === "number") {
			message =
				source > 1
					? `TTS: no assistant reply ${source} to speak`
					: "TTS: no assistant reply to speak";
		}
		notify(ctx, message, "warning");
		return;
	}
	await speech.playSpeech(chunks, readout);
}

class ReadoutSession {
	auto = false;
	private generation = 0;
	private controller: AbortController | undefined;
	private state: Phase | "idle" = "idle";
	private readonly activeTasks = new Map<symbol, Promise<void>>();

	status(ctx: ExtensionContext, settings: TtsSettings, pocketMuxManaged: boolean): void {
		const { config, blockedReason, warning } = settings;
		const blocked = blockedReason === undefined ? "" : ` · readout blocked: ${blockedReason}`;
		const warned =
			warning === undefined || blockedReason !== undefined ? "" : ` · warning: ${warning}`;
		const shortcut = config.shortcut === false ? "disabled" : config.shortcut;
		let state: string;
		let auto: string;
		if (pocketMuxManaged) {
			state = "PocketMux";
			auto = "managed by PocketMux";
		} else {
			state = this.state;
			auto = this.auto ? "on" : "off";
		}
		notify(
			ctx,
			`TTS: ${state} · voice: ${config.voice} · speed: ${formatTtsRate(config.speed)} · model: ${config.model} · auto-readout: ${auto} · shortcut: ${shortcut}${blocked}${warned}`,
		);
	}

	setAuto(ctx: ExtensionContext, enabled: boolean): void {
		this.auto = enabled;
		this.refresh(ctx);
	}

	refresh(ctx: ExtensionContext): void {
		if (!ctx.hasUI) {
			return;
		}
		const idle = this.auto ? "auto" : undefined;
		const state = this.state === "idle" ? idle : this.state;
		ctx.ui.setStatus(
			"tts",
			state === undefined ? undefined : ctx.ui.theme.fg("dim", `tts: ${state}`),
		);
	}

	safeRefresh(ctx: ExtensionContext): void {
		try {
			this.refresh(ctx);
		} catch {
			// Context may already be disposed during host teardown.
		}
	}

	async waitForShutdown(timeoutMs = SHUTDOWN_CLEANUP_TIMEOUT_MS): Promise<void> {
		if (this.activeTasks.size === 0) {
			return;
		}
		const controller = new AbortController();
		try {
			await Promise.race([
				Promise.allSettled(this.activeTasks.values()),
				delay(timeoutMs, undefined, { ref: false, signal: controller.signal }),
			]);
		} finally {
			controller.abort();
		}
	}

	reset(): void {
		this.generation++;
		this.controller?.abort();
		this.controller = undefined;
		this.state = "idle";
	}

	stop(ctx: ExtensionContext): string {
		const active = this.controller !== undefined;
		this.reset();
		this.refresh(ctx);
		return active ? "TTS: stopped" : "TTS: idle";
	}

	toggle(ctx: ExtensionContext, settings: TtsSettings): void {
		if (this.controller === undefined) {
			this.start(ctx, settings, 1);
		} else {
			notify(ctx, this.stop(ctx));
		}
	}

	start(
		ctx: ExtensionContext,
		{ config, blockedReason }: TtsSettings,
		source: number | string,
	): boolean {
		if (blockedReason !== undefined) {
			notify(ctx, `TTS readout blocked: ${blockedReason}`, "error");
			return false;
		}
		this.reset();
		this.controller = new AbortController();
		const {
			generation,
			controller: { signal },
		} = this;
		const phase = (state: Phase): void => {
			if (this.generation !== generation) {
				return;
			}
			this.state = state;
			this.safeRefresh(ctx);
		};
		phase("synthesizing");
		const token = Symbol("tts-task");
		const run = async (): Promise<void> => {
			try {
				await speak(source, { ctx, config, signal, phase });
			} catch (error) {
				if (!signal.aborted) {
					try {
						report(ctx, error);
					} catch {
						// Context may already be disposed during host teardown.
					}
				}
			} finally {
				this.activeTasks.delete(token);
				if (this.generation === generation) {
					this.reset();
					this.safeRefresh(ctx);
				}
			}
		};
		this.activeTasks.set(token, run());
		return true;
	}
}

function playIndex(arg: string): number | undefined {
	const index = arg === "" ? 1 : Number(arg);
	return /^\d*$/.test(arg) && index > 0 && Number.isSafeInteger(index) ? index : undefined;
}

function autoSettingLabel(enabled: boolean | "toggle"): string {
	if (enabled === "toggle") {
		return "toggle";
	}
	return enabled ? "on" : "off";
}

function sentMessage(action: PocketMuxAction): string {
	switch (action.action) {
		case "play":
			return "Sent TTS to PocketMux";
		case "stop":
			return "Stopped TTS in PocketMux";
		case "auto":
			return `Sent TTS auto-readout ${autoSettingLabel(action.enabled)} to PocketMux`;
		case "config":
			return "voice" in action
				? `Saved TTS voice ${action.voice} and sent it to PocketMux`
				: `Saved TTS speed ${formatTtsRate(action.rate)} and sent it to PocketMux`;
	}
}

async function settingValue(
	ctx: ExtensionContext,
	key: "voice" | "speed",
	current: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (!ctx.hasUI) {
		notify(ctx, `TTS ${key}: ${current}`);
		return undefined;
	}
	const { pickTtsSetting } = await import("./tts-picker.ts");
	return pickTtsSetting(ctx, key, current, signal);
}

function changeSetting(
	ctx: ExtensionContext,
	key: "voice" | "speed",
	arg: string,
): { voice: string } | { speed: number } | undefined {
	if (key === "voice") {
		return { voice: normalizeVoiceName(arg) };
	}
	const speed = normalizeTtsRate(arg);
	if (speed !== undefined) {
		return { speed };
	}
	notify(ctx, "TTS speed must be between 0.5x and 3x.", "warning");
	return undefined;
}

function isAborted(signal?: AbortSignal): boolean {
	return signal?.aborted === true;
}

type ConfigAction = Extract<PocketMuxAction, { action: "config" }>;

function savedConfigAction(agentDir: string, action: ConfigAction): ConfigAction | undefined {
	const config = readSavedTtsConfig(agentDir);
	if (config === undefined) {
		return undefined;
	}
	return "voice" in action
		? { action: "config", voice: config.voice }
		: { action: "config", rate: config.speed };
}

function sameConfigAction(left: ConfigAction, right: ConfigAction): boolean {
	return "voice" in left && "voice" in right
		? left.voice === right.voice
		: "rate" in left && "rate" in right && left.rate === right.rate;
}

async function deliverConfig(
	ctx: ExtensionContext,
	send: (action: PocketMuxAction) => Promise<void>,
	action: ConfigAction,
	agentDir: string,
	sessionSignal: AbortSignal,
	signal: AbortSignal,
): Promise<void> {
	// Re-read saved state before dispatch so another session's newer write is never overwritten.
	const before = savedConfigAction(agentDir, action);
	if (isAborted(signal) || before === undefined || !sameConfigAction(before, action)) {
		return;
	}
	const validationError = pocketMuxActionError(action);
	if (validationError !== undefined) {
		notify(ctx, validationError, "warning");
		return;
	}
	let current = action;
	try {
		for (;;) {
			await send(current);
			if (isAborted(sessionSignal)) {
				return;
			}
			// Reconcile if another writer changed this setting while send() was in flight.
			const after = savedConfigAction(agentDir, current);
			if (
				after === undefined ||
				sameConfigAction(after, current) ||
				pocketMuxActionError(after) !== undefined
			) {
				break;
			}
			current = after;
		}
		if (!isAborted(signal) && sameConfigAction(current, action)) {
			notify(ctx, sentMessage(action));
		}
	} catch (error) {
		if (!isAborted(signal)) {
			reportPocketMuxSendError(ctx, current, error);
		}
	}
}

export default function tts(pi: ExtensionAPI, io?: PocketMuxIO): void {
	const { shortcut } = readTtsConfig().config;
	let lastWarning: string | undefined;
	const session = new ReadoutSession();
	const spoken = new Set<string>();
	let lifecycle = new AbortController();
	let picker: AbortController | undefined;
	const pendingSettings = new Map<"voice" | "speed", AbortController>();
	let playback = 0;

	const abortPendingSettings = (): void => {
		for (const controller of pendingSettings.values()) {
			controller.abort();
		}
		pendingSettings.clear();
	};

	const resetLifecycle = (): void => {
		lifecycle.abort();
		lifecycle = new AbortController();
	};

	const pocketMuxManaged = async (
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<boolean | undefined> => {
		try {
			return (await pocketMuxTarget(io)) !== undefined;
		} catch (error) {
			if (isAborted(signal)) {
				return undefined;
			}
			if (!isLookupFailure(error)) {
				return false;
			}
			report(ctx, error);
			return undefined;
		}
	};

	const forwardConfig = async (
		ctx: ExtensionContext,
		action: ConfigAction,
		agentDir: string,
		sessionSignal: AbortSignal,
		signal: AbortSignal,
	): Promise<boolean> => {
		if (isAborted(signal)) {
			return true;
		}
		let send: Awaited<ReturnType<typeof pocketMuxTarget>>;
		try {
			send = await pocketMuxTarget(io);
		} catch (error) {
			if (!isAborted(signal)) {
				const detail = isLookupFailure(error) ? error.message : POCKETMUX_LOOKUP_FAILED;
				notify(ctx, `TTS: setting saved locally, but ${detail}`, "error");
			}
			return true;
		}
		if (isAborted(signal)) {
			return true;
		}
		if (send === undefined) {
			return false;
		}
		await deliverConfig(ctx, send, action, agentDir, sessionSignal, signal);
		return true;
	};

	const forward = async (
		ctx: ExtensionContext,
		action: Exclude<PocketMuxAction, ConfigAction>,
		signal: AbortSignal,
	): Promise<boolean> => {
		if (isAborted(signal)) {
			return true;
		}
		const controlsPlayback = action.action === "play" || action.action === "stop";
		const request = controlsPlayback ? ++playback : playback;
		let send: Awaited<ReturnType<typeof pocketMuxTarget>>;
		try {
			send = await pocketMuxTarget(io);
		} catch (error) {
			if (isAborted(signal)) {
				return true;
			}
			throw error;
		}
		if (isAborted(signal) || (controlsPlayback && request !== playback)) {
			return true;
		}
		if (send === undefined) {
			return false;
		}
		const validationError = pocketMuxActionError(action);
		if (validationError !== undefined) {
			notify(ctx, validationError, "warning");
			return true;
		}
		if (action.action === "play") {
			session.reset();
			session.refresh(ctx);
		}
		try {
			await send(action);
			if (!isAborted(signal)) {
				notify(ctx, sentMessage(action));
			}
		} catch (error) {
			if (!isAborted(signal)) {
				reportPocketMuxSendError(ctx, action, error);
			}
		}
		return true;
	};

	const configFor = (ctx: ExtensionContext): TtsSettings => {
		const settings = readTtsConfig(resolveAgentDir(ctx));
		const { config, warning } = settings;
		if (warning !== undefined && warning !== lastWarning) {
			notify(ctx, warning, "warning");
		}
		lastWarning = warning;
		return { ...settings, config: { ...config, shortcut } };
	};

	const restore = (ctx: ExtensionContext): void => {
		playback++;
		picker?.abort();
		picker = undefined;
		session.reset();
		session.setAuto(ctx, restoreAuto(ctx));
	};
	pi.on("session_start", (_event, ctx) => {
		spoken.clear();
		abortPendingSettings();
		resetLifecycle();
		restore(ctx);
		configFor(ctx);
	});
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_shutdown", async (_event, ctx) => {
		playback++;
		picker?.abort();
		picker = undefined;
		abortPendingSettings();
		resetLifecycle();
		session.reset();
		session.auto = false;
		session.safeRefresh(ctx);
		await session.waitForShutdown();
	});
	pi.on("agent_end", async (event, ctx) => {
		if (!session.auto || !ctx.hasUI || isDelegatedSubagent(ctx)) {
			return;
		}
		const reply = lastReply(event.messages);
		if (reply === undefined || spoken.has(reply.signature)) {
			return;
		}
		// PocketMux owns auto-readout independently. Never forward a host auto-play.
		const request = ++playback;
		try {
			if ((await pocketMuxTarget(io)) !== undefined || request !== playback) {
				return;
			}
			if (session.start(ctx, configFor(ctx), reply.text)) {
				spoken.add(reply.signature);
			}
		} catch (error) {
			if (request === playback) {
				report(ctx, error);
			}
		}
	});

	const changeAuto = async (
		ctx: ExtensionContext,
		arg: string,
		sessionSignal: AbortSignal,
	): Promise<void> => {
		if (!["", "on", "off", "status"].includes(arg)) {
			notify(ctx, USAGE, "warning");
			return;
		}
		if (arg === "status") {
			const managed = await pocketMuxManaged(ctx, sessionSignal);
			if (sessionSignal.aborted || managed === undefined) {
				return;
			}
			if (managed) {
				notify(
					ctx,
					"TTS auto-readout: managed by PocketMux per workspace tab (not tracked on the Pi host)",
				);
				return;
			}
			notify(ctx, `TTS auto-readout: ${session.auto ? "on" : "off"}`);
			return;
		}
		const value = arg === "" ? "toggle" : arg === "on";
		if (
			(await forward(ctx, { action: "auto", enabled: value }, sessionSignal)) ||
			sessionSignal.aborted
		) {
			return;
		}
		const enabled = value === "toggle" ? !session.auto : value;
		playback++;
		pi.appendEntry(AUTO_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), enabled });
		session.setAuto(ctx, enabled);
		notify(ctx, `TTS auto-readout: ${session.auto ? "on" : "off"}`);
	};
	const resolveSettingInput = async (
		ctx: ExtensionContext,
		config: TtsConfig,
		key: "voice" | "speed",
		arg: string,
		sessionSignal: AbortSignal,
	): Promise<string | undefined> => {
		picker?.abort();
		picker = undefined;
		if (arg !== "") {
			return arg;
		}
		const currentPicker = new AbortController();
		picker = currentPicker;
		const pickerSignal = AbortSignal.any([sessionSignal, currentPicker.signal]);
		const current = key === "voice" ? config.voice : formatTtsRate(config.speed);
		let value: string | undefined;
		try {
			value = await settingValue(ctx, key, current, pickerSignal);
		} finally {
			if (picker === currentPicker) {
				picker = undefined;
			}
		}
		return isAborted(pickerSignal) ? undefined : value;
	};
	const setting = async (
		ctx: ExtensionContext,
		config: TtsConfig,
		key: "voice" | "speed",
		arg: string,
		sessionSignal: AbortSignal,
	): Promise<void> => {
		const value = await resolveSettingInput(ctx, config, key, arg, sessionSignal);
		if (value === undefined || isAborted(sessionSignal)) {
			return;
		}
		const patch = changeSetting(ctx, key, value);
		if (patch === undefined) {
			return;
		}
		// Supersede only in-flight updates for the same setting key so voice and speed coexist.
		pendingSettings.get(key)?.abort();
		const controller = new AbortController();
		pendingSettings.set(key, controller);
		const signal = AbortSignal.any([sessionSignal, controller.signal]);
		const agentDir = resolveAgentDir(ctx);
		try {
			await saveTtsConfig(patch, agentDir, signal);
			if (isAborted(signal)) {
				return;
			}
			const update = "voice" in patch ? patch : { rate: patch.speed };
			if (
				!(await forwardConfig(
					ctx,
					{ action: "config", ...update },
					agentDir,
					sessionSignal,
					signal,
				)) &&
				!isAborted(signal)
			) {
				notify(ctx, `TTS ${key}: ${"voice" in patch ? patch.voice : formatTtsRate(patch.speed)}`);
			}
		} catch (error) {
			if (isAborted(signal) && isAbortError(error)) {
				return;
			}
			throw error;
		} finally {
			if (pendingSettings.get(key) === controller) {
				pendingSettings.delete(key);
			}
		}
	};

	const play = async (
		ctx: ExtensionContext,
		settings: TtsSettings,
		sessionSignal: AbortSignal,
		index?: number,
	): Promise<void> => {
		if (
			(await forward(ctx, { action: "play", index: index ?? 1 }, sessionSignal)) ||
			sessionSignal.aborted
		) {
			return;
		}
		if (index === undefined) {
			session.toggle(ctx, settings);
		} else {
			session.start(ctx, settings, index);
		}
	};

	const run = async (
		args: string,
		ctx: ExtensionContext,
		sessionSignal: AbortSignal,
	): Promise<void> => {
		const settings = configFor(ctx);
		const input = args.trim();
		switch (input) {
			case "":
				return play(ctx, settings, sessionSignal);
			case "stop": {
				const status = session.stop(ctx);
				if (!(await forward(ctx, { action: "stop" }, sessionSignal)) && !sessionSignal.aborted) {
					notify(ctx, status);
				}
				return;
			}
			case "status": {
				const managed = await pocketMuxManaged(ctx, sessionSignal);
				if (!sessionSignal.aborted) {
					session.status(ctx, settings, managed === true);
				}
				return;
			}
			case "on":
			case "off":
				return changeAuto(ctx, input, sessionSignal);
			default:
				break;
		}
		const [name = "", ...words] = input.split(/\s+/);
		const arg = words.join(" ");
		if (name === "auto") {
			return changeAuto(ctx, arg, sessionSignal);
		}
		if (name === "voice" || name === "speed") {
			return setting(ctx, settings.config, name, arg, sessionSignal);
		}
		const index = name === "play" ? playIndex(arg) : undefined;
		if (index !== undefined) {
			await play(ctx, settings, sessionSignal, index);
		} else {
			notify(ctx, USAGE, "warning");
		}
	};
	const handler = async (args: string, ctx: ExtensionContext): Promise<void> => {
		const { signal } = lifecycle;
		try {
			await run(args, ctx, signal);
		} catch (error) {
			if (!signal.aborted) {
				report(ctx, error);
			}
		}
	};
	if (shortcut !== false) {
		pi.registerShortcut(shortcut, {
			description: "Speak the latest assistant message, or stop active host playback",
			handler: (ctx) => handler("", ctx),
		});
	}
	pi.registerCommand("tts", {
		description:
			"Speak assistant replies via Google TTS: play, stop, auto, voice, speed, or status",
		getArgumentCompletions: completions,
		handler,
	});
}
