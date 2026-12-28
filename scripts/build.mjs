import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import manifest from "../package.json" with { type: "json" };

const root = join(import.meta.dirname, "..");

/** @param {typeof import("esbuild")} esbuild */
export async function buildExtensions(esbuild) {
	const entryPoints = manifest.pi.extensions
		.filter((entry) => entry.endsWith(".js"))
		.map((entry) => ({
			in: entry.replace("./dist/", "./").replace(/\.js$/, ".ts"),
			out: entry.slice("./dist/".length, -3),
		}));
	entryPoints.push({ in: "extensions/tts-core.ts", out: "tts/index" });

	rmSync(join(root, "dist"), { recursive: true, force: true });
	await esbuild.build({
		absWorkingDir: root,
		tsconfig: "tsconfig.json",
		entryPoints,
		outdir: "dist",
		chunkNames: "extensions/chunks/[name]-[hash]",
		bundle: true,
		splitting: true,
		format: "esm",
		platform: "node",
		target: "node24",
		// Pi supplies host peers. Git installs provide the kit's runtime dependencies.
		packages: "external",
	});
	// Durable consumers need neither Node nor any host packages.
	const durable = await esbuild.build({
		absWorkingDir: root,
		tsconfig: "tsconfig.json",
		entryPoints: ["durable/index.ts"],
		outfile: "dist/durable/index.js",
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		target: "es2024",
		metafile: true,
	});
	for (const output of Object.values(durable.metafile.outputs)) {
		if (output.imports.length > 0) {
			throw new Error(`Unexpected Durable imports: ${JSON.stringify(output.imports)}`);
		}
	}
	const skill = "extensions/skills/xqc/SKILL.md";
	cpSync(join(root, skill), join(root, "dist", skill));
}

if (import.meta.main) {
	await buildExtensions(await import("esbuild"));
}
