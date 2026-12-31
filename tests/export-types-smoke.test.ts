import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Durable from "../durable/index.ts";
import type * as Tts from "../extensions/tts-core.ts";
import manifest from "../package.json" with { type: "json" };
import type * as PublicDurable from "../types/durable/index.d.ts";
import type * as PublicTts from "../types/tts.d.ts";
import { emitPublicTypes } from "../scripts/emit-public-types.ts";

// Compare both directions so a new implementation export also requires a declaration.
type Assert<T extends true> = T;
type Agree<A, B> = A extends B ? (B extends A ? true : false) : false;
export type DurableMatches = Assert<Agree<typeof Durable, typeof PublicDurable>>;
export type TtsMatches = Assert<Agree<typeof Tts, typeof PublicTts>>;

const root = join(import.meta.dirname, "..");
const consumer = mkdtempSync(join(tmpdir(), "pi-kit-exports-"));
const packDir = join(consumer, "pack");
const installed = join(consumer, "node_modules", manifest.name);
const tsc = join(root, "node_modules/typescript/bin/tsc");
const flags = [
	"--strict",
	"--exactOptionalPropertyTypes",
	"--skipLibCheck",
	"false",
	"--noEmit",
	"--module",
	"NodeNext",
	"--moduleResolution",
	"NodeNext",
	"--lib",
	"ES2025,ESNext.Disposable",
];
const options = { cwd: consumer, stdio: "inherit" } as const;

function runNpm(cwd: string, args: string[]): void {
	const npm = process.env["npm_execpath"];
	if (npm?.endsWith("npm-cli.js") === true) {
		execFileSync(process.execPath, [npm, ...args], { cwd, stdio: "pipe" });
	} else {
		execFileSync("npm", args, { cwd, stdio: "pipe" });
	}
}

const packTarball = (sourceRoot: string, destination: string): string => {
	runNpm(sourceRoot, ["pack", "--ignore-scripts", "--pack-destination", destination]);
	const tarballs = readdirSync(destination).filter((entry) => entry.endsWith(".tgz"));
	assert.equal(tarballs.length, 1, `expected one packed tarball, found ${tarballs.join(", ")}`);
	const [tarball] = tarballs;
	assert.ok(tarball !== undefined, "packed tarball filename missing");
	return join(destination, tarball);
};

try {
	const generated = join(consumer, "generated");
	emitPublicTypes(generated);
	const types = join(root, "types");
	const list = (dir: string): string[] =>
		readdirSync(dir, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".d.ts"))
			.sort((a, b) => a.localeCompare(b));
	const files = list(generated);
	assert.deepEqual(list(types), files, "Stale declarations; run `npm run types:generate`");
	for (const file of files) {
		const expected = readFileSync(join(generated, file));
		assert.deepEqual(
			readFileSync(join(types, file)),
			expected,
			`${file}: run npm run types:generate`,
		);
		if (file !== "tts.d.ts") {
			assert.doesNotMatch(expected.toString(), /@earendil-works\/|node:|extensions\/|\.\.\//);
		}
	}

	// Pack the real package tarball and install it into an isolated consumer so
	// package.json#files, exports, and declarations are verified from the shipped artifact.
	mkdirSync(packDir, { recursive: true });
	const tarball = packTarball(root, packDir);
	// Seed npm with the locked resolutions from CI, not the checkout's installed modules.
	copyFileSync(join(root, "package-lock.json"), join(consumer, "package-lock.json"));
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify({
			private: true,
			type: "module",
			dependencies: { "@types/node": manifest.devDependencies["@types/node"] },
		}),
	);
	runNpm(consumer, [
		"install",
		"--offline",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		tarball,
	]);
	assert.equal(
		existsSync(join(installed, "package.json")),
		true,
		"packed tarball must include package.json",
	);
	assert.equal(
		existsSync(join(installed, "types/durable/index.d.ts")),
		true,
		"packed tarball must include types/durable/index.d.ts",
	);
	assert.equal(
		existsSync(join(installed, "types/tts.d.ts")),
		true,
		"packed tarball must include types/tts.d.ts",
	);
	assert.equal(
		existsSync(join(installed, "roam/node_modules")),
		false,
		"packed tarball must not include roam/node_modules",
	);

	writeFileSync(
		join(consumer, "durable.mts"),
		`import { createFitchKitDurableExtension, type FitchKitDurableExtension } from "@fitchmultz/pi-fitch-kit/durable";
const extension: FitchKitDurableExtension = createFitchKitDurableExtension({
  calculator: true, fastMode: { anthropicFast: true },
});
const result = await extension.tools?.[0]?.execute({ expression: "0.1 + 0.2" });
if (!result || !("structuredOutput" in result) || result.structuredOutput?.value !== "0.3") {
  throw new Error("Packed calculator failed");
}`,
	);
	execFileSync(process.execPath, [tsc, ...flags, "--types", "", "durable.mts"], options);

	writeFileSync(
		join(consumer, "tts.mts"),
		`import { createWavHeader, prepareSpeechText, type AudioChunk } from "@fitchmultz/pi-fitch-kit/tts";
const text: string = prepareSpeechText("**Hello**");
const format = { sampleRate: 24000, channels: 1 };
const audio: AudioChunk = { data: createWavHeader(format), format };
if (text !== "Hello" || audio.data.length !== 44) throw new Error("Packed speech helpers failed");`,
	);
	execFileSync(
		process.execPath,
		[tsc, ...flags, "--types", "node", "durable.mts", "tts.mts"],
		options,
	);

	execFileSync(process.execPath, ["durable.mts"], options);
	execFileSync(process.execPath, ["tts.mts"], options);

	// Check the source-to-declaration agreement without the host project's library skip.
	writeFileSync(
		join(consumer, "agreement.json"),
		JSON.stringify({
			extends: join(root, "tsconfig.json"),
			compilerOptions: { skipLibCheck: false },
			include: [import.meta.filename, join(root, "extensions/**/*.d.ts")],
		}),
	);
	execFileSync(process.execPath, [tsc, "--project", "agreement.json"], options);
} finally {
	rmSync(consumer, { recursive: true, force: true });
}
