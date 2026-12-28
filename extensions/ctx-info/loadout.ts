import { codingAgent } from "../host.ts";
import type {
	ExtensionAPI,
	ToolDefinition,
	ToolInfo,
	ToolLoadout,
} from "@earendil-works/pi-coding-agent";

type Schema = Pick<ToolInfo, "name" | "description" | "parameters">;
type Declaration = ToolLoadout["declared"][number];

function schema(tool: Schema, description = tool.description): Schema {
	return { name: tool.name, description, parameters: tool.parameters };
}

export function activeTools(pi: ExtensionAPI): ToolInfo[] {
	const active = new Set(pi.getActiveTools());
	return pi.getAllTools().filter((tool) => active.has(tool.name) && tool.exposure !== "hidden");
}

/** Use the host's builtin description builder before the first prepared request exists. */
export async function prepareCodemodePreview(
	pi: ExtensionAPI,
): Promise<ToolDefinition["prepareLoadout"]> {
	let prepare: ToolDefinition["prepareLoadout"];
	await codingAgent().createCodemodeExtension()({
		...pi,
		// Capture the declaration without installing a second Codemode lifecycle hook or renderer.
		on: () => () => undefined,
		registerMessageRenderer: () => undefined,
		registerTool: (tool) => {
			prepare = tool.prepareLoadout;
		},
	});
	return prepare;
}

function callable(tool: ToolInfo, active: ReadonlySet<string>): boolean {
	if ("callers" in tool && Array.isArray(tool.callers) && !tool.callers.includes("tools")) {
		return false;
	}
	return (
		tool.exposure === "deferred" ||
		tool.exposure === "codemode" ||
		(tool.exposure === "direct" && active.has(tool.name))
	);
}

export function previewTools(
	pi: ExtensionAPI,
	hidden: readonly string[],
	prepareCodemode: ToolDefinition["prepareLoadout"],
): Schema[] {
	const tools = activeTools(pi);
	const visible = tools.filter((tool) => !hidden.includes(tool.name));
	if (
		!prepareCodemode ||
		!tools.some((tool) => tool.name === "codemode" && tool.sourceInfo.source === "builtin")
	) {
		return visible.map((tool) => schema(tool));
	}
	const all = pi.getAllTools();
	const byName = new Map(all.map((tool) => [tool.name, tool]));
	const activeNames = new Set(tools.map((tool) => tool.name));
	// The builtin prepareLoadout reads declaration metadata and never executes tools.
	const declare = (tool: ToolInfo): Declaration => ({
		...tool,
		label: tool.name,
		execute: () => Promise.reject(new Error("A context preview cannot run tools")),
	});
	const changes = prepareCodemode({
		declared: tools.map(declare),
		registered: all.map(declare),
		callable: all.filter((tool) => callable(tool, activeNames)).map(declare),
		getExposure: (name) => byName.get(name)?.exposure ?? "hidden",
		getNamespace: (name) => byName.get(name)?.namespace,
		getPromptGuidelines: (name) => byName.get(name)?.promptGuidelines ?? [],
	});
	return visible
		.filter((tool) => changes?.hiddenDeclarations?.includes(tool.name) !== true)
		.map((tool) => schema(tool, changes?.descriptions?.[tool.name]));
}
