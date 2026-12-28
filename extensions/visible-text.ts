import { stripVTControlCharacters } from "node:util";

// Bun's node:util leaves part of OSC titles behind. Use its native ANSI stripper.
declare const Bun: { stripANSI: (text: string) => string };
const stripControls = typeof Bun === "undefined" ? stripVTControlCharacters : Bun.stripANSI;
// Node leaves the payload of DCS, APC, PM, and SOS strings visible. Like Bun,
// accept either ST or BEL as the terminator, including across line breaks.
const controlStrings = /\x1b[P_^X].*?(?:\x1b\\|\x07)/gsu;
export const stripAnsi = (text: string): string => stripControls(text.replace(controlStrings, ""));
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
