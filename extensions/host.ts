import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type * as Agent from "@earendil-works/pi-coding-agent";
import type * as Tui from "@earendil-works/pi-tui";

function entry(name: string): string | undefined {
	try {
		const url = import.meta.resolve(name);
		return url.startsWith("file:") ? fileURLToPath(url) : name;
	} catch {
		return undefined;
	}
}

export async function resolveHostPeer<T extends object>(
	name: string,
	importPeer: () => Promise<T>,
	requiredExport: keyof T,
): Promise<T | string> {
	const resolved = entry(name);
	// Jiti's virtual modules are visible to import(), but not necessarily to
	// resolve(). Let native ESM reject when no physical peer exists so official
	// Pi's Jiti falls back to virtual-alias mode for both this module and its
	// lazy dynamic chunks.
	if (resolved === undefined) {
		return await importPeer();
	}
	if (typeof module === "object") {
		try {
			const imported = await importPeer();
			if (typeof imported[requiredExport] === "function") {
				return imported;
			}
		} catch {
			// Fall back to the synchronous loader below.
		}
	}
	if (resolved !== name) {
		// Fitch can map the alternate name to a virtual or physical host module.
		// Never substitute a separately installed legacy package.
		const alias = name.replace("@earendil-works/", "@mariozechner/");
		const mapped = entry(alias);
		if (mapped !== undefined && (mapped === alias || !mapped.includes("@mariozechner"))) {
			return mapped;
		}
	}
	return resolved;
}

const load = createRequire(import.meta.url);
const loadAgent: (id: string) => typeof Agent = load;
const loadTui: (id: string) => typeof Tui = load;
const loadConfig: (id: string) => Pick<typeof Agent, "getAgentDir"> = load;
let agent = await resolveHostPeer(
	"@earendil-works/pi-coding-agent",
	() => import("@earendil-works/pi-coding-agent"),
	"getAgentDir",
);
let ui = await resolveHostPeer(
	"@earendil-works/pi-tui",
	() => import("@earendil-works/pi-tui"),
	"visibleWidth",
);
let config: Pick<typeof Agent, "getAgentDir"> | undefined;

// Renderers, keyboard handlers and writer snapshots must stay synchronous.
export function codingAgent(): typeof Agent {
	if (typeof agent === "string") {
		agent = loadAgent(agent);
	}
	return agent;
}

export function tui(): typeof Tui {
	if (typeof ui === "string") {
		ui = loadTui(ui);
	}
	return ui;
}

export function getAgentDir(): string {
	if (config === undefined) {
		const headless = entry("@earendil-works/pi-coding-agent/headless");
		config = headless === undefined ? codingAgent() : loadConfig(headless);
	}
	return config.getAgentDir();
}

export function resolveAgentDir(
	ctx?: Agent.ExtensionContext | { readonly agentDir?: string | undefined },
): string {
	const candidate = ctx !== undefined && "agentDir" in ctx ? ctx.agentDir : undefined;
	return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : getAgentDir();
}

export function hasNativeImageBudgetHost(sdk?: object): boolean {
	try {
		const host = sdk ?? codingAgent();
		return (
			("supportsNativeImageBudget" in host && host.supportsNativeImageBudget === true) ||
			("applyRequestImageBudget" in host && typeof host.applyRequestImageBudget === "function")
		);
	} catch {
		return false;
	}
}

export function detectHostCapabilities(): {
	supportsBuiltinChangeWorkingDir: boolean;
	supportsToolExposure: boolean;
	supportsCompactView: boolean;
} {
	try {
		const host: Partial<typeof Agent> = codingAgent();
		const settings = host.SettingsManager?.prototype ?? {};
		return {
			// A standalone extension can replace the built-in in tool listings.
			supportsBuiltinChangeWorkingDir:
				"createChangeWorkingDirExtension" in host &&
				typeof host.createChangeWorkingDirExtension === "function",
			supportsToolExposure:
				"getToolExposure" in settings && typeof settings.getToolExposure === "function",
			supportsCompactView:
				"getCompactView" in settings && typeof settings.getCompactView === "function",
		};
	} catch {
		return {
			supportsBuiltinChangeWorkingDir: false,
			supportsToolExposure: false,
			supportsCompactView: false,
		};
	}
}
