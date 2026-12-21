import type {
	ContextEventResult,
	ContextWithSystemEvent,
	ExtensionAPI,
	ExtensionHandler,
	ProviderStreamEvent,
} from "@earendil-works/pi-coding-agent";

type DeepReadonly<T> = T extends readonly (infer Item)[]
	? readonly DeepReadonly<Item>[]
	: T extends object
		? { readonly [K in keyof T]: DeepReadonly<T[K]> }
		: T;
export type ReadonlyContext = DeepReadonly<ContextWithSystemEvent>;
type ContextHandler = ExtensionHandler<ReadonlyContext, DeepReadonly<ContextEventResult>>;

// Official Pi ignores the third argument. Fitch Pi shares the transcript and
// accepts replacements that reuse unchanged read-only messages.
export function onReadOnlyContext(pi: ExtensionAPI, handler: ContextHandler): void {
	const subscription: [ReadonlyContext["type"], ContextHandler, { readOnly: true }] = [
		"context_with_system",
		handler,
		{ readOnly: true },
	];
	Reflect.apply(pi.on.bind(pi), pi, subscription);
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
