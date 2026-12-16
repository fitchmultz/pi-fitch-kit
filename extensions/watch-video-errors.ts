import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isRecord } from "./watch-video-options.ts";
import type { VideoRoute } from "./watch-video-routes.ts";
import { isUnknownArray } from "./watch-video-wire-apply.ts";

const maxErrorExcerptChars = 300;
const minClipPrefixChars = 8;
const minClipSubstringChars = 12;

export class TransientVideoError extends Error {}
export class ExpiredFileUriError extends Error {}

// Pi emits these diagnostics locally when the body ends without interaction.completed.
const isInteractionsEof = (message: unknown): boolean =>
	message === "Google Interactions stream ended before a terminal response event" ||
	message === "Google stream ended before interaction.completed";

export function isInterruptedVideoStream(
	response: AssistantMessage,
	reportedCode: string | undefined,
): boolean {
	return (
		response.api === "google-interactions" &&
		response.stopReason === "error" &&
		reportedCode === undefined &&
		response.rawStopReason === undefined &&
		isInteractionsEof(response.errorMessage)
	);
}

// Interactions uses snake_case HTTP names and deadline_exceeded for a 504.
// https://aistudio.google.com/docs/api-errors
const transientCodes = new Set([
	"502",
	"503",
	"504",
	"bad_gateway",
	"service_unavailable",
	"gateway_timeout",
	"deadline_exceeded",
]);
export const isTransientStatus = (status: number | string): boolean =>
	transientCodes.has(String(status).toLowerCase());

const providerHttpCode = (raw: string): string | undefined =>
	/(?:^|\bHTTP(?:\/[\d.]+)?\s+|\bAPI error\s*\(|\b(?:status(?:\s+code)?|code)["':=\s]+)([45]\d{2})\b/iu.exec(
		raw,
	)?.[1] ?? /\(([45]\d{2})\)\s*$/u.exec(raw)?.[1];

function errorCode(error: unknown): string | undefined {
	if (!isRecord(error)) {
		return undefined;
	}
	const code = error.code ?? error.status ?? error.type;
	return typeof code === "number" || (typeof code === "string" && code !== "")
		? String(code)
		: undefined;
}

// A missing upstream status is terminal: neither the Bedrock wrapper nor the prose can replace it.
function modelStreamCode({ originalStatusCode }: Record<string, unknown>): string {
	return typeof originalStatusCode === "number" ? String(originalStatusCode) : "";
}

function interactionErrorCode(error: unknown): string | undefined {
	// An explicit error frame isn't EOF, even if its text matches Pi's diagnostic.
	return (
		errorCode(error) ?? (isRecord(error) && isInteractionsEof(error.message) ? "error" : undefined)
	);
}

/** Capture failures before Pi converts stream events into display messages. */
export function streamFailureCode(wire: VideoRoute["wire"], event: unknown): string | undefined {
	if (!isRecord(event)) {
		return undefined;
	}
	if (wire === "converse" && isRecord(event.modelStreamErrorException)) {
		return modelStreamCode(event.modelStreamErrorException);
	}
	if (wire === "interactions") {
		if (event.event_type === "error") {
			return interactionErrorCode(event.error);
		}
		if (event.event_type === "interaction.completed" && isRecord(event.interaction)) {
			const { errors } = event.interaction;
			return isUnknownArray(errors) ? interactionErrorCode(errors[0]) : undefined;
		}
	}
	return undefined;
}

/** GenAI and Anthropic throw before the event hook, retaining the error envelope as JSON. */
function sdkErrorCode(api: string, raw: string): string | undefined {
	if (api !== "google-generative-ai" && api !== "google-vertex" && api !== "anthropic-messages") {
		return undefined;
	}
	const body = raw.replace(/^got status: \w+\. /u, "");
	if (!body.startsWith("{")) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(body);
		return isRecord(parsed) ? errorCode(parsed.error) : undefined;
	} catch {
		return undefined;
	}
}

function analysisCode(response: AssistantMessage): string {
	if (response.api === "bedrock-converse-stream") {
		const details = response.diagnostics?.findLast(
			(d) => d.type === "bedrock_response_failure",
		)?.details;
		if (details?.errorCode === "ModelStreamErrorException") {
			return modelStreamCode(details);
		}
		if (typeof details?.status === "number") {
			return String(details.status);
		}
	}
	// A final error frame can follow a candidate's finish reason (even STOP).
	return sdkErrorCode(response.api, response.errorMessage ?? "") ?? normalizedErrorCode(response);
}

function normalizedErrorCode(response: AssistantMessage): string {
	const raw = response.errorMessage ?? "";
	const reason = response.rawStopReason ?? "";
	// Only Interactions uses this field for a structured failure code.
	if (
		response.api === "google-interactions" &&
		/^[\w.-]+$/u.test(reason) &&
		!["failed", "error"].includes(reason)
	) {
		return reason;
	}
	return (
		providerHttpCode(reason) ??
		providerHttpCode(raw) ??
		/\b(?:service_unavailable|permission_denied|not_found)\b/iu.exec(`${reason} ${raw}`)?.[0] ??
		""
	);
}

export function analysisErrorType(
	response: AssistantMessage,
	reportedCode: string | undefined,
): new (message: string) => Error {
	if (response.stopReason !== "error") {
		return Error;
	}
	const code = reportedCode ?? analysisCode(response);
	if (isTransientStatus(code)) {
		return TransientVideoError;
	}
	if (
		/^(?:403|404|PERMISSION_DENIED|NOT_FOUND)$/iu.test(code) &&
		/\b(?:file|uri|not found|permission)\b/iu.test(response.errorMessage ?? "")
	) {
		return ExpiredFileUriError;
	}
	return Error;
}

function collectRawErrorTokens(
	raw: string,
	pushUnique: (token: string | undefined) => void,
): string | undefined {
	pushUnique(providerHttpCode(raw));
	const stopMatch =
		/\b(?:Provider (?:stopped with|finish_reason)|prompt blocked):\s*([A-Za-z][A-Za-z0-9_.-]{0,63})\b/iu.exec(
			raw,
		);
	pushUnique(stopMatch?.[1]);
	const apiCodeMatch =
		/\b((?!TYPE_)[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)*_error)\b/u.exec(raw);
	pushUnique(apiCodeMatch?.[1]);
	return /\bstatus:\s*([a-z][a-z0-9_-]*)\b/iu.exec(raw)?.[1];
}

function extractProviderErrorCode(
	raw: string | undefined,
	rawStopReason?: string,
): string | undefined {
	const parts: string[] = [];
	const pushUnique = (token: string | undefined): void => {
		if (token !== undefined && token !== "" && !parts.includes(token)) {
			parts.push(token);
		}
	};
	if (rawStopReason !== undefined && /^[A-Za-z0-9_.-]{1,64}$/u.test(rawStopReason)) {
		pushUnique(rawStopReason);
	}
	if (raw !== undefined) {
		const streamStatus = collectRawErrorTokens(raw, pushUnique);
		if (parts.length === 0 && streamStatus !== undefined) {
			parts.push(`status: ${streamStatus}`);
		}
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

export function redactCredentials(text: string, extraSecrets?: readonly string[]): string {
	let redacted = text
		.replace(/\bBearer\s+(?:[A-Za-z0-9._~+/=-]{4,}|\[redacted\])/giu, "Bearer [redacted]")
		.replace(
			/([?&](?:api_?key|key|token|access_token|x-goog-api-key|upload_id)=)[^&\s"',;}\]]+/giu,
			"$1[redacted]",
		)
		.replace(
			/(\b(?:authorization|x-goog-api-key|x-api-key|cf-aig-authorization|api[_-]?key|upload_id)\b\s*[:=]\s*["']?)(?:Bearer\s+)?(?:\[redacted\]|[^\s"',;}\]]+)/giu,
			"$1[redacted]",
		)
		.replace(
			/\b(?:sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|xai-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,})\b/gu,
			"[redacted]",
		);
	if (extraSecrets !== undefined) {
		for (const secret of extraSecrets) {
			if (secret.length >= 4) {
				redacted = redacted.replaceAll(secret, "[redacted]");
			}
		}
	}
	return redacted;
}

export function sanitizeErrorText(
	raw: string | undefined,
	extraSecrets?: readonly string[],
	maxChars = 240,
): string | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const cleaned = redactCredentials(raw, extraSecrets)
		.replace(/[\s\u0000-\u001f\u007f]+/gu, " ")
		.replace(/\[redacted\](?: \[redacted\])+/gu, "[redacted]")
		.trim();
	if (cleaned.length === 0) {
		return undefined;
	}
	if (cleaned.length <= maxChars) {
		return cleaned;
	}
	return `${cleaned
		.slice(0, maxChars - 1)
		.trimEnd()
		.toWellFormed()}…`;
}

function matchesClipSample(token: string, clipBase64: string): boolean {
	if (clipBase64.length === 0 || token === "redacted") {
		return false;
	}
	const normalized = token.replace(/\\\//gu, "/");
	if (normalized.length >= minClipPrefixChars && clipBase64.startsWith(normalized)) {
		return true;
	}
	return normalized.length >= minClipSubstringChars && clipBase64.includes(normalized);
}

function redactMediaTokens(text: string, videoBytes: Buffer | undefined): string {
	const clipBase64 = videoBytes === undefined ? "" : videoBytes.toString("base64");
	return text
		.replace(/\bdata:[^;,\s"']+;base64,(?:[A-Za-z0-9+/=]|\\\/)*/giu, "[redacted]")
		.replace(/(?:[A-Za-z0-9+/=]|\\\/){8,}/gu, (token) =>
			token.length >= 128 || matchesClipSample(token, clipBase64) ? "[redacted]" : token,
		);
}

function sanitizeProviderErrorMessage(
	raw: string | undefined,
	videoBytes: Buffer | undefined,
): string | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const cleaned = redactMediaTokens(redactCredentials(raw), videoBytes)
		.replace(/[\s\u0000-\u001f\u007f]+/gu, " ")
		.replace(/\[redacted\](?: \[redacted\])+/gu, "[redacted]")
		.trim();
	if (cleaned.length === 0) {
		return undefined;
	}
	if (cleaned.length <= maxErrorExcerptChars) {
		return cleaned;
	}
	return `${cleaned
		.slice(0, maxErrorExcerptChars - 1)
		.trimEnd()
		.toWellFormed()}…`;
}

export function formatProviderErrorDetail(
	raw: string | undefined,
	rawStopReason: string | undefined,
	videoBytes: Buffer | undefined,
): string | undefined {
	const code = extractProviderErrorCode(raw, rawStopReason);
	const excerpt = sanitizeProviderErrorMessage(raw, videoBytes);
	if (code === undefined) {
		return excerpt;
	}
	if (excerpt === undefined || excerpt === code) {
		return code;
	}
	if (excerpt.startsWith(`${code} `) || excerpt.startsWith(`${code}:`)) {
		return excerpt;
	}
	return `${code}: ${excerpt}`;
}
