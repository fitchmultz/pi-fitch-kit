import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	collectImages,
	hasImageParts,
	ImageGuardCache,
	MAX_REQUEST_BYTES,
	payloadBytes,
} from "./anthropic-images.ts";

import { onReadOnlyContext } from "./hook-options.ts";
import { codingAgent, hasNativeImageBudgetHost } from "./host.ts";

export { ImageGuardCache };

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

type ImageModel =
	| ({ api?: string; id?: string } & Partial<Pick<Model<Api>, "inputLimits">>)
	| undefined;

const isPositiveNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value > 0;

// Copied catalog metadata alone does not mean the host enforces it.
function nativeImageBudget(model: ImageModel): { maxDimension: number | undefined } | undefined {
	const images: unknown = model?.inputLimits?.images;
	if (typeof images !== "object" || images === null || !hasNativeImageBudgetHost()) {
		return undefined;
	}
	if ("maxDimension" in images && isPositiveNumber(images.maxDimension)) {
		return { maxDimension: images.maxDimension };
	}
	return "maxBase64Bytes" in images && isPositiveNumber(images.maxBase64Bytes)
		? { maxDimension: undefined }
		: undefined;
}

export function hasNativeImageBudget(model: ImageModel): boolean {
	return nativeImageBudget(model) !== undefined;
}

function isClaude(model: ImageModel): boolean {
	return model?.api === "anthropic-messages" && model.id?.toLowerCase().includes("claude") === true;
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
	const { RequestFit } = await import("./anthropic-image-resize.ts");
	const fit = new RequestFit(
		payload,
		bytes,
		images,
		cache,
		codingAgent(),
		nativeImageBudget(model)?.maxDimension,
	);
	if (!fit.withoutImagesFits()) {
		return payload;
	}
	await fit.reduce();
	return payload;
}

export function prepareClaudeImages<T extends { role?: string; content?: unknown }>(
	model: ImageModel,
	messages: readonly T[],
	cache: ImageGuardCache = new ImageGuardCache(),
): Promise<T[] | undefined> | undefined {
	// Anthropic's image limits follow the model, not one provider name:
	// Claude behind cloudflare-ai-gateway or github-copilot hits the same
	// constraints as the direct route. The wire API alone is too broad a
	// gate, though: vercel-ai-gateway, kimi-coding, minimax, and others
	// speak anthropic-messages for non-Claude models whose limits differ,
	// so require a Claude model on that API (vercel namespaces ids as
	// "anthropic/claude-...", hence includes, not startsWith).
	if (!isClaude(model) || hasNativeImageBudget(model) || !messages.some(hasImageParts)) {
		return;
	}
	return import("./anthropic-image-resize.ts").then(({ resizeContextImages }) =>
		resizeContextImages(messages, cache, codingAgent()),
	);
}

function anthropicImageGuard(pi: ExtensionAPI): void {
	// A fresh instance per load keeps reloaded code from inheriting an older cache shape.
	const cache = new ImageGuardCache();
	shareImageCache(cache);
	const clearCache = () => cache.clear();
	pi.on("session_start", clearCache);
	pi.on("session_compact", clearCache);

	onReadOnlyContext(pi, (event, ctx) =>
		prepareClaudeImages(ctx.model, event.messages, cache)?.then((messages) =>
			messages === undefined ? undefined : { messages },
		),
	);
}

export default Object.assign(anthropicImageGuard, { supportsLiveSteering: true as const });
