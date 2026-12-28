#!/usr/bin/env node
// Canonical acceptance runner: execute every gate and aggregate the results
// so one failing gate cannot hide the outcome of the others.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const testFiles = [
	"scripts/shared-infra-regression.ts",
	"scripts/image-guard-smoke.ts",
	"scripts/image-budget-regression.ts",
	"scripts/backtick-guard-boundary.ts",
	"scripts/tmux-guard-boundary.ts",
	"scripts/ask-question-compat-regression.ts",
	"scripts/clean-footer-regression.ts",
	"scripts/ctx-info-compat-regression.ts",
	"scripts/durable-compat-regression.ts",
	"scripts/export-types-smoke.ts",
	"scripts/fast-mode-regression.ts",
	"scripts/gemini-cache-telemetry-regression.ts",
	"scripts/session-name-regression.ts",
	"scripts/session-name-boundary.ts",
	"scripts/stash-copy-calc-regression.ts",
	"scripts/tts-regression.ts",
	"scripts/folded-extensions-regression.ts",
	"scripts/write-prompt-regression.ts",
	"scripts/write-prompt-boundary.ts",
	"scripts/setup-lifecycle-smoke.ts",
	"scripts/validate.ts",
	"scripts/validate-regression.ts",
] as const;

/** One acceptance gate and the command that runs it. */
type Gate = { name: string; command: readonly [string, ...string[]] };

const lint = ["oxlint", "--type-aware", "--deny-warnings"] as const;
const gates: Gate[] = [
	{ name: "typecheck", command: ["tsc", "--noEmit"] },
	{ name: "lint", command: [...lint, "."] },
];

// Roam's SDK requires a newer Node than the coding-agent matrix supports.
if (existsSync("roam/node_modules/@earendil-works/pi-roam")) {
	gates.push(
		{ name: "roam typecheck", command: ["tsc", "--noEmit", "-p", "roam/tsconfig.json"] },
		{
			name: "roam lint",
			command: [...lint, "--no-ignore=config", "--tsconfig", "roam/tsconfig.json", "roam"],
		},
	);
} else {
	console.log(
		"Skipping Roam typecheck and lint: install the SDK with npm install --prefix roam --no-package-lock.",
	);
}

gates.push(
	{ name: "format", command: ["oxfmt", "--check", "."] },
	{ name: "tests", command: ["node", "--test", ...testFiles] },
);

const failures: string[] = [];
// Boundary tests create their own main and delegated sessions. Don't let an
// agent running the test suite turn every fixture into a child.
const testEnv = { ...process.env };
delete testEnv.PI_INTERCOM_PARENT_SESSION_ID;
for (const gate of gates) {
	console.log(`\n=== ${gate.name} ===`);
	const [command, ...args] = gate.command;
	const result = spawnSync(command, args, {
		stdio: "inherit",
		env: gate.name === "tests" ? testEnv : process.env,
	});
	if (result.error !== undefined) {
		console.error(`failed to start ${gate.name} (${command}): ${result.error.message}`);
		failures.push(gate.name);
	} else if (result.signal !== null) {
		console.error(`${gate.name} terminated by signal ${result.signal}`);
		failures.push(gate.name);
	} else if (result.status !== 0) {
		failures.push(gate.name);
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
