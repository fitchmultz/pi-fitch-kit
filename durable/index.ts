import { type CalculatorOptions, type CalculatorTool, createCalculatorTool } from "./calculator.ts";
import {
	createBacktickGuardHook,
	createSearchGuardHook,
	createTmuxGuardBeforeToolHook,
	createTmuxGuardToolWrap,
} from "./guards.ts";
import { type AnthropicImageGuardOptions, createAnthropicImageGuardHook } from "./image-guard.ts";
import {
	type LocalDateOptions,
	type LocalDateSection,
	type PromptInput,
	createLocalDateSection,
} from "./local-date.ts";
import { type FastModeOptions, createFastModePayloadHook } from "./payload.ts";
import {
	type GeminiCacheTelemetryHook,
	type GeminiCacheTelemetryOptions,
	createGeminiCacheTelemetryHooks,
} from "./telemetry.ts";
import type { BeforeToolHook, PayloadHook, ToolWrap } from "./types.ts";

export * from "./calculator.ts";
export * from "./guards.ts";
export * from "./image-guard.ts";
export * from "./local-date.ts";
export * from "./payload.ts";
export * from "./telemetry.ts";
export type * from "./types.ts";

export type FitchKitDurableOptions<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly name?: string;
	readonly calculator?: boolean | CalculatorOptions;
	readonly backtickGuard?: boolean;
	readonly searchGuard?: boolean;
	readonly tmuxGuard?: boolean;
	readonly fastMode?: FastModeOptions;
	readonly anthropicImageGuard?: true | AnthropicImageGuardOptions;
	readonly localDate?: LocalDateOptions<Input, C>;
	readonly geminiCacheTelemetry?: GeminiCacheTelemetryOptions;
};

type KitHook = BeforeToolHook | PayloadHook | GeminiCacheTelemetryHook;

function generationHooks({
	fastMode,
	anthropicImageGuard,
	geminiCacheTelemetry,
}: Pick<
	FitchKitDurableOptions,
	"fastMode" | "anthropicImageGuard" | "geminiCacheTelemetry"
>): KitHook[] {
	const hooks: KitHook[] = [];
	if (
		typeof fastMode === "function" ||
		fastMode?.anthropicFast === true ||
		fastMode?.openaiTier !== undefined ||
		fastMode?.xaiTier !== undefined ||
		fastMode?.googleTier !== undefined
	) {
		hooks.push(createFastModePayloadHook(fastMode));
	}
	if (anthropicImageGuard !== undefined) {
		hooks.push(
			createAnthropicImageGuardHook(anthropicImageGuard === true ? {} : anthropicImageGuard),
		);
	}
	if (geminiCacheTelemetry !== undefined) {
		hooks.push(createGeminiCacheTelemetryHooks(geminiCacheTelemetry));
	}
	return hooks;
}

export type FitchKitDurableExtension<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly name: string;
	readonly tools?: readonly CalculatorTool[];
	readonly sections?: readonly LocalDateSection<Input, C>[];
	readonly hooks?: readonly KitHook[];
	readonly wraps?: readonly ToolWrap[];
};

export function createFitchKitDurableExtension<
	Input extends PromptInput = PromptInput,
	C = unknown,
>(options: FitchKitDurableOptions<Input, C> = {}): FitchKitDurableExtension<Input, C> {
	const {
		name = "fitch-kit",
		calculator = true,
		backtickGuard = true,
		searchGuard = true,
		tmuxGuard = true,
		localDate,
	} = options;
	const hooks: KitHook[] = [];
	if (backtickGuard) {
		hooks.push(createBacktickGuardHook());
	}
	if (tmuxGuard) {
		hooks.push(createTmuxGuardBeforeToolHook());
	}
	if (searchGuard) {
		hooks.push(createSearchGuardHook());
	}
	hooks.push(...generationHooks(options));
	return {
		name,
		...(calculator === false
			? {}
			: { tools: [createCalculatorTool(calculator === true ? {} : calculator)] }),
		...(hooks.length === 0 ? {} : { hooks }),
		...(tmuxGuard
			? {
					wraps: [
						createTmuxGuardToolWrap(backtickGuard),
						createTmuxGuardToolWrap(backtickGuard, "background_command"),
					],
				}
			: {}),
		...(localDate === undefined ? {} : { sections: [createLocalDateSection(localDate)] }),
	};
}
