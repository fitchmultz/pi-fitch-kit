#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	jsonField,
	jsonList,
	jsonNumber,
	jsonString,
	jsonStrings,
	requireRecord,
} from "./test-harness.ts";

/** The validator inputs a regression case varies. */
type ValidatorInput = {
	manifest: Record<string, unknown>;
	settings: Record<string, unknown>;
	agreement: string;
};

/** Derives one regression case's inputs from the checked-in ones. */
type ValidatorChange = (base: ValidatorInput) => ValidatorInput;

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), "pi-kit-validator-"));
after(() => rmSync(fixture, { recursive: true, force: true }));
cpSync(root, fixture, {
	recursive: true,
	filter: (path: string) => ![".git", "node_modules", ".dogfood"].includes(basename(path)),
});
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
	jsonField(baseManifest, "kitResources", "manifest kitResources").workingAgreementTemplate,
	"kitResources.workingAgreementTemplate",
);
const base: ValidatorInput = {
	manifest: baseManifest,
	settings: baseSettings,
	agreement: readFileSync(join(root, agreementPath), "utf8"),
};
const baseCompaction = jsonField(baseSettings, "compaction", "settings compaction");
const defaultRoute = `${jsonString(baseSettings.defaultProvider, "settings defaultProvider")}/${jsonString(baseSettings.defaultModel, "settings defaultModel")}`;

const validate = (change: ValidatorChange = (input) => input): SpawnSyncReturns<string> => {
	const input = change(base);
	writeFileSync(join(fixture, "setup-manifest.json"), JSON.stringify(input.manifest));
	writeFileSync(join(fixture, "examples/settings.json"), JSON.stringify(input.settings));
	writeFileSync(join(fixture, agreementPath), input.agreement);
	return spawnSync(process.execPath, [join(fixture, "scripts/validate.ts")], { encoding: "utf8" });
};

const rejects = (change: ValidatorChange, message: string): void => {
	const result = validate(change);
	assert.equal(result.status, 1, `validator must reject this input: ${result.stdout}`);
	assert.ok(result.stderr.includes(`Error: ${message}`), result.stderr);
	assert.ok(!result.stderr.includes("TypeError"), result.stderr);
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
		jsonList(manifest.corePackages, "manifest corePackages")
			.map((entry) => requireRecord(entry, "core package"))
			.find((entry) => entry.id === id),
		`core package ${id}`,
	);

const withCoreSource = (input: ValidatorInput, id: string, source: string): ValidatorInput => {
	const manifest = structuredClone(input.manifest);
	corePackage(manifest, id).source = source;
	return { ...input, manifest };
};

suite.push(
	test("the checked-in policy passes and accepts another context budget", () => {
		assert.equal(validate().status, 0);
		const result = validate((input) => withWindow(input, defaultRoute, 600000));
		assert.equal(result.status, 0, result.stderr);
	}),
);

suite.push(
	test("context windows must be safe integers above the compaction reserve and recent tail", () => {
		const reserveAndRecent =
			jsonNumber(baseCompaction.reserveTokens, "compaction.reserveTokens") +
			jsonNumber(baseCompaction.keepRecentTokens, "compaction.keepRecentTokens");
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
						...jsonList(input.settings.enabledModels, "settings enabledModels"),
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
				withSettings(input, { compaction: { reserveTokens: baseCompaction.reserveTokens } }),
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
			"git:github.com/fitchmultz/pi-intercom",
			"git:github.com/fitchmultz/pi-change-working-dir",
			"npm:pi-change-working-dir",
			"npm:@fitchmultz/pi-change-working-dir",
		]) {
			rejects(
				(input) => withCoreSource(input, "subagents", source),
				"corePackages subagents cannot also be retired",
			);
		}
		const mcpSource = jsonString(corePackage(base.manifest, "mcp").source, "mcp source");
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
		const unconditional = jsonStrings(
			base.manifest.retiredPackageSources,
			"unconditional retirements",
		);
		assert.ok(standaloneCwdSources.every((source) => !unconditional.includes(source)));
		assert.deepEqual(
			base.manifest.retiredPackageSourcesWithBuiltinChangeWorkingDir,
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
	test("prompt frontmatter rejects non-portable model or thinking overrides", () => {
		const promptFile = join(fixture, "prompts/fitch-setup.md");
		const originalPrompt = readFileSync(promptFile, "utf8");
		try {
			writeFileSync(
				promptFile,
				originalPrompt.replace("description:", "model: openai/gpt-6-astra\ndescription:"),
			);
			const result = validate();
			assert.equal(result.status, 1);
			assert.ok(
				result.stderr.includes(
					"Error: prompt prompts/fitch-setup.md uses non-portable frontmatter key: model",
				),
				result.stderr,
			);
		} finally {
			writeFileSync(promptFile, originalPrompt);
		}
	}),
);

suite.push(
	test("prompt globs that match no files are rejected", () => {
		const packageFile = join(fixture, "package.json");
		const originalPackage = readFileSync(packageFile, "utf8");
		try {
			const pkg = requireRecord(JSON.parse(originalPackage), "package.json");
			const pi = jsonField(pkg, "pi", "package.json pi");
			writeFileSync(
				packageFile,
				JSON.stringify({
					...pkg,
					pi: { ...pi, prompts: ["./prompts/*.md", "./prompts/missing/*.md"] },
				}),
			);
			rejects(
				(input) => ({
					...input,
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
		} finally {
			writeFileSync(packageFile, originalPackage);
		}
	}),
);

suite.push(
	test("manifest runtime.pi floor must match the locked Pi development baseline", () => {
		rejects(
			(input) => ({
				...input,
				manifest: {
					...input.manifest,
					runtime: {
						...jsonField(input.manifest, "runtime", "manifest runtime"),
						pi: ">=1.5.0",
					},
				},
			}),
			"manifest runtime.pi floor must match the locked @earendil-works/pi-coding-agent floor",
		);
	}),
);
