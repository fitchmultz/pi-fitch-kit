import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerGrillMe } from "./ask-question/grill-me.ts";
import { createQuestionObserver } from "./ask-question/question-observer.ts";
import { createAskQuestionTool } from "./ask-question/tool.ts";
import { isDelegatedSubagent } from "./delegated-subagent.ts";

function askQuestion(pi: ExtensionAPI): void {
	const observer = createQuestionObserver(pi);
	const tool = createAskQuestionTool(pi, observer);
	pi.registerTool(tool);
	let hidden = false;
	const reconcileExposure = (_event: unknown, ctx: ExtensionContext): void => {
		// The child runtime owns tool exposure for fresh and forked delegated sessions.
		if (isDelegatedSubagent(ctx)) {
			return;
		}
		const shouldHide = !ctx.hasUI;
		if (shouldHide !== hidden) {
			hidden = shouldHide;
			pi.registerTool(hidden ? { ...tool, exposure: "hidden" } : tool);
		}
	};
	pi.on("session_start", reconcileExposure);
	pi.on("before_agent_start", reconcileExposure);
	registerGrillMe(pi);
}

export default Object.assign(askQuestion, { supportsLiveSteering: true as const });
