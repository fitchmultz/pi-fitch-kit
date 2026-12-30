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
/** Registered node:test cases; collected so the runner owns execution order. */
const suite: Array<Promise<unknown>> = [];

const baseManifest: Record<string, unknown> = requireRecord(
	JSON.parse(readFileSync(join(root, "setup-manifest.json"), "utf8")),
	"setup-manifest.json",
);
const baseSettings: Record<string, unknown> = requireRecord(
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

suite.push(
	test("the validator CLI exits 0 on the checked-in repository", () => {
		const result = spawnSync(process.execPath, [join(root, "scripts/validate.ts")], {
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { ok: true, manifestChecked: true });
	}),
);

suite.push(
	test("the public setup points to the validated settings and leaves diagram creation automatic", () => {
		assert.deepEqual(validate(), { ok: true, manifestChecked: true });
		assert.equal(
			jsonField(base.manifest, "kitResources", "manifest kitResources")["settingsExample"],
			"examples/settings.json",
		);
		assert.doesNotMatch(
			JSON.stringify([base.settings, base.manifest]),
			/"diagram-creation":"manual"/,
		);
	}),
);

suite.push(
	test("the checked-in policy accepts another context budget", () => {
		assert.deepEqual(
			validate((input) => withWindow(input, defaultRoute, 600000)),
			{
				ok: true,
				manifestChecked: true,
			},
		);
	}),
);

suite.push(
	test("context windows must be safe integers above the compaction reserve and recent tail", () => {
		const reserveAndRecent =
			jsonNumber(baseCompaction["reserveTokens"], "compaction.reserveTokens") +
			jsonNumber(baseCompaction["keepRecentTokens"], "compaction.keepRecentTokens");
		for (const value of [
			0,
			-1,
			320000.5,
			Number.MAX_SAFE_INTEGER + 1,
			"320000",
			null,
			reserveAndRecent,
		]) {
			rejects(
				(input) => withWindow(input, defaultRoute, value),
				`modelContextWindows value for ${defaultRoute} must be a safe integer exceeding the compaction reserve plus recent tokens`,
			);
		}
	}),
);

suite.push(
	test("the settings example may enable only manifest routes, including its default", () => {
		rejects(
			(input) =>
				withSettings(input, {
					enabledModels: [
						...jsonList(input.settings["enabledModels"], "settings enabledModels"),
						"unmanaged/model",
					],
				}),
			"settings enabled model unmanaged/model must be a manifest model route",
		);
		rejects(
			(input) => withSettings(input, { defaultModel: "unmanaged" }),
			"settings default model must be enabled",
		);
		rejects(
			(input) => withSettings(input, { enabledModels: [] }),
			"settings default model must be enabled",
		);
	}),
);

for (const compaction of [undefined, null, {}, { keepRecentTokens: 30000 }]) {
	suite.push(
		test(`missing reserve (${JSON.stringify(compaction)}) has a useful diagnostic`, () => {
			rejects(
				(input) => withSettings(input, { compaction }),
				"compaction.reserveTokens must be a positive safe integer",
			);
		}),
	);
}

suite.push(
	test("missing recent-token setting has its own diagnostic", () => {
		rejects(
			(input) =>
				withSettings(input, { compaction: { reserveTokens: baseCompaction["reserveTokens"] } }),
			"compaction.keepRecentTokens must be a positive safe integer",
		);
	}),
);

suite.push(
	test("package sources must be unpinned, unique, and not retired", () => {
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
		for (const source of [
			"git:github.com/fitchmultz/pi-change-working-dir",
			"npm:pi-change-working-dir",
			"npm:@fitchmultz/pi-change-working-dir",
		]) {
			rejects(
				(input) => withCoreSource(input, "subagents", source),
				"corePackages subagents cannot also be retired",
			);
		}
		const mcpSource = jsonString(corePackage(base.manifest, "mcp")["source"], "mcp source");
		rejects(
			(input) => withCoreSource(input, "subagents", mcpSource),
			`package source ${mcpSource} must be listed once`,
		);
	}),
);

suite.push(
	test("setup only retires working-directory packages on hosts with the built-in replacement", () => {
		const standaloneCwdSources = [
			"git:github.com/fitchmultz/pi-change-working-dir",
			"npm:pi-change-working-dir",
			"npm:@fitchmultz/pi-change-working-dir",
		];
		assert.equal("retiredPackageSources" in base.manifest, false);
		assert.deepEqual(
			base.manifest["retiredPackageSourcesWithBuiltinChangeWorkingDir"],
			standaloneCwdSources,
		);
	}),
);

suite.push(
	test("each manifest working-agreement section needs one complete managed block", () => {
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
	}),
);

suite.push(
	test("prompt frontmatter accepts CRLF checkouts", () => {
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
	}),
);

suite.push(
	test("prompt frontmatter rejects non-portable model or thinking overrides", () => {
		const originalPrompt = readFileSync(join(root, "prompts/fitch-setup.md"), "utf8");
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
	}),
);

suite.push(
	test("prompt globs that match no files are rejected", () => {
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
	}),
);

suite.push(
	test("manifest runtime.pi must be canonical and no newer than the Pi development version", () => {
		const withFloor =
			(pi: string): ValidatorChange =>
			(input) => ({
				...input,
				manifest: {
					...input.manifest,
					runtime: { ...jsonField(input.manifest, "runtime", "manifest runtime"), pi },
				},
			});

		rejects(withFloor(">=01.9.1"), "runtime.pi must be a >=x.y.z floor");
		const pins = jsonField(base.packageJson, "devDependencies", "package devDependencies");
		const devPin = jsonString(pins["@earendil-works/pi-coding-agent"], "Pi development pin");
		for (const floor of [">=1.9.0", `>=${devPin}`]) {
			assert.deepEqual(validate(withFloor(floor)), { ok: true, manifestChecked: true });
		}
		rejects(
			withFloor(">=999.0.0"),
			"manifest runtime.pi floor must not exceed the Pi development version",
		);

		// Cover cases where numeric semver ordering and plain lexicographic ordering disagree (1.10.0 > 1.9.1).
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
		rejects(
			withPiCohort("1.9.1", ">=1.10.0"),
			"manifest runtime.pi floor must not exceed the Pi development version",
		);
		assert.deepEqual(validate(withPiCohort("1.10.0", ">=1.9.1")), {
			ok: true,
			manifestChecked: true,
		});
	}),
);

suite.push(
	test("Pi development pins cannot have leading zeros", () => {
		rejects((input) => {
			const packageJson = structuredClone(input.packageJson);
			const pins = jsonField(packageJson, "devDependencies", "package devDependencies");
			for (const dependency of [
				"@earendil-works/pi-ai",
				"@earendil-works/pi-coding-agent",
				"@earendil-works/pi-tui",
			]) {
				pins[dependency] = `0${jsonString(pins[dependency], dependency)}`;
			}
			return { ...input, packageJson };
		}, "@earendil-works/pi-coding-agent must pin an exact Pi development baseline");
	}),
);

suite.push(
	test("multi-target Chord plugin and subpath exports must stay aligned", () => {
		const roamPlugin = requireRecord(
			JSON.parse(readFileSync(join(root, "roam/plugin.json"), "utf8")),
			"roam/plugin.json",
		);
		const roamPackageJson = requireRecord(
			JSON.parse(readFileSync(join(root, "roam/package.json"), "utf8")),
			"roam/package.json",
		);

		rejects(
			(input) => ({
				...input,
				packageJson: { ...input.packageJson, chord: { plugins: [] } },
			}),
			'package.json chord.plugins must include "roam"',
		);
		rejects(
			(input) => ({ ...input, roamPlugin: { ...roamPlugin, version: "0.0.1" } }),
			"roam/plugin.json version must match package.json",
		);
		rejects(
			(input) => ({ ...input, roamPlugin: { ...roamPlugin, requires: ["pi.providers"] } }),
			"roam/plugin.json requires must include pi.harness",
		);
		rejects(
			(input) => ({ ...input, roamPlugin: { ...roamPlugin, requires: ["pi.harness"] } }),
			"roam/plugin.json requires must include pi.providers",
		);
		rejects(
			(input) => ({
				...input,
				roamPlugin: { ...roamPlugin, requires: ["pi.harness", "pi.providers", "pi.harness"] },
			}),
			"roam/plugin.json requires must not contain duplicates",
		);
		rejects(
			(input) => ({ ...input, roamPackageJson: { ...roamPackageJson, version: "0.0.1" } }),
			"roam/package.json version must match package.json",
		);
		const dependencies = jsonField(roamPackageJson, "dependencies", "roam dependencies");
		const rootDeps = jsonField(base.packageJson, "dependencies", "package dependencies");
		const required = ["decimal.js", "expr-eval-fork", "unbash"];
		for (const dep of required) {
			const remaining = { ...dependencies };
			delete remaining[dep];
			rejects(
				(input) => ({
					...input,
					roamPackageJson: { ...roamPackageJson, dependencies: remaining },
				}),
				`roam/package.json dependencies must include ${dep}`,
			);
			const remainingRoot = { ...rootDeps };
			delete remainingRoot[dep];
			rejects(
				(input) => ({
					...input,
					packageJson: { ...input.packageJson, dependencies: remainingRoot },
				}),
				`package.json dependencies must include ${dep}`,
			);
		}
		for (const field of ["dependencies", "optionalDependencies"] as const) {
			const existing = field === "dependencies" ? dependencies : {};
			for (const dep of [
				"marked",
				"react",
				"react-dom",
				"@base-ui/react",
				"@earendil-works/elanor",
				"@earendil-works/elanor-markdown",
				"@earendil-works/elanor-react",
				"@earendil-works/pi-roam",
				"@earendil-works/pi-durable",
			]) {
				rejects(
					(input) => ({
						...input,
						roamPackageJson: { ...roamPackageJson, [field]: { ...existing, [dep]: "1.0.0" } },
					}),
					`roam/package.json ${field} must not include ${dep}`,
				);
			}
			for (const [alias, spec, target] of [
				["markdown", "npm:marked@16", "marked"],
				["roamHost", "npm:@earendil-works/pi-roam@^1.12.0", "@earendil-works/pi-roam"],
			] as const) {
				rejects(
					(input) => ({
						...input,
						roamPackageJson: { ...roamPackageJson, [field]: { ...existing, [alias]: spec } },
					}),
					`roam/package.json ${field} must not include ${target}`,
				);
			}
			for (const dep of required) {
				rejects(
					(input) => ({
						...input,
						roamPackageJson: { ...roamPackageJson, [field]: { ...existing, [dep]: "0.0.1" } },
					}),
					`roam/package.json ${field}.${dep} must match package.json dependencies.${dep}`,
				);
			}
		}
		for (const badTypes of [
			"./types/../extensions/expr-eval-fork.d.ts",
			"./types/./durable/index.d.ts",
			"./types/tts.d.ts",
			"./types/missing.d.ts",
			"./types/..\\extensions\\expr-eval-fork.d.ts",
		]) {
			rejects((input) => {
				const packageJson = structuredClone(input.packageJson);
				const exportsMap = jsonField(packageJson, "exports", "package exports");
				const durableExport = jsonField(exportsMap, "./durable", "package exports ./durable");
				durableExport["types"] = badTypes;
				return { ...input, packageJson };
			}, 'package.json exports["./durable"].types must be ./types/durable/index.d.ts');
		}
		rejects((input) => {
			const packageJson = structuredClone(input.packageJson);
			const exportsMap = jsonField(packageJson, "exports", "package exports");
			const ttsExport = jsonField(exportsMap, "./tts", "package exports ./tts");
			ttsExport["types"] = "./extensions/tts-core.ts";
			return { ...input, packageJson };
		}, 'package.json exports["./tts"].types must be ./types/tts.d.ts');
		rejects((input) => {
			const packageJson = structuredClone(input.packageJson);
			const exportsMap = jsonField(packageJson, "exports", "package exports");
			const durableExport = jsonField(exportsMap, "./durable", "package exports ./durable");
			durableExport["import"] = "./durable/index.ts";
			return { ...input, packageJson };
		}, 'package.json exports["./durable"].import must be ./dist/durable/index.js');
	}),
);

await Promise.all(suite);
