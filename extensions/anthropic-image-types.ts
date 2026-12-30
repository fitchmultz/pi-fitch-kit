// Messages requests, including text, tools, and JSON framing: https://platform.claude.com/docs/en/api/errors
export const MAX_REQUEST_BYTES = 32_000_000;

/** Narrow unknown arrays without the any[] element gap Array.isArray leaves. */
const isBlockArray = (value: unknown): value is unknown[] => Array.isArray(value);

/** A serialized base64 image source block. */
export type Source = { type: "base64"; data: string; media_type: string };

/** A collected image block: always carries its base64 source. */
export type ImageBlock = { type: string; source: Source; content?: unknown; text?: string };

/** A note block attached after a request-size resize. */
export type NoteBlock = { type: string; text: string };

/** Width and height of an image before or after a resize. */
export type ImageDimensions = { readonly width: number; readonly height: number };

/** A text block that replaces a dropped image, keeping other native markers. */
export type OmittedBlock = { type: string; source?: undefined; text: string };

/** One collected image and the content list it lives in. */
export type ImageCapture = {
	content: unknown[];
	image: ImageBlock;
	note?: NoteBlock;
	originalWidth?: number;
	originalHeight?: number;
};

const isBase64Source = (value: unknown): value is Source =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	value.type === "base64" &&
	"data" in value &&
	typeof value.data === "string" &&
	"media_type" in value &&
	typeof value.media_type === "string";

const isImageBlock = (value: unknown): value is ImageBlock =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	value.type === "image" &&
	"source" in value &&
	isBase64Source(value.source);

/** Returns a tool-result block's nested content, if it is one. */
const toolResultContent = (block: unknown): unknown => {
	if (typeof block !== "object" || block === null) {
		return undefined;
	}
	if (!("type" in block) || block.type !== "tool_result" || !("content" in block)) {
		return undefined;
	}
	return block.content;
};

/** Returns a message's content list, if it has one. */
const messageContent = (message: unknown): unknown[] | undefined => {
	if (typeof message !== "object" || message === null || !("content" in message)) {
		return undefined;
	}
	return isBlockArray(message.content) ? message.content : undefined;
};

/** Collects every image block in the payload's messages, tool results included. */
export const collectImages = (payload: object): ImageCapture[] => {
	const images: ImageCapture[] = [];
	if (!("messages" in payload) || !isBlockArray(payload.messages)) {
		return images;
	}
	// Traverse only message image blocks, never tool schemas or tool-call arguments.
	const collect = (content: unknown): void => {
		if (!isBlockArray(content)) {
			return;
		}
		for (const block of content) {
			if (isImageBlock(block)) {
				images.push({ content, image: block });
			} else {
				collect(toolResultContent(block));
			}
		}
	};
	for (const message of payload.messages) {
		collect(messageContent(message));
	}
	return images;
};

type ByteLengthHost = { readonly byteLength: (text: string, encoding: string) => number };

const isByteLengthHost = (value: unknown): value is ByteLengthHost =>
	(typeof value === "function" || typeof value === "object") &&
	value !== null &&
	"byteLength" in value &&
	typeof value.byteLength === "function";

const readBufferHost = (globals: unknown): unknown =>
	typeof globals === "object" && globals !== null && "Buffer" in globals
		? globals.Buffer
		: undefined;

const nativeByteLength = ((): ((text: string) => number) | undefined => {
	const host = readBufferHost(globalThis);
	return isByteLengthHost(host) ? (text) => host.byteLength(text, "utf8") : undefined;
})();

/** Computes UTF-8 byte length of a UTF-16 string without allocating a byte buffer. */
export const utf8ByteLength = (text: string): number => {
	if (nativeByteLength !== undefined) {
		return nativeByteLength(text);
	}
	let bytes = 0;
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code <= 0x7f) {
			bytes += 1;
		} else if (code <= 0x7ff) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
			const next = text.charCodeAt(index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				index += 1;
			} else {
				bytes += 3;
			}
		} else {
			bytes += 3;
		}
	}
	return bytes;
};

/** Native Anthropic streaming restores this field after onPayload replacements. */
export const payloadBytes = (payload: object): number =>
	utf8ByteLength(JSON.stringify({ ...payload, stream: true }));

// Base64 data serializes verbatim, so its byte length is O(1) without a full copy.
export const blockBytes = (block: object): number => {
	if ("source" in block && typeof block.source === "object" && block.source !== null) {
		const source = block.source;
		if ("data" in source && typeof source.data === "string") {
			return (
				utf8ByteLength(JSON.stringify({ ...block, source: { ...source, data: "" } })) +
				source.data.length
			);
		}
	}
	if ("data" in block && typeof block.data === "string") {
		return utf8ByteLength(JSON.stringify({ ...block, data: "" })) + block.data.length;
	}
	return utf8ByteLength(JSON.stringify(block));
};

/** The request-size omission replacement for an image block. */
export const omittedImageBlock = (image: ImageBlock): OmittedBlock => ({
	...image,
	type: "text",
	source: undefined,
	text: "[Image omitted: Anthropic request size limit.]",
});

/** The coordinate mapping note for an image resized from original to displayed dimensions. */
export const formatImageCoordinateNote = (
	original: ImageDimensions,
	displayed: ImageDimensions,
): string =>
	`[Image: original ${original.width}x${original.height}, displayed at ${displayed.width}x${displayed.height}. Multiply coordinates by ${(original.width / displayed.width).toFixed(2)} to map to original image.]`;

/** The request-size coordinate mapping note for a resized image. */
export const formatResizeNote = (
	original: ImageDimensions,
	displayed: ImageDimensions,
): NoteBlock | undefined => {
	if (original.width === displayed.width && original.height === displayed.height) {
		return undefined;
	}
	return {
		type: "text",
		text: `[Additional request-size resize: ${formatImageCoordinateNote(original, displayed)} Apply this coordinate mapping before any earlier mapping for this image.]`,
	};
};

export type ImagePart = { type: "image"; mimeType: string; data: string };
export const isImagePart = (part: unknown): part is ImagePart =>
	part !== null &&
	typeof part === "object" &&
	"type" in part &&
	part.type === "image" &&
	"data" in part &&
	typeof part.data === "string" &&
	"mimeType" in part &&
	typeof part.mimeType === "string";

export type ImageMessage = { content: unknown[] };

export const hasImageParts = (message: {
	role?: string;
	content?: unknown;
}): message is ImageMessage =>
	message.role !== "system" &&
	message.role !== "assistant" &&
	isBlockArray(message.content) &&
	message.content.some(isImagePart);
