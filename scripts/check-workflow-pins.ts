#!/usr/bin/env node
// Verifies GitHub Actions workflow action pins, reusable workflow caller permissions,
// and container/image SHA-256 digest pins.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Alias,
	isAlias,
	isMap,
	isNode,
	isScalar,
	isSeq,
	LineCounter,
	type Node,
	parseDocument,
	visit,
} from "yaml";

/** One workflow pin violation at an exact 1-based line. */
export type WorkflowPinViolation = {
	readonly file: string;
	readonly line: number;
	readonly message: string;
};

const FULL_COMMIT_SHA_USES = /^[^@\s]+@[0-9a-fA-F]{40}$/;
const FIRST_PARTY_REUSABLE = /^fitchmultz\/\.github\/\.github\/workflows\/[^/\s@]+\.ya?ml@main$/;
const SAME_REPO_REUSABLE = /^[.$]\/\.github\/workflows\/[^/\s@]+\.ya?ml$/;
const DOCKER_USES_PREFIX = /^docker:\/\//i;
const SHA256_DIGEST = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

/** Checks one GitHub Actions workflow file for SHA-pinned actions and digest-pinned images. */
export function checkWorkflowText(file: string, source: string): WorkflowPinViolation[] {
	const lineCounter = new LineCounter();
	const doc = parseDocument(source, { lineCounter, prettyErrors: false });
	if (doc.errors.length > 0) {
		return doc.errors.map(({ pos, message }) => ({
			file,
			line: lineCounter.linePos(pos[0]).line,
			message,
		}));
	}

	const violations: WorkflowPinViolation[] = [];
	const report = (node: unknown, message: string): void => {
		const offset = isNode(node) ? node.range?.[0] : undefined;
		violations.push({ file, line: lineCounter.linePos(offset ?? 0).line, message });
	};

	const aliases = new Map<Alias, Node>();
	visit(doc, {
		Alias: (_, alias) => {
			const target = alias.resolve(doc);
			if (target === undefined) {
				report(alias, `unresolved YAML alias: *${alias.source}`);
			} else {
				aliases.set(alias, target);
			}
		},
	});
	if (violations.length > 0) {
		return violations;
	}

	const dereference = (node: unknown): unknown => (isAlias(node) ? aliases.get(node) : node);
	const stringValue = (node: unknown): string | undefined => {
		const value = dereference(node);
		return isScalar(value) && typeof value.value === "string" ? value.value : undefined;
	};
	const fields = (node: unknown) => {
		const value = dereference(node);
		return isMap(value) ? value.items : [];
	};
	const field = (node: unknown, name: string): unknown =>
		fields(node).find(({ key }) => stringValue(key) === name)?.value;

	const isReadOnlyWithoutOidc = (node: unknown): boolean => {
		const value = dereference(node);
		return (
			stringValue(value) === "read-all" ||
			(isMap(value) &&
				value.items.every(({ key, value: level }) => {
					const scope = stringValue(key);
					const access = stringValue(level);
					if (scope === undefined || access === undefined) {
						return false;
					}
					if (scope.toLowerCase() === "id-token") {
						return access === "none";
					}
					return access === "read" || access === "none";
				}))
		);
	};
	const hasNoSecrets = (node: unknown): boolean => {
		const value = dereference(node);
		return (
			value === undefined ||
			(isScalar(value) && value.value === null) ||
			(isMap(value) && value.items.length === 0)
		);
	};

	const checkCommit = (node: unknown, target: string): void => {
		if (!FULL_COMMIT_SHA_USES.test(target)) {
			report(node, `uses target must be pinned to a 40-hex commit SHA: ${target}`);
		}
	};
	const checkStepUses = (node: unknown): void => {
		const target = stringValue(node) ?? "(expected a string)";
		if (DOCKER_USES_PREFIX.test(target)) {
			if (!SHA256_DIGEST.test(target.slice("docker://".length))) {
				report(node, `docker uses target must be pinned to a @sha256 digest: ${target}`);
			}
		} else if (!target.startsWith("./") && !target.startsWith("$/")) {
			checkCommit(node, target);
		}
	};
	const checkImage = (node: unknown, kind: string): void => {
		const isImageMapping = isMap(dereference(node));
		const imageNode = isImageMapping ? field(node, "image") : node;
		if (imageNode !== undefined) {
			const image = stringValue(imageNode) ?? "(expected a string)";
			if (!SHA256_DIGEST.test(image)) {
				report(
					imageNode,
					`${isImageMapping ? "image" : kind} reference must be pinned to a @sha256 digest: ${image}`,
				);
			}
		}
	};

	const topPermissions = field(doc.contents, "permissions");
	const checkJobUses = (job: unknown, uses: unknown): void => {
		const target = stringValue(uses) ?? "(expected a string)";
		if (FIRST_PARTY_REUSABLE.test(target)) {
			const permissions = field(job, "permissions");
			if (
				!isReadOnlyWithoutOidc(permissions ?? topPermissions) ||
				!hasNoSecrets(field(job, "secrets"))
			) {
				report(
					uses,
					`first-party reusable workflow "${target}" requires explicit read-only or empty permissions, no secrets, and no OIDC (or pin to a 40-hex SHA)`,
				);
			}
		} else if (!SAME_REPO_REUSABLE.test(target)) {
			checkCommit(uses, target);
		}
	};

	for (const { value: job } of fields(field(doc.contents, "jobs"))) {
		const uses = field(job, "uses");
		if (uses !== undefined) {
			checkJobUses(job, uses);
		}

		const steps = dereference(field(job, "steps"));
		if (isSeq(steps)) {
			for (const step of steps.items) {
				const action = field(step, "uses");
				if (action !== undefined) {
					checkStepUses(action);
				}
			}
		}
		checkImage(field(job, "container"), "container");
		for (const { value: service } of fields(field(job, "services"))) {
			checkImage(service, "service");
		}
	}
	return violations.sort((a, b) => a.line - b.line);
}

/** Scans `.github/workflows/*.{yml,yaml}` under `root` for unpinned actions or container images. */
export function checkWorkflowPins(root: string): WorkflowPinViolation[] {
	const workflowsDir = join(root, ".github", "workflows");
	if (lstatSync(workflowsDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
		return [];
	}
	const files = readdirSync(workflowsDir)
		.filter((name) => /\.(?:yml|yaml)$/.test(name))
		.sort((a, b) => a.localeCompare(b));
	const violations: WorkflowPinViolation[] = [];
	for (const name of files) {
		const relPath = join(".github", "workflows", name);
		const source = readFileSync(join(workflowsDir, name), "utf8");
		violations.push(...checkWorkflowText(relPath, source));
	}
	return violations;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const violations = checkWorkflowPins(process.cwd());
	if (violations.length > 0) {
		for (const violation of violations) {
			process.stderr.write(`${violation.file}:${violation.line}: ${violation.message}\n`);
		}
		process.exitCode = 1;
	}
}
