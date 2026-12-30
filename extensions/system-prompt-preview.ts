import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./record.ts";

export const PREVIEW_SECTIONS_EVENT = "system-prompt:preview-sections";

// Shared with extensions that contribute system sections at run start.
export type PreviewSectionsRequest = {
	ctx: ExtensionContext;
	sections: Record<string, string>;
};

export function isSectionsRecord(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

export function isPreviewSectionsRequest(value: unknown): value is PreviewSectionsRequest {
	if (!isRecord(value)) {
		return false;
	}
	const { ctx, sections } = value;
	return isRecord(ctx) && "mode" in ctx && isSectionsRecord(sections);
}
