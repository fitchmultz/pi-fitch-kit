import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Durable from "../durable/index.ts";
import type * as Tts from "../extensions/tts-core.ts";
import manifest from "../package.json" with { type: "json" };
import type * as PublicDurable from "../types/durable.d.ts";
import type * as PublicTts from "../types/tts.d.ts";
import { renderTtsDeclaration } from "./emit-tts-types.ts";

// Compare both directions so a new implementation export also requires a declaration.
type Assert<T extends true> = T;
type Agree<A, B> = A extends B ? (B extends A ? true : false) : false;
export type DurableMatches = Assert<Agree<typeof Durable, typeof PublicDurable>>;
export type TtsMatches = Assert<Agree<typeof Tts, typeof PublicTts>>;

const root = join(import.meta.dirname, "..");
const consumer = mkdtempSync(join(tmpdir(), "pi-kit-exports-"));
const installed = join(consumer, "node_modules", manifest.name);
const tsc = join(root, "node_modules/typescript/bin/tsc");
const typeRoots = join(root, "node_modules/@types");
const flags = ["--strict", "--noEmit", "--module", "NodeNext", "--moduleResolution", "NodeNext"];
const options = { cwd: consumer, stdio: "inherit" } as const;

try {
	assert.equal(
		readFileSync(join(root, "types/tts.d.ts"), "utf8"),
		renderTtsDeclaration(),
		"types/tts.d.ts is out of date; run `npm run types:tts`",
	);
	// No links to source files, optional peers, or the project's ambient globals.
	mkdirSync(installed, { recursive: true });
	cpSync(join(root, "package.json"), join(installed, "package.json"));
	cpSync(join(root, "types"), join(installed, "types"), { recursive: true });
	writeFileSync(
		join(consumer, "durable.mts"),
		`import { createFitchKitDurableExtension, type FitchKitDurableExtension } from "@fitchmultz/pi-fitch-kit/durable";
const extension: FitchKitDurableExtension = createFitchKitDurableExtension({ calculator: true });
await extension.tools?.[0]?.execute({ expression: "0.1 + 0.2" });`,
	);
	execFileSync(process.execPath, [tsc, ...flags, "--lib", "ES2024", "durable.mts"], options);

	writeFileSync(
		join(consumer, "tts.mts"),
		`import { createWavHeader, prepareSpeechText, type AudioChunk } from "@fitchmultz/pi-fitch-kit/tts";
const text: string = prepareSpeechText("**Hello**");
const format = { sampleRate: 24000, channels: 1 };
const audio: AudioChunk = { data: createWavHeader(format), format };`,
	);
	execFileSync(
		process.execPath,
		[tsc, ...flags, "--typeRoots", typeRoots, "--types", "node", "durable.mts", "tts.mts"],
		options,
	);

	// Typecheck the assertions above separately, with the implementation's project settings.
	writeFileSync(
		join(consumer, "agreement.json"),
		JSON.stringify({
			extends: join(root, "tsconfig.json"),
			compilerOptions: { typeRoots: [typeRoots] },
			include: [import.meta.filename, join(root, "extensions/**/*.d.ts")],
		}),
	);
	execFileSync(process.execPath, [tsc, "--project", "agreement.json"], options);
} finally {
	rmSync(consumer, { recursive: true, force: true });
}
