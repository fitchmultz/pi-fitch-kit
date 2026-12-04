import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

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
