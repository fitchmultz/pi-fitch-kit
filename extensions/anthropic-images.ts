import type { resizeImage } from "@earendil-works/pi-coding-agent";

// ponytail: Retain up to 128 MiB of estimated source/result storage, not every
// historical image. Larger requests reuse a bounded snapshot; raise the byte
// budget only with measured memory headroom, never restore an entry-count cap.
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
// Messages requests, including text, tools, and JSON framing: https://platform.claude.com/docs/en/api/errors
export const MAX_REQUEST_BYTES = 32_000_000;

export type Resized = Awaited<ReturnType<typeof resizeImage>>;
export type CachedImage = { mimeType: string; pending: Promise<Resized>; bytes: number };

/** Narrow unknown arrays without the any[] element gap Array.isArray leaves. */
const isBlockArray = (value: unknown): value is unknown[] => Array.isArray(value);

export class ImageGuardCache {
	readonly entries = new Map<string, CachedImage>();
	// Request-size results for the latest over-limit request's captures and their resized
	// forms. Results are smaller than their sources, so this holds under twice that
	// request's image data without joining the byte budget above.
	readonly fits = new Map<
		string,
		{
			mediaType: string;
			maxBytes: number;
			maxDimension: number | undefined;
			/** null: failed capture; undefined: decodable but no encoding fits. */
			pending: Promise<Resized | undefined>;
		}
	>();
	private bytes = 0;
	private readonly maxBytes: number;

	constructor(maxBytes = MAX_CACHE_BYTES) {
		this.maxBytes = maxBytes;
	}

	clear(): void {
		this.entries.clear();
		this.fits.clear();
		this.bytes = 0;
	}

	delete(data: string): void {
		const entry = this.entries.get(data);
		if (entry !== undefined) {
			this.bytes -= entry.bytes;
		}
		this.entries.delete(data);
	}

	set(data: string, entry: CachedImage): void {
		this.delete(data);
		this.entries.set(data, entry);
		this.bytes += entry.bytes;
		while (this.bytes > this.maxBytes) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.delete(oldest);
		}
	}
}

/** A serialized base64 image source block. */
export type Source = { type: "base64"; data: string; media_type: string };

/** A collected image block: always carries its base64 source. */
export type ImageBlock = { type: string; source: Source; content?: unknown; text?: string };

/** A note block attached after a request-size resize. */
export type NoteBlock = { type: string; text: string };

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

/** Computes UTF-8 byte length of a UTF-16 string without allocating a byte buffer. */
export const utf8ByteLength = (text: string): number => {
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
