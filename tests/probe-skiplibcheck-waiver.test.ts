import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	classifySkipLibCheckOutput,
	probeSkipLibCheckWaiver,
} from "../scripts/probe-skiplibcheck-waiver.ts";

const repoRoot = resolve(import.meta.dirname, "..");

const tempDir = (t: { after: (fn: () => void) => void }): string => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fitch-kit-waiver-probe-"));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
};

await test("classifySkipLibCheckOutput returns 1 only when every top-level diagnostic is inside node_modules/", () => {
	assert.equal(
		classifySkipLibCheckOutput(
			[
				"node_modules/@google/genai/dist/node/node.d.ts(5860,37): error TS2552: Cannot find name 'RequestInfo'.",
				"  Type 'A' is not assignable to type 'B'.",
				"roam/node_modules/@earendil-works/pi-roam/dist/src/things/hooks.d.ts(82,51): error TS2344: Type error.",
				"    Property 'signIn' is incompatible.",
			].join("\n"),
			["node_modules/", "roam/node_modules/"],
		).exitCode,
		1,
	);

	// Empty or whitespace-only failure output is a broken probe (exit 2).
	assert.equal(classifySkipLibCheckOutput("", ["node_modules/"]).exitCode, 2);
	assert.equal(classifySkipLibCheckOutput("  indented only\n", ["node_modules/"]).exitCode, 2);

	// Repo-owned diagnostics (alone or mixed with node_modules/) exit 2.
	assert.equal(
		classifySkipLibCheckOutput(
			[
				"node_modules/@google/genai/dist/node/node.d.ts(5860,37): error TS2552: Cannot find name 'RequestInfo'.",
				"extensions/tts-config.ts(10,5): error TS2304: Cannot find name 'Missing'.",
			].join("\n"),
			["node_modules/"],
		).exitCode,
		2,
	);

	// Global/config diagnostics without a node_modules/ file path exit 2.
	assert.equal(
		classifySkipLibCheckOutput("error TS5023: Unknown compiler option '--skipLibCheck'.\n", [
			"node_modules/",
		]).exitCode,
		2,
	);

	// Path traversal out of node_modules/ exits 2.
	assert.equal(
		classifySkipLibCheckOutput(
			"node_modules/../extensions/tts-config.ts(1,1): error TS2304: Cannot find name 'x'.\n",
			["node_modules/"],
		).exitCode,
		2,
	);
});

await test("probeSkipLibCheckWaiver distinguishes clean (0), node_modules-only (1), and broken (2) runs", (t) => {
	const dir = tempDir(t);
	writeFileSync(join(dir, "tsconfig.json"), "{}\n");

	// Missing node_modules/typescript/bin/tsc exits 2.
	assert.equal(probeSkipLibCheckWaiver({ cwd: dir, tsconfig: "tsconfig.json" }).exitCode, 2);

	// Install a fake tsc script to exercise clean, node_modules-only, repo-error, and missing-dep cases.
	const fakeTscDir = join(dir, "node_modules", "typescript", "bin");
	mkdirSync(fakeTscDir, { recursive: true });
	const fakeTsc = join(fakeTscDir, "tsc");
	const writeFakeTsc = (body: string): void => {
		writeFileSync(fakeTsc, body);
	};

	// Clean run -> exit 0 (waiver stale).
	writeFakeTsc("process.exit(0);\n");
	assert.equal(probeSkipLibCheckWaiver({ cwd: dir, tsconfig: "tsconfig.json" }).exitCode, 0);

	// Missing required dependency path -> exit 2 (broken probe, not masked as active waiver).
	assert.equal(
		probeSkipLibCheckWaiver({
			cwd: dir,
			tsconfig: "tsconfig.json",
			requiredPaths: ["roam/node_modules/@earendil-works/pi-roam"],
		}).exitCode,
		2,
	);

	// Only node_modules/ diagnostics -> exit 1 (active waiver).
	writeFakeTsc(
		"console.log(\"node_modules/pkg/index.d.ts(1,1): error TS2304: Cannot find name 'Foo'.\");\nprocess.exit(2);\n",
	);
	assert.equal(probeSkipLibCheckWaiver({ cwd: dir, tsconfig: "tsconfig.json" }).exitCode, 1);

	// Mixed repo-owned error + node_modules/ error -> exit 2 (broken probe).
	writeFakeTsc(
		[
			"console.log(\"node_modules/pkg/index.d.ts(1,1): error TS2304: Cannot find name 'Foo'.\");",
			"console.log(\"scripts/validate.ts(4,1): error TS2307: Cannot find module 'missing'.\");",
			"process.exit(2);",
		].join("\n"),
	);
	assert.equal(probeSkipLibCheckWaiver({ cwd: dir, tsconfig: "tsconfig.json" }).exitCode, 2);
});

await test("check-waivers --skip-probe-scope skips only matching probes while keeping full validation", (t) => {
	const dir = tempDir(t);
	const recordFile = join(dir, "standards-record.json");
	const writeRecord = (rootCmd: string, roamCmd: string, roamExpiresOn = "2027-06-30"): void => {
		writeFileSync(
			recordFile,
			JSON.stringify({
				standards: [
					{
						slug: "oxlint-oxfmt",
						version: "v6.4",
						url: "https://fitchhub.com/standards/oxlint-oxfmt/v6.4.md",
					},
				],
				waivers: [
					{
						id: "W-ROOT",
						rule: "oxlint-oxfmt/v6.4#4.2:skipLibCheck",
						scope: "tsconfig.json",
						approvedBy: "test",
						approvedAt: "2026-12-30",
						reason: "test root waiver",
						compensatingCheck: "test check",
						expiresOn: "2027-06-30",
						removalCommand: rootCmd,
					},
					{
						id: "W-ROAM",
						rule: "oxlint-oxfmt/v6.4#4.2:skipLibCheck",
						scope: "roam/tsconfig.json",
						approvedBy: "test",
						approvedAt: "2026-12-30",
						reason: "test roam waiver",
						compensatingCheck: "test check",
						expiresOn: roamExpiresOn,
						removalCommand: roamCmd,
					},
				],
			}),
		);
	};

	const runChecker = (...extraArgs: string[]) =>
		spawnSync(
			process.execPath,
			[
				"tools/check-waivers.mjs",
				"--file",
				recordFile,
				"--root",
				repoRoot,
				"--today",
				"2026-12-30",
				"--probe",
				...extraArgs,
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);

	// Roam probe exits 2, root probe exits 1: fails without filter, passes with --skip-probe-scope roam.
	writeRecord("exit 1", "exit 2");
	const unfiltered = runChecker();
	assert.equal(unfiltered.status, 1);
	assert.match(unfiltered.stderr, /W-ROAM: broken removalCommand exited 2/);

	const filtered = runChecker("--skip-probe-scope", "roam");
	assert.equal(filtered.status, 0, filtered.stderr);

	// Root probe exiting 0 must still fail under --skip-probe-scope roam (filter does not skip all probes).
	writeRecord("exit 0", "exit 2");
	const staleRoot = runChecker("--skip-probe-scope", "roam");
	assert.equal(staleRoot.status, 1);
	assert.match(staleRoot.stderr, /W-ROOT is stale: removalCommand exited 0/);

	// Non-probe validation (e.g. expiration) still enforces on skipped scopes.
	writeRecord("exit 1", "exit 2", "2026-01-01");
	const expiredRoam = runChecker("--skip-probe-scope", "roam");
	assert.equal(expiredRoam.status, 1);
	assert.match(expiredRoam.stderr, /W-ROAM expired on 2026-01-01/);
});

await test("checked-in waiver probes run cleanly against the live repository", () => {
	const hasRoam = existsSync(join(repoRoot, "roam/node_modules/@earendil-works/pi-roam"));
	if (hasRoam) {
		const probe = spawnSync(process.execPath, ["tools/check-waivers.mjs", "--probe"], {
			cwd: repoRoot,
			encoding: "utf8",
		});
		assert.equal(probe.status, 0, probe.stderr);
	} else {
		const rootOutcome = probeSkipLibCheckWaiver({
			cwd: repoRoot,
			tsconfig: "tsconfig.json",
		});
		assert.equal(rootOutcome.exitCode, 1, rootOutcome.detail);
	}
});
