import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { detectHostCapabilities, resolveAgentDir } from "./host.ts";

export default function setupModels(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "fitch_setup_models",
		label: "Fitch Setup Models",
		description:
			"Check model routes and host support for changing directories, tool exposure, and compact view.",
		parameters: Type.Object(
			{
				routes: Type.Array(
					Type.String({
						description: "Exact provider/model routes, including user-named alternatives",
					}),
				),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, { routes }, _signal, _onUpdate, ctx) {
			const known = new Set(
				ctx.modelRegistry.getAll().map((model) => `${model.provider}/${model.id}`),
			);
			const available = new Map(
				ctx.modelRegistry.getAvailable().map((model) => [`${model.provider}/${model.id}`, model]),
			);
			const results = routes.map((route) => {
				const model = available.get(route);
				let sessionOnly = false;
				let extensionProvider = false;
				if (model !== undefined) {
					const { provider } = model;
					const { source } = ctx.modelRegistry.getProviderAuthStatus(provider);
					const config = ctx.modelRegistry.getRegisteredProviderConfig(provider);
					sessionOnly = source === "runtime";
					extensionProvider =
						model.api === "pi-virtual" ||
						ctx.modelRegistry.getRegisteredNativeProvider(provider) !== undefined ||
						(config !== undefined &&
							(config.models !== undefined ||
								config.apiKey !== undefined ||
								config.oauth !== undefined ||
								config.refreshModels !== undefined));
				}
				return {
					route,
					known: known.has(route),
					available: model !== undefined,
					sessionOnly,
					extensionProvider,
				};
			});
			const status = {
				projectTrusted: ctx.isProjectTrusted(),
				agentDir: resolveAgentDir(ctx),
				...detectHostCapabilities(),
				routes: results,
			};
			return {
				content: [{ type: "text", text: JSON.stringify(status) }],
				details: status,
			};
		},
	});
}
