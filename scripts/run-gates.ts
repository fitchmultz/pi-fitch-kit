#!/usr/bin/env node
// Canonical acceptance runner: execute every gate and aggregate the results
// so one failing gate cannot hide the outcome of the others.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isRecord } from "../extensions/record.ts";

/** One acceptance gate and the command or check that runs it. */
type Gate =
	| {
			name: string;
			command: readonly [string, ...string[]];
			cwd?: string;
			requireNonZeroPass?: boolean;
	  }
	| {
			name: string;
			check: () => boolean;
	  };

type Mode = "all" | "static" | "runtime" | "roam";

const parseMode = (arg: string | undefined): Mode => {
	if (arg === undefined) {
		return "all";
	}
	if (arg === "static" || arg === "runtime" || arg === "roam") {
		return arg;
	}
	console.error(`Unknown gate mode "${arg}". Expected: static, runtime, roam, or omitted.`);
	process.exit(1);
};

const which = (binary: string): string | undefined => {
	const result = spawnSync("sh", ["-c", `command -v -- "$1"`, "sh", binary], {
		encoding: "utf8",
	});
	if (result.status !== 0) {
		return undefined;
	}
	const found = result.stdout.trim();
	return found.length > 0 ? found : undefined;
};

const mode = parseMode(process.argv[2]);
const tsc = resolve("node_modules/typescript/bin/tsc");
const oxlint = resolve("node_modules/oxlint/bin/oxlint");
const oxfmt = resolve("node_modules/oxfmt/bin/oxfmt");
const lint = ["--type-aware", "--deny-warnings"] as const;
const hasRoamSdk = existsSync("roam/node_modules/@earendil-works/pi-roam");
const inCi = process.env["CI"] === "true";

if (mode === "roam" && !hasRoamSdk) {
	console.error("Roam SDK is not installed: run npm ci --prefix roam --ignore-scripts.");
	process.exit(1);
}

const gates: Gate[] = [];

const runWaiverProbe = (id: string, removalCommand: string): boolean => {
	const probeResult = spawnSync("sh", ["-c", removalCommand], {
		cwd: process.cwd(),
		stdio: "ignore",
	});
	if (probeResult.error !== undefined) {
		console.error(`Waiver ${id}: failed to execute removalCommand: ${probeResult.error.message}`);
		return false;
	}
	if (probeResult.status === 0) {
		console.error(`Waiver ${id} is stale: removalCommand exited 0.`);
		return false;
	}
	if (probeResult.status !== 1) {
		const detail =
			probeResult.signal !== null
				? `was terminated by ${probeResult.signal}`
				: `exited ${String(probeResult.status)}`;
		console.error(`Waiver ${id}: broken removalCommand ${detail}; expected exit 1 while active.`);
		return false;
	}
	return true;
};

const probeNonRoamWaivers = (): boolean => {
	const parsed: unknown = JSON.parse(readFileSync(".fitchhub/standards-record.json", "utf8"));
	if (!isRecord(parsed) || !Array.isArray(parsed["waivers"])) {
		console.error("Invalid .fitchhub/standards-record.json: missing waivers array.");
		return false;
	}
	let ok = true;
	const skippedRoam: string[] = [];
	for (const entry of parsed["waivers"]) {
		if (!isRecord(entry) || typeof entry["removalCommand"] !== "string") {
			continue;
		}
		const removalCommand = entry["removalCommand"].trim();
		if (removalCommand.length === 0) {
			continue;
		}
		const id = typeof entry["id"] === "string" ? entry["id"] : "unknown";
		const scope = typeof entry["scope"] === "string" ? entry["scope"] : "";
		if (scope === "roam" || scope.startsWith("roam/")) {
			skippedRoam.push(id);
			continue;
		}
		if (!runWaiverProbe(id, removalCommand)) {
			ok = false;
		}
	}
	if (skippedRoam.length > 0) {
		console.log(
			`Skipping Roam waiver probe (${skippedRoam.join(", ")}): install the SDK with npm ci --prefix roam --ignore-scripts.`,
		);
	}
	return ok;
};

if (mode === "all" || mode === "static") {
	gates.push(
		{ name: "typecheck", command: [process.execPath, tsc, "--noEmit"] },
		{
			name: "declarations typecheck",
			command: [process.execPath, tsc, "--noEmit", "-p", "tsconfig.declarations.json"],
		},
		{
			name: "durable typecheck",
			command: [process.execPath, tsc, "--noEmit", "-p", "durable/tsconfig.json"],
		},
		{ name: "lint", command: [process.execPath, oxlint, ...lint, "."] },
		{ name: "format", command: [process.execPath, oxfmt, "--check", "."] },
		{ name: "size", command: ["sh", "tools/check-size.sh", "--root", "."] },
		...(hasRoamSdk
			? [
					{
						name: "waivers",
						command: [process.execPath, "tools/check-waivers.mjs", "--probe"] as const,
					},
				]
			: [
					{ name: "waivers", command: [process.execPath, "tools/check-waivers.mjs"] as const },
					{ name: "root waivers probe", check: probeNonRoamWaivers },
				]),
		{ name: "directives", command: [process.execPath, "scripts/check-directives.ts"] },
		{ name: "workflow pins", command: [process.execPath, "scripts/check-workflow-pins.ts"] },
		{ name: "validate", command: [process.execPath, "scripts/validate.ts"] },
	);

	const actionlintBin = which("actionlint");
	const shellcheckBin = which("shellcheck");
	if (shellcheckBin !== undefined) {
		gates.push({ name: "shellcheck", command: [shellcheckBin, "tools/check-size.sh"] });
	} else if (inCi) {
		console.error("Missing required CI tool on PATH: shellcheck");
		process.exit(1);
	}
	if (actionlintBin !== undefined && shellcheckBin !== undefined) {
		gates.push({
			name: "actionlint",
			command: [
				actionlintBin,
				"-shellcheck",
				shellcheckBin,
				".github/workflows/pi-compatibility.yml",
			],
		});
	} else if (inCi) {
		console.error("Missing required CI tool on PATH: actionlint");
		process.exit(1);
	}
}

if (mode === "all" || mode === "roam") {
	if (hasRoamSdk) {
		if (mode === "roam") {
			gates.push({
				name: "waivers",
				command: [process.execPath, "tools/check-waivers.mjs", "--probe"],
			});
		}
		const roamNode = [
			process.execPath,
			"--disable-warning=ExperimentalWarning",
			"--import",
			"@earendil-works/pi-roam/v1/testing/register",
			"--test",
		] as const;
		gates.push(
			{
				name: "roam typecheck",
				command: [process.execPath, tsc, "--noEmit", "-p", "roam/tsconfig.json"],
			},
			{
				name: "roam lint",
				command: [process.execPath, oxlint, ...lint, "-c", ".oxlintrc.roam.jsonc", "roam"],
			},
			{
				name: "roam worker tests",
				command: [...roamNode, "test/worker.test.ts"],
				cwd: "roam",
			},
			{
				name: "roam component tests",
				command: [...roamNode, "--test-force-exit", "test/web.component.test.tsx"],
				cwd: "roam",
				requireNonZeroPass: inCi,
			},
		);
	} else {
		console.log(
			"Skipping Roam typecheck, lint, and tests: install the SDK with npm ci --prefix roam --ignore-scripts.",
		);
	}
}

if (mode === "all" || mode === "runtime") {
	const testFiles = readdirSync("tests")
		.filter((name) => name.endsWith(".test.ts") && name !== "package-smoke.test.ts")
		.sort((a, b) => a.localeCompare(b))
		.map((name) => `tests/${name}`);
	assert(testFiles.length > 0, "No runtime test suites found in tests/*.test.ts");
	gates.push({ name: "tests", command: [process.execPath, "--test", ...testFiles] });
}

const failures: string[] = [];
// Boundary tests create their own main and delegated sessions. Don't let an
// agent running the test suite turn every fixture into a child.
const testEnv = { ...process.env };
delete testEnv["PI_INTERCOM_PARENT_SESSION_ID"];

for (const gate of gates) {
	console.log(`\n=== ${gate.name} ===`);
	if ("check" in gate) {
		if (!gate.check()) {
			failures.push(gate.name);
		}
		continue;
	}
	const [command, ...args] = gate.command;
	const capture = gate.requireNonZeroPass === true;
	const result = spawnSync(command, args, {
		stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit",
		encoding: "utf8",
		env: gate.name === "tests" ? testEnv : process.env,
		...(gate.cwd === undefined ? {} : { cwd: gate.cwd }),
	});
	if (capture && typeof result.stdout === "string" && result.stdout.length > 0) {
		process.stdout.write(result.stdout);
	}
	if (result.error !== undefined) {
		console.error(`failed to start ${gate.name} (${command}): ${result.error.message}`);
		failures.push(gate.name);
	} else if (result.signal !== null) {
		console.error(`${gate.name} terminated by signal ${result.signal}`);
		failures.push(gate.name);
	} else if (result.status !== 0) {
		failures.push(gate.name);
	} else if (capture) {
		const output = typeof result.stdout === "string" ? result.stdout : "";
		const passMatch = [...output.matchAll(/^(?:ℹ|#)\s+pass\s+(\d+)\s*$/gmu)].at(-1);
		const skippedMatch = [...output.matchAll(/^(?:ℹ|#)\s+skipped\s+(\d+)\s*$/gmu)].at(-1);
		const passed = passMatch?.[1] === undefined ? 0 : Number.parseInt(passMatch[1], 10);
		const skipped = skippedMatch?.[1] === undefined ? 0 : Number.parseInt(skippedMatch[1], 10);
		if (passed < 1 || skipped > 0) {
			console.error(
				`${gate.name} requires executed browser component tests (observed pass=${passed}, skipped=${skipped}).`,
			);
			failures.push(gate.name);
		}
	}
}

console.log("\n=== summary ===");
for (const gate of gates) {
	const status = failures.includes(gate.name) ? "FAIL" : "pass";
	console.log(`${gate.name}: ${status}`);
}
if (failures.length > 0) {
	console.error(`failed gates: ${failures.join(", ")}`);
	process.exit(1);
}
