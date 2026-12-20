import type {
	ContextEventResult,
	ContextWithSystemEvent,
	ExtensionAPI,
	ExtensionHandler,
	ProviderStreamEvent,
} from "@earendil-works/pi-coding-agent";

// Official Pi ignores the extra argument. Keep the native event and handler
// types on both hosts, without requiring the fork's registration overloads.
export function onReadOnlyContext(
	pi: ExtensionAPI,
	handler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult>,
): void {
	const on: (
		event: "context_with_system",
		listener: typeof handler,
		options: { readOnly: true },
	) => void = pi.on.bind(pi);
	on("context_with_system", handler, { readOnly: true });
}

export function onProviderStream(
	pi: ExtensionAPI,
	providers: string[],
	handler: ExtensionHandler<ProviderStreamEvent>,
): void {
	const on: (
		event: "provider_stream_event",
		listener: typeof handler,
		options: { providers: string[] },
	) => void = pi.on.bind(pi);
	on("provider_stream_event", handler, { providers });
}
