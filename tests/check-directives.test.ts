import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const oxlint = fileURLToPath(new URL("./bin/oxlint", import.meta.resolve("oxlint/package.json")));
const plugin = fileURLToPath(new URL("../scripts/compiler-comments.mjs", import.meta.url));
const config = {
	jsPlugins: [plugin],
	categories: { correctness: "off" },
	options: { reportUnusedDisableDirectives: "error", respectEslintDisableDirectives: false },
	rules: {
		"compiler-comments/ban-ts-comment": "error",
		"no-console": "error",
		"no-eval": "error",
	},
};

function lint(files: Readonly<Record<string, string>>, format = "unix") {
	const repo = mkdtempSync(join(tmpdir(), "check-directives-cli-"));
	try {
		writeFileSync(join(repo, ".oxlintrc.json"), JSON.stringify(config));
		for (const [file, source] of Object.entries(files)) {
			const path = join(repo, file);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, source);
		}
		const result = spawnSync(process.execPath, [oxlint, `--format=${format}`, "--threads=1", "."], {
			cwd: repo,
			encoding: "utf8",
		});
		assert.ifError(result.error);
		assert.equal(result.signal, null);
		return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
}

function assertViolations(
	files: Readonly<Record<string, string>>,
	expected: readonly string[],
): void {
	const { status, output } = lint(files);
	assert.equal(status, 1, output);
	const violations = [
		...output.matchAll(/^([^:\n]+:\d+):\d+: .+ \[Error\/compiler-comments\(ban-ts-comment\)\]$/gmu),
	];
	assert.deepEqual(
		violations.map((match) => match[1] ?? "").sort((a, b) => a.localeCompare(b)),
		[...expected].sort((a, b) => a.localeCompare(b)),
		output,
	);
}

const suite = [
	test("rejects every ESLint disable and enable variant, even with compatibility off", () => {
		assertViolations(
			{
				"example.ts": [
					"// eslint-disable",
					"/* eslint-disable-next-line no-console */",
					"const a = 1; // eslint-disable-line no-console",
					"/* eslint-enable */",
					"// eslint-enable-next-line no-console",
					"/* eslint-enable-line no-console */",
					"/**",
					" * ESLINT-DISABLE-LINE no-console",
					" */",
				].join("\n"),
			},
			[1, 2, 3, 4, 5, 6, 8].map((line) => `example.ts:${line}`),
		);
	}),
	test("rejects range, same-line, undocumented, and malformed Oxlint directives", () => {
		assertViolations(
			{
				"example.ts": [
					"/* oxlint-disable no-eval */",
					"eval('1'); // oxlint-disable-line no-eval -- documented reason",
					"// oxlint-enable no-eval",
					"// oxlint-disable-next-line no-eval",
					"// oxlint-disable-next-line no-eval --",
					"// oxlint-disable-next-line no-eval --   ",
					"// oxlint-disable-next-line no-eval -- --",
					"// oxlint-disable-next-line no-eval - not the required delimiter",
					"// oxlint-disable-next-line ? -- invalid rule name",
					"const a = 1; // oxlint-disable-next-line no-eval -- documented reason",
					"/* oxlint-disable-next-line no-eval -- documented reason */ const b = 2;",
					"const c = 3; /* oxlint-disable-next-line no-eval -- documented reason */",
					"/// oxlint-disable-next-line no-eval -- not attached by Oxlint",
					"/* explanation */ /* oxlint-disable-next-line no-eval -- documented reason */",
				].join("\n"),
			},
			Array.from({ length: 14 }, (_, index) => `example.ts:${index + 1}`),
		);
	}),
	test("fails even when an Oxlint directive would hide the policy error", () => {
		for (const directive of [
			"// oxlint-disable",
			"//\u0085oxlint-disable",
			"// oxlint-disable-next-line",
			"// oxlint-disable-next-line -- missing rule",
			"// oxlint-disable-next-line , -- missing rule",
			"// oxlint-disable-line compiler-comments/ban-ts-comment -- hide the policy finding",
			"/* oxlint-disable compiler-comments/ban-ts-comment */",
			"// oxlint-disable-next-line ban-ts-comment -- unqualified rule name",
		]) {
			const { status, output } = lint({ "bypass.ts": `${directive}\n// @ts-ignore\n` }, "default");
			assert.notEqual(status, 0, output);
			assert.match(output, /bypass\.ts:1: Disabling .*ban-ts-comment is prohibited\./u);
		}
	}),
	test("rejects compiler directives across JS and TS, including the compiler's prefix matches", () => {
		const jsSource = [
			"// @ts-ignore",
			"///\t@ts-nocheck",
			"/* @TS-IGNORE */",
			"//\uFEFF@ts-expect-error checked JavaScript cannot suppress errors",
		].join("\r\n");
		const tsSource = [
			"// @TS-NOCHECK",
			"// @ts-nocheck2",
			"// @ts-ignore_this",
			"// @ts-expect-errorish",
			"// @ts-ignore(foo)",
			"// @ts-ignore.",
			"// @ts-ignore-foo",
			"// @ts-nocheck(foo)",
			"// @ts-expect-error(foo)",
			"/* @ts-nocheck */",
			"/** @TS-IGNORE */",
			"const x = 1;",
			"/// @ts-nocheck",
			"/* block preface\r\n * @ts-ignore\n * @ts-expect-error */",
		].join("\n");
		const jsFiles = ["scripts/a.js", "scripts/b.mjs", "scripts/c.cjs", "scripts/d.jsx"];
		assertViolations(
			{ "roam/bad.ts": tsSource, ...Object.fromEntries(jsFiles.map((file) => [file, jsSource])) },
			[
				...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 16].map((line) => `roam/bad.ts:${line}`),
				...jsFiles.flatMap((file) => [1, 2, 3, 4].map((line) => `${file}:${line}`)),
			],
		);
	}),
	test("matches compiler directive boundaries at non-ASCII suffixes and line breaks", () => {
		const target = "\nexport const value: string = 1;";
		assertViolations(
			{
				"kelvin.ts": `// @TS-NOCHECKK${target}`,
				"cr.ts": `/* text\r * @ts-ignore */${target}`,
				"ls.ts": `/* text\u2028 * @ts-ignore */${target}`,
				"ps.ts": `/* text\u2029 * @ts-ignore */${target}`,
				"word.ts": `// @TS-NOCHECKED${target}`,
			},
			// Oxlint's Unix formatter counts CR, but prints LS and PS on the original line.
			["kelvin.ts:1", "cr.ts:2", "ls.ts:1", "ps.ts:1"],
		);
	}),
	test("catches real comments after division and in template and JSX expressions", () => {
		const operands = [
			"number",
			"string",
			"boolean",
			"any",
			"unknown",
			"symbol",
			"bigint",
			"never",
			"void",
			"object",
			"undefined",
		];
		const source = [
			...operands.map((type) => `foo as ${type} / 2; // @ts-ignore`),
			"a! / 2; // @ts-ignore",
			"const t = `${1 /* eslint-disable */ + 2}`;",
			"const x = <div>{/* eslint-disable */}</div>;",
		];
		assertViolations(
			{ "example.tsx": source.join("\n") },
			source.map((_, index) => `example.tsx:${index + 1}`),
		);
	}),
	test("requires a substantive type-test description and preserves the filename convention", () => {
		const typeTests = ["a.test-d.ts", "b.spec-d.tsx", "c.test-d.mts", "d.spec-d.cts"];
		const allowed =
			"// @ts-expect-error: rejects invalid configuration payload\nexport const z = 1;\n";
		assertViolations(
			{
				"example.ts": allowed,
				"types.test-d.ts": [
					"// @ts-expect-error short",
					"// @ts-expect-error a b c d e",
					"// @ts-expect-error !!!!!!!!!!",
					"//\uFEFF@ts-expect-error rejects invalid configuration payload",
					"// @ts-ignore prohibited in type tests too",
				].join("\n"),
				...Object.fromEntries(typeTests.map((file) => [file, allowed])),
			},
			["example.ts:1", ...[1, 2, 3, 4, 5].map((line) => `types.test-d.ts:${line}`)],
		);
	}),
	test("allows attached documented disables and ignores strings, templates, regexes, and JSX text", () => {
		const { status, output } = lint({
			"clean.tsx": [
				"// @ts-check",
				"/* oxlint-disable-next-line no-eval -- justifies the evaluation */",
				"eval('1');",
				"// oxlint-disable-next-line no-console, no-eval -- QX-002: documented reason with -- inside",
				"console.log(eval('1'));",
				'const s1 = "// @ts-nocheck";',
				'const s2 = "/* eslint-disable */";',
				"const t1 = `hello ${1 + 2} // @ts-ignore ${3} /* oxlint-disable */`;",
				"const r1 = /[/*] @ts-ignore */g;",
				"const x = <div>/* eslint-disable */</div>;",
			].join("\n"),
		});
		assert.equal(status, 0, output);
	}),
	test("Oxlint rejects a documented directive above a blank line as unused", () => {
		const { status, output } = lint({
			"unattached.ts": "// oxlint-disable-next-line no-eval -- documented reason\n\neval('1');",
		});
		assert.equal(status, 1, output);
		assert.match(output, /^unattached\.ts:1:\d+: unused .*disable.*directive/imu);
		assert.match(output, /^unattached\.ts:3:\d+: .+\[Error\/eslint\(no-eval\)\]$/mu);
	}),
];

await Promise.all(suite);
