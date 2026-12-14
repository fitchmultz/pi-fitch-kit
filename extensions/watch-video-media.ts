import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type * as fileType from "file-type";
import { type UploadedVideoCache, uploadVideoToFilesApi } from "./watch-video-files.ts";
import { RouteCapabilityError } from "./watch-video-options.ts";
import { checkVideoBudget, type VideoMediaSource, videoWireMime } from "./watch-video-parts.ts";
import type { VideoFile, VideoFormat, VideoRoute } from "./watch-video-routes.ts";

const HEADER_PROBE_BYTES = 65_536;

export const videoMimes = {
	mp4: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mpeg: "video/mpeg",
	avi: "video/x-msvideo",
	mkv: "video/x-matroska",
	wmv: "video/x-ms-wmv",
	"3gp": "video/3gpp",
	flv: "video/x-flv",
} satisfies Record<VideoFormat, string>;

export type ReadVideoRequest = {
	path: string;
	cwd: string;
	route: VideoRoute;
	question: string;
	signal: AbortSignal | undefined;
};

export type PrepareVideoMediaRequest = {
	path: string;
	cwd: string;
	route: VideoRoute;
	model: Model<Api>;
	registry: ModelRegistry;
	uploadedCache: UploadedVideoCache;
	overheadBytes: number;
	signal: AbortSignal | undefined;
	bypassUploadCache?: boolean;
	forceFilesApi?: boolean;
	pollTimeoutMs?: number;
};

export type PreparedVideoMedia = {
	source: VideoMediaSource;
	transport: "inline" | "files_api";
	resolvedPath: string;
	cachedUpload?: boolean;
	durationSec?: number;
};

export const isVideoFormat = (value: string): value is VideoFormat =>
	Object.hasOwn(videoMimes, value);

function canonicalFormat(value: string): string {
	switch (value) {
		case "m4v":
			return "mp4";
		case "mpg":
			return "mpeg";
		default:
			return value;
	}
}

export function videoFormatForPath(path: string, formats: readonly VideoFormat[]): VideoFormat {
	const format = canonicalFormat(extname(path).slice(1).toLowerCase());
	if (!isVideoFormat(format)) {
		throw new Error(
			"Use a video file with an MP4/M4V, MOV, WebM, MPEG/MPG, AVI, MKV, WMV, 3GP, or FLV extension.",
		);
	}
	if (!formats.includes(format)) {
		throw new RouteCapabilityError(
			`This route does not accept .${format} inline. Use ${formats.join(", ")}.`,
		);
	}
	return format;
}

let fileTypeModulePromise: Promise<typeof fileType> | undefined;

const loadFileType = (): Promise<typeof fileType> => {
	fileTypeModulePromise ??= import("file-type");
	return fileTypeModulePromise;
};

async function matchesFormat(bytes: Buffer, format: VideoFormat): Promise<boolean> {
	const { fileTypeFromBuffer } = await loadFileType();
	const detected = await fileTypeFromBuffer(bytes);
	const detectedFormat =
		detected?.mime === "video/x-ms-asf" ? "wmv" : canonicalFormat(detected?.ext ?? "");
	return detectedFormat === format;
}

const readSlice = (
	file: FileHandle,
	start: number,
	end: number,
	signal: AbortSignal | undefined,
): Promise<Buffer> =>
	buffer(
		file.createReadStream({
			start,
			end,
			autoClose: false,
			...(signal === undefined ? {} : { signal }),
		}),
	);

/** Validate and read a single bounded file from one descriptor. */
export async function readVideo({
	path,
	cwd,
	route,
	question,
	signal,
}: ReadVideoRequest): Promise<VideoFile> {
	const resolvedPath = resolve(cwd, path.replace(/^~(?=\/|$)/u, homedir()));
	const format = videoFormatForPath(resolvedPath, route.formats);

	const file = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size === 0) {
			throw new Error("The path must point to a non-empty, readable video file.");
		}
		checkVideoBudget(info.size, Buffer.byteLength(JSON.stringify(question)), route.maxRequestBytes);
		signal?.throwIfAborted();
		const bytes = await readSlice(file, 0, info.size - 1, signal);
		if (bytes.length !== info.size || !(await matchesFormat(bytes, format))) {
			throw new Error(
				`The file contents do not match .${format}. Check the file or export the video again.`,
			);
		}
		return { bytes, format, mimeType: videoMimes[format] };
	} finally {
		await file.close();
	}
}

async function readRemainingInline(
	file: FileHandle,
	header: Buffer,
	size: number,
	format: VideoFormat,
	signal: AbortSignal | undefined,
): Promise<Buffer> {
	const bytes =
		size === header.length
			? header
			: Buffer.concat([header, await readSlice(file, header.length, size - 1, signal)]);
	if (bytes.length !== size) {
		throw new Error(
			`The file contents changed while reading .${format}. Check the file and try again.`,
		);
	}
	return bytes;
}

async function uploadOversizedMedia(
	info: { size: number; mtimeMs: number },
	resolvedPath: string,
	format: VideoFormat,
	request: PrepareVideoMediaRequest,
): Promise<PreparedVideoMedia> {
	const mimeType = videoMimes[format];
	const { entry, cached } = await uploadVideoToFilesApi({
		path: resolvedPath,
		format,
		mimeType,
		wireMime: videoWireMime({ format, mimeType }, request.route.wire),
		size: info.size,
		mtimeMs: info.mtimeMs,
		model: request.model,
		registry: request.registry,
		cache: request.uploadedCache,
		signal: request.signal,
		bypassCache: request.bypassUploadCache === true,
		...(request.pollTimeoutMs !== undefined ? { pollTimeoutMs: request.pollTimeoutMs } : {}),
	});
	return {
		source: { kind: "file_uri", uri: entry.uri, format, mimeType, bytes: info.size },
		transport: "files_api",
		cachedUpload: cached,
		...(entry.durationSec !== undefined ? { durationSec: entry.durationSec } : {}),
		resolvedPath,
	};
}

/**
 * Validate a video file from one descriptor and prepare either inline bytes (fast path)
 * or a Gemini Files API upload (for oversized files up to 2 GB on direct Google routes).
 */
export async function prepareVideoMedia(
	request: PrepareVideoMediaRequest,
): Promise<PreparedVideoMedia> {
	const resolvedPath = resolve(request.cwd, request.path.replace(/^~(?=\/|$)/u, homedir()));
	const format = videoFormatForPath(resolvedPath, request.route.formats);
	const mimeType = videoMimes[format];

	let uploadInfo: { size: number; mtimeMs: number } | undefined;
	const file = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size === 0) {
			throw new Error("The path must point to a non-empty, readable video file.");
		}
		request.signal?.throwIfAborted();
		const probeLength = Math.min(info.size, HEADER_PROBE_BYTES);
		const header = await readSlice(file, 0, probeLength - 1, request.signal);
		if (header.length !== probeLength || !(await matchesFormat(header, format))) {
			throw new Error(
				`The file contents do not match .${format}. Check the file or export the video again.`,
			);
		}
		const fitsInline =
			request.forceFilesApi !== true &&
			Math.ceil(info.size / 3) * 4 + request.overheadBytes <= request.route.maxRequestBytes;
		if (fitsInline) {
			const bytes = await readRemainingInline(file, header, info.size, format, request.signal);
			return {
				source: { kind: "inline", video: { bytes, format, mimeType } },
				transport: "inline",
				resolvedPath,
			};
		}
		if (request.route.supportsFilesApi === true) {
			uploadInfo = { size: info.size, mtimeMs: info.mtimeMs };
		} else {
			checkVideoBudget(info.size, request.overheadBytes, request.route.maxRequestBytes);
			throw new RouteCapabilityError("Video exceeded route inline byte budget.");
		}
	} finally {
		await file.close();
	}
	return await uploadOversizedMedia(uploadInfo, resolvedPath, format, request);
}
