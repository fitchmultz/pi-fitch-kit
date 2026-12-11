#!/usr/bin/env node
// Structural checks: the manifest, package metadata, lockfile, settings example, and
// working-agreement template must agree with each other. Prose is reviewed, not asserted.
import { globSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	isRecord,
	jsonField,
	jsonList,
	jsonNumber,
	jsonString,
	jsonStrings,
	requireRecord,
} from "./test-harness.ts";

const root = resolve(import.meta.dirname, "..");
/** A parsed JSON document, kept unknown until a check establishes its shape. */
const jsonDocument = (path: string): Record<string, unknown> =>
	requireRecord(JSON.parse(readFileSync(join(root, path), "utf-8")), path);
const manifest = jsonDocument("setup-manifest.json");
const packageJson = jsonDocument("package.json");
const packageLock = jsonDocument("package-lock.json");
const settingsExample = jsonDocument(join("examples", "settings.json"));

const assert: (condition: boolean, message: string) => asserts condition = (condition, message) => {
	if (!condition) {
		throw new Error(message);
	}
};

type Release = readonly [major: bigint, minor: bigint, patch: bigint];
const canonicalRelease = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const parseRelease = (version: string): Release | undefined => {
	const [, major, minor, patch] = canonicalRelease.exec(version) ?? [];
	if (major === undefined || minor === undefined || patch === undefined) {
		return undefined;
	}
	return [BigInt(major), BigInt(minor), BigInt(patch)];
};

const releaseAtMost = (left: Release, right: Release): boolean => {
	for (const index of [0, 1, 2] as const) {
		if (left[index] !== right[index]) {
			return left[index] < right[index];
		}
	}
	return true;
};

const checkPromptFrontmatter = (promptPath: string): void => {
	const raw = readFileSync(join(root, promptPath), "utf-8");
	const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(raw);
	assert(match !== null, `prompt ${promptPath} must start with YAML frontmatter`);
	const keys = (match[1] ?? "")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => {
			const colon = line.indexOf(":");
			assert(colon > 0, `prompt ${promptPath} frontmatter line must be key: value`);
			return line.slice(0, colon).trim();
		});
	assert(keys.includes("description"), `prompt ${promptPath} must declare description`);
	for (const key of keys) {
		assert(
			key === "description" || key === "argument-hint",
			`prompt ${promptPath} uses non-portable frontmatter key: ${key}`,
		);
	}
};

assert(manifest.schemaVersion === 9, "setup manifest schema must be version 9");
assert(packageJson.private === true, "package.json must stay private");

// Runtime floors and package metadata.
const runtime = jsonField(manifest, "runtime", "manifest runtime");
const runtimePi = jsonString(runtime.pi, "runtime.pi");
const piFloor = runtimePi.startsWith(">=") ? parseRelease(runtimePi.slice(2)) : undefined;
assert(piFloor !== undefined, "runtime.pi must be a >=x.y.z floor without leading zeros");
assert(
	jsonField(packageJson, "engines", "package engines").node === runtime.node,
	"package and manifest Node floors must match",
);
assert(
	typeof packageJson.version === "string" && /^\d+\.\d+\.\d+$/.test(packageJson.version),
	"package version must be a release version",
);
const lockPackages = jsonField(packageLock, "packages", "lockfile packages");
assert(
	packageLock.version === packageJson.version &&
		requireRecord(lockPackages[""], "lockfile root package").version === packageJson.version,
	"lockfile version must match package.json",
);
const resolvedOrigins = Object.values(lockPackages)
	.flatMap((entry) => {
		const resolved = requireRecord(entry, "lockfile entry").resolved;
		return typeof resolved === "string" ? [resolved] : [];
	})
	.map((resolved) => new URL(resolved).origin);
assert(resolvedOrigins.length > 0, "the lockfile must contain resolved package origins");
assert(
	resolvedOrigins.every((origin) => origin === "https://registry.npmjs.org"),
	`the public lockfile must use only the npm registry; found ${[...new Set(resolvedOrigins)].join(", ")}`,
);

// Pi packages: one exact development cohort, unversioned optional peers.
const devDependencies = jsonField(packageJson, "devDependencies", "package devDependencies");
const piDevVersion = jsonString(
	devDependencies["@earendil-works/pi-coding-agent"],
	"@earendil-works/pi-coding-agent development version",
);
const piDevRelease = parseRelease(piDevVersion);
assert(
	piDevRelease !== undefined,
	"@earendil-works/pi-coding-agent must pin an exact Pi development baseline without leading zeros",
);
const peerDependencies = jsonField(packageJson, "peerDependencies", "package peerDependencies");
const peerDependenciesMeta = jsonField(
	packageJson,
	"peerDependenciesMeta",
	"package peerDependenciesMeta",
);
for (const dependency of [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
]) {
	const devVersion = devDependencies[dependency];
	assert(
		typeof devVersion === "string" && canonicalRelease.test(devVersion),
		`${dependency} must pin an exact Pi development baseline without leading zeros`,
	);
	assert(devVersion === piDevVersion, `${dependency} must use the coherent Pi development cohort`);
	assert(peerDependencies[dependency] === "*", `${dependency} must remain an unversioned Pi peer`);
	const peerMeta = peerDependenciesMeta[dependency];
	assert(
		isRecord(peerMeta) && peerMeta.optional === true,
		`${dependency} must remain an optional Pi peer`,
	);
}
assert(
	releaseAtMost(piFloor, piDevRelease),
	"manifest runtime.pi floor must not exceed the Pi development version",
);

// Bundled resources: the manifest mirrors package.json#pi, and every file exists.
const piField = jsonField(packageJson, "pi", "package pi field");
const kitResources = jsonField(manifest, "kitResources", "manifest kitResources");
const resourceFiles: string[] = [
	jsonString(kitResources.workingAgreementTemplate, "kitResources.workingAgreementTemplate"),
	jsonString(kitResources.settingsExample, "kitResources.settingsExample"),
];
const hasGlobMeta = (entry: string): boolean => /[*?[\]{}]/.test(entry);
const expandPromptEntries = (entries: string[]): string[] => {
	const expanded = new Set<string>();
	for (const entry of entries) {
		if (!hasGlobMeta(entry)) {
			expanded.add(entry);
			continue;
		}
		const matches = globSync(entry, { cwd: root }).sort();
		assert(matches.length > 0, `manifest prompt glob matched no files: ${entry}`);
		for (const match of matches) {
			expanded.add(match);
		}
	}
	return [...expanded].sort();
};

let promptFiles: string[] = [];
for (const kind of ["extensions", "prompts", "themes"] as const) {
	const paths = jsonStrings(kitResources[kind], `kitResources.${kind}`);
	assert(
		JSON.stringify(piField[kind]) === JSON.stringify(paths.map((path) => `./${path}`)),
		`package.json pi.${kind} must match manifest kitResources.${kind}`,
	);
	if (kind === "prompts") {
		promptFiles = expandPromptEntries(paths);
		resourceFiles.push(...promptFiles);
	} else {
		resourceFiles.push(...paths);
	}
}
for (const resource of resourceFiles) {
	assert(
		lstatSync(join(root, resource), { throwIfNoEntry: false })?.isFile() === true,
		`manifest resource missing: ${resource}`,
	);
}
assert(promptFiles.length > 0, "manifest must resolve at least one prompt file");
for (const promptPath of promptFiles) {
	checkPromptFrontmatter(promptPath);
}

// Package sources: unpinned, unique, and never also retired.
const unpinnedSource = /^(?:npm:(?:@[\w.-]+\/)?[\w.-]+|git:github\.com\/[\w.-]+\/[\w.-]+)$/;
const retiredPackageSources = new Set<string>();
for (const key of [
	"retiredPackageSources",
	"retiredPackageSourcesWithBuiltinChangeWorkingDir",
] as const) {
	for (const source of jsonStrings(manifest[key], key)) {
		assert(unpinnedSource.test(source), `${key} must list bare sources: ${source}`);
		assert(
			!retiredPackageSources.has(source),
			`retired package source ${source} must be listed once`,
		);
		retiredPackageSources.add(source);
	}
}
const seenIds = new Set<string>();
const seenSources = new Set<string>();
for (const group of ["corePackages", "optionalPackages"]) {
	for (const [index, entry] of jsonList(manifest[group], group).entries()) {
		const pkg = requireRecord(entry, `${group}[${index}]`);
		const id = jsonString(pkg.id, `${group}[${index}].id`);
		const source = jsonString(pkg.source, `${group} ${id} source`);
		assert(
			unpinnedSource.test(source),
			`${group} ${id} must use an unpinned npm or Git source: ${source}`,
		);
		assert(!retiredPackageSources.has(source), `${group} ${id} cannot also be retired`);
		assert(!seenIds.has(id), `package id ${id} must be unique`);
		assert(!seenSources.has(source), `package source ${source} must be listed once`);
		seenIds.add(id);
		seenSources.add(source);
		assert(
			jsonString(pkg.provides, `${group} ${id} provides`).length > 0,
			`${group} ${id} must say what it provides`,
		);
	}
}
assert(seenIds.size > 0, "the manifest must list packages");

// Model routes: each window leaves room for the example's compaction reserve and recent tail.
const compaction = isRecord(settingsExample.compaction) ? settingsExample.compaction : {};
for (const key of ["reserveTokens", "keepRecentTokens"]) {
	const value = compaction[key];
	assert(
		typeof value === "number" && Number.isSafeInteger(value) && value > 0,
		`compaction.${key} must be a positive safe integer`,
	);
}
const minimumWindow =
	jsonNumber(compaction["reserveTokens"], "compaction.reserveTokens") +
	jsonNumber(compaction["keepRecentTokens"], "compaction.keepRecentTokens");
const modelContextWindows = jsonField(
	manifest,
	"modelContextWindows",
	"manifest modelContextWindows",
);
assert(Object.keys(modelContextWindows).length > 0, "manifest must carry modelContextWindows");
for (const [route, value] of Object.entries(modelContextWindows)) {
	assert(
		/^[^/]+\/.+$/.test(route),
		`modelContextWindows key ${route} must be a provider/model route`,
	);
	assert(
		typeof value === "number" && Number.isSafeInteger(value) && value > minimumWindow,
		`modelContextWindows value for ${route} must be a safe integer exceeding the compaction reserve plus recent tokens`,
	);
}

// Settings example: its models are manifest routes and its default is one of them.
const enabledModels = jsonStrings(settingsExample.enabledModels, "settings enabledModels");
assert(
	new Set(enabledModels).size === enabledModels.length,
	"settings enabledModels must be unique",
);
for (const route of enabledModels) {
	assert(
		modelContextWindows[route] !== undefined,
		`settings enabled model ${route} must be a manifest model route`,
	);
}
const defaultRoute = `${jsonString(settingsExample.defaultProvider, "settings defaultProvider")}/${jsonString(
	settingsExample.defaultModel,
	"settings defaultModel",
)}`;
assert(enabledModels.includes(defaultRoute), "settings default model must be enabled");
assert(
	["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
		jsonString(settingsExample.defaultThinkingLevel, "settings defaultThinkingLevel"),
	),
	"settings thinking level must be valid",
);

// Working agreement: one complete managed block per manifest section.
const agreement = readFileSync(
	join(
		root,
		jsonString(kitResources.workingAgreementTemplate, "kitResources.workingAgreementTemplate"),
	),
	"utf-8",
);
for (const section of jsonStrings(manifest.workingAgreementSections, "workingAgreementSections")) {
	const start = `<!-- fitch-pi-kit:${section}:start -->`;
	const end = `<!-- fitch-pi-kit:${section}:end -->`;
	assert(
		agreement.split(start).length === 2 &&
			agreement.split(end).length === 2 &&
			agreement.indexOf(start) < agreement.indexOf(end),
		`working-agreement template must contain one complete ${section} block`,
	);
}

console.log(JSON.stringify({ ok: true, manifestChecked: true }, null, 2));
