import { createRequire } from "node:module";
import type * as Ai from "@earendil-works/pi-ai";
import { resolveHostPeer } from "./host.ts";

const loadAi: (id: string) => typeof Ai = createRequire(import.meta.url);
let aiPeer = await resolveHostPeer(
	"@earendil-works/pi-ai",
	() => import("@earendil-works/pi-ai"),
	"contentText",
);

export function ai(): typeof Ai {
	if (typeof aiPeer === "string") {
		aiPeer = loadAi(aiPeer);
	}
	return aiPeer;
}
