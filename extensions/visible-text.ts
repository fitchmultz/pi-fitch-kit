import { stripVTControlCharacters } from "node:util";

// Bun's node:util leaves part of OSC titles behind. Use its native ANSI stripper.
declare const Bun: { stripANSI: (text: string) => string };
export const stripAnsi = typeof Bun === "undefined" ? stripVTControlCharacters : Bun.stripANSI;
export const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// The standalone ./tts export also runs without Pi. It only needs zero vs positive width.
const { visibleWidth } = await import("@earendil-works/pi-tui").catch((error: unknown) => {
	if (!(error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND")) {
		throw error;
	}
	return {
		visibleWidth: (ink: string) =>
			Number(/[^\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Mn}\p{Me}]/u.test(ink)),
	};
});

export function hasVisibleText(text: string): boolean {
	for (const { segment } of graphemeSegmenter.segment(stripAnsi(text))) {
		const ink = segment.trim();
		if (ink.length > 0 && visibleWidth(ink) > 0) {
			return true;
		}
	}
	return false;
}
