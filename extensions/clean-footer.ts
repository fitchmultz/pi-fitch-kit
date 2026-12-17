import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FooterSnapshot } from "./clean-footer-render.ts";

export default function cleanFooter(pi: ExtensionAPI): void {
	let enabled = true;
	let snapshot: FooterSnapshot | undefined;
	const install = async (ctx: ExtensionContext) => {
		const { FooterSnapshot, installFooter } = await import("./clean-footer-render.ts");
		snapshot = new FooterSnapshot();
		installFooter(ctx, snapshot);
	};

	pi.on("message_end", (event, ctx) => {
		if (!snapshot) {
			return;
		}
		if (event.message.role === "assistant") {
			snapshot.invalidateFacts(ctx);
		}
		snapshot.dirty = true;
	});
	pi.on("session_info_changed", (event) =>
		snapshot?.apply({ type: "session_info", name: event.name }),
	);
	const dirtyUsage = () => {
		if (snapshot) {
			snapshot.dirty = true;
		}
	};
	pi.on("session_tree", () => snapshot?.invalidateFacts(undefined, true));
	pi.on("session_compact", () => snapshot?.invalidateFacts(undefined, true));
	pi.on("model_select", dirtyUsage);
	pi.on("agent_settled", () => snapshot?.settle());

	pi.on("session_start", async (event, ctx) => {
		snapshot = undefined;
		if (event.reason === "startup") {
			enabled = true;
		}
		if (enabled && ctx.mode === "tui") {
			await install(ctx);
		}
	});

	pi.registerCommand("clean-footer", {
		description: "Toggle the compact footer without cumulative usage counters",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				return;
			}
			enabled = !enabled;
			if (enabled) {
				await install(ctx);
			} else {
				snapshot = undefined;
				ctx.ui.setFooter(undefined);
			}
			ctx.ui.notify(`Clean footer ${enabled ? "enabled" : "disabled"}`, "info");
		},
	});
}
