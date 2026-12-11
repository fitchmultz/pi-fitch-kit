import { constants as bufferConstants } from "node:buffer";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";

export type VideoFormat = "mp4" | "mov" | "webm" | "mpeg" | "avi" | "mkv" | "wmv" | "3gp" | "flv";

export type VideoRoute = {
	wire: "interactions" | "generate-content" | "converse" | "completions" | "minimax";
	maxRequestBytes: number;
	formats: readonly VideoFormat[];
	supportsFilesApi?: boolean;
	isVertex?: boolean;
};

export type ClientVideoRoute = {
	wire: "openai-responses-video-read";
	maxRequestBytes: number;
	formats: readonly VideoFormat[];
};

export type VideoFile = {
	bytes: Buffer;
	format: VideoFormat;
	mimeType: string;
};

type VideoModel = Pick<Model<Api>, "baseUrl" | "id" | "inputLimits"> & {
	api: string;
	provider?: string;
};

// ExtensionContext provides Pi's registry model with an untyped API parameter.
export const hasModelApi = (model: ExtensionContext["model"]): model is Model<Api> =>
	typeof model?.api === "string";

const geminiModels = new Set([
	"gemini-2.5-flash",
	"gemini-2.5-flash-lite",
	"gemini-2.5-pro",
	"gemini-3-flash",
	"gemini-3-flash-preview",
	"gemini-3-pro",
	"gemini-3-pro-preview",
	"gemini-3.1-flash",
	"gemini-3.1-flash-lite",
	"gemini-3.1-flash-lite-preview",
	"gemini-3.1-pro",
	"gemini-3.1-pro-preview",
	"gemini-3.1-pro-preview-customtools",
	"gemini-3.5-flash",
	"gemini-3.5-flash-lite",
	"gemini-3.6-flash",
	"gemini-3.7-flash",
	"gemini-3.8-flash",
	"gemini-4-argon",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-pro-latest",
]);

const geminiFormats: readonly VideoFormat[] = [
	"mp4",
	"mov",
	"webm",
	"mpeg",
	"avi",
	"wmv",
	"3gp",
	"flv",
];
const converseFormats: readonly VideoFormat[] = [
	"mp4",
	"mov",
	"webm",
	"mpeg",
	"mkv",
	"wmv",
	"3gp",
	"flv",
];
const minimaxFormats: readonly VideoFormat[] = ["mp4", "mov", "avi", "mkv"];
const alibabaFormats: readonly VideoFormat[] = ["mp4", "mov", "avi", "mkv", "flv", "wmv"];
const MB = 1_000_000;
const MiB = 1024 * 1024;
// Use the GenerateContent inline part limit as a conservative budget for the encoded request.
// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/video-understanding#api-endpoint-and-context-window-limits
const vertexInlineBudget = 256 * MB;

/** The endpoint and wire API must agree. Google AI Ultra uses a separate OAuth transport. */
export function resolveVideoRoute(model: VideoModel | undefined): VideoRoute | undefined {
	if (model === undefined || model.provider === "google-ai-ultra") {
		return undefined;
	}
	const url = URL.parse(model.baseUrl);
	if (url?.protocol !== "https:") {
		return undefined;
	}
	const route = nativeRoute(model, url);
	if (route === undefined) {
		return undefined;
	}
	const modelLimit = model.inputLimits?.maxRequestBytes ?? route.maxRequestBytes;
	return { ...route, maxRequestBytes: Math.min(modelLimit, route.maxRequestBytes) };
}

export const isClientVideoModel = (model: VideoModel): boolean =>
	model.api === "openai-responses" &&
	/^(?:openai\/)?gpt-6\.3-astra$/u.test(model.id) &&
	model.provider !== "openai-codex" &&
	model.provider !== "chatgpt-rotate" &&
	model.provider !== "azure" &&
	model.provider !== "azure-openai-responses" &&
	model.provider !== "azure-openai";

type ClientVideoAuth = Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>;

const openAIKey = (value: string | undefined): boolean => /^sk-\S+$/u.test(value ?? "");
const gatewayKey = (value: string | undefined): boolean => /^(?!eyJ)\S+$/u.test(value ?? "");

const clientEndpoint = (url: URL | null): "direct" | "gateway" | undefined => {
	if (url === null || url.username + url.password + url.search + url.hash !== "") {
		return undefined;
	}
	if (url.origin === "https://api.openai.com" && /^\/v1\/?$/u.test(url.pathname)) {
		return "direct";
	}
	if (
		url.origin === "https://gateway.ai.cloudflare.com" &&
		/^\/v1\/[^/]+\/[^/]+\/openai\/?$/u.test(url.pathname)
	) {
		return "gateway";
	}
	return undefined;
};

function hasClientApiKey(
	auth: Extract<ClientVideoAuth, { ok: true }>,
	endpoint: "direct" | "gateway",
): boolean {
	const headers = Object.entries(auth.headers ?? {});
	const credential = (name: string) =>
		headers.find(([key]) => key.toLowerCase() === name)?.[1]?.replace(/^Bearer\s+/iu, "");
	const authorization = credential("authorization");
	if (endpoint === "direct") {
		return openAIKey(authorization ?? auth.apiKey);
	}
	return (
		(authorization === undefined || openAIKey(authorization)) &&
		(gatewayKey(credential("cf-aig-authorization") ?? auth.apiKey) || openAIKey(authorization))
	);
}

/** Fail closed on OAuth and use the effective endpoint, which auth can override. */
export function resolveClientVideoRoute(
	model: VideoModel,
	auth: ClientVideoAuth,
	usingOAuth: boolean,
): ClientVideoRoute | undefined {
	if (!isClientVideoModel(model) || !auth.ok || usingOAuth) {
		return undefined;
	}
	const endpoint = clientEndpoint(URL.parse(auth.baseUrl ?? model.baseUrl));
	if (endpoint === undefined || !hasClientApiKey(auth, endpoint)) {
		return undefined;
	}
	return {
		wire: "openai-responses-video-read",
		// Keep the direct request below 512 MiB, including the JSON envelope.
		maxRequestBytes: Math.min(
			endpoint === "direct" ? 511 * MiB : 32 * MiB,
			model.inputLimits?.maxRequestBytes ?? Infinity,
		),
		formats: [...new Set([...geminiFormats, ...converseFormats])],
	};
}

function nativeRoute(model: VideoModel, url: URL): VideoRoute | undefined {
	const { api, id } = model;
	switch (api) {
		case "google-interactions":
		case "google-generative-ai":
		case "google-vertex":
			return googleRoute(api, id, url);
		case "bedrock-converse-stream":
			return bedrockRoute(id, url);
		case "openai-completions":
			return directCompletionsRoute(id, url);
		case "anthropic-messages":
			return minimaxRoute(id, url);
		default:
			return undefined;
	}
}

function googleEndpoint(
	{ hostname, pathname }: URL,
	vertex: boolean,
): "gateway" | "direct" | undefined {
	if (hostname === "gateway.ai.cloudflare.com") {
		const providerPath = vertex
			? /^\/v1\/[^/]+\/[^/]+\/google-vertex-ai(?:\/|$)/u
			: /^\/v1\/[^/]+\/[^/]+\/google-ai-studio(?:\/|$)/u;
		return providerPath.test(pathname) ? "gateway" : undefined;
	}
	const direct = vertex
		? /^(?:(?:[a-z\d-]+|\{location\})-)?aiplatform\.googleapis\.com$/u.test(hostname)
		: hostname === "generativelanguage.googleapis.com";
	return direct ? "direct" : undefined;
}

export const cleanGeminiModelId = (id: string): string =>
	id.replace(/^(?:(?:publishers\/)?google\/(?:models\/)?|models\/)/u, "");

export const isGemini2Model = (modelId: string): boolean =>
	/^gemini-2(?:\.|$)/u.test(cleanGeminiModelId(modelId));

/** Models supporting Gemini's agentic video understanding and static content_layers. */
const geminiAgenticModels = new Set([
	"gemini-3.5-flash-lite",
	"gemini-3.6-flash",
	"gemini-3.8-flash",
	"gemini-4-argon",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-pro-latest",
]);

export const supportsGeminiAgenticVideo = (modelId: string): boolean => {
	const clean = cleanGeminiModelId(modelId);
	return geminiAgenticModels.has(clean) || clean.startsWith("gemini-4-");
};

function googleRoute(api: string, id: string, url: URL): VideoRoute | undefined {
	const model = cleanGeminiModelId(id);
	if (!geminiModels.has(model) && !/^gemini-robotics-er-2(?:\.\d+)?(?:-preview)?$/u.test(model)) {
		return undefined;
	}
	const vertex = api === "google-vertex";
	const endpoint = googleEndpoint(url, vertex);
	if (endpoint === undefined) {
		return undefined;
	}
	return {
		wire: api === "google-interactions" ? "interactions" : "generate-content",
		maxRequestBytes: Math.min(
			endpoint === "gateway" ? 32 * 1024 * 1024 : Infinity,
			vertex ? vertexInlineBudget : 100 * MB,
		),
		formats: geminiFormats,
		supportsFilesApi: endpoint === "direct" && !vertex,
		isVertex: vertex,
	};
}

function bedrockRoute(id: string, { hostname }: URL): VideoRoute | undefined {
	const model = id.replace(
		/^arn:aws(?:-cn|-us-gov)?:bedrock:[\w-]+:(?:\d*):(?:foundation-model|inference-profile)\//u,
		"",
	);
	const nova =
		/^(?:(?:us|eu|apac|global|ca|jp|au|in)\.)?amazon\.nova-(?:2-lite|lite|pro|premier)-v1:0$/u;
	const endpoint = /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/u;
	return endpoint.test(hostname) && nova.test(model)
		? { wire: "converse", maxRequestBytes: 25 * MB, formats: converseFormats }
		: undefined;
}

const directCompletions: ReadonlyArray<
	Omit<VideoRoute, "wire"> & { endpoint: RegExp; model: RegExp }
> = [
	{
		endpoint:
			/^(?:dashscope(?:-intl|-us)?|[a-z\d-]+\.[a-z\d-]+\.maas)\.aliyuncs\.com\/compatible-mode\/v1\/?$/u,
		model:
			/^qwen(?:-vl-(?:max|plus)|2\.5-vl-(?:3|7|32|72)b-instruct|3-vl-(?:plus|flash(?:-us)?|(?:8b|30b-a3b|32b|235b-a22b)-(?:instruct|thinking))|-omni-turbo|3(?:\.8)?-omni-flash|3\.5-omni-(?:flash|plus))(?:-latest|-20\d{2}-\d{2}-\d{2})?$/u,
		maxRequestBytes: 10 * MB,
		formats: alibabaFormats,
	},
	{
		endpoint: /^api\.moonshot\.(?:ai|cn)\/v1\/?$/u,
		model: /^(?:kimi-k3|kimi-k3\.1-pro(?:-highspeed)?)$/u,
		maxRequestBytes: 100 * 1024 * 1024,
		formats: ["mp4"],
	},
	{
		endpoint: /^(?:api\.z\.ai|open\.bigmodel\.cn)\/api\/(?:coding\/)?paas\/v4\/?$/u,
		model: /^glm-(?:4\.5v|5\.3-flashx?)$/u,
		maxRequestBytes: 200 * MB,
		formats: ["mp4", "mov", "mkv"],
	},
	{
		endpoint: /^api\.fireworks\.ai\/inference(?:\/v1)?\/?$/u,
		model: /^accounts\/fireworks\/models\/glm-5p3-flash$/u,
		// Fireworks does not publish an inline cap. Bound local base64 and JSON serialization.
		maxRequestBytes: bufferConstants.MAX_STRING_LENGTH,
		formats: ["mp4"],
	},
];

function directCompletionsRoute(id: string, { hostname, pathname }: URL): VideoRoute | undefined {
	const route = directCompletions.find(
		({ endpoint, model }) => endpoint.test(hostname + pathname) && model.test(id),
	);
	return (
		route && { wire: "completions", maxRequestBytes: route.maxRequestBytes, formats: route.formats }
	);
}

function minimaxRoute(id: string, { hostname, pathname }: URL): VideoRoute | undefined {
	return (hostname === "api.minimax.io" || hostname === "api.minimaxi.com") &&
		/^\/anthropic\/?$/u.test(pathname) &&
		/^minimax-m3(?:\.1-flash)?$/iu.test(id)
		? { wire: "minimax", maxRequestBytes: 64 * MB, formats: minimaxFormats }
		: undefined;
}
