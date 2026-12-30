#!/usr/bin/env node
// Canonical acceptance runner: execute every gate and aggregate the results
// so one failing gate cannot hide the outcome of the others.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const testFiles = [
	"tests/ask-question-compat.test.ts",
	"tests/backtick-guard-boundary.test.ts",
	"tests/calculator.test.ts",
	"tests/check-directives.test.ts",
	"tests/clean-footer.test.ts",
	"tests/copy-message.test.ts",
	"tests/ctx-info-compat.test.ts",
	"tests/durable-compat.test.ts",
	"tests/export-types-smoke.test.ts",
	"tests/fast-mode-anthropic.test.ts",
	"tests/fast-mode-delegation.test.ts",
	"tests/fast-mode-google.test.ts",
	"tests/fast-mode-openai.test.ts",
	"tests/fast-mode-policy.test.ts",
	"tests/fast-mode-sessions.test.ts",
	"tests/fast-mode-startup.test.ts",
	"tests/fast-mode-watchers.test.ts",
	"tests/folded-ask-question-context.test.ts",
	"tests/folded-ask-question-pending.test.ts",
	"tests/folded-ask-question.test.ts",
	"tests/folded-clean-footer.test.ts",
	"tests/folded-ctx-info.test.ts",
	"tests/folded-runtime-hooks.test.ts",
	"tests/folded-setup-emphasis.test.ts",
	"tests/gemini-cache-telemetry.test.ts",
	"tests/image-budget.test.ts",
	"tests/image-guard-smoke.test.ts",
	"tests/session-name-boundary.test.ts",
	"tests/session-name.test.ts",
	"tests/setup-lifecycle-smoke.test.ts",
	"tests/shared-infra.test.ts",
	"tests/stash-picker.test.ts",
	"tests/stash.test.ts",
	"tests/tmux-guard-boundary.test.ts",
	"tests/tts-config.test.ts",
	"tests/tts-factory.test.ts",
	"tests/tts-host-readout.test.ts",
	"tests/tts-playback.test.ts",
	"tests/tts-routing.test.ts",
	"tests/tts-session.test.ts",
	"tests/tts-speech.test.ts",
	"tests/tts-streaming.test.ts",
	"tests/validate.test.ts",
	"tests/write-prompt-boundary.test.ts",
	"tests/write-prompt-command.test.ts",
	"tests/write-prompt-compaction.test.ts",
	"tests/write-prompt-config.test.ts",
	"tests/write-prompt-dialog.test.ts",
	"tests/write-prompt-history.test.ts",
	"tests/write-prompt-lifecycle.test.ts",
	"tests/write-prompt-preview.test.ts",
	"tests/write-prompt-projection.test.ts",
	"tests/write-prompt-routes.test.ts",
	"tests/write-prompt-system-prompt.test.ts",
] as const;

/** One acceptance gate and the command that runs it. */
type Gate = {
	name: string;
	command: readonly [string, ...string[]];
	cwd?: string;
	requireNonZeroPass?: boolean;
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
		{ name: "waivers", command: [process.execPath, "tools/check-waivers.mjs", "--probe"] },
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
	gates.push({ name: "tests", command: [process.execPath, "--test", ...testFiles] });
}

const failures: string[] = [];
// Boundary tests create their own main and delegated sessions. Don't let an
// agent running the test suite turn every fixture into a child.
const testEnv = { ...process.env };
delete testEnv["PI_INTERCOM_PARENT_SESSION_ID"];

for (const gate of gates) {
	console.log(`\n=== ${gate.name} ===`);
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
