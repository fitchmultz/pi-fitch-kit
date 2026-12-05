import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	DefaultPackageManager,
	getAgentDir,
	parseArgs,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type SourceInfo,
} from "@earendil-works/pi-coding-agent";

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

function ownsRegistration(
	source: Pick<SourceInfo, "origin" | "source" | "baseDir">,
	packageName: string,
): boolean {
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

function isEmphasisPackage(root: string): boolean {
	const name = readPackageName(root);
	return name === "pi-emphasis" || name === "@fitchmultz/pi-emphasis";
}

/** Pi does not expose other extensions' Markdown registrations through the extension API. */
export async function hasStandaloneEmphasis(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<boolean> {
	const { extensions: explicitSources = [], noExtensions } = parseArgs(process.argv.slice(2));
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.inMemory(pi.getSettings(), {
		projectTrusted: ctx.isProjectTrusted(),
	});

	if (explicitSources.length > 0) {
		const explicitManager = new DefaultPackageManager({
			cwd: process.cwd(),
			agentDir,
			settingsManager,
			commandOutput: "capture",
		});
		// Pi already loaded explicit sources. Inspect its cache without installing or refreshing.
		const previousOffline = process.env.PI_OFFLINE;
		process.env.PI_OFFLINE = "1";
		try {
			const { extensions } = await explicitManager.resolveExtensionSources(explicitSources, {
				temporary: true,
			});
			if (
				extensions.some(({ enabled, metadata }) => {
					const root = metadata.packageRoot ?? metadata.baseDir;
					return enabled && root !== undefined && isEmphasisPackage(root);
				})
			) {
				return true;
			}
		} finally {
			if (previousOffline === undefined) {
				delete process.env.PI_OFFLINE;
			} else {
				process.env.PI_OFFLINE = previousOffline;
			}
		}
	}
	if (noExtensions === true) {
		return false;
	}

	const manager = new DefaultPackageManager({
		cwd: ctx.cwd,
		agentDir,
		settingsManager,
		commandOutput: "capture",
	});
	if (
		!manager
			.listConfiguredPackages()
			.some(({ installedPath }) => installedPath !== undefined && isEmphasisPackage(installedPath))
	) {
		return false;
	}
	const { extensions } = await manager.resolve(async () => "skip");
	return extensions.some(
		({ enabled, metadata }) =>
			enabled &&
			metadata.origin === "package" &&
			metadata.packageRoot !== undefined &&
			isEmphasisPackage(metadata.packageRoot),
	);
}

/** Run after Pi applies trust, CLI flags and package filters to this load's registrations. */
export function onStandaloneAbsent(
	pi: ExtensionAPI,
	packageName: "pi-copy-message" | "pi-stash" | "pi-calculator" | "pi-ask-question" | "pi-ctx-info",
	register: (ctx: ExtensionContext) => void | Promise<void>,
): void {
	const unsubscribe = pi.on("session_start", async (_event, ctx) => {
		unsubscribe();
		const matches = (
			entries: ReturnType<ExtensionAPI["getCommands"]> | ReturnType<ExtensionAPI["getAllTools"]>,
			expected: string,
		) =>
			entries.some(
				({ name, sourceInfo }) => name === expected && ownsRegistration(sourceInfo, packageName),
			);
		let present: boolean;
		switch (packageName) {
			case "pi-calculator":
				present = matches(pi.getAllTools(), "calculator");
				break;
			case "pi-ask-question":
				present =
					matches(pi.getCommands(), "grill-me") || matches(pi.getAllTools(), "ask_question");
				break;
			case "pi-stash":
			case "pi-copy-message":
			case "pi-ctx-info":
				present = matches(
					pi.getCommands(),
					packageName === "pi-ctx-info" ? "ctx" : packageName.slice(3),
				);
		}
		if (!present) {
			await register(ctx);
		}
	});
}
