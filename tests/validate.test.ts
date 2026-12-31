#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	jsonField,
	jsonList,
	jsonNumber,
	jsonString,
	jsonStrings,
	requireRecord,
} from "./support/test-harness.test-support.ts";
import { validateKit } from "../scripts/validate.ts";

/** The validator inputs a regression case varies. */
type ValidatorInput = {
	manifest: Record<string, unknown>;
	packageJson: Record<string, unknown>;
	packageLock: Record<string, unknown>;
	settings: Record<string, unknown>;
	agreement: string;
	promptOverrides?: ReadonlyMap<string, string>;
	roamPlugin?: Record<string, unknown>;
	roamPackageJson?: Record<string, unknown>;
};

/** Derives one regression case's inputs from the checked-in ones. */
type ValidatorChange = (base: ValidatorInput) => ValidatorInput;

const root = resolve(import.meta.dirname, "..");

const baseManifest = requireRecord(
	JSON.parse(readFileSync(join(root, "setup-manifest.json"), "utf8")),
	"setup-manifest.json",
);
const baseSettings = requireRecord(
	JSON.parse(readFileSync(join(root, "examples/settings.json"), "utf8")),
	"examples/settings.json",
);
const agreementPath = jsonString(
	jsonField(baseManifest, "kitResources", "manifest kitResources")["workingAgreementTemplate"],
	"kitResources.workingAgreementTemplate",
);
const base: ValidatorInput = {
	manifest: baseManifest,
	packageJson: requireRecord(
		JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
		"package.json",
	),
	packageLock: requireRecord(
		JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")),
		"package-lock.json",
	),
	settings: baseSettings,
	agreement: readFileSync(join(root, agreementPath), "utf8"),
};
const baseCompaction = jsonField(baseSettings, "compaction", "settings compaction");
const defaultRoute = `${jsonString(baseSettings["defaultProvider"], "settings defaultProvider")}/${jsonString(baseSettings["defaultModel"], "settings defaultModel")}`;

const validate = (
	change: ValidatorChange = (input) => input,
): { ok: true; manifestChecked: true } => {
	const input = change(base);
	return validateKit({
		root,
		manifest: input.manifest,
		packageJson: input.packageJson,
		packageLock: input.packageLock,
		settingsExample: input.settings,
		agreement: input.agreement,
		...(input.promptOverrides === undefined ? {} : { promptOverrides: input.promptOverrides }),
		...(input.roamPlugin === undefined ? {} : { roamPlugin: input.roamPlugin }),
		...(input.roamPackageJson === undefined ? {} : { roamPackageJson: input.roamPackageJson }),
	});
};

const rejects = (change: ValidatorChange, message: string): void => {
	assert.throws(
		() => validate(change),
		(error: unknown) => {
			assert.ok(error instanceof Error, "validator must throw an Error");
			assert.notEqual(error.name, "TypeError", error.message);
			assert.ok(error.message.includes(message), error.message);
			return true;
		},
	);
};

const withWindow = (input: ValidatorInput, route: string, value: unknown): ValidatorInput => ({
	...input,
	manifest: {
		...input.manifest,
		modelContextWindows: {
			...jsonField(input.manifest, "modelContextWindows", "manifest modelContextWindows"),
			[route]: value,
		},
	},
});

const withSettings = (input: ValidatorInput, patch: Record<string, unknown>): ValidatorInput => ({
	...input,
	settings: { ...input.settings, ...patch },
});

const corePackage = (manifest: Record<string, unknown>, id: string): Record<string, unknown> =>
	requireRecord(
		jsonList(manifest["corePackages"], "manifest corePackages")
			.map((entry) => requireRecord(entry, "core package"))
			.find((entry) => entry["id"] === id),
		`core package ${id}`,
	);

const withCoreSource = (input: ValidatorInput, id: string, source: string): ValidatorInput => {
	const manifest = structuredClone(input.manifest);
	corePackage(manifest, id)["source"] = source;
	return { ...input, manifest };
};

const withPiCohort =
	(devVersion: string, floor: string): ValidatorChange =>
	(input) => {
		const packageJson = structuredClone(input.packageJson);
		const devPins = jsonField(packageJson, "devDependencies", "package devDependencies");
		for (const dependency of [
			"@earendil-works/pi-ai",
			"@earendil-works/pi-coding-agent",
			"@earendil-works/pi-tui",
		]) {
			devPins[dependency] = devVersion;
		}
		return {
			...input,
			packageJson,
			manifest: {
				...input.manifest,
				runtime: { ...jsonField(input.manifest, "runtime", "manifest runtime"), pi: floor },
			},
		};
	};

await test("the validator CLI exits 0 on the checked-in repository", () => {
	const result = spawnSync(process.execPath, [join(root, "scripts/validate.ts")], {
		encoding: "utf8",
	});
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { ok: true, manifestChecked: true });
});

await test("context windows must be safe integers exceeding compaction reserve plus recent tokens", () => {
	const reserveAndRecent =
		jsonNumber(baseCompaction["reserveTokens"], "compaction.reserveTokens") +
		jsonNumber(baseCompaction["keepRecentTokens"], "compaction.keepRecentTokens");
	for (const valid of [reserveAndRecent + 1, 600_000]) {
		assert.deepEqual(
			validate((input) => withWindow(input, defaultRoute, valid)),
			{ ok: true, manifestChecked: true },
		);
	}
	for (const invalid of [
		0,
		-1,
		320_000.5,
		Number.MAX_SAFE_INTEGER + 1,
		"320000",
		null,
		reserveAndRecent,
	]) {
		rejects(
			(input) => withWindow(input, defaultRoute, invalid),
			`modelContextWindows value for ${defaultRoute} must be a safe integer exceeding the compaction reserve plus recent tokens`,
		);
	}
});

await test("settings routes and compaction fields reject invalid or unmanaged values without TypeError", () => {
	const enabled = jsonStrings(base.settings["enabledModels"], "settings enabledModels");
	const firstEnabled = enabled[0];
	assert.ok(firstEnabled !== undefined);
	const routeCases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
		[
			{ enabledModels: [...enabled, "unmanaged/model"] },
			"settings enabled model unmanaged/model must be a manifest model route",
		],
		[{ defaultModel: "unmanaged" }, "settings default model must be enabled"],
		[{ enabledModels: [] }, "settings default model must be enabled"],
		[{ enabledModels: [...enabled, firstEnabled] }, "settings enabledModels must be unique"],
		[{ defaultThinkingLevel: "turbo" }, "settings thinking level must be valid"],
	];
	for (const [patch, message] of routeCases) {
		rejects((input) => withSettings(input, patch), message);
	}

	const compactionCases: ReadonlyArray<readonly [unknown, string]> = [
		[undefined, "compaction.reserveTokens must be a positive safe integer"],
		[null, "compaction.reserveTokens must be a positive safe integer"],
		[{}, "compaction.reserveTokens must be a positive safe integer"],
		[{ keepRecentTokens: 30_000 }, "compaction.reserveTokens must be a positive safe integer"],
		[
			{ reserveTokens: baseCompaction["reserveTokens"] },
			"compaction.keepRecentTokens must be a positive safe integer",
		],
	];
	for (const [compaction, message] of compactionCases) {
		rejects((input) => withSettings(input, { compaction }), message);
	}
});

await test("package sources must be unpinned, unique, and not retired", () => {
	for (const source of [
		"npm:@fitchmultz/pi-subagents@1.0.0",
		"git:github.com/fitchmultz/pi-subagents@v1",
		"https://github.com/fitchmultz/pi-subagents",
	]) {
		rejects(
			(input) => withCoreSource(input, "subagents", source),
			`corePackages subagents must use an unpinned npm or Git source: ${source}`,
		);
	}
	const retiredSource = jsonStrings(
		base.manifest["retiredPackageSourcesWithBuiltinChangeWorkingDir"],
		"retiredPackageSourcesWithBuiltinChangeWorkingDir",
	)[0];
	assert.ok(retiredSource !== undefined);
	rejects(
		(input) => withCoreSource(input, "subagents", retiredSource),
		"corePackages subagents cannot also be retired",
	);
	const mcpSource = jsonString(corePackage(base.manifest, "mcp")["source"], "mcp source");
	rejects(
		(input) => withCoreSource(input, "subagents", mcpSource),
		`package source ${mcpSource} must be listed once`,
	);
});

await test("each manifest working-agreement section needs one complete managed block", () => {
	rejects(
		(input) => ({
			...input,
			agreement: input.agreement.replace("<!-- fitch-pi-kit:process:end -->", ""),
		}),
		"working-agreement template must contain one complete process block",
	);
	rejects(
		(input) => ({
			...input,
			agreement: `${input.agreement}\n<!-- fitch-pi-kit:baseline:start -->\n`,
		}),
		"working-agreement template must contain one complete baseline block",
	);
});

await test("prompt frontmatter and globs enforce CRLF tolerance, portability, and non-empty matches", () => {
	const originalPrompt = readFileSync(join(root, "prompts/fitch-setup.md"), "utf8");
	assert.deepEqual(
		validate((input) => ({
			...input,
			promptOverrides: new Map([
				["prompts/fitch-setup.md", originalPrompt.replace(/\r?\n/g, "\r\n")],
			]),
		})),
		{ ok: true, manifestChecked: true },
	);
	rejects(
		(input) => ({
			...input,
			promptOverrides: new Map([
				[
					"prompts/fitch-setup.md",
					originalPrompt.replace("description:", "model: openai/gpt-6-astra\ndescription:"),
				],
			]),
		}),
		"prompt prompts/fitch-setup.md uses non-portable frontmatter key: model",
	);
	rejects(
		(input) => ({
			...input,
			packageJson: {
				...input.packageJson,
				pi: {
					...jsonField(input.packageJson, "pi", "package.json pi"),
					prompts: ["./prompts/*.md", "./prompts/missing/*.md"],
				},
			},
			manifest: {
				...input.manifest,
				kitResources: {
					...jsonField(input.manifest, "kitResources", "manifest kitResources"),
					prompts: ["prompts/*.md", "prompts/missing/*.md"],
				},
			},
		}),
		"manifest prompt glob matched no files: prompts/missing/*.md",
	);
});

await test("manifest runtime.pi floor and Pi dev cohort enforce canonical semver ordering", () => {
	const devPin = jsonString(
		jsonField(base.packageJson, "devDependencies", "package devDependencies")[
			"@earendil-works/pi-coding-agent"
		],
		"Pi development pin",
	);
	for (const [devVersion, floor] of [
		[devPin, ">=1.9.0"],
		[devPin, `>=${devPin}`],
		// Numeric semver ordering disagrees with plain lexicographic ordering (1.10.0 > 1.9.1).
		["1.10.0", ">=1.9.1"],
	] as const) {
		assert.deepEqual(validate(withPiCohort(devVersion, floor)), {
			ok: true,
			manifestChecked: true,
		});
	}
	const invalidCohorts: ReadonlyArray<readonly [string, string, string]> = [
		[devPin, ">=01.9.1", "runtime.pi must be a >=x.y.z floor"],
		[devPin, ">=999.0.0", "manifest runtime.pi floor must not exceed the Pi development version"],
		["1.9.1", ">=1.10.0", "manifest runtime.pi floor must not exceed the Pi development version"],
		[
			`0${devPin}`,
			">=1.9.0",
			"@earendil-works/pi-coding-agent must pin an exact Pi development baseline",
		],
	];
	for (const [devVersion, floor, message] of invalidCohorts) {
		rejects(withPiCohort(devVersion, floor), message);
	}
});

await test("multi-target Chord plugin, Roam dependency isolation, and subpath exports stay aligned", () => {
	const roamPlugin = requireRecord(
		JSON.parse(readFileSync(join(root, "roam/plugin.json"), "utf8")),
		"roam/plugin.json",
	);
	const roamPackageJson = requireRecord(
		JSON.parse(readFileSync(join(root, "roam/package.json"), "utf8")),
		"roam/package.json",
	);

	const pluginCases: ReadonlyArray<readonly [ValidatorChange, string]> = [
		[
			(input) => ({ ...input, packageJson: { ...input.packageJson, chord: { plugins: [] } } }),
			'package.json chord.plugins must include "roam"',
		],
		[
			(input) => ({ ...input, roamPlugin: { ...roamPlugin, version: "0.0.1" } }),
			"roam/plugin.json version must match package.json",
		],
		[
			(input) => ({ ...input, roamPlugin: { ...roamPlugin, requires: ["pi.providers"] } }),
			"roam/plugin.json requires must include pi.harness",
		],
		[
			(input) => ({ ...input, roamPlugin: { ...roamPlugin, requires: ["pi.harness"] } }),
			"roam/plugin.json requires must include pi.providers",
		],
		[
			(input) => ({
				...input,
				roamPlugin: { ...roamPlugin, requires: ["pi.harness", "pi.providers", "pi.harness"] },
			}),
			"roam/plugin.json requires must not contain duplicates",
		],
		[
			(input) => ({ ...input, roamPackageJson: { ...roamPackageJson, version: "0.0.1" } }),
			"roam/package.json version must match package.json",
		],
	];
	for (const [change, message] of pluginCases) {
		rejects(change, message);
	}

	const roamDeps = jsonField(roamPackageJson, "dependencies", "roam dependencies");
	const rootDeps = jsonField(base.packageJson, "dependencies", "package dependencies");
	for (const dep of ["decimal.js", "expr-eval-fork", "unbash"] as const) {
		const withoutRoam = { ...roamDeps };
		delete withoutRoam[dep];
		rejects(
			(input) => ({ ...input, roamPackageJson: { ...roamPackageJson, dependencies: withoutRoam } }),
			`roam/package.json dependencies must include ${dep}`,
		);
		const withoutRoot = { ...rootDeps };
		delete withoutRoot[dep];
		rejects(
			(input) => ({ ...input, packageJson: { ...input.packageJson, dependencies: withoutRoot } }),
			`package.json dependencies must include ${dep}`,
		);
	}

	for (const field of ["dependencies", "optionalDependencies"] as const) {
		const existing = field === "dependencies" ? roamDeps : {};
		const forbiddenEntries: ReadonlyArray<readonly [string, string, string]> = [
			["marked", "1.0.0", "marked"],
			["@earendil-works/pi-roam", "1.0.0", "@earendil-works/pi-roam"],
			["@earendil-works/pi-durable", "1.0.0", "@earendil-works/pi-durable"],
			["markdown", "npm:marked@16", "marked"],
			["roamHost", "npm:@earendil-works/pi-roam@^1.12.0", "@earendil-works/pi-roam"],
		];
		for (const [name, spec, target] of forbiddenEntries) {
			rejects(
				(input) => ({
					...input,
					roamPackageJson: { ...roamPackageJson, [field]: { ...existing, [name]: spec } },
				}),
				`roam/package.json ${field} must not include ${target}`,
			);
		}
		rejects(
			(input) => ({
				...input,
				roamPackageJson: { ...roamPackageJson, [field]: { ...existing, unbash: "0.0.1" } },
			}),
			`roam/package.json ${field}.unbash must match package.json dependencies.unbash`,
		);
	}

	const exportCases: ReadonlyArray<readonly [string, "types" | "import", string, string]> = [
		[
			"./durable",
			"types",
			"./types/missing.d.ts",
			'package.json exports["./durable"].types must be ./types/durable/index.d.ts',
		],
		[
			"./durable",
			"import",
			"./durable/index.ts",
			'package.json exports["./durable"].import must be ./dist/durable/index.js',
		],
		[
			"./tts",
			"types",
			"./extensions/tts-core.ts",
			'package.json exports["./tts"].types must be ./types/tts.d.ts',
		],
	];
	for (const [subpath, key, value, message] of exportCases) {
		rejects((input) => {
			const packageJson = structuredClone(input.packageJson);
			const exportsMap = jsonField(packageJson, "exports", "package exports");
			const entry = jsonField(exportsMap, subpath, `package exports ${subpath}`);
			entry[key] = value;
			return { ...input, packageJson };
		}, message);
	}
});
