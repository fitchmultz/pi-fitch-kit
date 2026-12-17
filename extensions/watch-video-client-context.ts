import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import type { ClientVideoReference } from "./watch-video-decode.ts";
import { isOptionalValidFps, isRecord } from "./watch-video-options.ts";

export type ContextMessage = ContextEvent["messages"][number];

export type ClientVideoDetails = ClientVideoReference & {
	mode: "native";
	transport: "client_video";
};

const isClientVideoDetails = (value: unknown): value is ClientVideoDetails =>
	isRecord(value) &&
	value.mode === "native" &&
	value.transport === "client_video" &&
	isOptionalValidFps(value.fps) &&
	typeof value.path === "string" &&
	typeof value.videoId === "string" &&
	/^video_[a-f0-9]{32}$/u.test(value.videoId);

export function collectClientVideoReferences(
	messages: readonly ContextMessage[],
	watchToolName: string,
): Map<string, ClientVideoDetails> {
	const attached = new Map<string, ClientVideoDetails>();
	for (const message of messages) {
		if (
			message.role === "toolResult" &&
			message.toolName === watchToolName &&
			!message.isError &&
			isClientVideoDetails(message.details)
		) {
			attached.set(message.toolCallId, message.details);
		}
	}
	return attached;
}

export const clientVideoCompanionNames = ["video_metadata_call", "video_read_call"] as const;

const isClientVideoCompanion = (name: string): boolean =>
	clientVideoCompanionNames.some((companion) => companion === name);

function withoutClientVideoCompanions<T extends { name: string }>(
	tools: T[] | undefined,
): T[] | undefined {
	return tools?.some(({ name }) => isClientVideoCompanion(name)) === true
		? tools.filter(({ name }) => !isClientVideoCompanion(name))
		: tools;
}

/** Replay never declares the companions as functions; Astra gets the native video_read tool. */
export function omitClientVideoDeclarations(
	messages: readonly ContextMessage[],
): ContextMessage[] | undefined {
	let changed = false;
	const rewritten: ContextMessage[] = [];
	for (const message of messages) {
		if (message.role === "system") {
			const toolsAdded = withoutClientVideoCompanions(message.toolsAdded);
			const toolsRemoved = withoutClientVideoCompanions(message.toolsRemoved);
			if (toolsAdded !== message.toolsAdded || toolsRemoved !== message.toolsRemoved) {
				changed = true;
				rewritten.push({
					...message,
					toolsAdded: toolsAdded ?? [],
					toolsRemoved: toolsRemoved ?? [],
				});
				continue;
			}
		}
		rewritten.push(message);
	}
	return changed ? rewritten : undefined;
}

function omitCompanionCalls(message: AssistantMessage): AssistantMessage | undefined {
	const content = message.content.filter(
		(block) => block.type !== "toolCall" || !isClientVideoCompanion(block.name),
	);
	if (content.length === message.content.length) {
		return message;
	}
	return content.length > 0 ? { ...message, content } : undefined;
}

/** Remove both halves of the client-video protocol when the current request cannot use it. */
export function omitClientVideo(
	messages: readonly ContextMessage[],
	attached: ReadonlyMap<string, ClientVideoDetails>,
): ContextMessage[] | undefined {
	const rewritten: ContextMessage[] = [];
	let changed = false;
	for (const message of messages) {
		if (message.role === "assistant") {
			const assistant = omitCompanionCalls(message);
			if (assistant !== message) {
				changed = true;
			}
			if (assistant !== undefined) {
				rewritten.push(assistant);
			}
			continue;
		}
		if (message.role === "toolResult" && isClientVideoCompanion(message.toolName)) {
			changed = true;
			continue;
		}
		if (message.role === "toolResult" && attached.has(message.toolCallId)) {
			changed = true;
			rewritten.push({
				...message,
				content: [
					{
						type: "text",
						text: "Video is not attached on this route. Call watch_video again for delegated analysis.",
					},
				],
			});
		} else {
			rewritten.push(message);
		}
	}
	return changed ? rewritten : undefined;
}
