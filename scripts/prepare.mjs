import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { buildExtensions } from "./build.mjs";

// Pi installs Git packages without devDependencies. Install just the compiler
// and its platform binary outside the package, never the optional Pi peers.
if (existsSync(new URL("../node_modules/esbuild/package.json", import.meta.url))) {
	await buildExtensions(await import("esbuild"));
} else {
	const prefix = mkdtempSync(join(tmpdir(), "pi-fitch-kit-build-"));
	const cleanupPrefix = () => {
		rmSync(prefix, { recursive: true, force: true });
	};
	/** @param {NodeJS.Signals} signal */
	const onSignal = (signal) => {
		cleanupPrefix();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		process.kill(process.pid, signal);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	/** @type {typeof import("esbuild") | undefined} */
	let esbuild;
	try {
		const args = [
			"install",
			"--prefix",
			prefix,
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--include=optional",
			`esbuild@${manifest.devDependencies.esbuild}`,
		];
		const npm = process.env["npm_execpath"];
		if (npm?.endsWith("npm-cli.js") === true) {
			execFileSync(process.execPath, [npm, ...args], { stdio: "inherit" });
		} else {
			execFileSync("npm", args, { stdio: "inherit" });
		}
		/** @type {(name: "esbuild") => typeof import("esbuild")} */
		const require = createRequire(join(prefix, "package.json"));
		esbuild = require("esbuild");
		await buildExtensions(esbuild);
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		if (esbuild !== undefined) {
			await esbuild.stop();
		}
		cleanupPrefix();
	}
}
