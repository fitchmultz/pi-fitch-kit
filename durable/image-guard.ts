import {
	blockBytes,
	collectImages,
	formatResizeNote,
	type ImageCapture,
	isImagePart,
	MAX_REQUEST_BYTES,
	omittedImageBlock,
	payloadBytes,
} from "../extensions/anthropic-image-types.ts";
import type { DurableImagePart, PayloadHook } from "./types.ts";

export { createAnthropicImageGuardHook };

type ResizeDimensions = {
	readonly from: { readonly width: number; readonly height: number };
	readonly to: { readonly width: number; readonly height: number };
};

/** Compatible with Durable's ImageProcessor. maxBytes is the base64 budget. */
export type ImageProcessor = {
	readonly prepare: (
		bytes: Uint8Array,
		mimeType: string,
		limits: { maxBytes: number; maxWidth: number; maxHeight: number },
	) => Promise<
		| { readonly data: string; readonly mimeType: string; readonly resized?: ResizeDimensions }
		| undefined
	>;
};
export type AnthropicImageGuardOptions = {
	readonly processor?: ImageProcessor;
	/** Alternatively, adapt a host's existing base64 resize operation. */
	readonly fitImage?: (
		image: DurableImagePart,
		maxBytes: number,
	) => Promise<DurableImagePart | undefined>;
};

const BASE64_WHITESPACE_RE = /[\t\n\f\r ]/;
const BASE64_CHARS_RE = /^[A-Za-z0-9+/]*$/;

/** Matches WHATWG forgiving-base64 (`atob`) without allocating decoded bytes. */
function isValidBase64(data: string): boolean {
	const compact = BASE64_WHITESPACE_RE.test(data) ? data.replace(/[\t\n\f\r ]+/g, "") : data;
	let end = compact.length;
	if (end % 4 === 0) {
		if (compact.endsWith("==")) {
			end -= 2;
		} else if (compact.endsWith("=")) {
			end -= 1;
		}
	}
	if (end % 4 === 1) {
		return false;
	}
	return BASE64_CHARS_RE.test(end === compact.length ? compact : compact.slice(0, end));
}

function decodeBase64(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

type FitResult = {
	readonly image: DurableImagePart;
	readonly resized?: ResizeDimensions;
};

async function fit(
	source: DurableImagePart,
	maxBytes: number,
	options: AnthropicImageGuardOptions,
): Promise<FitResult | undefined> {
	try {
		if (options.fitImage !== undefined) {
			const image = await options.fitImage(source, maxBytes);
			return image === undefined ? undefined : { image };
		}
		if (options.processor === undefined) {
			return isValidBase64(source.data) ? { image: source } : undefined;
		}
		const bytes = decodeBase64(source.data);
		const prepared = await options.processor.prepare(bytes, source.mimeType, {
			maxBytes,
			maxWidth: 2000,
			maxHeight: 2000,
		});
		return prepared === undefined
			? undefined
			: {
					image: { type: "image", data: prepared.data, mimeType: prepared.mimeType },
					...(prepared.resized === undefined ? {} : { resized: prepared.resized }),
				};
	} catch {
		return;
	}
}

const carriesMarkers = (image: object): boolean =>
	Object.keys(image).some((key) => key !== "type" && key !== "source" && key !== "text");

function withoutImagesFits(images: ImageCapture[], bytes: number): boolean {
	const lengths = new Map<unknown[], number>();
	let remaining = bytes;
	for (const { image, content } of images) {
		const size = blockBytes(image);
		if (carriesMarkers(image)) {
			remaining -= size - blockBytes(omittedImageBlock(image));
			continue;
		}
		const length = lengths.get(content) ?? content.length;
		if (length > 1) {
			remaining -= size + 1;
			lengths.set(content, length - 1);
		} else {
			remaining -= size - blockBytes(omittedImageBlock(image));
		}
	}
	return remaining <= MAX_REQUEST_BYTES;
}

type Omission = {
	readonly content: unknown[];
	readonly block: object;
	readonly marked: boolean;
};

function omit({ content, image, note }: ImageCapture, omissions: Omission[]): number {
	const index = content.indexOf(image);
	const bytes = blockBytes(image);
	const replacement = omittedImageBlock(image);
	const replacementBytes = blockBytes(replacement);
	let noteBytes = 0;
	if (note !== undefined) {
		const noteIndex = content.indexOf(note);
		if (noteIndex !== -1) {
			content.splice(noteIndex, 1);
			noteBytes = blockBytes(note) + 1;
		}
	}
	content[index] = replacement;
	omissions.push({ content, block: replacement, marked: carriesMarkers(image) });
	return bytes - replacementBytes + noteBytes;
}

function trimUnmarkedOmissions(omissions: Omission[], remaining: number): number {
	let bytes = remaining;
	for (const { content, block, marked } of omissions) {
		if (bytes <= MAX_REQUEST_BYTES) {
			break;
		}
		if (marked || content.length <= 1) {
			continue;
		}
		const index = content.indexOf(block);
		if (index === -1) {
			continue;
		}
		content.splice(index, 1);
		bytes -= blockBytes(block) + 1; // The block and its array comma.
	}
	return bytes;
}

async function reduceImages(
	images: ImageCapture[],
	bytes: number,
	options: AnthropicImageGuardOptions,
): Promise<void> {
	let chars = images.reduce((total, { image }) => total + image.source.data.length, 0);
	let remaining = bytes;
	const healthy: ImageCapture[] = [];
	const omissions: Omission[] = [];
	for (const capture of images) {
		if (remaining <= MAX_REQUEST_BYTES) {
			break;
		}
		const { source } = capture.image;
		const ratio = chars === 0 ? 0 : 1 - (remaining - MAX_REQUEST_BYTES) / chars;
		const maxBytes = Math.max(1, Math.floor(source.data.length * ratio));
		chars -= source.data.length;
		const fitted = await fit(
			{ type: "image", data: source.data, mimeType: source.media_type },
			maxBytes,
			options,
		);
		const resized = fitted?.image;
		if (fitted === undefined || !isImagePart(resized) || resized.data === "") {
			remaining -= omit(capture, omissions);
			continue;
		}
		healthy.push(capture);
		if (resized.data.length < source.data.length) {
			const updated = { ...source, data: resized.data, media_type: resized.mimeType };
			remaining -= blockBytes(source) - blockBytes(updated);
			capture.image.source = updated;
			const note =
				fitted.resized === undefined
					? undefined
					: formatResizeNote(fitted.resized.from, fitted.resized.to);
			if (note !== undefined) {
				capture.note = note;
				capture.content.splice(capture.content.indexOf(capture.image) + 1, 0, note);
				remaining += blockBytes(note) + 1;
			}
		}
	}
	if (remaining > MAX_REQUEST_BYTES) {
		remaining = trimUnmarkedOmissions(omissions, remaining);
	}
	// A failed decode is never a reason to sacrifice a healthy earlier capture.
	for (const capture of healthy) {
		if (remaining <= MAX_REQUEST_BYTES) {
			break;
		}
		remaining -= omit(capture, omissions);
		if (remaining > MAX_REQUEST_BYTES) {
			remaining = trimUnmarkedOmissions(omissions, remaining);
		}
	}
}

/** Only change the outgoing request, never a committed message or its image blocks.
 * Durable cannot reject a request here. When text alone exceeds 32 MB, skip
 * processing and let the provider report its limit without changing session state. */
function createAnthropicImageGuardHook(options: AnthropicImageGuardOptions = {}): PayloadHook {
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
