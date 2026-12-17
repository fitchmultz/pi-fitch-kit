import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type VideoModel = Pick<Model<Api>, "baseUrl" | "id" | "inputLimits"> & {
	api: string;
	provider?: string;
};

// ExtensionContext provides Pi's registry model with an untyped API parameter.
export const hasModelApi = (model: ExtensionContext["model"]): model is Model<Api> =>
	typeof model?.api === "string";

export const isClientVideoModel = (model: VideoModel): boolean =>
	model.api === "openai-responses" &&
	/^(?:openai\/)?gpt-6\.3-astra$/u.test(model.id) &&
	model.provider !== "openai-codex" &&
	model.provider !== "chatgpt-rotate" &&
	model.provider !== "azure" &&
	model.provider !== "azure-openai-responses" &&
	model.provider !== "azure-openai";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const isValidFps = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value > 0;

export const isOptionalValidFps = (value: unknown): boolean =>
	value === undefined || isValidFps(value);
