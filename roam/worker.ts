import { defineFacet } from "@earendil-works/pi-roam/v1";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { createFitchKitDurableExtension } from "../durable/index.ts";
import { fitchKitPlugin } from "./plugin.ts";

export default defineFacet((_host, self) => {
	const extension = createFitchKitDurableExtension({ name: fitchKitPlugin.id("agent") });
	// Roam installs tools behind code mode unless they explicitly opt into direct calls.
	const tools = extension.tools?.map((tool) => ({ ...tool, direct: true }));
	self.contribute(HarnessPlugins, [{ ...extension, tools }]);
});
