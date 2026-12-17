import * as piAi from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	clientVideoCompanionNames,
	type ClientVideoDetails,
	collectClientVideoReferences,
	type ContextMessage,
	omitClientVideo,
} from "./watch-video-client-context.ts";
import type { ClientVideoSource } from "./watch-video-decode.ts";
import { hasModelApi, isClientVideoModel } from "./watch-video-guards.ts";
import type { VideoIngestionOptions } from "./watch-video-options.ts";
import type { ClientVideoRead } from "./watch-video-parts.ts";
import type { ClientVideoRoute } from "./watch-video-routes.ts";
import { metadataParameters, readParameters } from "./watch-video-schema.ts";
import type { FitVideoRead } from "./watch-video-wire-apply.ts";

type AttachClientVideo = {
	path: string;
	question: string;
	options: VideoIngestionOptions | undefined;
	thinkingIgnored: boolean;
	ctx: ExtensionContext;
	signal: AbortSignal | undefined;
};
type TextResult = { content: piAi.TextContent[]; details: undefined };
type ClientVideoAttachment =
	| { content: piAi.TextContent[]; details: ClientVideoDetails }
	| { delegate: true; reason?: Error };
type ClientVideo = {
	attach: (input: AttachClientVideo) => Promise<ClientVideoAttachment>;
	reset: () => void;
	context: (
		messages: readonly ContextMessage[],
		ctx: ExtensionContext,
	) => Promise<ContextMessage[] | undefined>;
	inject: (payload: unknown) => Promise<Record<string, unknown> | undefined>;
};

const clientVideoCallId = (id: string): string => id.split("|", 1)[0] ?? id;
const readNotice =
	"Video slice decoded. If its media has rolled out of context, use your observations. Do not reread just to keep all tiles in context.";
const tileReplay =
	"This partial tile is no longer attached. Combine its recorded observations and coverage with subsequent tiles. Do not alternate between crops to get them in context together; they cannot fit together. Report any unverified gaps.";
const noMedia = "No requested video media is available in this interval.";
const result = (text: string): TextResult => ({
	content: [{ type: "text" as const, text }],
	details: undefined,
});
const errorResult = (error: unknown) => ({
	...result(error instanceof Error ? error.message : "Could not read the local video."),
	isError: true,
});

export function createClientVideo(pi: ExtensionAPI, watchToolName: string): ClientVideo {
	// Official Pi and older Fitch Pi do not surface client video items as tool calls.
	const hostNames: unknown = Reflect.get(piAi, "OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES");
	const names = clientVideoCompanionNames;
	const supported =
		Array.isArray(hostNames) &&
		hostNames.length === names.length &&
		names.every((name, index) => hostNames[index] === name);
	const references = new Map<string, string>();
	const visible = new Map<string, ClientVideoDetails>();
	const sources = new Map<string, ClientVideoSource>();
	const reads = new Map<string, ClientVideoRead>();
	let readBytes = 0;
	let requestRoute: ClientVideoRoute | undefined;
	const pending = new Map<string, FitVideoRead>();

	const resolveRoute = async (ctx: ExtensionContext): Promise<ClientVideoRoute | undefined> => {
		const model = ctx.model;
		if (
			!supported ||
			!hasModelApi(model) ||
			!isClientVideoModel(model) ||
			ctx.modelRegistry.isUsingOAuth(model)
		) {
			return undefined;
		}
		const { resolveClientVideoRoute } = await import("./watch-video-routes.ts");
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		return resolveClientVideoRoute(model, auth, ctx.modelRegistry.isUsingOAuth(model));
	};

	let enabled = false;
	const routeFor = (ctx: ExtensionContext) =>
		enabled && names.every((name) => pi.getActiveTools().includes(name))
			? resolveRoute(ctx)
			: undefined;

	const sourceFor = async (
		id: string,
		signal: AbortSignal | undefined,
	): Promise<ClientVideoSource> => {
		const details = visible.get(id);
		if (details === undefined) {
			throw new Error("Unknown video reference. Call watch_video to attach the clip first.");
		}
		const { assertSameClientVideo, probeClientVideo } = await import("./watch-video-decode.ts");
		const cached = sources.get(id);
		if (cached !== undefined) {
			await assertSameClientVideo(cached);
			return cached;
		}
		const source = await probeClientVideo(details.path, signal, details.fps);
		if (source.videoId !== id) {
			throw new Error("The local video changed. Call watch_video again.");
		}
		sources.set(id, source);
		return source;
	};

	const remember = (id: string, read: ClientVideoRead, budget: number): void => {
		readBytes -= reads.get(id)?.bytes ?? 0;
		reads.delete(id);
		reads.set(id, read);
		readBytes += read.bytes;
		while (readBytes > budget) {
			const oldest = reads.entries().next().value;
			if (oldest === undefined) {
				break;
			}
			readBytes -= oldest[1].bytes;
			reads.delete(oldest[0]);
		}
	};

	if (supported) {
		// A failed continuation rebuilds the payload. Constructing it is not delivery.
		pi.on("message_end", ({ message }) => {
			if (
				message.role === "assistant" &&
				message.stopReason !== "error" &&
				message.stopReason !== "aborted"
			) {
				pending.clear();
			}
		});
		// Pi snapshots executable tools before the turn; registering in attach() is too late.
		const reconcile = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
			const available = (await resolveRoute(ctx)) !== undefined;
			if (available !== enabled) {
				registerCompanions(available ? "model-only" : "hidden");
				enabled = available;
			}
		};
		pi.on("session_start", reconcile);
		pi.on("model_select", reconcile);
		pi.on("before_agent_start", reconcile);
	}

	function registerCompanions(exposure: "model-only" | "hidden"): void {
		const hidden = {
			exposure,
			callers: ["model"] as const,
			prepareLoadout: () => ({ hiddenDeclarations: names }),
		};
		pi.registerTool({
			...hidden,
			name: names[0],
			label: "Read video metadata",
			description: "Read metadata for an attached video.",
			parameters: metadataParameters,
			async execute(_id, params, signal, _onUpdate, ctx) {
				try {
					if (requestRoute === undefined || (await routeFor(ctx)) === undefined) {
						throw new Error("Native video is unavailable on this route.");
					}
					return result(JSON.stringify((await sourceFor(params.video_id, signal)).metadata));
				} catch (error) {
					signal?.throwIfAborted();
					return errorResult(error);
				}
			},
		});
		pi.registerTool({
			...hidden,
			name: names[1],
			label: "Read video slice",
			description: "Read frames or audio from an attached video.",
			parameters: readParameters,
			executionMode: "sequential",
			async execute(id, params, signal, _onUpdate, ctx) {
				try {
					const route = requestRoute === undefined ? undefined : await routeFor(ctx);
					if (route === undefined) {
						throw new Error("Native video is unavailable on this route.");
					}
					const source = await sourceFor(params.video_id, signal);
					const { readClientVideo } = await import("./watch-video-decode.ts");
					const read = await readClientVideo(source, params, route.maxRequestBytes, signal);
					if (read === undefined) {
						return result(noMedia);
					}
					const callId = clientVideoCallId(id);
					remember(callId, read, route.maxRequestBytes);
					pending.set(callId, async (budget) => {
						try {
							signal?.throwIfAborted();
							const fitted = await readClientVideo(source, params, budget, signal);
							if (fitted !== undefined) {
								remember(callId, fitted, route.maxRequestBytes);
							}
							return fitted ?? noMedia;
						} catch (error) {
							// A later turn can replay a read whose original run was cancelled.
							if (signal?.aborted === true) {
								return "Video read cancelled. Retry this region separately.";
							}
							return error instanceof Error ? error.message : "Could not read the local video.";
						}
					});
					return result(read.tileNotice === undefined ? readNotice : tileReplay);
				} catch (error) {
					signal?.throwIfAborted();
					return errorResult(error);
				}
			},
		});
	}

	return {
		async attach({ path, question, options, thinkingIgnored, ctx, signal }) {
			const route = await routeFor(ctx);
			if (route === undefined) {
				return { delegate: true };
			}
			const { checkClientVideoDecoders, probeClientVideo } =
				await import("./watch-video-decode.ts");
			const missing = await checkClientVideoDecoders(signal);
			if (missing !== undefined) {
				return { delegate: true, reason: missing };
			}
			const { assertRouteSupportsVideoOptions } = await import("./watch-video-options.ts");
			const { videoFormatForPath } = await import("./watch-video-media.ts");
			assertRouteSupportsVideoOptions(route, "gpt-6.3-astra", options, "native");
			try {
				videoFormatForPath(path, route.formats);
			} catch {
				throw new Error(`Unsupported video container. Use ${route.formats.join(", ")}.`);
			}
			const source = await probeClientVideo(path, signal, options?.fps);
			sources.set(source.videoId, source);
			const details: ClientVideoDetails = {
				mode: "native",
				transport: "client_video",
				path: source.path,
				videoId: source.videoId,
				...(source.fps !== undefined ? { fps: source.fps } : {}),
			};
			const lines = [`Attached video ${source.videoId} for native video inspection.`];
			if (source.fps !== undefined) {
				lines.push(
					`Frame reads sample up to ${source.fps} fps without duplicating frames. Use short intervals for high rates.`,
				);
			}
			if (thinkingIgnored) {
				lines.push(
					"Note: thinking applies to delegated calls; pass model to run a delegated sub-call.",
				);
			}
			if (question !== "") {
				lines.push(`Focus: ${question}`);
			}
			return { ...result(lines.join("\n")), details };
		},
		reset(): void {
			requestRoute = undefined;
			pending.clear();
			references.clear();
			visible.clear();
			sources.clear();
			reads.clear();
			readBytes = 0;
		},
		async context(
			messages: readonly ContextMessage[],
			ctx: ExtensionContext,
		): Promise<ContextMessage[] | undefined> {
			references.clear();
			visible.clear();
			const attached = collectClientVideoReferences(messages, watchToolName);
			requestRoute = attached.size === 0 ? undefined : await routeFor(ctx);
			if (requestRoute !== undefined) {
				for (const [callId, details] of attached) {
					references.set(clientVideoCallId(callId), details.videoId);
					visible.set(details.videoId, details);
				}
			}
			return requestRoute === undefined ? omitClientVideo(messages, attached) : undefined;
		},
		async inject(payload: unknown): Promise<Record<string, unknown> | undefined> {
			if (requestRoute === undefined) {
				return undefined;
			}
			const { clientVideoAudioBudget, injectOpenAIClientVideo } =
				await import("./watch-video-wire-apply.ts");
			return await injectOpenAIClientVideo(
				payload,
				references,
				reads,
				{ bytes: requestRoute.maxRequestBytes, audio: clientVideoAudioBudget },
				pending,
			);
		},
	};
}
