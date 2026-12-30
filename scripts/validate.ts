#!/usr/bin/env node
// Structural checks: the manifest, package metadata, lockfile, settings example, and
// working-agreement template must agree with each other. Prose is reviewed, not asserted.
import { globSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import {
	isRecord,
	jsonField,
	jsonList,
	jsonNumber,
	jsonString,
	jsonStrings,
	requireRecord,
} from "./json-values.ts";

/** Inputs for structural validation; omitted fields are read from `root`. */
export type ValidateKitInput = {
	root: string;
	manifest?: Record<string, unknown>;
	packageJson?: Record<string, unknown>;
	packageLock?: Record<string, unknown>;
	roamPackageLock?: Record<string, unknown>;
	settingsExample?: Record<string, unknown>;
	agreement?: string;
	promptOverrides?: ReadonlyMap<string, string>;
	roamPlugin?: Record<string, unknown>;
	roamPackageJson?: Record<string, unknown>;
};

const PI_PACKAGES = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
] as const;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const UNPINNED_SOURCE = /^(?:npm:(?:@[\w.-]+\/)?[\w.-]+|git:github\.com\/[\w.-]+\/[\w.-]+)$/;
const SRI_INTEGRITY =
	/^sha(?:256|384|512)-[A-Za-z0-9+/=]+(?:\s+sha(?:256|384|512)-[A-Za-z0-9+/=]+)*$/;
const SUBPATH_EXPORTS = [
	{
		subpath: "./durable",
		expectedImport: "./dist/durable/index.js",
		expectedTypes: "./types/durable/index.d.ts",
	},
	{ subpath: "./tts", expectedImport: "./dist/tts/index.js", expectedTypes: "./types/tts.d.ts" },
] as const;

// Package roots for Roam's host-provided imports (apps/roam/src/app.ts).
const FORBIDDEN_ROAM_HOST_PACKAGES = new Set([
	"pi-roam",
	"marked",
	"react",
	"react-dom",
	"@base-ui/react",
	"@earendil-works/elanor",
	"@earendil-works/elanor-markdown",
	"@earendil-works/elanor-react",
]);

const isForbiddenRoamDependency = (name: string): boolean =>
	FORBIDDEN_ROAM_HOST_PACKAGES.has(name) ||
	name.endsWith("/pi-roam") ||
	/^@(?:earendil-works|mariozechner)\/(?:pi-|chord)/.test(name);

const npmAliasTarget = (spec: unknown): string | undefined => {
	if (typeof spec !== "string" || !spec.startsWith("npm:")) {
		return undefined;
	}
	const rest = spec.slice(4);
	const versionAt = rest.startsWith("@") ? rest.indexOf("@", 1) : rest.indexOf("@");
	return versionAt === -1 ? rest : rest.slice(0, versionAt);
};

const forbiddenRoamDependency = (name: string, spec: unknown): string | undefined => {
	if (isForbiddenRoamDependency(name)) {
		return name;
	}
	const aliasTarget = npmAliasTarget(spec);
	if (aliasTarget !== undefined && isForbiddenRoamDependency(aliasTarget)) {
		return aliasTarget;
	}
	return undefined;
};

const assert: (condition: boolean, message: string) => asserts condition = (condition, message) => {
	if (!condition) {
		throw new Error(message);
	}
};

const isExactRelease = (version: string): boolean =>
	semver.valid(version) === version && semver.prerelease(version) === null;

const readJsonDocument = (root: string, path: string): Record<string, unknown> =>
	requireRecord(JSON.parse(readFileSync(join(root, path), "utf-8")), path);

const hasGlobMeta = (entry: string): boolean => /[*?[\]{}]/.test(entry);

const expandPromptEntries = (root: string, entries: string[]): string[] => {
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

const checkPromptFrontmatter = (
	root: string,
	promptPath: string,
	overrides?: ReadonlyMap<string, string>,
): void => {
	const content = overrides?.get(promptPath) ?? readFileSync(join(root, promptPath), "utf-8");
	const raw = content.replaceAll("\r\n", "\n");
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

const validateLockfilePackages = (lockPackages: Record<string, unknown>, label: string): void => {
	const resolvedOrigins: string[] = [];
	for (const [pkgPath, rawEntry] of Object.entries(lockPackages)) {
		const entry = requireRecord(rawEntry, `${label} entry`);
		const resolved = entry["resolved"];
		if (typeof resolved !== "string") {
			continue;
		}
		resolvedOrigins.push(new URL(resolved).origin);
		if (pkgPath === "" || entry["link"] === true) {
			continue;
		}
		const integrity = entry["integrity"];
		assert(
			typeof integrity === "string" && SRI_INTEGRITY.test(integrity),
			`${label} entry ${pkgPath} must declare a valid SRI integrity hash`,
		);
	}
	assert(resolvedOrigins.length > 0, `${label} must contain resolved package origins`);
	assert(
		resolvedOrigins.every((origin) => origin === "https://registry.npmjs.org"),
		`${label} must use only the npm registry; found ${[...new Set(resolvedOrigins)].join(", ")}`,
	);
};

const validateRuntimeAndLockfile = (
	manifest: Record<string, unknown>,
	packageJson: Record<string, unknown>,
	packageLock: Record<string, unknown>,
): string => {
	assert(manifest["schemaVersion"] === 9, "setup manifest schema must be version 9");
	assert(packageJson["private"] === true, "package.json must stay private");
	const runtime = jsonField(manifest, "runtime", "manifest runtime");
	const runtimePi = jsonString(runtime["pi"], "runtime.pi");
	const piFloor = runtimePi.startsWith(">=") ? runtimePi.slice(2) : undefined;
	assert(
		piFloor !== undefined && isExactRelease(piFloor),
		"runtime.pi must be a >=x.y.z floor without leading zeros",
	);
	assert(
		jsonField(packageJson, "engines", "package engines")["node"] === runtime["node"],
		"package and manifest Node floors must match",
	);
	assert(
		typeof packageJson["version"] === "string" && /^\d+\.\d+\.\d+$/.test(packageJson["version"]),
		"package version must be a release version",
	);
	const lockPackages = jsonField(packageLock, "packages", "lockfile packages");
	assert(
		packageLock["version"] === packageJson["version"] &&
			requireRecord(lockPackages[""], "lockfile root package")["version"] ===
				packageJson["version"],
		"lockfile version must match package.json",
	);
	validateLockfilePackages(lockPackages, "the public lockfile");
	return piFloor;
};

const validatePiCohort = (packageJson: Record<string, unknown>, piFloor: string): void => {
	const devDependencies = jsonField(packageJson, "devDependencies", "package devDependencies");
	const piDevVersion = jsonString(
		devDependencies["@earendil-works/pi-coding-agent"],
		"@earendil-works/pi-coding-agent development version",
	);
	assert(
		isExactRelease(piDevVersion),
		"@earendil-works/pi-coding-agent must pin an exact Pi development baseline without leading zeros",
	);
	const peerDependencies = jsonField(packageJson, "peerDependencies", "package peerDependencies");
	const peerDependenciesMeta = jsonField(
		packageJson,
		"peerDependenciesMeta",
		"package peerDependenciesMeta",
	);
	for (const dependency of PI_PACKAGES) {
		const devVersion = devDependencies[dependency];
		assert(
			typeof devVersion === "string" && isExactRelease(devVersion),
			`${dependency} must pin an exact Pi development baseline without leading zeros`,
		);
		assert(
			devVersion === piDevVersion,
			`${dependency} must use the coherent Pi development cohort`,
		);
		assert(
			peerDependencies[dependency] === "*",
			`${dependency} must remain an unversioned Pi peer`,
		);
		const peerMeta = peerDependenciesMeta[dependency];
		assert(
			isRecord(peerMeta) && peerMeta["optional"] === true,
			`${dependency} must remain an optional Pi peer`,
		);
	}
	assert(
		semver.lte(piFloor, piDevVersion),
		"manifest runtime.pi floor must not exceed the Pi development version",
	);
};

const validateBundledResources = (
	root: string,
	manifest: Record<string, unknown>,
	packageJson: Record<string, unknown>,
	promptOverrides?: ReadonlyMap<string, string>,
): Record<string, unknown> => {
	const piField = jsonField(packageJson, "pi", "package pi field");
	const kitResources = jsonField(manifest, "kitResources", "manifest kitResources");
	const resourceFiles: string[] = [
		jsonString(kitResources["workingAgreementTemplate"], "kitResources.workingAgreementTemplate"),
		jsonString(kitResources["settingsExample"], "kitResources.settingsExample"),
	];

	let promptFiles: string[] = [];
	for (const kind of ["extensions", "prompts", "themes"] as const) {
		const paths = jsonStrings(kitResources[kind], `kitResources.${kind}`);
		assert(
			JSON.stringify(piField[kind]) === JSON.stringify(paths.map((path) => `./${path}`)),
			`package.json pi.${kind} must match manifest kitResources.${kind}`,
		);
		if (kind === "prompts") {
			promptFiles = expandPromptEntries(root, paths);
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
		checkPromptFrontmatter(root, promptPath, promptOverrides);
	}
	return kitResources;
};

const validatePackageSources = (manifest: Record<string, unknown>): void => {
	const retiredPackageSources = new Set<string>();
	for (const source of jsonStrings(
		manifest["retiredPackageSourcesWithBuiltinChangeWorkingDir"],
		"retiredPackageSourcesWithBuiltinChangeWorkingDir",
	)) {
		assert(
			UNPINNED_SOURCE.test(source),
			`retiredPackageSourcesWithBuiltinChangeWorkingDir must list bare sources: ${source}`,
		);
		assert(
			!retiredPackageSources.has(source),
			`retired package source ${source} must be listed once`,
		);
		retiredPackageSources.add(source);
	}
	const seenIds = new Set<string>();
	const seenSources = new Set<string>();
	for (const group of ["corePackages", "optionalPackages"]) {
		for (const [index, entry] of jsonList(manifest[group], group).entries()) {
			const pkg = requireRecord(entry, `${group}[${index}]`);
			const id = jsonString(pkg["id"], `${group}[${index}].id`);
			const source = jsonString(pkg["source"], `${group} ${id} source`);
			assert(
				UNPINNED_SOURCE.test(source),
				`${group} ${id} must use an unpinned npm or Git source: ${source}`,
			);
			assert(!retiredPackageSources.has(source), `${group} ${id} cannot also be retired`);
			assert(!seenIds.has(id), `package id ${id} must be unique`);
			assert(!seenSources.has(source), `package source ${source} must be listed once`);
			seenIds.add(id);
			seenSources.add(source);
			assert(
				jsonString(pkg["provides"], `${group} ${id} provides`).length > 0,
				`${group} ${id} must say what it provides`,
			);
		}
	}
	assert(seenIds.size > 0, "the manifest must list packages");
};

const validateModelRoutesAndSettings = (
	manifest: Record<string, unknown>,
	settingsExample: Record<string, unknown>,
): void => {
	const compaction = isRecord(settingsExample["compaction"]) ? settingsExample["compaction"] : {};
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
	const enabledModels = jsonStrings(settingsExample["enabledModels"], "settings enabledModels");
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
	const defaultRoute = `${jsonString(settingsExample["defaultProvider"], "settings defaultProvider")}/${jsonString(
		settingsExample["defaultModel"],
		"settings defaultModel",
	)}`;
	assert(enabledModels.includes(defaultRoute), "settings default model must be enabled");
	const thinkingLevel = jsonString(
		settingsExample["defaultThinkingLevel"],
		"settings defaultThinkingLevel",
	);
	assert(
		THINKING_LEVELS.some((level) => level === thinkingLevel),
		"settings thinking level must be valid",
	);
};

const validateAgreement = (
	root: string,
	manifest: Record<string, unknown>,
	kitResources: Record<string, unknown>,
	agreementOverride?: string,
): void => {
	const agreement =
		agreementOverride ??
		readFileSync(
			join(
				root,
				jsonString(
					kitResources["workingAgreementTemplate"],
					"kitResources.workingAgreementTemplate",
				),
			),
			"utf-8",
		);
	for (const section of jsonStrings(
		manifest["workingAgreementSections"],
		"workingAgreementSections",
	)) {
		const start = `<!-- fitch-pi-kit:${section}:start -->`;
		const end = `<!-- fitch-pi-kit:${section}:end -->`;
		assert(
			agreement.split(start).length === 2 &&
				agreement.split(end).length === 2 &&
				agreement.indexOf(start) < agreement.indexOf(end),
			`working-agreement template must contain one complete ${section} block`,
		);
	}
};

const validateRoamPlugin = (
	root: string,
	packageJson: Record<string, unknown>,
	roamPluginOverride?: Record<string, unknown>,
	roamPackageJsonOverride?: Record<string, unknown>,
): void => {
	const chord = jsonField(packageJson, "chord", "package chord");
	const plugins = jsonStrings(chord["plugins"], "package chord.plugins");
	assert(plugins.includes("roam"), 'package.json chord.plugins must include "roam"');

	const roamPluginPath = join("roam", "plugin.json");
	if (roamPluginOverride === undefined) {
		assert(
			lstatSync(join(root, roamPluginPath), { throwIfNoEntry: false })?.isFile() === true,
			"roam/plugin.json must exist",
		);
	}
	const roamPlugin = roamPluginOverride ?? readJsonDocument(root, roamPluginPath);
	assert(
		roamPlugin["version"] === packageJson["version"],
		"roam/plugin.json version must match package.json",
	);
	const requires = jsonStrings(roamPlugin["requires"], "roam/plugin.json requires");
	assert(
		new Set(requires).size === requires.length,
		"roam/plugin.json requires must not contain duplicates",
	);
	for (const requiredPlugin of ["pi.harness", "pi.providers"] as const) {
		assert(
			requires.includes(requiredPlugin),
			`roam/plugin.json requires must include ${requiredPlugin}`,
		);
	}

	const roamPackagePath = join("roam", "package.json");
	if (roamPackageJsonOverride === undefined) {
		assert(
			lstatSync(join(root, roamPackagePath), { throwIfNoEntry: false })?.isFile() === true,
			"roam/package.json must exist",
		);
	}
	const roamPackageJson = roamPackageJsonOverride ?? readJsonDocument(root, roamPackagePath);
	assert(
		roamPackageJson["version"] === packageJson["version"],
		"roam/package.json version must match package.json",
	);

	const rootDeps = jsonField(packageJson, "dependencies", "package.json dependencies");
	const roamDeps = jsonField(roamPackageJson, "dependencies", "roam/package.json dependencies");
	for (const name of ["decimal.js", "expr-eval-fork", "unbash"]) {
		assert(typeof rootDeps[name] === "string", `package.json dependencies must include ${name}`);
		assert(Object.hasOwn(roamDeps, name), `roam/package.json dependencies must include ${name}`);
	}
	for (const field of ["dependencies", "optionalDependencies"] as const) {
		const rawDeps = roamPackageJson[field];
		if (rawDeps === undefined) {
			continue;
		}
		const deps = requireRecord(rawDeps, `roam/package.json ${field}`);
		for (const [name, version] of Object.entries(deps)) {
			const forbidden = forbiddenRoamDependency(name, version);
			assert(
				forbidden === undefined,
				`roam/package.json ${field} must not include ${forbidden ?? name}`,
			);
			const rootVersion = rootDeps[name];
			if (rootVersion !== undefined) {
				assert(
					version === rootVersion,
					`roam/package.json ${field}.${name} must match package.json dependencies.${name}`,
				);
			}
		}
	}
};

const validateRoamLockfile = (
	root: string,
	roamPackageLockOverride?: Record<string, unknown>,
): void => {
	const roamLockPath = join("roam", "package-lock.json");
	const roamPackageLock =
		roamPackageLockOverride ??
		(lstatSync(join(root, roamLockPath), { throwIfNoEntry: false })?.isFile() === true
			? readJsonDocument(root, roamLockPath)
			: undefined);
	if (roamPackageLock === undefined) {
		return;
	}
	validateLockfilePackages(
		jsonField(roamPackageLock, "packages", "roam/package-lock.json packages"),
		"roam/package-lock.json",
	);
};

const validateSubpathExports = (root: string, packageJson: Record<string, unknown>): void => {
	const exportsMap = jsonField(packageJson, "exports", "package exports");
	const hasDist = lstatSync(join(root, "dist"), { throwIfNoEntry: false })?.isDirectory() === true;
	for (const { subpath, expectedImport, expectedTypes } of SUBPATH_EXPORTS) {
		const entry = jsonField(exportsMap, subpath, `package exports ${subpath}`);
		const typesPath = jsonString(entry["types"], `package exports ${subpath}.types`);
		assert(
			typesPath === expectedTypes,
			`package.json exports["${subpath}"].types must be ${expectedTypes}`,
		);
		assert(
			lstatSync(join(root, typesPath), { throwIfNoEntry: false })?.isFile() === true,
			`package.json exports["${subpath}"].types target missing: ${typesPath}`,
		);
		const importPath = jsonString(entry["import"], `package exports ${subpath}.import`);
		assert(
			importPath === expectedImport,
			`package.json exports["${subpath}"].import must be ${expectedImport}`,
		);
		if (hasDist) {
			assert(
				lstatSync(join(root, importPath), { throwIfNoEntry: false })?.isFile() === true,
				`built export target missing: ${importPath}`,
			);
		}
	}
};

/** Validates structural agreement between manifest, package metadata, lockfile, settings, and prompts. */
export function validateKit(input: ValidateKitInput): { ok: true; manifestChecked: true } {
	const { root } = input;
	const manifest = input.manifest ?? readJsonDocument(root, "setup-manifest.json");
	const packageJson = input.packageJson ?? readJsonDocument(root, "package.json");
	const packageLock = input.packageLock ?? readJsonDocument(root, "package-lock.json");
	const settingsExample =
		input.settingsExample ?? readJsonDocument(root, join("examples", "settings.json"));

	const piFloor = validateRuntimeAndLockfile(manifest, packageJson, packageLock);
	validatePiCohort(packageJson, piFloor);
	const kitResources = validateBundledResources(root, manifest, packageJson, input.promptOverrides);
	validateRoamPlugin(root, packageJson, input.roamPlugin, input.roamPackageJson);
	validateRoamLockfile(root, input.roamPackageLock);
	validateSubpathExports(root, packageJson);
	validatePackageSources(manifest);
	validateModelRoutesAndSettings(manifest, settingsExample);
	validateAgreement(root, manifest, kitResources, input.agreement);

	return { ok: true, manifestChecked: true };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	console.log(JSON.stringify(validateKit({ root: resolve(import.meta.dirname, "..") }), null, 2));
}
