import type { resizeImage } from "@earendil-works/pi-coding-agent";
export * from "./anthropic-image-types.ts";

// ponytail: Retain up to 128 MiB of estimated source/result storage, not every
// historical image. Larger requests reuse a bounded snapshot; raise the byte
// budget only with measured memory headroom, never restore an entry-count cap.
const MAX_CACHE_BYTES = 128 * 1024 * 1024;

export type Resized = Awaited<ReturnType<typeof resizeImage>>;
export type CachedImage = { mimeType: string; pending: Promise<Resized>; bytes: number };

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
