import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function setupModels(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "fitch_setup_models",
		label: "Fitch Setup Models",
		description:
			"Check requested model routes and built-in working-directory support without starting another Pi process.",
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
				ctx.modelRegistry.getAvailable().map(({ provider, id }) => [`${provider}/${id}`, provider]),
			);
			const results = routes.map((route) => {
				const provider = available.get(route);
				return {
					route,
					known: known.has(route),
					available: provider !== undefined,
					sessionOnly:
						provider !== undefined &&
						ctx.modelRegistry.getProviderAuthStatus(provider).source === "runtime",
				};
			});
			const piHost = await import("@earendil-works/pi-coding-agent");
			const status = {
				projectTrusted: ctx.isProjectTrusted(),
				// Check host capability: a loaded standalone can replace the built-in in tool listings.
				supportsBuiltinChangeWorkingDir:
					typeof Reflect.get(piHost, "createChangeWorkingDirExtension") === "function",
				routes: results,
			};
			return {
				content: [{ type: "text", text: JSON.stringify(status) }],
				details: status,
			};
		},
	});
}
