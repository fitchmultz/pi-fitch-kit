import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type * as Agent from "@earendil-works/pi-coding-agent";
import type * as Tui from "@earendil-works/pi-tui";

// Native Pi maps require() to the host's modules, including non-file aliases.
// The official bundled CLI exposes its peers only to Jiti imports, not resolve().
function entry(name: string): string | undefined {
	try {
		const url = import.meta.resolve(name);
		return url.startsWith("file:") ? fileURLToPath(url) : name;
	} catch {
		return undefined;
	}
}

const load = createRequire(import.meta.url);
const loadAgent: (id: string) => typeof Agent = load;
const loadTui: (id: string) => typeof Tui = load;
const loadConfig: (id: string) => Pick<typeof Agent, "getAgentDir"> = load;
let agent =
	entry("@earendil-works/pi-coding-agent") ?? (await import("@earendil-works/pi-coding-agent"));
let ui = entry("@earendil-works/pi-tui") ?? (await import("@earendil-works/pi-tui"));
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
