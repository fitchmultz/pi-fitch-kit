import { availableParallelism } from "node:os";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	formatDimensionNote,
	resizeImage,
} from "@earendil-works/pi-coding-agent";

// ponytail: Retain up to 128 MiB of estimated source/result storage, not every
// historical image. Larger requests reuse a bounded snapshot; raise the byte
// budget only with measured memory headroom, never restore an entry-count cap.
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = 32 * 1024 * 1024;
const MAX_CONTEXT_IMAGE_BASE64_CHARS = 64 * 1024 * 1024;
// ponytail: Each native resize decodes in its own worker; four at once bound the decode
// memory of a cold request. Raise only with measured memory headroom.
const RESIZE_CONCURRENCY = Math.max(1, Math.min(4, availableParallelism() - 1));
// Messages requests, including text, tools, and JSON framing: https://platform.claude.com/docs/en/api/errors
const MAX_REQUEST_BYTES = 32_000_000;
const ANTHROPIC_IMAGE_MIME_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

type Resized = Awaited<ReturnType<typeof resizeImage>>;
type CachedImage = { mimeType: string; pending: Promise<Resized>; bytes: number };

/** Narrow unknown arrays without the any[] element gap Array.isArray leaves. */
const isBlockArray = (value: unknown): value is unknown[] => Array.isArray(value);

export class ImageGuardCache {
	readonly entries = new Map<string, CachedImage>();
	// Request-size results for the latest over-limit request's captures and their resized
	// forms. Results are smaller than their sources, so this holds under twice that
	// request's image data without joining the byte budget above.
	readonly fits = new Map<string, { mediaType: string; pending: Promise<Resized> }>();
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

// Pi loads each extension with its own module instance; the writer finds the
// loaded guard's cache here instead of decoding every capture again. Class
// identity differs per instance, so recognize the cache by shape instead.
const SHARED_CACHE = Symbol.for("pi-fitch-kit.anthropic-image-cache");
const sharedGlobals: Record<symbol, unknown> = globalThis;

/** Recognizes a guard cache across module instances by shape, not class identity. */
const isImageGuardCache = (value: unknown): value is ImageGuardCache =>
	typeof value === "object" &&
	value !== null &&
	"entries" in value &&
	value.entries instanceof Map &&
	"fits" in value &&
	value.fits instanceof Map &&
	"clear" in value &&
	typeof value.clear === "function";

export const sharedImageCache = (): ImageGuardCache => {
	const existing = sharedGlobals[SHARED_CACHE];
	if (isImageGuardCache(existing)) {
		return existing;
	}
	const cache = new ImageGuardCache();
	sharedGlobals[SHARED_CACHE] = cache;
	return cache;
};

/** Registers this load's cache as the shared cross-extension cache. */
const shareImageCache = (cache: ImageGuardCache): void => {
	sharedGlobals[SHARED_CACHE] = cache;
};

/** Bounded native-resize worker pool. */
type ResizePool = {
	idle: () => boolean;
	run: (
		data: string,
		mimeType: string,
		options?: Parameters<typeof resizeImage>[2],
	) => Promise<Resized>;
};

/** Starts native resizes in arrival order, at most RESIZE_CONCURRENCY at a time. */
function resizePool(): ResizePool {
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

type ImageModel =
	| ({ api?: string; id?: string } & Partial<Pick<Model<Api>, "inputLimits">>)
	| undefined;

const isPositiveNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * True when the model carries Fitch Pi's request-wide image budget fields (`maxDimension` /
 * `maxBase64Bytes`), enforced by `ModelRuntime` (`request-image-budget.ts`). Official Pi
 * catalog entries declare only `maxPerRequest` + ingestion `resize`, so they return false here
 * and keep the kit guard active.
 */
export function hasNativeImageBudget(model: ImageModel): boolean {
	const images: unknown = model?.inputLimits?.images;
	if (typeof images !== "object" || images === null) {
		return false;
	}
	return (
		("maxDimension" in images && isPositiveNumber(images.maxDimension)) ||
		("maxBase64Bytes" in images && isPositiveNumber(images.maxBase64Bytes))
	);
}

function isClaude(model: ImageModel): boolean {
	return model?.api === "anthropic-messages" && model.id?.toLowerCase().includes("claude") === true;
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

/** A serialized base64 image source block. */
type Source = { type: "base64"; data: string; media_type: string };

/** A collected image block: always carries its base64 source. */
type ImageBlock = { type: string; source: Source; content?: unknown; text?: string };

/** A text block that replaces a dropped image, keeping other native markers. */
type OmittedBlock = { type: string; source?: undefined; text: string };

/** A note block attached after a request-size resize. */
type NoteBlock = { type: string; text: string };

/** One collected image and the content list it lives in. */
type ImageCapture = {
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
const collectImages = (payload: object): ImageCapture[] => {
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

/** Native Anthropic streaming restores this field after onPayload replacements. */
const payloadBytes = (payload: object): number =>
	Buffer.byteLength(JSON.stringify({ ...payload, stream: true }));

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
class RequestFit {
	private readonly payload: object;
	private readonly images: ImageCapture[];
	private readonly pool: ResizePool = resizePool();
	private readonly cache: ImageGuardCache;
	private bytes: number;
	private readonly visited = new Set<string>();
	private readonly captures: Set<string>;

	constructor(payload: object, bytes: number, images: ImageCapture[], cache: ImageGuardCache) {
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
		const note = formatDimensionNote({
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

/** Runs on the native serialized payload, after prompt/tool conversion and caller hooks. */
export async function fitClaudeRequest(
	model: ImageModel,
	payload: unknown,
	cache: ImageGuardCache = new ImageGuardCache(),
): Promise<unknown> {
	if (
		!isClaude(model) ||
		payload === null ||
		typeof payload !== "object" ||
		Array.isArray(payload)
	) {
		return payload;
	}
	const images = collectImages(payload);
	if (images.length === 0) {
		return payload;
	}
	const bytes = payloadBytes(payload);
	if (bytes <= MAX_REQUEST_BYTES) {
		return payload;
	}
	const fit = new RequestFit(payload, bytes, images, cache);
	if (!fit.withoutImagesFits()) {
		return payload;
	}
	await fit.reduce();
	return payload;
}

type ImagePart = { type: "image"; mimeType: string; data: string };
type ResizeJob = { image: ImagePart; mimeType: string; pending: Promise<Resized> };

const isImagePart = (part: unknown): part is ImagePart =>
	part !== null && typeof part === "object" && "type" in part && part.type === "image";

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

/** One part of a planned message: kept as-is, or a resize job to await. */
type PlannedPart = { kind: "kept"; part: unknown } | { kind: "job"; job: ResizeJob };

/** One message's rebuilt content plan. */
type MessagePlan = {
	message: { role?: string; content?: unknown };
	parts: PlannedPart[];
	changed: boolean;
};

/** Admission state shared across one request's captures. */
type Admission = {
	budget: ContextImageBudget;
	cache: ImageGuardCache;
	pool: ResizePool;
	// Snapshot of entry results so a miss evicted mid-request still reuses its resize.
	reusable: Map<string, CachedImage>;
};

const omission = (text: string): { type: "text"; text: string } => ({ type: "text", text });

/** Admits one image part or explains its omission. */
const admitImagePart = (
	part: ImagePart,
	admission: Admission,
): { planned: PlannedPart; omitted: boolean } => {
	const mimeType = anthropicMimeType(part.mimeType);
	if (mimeType === undefined) {
		return {
			planned: {
				kind: "kept",
				part: omission("[Image omitted: Anthropic does not support this image type.]"),
			},
			omitted: true,
		};
	}
	if (!admission.budget.admits(part.data)) {
		return {
			planned: {
				kind: "kept",
				part: omission(
					"[Image omitted: encoded source exceeds the Anthropic resize safety limit.]",
				),
			},
			omitted: true,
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
	return { planned: { kind: "job", job: { image: part, mimeType, pending } }, omitted: false };
};

/** Plans one message's rebuilt content, newest part first. */
const planMessage = (
	message: { role?: string; content?: unknown },
	admission: Admission,
): MessagePlan | undefined => {
	if (
		message.role === "assistant" ||
		!isBlockArray(message.content) ||
		!message.content.some(isImagePart)
	) {
		return undefined;
	}
	const plan: MessagePlan = { message, parts: [], changed: false };
	for (const part of message.content.toReversed()) {
		if (!isImagePart(part)) {
			plan.parts.push({ kind: "kept", part });
			continue;
		}
		const admitted = admitImagePart(part, admission);
		plan.parts.push(admitted.planned);
		plan.changed ||= admitted.omitted;
	}
	return plan;
};

/** Awaits one resize job and returns its replacement content parts. */
const resolveJob = async (
	job: ResizeJob,
	cache: ImageGuardCache,
): Promise<{ parts: unknown[]; changed: boolean }> => {
	const { image, mimeType, pending } = job;
	const resized = await pending;
	if (!resized) {
		if (cache.entries.get(image.data)?.pending === pending) {
			cache.delete(image.data);
		}
		return {
			parts: [
				omission("[Image omitted: could not be resized below Anthropic's inline image limits.]"),
			],
			changed: true,
		};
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
			return { parts: [image], changed: false };
		}
		return { parts: [{ ...image, mimeType: resized.mimeType }], changed: true };
	}
	const note = formatDimensionNote(resized);
	const parts: unknown[] = [{ type: "image", data: resized.data, mimeType: resized.mimeType }];
	if (note !== undefined) {
		parts.push(omission(note));
	}
	return { parts, changed: true };
};

/** Awaits one message's resize jobs and builds its replacement content. */
const resolvePlan = async (
	plan: MessagePlan,
	cache: ImageGuardCache,
): Promise<{ content: unknown[]; changed: boolean } | undefined> => {
	let changed = plan.changed;
	const content: unknown[] = [];
	for (const planned of plan.parts) {
		if (planned.kind === "kept") {
			content.push(planned.part);
			continue;
		}
		const resolved = await resolveJob(planned.job, cache);
		content.push(...resolved.parts);
		changed ||= resolved.changed;
	}
	if (!changed) {
		return undefined;
	}
	return { content: content.reverse(), changed: true };
};

export async function prepareClaudeImages(
	model: ImageModel,
	messages: Array<{ role?: string; content?: unknown }>,
	cache: ImageGuardCache = new ImageGuardCache(),
): Promise<boolean> {
	// Anthropic's image limits follow the model, not one provider name:
	// Claude behind cloudflare-ai-gateway or github-copilot hits the same
	// constraints as the direct route. The wire API alone is too broad a
	// gate, though: vercel-ai-gateway, kimi-coding, minimax, and others
	// speak anthropic-messages for non-Claude models whose limits differ,
	// so require a Claude model on that API (vercel namespaces ids as
	// "anthropic/claude-...", hence includes, not startsWith).
	if (!isClaude(model) || hasNativeImageBudget(model)) {
		return false;
	}
	const admission: Admission = {
		budget: new ContextImageBudget(),
		cache,
		pool: resizePool(),
		reusable: new Map(cache.entries),
	};
	// Admission favors the newest captures; only the request copy is transformed.
	// Every miss starts before any result is awaited, so cold requests overlap workers.
	const plans: MessagePlan[] = [];
	for (const message of messages.toReversed()) {
		const plan = planMessage(message, admission);
		if (plan !== undefined) {
			plans.push(plan);
		}
	}
	let changed = false;
	for (const plan of plans) {
		const resolved = await resolvePlan(plan, cache);
		if (resolved?.changed === true) {
			plan.message.content = resolved.content;
			changed = true;
		}
	}
	return changed;
}

export default function anthropicImageGuard(pi: ExtensionAPI): void {
	// A fresh instance per load keeps reloaded code from inheriting an older cache shape.
	const cache = new ImageGuardCache();
	shareImageCache(cache);
	const clearCache = () => cache.clear();
	pi.on("session_start", clearCache);
	pi.on("session_compact", clearCache);

	pi.on("context", async (event, ctx) => {
		if (hasNativeImageBudget(ctx.model)) {
			return;
		}
		if (await prepareClaudeImages(ctx.model, event.messages, cache)) {
			return { messages: event.messages };
		}
		return;
	});
}
