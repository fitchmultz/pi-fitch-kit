#!/usr/bin/env node
// Probes a skipLibCheck: false waiver without masking missing dependencies or repo-owned errors.
// Exit 0: skipLibCheck: false succeeded cleanly (waiver is stale and removable).
// Exit 1: tsc failed exclusively with diagnostics inside node_modules/ (waiver still active).
// Exit 2: broken probe (missing node_modules/tsc/tsconfig, crash, or non-node_modules diagnostics).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TS_FILE_DIAGNOSTIC = /^(.+?)\(\d+,\d+\): error TS\d+:/;

export type SkipLibCheckProbeResult = {
	readonly exitCode: 0 | 1 | 2;
	readonly detail: string;
};

function isAllowedNodeModulesPath(rawPath: string, allowedPrefixes: readonly string[]): boolean {
	const normalized = rawPath.replaceAll("\\", "/");
	if (normalized.startsWith("/")) {
		return false;
	}
	const segments = normalized.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
		return false;
	}
	return allowedPrefixes.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Classifies `tsc --noEmit --pretty false --skipLibCheck false` failure output.
 * Returns 1 only when at least one diagnostic is present and every top-level diagnostic
 * points strictly inside an allowed `node_modules/` prefix; otherwise returns 2.
 */
export function classifySkipLibCheckOutput(
	output: string,
	allowedPrefixes: readonly string[],
): { readonly exitCode: 1 | 2; readonly detail: string } {
	const topLevelLines = output
		.split(/\r?\n/u)
		.filter((line) => line.length > 0 && !/^\s/u.test(line));
	if (topLevelLines.length === 0) {
		return {
			exitCode: 2,
			detail: "tsc failed without emitting any top-level diagnostics.",
		};
	}

	const unexpected: string[] = [];
	for (const line of topLevelLines) {
		const match = TS_FILE_DIAGNOSTIC.exec(line);
		const filePath = match?.[1];
		if (filePath === undefined || !isAllowedNodeModulesPath(filePath, allowedPrefixes)) {
			unexpected.push(line);
		}
	}
	if (unexpected.length > 0) {
		return {
			exitCode: 2,
			detail: `Found ${String(unexpected.length)} diagnostic(s) outside node_modules/: ${unexpected[0] ?? ""}`,
		};
	}
	return {
		exitCode: 1,
		detail: `Observed ${String(topLevelLines.length)} node_modules/ diagnostic(s) only.`,
	};
}

function allowedNodeModulesPrefixes(tsconfig: string): string[] {
	const dir = posix.normalize(dirname(tsconfig.replaceAll("\\", "/")));
	if (dir === "." || dir === "" || dir === "/") {
		return ["node_modules/"];
	}
	return ["node_modules/", `${dir.replace(/\/+$/u, "")}/node_modules/`];
}

export function probeSkipLibCheckWaiver(options: {
	readonly cwd: string;
	readonly tsconfig: string;
	readonly requiredPaths?: readonly string[];
	readonly tscScriptPath?: string;
}): SkipLibCheckProbeResult {
	const cwd = resolve(options.cwd);
	const tscScript =
		options.tscScriptPath ?? resolve(cwd, "node_modules", "typescript", "bin", "tsc");
	if (!existsSync(tscScript)) {
		return { exitCode: 2, detail: `Missing TypeScript compiler at ${tscScript}.` };
	}

	const tsconfigPath = resolve(cwd, options.tsconfig);
	if (!existsSync(tsconfigPath)) {
		return { exitCode: 2, detail: `Missing tsconfig at ${options.tsconfig}.` };
	}

	for (const requiredPath of options.requiredPaths ?? []) {
		if (!existsSync(resolve(cwd, requiredPath))) {
			return { exitCode: 2, detail: `Missing required dependency path: ${requiredPath}.` };
		}
	}

	const result = spawnSync(
		process.execPath,
		[tscScript, "--noEmit", "--pretty", "false", "-p", options.tsconfig, "--skipLibCheck", "false"],
		{
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	if (result.error !== undefined) {
		return { exitCode: 2, detail: `Failed to spawn tsc: ${result.error.message}` };
	}
	if (result.signal !== null) {
		return { exitCode: 2, detail: `tsc terminated by signal ${result.signal}.` };
	}
	if (result.status === 0) {
		return { exitCode: 0, detail: `${options.tsconfig} passed with --skipLibCheck false.` };
	}

	const combined = `${result.stdout}\n${result.stderr}`;
	return classifySkipLibCheckOutput(combined, allowedNodeModulesPrefixes(options.tsconfig));
}

function parseCliArgs(
	argv: readonly string[],
):
	| { readonly ok: true; readonly tsconfig: string; readonly requiredPaths: string[] }
	| { readonly ok: false; readonly message: string } {
	let tsconfig: string | undefined;
	const requiredPaths: string[] = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--require") {
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("-")) {
				return { ok: false, message: "Option --require expects a path." };
			}
			requiredPaths.push(next);
			i += 1;
		} else if (arg === undefined || arg.startsWith("-")) {
			return { ok: false, message: `Unknown option: ${arg ?? ""}` };
		} else if (tsconfig === undefined) {
			tsconfig = arg;
		} else {
			return { ok: false, message: `Unexpected positional argument: ${arg}` };
		}
	}
	if (tsconfig === undefined) {
		return {
			ok: false,
			message: "Usage: probe-skiplibcheck-waiver.ts <tsconfig> [--require <path>]...",
		};
	}
	return { ok: true, tsconfig, requiredPaths };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const parsed = parseCliArgs(process.argv.slice(2));
	if (!parsed.ok) {
		process.stderr.write(`${parsed.message}\n`);
		process.exitCode = 2;
	} else {
		const outcome = probeSkipLibCheckWaiver({
			cwd: process.cwd(),
			tsconfig: parsed.tsconfig,
			requiredPaths: parsed.requiredPaths,
		});
		if (outcome.exitCode === 2) {
			process.stderr.write(`${outcome.detail}\n`);
		}
		process.exitCode = outcome.exitCode;
	}
}
