export const MESSAGE_ORIGIN_KINDS = [
	"human",
	"parent",
	"agent",
	"job",
	"automation",
	"extension",
	"pi",
	"client",
	"unknown",
] as const;

/** Structural match for @earendil-works/pi-ai's MessageOrigin across official and Fitch Pi hosts. */
export type MessageOrigin = {
	kind: (typeof MESSAGE_ORIGIN_KINDS)[number];
	name?: string;
};

export const HUMAN_ORIGIN: MessageOrigin = { kind: "human" };

export function isMessageOrigin(value: unknown): value is MessageOrigin {
	return (
		typeof value === "object" &&
		value !== null &&
		"kind" in value &&
		MESSAGE_ORIGIN_KINDS.some((kind) => kind === value.kind) &&
		(!("name" in value) || value.name === undefined || typeof value.name === "string")
	);
}

export function readMessageOrigin(message: object): MessageOrigin | undefined {
	if (!("origin" in message)) {
		return undefined;
	}
	return message.origin === undefined || isMessageOrigin(message.origin)
		? message.origin
		: { kind: "unknown" };
}

export function withOrigin<T extends object>(
	message: T,
	origin: MessageOrigin | undefined,
): T & { origin?: MessageOrigin } {
	return origin === undefined ? message : { ...message, origin };
}
