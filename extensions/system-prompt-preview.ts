import * as codingAgent from "@earendil-works/pi-coding-agent";
import type { BuildSystemPromptOptions, ExtensionContext } from "@earendil-works/pi-coding-agent";

type SystemPromptSectionsBuilder = (input: BuildSystemPromptOptions) => Record<string, string>;

function isSectionsRecord(value: unknown): value is Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	return Object.values(value).every((entry) => typeof entry === "string");
}

function resolveHostSectionsBuilder(module: unknown): SystemPromptSectionsBuilder | undefined {
	if (
		typeof module !== "object" ||
		module === null ||
		!("buildSystemPromptSections" in module) ||
		typeof module.buildSystemPromptSections !== "function"
	) {
		return undefined;
	}
	const fn = module.buildSystemPromptSections;
	return (input) => {
		const built: unknown = Reflect.apply(fn, module, [input]);
		return isSectionsRecord(built) ? built : {};
	};
}

export const hostBuildSystemPromptSections = resolveHostSectionsBuilder(codingAgent);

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
