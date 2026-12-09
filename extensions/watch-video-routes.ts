import { constants as bufferConstants } from "node:buffer";
import type { Api, Model } from "@earendil-works/pi-ai";

export type VideoFormat = "mp4" | "mov" | "webm" | "mpeg" | "avi" | "mkv" | "wmv" | "3gp" | "flv";

export type VideoRoute = {
	wire: "interactions" | "generate-content" | "converse" | "completions" | "responses" | "minimax";
	maxRequestBytes: number;
	formats: readonly VideoFormat[];
	supportsFilesApi?: boolean;
	isVertex?: boolean;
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

// OpenRouter /api/v1/models?input_modalities=video, checked 2026-11-25.
// Keep explicit IDs: the same model can be video-capable on its direct API and image-only here.
const openRouterVideoModels: ReadonlySet<string> = new Set([
	"amazon/nova-2-lite-v1",
	"bytedance-seed/seed-2-1-turbo",
	"bytedance-seed/seed-2.0-lite",
	"bytedance-seed/seed-2.0-mini",
	"elorian/glimpse",
	"google/gemini-2.5-flash",
	"google/gemini-2.5-flash-lite",
	"google/gemini-2.5-pro",
	"google/gemini-3-flash-preview",
	"google/gemini-3.1-flash-lite",
	"google/gemini-3.1-flash-lite-preview",
	"google/gemini-3.1-pro-preview",
	"google/gemini-3.1-pro-preview-customtools",
	"google/gemini-3.5-flash",
	"google/gemini-3.5-flash-lite",
	"google/gemini-3.6-flash",
	"google/gemini-3.7-flash",
	"google/gemini-3.8-flash",
	"google/gemini-4-argon",
	"google/gemini-4-carbon",
	"google/gemini-4-hydrogen",
	"google/gemini-4-neon",
	"google/gemini-omni-1.1-flash",
	"google/gemini-omni-1.2-flash",
	"google/gemma-4-26b-a4b-it",
	"google/gemma-4-26b-a4b-it:free",
	"google/gemma-4-31b-it",
	"google/gemma-4-31b-it:free",
	"inclusionai/ling-3.0-flash-vl",
	"meta/muse-ember",
	"meta/muse-spark-1.1",
	"meta/muse-spark-1.2",
	"meta/muse-spark-1.2-contributor",
	"meta/muse-spark-1.3",
	"meta/muse-spark-1.3-contributor",
	"meta/muse-spark-open",
	"meta/muse-wonder",
	"minimax/minimax-m3",
	"minimax/minimax-m3.1-flash",
	"moonshotai/kimi-k3",
	"moonshotai/kimi-k3.1-pro",
	"nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
	"nvidia/nemotron-3.5-super-vl",
	"nvidia/nemotron-3.5-super-vl:free",
	"perceptron/perceptron-mk1",
	"perceptron/perceptron-mk1.5",
	"qwen/qwen3.5-122b-a10b",
	"qwen/qwen3.5-27b",
	"qwen/qwen3.5-35b-a3b",
	"qwen/qwen3.5-397b-a17b",
	"qwen/qwen3.5-9b",
	"qwen/qwen3.5-flash-02-23",
	"qwen/qwen3.5-plus-02-15",
	"qwen/qwen3.5-plus-20260420",
	"qwen/qwen3.6-27b",
	"qwen/qwen3.6-35b-a3b",
	"qwen/qwen3.6-flash",
	"qwen/qwen3.6-plus",
	"qwen/qwen3.7-flash",
	"qwen/qwen3.8-27b",
	"qwen/qwen3.8-flash",
	"qwen/qwen3.8-max-0902",
	"qwen/qwen3.8-max-prime",
	"qwen/qwen3.8-omni-flash",
	"qwen/qwen4-max",
	"rekaai/reka-edge",
	"stepfun/step-3.7-flash",
	"stepfun/step-5-preview",
	"xiaomi/mimo-v2.6-flash",
	"xiaomi/mimo-v2.6-flash-mopd",
	"xiaomi/mimo-v2.6-pro",
	"xiaomi/mimo-v2.6-pro-ultraspeed",
	"z-ai/glm-4.6v",
	"z-ai/glm-5.3-flash",
	"z-ai/glm-5.3-flashx",
	"z-ai/glm-5.3-flashx-legal",
	"z-ai/glm-5v-turbo",
]);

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
const openRouterFormats: readonly VideoFormat[] = ["mp4", "mov", "webm", "mpeg"];
const minimaxFormats: readonly VideoFormat[] = ["mp4", "mov", "avi", "mkv"];
const alibabaFormats: readonly VideoFormat[] = ["mp4", "mov", "avi", "mkv", "flv", "wmv"];
const MB = 1_000_000;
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
		case "openai-responses":
			return (
				openRouterRoute(model, url) ??
				(api === "openai-completions" ? directCompletionsRoute(id, url) : undefined)
			);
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

function openRouterRoute(
	{ api, id, inputLimits }: VideoModel,
	{ hostname, pathname }: URL,
): VideoRoute | undefined {
	if (
		!/^(?:(?:us|eu)\.)?openrouter\.ai$/u.test(hostname) ||
		!/^\/api\/v1\/?$/u.test(pathname) ||
		!openRouterVideoModels.has(id)
	) {
		return undefined;
	}
	return {
		wire: api === "openai-responses" ? "responses" : "completions",
		maxRequestBytes: inputLimits?.maxRequestBytes ?? 10 * MB,
		formats: openRouterFormats,
	};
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
