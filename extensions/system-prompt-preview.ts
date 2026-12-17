import * as codingAgent from "@earendil-works/pi-coding-agent";
import type { BuildSystemPromptOptions, ExtensionContext } from "@earendil-works/pi-coding-agent";

const isPromptBuilder = (value: unknown): value is (options: BuildSystemPromptOptions) => string =>
	typeof value === "function";
const hostBuilder: unknown = Reflect.get(codingAgent, "buildSystemPrompt");
export const buildSystemPrompt = isPromptBuilder(hostBuilder) ? hostBuilder : undefined;

export function effectiveOptions(ctx: object): BuildSystemPromptOptions | undefined {
	const get: unknown = Reflect.get(ctx, "getEffectiveSystemPromptOptions");
	if (typeof get !== "function") {
		return undefined;
	}
	const options: unknown = Reflect.apply(get, ctx, []);
	return typeof options === "object" &&
		options !== null &&
		"cwd" in options &&
		typeof options.cwd === "string"
		? { ...options, cwd: options.cwd }
		: undefined;
}

export const PREVIEW_SECTIONS_EVENT = "system-prompt:preview-sections";

// Shared with extensions that contribute system sections at run start.
export type PreviewSectionsRequest = {
	ctx: ExtensionContext;
	sections: Record<string, string>;
};

export function isPreviewSectionsRequest(value: unknown): value is PreviewSectionsRequest {
	return (
		typeof value === "object" &&
		value !== null &&
		"ctx" in value &&
		typeof value.ctx === "object" &&
		value.ctx !== null &&
		"mode" in value.ctx &&
		"sections" in value &&
		typeof value.sections === "object" &&
		value.sections !== null
	);
}
