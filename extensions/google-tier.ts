import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type BeforeProviderRequestEvent,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { completeCommandOptions, type FastModel, notify } from "./fast-mode-policy.ts";

type GoogleTier = "standard" | "flex" | "priority";
export const GOOGLE_TIER_STATE_PATH = join(getAgentDir(), "google-tier.json");
const STATUS_KEY = "google-tier";
const USAGE = "Usage: /google-tier [standard|flex|priority|status]";
const GOOGLE_TIER_OPTIONS: readonly AutocompleteItem[] = [
	{ value: "standard", label: "standard", description: "Request Standard tier (default pricing)" },
	{
		value: "flex",
		label: "flex",
		description: "Request Flex tier (half price, slower best-effort)",
	},
	{
		value: "priority",
		label: "priority",
		description: "Request Priority tier (premium pricing, may serve Standard)",
	},
	{ value: "status", label: "status", description: "Show current Google request tier" },
];

const isGoogleTier = (value: unknown): value is GoogleTier =>
	value === "standard" || value === "flex" || value === "priority";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const eligible = (model: FastModel): boolean =>
	model?.provider === "google" &&
	(model.api === "google-generative-ai" || model.api === "google-interactions");

const selectedTier = (): GoogleTier | undefined => {
	try {
		const state: unknown = JSON.parse(
			readFileSync(join(getAgentDir(), "google-tier.json"), "utf8"),
		);
		return isRecord(state) && isGoogleTier(state.tier) ? state.tier : undefined;
	} catch {
		return undefined;
	}
};

/** Apply the shared Google request tier to a provider payload when eligible. */
export function applyGoogleTierToPayload(
	payload: unknown,
	model: FastModel,
	ctx: ExtensionContext,
): Record<string, unknown> | undefined {
	if (!eligible(model) || isDelegatedSubagent(ctx) || !isRecord(payload)) {
		return undefined;
	}
	const { config } = payload;
	if (model?.api === "google-interactions") {
		const tier = selectedTier();
		return tier === undefined ? undefined : { ...payload, service_tier: tier };
	}
	if (config !== undefined && !isRecord(config)) {
		return undefined;
	}
	const tier = selectedTier();
	if (tier === undefined) {
		return undefined;
	}
	// Pi's Google hook receives SDK parameters; the SDK moves this onto the wire.
	return { ...payload, config: { ...config, serviceTier: tier } };
}

const requestTier = (
	event: BeforeProviderRequestEvent,
	ctx: ExtensionContext,
): Record<string, unknown> | undefined => applyGoogleTierToPayload(event.payload, ctx.model, ctx);

const updateFooter = (ctx: ExtensionContext, selected?: GoogleTier): void => {
	if (!ctx.hasUI) {
		return;
	}
	const tier = eligible(ctx.model) ? (selected ?? selectedTier()) : undefined;
	ctx.ui.setStatus(
		STATUS_KEY,
		tier === undefined || tier === "standard"
			? undefined
			: ctx.ui.theme.fg("accent", `Google ${tier}`),
	);
};

const reportTier = (ctx: ExtensionContext, tier: GoogleTier): void => {
	const inactive = eligible(ctx.model) ? "" : " (inactive on this model)";
	let notice = "";
	if (tier === "flex") {
		notice = " Slower, best-effort; no automatic upgrade to Standard.";
	} else if (tier === "priority") {
		notice = " Premium pricing; Google may return Standard.";
	}
	notify(ctx, `Google shared requests: ${tier}${inactive}.${notice}`);
};

/** Shared Google request policy, using Pi's stock payload hook and lifecycle. */
export function registerGoogleTier(pi: ExtensionAPI): () => void {
	let context: ExtensionContext | undefined;
	const refresh = (): void => {
		if (context !== undefined) {
			updateFooter(context);
		}
	};
	pi.registerCommand("google-tier", {
		description: "Select Google request tier: standard, flex (half price), or priority (premium)",
		getArgumentCompletions: (prefix) => completeCommandOptions(GOOGLE_TIER_OPTIONS, prefix),
		handler: async (args, ctx) => {
			context = ctx;
			const command = args.trim().toLowerCase();
			if (isGoogleTier(command)) {
				mkdirSync(dirname(GOOGLE_TIER_STATE_PATH), { recursive: true });
				writeFileSync(GOOGLE_TIER_STATE_PATH, `${JSON.stringify({ tier: command })}\n`);
			} else if (command !== "" && command !== "status") {
				notify(ctx, USAGE, "warning");
				return;
			}
			const tier = isGoogleTier(command) ? command : (selectedTier() ?? "standard");
			updateFooter(ctx, tier);
			reportTier(ctx, tier);
		},
	});
	pi.on("before_provider_request", requestTier);
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
		refresh();
	});
	pi.on("model_select", (_event, ctx) => {
		context = ctx;
		refresh();
	});
	pi.on("session_shutdown", () => {
		context = undefined;
	});
	return refresh;
}
