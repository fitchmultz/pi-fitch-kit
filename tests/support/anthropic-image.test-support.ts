import type { Model, UserMessage } from "@earendil-works/pi-ai";
import type { ImageBlock, ImagePart } from "../../extensions/anthropic-image-types.ts";

export const claudeModel: Model<"anthropic-messages"> = {
	api: "anthropic-messages",
	id: "claude-opus-5",
	name: "Claude Opus",
	provider: "anthropic",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 320_000,
	maxTokens: 4096,
};

export const widePng =
	"iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAIAAADmXckUAAAAH0lEQVR4nO3CMREAAAwDofdvuhWRFY6uVFVVVVXV/QNsD8mZm8ZR8gAAAABJRU5ErkJggg==";

export const imagePart = (data: string, mimeType = "image/png"): ImagePart => ({
	type: "image",
	mimeType,
	data,
});

export const screenshot = (
	data: string,
	timestamp = 0,
): UserMessage & { content: Exclude<UserMessage["content"], string> } => ({
	role: "user",
	timestamp,
	content: [{ type: "text", text: `Screenshot ${timestamp}` }, imagePart(data)],
});

export const wireImage = (data: string): ImageBlock => ({
	type: "image",
	source: { type: "base64", media_type: "image/png", data },
});
