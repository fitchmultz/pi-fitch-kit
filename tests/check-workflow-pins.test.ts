import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkWorkflowText } from "../scripts/check-workflow-pins.ts";

const file = ".github/workflows/example.yml";
const firstParty = "fitchmultz/.github/.github/workflows/example.yml";
const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;

await test("rejects an unpinned action in a flow-style step", () => {
	const source = "jobs:\n  check:\n    steps:\n      - { uses: actions/checkout@v4 }\n";
	assert.deepEqual(checkWorkflowText(file, source), [
		{
			file,
			line: 4,
			message: "uses target must be pinned to a 40-hex commit SHA: actions/checkout@v4",
		},
	]);
});

await test("rejects unpinned string and mapping images in flow-style services", () => {
	const source = "jobs:\n  check:\n    services: { db: { image: postgres:16 }, cache: redis:7 }\n";
	assert.deepEqual(
		checkWorkflowText(file, source).map(({ line, message }) => [line, message]),
		[
			[3, "image reference must be pinned to a @sha256 digest: postgres:16"],
			[3, "service reference must be pinned to a @sha256 digest: redis:7"],
		],
	);
});

await test("checks quoted keys and reports the line of a multiline image reference", () => {
	const source = [
		"jobs:",
		"  check:",
		'    container: { "image":',
		"      node:26 }",
		"    steps:",
		'      - "uses": actions/checkout@v4',
	].join("\n");
	assert.deepEqual(
		checkWorkflowText(file, source).map(({ line }) => line),
		[4, 6],
	);
});

await test("checks use sites for aliased action and image targets", () => {
	const source = [
		"env: { ACTION: &action actions/checkout@v4, IMAGE: &image node:26 }",
		"jobs:",
		"  check:",
		"    container: *image",
		"    steps:",
		"      - { uses: *action }",
	].join("\n");
	assert.deepEqual(
		checkWorkflowText(file, source).map(({ line }) => line),
		[4, 6],
	);
});

await test("checks pins inside an anchored steps sequence", () => {
	const source = [
		"jobs:",
		"  template:",
		"    strategy:",
		"      matrix:",
		"        include:",
		"          - steps: &steps",
		"              - { uses: actions/checkout@v4 }",
		"  check:",
		"    steps: *steps",
	].join("\n");
	assert.deepEqual(
		checkWorkflowText(file, source).map(({ line }) => line),
		[7],
	);
});

await test("accepts pinned targets and ignores lookalike fields in env and with", () => {
	const source = [
		"jobs:",
		"  check:",
		"    env: { image: my-label }",
		`    container: node:26@${digest}`,
		`    services: { db: { image: "postgres:16@${digest}" }, cache: "redis:7@${digest}" }`,
		"    steps:",
		`      - { uses: actions/checkout@${sha}, with: { container: foo, uses: my-label } }`,
		"      - uses: ./.github/actions/local",
		"      - uses: $/.github/actions/local",
		`      - uses: docker://alpine@${digest}`,
		`      - uses: DOCKER://alpine@${digest}`,
	].join("\n");
	assert.deepEqual(checkWorkflowText(file, source), []);
});

await test("rejects unpinned docker uses regardless of scheme casing", () => {
	const source = "jobs:\n  check:\n    steps:\n      - uses: DOCKER://alpine:3\n";
	assert.deepEqual(checkWorkflowText(file, source), [
		{
			file,
			line: 4,
			message: "docker uses target must be pinned to a @sha256 digest: DOCKER://alpine:3",
		},
	]);
});

await test("allows same-repo reusable workflow calls and rejects @ref suffixes", () => {
	const allowed = [
		"permissions: write-all",
		"jobs:",
		"  rel:",
		"    secrets: inherit",
		"    uses: ./.github/workflows/local.yml",
		"  self:",
		"    permissions: { id-token: write }",
		"    uses: $/.github/workflows/local.yaml",
	].join("\n");
	assert.deepEqual(checkWorkflowText(file, allowed), []);

	const rejected = [
		"permissions: {}",
		"jobs:",
		"  rel_ref:",
		"    uses: ./.github/workflows/local.yml@main",
		"  self_ref:",
		"    uses: $/.github/workflows/local.yml@main",
		"  third_party:",
		"    uses: other-org/.github/.github/workflows/example.yml@main",
		"  other_repo:",
		"    uses: fitchmultz/other-repo/.github/workflows/example.yml@main",
	].join("\n");
	assert.deepEqual(
		checkWorkflowText(file, rejected).map(({ line }) => line),
		[4, 6, 8, 10],
	);
});

await test("restricts floating first-party workflows to read-only without secrets or OIDC", () => {
	const cases = [
		{ top: "permissions: { contents: read, actions: none }\n", job: "", ref: "main", safe: true },
		{ top: "permissions: { contents: read, id-token: none }\n", job: "", ref: "main", safe: true },
		{ top: "permissions: read-all\n", job: "    secrets: {}\n", ref: "main", safe: true },
		{ top: "permissions: write-all\n", job: "", ref: "main", safe: false },
		{ top: "permissions: { id-token: write }\n", job: "", ref: "main", safe: false },
		{
			top: "permissions: { contents: read }\n",
			job: "    permissions: { id-token: write }\n",
			ref: "main",
			safe: false,
		},
		{
			top: "permissions: { id-token: write }\n",
			job: "    permissions: { contents: read }\n",
			ref: "main",
			safe: true,
		},
		{ top: "permissions: { id-token: read }\n", job: "", ref: "main", safe: false },
		{ top: "permissions: { ID-TOKEN: read }\n", job: "", ref: "main", safe: false },
		{ top: "permissions: { 123: read }\n", job: "", ref: "main", safe: false },
		{ top: "permissions: {}\n", job: "", ref: "evil-branch", safe: false },
		{ top: "permissions: {}\n", job: "    secrets: inherit\n", ref: "main", safe: false },
		{ top: "permissions: {}\n", job: "    secrets: { key: secret }\n", ref: "main", safe: false },
		{ top: "permissions: { contents: write }\n", job: "", ref: "main", safe: false },
		{
			top: "permissions: { contents: write }\n",
			job: "    permissions: {}\n",
			ref: "main",
			safe: true,
		},
		{
			top: "permissions: {}\n",
			job: "    permissions: { contents: write }\n",
			ref: "main",
			safe: false,
		},
		{ top: "permissions: {}\n", job: "    permissions:\n", ref: "main", safe: false },
		{ top: "permissions:\n", job: "", ref: "main", safe: false },
		{ top: "", job: "", ref: "main", safe: false },
		{ top: "", job: "", ref: sha, safe: true },
		{
			top: "permissions: { id-token: write }\n",
			job: "    secrets: inherit\n",
			ref: sha,
			safe: true,
		},
	];
	for (const { top, job, ref, safe } of cases) {
		const source = `${top}jobs:\n  check:\n${job}    uses: ${firstParty}@${ref}\n`;
		assert.equal(checkWorkflowText(file, source).length, safe ? 0 : 1, source);
	}
});

await test("does not apply the reusable workflow exception to a step", () => {
	const source = `permissions: {}\njobs:\n  check:\n    steps:\n      - uses: ${firstParty}@main\n`;
	assert.equal(checkWorkflowText(file, source).length, 1);
});

await test("rejects invalid YAML at the parser error line", () => {
	const violations = checkWorkflowText(file, "name: example\njobs: { check: [ }\n");
	assert.ok(violations.length > 0);
	assert.ok(violations.every((violation) => violation.file === file && violation.line === 2));
});

await test("accepts the repository's Pi compatibility workflow", () => {
	const relativePath = ".github/workflows/pi-compatibility.yml";
	const source = readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
	assert.deepEqual(checkWorkflowText(relativePath, source), []);
});
