import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkflowText } from "../scripts/check-workflow-pins.ts";

const file = ".github/workflows/example.yml";
const firstParty = "fitchmultz/.github/.github/workflows/example.yml";
const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;

function violationLines(source: string): number[] {
	return checkWorkflowText(file, source).map((violation) => {
		assert.equal(violation.file, file);
		return violation.line;
	});
}

await test("reports mutable action and image references at their source locations", () => {
	const source = `jobs:
  check:
    container: { "image":
      node:26 }
    services:
      db: { image: postgres:16 }
      cache: redis:7
    steps:
      - { "uses": actions/checkout@v4 }
      - uses: DOCKER://alpine:3`;
	assert.deepEqual(violationLines(source), [4, 6, 7, 9, 10]);
});

await test("follows aliased targets and steps without blaming scalar anchor definitions", () => {
	const source = `env: { ACTION: &action actions/checkout@v4, IMAGE: &image node:26 }
jobs:
  template:
    strategy:
      matrix:
        include:
          - steps: &steps
              - { uses: actions/setup-node@v4 }
  check:
    container: *image
    steps:
      - { uses: *action }
  reuse:
    steps: *steps`;
	assert.deepEqual(violationLines(source), [8, 10, 12]);
});

await test("accepts pinned and local actions and ignores lookalike input and environment keys", () => {
	const source = `jobs:
  check:
    env: { image: my-label }
    container: node:26@${digest}
    services: { db: { image: "postgres:16@${digest}" }, cache: "redis:7@${digest}" }
    steps:
      - { uses: actions/checkout@${sha}, with: { container: foo, uses: my-label } }
      - uses: ./.github/actions/local
      - uses: $/.github/actions/local
      - uses: DOCKER://alpine@${digest}`;
	assert.deepEqual(violationLines(source), []);
});

await test("allows same-repo reusable workflows without refs and pins other repos or owners", () => {
	const source = `permissions: write-all
jobs:
  local:
    uses: ./.github/workflows/local.yml
    secrets: inherit
  self:
    uses: $/.github/workflows/local.yaml
  local_with_ref:
    uses: ./.github/workflows/local.yml@main
  self_with_ref:
    uses: $/.github/workflows/local.yml@main
  other_owner:
    uses: other-org/.github/.github/workflows/example.yml@main
  other_repo:
    uses: fitchmultz/other-repo/.github/workflows/example.yml@main
  pinned:
    uses: other-org/other-repo/.github/workflows/example.yml@${sha}`;
	assert.deepEqual(violationLines(source), [9, 11, 13, 15]);
});

await test("limits unpinned first-party calls to main, read-only permissions, and no secrets or OIDC", () => {
	const readOnly = "{ contents: read }";
	const write = "{ contents: write }";
	const oidc = "{ id-token: write }";
	type Caller = { top?: string; job?: string; secrets?: string; ref?: string };
	const accepted: Caller[] = [
		{ top: "{ contents: read, actions: none, id-token: none }" },
		{ top: "read-all", secrets: "{}" },
		{ top: oidc, job: readOnly },
		{ top: write, job: "{}" },
		{ top: oidc, secrets: "inherit", ref: sha },
	];
	const rejected: Caller[] = [
		{},
		{ top: "write-all" },
		{ top: write },
		{ top: "{ ID-TOKEN: read }" },
		{ top: "{ 123: read }" },
		{ top: readOnly, job: write },
		{ top: readOnly, job: oidc },
		{ top: readOnly, job: "null" },
		{ top: readOnly, secrets: "inherit" },
		{ top: readOnly, secrets: "{ token: secret }" },
		{ top: readOnly, ref: "other-branch" },
	];
	for (const [cases, count] of [
		[accepted, 0],
		[rejected, 1],
	] as const) {
		for (const { top, job, secrets, ref = "main" } of cases) {
			const source = [
				...(top === undefined ? [] : [`permissions: ${top}`]),
				"jobs:",
				"  check:",
				`    uses: ${firstParty}@${ref}`,
				...(job === undefined ? [] : [`    permissions: ${job}`]),
				...(secrets === undefined ? [] : [`    secrets: ${secrets}`]),
			].join("\n");
			assert.equal(violationLines(source).length, count, source);
		}
	}
});

await test("rejects floating first-party targets in action steps despite read-only permissions", () => {
	const source = `permissions: {}
jobs:
  check:
    steps:
      - uses: ${firstParty}@main`;
	assert.deepEqual(violationLines(source), [5]);
});

await test("reports malformed YAML at the parser error line", () => {
	const lines = violationLines("name: example\njobs: { check: [ }\n");
	assert.ok(lines.length > 0 && lines.every((line) => line === 2));
});
