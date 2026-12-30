import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SEARCH_TRIGGER } from "./search-guard-trigger.ts";
import { extractShellCall } from "./shell-call.ts";

export async function inspectSearchCommand(command: string): Promise<string | undefined> {
	if (!SEARCH_TRIGGER.test(command)) {
		return undefined;
	}
	try {
		const inspector = await import("./search-guard-inspect.ts");
		return inspector.inspectTriggeredSearchCommand(command);
	} catch {
		// This guard is workflow guidance. If we can't establish what will run, let it pass.
		return undefined;
	}
}

export default function searchGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event) => {
		const shell = extractShellCall(event.toolName, event.input);
		if (shell === undefined) {
			return;
		}
		const reason = await inspectSearchCommand(shell.command);
		return reason === undefined ? undefined : { block: true, reason };
	});
}
