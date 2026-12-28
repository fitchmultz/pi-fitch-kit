import {
	collectImages,
	type ImageCapture,
	isImagePart,
	MAX_REQUEST_BYTES,
	payloadBytes,
} from "../extensions/anthropic-image-types.ts";
import type { DurableImagePart, PayloadHook } from "./types.ts";

/** Compatible with Durable's ImageProcessor. maxBytes is the base64 budget. */
export type ImageProcessor = {
	readonly prepare: (
		bytes: Uint8Array,
		mimeType: string,
		limits: { maxBytes: number; maxWidth: number; maxHeight: number },
	) => Promise<{ data: string; mimeType: string } | undefined>;
};
export type AnthropicImageGuardOptions = {
	readonly processor?: ImageProcessor;
	/** Alternatively, adapt a host's existing base64 resize operation. */
	readonly fitImage?: (
		image: DurableImagePart,
		maxBytes: number,
	) => Promise<DurableImagePart | undefined>;
};

async function fit(
	source: DurableImagePart,
	maxBytes: number,
	options: AnthropicImageGuardOptions,
): Promise<DurableImagePart | undefined> {
	try {
		if (options.fitImage !== undefined) {
			return await options.fitImage(source, maxBytes);
		}
		const binary = atob(source.data);
		if (options.processor === undefined) {
			return source;
		}
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) {
			bytes[index] = binary.charCodeAt(index);
		}
		const prepared = await options.processor.prepare(bytes, source.mimeType, {
			maxBytes,
			maxWidth: 2000,
			maxHeight: 2000,
		});
		return prepared === undefined
			? undefined
			: { type: "image", data: prepared.data, mimeType: prepared.mimeType };
	} catch {
		return;
	}
}

const utf8 = new TextEncoder();
const blockBytes = (block: object): number => utf8.encode(JSON.stringify(block)).byteLength;
const note = { type: "text", text: "[Image omitted: Anthropic request size limit.]" };
const noteBytes = blockBytes(note);

function withoutImagesFits(images: ImageCapture[], bytes: number): boolean {
	const lengths = new Map<unknown[], number>();
	let remaining = bytes;
	for (const { image, content } of images) {
		const length = lengths.get(content) ?? content.length;
		const size = blockBytes(image);
		if (length > 1) {
			remaining -= size + 1;
			lengths.set(content, length - 1);
		} else {
			remaining -= size - noteBytes;
		}
	}
	return remaining <= MAX_REQUEST_BYTES;
}

function omit({ content, image }: ImageCapture, remaining: number): number {
	const index = content.indexOf(image);
	const bytes = blockBytes(image);
	const saved = bytes - noteBytes;
	if (content.length > 1 && remaining - saved > MAX_REQUEST_BYTES) {
		content.splice(index, 1);
		return bytes + 1; // Includes the array comma.
	}
	content[index] = { ...note };
	return saved;
}

async function reduceImages(
	images: ImageCapture[],
	bytes: number,
	options: AnthropicImageGuardOptions,
): Promise<void> {
	let chars = images.reduce((total, { image }) => total + image.source.data.length, 0);
	let remaining = bytes;
	const healthy: ImageCapture[] = [];
	for (const capture of images) {
		if (remaining <= MAX_REQUEST_BYTES) {
			break;
		}
		const { source } = capture.image;
		const ratio = chars === 0 ? 0 : 1 - (remaining - MAX_REQUEST_BYTES) / chars;
		const maxBytes = Math.max(1, Math.floor(source.data.length * ratio));
		chars -= source.data.length;
		const resized = await fit(
			{ type: "image", data: source.data, mimeType: source.media_type },
			maxBytes,
			options,
		);
		if (!isImagePart(resized) || resized.data === "") {
			remaining -= omit(capture, remaining);
			continue;
		}
		healthy.push(capture);
		if (resized.data.length < source.data.length) {
			const updated = { ...source, data: resized.data, media_type: resized.mimeType };
			remaining -= blockBytes(source) - blockBytes(updated);
			capture.image.source = updated;
		}
	}
	// A failed decode is never a reason to sacrifice a healthy earlier capture.
	for (const capture of healthy) {
		if (remaining <= MAX_REQUEST_BYTES) {
			break;
		}
		remaining -= omit(capture, remaining);
	}
}

/** Only change the outgoing request, never a committed message or its image blocks.
 * Durable cannot reject a request here. When text alone exceeds 32 MB, skip
 * processing and let the provider report its limit without changing session state. */
export function createAnthropicImageGuardHook(
	options: AnthropicImageGuardOptions = {},
): PayloadHook {
	return {
		task: "pi.generation",
		handlers: {
			async beforeProviderRequest({ model, payload }) {
				if (
					model.api !== "anthropic-messages" ||
					model.id?.toLowerCase().includes("claude") !== true ||
					typeof payload !== "object" ||
					payload === null
				) {
					return;
				}
				const images = collectImages(payload);
				if (images.length === 0) {
					return;
				}
				const bytes = payloadBytes(payload);
				if (bytes <= MAX_REQUEST_BYTES || !withoutImagesFits(images, bytes)) {
					return;
				}
				const copy = structuredClone(payload);
				await reduceImages(collectImages(copy), bytes, options);
				return { payload: copy };
			},
		},
	};
}
