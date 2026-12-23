import type {
	AgentEndEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { getDeferredBranch } from "./session-entries.ts";
import { isRecord } from "./stash-state.ts";
import type { Phase, Readout } from "./tts-speech.ts";
import {
	formatSpeed,
	normalizeVoiceName,
	parseSpeedValue,
	PREBUILT_TTS_VOICES,
	readTtsConfig,
	saveTtsConfig,
	SPEED_PRESETS,
	type TtsConfig,
	type TtsSettings,
} from "./tts-config.ts";

const AUTO_ENTRY = "fitch-kit-tts-auto";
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
		options = SPEED_PRESETS.map((rate) => `speed ${formatSpeed(rate)}`);
	}
	const matches = options.filter((value) => value.toLowerCase().startsWith(query));
	return matches.length === 0 ? null : matches.map((value) => ({ value, label: value }));
}

function restoreAuto(ctx: ExtensionContext): boolean {
	const sessionId = ctx.sessionManager.getSessionId();
	for (const entry of getDeferredBranch(ctx.sessionManager).toReversed()) {
		if (entry.type !== "custom" || entry.customType !== AUTO_ENTRY) {
			continue;
		}
		const { data } = entry;
		if (isRecord(data) && data.sessionId === sessionId && typeof data.enabled === "boolean") {
			return data.enabled;
		}
	}
	return false;
}

function lastReply(event: AgentEndEvent): { signature: string; text: string } | undefined {
	for (const message of event.messages.toReversed()) {
		if (message.role !== "assistant") {
			continue;
		}
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			return undefined;
		}
		if (message.stopReason === "pending" || message.stopReason === "deferred") {
			continue;
		}
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("")
			.trim();
		if (text !== "") {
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
		const { collectCopyableMessages } = await import("./copy-message-content.ts");
		signal.throwIfAborted();
		markdown = collectCopyableMessages(ctx)
			.filter((item) => item.role === "assistant")
			.at(-source)?.text;
	} else {
		markdown = source;
	}
	const chunks = speech.splitSpeechChunks(speech.prepareSpeechText(markdown ?? ""));
	const first = chunks.shift();
	if (first === undefined) {
		notify(ctx, "TTS: no assistant message to speak", "warning");
		return;
	}
	await speech.playSpeech(first, chunks, readout);
}

class ReadoutSession {
	auto = false;
	private generation = 0;
	private controller: AbortController | undefined;
	private state: Phase | "idle" = "idle";

	status(ctx: ExtensionContext, { config, blockedReason }: TtsSettings): void {
		const blocked = blockedReason === undefined ? "" : ` · readout blocked: ${blockedReason}`;
		notify(
			ctx,
			`TTS: ${this.state} · voice: ${config.voice} · speed: ${formatSpeed(config.speed)} · model: ${config.model} · auto-readout: ${this.auto ? "on" : "off"} · shortcut: ${config.shortcut === false ? "disabled" : config.shortcut}${blocked}`,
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

	reset(): void {
		this.generation++;
		this.controller?.abort();
		this.controller = undefined;
		this.state = "idle";
	}

	stop(ctx: ExtensionContext): void {
		const active = this.controller !== undefined;
		this.reset();
		this.refresh(ctx);
		notify(ctx, active ? "TTS: stopped" : "TTS: idle");
	}

	toggle(ctx: ExtensionContext, settings: TtsSettings): void {
		if (this.controller === undefined) {
			this.start(ctx, settings, 1);
		} else {
			this.stop(ctx);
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
			this.state = state;
			this.refresh(ctx);
		};
		phase("synthesizing");
		void speak(source, { ctx, config, signal, phase })
			.catch((error: unknown) => {
				if (!signal.aborted) {
					report(ctx, error);
				}
			})
			.finally(() => {
				if (this.generation === generation) {
					this.reset();
					this.refresh(ctx);
				}
			});
		return true;
	}
}

function playIndex(arg: string): number | undefined {
	const index = arg === "" ? 1 : Number(arg);
	return /^\d*$/.test(arg) && index > 0 && Number.isSafeInteger(index) ? index : undefined;
}

function changeAuto(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	session: ReadoutSession,
	arg: string,
): void {
	if (!["", "on", "off", "status"].includes(arg)) {
		notify(ctx, USAGE, "warning");
		return;
	}
	if (arg !== "status") {
		const enabled = arg === "" ? !session.auto : arg === "on";
		pi.appendEntry(AUTO_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), enabled });
		session.setAuto(ctx, enabled);
	}
	notify(ctx, `TTS auto-readout: ${session.auto ? "on" : "off"}`);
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
): Partial<TtsConfig> | undefined {
	if (key === "voice") {
		return { voice: normalizeVoiceName(arg) };
	}
	const speed = parseSpeedValue(arg);
	if (speed !== undefined) {
		return { speed };
	}
	notify(ctx, USAGE, "warning");
	return undefined;
}

export default function tts(pi: ExtensionAPI): void {
	const { shortcut } = readTtsConfig().config;
	let lastWarning: string | undefined;
	const session = new ReadoutSession();
	const spoken = new Set<string>();
	let picker: AbortController | undefined;

	const configFor = (ctx: ExtensionContext): TtsSettings => {
		const settings = readTtsConfig();
		const { config, warning } = settings;
		if (warning !== undefined && warning !== lastWarning) {
			notify(ctx, warning, "warning");
		}
		lastWarning = warning;
		return { ...settings, config: { ...config, shortcut } };
	};

	const restore = (ctx: ExtensionContext): void => {
		picker?.abort();
		session.reset();
		session.setAuto(ctx, restoreAuto(ctx));
	};
	pi.on("session_start", (_event, ctx) => {
		spoken.clear();
		restore(ctx);
		configFor(ctx);
	});
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_shutdown", (_event, ctx) => {
		picker?.abort();
		session.reset();
		session.setAuto(ctx, false);
	});
	pi.on("agent_end", (event, ctx) => {
		if (!session.auto || !ctx.hasUI || isDelegatedSubagent(ctx)) {
			return;
		}
		const reply = lastReply(event);
		if (reply === undefined || spoken.has(reply.signature)) {
			return;
		}
		if (session.start(ctx, configFor(ctx), reply.text)) {
			spoken.add(reply.signature);
		}
	});

	if (shortcut !== false) {
		pi.registerShortcut(shortcut, {
			description: "Speak the latest assistant message, or stop active TTS playback",
			handler: (ctx) => session.toggle(ctx, configFor(ctx)),
		});
	}
	const setting = async (
		ctx: ExtensionContext,
		config: TtsConfig,
		key: "voice" | "speed",
		arg: string,
	): Promise<void> => {
		picker?.abort();
		picker = new AbortController();
		const { signal } = picker;
		const current = key === "voice" ? config.voice : formatSpeed(config.speed);
		const value = arg === "" ? await settingValue(ctx, key, current, signal) : arg;
		if (signal.aborted || value === undefined) {
			return;
		}
		const patch = changeSetting(ctx, key, value);
		if (patch === undefined) {
			return;
		}
		saveTtsConfig(patch);
		const updated = { ...config, ...patch };
		notify(ctx, `TTS ${key}: ${key === "voice" ? updated.voice : formatSpeed(updated.speed)}`);
	};

	const run = async (args: string, ctx: ExtensionContext): Promise<void> => {
		const settings = configFor(ctx);
		const input = args.trim();
		switch (input) {
			case "":
				session.toggle(ctx, settings);
				return;
			case "stop":
				session.stop(ctx);
				return;
			case "status":
				session.status(ctx, settings);
				return;
			case "on":
			case "off":
				changeAuto(pi, ctx, session, input);
				return;
			default:
				break;
		}
		const [name = "", ...words] = input.split(/\s+/);
		const arg = words.join(" ");
		if (name === "auto") {
			changeAuto(pi, ctx, session, arg);
			return;
		}
		if (name === "voice" || name === "speed") {
			return setting(ctx, settings.config, name, arg);
		}
		const index = name === "play" ? playIndex(arg) : undefined;
		if (index !== undefined) {
			session.start(ctx, settings, index);
		} else {
			notify(ctx, USAGE, "warning");
		}
	};
	pi.registerCommand("tts", {
		description:
			"Speak assistant replies via Google TTS: play, stop, auto, voice, speed, or status",
		getArgumentCompletions: completions,
		handler: async (args, ctx) => {
			try {
				await run(args, ctx);
			} catch (error) {
				report(ctx, error);
			}
		},
	});
}
