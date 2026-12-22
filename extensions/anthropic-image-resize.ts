import { availableParallelism } from "node:os";
import type * as Agent from "@earendil-works/pi-coding-agent";
import {
	type CachedImage,
	type ImageBlock,
	type ImageCapture,
	type ImageGuardCache,
	type ImageMessage,
	type ImagePart,
	hasImageParts,
	isImagePart,
	MAX_REQUEST_BYTES,
	type NoteBlock,
	payloadBytes,
	type Resized,
	type Source,
} from "./anthropic-images.ts";

const MAX_IMAGE_BASE64_CHARS = 32 * 1024 * 1024;
const MAX_CONTEXT_IMAGE_BASE64_CHARS = 64 * 1024 * 1024;
// ponytail: Each native resize decodes in its own worker; four at once bound the decode
// memory of a cold request. Raise only with measured memory headroom.
const RESIZE_CONCURRENCY = Math.max(1, Math.min(4, availableParallelism() - 1));
const ANTHROPIC_IMAGE_MIME_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

// Official Pi supplies its modules to the extension loader, not native lazy imports.
type ImageHost = Pick<typeof Agent, "formatDimensionNote" | "resizeImage">;

/** Bounded native-resize worker pool. */
type ResizePool = {
	idle: () => boolean;
	run: (
		data: string,
		mimeType: string,
		options?: Parameters<ImageHost["resizeImage"]>[2],
	) => Promise<Resized>;
};

/** Starts native resizes in arrival order, at most RESIZE_CONCURRENCY at a time. */
function resizePool({ resizeImage }: ImageHost): ResizePool {
	let active = 0;
	const waiting: Array<() => void> = [];
	const release = () => {
		active--;
		waiting.shift()?.();
	};
	return {
		// Jobs wait only while every worker slot is busy.
		idle: () => active < RESIZE_CONCURRENCY,
		run: (data, mimeType, options) =>
			new Promise<Resized>((resolve) => {
				const start = () => {
					active++;
					resizeImage(Buffer.from(data, "base64"), mimeType, options)
						.then((result) => {
							release();
							resolve(result);
						})
						.catch(() => {
							// A failed native resize resolves to null so every waiter sees the same outcome.
							release();
							resolve(null);
						});
				};
				if (active < RESIZE_CONCURRENCY) {
					start();
				} else {
					waiting.push(start);
				}
			}),
	};
}

function anthropicMimeType(mimeType: string): string | undefined {
	const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase();
	if (normalized === "image/jpg") {
		return "image/jpeg";
	}
	return normalized !== undefined && ANTHROPIC_IMAGE_MIME_TYPES.has(normalized)
		? normalized
		: undefined;
}

/** A text block that replaces a dropped image, keeping other native markers. */
type OmittedBlock = { type: string; source?: undefined; text: string };

/** Runs one request-size resize and records it in the fits cache. */
const startFit = (
	source: Source,
	maxBytes: number,
	pool: ResizePool,
	cache: ImageGuardCache,
): Promise<Resized> => {
	const pending = pool.run(source.data, source.media_type, { maxBytes });
	cache.fits.set(source.data, { mediaType: source.media_type, pending });
	return pending;
};

/** Starts first-encoding prefetches for untouched captures while workers are idle. */
const prefetchIdle = (
	smaller: ImageCapture[],
	captures: Set<string>,
	pool: ResizePool,
	cache: ImageGuardCache,
): void => {
	// Idle workers start the next largest untouched captures at their first smaller encoding.
	// Pi's resizer returns the first fixed-order encoding below maxBytes, so that
	// result is exact for any later budget it still fits.
	for (const { image } of smaller) {
		if (!pool.idle()) {
			break;
		}
		const source = image.source;
		if (
			captures.has(source.data) &&
			!cache.fits.has(source.data) &&
			source.data.length <= MAX_IMAGE_BASE64_CHARS
		) {
			startFit(source, source.data.length, pool, cache).catch(() => {
				// The awaited read in cache.fits owns the prefetch result; it resolves to null on failure.
			});
		}
	}
};

/** The running request-size reduction for one over-limit payload. */
export class RequestFit {
	private readonly payload: object;
	private readonly images: ImageCapture[];
	private readonly pool: ResizePool;
	private readonly host: ImageHost;
	private readonly cache: ImageGuardCache;
	private bytes: number;
	private readonly visited = new Set<string>();
	private readonly captures: Set<string>;

	constructor(
		payload: object,
		bytes: number,
		images: ImageCapture[],
		cache: ImageGuardCache,
		host: ImageHost,
	) {
		this.host = host;
		this.pool = resizePool(host);
		this.payload = payload;
		this.bytes = bytes;
		this.images = images;
		this.cache = cache;
		// A capture keeps its earlier request-size result while that still fits its share, so
		// repeated over-limit turns skip native work and resend identical, cacheable image bytes.
		this.captures = new Set(images.map(({ image }) => image.source.data));
	}

	blockBytes(block: object): number {
		return Buffer.byteLength(JSON.stringify(block));
	}

	/** The text replacement for a dropped image, keeping native cache-control markers. */
	omitted(image: ImageBlock): OmittedBlock {
		return {
			...image,
			type: "text",
			source: undefined,
			text: "[Image omitted: Anthropic request size limit.]",
		};
	}

	/** True when dropping every image still fits the request under the limit. */
	withoutImagesFits(): boolean {
		const withoutImages =
			this.bytes -
			this.images.reduce(
				(total, capture) =>
					total + this.blockBytes(capture.image) - this.blockBytes(this.omitted(capture.image)),
				0,
			);
		// Text/tool overflow belongs to Pi and the provider; image handling cannot heal it.
		return withoutImages <= MAX_REQUEST_BYTES;
	}

	needsMore(): boolean {
		return this.bytes > MAX_REQUEST_BYTES && this.images.length > 0;
	}

	/** Reduces the payload until the exact byte count fits the request limit. */
	async reduce(): Promise<void> {
		while (this.needsMore()) {
			await this.reduceOne();
		}
		// The running total is exact for well-formed sources; confirm it before stopping.
		if (this.bytes <= MAX_REQUEST_BYTES) {
			this.bytes = payloadBytes(this.payload);
		}
		// Remember results only for this request's captures and their resized forms.
		for (const data of this.cache.fits.keys()) {
			if (!this.captures.has(data) && !this.visited.has(data)) {
				this.cache.fits.delete(data);
			}
		}
	}

	private async reduceOne(): Promise<void> {
		// Resize the largest capture first, sharing the reduction across image bytes.
		// Keep this list chronological so an irreducible image budget drops oldest first.
		const [entry, ...smaller] = this.images.toSorted(
			(a, b) => b.image.source.data.length - a.image.source.data.length,
		);
		if (entry === undefined) {
			return;
		}
		const { content, image } = entry;
		const source = image.source;
		const maxBytes = this.budgetFor(source);
		const resized = await this.attemptResize(smaller, source, maxBytes);
		if (resized === null || resized === undefined) {
			this.dropOldest();
			return;
		}
		image.source = { ...source, data: resized.data, media_type: resized.mimeType };
		// Base64 data and MIME types serialize without escapes.
		this.bytes +=
			resized.data.length - source.data.length + resized.mimeType.length - source.media_type.length;
		entry.originalWidth ??= resized.originalWidth;
		entry.originalHeight ??= resized.originalHeight;
		this.removeNote(content, entry.note);
		const note = this.dimensionNote(entry, resized);
		if (note !== undefined) {
			entry.note = note;
			content.splice(content.indexOf(image) + 1, 0, note);
			this.bytes += this.blockBytes(note) + 1;
		}
	}

	/** The byte budget that shares the remaining reduction across image bytes. */
	private budgetFor(source: Source): number {
		const imageChars = this.images.reduce(
			(total, capture) => total + capture.image.source.data.length,
			0,
		);
		return Math.floor(source.data.length * (1 - (this.bytes - MAX_REQUEST_BYTES) / imageChars));
	}

	/** Resizes the largest capture, reusing a still-fitting earlier result. */
	private async attemptResize(
		smaller: ImageCapture[],
		source: Source,
		maxBytes: number,
	): Promise<Resized | undefined> {
		if (maxBytes <= 0 || source.data.length > MAX_IMAGE_BASE64_CHARS) {
			return undefined;
		}
		this.visited.add(source.data);
		const known = this.cache.fits.get(source.data);
		const matched = known !== undefined && known.mediaType === source.media_type;
		const pending = matched ? undefined : startFit(source, maxBytes, this.pool, this.cache);
		prefetchIdle(smaller, this.captures, this.pool, this.cache);
		if (matched) {
			const cached = await known.pending;
			if (cached !== null && cached.data.length < maxBytes) {
				return cached;
			}
			return await startFit(source, maxBytes, this.pool, this.cache);
		}
		return await pending;
	}

	/** Removes a stale note block and its array comma from the byte total. */
	private removeNote(content: unknown[], note: NoteBlock | undefined): void {
		if (note === undefined) {
			return;
		}
		content.splice(content.indexOf(note), 1);
		this.bytes -= this.blockBytes(note) + 1; // The note and its array comma.
	}

	/** Builds the additional-resize note when dimensions changed from the original. */
	private dimensionNote(entry: ImageCapture, resized: NonNullable<Resized>): NoteBlock | undefined {
		if (resized.width === entry.originalWidth && resized.height === entry.originalHeight) {
			return undefined;
		}
		const note = this.host.formatDimensionNote({
			...resized,
			...(entry.originalWidth !== undefined ? { originalWidth: entry.originalWidth } : {}),
			...(entry.originalHeight !== undefined ? { originalHeight: entry.originalHeight } : {}),
		});
		if (note === undefined) {
			return undefined;
		}
		return {
			type: "text",
			text: `[Additional request-size resize: ${note} Apply this coordinate mapping before any earlier mapping for this image.]`,
		};
	}

	/** Drops the oldest capture, replacing it with its omission text. */
	private dropOldest(): void {
		const oldest = this.images.shift();
		if (oldest === undefined) {
			return;
		}
		const replacement = this.omitted(oldest.image);
		this.bytes += this.blockBytes(replacement) - this.blockBytes(oldest.image);
		oldest.content[oldest.content.indexOf(oldest.image)] = replacement;
		this.removeNote(oldest.content, oldest.note);
	}
}

type ResizeJob = { image: ImagePart; mimeType: string; pending: Promise<Resized> };

/** Tracks the request-wide encoded-image budget during newest-first admission. */
class ContextImageBudget {
	private chars = 0;

	admits(data: string): boolean {
		if (
			data.length > MAX_IMAGE_BASE64_CHARS ||
			this.chars + data.length > MAX_CONTEXT_IMAGE_BASE64_CHARS
		) {
			return false;
		}
		this.chars += data.length;
		return true;
	}
}

type PlannedPart =
	| { kind: "omit"; index: number; reason: string }
	| { kind: "job"; index: number; job: ResizeJob };

/** Admission state shared across one request's captures. */
type Admission = {
	budget: ContextImageBudget;
	cache: ImageGuardCache;
	host: ImageHost;
	pool: ResizePool;
	// Snapshot of entry results so a miss evicted mid-request still reuses its resize.
	reusable: Map<string, CachedImage>;
};

const omission = (text: string): { type: "text"; text: string } => ({ type: "text", text });

/** Admits one image part or explains its omission. */
const admitImagePart = (part: ImagePart, index: number, admission: Admission): PlannedPart => {
	const mimeType = anthropicMimeType(part.mimeType);
	if (mimeType === undefined) {
		return {
			kind: "omit",
			index,
			reason: "[Image omitted: Anthropic does not support this image type.]",
		};
	}
	if (!admission.budget.admits(part.data)) {
		return {
			kind: "omit",
			index,
			reason: "[Image omitted: encoded source exceeds the Anthropic resize safety limit.]",
		};
	}
	const cached = admission.cache.entries.get(part.data) ?? admission.reusable.get(part.data);
	let pending: Promise<Resized>;
	if (cached?.mimeType === mimeType) {
		pending = cached.pending;
		admission.cache.set(part.data, cached);
	} else {
		pending = admission.pool.run(part.data, mimeType);
		admission.cache.set(part.data, { mimeType, pending, bytes: 2 * part.data.length + 512 });
	}
	return { kind: "job", index, job: { image: part, mimeType, pending } };
};

/** Only image positions need a plan. Newest-first also keeps indices valid when inserting notes. */
const planMessage = (message: ImageMessage, admission: Admission): PlannedPart[] => {
	const plan: PlannedPart[] = [];
	for (let index = message.content.length - 1; index >= 0; index--) {
		const part = message.content[index];
		if (isImagePart(part)) {
			plan.push(admitImagePart(part, index, admission));
		}
	}
	return plan;
};

/** Awaits one resize job and returns its replacement content parts. */
const resolveJob = async (
	job: ResizeJob,
	{ cache, host }: Admission,
): Promise<unknown[] | undefined> => {
	const { image, mimeType, pending } = job;
	const resized = await pending;
	if (!resized) {
		if (cache.entries.get(image.data)?.pending === pending) {
			cache.delete(image.data);
		}
		return [
			omission("[Image omitted: could not be resized below Anthropic's inline image limits.]"),
		];
	}
	if (cache.entries.get(image.data)?.pending === pending) {
		// Native results own base64 strings even when unchanged. Budget both
		// strings conservatively as UTF-16, plus an entry/promise allowance.
		cache.set(image.data, {
			mimeType,
			pending,
			bytes: 2 * (image.data.length + resized.data.length) + 512,
		});
	}
	if (!resized.wasResized) {
		if (image.mimeType === resized.mimeType) {
			return;
		}
		return [{ ...image, mimeType: resized.mimeType }];
	}
	const note = host.formatDimensionNote(resized);
	const parts: unknown[] = [{ type: "image", data: resized.data, mimeType: resized.mimeType }];
	if (note !== undefined) {
		parts.unshift(omission(note));
	}
	return parts;
};

/** Keep the original array when all admitted captures already fit. */
const resolvePlan = async (
	message: ImageMessage,
	plan: PlannedPart[],
	admission: Admission,
): Promise<unknown[] | undefined> => {
	let content: unknown[] | undefined;
	for (const part of plan) {
		const replacement =
			part.kind === "omit" ? [omission(part.reason)] : await resolveJob(part.job, admission);
		if (replacement !== undefined) {
			content ??= message.content.slice();
			content.splice(part.index, 1, ...replacement);
		}
	}
	return content;
};

export async function resizeContextImages<T extends { role?: string; content?: unknown }>(
	messages: readonly T[],
	cache: ImageGuardCache,
	host: ImageHost,
): Promise<T[] | undefined> {
	const admission: Admission = {
		budget: new ContextImageBudget(),
		cache,
		host,
		pool: resizePool(host),
		reusable: new Map(cache.entries),
	};
	// Admission favors the newest captures; only the request copy is transformed.
	// Every miss starts before any result is awaited, so cold requests overlap workers.
	const plans: Array<{ index: number; message: T & ImageMessage; plan: PlannedPart[] }> = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message !== undefined && hasImageParts(message)) {
			plans.push({ index, message, plan: planMessage(message, admission) });
		}
	}
	let result: T[] | undefined;
	for (const { index, message, plan } of plans) {
		const content = await resolvePlan(message, plan, admission);
		if (content !== undefined) {
			result ??= messages.slice();
			result[index] = { ...message, content };
		}
	}
	return result;
}
