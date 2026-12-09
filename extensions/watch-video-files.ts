import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { sanitizeErrorText } from "./watch-video-errors.ts";
import { parseGeminiDurationSeconds, RouteCapabilityError } from "./watch-video-options.ts";
import type { VideoFormat } from "./watch-video-routes.ts";

// Google Gemini Files API documented per-file ceiling: 2 GB.
// https://aistudio.google.com/docs/files
export const MAX_FILES_API_BYTES = 2_000_000_000;
export const FILES_API_CACHE_TTL_MS = 47 * 60 * 60 * 1000;
// Bounds best-effort DELETE cleanup on poll failure and session_shutdown (Google auto-expires after 48h).
const FILES_API_DELETE_TIMEOUT_MS = 5_000;
const FILES_API_BACKOFF_MS = [250, 500, 1000, 2000, 3000, 5000] as const;

export type UploadedVideoFile = {
	name: string;
	uri: string;
	format: VideoFormat;
	mimeType: string;
	bytes: number;
	durationSec?: number;
	uploadedAt: number;
	origin: string;
	authFingerprint: string;
	headers: Record<string, string>;
};

export type FilesAuthRegistry = Partial<
	Pick<ModelRegistry, "getApiKeyAndHeaders" | "getApiKeyForProvider">
>;

export type UploadVideoRequest = {
	path: string;
	format: VideoFormat;
	mimeType: string;
	wireMime: string;
	size: number;
	mtimeMs: number;
	model: Model<Api>;
	registry: FilesAuthRegistry;
	cache: UploadedVideoCache;
	signal: AbortSignal | undefined;
	bypassCache?: boolean;
	pollTimeoutMs?: number;
};

export type GoogleFilesAuth = {
	origin: string;
	headers: Record<string, string>;
	fingerprint: string;
};

type CleanupTarget = {
	name: string;
	origin: string;
	headers: Record<string, string>;
};

class InFlightUpload {
	readonly promise: Promise<UploadedVideoFile>;
	private readonly controller: AbortController;
	private waiters = 0;

	constructor(controller: AbortController, promise: Promise<UploadedVideoFile>) {
		this.controller = controller;
		this.promise = promise;
	}

	addWaiter(): void {
		this.waiters += 1;
	}

	releaseWaiter(didAbort: boolean): void {
		this.waiters -= 1;
		if (didAbort && this.waiters <= 0) {
			this.controller.abort();
		}
	}

	abort(): void {
		this.controller.abort();
	}
}

type ParsedFileResource = {
	name: string;
	uri: string;
	state: string;
	durationSec?: number;
	errorMessage?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isFresh = (entry: UploadedVideoFile, now = Date.now()): boolean =>
	now - entry.uploadedAt < FILES_API_CACHE_TTL_MS;

const abortError = (signal: AbortSignal | undefined): Error =>
	signal?.reason instanceof Error ? signal.reason : new Error("Aborted");

export class UploadedVideoCache {
	private readonly entries = new Map<string, UploadedVideoFile>();
	private readonly inFlight = new Map<string, InFlightUpload>();
	private readonly cleanupTargets = new Map<string, CleanupTarget>();

	get(key: string): UploadedVideoFile | undefined {
		const hit = this.entries.get(key);
		if (hit === undefined) {
			return undefined;
		}
		if (!isFresh(hit)) {
			this.entries.delete(key);
			return undefined;
		}
		return hit;
	}

	set(key: string, entry: UploadedVideoFile): void {
		this.entries.set(key, entry);
		this.trackCleanup(entry.name, entry.origin, entry.headers);
	}

	trackCleanup(name: string, origin: string, headers: Record<string, string>): void {
		this.cleanupTargets.set(name, { name, origin, headers });
	}

	untrackCleanup(name: string): void {
		this.cleanupTargets.delete(name);
	}

	getInFlight(key: string): InFlightUpload | undefined {
		return this.inFlight.get(key);
	}

	setInFlight(key: string, upload: InFlightUpload): void {
		this.inFlight.set(key, upload);
	}

	deleteInFlight(key: string, upload: InFlightUpload): void {
		if (this.inFlight.get(key) === upload) {
			this.inFlight.delete(key);
		}
	}

	deleteByUri(uri: string): void {
		for (const [key, entry] of this.entries) {
			if (entry.uri === uri) {
				this.entries.delete(key);
			}
		}
	}

	findByUri(uri: string, authFingerprint: string): UploadedVideoFile | undefined {
		for (const [key, entry] of this.entries) {
			if (entry.uri === uri && entry.authFingerprint === authFingerprint) {
				if (!isFresh(entry)) {
					this.entries.delete(key);
					return undefined;
				}
				return entry;
			}
		}
		return undefined;
	}

	clear(): void {
		for (const active of this.inFlight.values()) {
			active.abort();
		}
		this.inFlight.clear();
		this.entries.clear();
	}

	async cleanupAll(): Promise<void> {
		this.clear();
		const snapshot = [...this.cleanupTargets.values()];
		this.cleanupTargets.clear();
		await Promise.allSettled(
			snapshot.map((target) =>
				deleteUploadedFile(target.origin, target.name, target.headers).catch(() => undefined),
			),
		);
	}
}

const hasHeaderCaseInsensitive = (headers: Record<string, string>, name: string): boolean => {
	const lower = name.toLowerCase();
	return Object.keys(headers).some((key) => key.toLowerCase() === lower);
};

const hasGoogleAuthHeader = (headers: Record<string, string>): boolean =>
	hasHeaderCaseInsensitive(headers, "x-goog-api-key") ||
	hasHeaderCaseInsensitive(headers, "authorization");

const copyStringHeaders = (source: Record<string, unknown> | undefined): Record<string, string> => {
	const result: Record<string, string> = {};
	if (source === undefined) {
		return result;
	}
	for (const [key, value] of Object.entries(source)) {
		if (typeof value === "string") {
			result[key] = value;
		}
	}
	return result;
};

async function readRegistryAuth(
	registry: FilesAuthRegistry,
	model: Model<Api>,
): Promise<{ baseUrl: string; headers: Record<string, string>; apiKey?: string }> {
	if (typeof registry.getApiKeyAndHeaders === "function") {
		const resolved = await registry.getApiKeyAndHeaders(model);
		if (!resolved.ok) {
			throw new Error(`Unable to authenticate Gemini Files API upload: ${resolved.error}`);
		}
		const baseUrl =
			resolved.baseUrl !== undefined && resolved.baseUrl.length > 0
				? resolved.baseUrl
				: model.baseUrl;
		return {
			baseUrl,
			headers: copyStringHeaders(resolved.headers),
			...(resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {}),
		};
	}
	const apiKey =
		typeof registry.getApiKeyForProvider === "function"
			? await registry.getApiKeyForProvider(model.provider)
			: undefined;
	return { baseUrl: model.baseUrl, headers: {}, ...(apiKey !== undefined ? { apiKey } : {}) };
}

export async function resolveGoogleFilesAuth(
	registry: FilesAuthRegistry,
	model: Model<Api>,
): Promise<GoogleFilesAuth> {
	const { baseUrl, headers, apiKey } = await readRegistryAuth(registry, model);
	if (apiKey !== undefined && apiKey.length > 0 && !hasGoogleAuthHeader(headers)) {
		headers["x-goog-api-key"] = apiKey;
	}
	if (!hasGoogleAuthHeader(headers)) {
		throw new Error(
			"Gemini Files API upload requires a Google API key or authorization header for this model.",
		);
	}
	const parsed = URL.parse(baseUrl);
	if (parsed?.protocol !== "https:" || parsed.hostname !== "generativelanguage.googleapis.com") {
		throw new RouteCapabilityError(
			"Gemini Files API uploads are only supported on direct https://generativelanguage.googleapis.com routes.",
		);
	}
	const authMaterial = Object.entries(headers)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${k.toLowerCase()}=${v}`)
		.join("\n");
	const fingerprint = createHash("sha256").update(authMaterial).digest("hex").slice(0, 16);
	return { origin: parsed.origin, headers, fingerprint };
}

const extractDurationSec = (root: Record<string, unknown>): number | undefined =>
	isRecord(root.videoMetadata)
		? parseGeminiDurationSeconds(root.videoMetadata.videoDuration)
		: undefined;

const extractResourceError = (root: Record<string, unknown>): string | undefined =>
	isRecord(root.error) && typeof root.error.message === "string" ? root.error.message : undefined;

const parseFileResource = (body: unknown): ParsedFileResource => {
	const root = isRecord(body) && isRecord(body.file) ? body.file : body;
	if (!isRecord(root) || typeof root.name !== "string" || typeof root.uri !== "string") {
		throw new Error("Gemini Files API returned an unexpected file metadata response.");
	}
	const durationSec = extractDurationSec(root);
	const errorMessage = extractResourceError(root);
	return {
		name: root.name,
		uri: root.uri,
		state: typeof root.state === "string" ? root.state : "ACTIVE",
		...(durationSec !== undefined ? { durationSec } : {}),
		...(errorMessage !== undefined ? { errorMessage } : {}),
	};
};

async function deleteUploadedFile(
	origin: string,
	name: string,
	headers: Record<string, string>,
): Promise<boolean> {
	const cleanName = name.replace(/^\/+/u, "");
	const response = await fetch(`${origin}/v1beta/${cleanName}`, {
		method: "DELETE",
		headers,
		signal: AbortSignal.timeout(FILES_API_DELETE_TIMEOUT_MS),
	});
	return response.ok || response.status === 404;
}

async function deleteAndUntrack(
	cache: UploadedVideoCache,
	auth: GoogleFilesAuth,
	name: string,
): Promise<void> {
	try {
		const removed = await deleteUploadedFile(auth.origin, name, auth.headers);
		if (removed) {
			cache.untrackCleanup(name);
		}
	} catch {
		// Retain cleanup target so session_shutdown can retry deletion.
	}
}

async function readSanitizedErrorExcerpt(
	response: Response,
	extraSecrets: readonly string[],
): Promise<string> {
	try {
		const raw = await response.text();
		return sanitizeErrorText(raw, extraSecrets) ?? "";
	} catch {
		return "";
	}
}

function validateUploadUrl(rawUrl: string | null): string {
	if (rawUrl === null || rawUrl.trim().length === 0) {
		throw new Error("Gemini Files API start upload response omitted x-goog-upload-url.");
	}
	const parsed = URL.parse(rawUrl);
	if (parsed?.protocol !== "https:" || parsed.hostname !== "generativelanguage.googleapis.com") {
		throw new Error("Gemini Files API returned an unexpected upload URL host.");
	}
	return parsed.toString();
}

const authSecretValues = (auth: GoogleFilesAuth, extra?: string): string[] => {
	const values = Object.values(auth.headers);
	if (extra !== undefined) {
		values.push(extra);
	}
	return values;
};

async function startResumableUpload(
	auth: GoogleFilesAuth,
	meta: { path: string; size: number; wireMime: string },
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	const response = await fetch(`${auth.origin}/upload/v1beta/files`, {
		method: "POST",
		headers: {
			...auth.headers,
			"X-Goog-Upload-Protocol": "resumable",
			"X-Goog-Upload-Command": "start",
			"X-Goog-Upload-Header-Content-Length": String(meta.size),
			"X-Goog-Upload-Header-Content-Type": meta.wireMime,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ file: { display_name: basename(meta.path) } }),
		signal,
	});
	if (!response.ok) {
		const excerpt = await readSanitizedErrorExcerpt(response, authSecretValues(auth));
		throw new Error(
			`Gemini Files API upload start failed (HTTP ${String(response.status)})${excerpt.length > 0 ? `: ${excerpt}` : "."}`,
		);
	}
	return validateUploadUrl(response.headers.get("x-goog-upload-url"));
}

async function uploadResumableBody(
	uploadUrl: string,
	fileSpec: { path: string; size: number; mtimeMs: number },
	auth: GoogleFilesAuth,
	signal: AbortSignal,
): Promise<ParsedFileResource> {
	signal.throwIfAborted();
	const fileHandle = await open(fileSpec.path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await fileHandle.stat();
		if (!info.isFile() || info.size !== fileSpec.size || info.mtimeMs !== fileSpec.mtimeMs) {
			throw new Error("The video file changed while preparing the Gemini Files API upload.");
		}
		const bodyStream: unknown = fileHandle.readableWebStream();
		if (!(bodyStream instanceof ReadableStream)) {
			throw new Error("Node FileHandle.readableWebStream() did not return a ReadableStream.");
		}
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: {
				"Content-Length": String(fileSpec.size),
				"X-Goog-Upload-Offset": "0",
				"X-Goog-Upload-Command": "upload, finalize",
			},
			body: bodyStream,
			duplex: "half",
			signal,
		};
		const response = await fetch(uploadUrl, init);
		if (!response.ok) {
			const excerpt = await readSanitizedErrorExcerpt(response, authSecretValues(auth, uploadUrl));
			throw new Error(
				`Gemini Files API upload failed (HTTP ${String(response.status)})${excerpt.length > 0 ? `: ${excerpt}` : "."}`,
			);
		}
		return parseFileResource(await response.json());
	} finally {
		await fileHandle.close();
	}
}

async function pollFileStatusOnce(
	auth: GoogleFilesAuth,
	resourceName: string,
	secrets: readonly string[],
	signal: AbortSignal,
): Promise<ParsedFileResource> {
	const cleanName = resourceName.replace(/^\/+/u, "");
	const response = await fetch(`${auth.origin}/v1beta/${cleanName}`, {
		method: "GET",
		headers: auth.headers,
		signal,
	});
	if (!response.ok) {
		const excerpt = await readSanitizedErrorExcerpt(response, secrets);
		throw new Error(
			`Gemini Files API status poll failed (HTTP ${String(response.status)})${excerpt.length > 0 ? `: ${excerpt}` : "."}`,
		);
	}
	return parseFileResource(await response.json());
}

const assertActiveFileResource = (
	resource: ParsedFileResource,
	secrets: readonly string[],
): ParsedFileResource => {
	if (resource.state === "FAILED") {
		const sanitized = sanitizeErrorText(resource.errorMessage, secrets);
		const detail = sanitized !== undefined ? `: ${sanitized}` : ".";
		throw new Error(`Gemini Files API failed to process the video${detail}`);
	}
	if (resource.state !== "ACTIVE") {
		throw new Error(`Gemini Files API returned unexpected file state "${resource.state}".`);
	}
	return resource;
};

async function waitForActiveFile(
	auth: GoogleFilesAuth,
	initial: ParsedFileResource,
	signal: AbortSignal,
	pollTimeoutMs?: number,
): Promise<ParsedFileResource> {
	let resource = initial;
	const secrets = authSecretValues(auth);
	const timeoutSignal =
		resource.state === "PROCESSING" && pollTimeoutMs !== undefined
			? AbortSignal.timeout(pollTimeoutMs)
			: undefined;
	const pollSignal =
		timeoutSignal === undefined ? signal : AbortSignal.any([signal, timeoutSignal]);
	let attempt = 0;
	try {
		while (resource.state === "PROCESSING") {
			const ms = FILES_API_BACKOFF_MS[Math.min(attempt, FILES_API_BACKOFF_MS.length - 1)] ?? 5000;
			attempt += 1;
			await delay(ms, undefined, { signal: pollSignal });
			resource = await pollFileStatusOnce(auth, resource.name, secrets, pollSignal);
		}
	} catch (error) {
		if (timeoutSignal?.aborted === true) {
			throw new DOMException(
				"Timed out waiting for Gemini Files API to finish processing the video.",
				"TimeoutError",
			);
		}
		throw error;
	}
	return assertActiveFileResource(resource, secrets);
}

async function performUpload(
	request: UploadVideoRequest,
	auth: GoogleFilesAuth,
	cacheKey: string,
	signal: AbortSignal,
): Promise<UploadedVideoFile> {
	const uploadUrl = await startResumableUpload(
		auth,
		{ path: request.path, size: request.size, wireMime: request.wireMime },
		signal,
	);
	const initial = await uploadResumableBody(
		uploadUrl,
		{ path: request.path, size: request.size, mtimeMs: request.mtimeMs },
		auth,
		signal,
	);
	request.cache.trackCleanup(initial.name, auth.origin, auth.headers);
	let active: ParsedFileResource;
	try {
		active = await waitForActiveFile(auth, initial, signal, request.pollTimeoutMs);
	} catch (error) {
		await deleteAndUntrack(request.cache, auth, initial.name);
		throw error;
	}
	const entry: UploadedVideoFile = {
		name: active.name,
		uri: active.uri,
		format: request.format,
		mimeType: request.mimeType,
		bytes: request.size,
		...(active.durationSec !== undefined ? { durationSec: active.durationSec } : {}),
		uploadedAt: Date.now(),
		origin: auth.origin,
		authFingerprint: auth.fingerprint,
		headers: auth.headers,
	};
	request.cache.set(cacheKey, entry);
	return entry;
}

function awaitSharedUpload(
	shared: InFlightUpload,
	signal: AbortSignal | undefined,
): Promise<UploadedVideoFile> {
	if (signal?.aborted === true) {
		return Promise.reject(abortError(signal));
	}
	shared.addWaiter();
	let settled = false;
	const release = (didAbort: boolean): void => {
		if (settled) {
			return;
		}
		settled = true;
		shared.releaseWaiter(didAbort);
	};
	return new Promise<UploadedVideoFile>((resolvePromise, rejectPromise) => {
		const onAbort = (): void => {
			release(true);
			rejectPromise(abortError(signal));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		shared.promise
			.then((value) => {
				signal?.removeEventListener("abort", onAbort);
				release(false);
				resolvePromise(value);
			})
			.catch((error: unknown) => {
				signal?.removeEventListener("abort", onAbort);
				release(false);
				rejectPromise(error instanceof Error ? error : new Error(String(error)));
			});
	});
}

export async function uploadVideoToFilesApi(
	request: UploadVideoRequest,
): Promise<{ entry: UploadedVideoFile; cached: boolean }> {
	request.signal?.throwIfAborted();
	if (request.size > MAX_FILES_API_BYTES) {
		throw new RouteCapabilityError(
			`This video is ${request.size.toLocaleString("en-US")} bytes; Gemini Files API supports up to ${MAX_FILES_API_BYTES.toLocaleString("en-US")} bytes (2 GB). Trim or compress the video and try again.`,
		);
	}
	const auth = await resolveGoogleFilesAuth(request.registry, request.model);
	request.signal?.throwIfAborted();
	const cacheKey = `${request.path}\0${String(request.size)}\0${String(request.mtimeMs)}\0${auth.fingerprint}`;
	if (request.bypassCache !== true) {
		const hit = request.cache.get(cacheKey);
		if (hit !== undefined) {
			return { entry: hit, cached: true };
		}
		const existing = request.cache.getInFlight(cacheKey);
		if (existing !== undefined) {
			const entry = await awaitSharedUpload(existing, request.signal);
			return { entry, cached: true };
		}
	}
	const controller = new AbortController();
	const holder: { current?: InFlightUpload } = {};
	const promise = performUpload(request, auth, cacheKey, controller.signal).finally(() => {
		if (holder.current !== undefined) {
			request.cache.deleteInFlight(cacheKey, holder.current);
		}
	});
	// Prevent unhandled rejection if every caller aborts before the shared upload settles.
	promise.catch(() => undefined);
	const shared = new InFlightUpload(controller, promise);
	holder.current = shared;
	if (request.bypassCache !== true) {
		request.cache.setInFlight(cacheKey, shared);
	}
	const entry = await awaitSharedUpload(shared, request.signal);
	return { entry, cached: false };
}

export const isExpiredFileUriError = (error: unknown): boolean =>
	error instanceof Error &&
	/\b(?:403|404|PERMISSION_DENIED|NOT_FOUND)\b/iu.test(error.message) &&
	/\b(?:file|uri|not found|permission)\b/iu.test(error.message);
