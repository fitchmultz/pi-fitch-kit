import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveExecutionCwd } from "./execution-cwd.ts";
import { createClientVideo } from "./watch-video-client.ts";
import { omitClientVideoDeclarations } from "./watch-video-client-context.ts";
import type { VideoRuntime } from "./watch-video-runtime.ts";
import { parameters } from "./watch-video-schema.ts";

const name = "watch_video";

export default function watchVideo(pi: ExtensionAPI): void {
	const clientVideo = createClientVideo(pi, name);
	let runtime: VideoRuntime | undefined;
	async function getRuntime(): Promise<VideoRuntime> {
		const { createVideoRuntime } = await import("./watch-video-runtime.ts");
		runtime ??= createVideoRuntime(pi, clientVideo);
		return runtime;
	}

	pi.registerTool({
		exposure: "direct",
		name,
		label: "Watch video",
		description:
			"Inspect a local video in-session on supported routes, including GPT-6.3 Astra over OpenAI API-key or Cloudflare AI Gateway (automatic frame/audio reads, optional fps override). Oversized native frames split into adjacent full-resolution tiles; read the remaining crops one per turn. Otherwise delegates to Gemini 4 (default google/gemini-4-hydrogen, thinking 'medium'), including on ChatGPT sign-in and Codex. Gemini 3/4 defaults to high resolution. On supported Gemini 4 and 3.5+ routes, Gemini automatically chooses one pass or timeline navigation. Set start/end/fps/layers for static processing. Direct Google and Cloudflare AI Gateway's Google AI Studio routes upload auto, agentic and oversized clips via the Files API (up to 2 GB). Pass model to delegate explicitly.",
		parameters,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const resolvedCwd = resolveExecutionCwd(pi, ctx);
			if (!resolvedCwd.ok) {
				throw new Error(resolvedCwd.error);
			}
			const video = await getRuntime();
			return video.execute(toolCallId, params, signal, ctx, resolvedCwd.cwd);
		},
	});

	const resetInlineState = (): void => {
		clientVideo.reset();
		runtime?.reset();
	};
	pi.on("session_start", () => {
		resetInlineState();
		runtime?.uploaded.clear();
	});
	pi.on("session_tree", resetInlineState);
	pi.on("session_compact", resetInlineState);
	pi.on("session_shutdown", async () => {
		resetInlineState();
		await runtime?.uploaded.cleanupAll();
	});
	pi.on("context", async (event, ctx) => {
		const clientMessages = await clientVideo.context(event.messages, ctx);
		const messages = clientMessages ?? event.messages;
		// A resumed session can replay attachments before the first tool call.
		if (
			runtime === undefined &&
			messages.some((message) => message.role === "toolResult" && message.toolName === name)
		) {
			await getRuntime();
		}
		const rewritten = (await runtime?.context(messages, name, ctx)) ?? clientMessages;
		return rewritten === undefined ? undefined : { messages: rewritten };
	});
	pi.on("context_with_system", (event) => {
		const messages = omitClientVideoDeclarations(event.messages);
		return messages === undefined ? undefined : { messages };
	});
	pi.on("before_provider_request", (event, ctx) =>
		runtime === undefined ? clientVideo.inject(event.payload) : runtime.inject(event.payload, ctx),
	);
}
