import { join } from "node:path";
import type {
	BeforeProviderRequestEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "./host.ts";
import {
	applyGoogleTierToPayload,
	type GoogleTier,
	googleEligible,
	isGoogleTier,
} from "./fast-mode-payload.ts";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import {
	completeCommandOptions,
	invalidateToggleState,
	notify,
	readToggleState,
} from "./fast-mode-policy.ts";
import { writeStateFileAtomic } from "./state-file.ts";

export const googleTierStatePath = (ctx?: ExtensionContext): string =>
	join(resolveAgentDir(ctx), "google-tier.json");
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

const selectedTier = (ctx: ExtensionContext): GoogleTier | undefined => {
	const state = readToggleState(googleTierStatePath(ctx));
	return typeof state === "object" && state !== null && "tier" in state && isGoogleTier(state.tier)
		? state.tier
		: undefined;
};

function requestTier({ payload }: BeforeProviderRequestEvent, ctx: ExtensionContext): unknown {
	const { model } = ctx;
	if (!googleEligible(model) || isDelegatedSubagent(ctx)) {
		return undefined;
	}
	const result = applyGoogleTierToPayload(payload, model, selectedTier(ctx));
	return result === payload ? undefined : result;
}

const updateFooter = (ctx: ExtensionContext, selected?: GoogleTier): void => {
	if (!ctx.hasUI) {
		return;
	}
	const tier = googleEligible(ctx.model) ? (selected ?? selectedTier(ctx)) : undefined;
	ctx.ui.setStatus(
		STATUS_KEY,
		tier === undefined || tier === "standard"
			? undefined
			: ctx.ui.theme.fg("accent", `Google ${tier}`),
	);
};

const reportTier = (ctx: ExtensionContext, tier: GoogleTier): void => {
	const inactive = googleEligible(ctx.model) ? "" : " (inactive on this model)";
	let notice = "";
	if (tier === "flex") {
		notice = " Slower, best-effort; no automatic upgrade to Standard.";
	} else if (tier === "priority") {
		notice = " Premium pricing; Google may return Standard.";
	}
	notify(ctx, `Google shared requests: ${tier}${inactive}.${notice}`);
};

/** Shared Google request policy, using Pi's stock payload hook and lifecycle. */
export function registerGoogleTier(
	pi: ExtensionAPI,
	onStateAccess?: (ctx: ExtensionContext) => void,
): (ctx?: ExtensionContext) => void {
	let context: ExtensionContext | undefined;
	const refresh = (ctx = context): void => {
		context = ctx;
		if (context !== undefined) {
			updateFooter(context);
		}
	};
	pi.registerCommand("google-tier", {
		description: "Select Google request tier: standard, flex (half price), or priority (premium)",
		getArgumentCompletions: (prefix) => completeCommandOptions(GOOGLE_TIER_OPTIONS, prefix),
		handler: async (args, ctx) => {
			context = ctx;
			onStateAccess?.(ctx);
			const command = args.trim().toLowerCase();
			if (isGoogleTier(command)) {
				const statePath = googleTierStatePath(ctx);
				writeStateFileAtomic(statePath, `${JSON.stringify({ tier: command })}\n`);
				invalidateToggleState(statePath);
			} else if (command !== "" && command !== "status") {
				notify(ctx, USAGE, "warning");
				return;
			}
			const tier = isGoogleTier(command) ? command : (selectedTier(ctx) ?? "standard");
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
