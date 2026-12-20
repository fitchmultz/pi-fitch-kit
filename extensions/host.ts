import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type * as Agent from "@earendil-works/pi-coding-agent";
import type * as Tui from "@earendil-works/pi-tui";

// Resolve through Pi's ESM aliases: official Pi's Jiti and the import-only SDK
// export give us files. The bundled loader also maps non-file aliases in require().
function entry(name: string): string {
	const url = import.meta.resolve(name);
	return url.startsWith("file:") ? fileURLToPath(url) : name;
}

const agentEntry = entry("@earendil-works/pi-coding-agent");
const tuiEntry = entry("@earendil-works/pi-tui");
const load = createRequire(import.meta.url);
const loadAgent: (id: string) => typeof Agent = load;
const loadTui: (id: string) => typeof Tui = load;
const loadConfig: (id: string) => Pick<typeof Agent, "getAgentDir"> = load;
let agent: typeof Agent | undefined;
let ui: typeof Tui | undefined;
let config: Pick<typeof Agent, "getAgentDir"> | undefined;

// Renderers, keyboard handlers and writer snapshots must stay synchronous.
export function codingAgent(): typeof Agent {
	agent ??= loadAgent(agentEntry);
	return agent;
}

export function tui(): typeof Tui {
	ui ??= loadTui(tuiEntry);
	return ui;
}

export function getAgentDir(): string {
	if (config === undefined) {
		let configEntry;
		try {
			configEntry = entry("@earendil-works/pi-coding-agent/headless");
		} catch {
			// Official Pi has one SDK and has already loaded it.
			configEntry = agentEntry;
		}
		config = loadConfig(configEntry);
	}
	return config.getAgentDir();
}
