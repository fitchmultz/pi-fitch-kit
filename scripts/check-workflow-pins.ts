#!/usr/bin/env node
// Verifies GitHub Actions workflow action pins, reusable workflow caller permissions,
// and container/image SHA-256 digest pins.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** One workflow pin violation at an exact 1-based line. */
export type WorkflowPinViolation = {
	readonly file: string;
	readonly line: number;
	readonly message: string;
};

type MappingEntry = {
	readonly line: number;
	readonly key: string;
	value: string;
	children: MappingEntry[];
};

type IndentedEntry = { indent: number; entry: MappingEntry };

const FULL_COMMIT_SHA_USES = /^[^@\s]+@[0-9a-f]{40}$/;
const FIRST_PARTY_REUSABLE = /^fitchmultz\/\.github\/\.github\/workflows\/[^\s@]+@main$/;
const SHA256_DIGEST = /@sha256:[0-9a-f]{64}$/;
const BLOCK_SCALAR_HEADER = /^[|>](?:[+-]?\d?|\d[+-]?)$/;

const stripYamlComment = (raw: string): string => {
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < raw.length; index += 1) {
		const ch = raw[index];
		if (quote !== undefined) {
			if (ch === "\\" && quote === '"') {
				index += 1;
			} else if (ch === quote) {
				quote = undefined;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === "#" && (index === 0 || /\s/.test(raw[index - 1] ?? ""))) {
			return raw.slice(0, index).trim();
		}
	}
	return raw.trim();
};

const unquoteYamlScalar = (value: string): string => {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1).trim();
	}
	return value;
};

const parseMappingEntry = (text: string, line: number): MappingEntry | undefined => {
	const groups = /^(?<key>[\w-]+|"[^"]+"|'[^']+')\s*:\s*(?<value>[\s\S]*)$/.exec(text)?.groups;
	const key = groups?.["key"];
	const value = groups?.["value"];
	if (key === undefined || value === undefined) {
		return undefined;
	}
	return {
		line,
		key: unquoteYamlScalar(key),
		value: value.trim(),
		children: [],
	};
};

const isFlowCollection = (text: string): boolean => text.startsWith("{") || text.startsWith("[");
const newlineCount = (text: string): number => text.split("\n").length - 1;

// Split only at outer commas. Quoted scalars and nested flow collections stay intact.
const splitFlowCollection = (
	source: string,
	line: number,
): { parts: { text: string; line: number }[]; lastLine: number; end: number } | undefined => {
	const parts: { text: string; line: number }[] = [];
	let start = 1;
	let depth = 1;
	let partLine = line;
	for (const { 0: token, index } of source
		.slice(1)
		.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[{}[\],]/gsu)) {
		const offset = index + 1;
		if (token === "{" || token === "[") {
			depth += 1;
		} else if (token === "}" || token === "]") {
			depth -= 1;
		}
		if (depth === 0 || (depth === 1 && token === ",")) {
			const part = source.slice(start, offset);
			const text = part.trim();
			if (text.length > 0) {
				const leading = part.slice(0, part.length - part.trimStart().length);
				parts.push({ text, line: partLine + newlineCount(leading) });
			}
			partLine += newlineCount(part);
			start = offset + 1;
			if (depth === 0) {
				return { parts, lastLine: partLine, end: start };
			}
		}
	}
	return undefined;
};

type FlowCollection = NonNullable<ReturnType<typeof splitFlowCollection>>;

const parseFlowEntries = (collection: FlowCollection): MappingEntry[] =>
	collection.parts.flatMap(({ text, line }) => {
		const entry = parseMappingEntry(text, line);
		const inner = entry?.value ?? text;
		const valueLine = line + newlineCount(text.slice(0, text.length - inner.length));
		const nested = isFlowCollection(inner) ? splitFlowCollection(inner, valueLine) : undefined;
		const children = nested === undefined ? [] : parseFlowEntries(nested);
		if (entry === undefined) {
			return children;
		}
		entry.children = children;
		return [entry];
	});

const readFlowEntry = (
	entry: MappingEntry,
	start: string,
	line: number,
	lines: readonly string[],
): number => {
	let source = start;
	let flow = splitFlowCollection(source, line);
	if (flow === undefined) {
		source += `\n${lines.slice(line).map(stripYamlComment).join("\n")}`;
		flow = splitFlowCollection(source, line);
	}
	if (flow === undefined) {
		return line;
	}
	entry.value = source.slice(0, flow.end);
	entry.children = parseFlowEntries(flow);
	return flow.lastLine;
};

const readStandaloneFlow = (
	parent: IndentedEntry | undefined,
	text: string,
	indent: number,
	line: number,
	lines: readonly string[],
): number => {
	if (
		isFlowCollection(text) &&
		parent !== undefined &&
		parent.indent < indent &&
		parent.entry.value.length === 0
	) {
		return readFlowEntry(parent.entry, text, line, lines);
	}
	return line;
};

const parseYamlEntries = (source: string): MappingEntry[] => {
	const root: MappingEntry[] = [];
	const stack: IndentedEntry[] = [];
	const lines = source.replaceAll("\r\n", "\n").split("\n");
	let blockScalarIndent: number | undefined;

	for (let index = 0; index < lines.length; index += 1) {
		const raw = lines[index] ?? "";
		const text = stripYamlComment(raw);
		if (text.length === 0) {
			continue;
		}
		const sequencePrefix = /^-\s+/.exec(text)?.[0].length ?? 0;
		const indent = raw.length - raw.trimStart().length + sequencePrefix;
		if (blockScalarIndent !== undefined) {
			if (indent > blockScalarIndent) {
				continue;
			}
			blockScalarIndent = undefined;
		}
		const entry = parseMappingEntry(text.slice(sequencePrefix), index + 1);
		if (entry === undefined) {
			index = readStandaloneFlow(stack.at(-1), text, indent, index + 1, lines) - 1;
			continue;
		}
		if (isFlowCollection(entry.value)) {
			index = readFlowEntry(entry, entry.value, entry.line, lines) - 1;
		} else if (BLOCK_SCALAR_HEADER.test(entry.value)) {
			blockScalarIndent = indent;
		}
		let parent = stack.at(-1);
		while (parent !== undefined && parent.indent >= indent) {
			stack.pop();
			parent = stack.at(-1);
		}
		(parent?.entry.children ?? root).push(entry);
		stack.push({ indent, entry });
	}
	return root;
};

const isSafePermissionValue = (scope: string, level: string): boolean => {
	if (scope === "id-token") {
		return level === "none";
	}
	return level === "read" || level === "none";
};

const isReadOnlyPermissions = ({ value, children }: MappingEntry): boolean =>
	unquoteYamlScalar(value) === "read-all" ||
	/^\{\s*\}$/u.test(value) ||
	((value.length === 0 || value.startsWith("{")) &&
		children.length > 0 &&
		children.every(({ key, value: level }) =>
			isSafePermissionValue(key.toLowerCase(), unquoteYamlScalar(level).toLowerCase()),
		));

const validateUsesTarget = (
	value: string,
	readOnlyTopPermissions: boolean,
	jobUnsafe: boolean,
): string | undefined => {
	if (value.startsWith("docker://")) {
		return SHA256_DIGEST.test(value)
			? undefined
			: `docker uses target must be pinned to a @sha256 digest: ${value}`;
	}
	if (FULL_COMMIT_SHA_USES.test(value)) {
		return undefined;
	}
	if (FIRST_PARTY_REUSABLE.test(value)) {
		if (readOnlyTopPermissions && !jobUnsafe) {
			return undefined;
		}
		return `first-party reusable workflow "${value}" requires read-only top-level permissions without write, id-token, or secrets access (or pin to a 40-hex SHA)`;
	}
	return `uses target must be pinned to a 40-hex commit SHA: ${value}`;
};

const imageEntries = (job: MappingEntry): MappingEntry[] =>
	job.children.flatMap((entry) => {
		if (entry.key === "container") {
			if (entry.value.length > 0 && !isFlowCollection(entry.value)) {
				return [entry];
			}
			return entry.children.filter(({ key }) => key === "image");
		}
		if (entry.key === "services") {
			return entry.children.flatMap((service) =>
				service.children.filter(({ key }) => key === "image"),
			);
		}
		return [];
	});

/** Checks one GitHub Actions workflow file for SHA-pinned actions and digest-pinned images. */
export function checkWorkflowText(file: string, source: string): WorkflowPinViolation[] {
	const entries = parseYamlEntries(source);
	const permissions = entries.filter(({ key }) => key === "permissions");
	const readOnlyTopPermissions = permissions.length > 0 && permissions.every(isReadOnlyPermissions);
	const violations: WorkflowPinViolation[] = [];

	const checkUses = (entry: MappingEntry, jobUnsafe: boolean): void => {
		const target = unquoteYamlScalar(entry.value);
		if (entry.key === "uses" && target.length > 0) {
			const message = validateUsesTarget(target, readOnlyTopPermissions, jobUnsafe);
			if (message !== undefined) {
				violations.push({ file, line: entry.line, message });
			}
		}
		for (const child of entry.children) {
			checkUses(child, jobUnsafe);
		}
	};

	const checkJob = (job: MappingEntry): void => {
		const unsafe = job.children.some(
			(entry) =>
				entry.key === "secrets" || (entry.key === "permissions" && !isReadOnlyPermissions(entry)),
		);
		for (const entry of job.children) {
			checkUses(entry, unsafe);
		}
		for (const entry of imageEntries(job)) {
			const image = unquoteYamlScalar(entry.value);
			if (image.length > 0 && !SHA256_DIGEST.test(image)) {
				violations.push({
					file,
					line: entry.line,
					message: `${entry.key} reference must be pinned to a @sha256 digest: ${image}`,
				});
			}
		}
	};

	for (const entry of entries) {
		if (entry.key === "jobs") {
			entry.children.forEach(checkJob);
		} else {
			checkUses(entry, false);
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
