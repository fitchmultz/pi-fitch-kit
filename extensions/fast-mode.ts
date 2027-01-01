import type {
	BeforeProviderRequestEvent,
	ExtensionAPI,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
	ANTHROPIC_TOGGLE,
	OPENAI_TOGGLE,
	PRIORITY_TOGGLES,
	SESSION_MODE_ENTRY,
	TOGGLES,
	ULTRAFAST_UNAVAILABLE,
	completeCommandOptions,
	createStateWatcher,
	enabled,
	fastStream,
	notify,
	openAIModeFromPath,
	openAIStatus,
	writeEnabled,
	type OpenAIMode,
	type Toggle,
} from "./fast-mode-policy.ts";
import {
	ANTHROPIC_FAST_PROVIDERS,
	applyOpenAiOrXaiTierToPayload,
	ULTRAFAST_PROVIDERS,
	ultrafastEligible,
} from "./fast-mode-payload.ts";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { isAbortError } from "./errno.ts";
import { onProviderStream } from "./hook-options.ts";
import { FastModeSession, isCacheReplay } from "./fast-mode-session.ts";
import { googleTierStatePath, registerGoogleTier } from "./google-tier.ts";
import { withStateFileLock } from "./state-file.ts";

// /reload replaces the extension module but keeps the same session manager.
// Hand off only that manager's unresolved launch error to its next factory.
const RELOAD_ERRORS = Symbol.for("pi-fitch-kit.openai-reload-errors");
const isReloadErrorStore = (value: unknown): value is WeakMap<object, unknown> =>
	value instanceof WeakMap;
const reloadGlobals: typeof globalThis & {
	[RELOAD_ERRORS]?: unknown;
} = globalThis;
const existingReloadErrors = reloadGlobals[RELOAD_ERRORS];
const reloadErrors: WeakMap<object, unknown> = isReloadErrorStore(existingReloadErrors)
	? existingReloadErrors
	: new WeakMap<object, unknown>();
reloadGlobals[RELOAD_ERRORS] = reloadErrors;

/** The startup validation error implied by the --fast/--ultrafast flags, if any. */
const startupFlagError = (
	ctx: ExtensionContext,
	fast: boolean,
	ultrafast: boolean,
): string | undefined => {
	if (fast && ultrafast) {
		return "Use either --fast or --ultrafast, not both. Select /codex-fast on, off, or ultrafast to continue.";
	}
	if (ultrafast && !ultrafastEligible(ctx.model)) {
		return `${ULTRAFAST_UNAVAILABLE} Select a supported model and run /ultrafast on, or run /ultrafast off to continue.`;
	}
	return undefined;
};

/** Applies --fast/--ultrafast startup flags once, on the cold startup event. */
const applyStartupFlags = async (
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<string | undefined> => {
	const fast = pi.getFlag("fast") === true;
	const ultrafast = pi.getFlag("ultrafast") === true;
	const error = startupFlagError(ctx, fast, ultrafast);
	if (error !== undefined) {
		notify(ctx, error, "error");
		if (!ctx.hasUI) {
			process.exitCode = 1;
			ctx.shutdown();
		}
		return error;
	}
	if (fast || ultrafast) {
		const tier = ultrafast ? "ultrafast" : undefined;
		const path = OPENAI_TOGGLE.statePath(ctx);
		let lockedError: string | undefined;
		await withStateFileLock(
			path,
			() => {
				lockedError = startupFlagError(ctx, fast, ultrafast);
				if (lockedError !== undefined) {
					return;
				}
				writeEnabled(path, true, tier);
			},
			signal,
		);
		if (lockedError !== undefined) {
			notify(ctx, lockedError, "error");
			if (!ctx.hasUI) {
				process.exitCode = 1;
				ctx.shutdown();
			}
			return lockedError;
		}
	}
	return undefined;
};

const resolveStartupError = async (
	pi: ExtensionAPI,
	event: SessionStartEvent & { restoredFromWorkingSession?: true },
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; error: string | undefined }> => {
	// Fitch Pi restores the original flags on restart, even after a later /fast off.
	if (event.restoredFromWorkingSession === true) {
		return { aborted: false, error: undefined };
	}
	if (event.reason === "reload") {
		const stored = reloadErrors.get(ctx.sessionManager);
		return { aborted: false, error: typeof stored === "string" ? stored : undefined };
	}
	if (event.reason !== "startup") {
		return { aborted: false, error: undefined };
	}
	try {
		return { aborted: false, error: await applyStartupFlags(pi, ctx, signal) };
	} catch (caught) {
		if (signal.aborted && isAbortError(caught)) {
			return { aborted: true };
		}
		throw caught;
	}
};

/** Startup gate: resolve flags, surface validation, and notify ultrafast status. */
const handleSessionStart = async (
	pi: ExtensionAPI,
	session: FastModeSession,
	event: SessionStartEvent & { restoredFromWorkingSession?: true },
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<void> => {
	const coldStartup = event.reason === "startup" && event.restoredFromWorkingSession !== true;
	const resolved = await resolveStartupError(pi, event, ctx, signal);
	if (resolved.aborted || signal.aborted) {
		return;
	}
	const { error } = resolved;
	reloadErrors.delete(ctx.sessionManager);
	session.adoptSession(ctx, error);
	const policy = session.policy(ctx);
	if (
		error === undefined &&
		(policy.local === "ultrafast" ||
			(!policy.delegated &&
				(policy.shared === "ultrafast" ||
					(coldStartup && pi.getFlag("fast") === true && policy.shared === "priority"))))
	) {
		notify(ctx, openAIStatus(ctx, policy));
	}
	session.updateFooter(ctx, policy);
};

/** Applies service_tier to a priority-eligible provider request payload. */
const applyPriorityTier = (
	event: BeforeProviderRequestEvent,
	ctx: ExtensionContext,
	session: FastModeSession,
): unknown => {
	const toggle = PRIORITY_TOGGLES.find((candidate) => candidate.eligible(ctx.model));
	if (toggle === undefined || isCacheReplay(event, event.payload, ctx)) {
		return undefined;
	}
	const payload = event.payload;
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
		return undefined;
	}
	if (toggle === OPENAI_TOGGLE) {
		return session.applyTier(payload, ctx);
	}
	if (isDelegatedSubagent(ctx)) {
		return undefined;
	}
	if (!enabled(toggle.statePath(ctx))) {
		return undefined;
	}
	return applyOpenAiOrXaiTierToPayload(payload, ctx.model, "priority");
};

/** One registered toggle command, with its parsed request shape. */
type ToggleRequest = {
	name: string;
	toggle: Toggle;
	/** An empty argument means "toggle" for the legacy alias form. */
	emptyMeansToggle: boolean;
};

const TOGGLE_COMMANDS = new Set(["", "status", "on", "off", "toggle"]);
const TOGGLE_VERBS = new Set(["on", "off", "toggle", "ultrafast"]);

const ANTHROPIC_TOGGLE_OPTIONS: readonly AutocompleteItem[] = [
	{ value: "on", label: "on", description: "Enable Anthropic Opus fast mode (2x token price)" },
	{ value: "off", label: "off", description: "Disable Anthropic Opus fast mode" },
	{ value: "toggle", label: "toggle", description: "Toggle Anthropic Opus fast mode" },
	{ value: "status", label: "status", description: "Show current Anthropic fast mode status" },
];

const OPENAI_TOGGLE_OPTIONS: readonly AutocompleteItem[] = [
	{ value: "on", label: "on", description: "Enable shared OpenAI priority/fast requests" },
	{ value: "off", label: "off", description: "Disable shared OpenAI priority and Ultrafast" },
	{ value: "toggle", label: "toggle", description: "Toggle shared OpenAI priority/fast requests" },
	{ value: "status", label: "status", description: "Show shared and effective OpenAI tier status" },
	{
		value: "ultrafast",
		label: "ultrafast",
		description: "Enable shared OpenAI Ultrafast (up to 6x API/credit price)",
	},
];

const XAI_TOGGLE_OPTIONS: readonly AutocompleteItem[] = [
	{ value: "on", label: "on", description: "Enable xAI priority/fast mode" },
	{ value: "off", label: "off", description: "Disable xAI priority/fast mode" },
	{ value: "toggle", label: "toggle", description: "Toggle xAI priority/fast mode" },
	{ value: "status", label: "status", description: "Show current xAI fast mode status" },
];

const toggleOptions = (toggle: Toggle): readonly AutocompleteItem[] => {
	if (toggle === OPENAI_TOGGLE) {
		return OPENAI_TOGGLE_OPTIONS;
	}
	if (toggle === ANTHROPIC_TOGGLE) {
		return ANTHROPIC_TOGGLE_OPTIONS;
	}
	return XAI_TOGGLE_OPTIONS;
};

const parseToggleCommand = (
	args: string,
	request: ToggleRequest,
): { command: string } | { usage: string } => {
	const input = args.trim().toLowerCase();
	const command = request.emptyMeansToggle && input === "" ? "toggle" : input;
	const openai = request.toggle === OPENAI_TOGGLE;
	const known = TOGGLE_COMMANDS.has(command) || (openai && command === "ultrafast");
	if (!known) {
		return { usage: `Usage: /${request.name} [on|off|toggle|status${openai ? "|ultrafast" : ""}]` };
	}
	return { command };
};

function simpleToggle(command: string, statePath: string): boolean {
	if (!TOGGLE_VERBS.has(command)) {
		return enabled(statePath);
	}
	const on = command === "toggle" ? !enabled(statePath) : command !== "off";
	writeEnabled(statePath, on);
	return on;
}
function nextOpenAIMode(command: string, previous: OpenAIMode): OpenAIMode {
	if (command === "ultrafast") {
		return "ultrafast";
	}
	return command === "off" || (command === "toggle" && previous !== "off") ? "off" : "priority";
}
function applyOpenAICommand(
	command: string,
	session: FastModeSession,
	ctx: ExtensionContext,
	statePath: string,
): void {
	if (command === "ultrafast" && !ultrafastEligible(ctx.model)) {
		notify(ctx, ULTRAFAST_UNAVAILABLE, "warning");
		return;
	}
	const changing = TOGGLE_VERBS.has(command);
	const previous = openAIModeFromPath(statePath);
	const mode = changing ? nextOpenAIMode(command, previous) : previous;
	if (changing) {
		writeSharedMode(statePath, mode);
		session.clearModeErrors(ctx);
	}
	const policy = session.policy(ctx, mode);
	session.updateFooter(ctx, policy);
	if (!changing || mode === "ultrafast" || policy.local !== undefined) {
		notify(ctx, openAIStatus(ctx, policy));
		return;
	}
	const label = previous === "ultrafast" && mode === "off" ? "ultrafast" : "priority";
	const inactive =
		mode !== "off" && !OPENAI_TOGGLE.eligible(ctx.model) ? " (inactive on this model)" : "";
	notify(ctx, `OpenAI ${label} requests ${mode !== "off" ? "ON" : "OFF"}${inactive}`);
}

function applyToggleCommand(
	ctx: ExtensionContext,
	session: FastModeSession,
	toggle: Toggle,
	command: string,
	statePath: string,
): void {
	if (toggle === OPENAI_TOGGLE) {
		applyOpenAICommand(command, session, ctx, statePath);
		return;
	}
	const on = simpleToggle(command, statePath);
	session.updateFooter(ctx, undefined, { toggle, on });
	const inactive = on && !toggle.eligible(ctx.model) ? " (inactive on this model)" : "";
	notify(ctx, `${toggle.label} fast mode ${on ? "ON" : "OFF"}${inactive}`, "info");
}

const runToggleCommand = async (
	args: string,
	ctx: ExtensionContext,
	session: FastModeSession,
	request: ToggleRequest,
	signal: AbortSignal,
): Promise<void> => {
	const parsed = parseToggleCommand(args, request);
	if ("usage" in parsed) {
		notify(ctx, parsed.usage, "warning");
		return;
	}
	const { command } = parsed;
	const { toggle } = request;
	if (toggle === OPENAI_TOGGLE && command === "ultrafast" && !ultrafastEligible(ctx.model)) {
		notify(ctx, ULTRAFAST_UNAVAILABLE, "warning");
		return;
	}
	const statePath = toggle.statePath(ctx);
	if (TOGGLE_VERBS.has(command)) {
		try {
			await withStateFileLock(
				statePath,
				() => {
					applyToggleCommand(ctx, session, toggle, command, statePath);
				},
				signal,
			);
		} catch (error) {
			if (signal.aborted && isAbortError(error)) {
				return;
			}
			throw error;
		}
	} else {
		applyToggleCommand(ctx, session, toggle, command, statePath);
	}
};

const ULTRAFAST_VERBS = new Set(["on", "off", "toggle", "status", "reset"]);

const ULTRAFAST_FIRST_OPTIONS: readonly AutocompleteItem[] = [
	{
		value: "on",
		label: "on",
		description: "Enable shared OpenAI Ultrafast (up to 6x API/credit price)",
	},
	{ value: "off", label: "off", description: "Disable shared OpenAI priority and Ultrafast" },
	{ value: "toggle", label: "toggle", description: "Toggle shared OpenAI Ultrafast" },
	{
		value: "status",
		label: "status",
		description: "Show shared, session, effective, and last-reply status",
	},
	{
		value: "reset --session",
		label: "reset --session",
		description: "Clear this session's override and follow shared mode",
	},
	{
		value: "--session",
		label: "--session",
		description: "Apply to this session only (toggle if used alone)",
	},
];

const ULTRAFAST_SESSION_VERBS: readonly AutocompleteItem[] = [
	{ value: "--session on", label: "on", description: "Enable OpenAI Ultrafast for this session" },
	{
		value: "--session off",
		label: "off",
		description: "Disable kit OpenAI tiers for this session",
	},
	{
		value: "--session toggle",
		label: "toggle",
		description: "Toggle OpenAI Ultrafast for this session",
	},
	{
		value: "--session status",
		label: "status",
		description: "Show shared, session, effective, and last-reply status",
	},
	{
		value: "--session reset",
		label: "reset",
		description: "Clear this session's override and follow shared mode",
	},
];

const completeUltrafastArgs = (prefix: string): AutocompleteItem[] | null => {
	const parts = prefix.trimStart().split(/\s+/);
	if (parts.length > 2) {
		return null;
	}
	const [first = "", second] = parts;
	if (second === undefined) {
		return completeCommandOptions(ULTRAFAST_FIRST_OPTIONS, first);
	}
	const firstLower = first.toLowerCase();
	if (firstLower === "--session") {
		return completeCommandOptions(ULTRAFAST_SESSION_VERBS, second);
	}
	if (!ULTRAFAST_VERBS.has(firstLower)) {
		return null;
	}
	return completeCommandOptions(
		[
			{
				value: `${firstLower} --session`,
				label: "--session",
				description:
					firstLower === "reset"
						? "Clear this session's override and follow shared mode"
						: "Apply to this session only",
			},
		],
		second,
	);
};

const parseUltrafastArgs = (
	args: string,
): { local: boolean; command: string } | { usage: string } => {
	const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const local = tokens.includes("--session");
	const verbs = tokens.filter((token) => token !== "--session");
	const command = verbs[0] ?? "toggle";
	const sessionFlags = tokens.filter((token) => token === "--session").length;
	if (
		verbs.length > 1 ||
		!ULTRAFAST_VERBS.has(command) ||
		(command === "reset" && !local) ||
		sessionFlags > 1
	) {
		return {
			usage: "Usage: /ultrafast [on|off|toggle|status] [--session], or /ultrafast reset --session",
		};
	}
	return { local, command };
};

const nextUltrafastTier = (command: string, current: OpenAIMode): "ultrafast" | "off" | null => {
	if (command === "reset") {
		return null;
	}
	if (command === "off") {
		return "off";
	}
	if (command === "toggle" && current === "ultrafast") {
		return "off";
	}
	return "ultrafast";
};

function writeSharedMode(statePath: string, mode: OpenAIMode): void {
	writeEnabled(statePath, mode !== "off", mode === "ultrafast" ? mode : undefined);
}
function applyUltrafastCommand(
	ctx: ExtensionContext,
	session: FastModeSession,
	pi: ExtensionAPI,
	{ local, command }: { local: boolean; command: string },
	statePath: string,
): void {
	let policy = session.policy(ctx, local ? undefined : openAIModeFromPath(statePath));
	if (command !== "status") {
		const current = local ? policy.mode : policy.shared;
		const next = nextUltrafastTier(command, current);
		if (next === "ultrafast" && !ultrafastEligible(ctx.model)) {
			notify(ctx, ULTRAFAST_UNAVAILABLE, "warning");
			return;
		}
		let shared: OpenAIMode;
		if (local || next === null) {
			pi.appendEntry(SESSION_MODE_ENTRY, {
				sessionId: ctx.sessionManager.getSessionId(),
				mode: next,
			});
			session.setLocalMode(next ?? undefined);
			shared = policy.shared;
		} else {
			writeSharedMode(statePath, next);
			shared = next;
		}
		session.clearModeErrors(ctx);
		policy = session.policy(ctx, shared);
	}
	session.updateFooter(ctx, policy);
	const reply = command === "status" ? session.replyStatus(ctx, policy) : "";
	notify(ctx, openAIStatus(ctx, policy, reply));
}

const runUltrafastCommand = async (
	args: string,
	ctx: ExtensionContext,
	session: FastModeSession,
	pi: ExtensionAPI,
	signal: AbortSignal,
): Promise<void> => {
	const parsed = parseUltrafastArgs(args);
	if ("usage" in parsed) {
		notify(ctx, parsed.usage, "warning");
		return;
	}
	const statePath = OPENAI_TOGGLE.statePath(ctx);
	if (!parsed.local && parsed.command !== "status") {
		if (
			!ultrafastEligible(ctx.model) &&
			(parsed.command === "on" ||
				(parsed.command === "toggle" && openAIModeFromPath(statePath) !== "ultrafast"))
		) {
			notify(ctx, ULTRAFAST_UNAVAILABLE, "warning");
			return;
		}
		try {
			await withStateFileLock(
				statePath,
				() => {
					applyUltrafastCommand(ctx, session, pi, parsed, statePath);
				},
				signal,
			);
		} catch (error) {
			if (signal.aborted && isAbortError(error)) {
				return;
			}
			throw error;
		}
	} else {
		applyUltrafastCommand(ctx, session, pi, parsed, statePath);
	}
};

function fastMode(pi: ExtensionAPI): void {
	const session = new FastModeSession((type, data) => pi.appendEntry(type, data));
	let sessionController = new AbortController();
	const resetSession = (): void => {
		sessionController.abort();
		sessionController = new AbortController();
	};

	pi.registerFlag("fast", {
		description: "Start with shared OpenAI priority/fast mode enabled (persists across sessions)",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("ultrafast", {
		description:
			"Start with shared Ultrafast requests on supported OpenAI or ChatGPT rotation models (up to 6x API/credit price; persists across sessions; cannot combine with --fast)",
		type: "boolean",
		default: false,
	});
	pi.on("input", (event, ctx) => {
		const error = session.startupError;
		if (
			error === undefined ||
			event.source === "extension" ||
			(ctx.hasUI && !OPENAI_TOGGLE.eligible(ctx.model))
		) {
			return;
		}
		notify(ctx, error, "error");
		return { action: "handled" };
	});

	// Anthropic fast mode: the override receives auth-resolved options (credential
	// headers, gateway env) and reproduces pi-ai's own dispatch for
	// anthropic-messages models, including the gateway endpoint-placeholder
	// resolution its wrapper would have done, so off-state behavior is
	// base-equivalent.
	for (const provider of ANTHROPIC_FAST_PROVIDERS) {
		pi.registerProvider(provider, {
			api: "anthropic-messages",
			streamSimple: (model, context, options) =>
				fastStream(model, context, options, session.requestContext),
		});
	}

	// service_tier is OpenAI/xAI priority; gate by provider so other
	// OpenAI-compatible endpoints never receive it.
	pi.on("before_provider_request", (event, ctx) => {
		stateWatcher.sync(ctx);
		return applyPriorityTier(event, ctx, session);
	});
	onProviderStream(pi, ULTRAFAST_PROVIDERS, (event, ctx) => session.observeReply(event, ctx));
	pi.on("message_end", (event, ctx) => session.observeMessage(event, ctx));
	pi.on("agent_end", () => session.endRun());

	const refreshListeners: Array<(ctx?: ExtensionContext) => void> = [
		(ctx) => session.refreshFooter(ctx),
	];
	const stateWatcher = createStateWatcher(
		(ctx) => [...TOGGLES.map((toggle) => toggle.statePath(ctx)), googleTierStatePath(ctx)],
		(ctx) => {
			for (const refresh of refreshListeners) {
				refresh(ctx);
			}
		},
	);

	// The state files are shared by every session, so watch them rather than
	// only redrawing after local toggles.
	pi.on("session_start", (event, ctx) => {
		resetSession();
		stateWatcher.start(ctx.hasUI, ctx);
		return handleSessionStart(pi, session, event, ctx, sessionController.signal);
	});
	pi.on("session_shutdown", (event, ctx) => {
		resetSession();
		if (event.reason === "reload" && session.startupError !== undefined) {
			reloadErrors.set(ctx.sessionManager, session.startupError);
		}
		stateWatcher.stop();
		session.release();
	});
	pi.on("session_tree", (_event, ctx) => {
		stateWatcher.sync(ctx);
		session.adoptBranch(ctx);
		session.updateFooter(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		stateWatcher.sync(ctx);
		session.updateFooter(ctx);
	});

	const registerToggleCommand = (name: string, toggle: Toggle, emptyMeansToggle = false): void => {
		const options = toggleOptions(toggle);
		pi.registerCommand(name, {
			description: emptyMeansToggle
				? `Alias for /${toggle.name} (toggles priority with no arguments; /${toggle.name} reports status)`
				: toggle.description,
			getArgumentCompletions: (prefix) => completeCommandOptions(options, prefix),
			handler: (args, ctx) => {
				stateWatcher.sync(ctx);
				return runToggleCommand(
					args,
					ctx,
					session,
					{ name, toggle, emptyMeansToggle },
					sessionController.signal,
				);
			},
		});
	};
	for (const toggle of TOGGLES) {
		registerToggleCommand(toggle.name, toggle);
	}
	registerToggleCommand("fast", OPENAI_TOGGLE, true);
	pi.registerCommand("ultrafast", {
		description:
			"Toggle OpenAI Ultrafast globally, or use --session for a session-only override (up to 6x API/credit price)",
		getArgumentCompletions: completeUltrafastArgs,
		handler: (args, ctx) => {
			stateWatcher.sync(ctx);
			return runUltrafastCommand(args, ctx, session, pi, sessionController.signal);
		},
	});
	refreshListeners.push(registerGoogleTier(pi, stateWatcher.sync));
}

export default Object.assign(fastMode, { supportsLiveSteering: true as const });
