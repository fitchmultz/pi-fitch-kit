import { stripVTControlCharacters } from "node:util";

// Bun's node:util leaves part of OSC titles behind. Use its native ANSI stripper.
declare const Bun: { stripANSI: (text: string) => string };
export const stripAnsi = typeof Bun === "undefined" ? stripVTControlCharacters : Bun.stripANSI;
export const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Zero vs positive width without loading pi-tui into headless startup. Terminals
// still allocate cells for spacing marks pi-tui calls terminal-spacing marks.
const terminalSpacingMark =
	/^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;
const zeroWidthGrapheme =
	/^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})+$/v;
const hasPositiveWidth = (ink: string): boolean =>
	terminalSpacingMark.test(ink) || !zeroWidthGrapheme.test(ink);

export function hasVisibleText(text: string): boolean {
	for (const { segment } of graphemeSegmenter.segment(stripAnsi(text))) {
		const ink = segment.trim();
		if (ink.length > 0 && hasPositiveWidth(ink)) {
			return true;
		}
	}
	return false;
}
