import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SourceInfo } from "@earendil-works/pi-coding-agent";

function readPackageName(packageRoot: string): string | undefined {
	try {
		const manifest: unknown = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
		if (
			typeof manifest === "object" &&
			manifest !== null &&
			"name" in manifest &&
			typeof manifest.name === "string"
		) {
			return manifest.name;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function ownsRegistration(source: SourceInfo, packageName: string): boolean {
	if (source.origin !== "package") {
		return false;
	}
	const scoped = `@fitchmultz/${packageName}`;
	if (
		[
			packageName,
			scoped,
			`npm:${packageName}`,
			`npm:${scoped}`,
			`git:github.com/fitchmultz/${packageName}`,
		].includes(source.source)
	) {
		return true;
	}
	const name = source.baseDir === undefined ? undefined : readPackageName(source.baseDir);
	return name === packageName || name === scoped;
}

/** Run after Pi applies trust, CLI flags and package filters to this load's registrations. */
export function onStandaloneAbsent(
	pi: ExtensionAPI,
	packageName: "pi-copy-message" | "pi-stash" | "pi-calculator",
	register: (ctx: ExtensionContext) => void | Promise<void>,
): void {
	const unsubscribe = pi.on("session_start", async (_event, ctx) => {
		unsubscribe();
		const registrations = packageName === "pi-calculator" ? pi.getAllTools() : pi.getCommands();
		if (
			!registrations.some(
				({ name, sourceInfo }) =>
					name === packageName.slice(3) && ownsRegistration(sourceInfo, packageName),
			)
		) {
			await register(ctx);
		}
	});
}
