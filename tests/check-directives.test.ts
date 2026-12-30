import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkDirectivesInText } from "../scripts/check-directives.ts";

const root = resolve(import.meta.dirname, "..");
const scriptPath = join(root, "scripts/check-directives.ts");
const suite: Array<Promise<unknown>> = [];

suite.push(
	test("rejects every eslint-disable* and eslint-enable variant", () => {
		const source = [
			"// eslint-disable",
			"/* eslint-disable-next-line no-console */",
			"const a = 1; // eslint-disable-line no-console",
			"/* eslint-enable */",
			"// eslint-enable-next-line no-console",
			"/* eslint-enable-line no-console */",
		].join("\n");
		const violations = checkDirectivesInText("src/example.ts", source);
		assert.deepEqual(
			violations.map((v) => v.line),
			[1, 2, 3, 4, 5, 6],
		);
	}),
);

suite.push(
	test("rejects forbidden and undocumented oxlint directives", () => {
		const source = [
			"// oxlint-disable",
			"/* oxlint-disable no-eval */",
			"const x = 1; // oxlint-disable-line no-eval -- reason",
			"// oxlint-enable",
			"// oxlint-disable-next-line",
			"// oxlint-disable-next-line -- missing rule",
			"// oxlint-disable-next-line no-eval",
			"// oxlint-disable-next-line no-eval --",
			"// oxlint-disable-next-line no-eval --   ",
			"// oxlint-disable-next-line no-eval -- --",
		].join("\n");
		const violations = checkDirectivesInText("src/example.ts", source);
		assert.deepEqual(
			violations.map((v) => v.line),
			[1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
		);
	}),
);

suite.push(
	test("requires oxlint-disable-next-line to be on a line without code", () => {
		const source = [
			"const a = 1; // oxlint-disable-next-line no-eval -- documented reason",
			"/* oxlint-disable-next-line no-eval -- documented reason */ const b = 2;",
			"const c = 3; /* oxlint-disable-next-line no-eval -- documented reason */",
			"/* explanation */ /* oxlint-disable-next-line no-eval -- documented reason */",
			"const d = 4;",
		].join("\n");
		assert.deepEqual(
			checkDirectivesInText("src/example.ts", source).map((v) => v.line),
			[1, 2, 3],
		);
	}),
);

suite.push(
	test("rejects @ts-nocheck and @ts-ignore case-insensitively across TS and JS", () => {
		const tsSource = [
			"// @TS-NOCHECK",
			"/// @ts-nocheck",
			"/* @ts-nocheck */",
			"/** @TS-IGNORE */",
		].join("\n");
		assert.deepEqual(
			checkDirectivesInText("src/example.ts", tsSource).map((v) => v.line),
			[1, 2, 3, 4],
		);

		const jsSource = ["// @ts-ignore", "/// @ts-nocheck", "/* @ts-ignore */"].join("\n");
		for (const file of ["scripts/a.js", "scripts/b.mjs", "scripts/c.cjs"]) {
			assert.deepEqual(
				checkDirectivesInText(file, jsSource).map((v) => v.line),
				[1, 2, 3],
			);
		}
	}),
);

suite.push(
	test("recognizes punctuation boundaries after TypeScript directives", () => {
		const source = [
			"// @ts-ignore(foo)",
			"// @ts-ignore.",
			"// @ts-ignore-foo",
			"// @ts-nocheck(foo)",
			"// @ts-expect-error(foo)",
			"// @ts-ignore_this",
			"// @ts-nocheck2",
			"// @ts-expect-errorish",
		].join("\n");
		assert.deepEqual(
			checkDirectivesInText("src/example.ts", source).map((v) => v.line),
			[1, 2, 3, 4, 5],
		);
	}),
);

suite.push(
	test("catches directives after division following type keywords and non-null assertions", () => {
		const casts = [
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
		].map((type) => `foo as ${type}`);
		const operands = [...casts, "a!"];
		const source = operands.map((operand) => `${operand} / 2; // @ts-ignore`).join("\n");
		assert.deepEqual(
			checkDirectivesInText("src/example.ts", source).map((v) => v.line),
			operands.map((_, index) => index + 1),
		);
	}),
);

suite.push(
	test("rejects @ts-expect-error in prod files and enforces description length in type tests", () => {
		const prodViolations = checkDirectivesInText(
			"src/example.ts",
			"// @ts-expect-error this description is long enough but file is prod\nexport const x = 1;\n",
		);
		assert.equal(prodViolations.length, 1);
		assert.equal(prodViolations[0]?.line, 1);

		const shortDesc = checkDirectivesInText(
			"tests/types.test-d.ts",
			"// @ts-expect-error short\n// @ts-expect-error a b c d e\nexport const y = 1;\n",
		);
		assert.deepEqual(
			shortDesc.map((v) => v.line),
			[1, 2],
		);

		for (const typeTestFile of [
			"tests/a.test-d.ts",
			"tests/b.spec-d.tsx",
			"tests/c.test-d.mts",
			"tests/d.spec-d.cts",
		]) {
			const ok = checkDirectivesInText(
				typeTestFile,
				"// @ts-expect-error rejects invalid configuration payload\nexport const z = 1;\n",
			);
			assert.deepEqual(ok, []);
		}
	}),
);

suite.push(
	test("accepts valid documented directives, @ts-check, and directive-like strings/templates", () => {
		const source = [
			"// @ts-check",
			"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: documented reason",
			"// oxlint-disable-next-line rule-a, rule-b -- documented reason with -- inside",
			'const s1 = "// @ts-nocheck";',
			'const s2 = "/* eslint-disable */";',
			"const t1 = `hello ${1 + 2} // @ts-ignore ${3} /* oxlint-disable */`;",
			"const r1 = /[/*] @ts-ignore */g;",
			"export const ok = [s1, s2, t1, r1];",
		].join("\n");
		assert.deepEqual(checkDirectivesInText("src/clean.ts", source), []);
	}),
);

suite.push(
	test("catches real comments inside template literal expressions", () => {
		const source = "export const t = `${1 /* eslint-disable */ + 2}`;\n";
		const violations = checkDirectivesInText("src/template.ts", source);
		assert.deepEqual(
			violations.map((v) => v.line),
			[1],
		);
	}),
);

suite.push(
	test("CLI exits 0 on clean repo and exits 1 with file:line diagnostics on violations", () => {
		const repo = mkdtempSync(join(tmpdir(), "check-directives-cli-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: repo });
			mkdirSync(join(repo, "roam"), { recursive: true });
			writeFileSync(join(repo, "clean.ts"), '// @ts-check\nexport const s = "// @ts-nocheck";\n');
			const cleanResult = spawnSync(process.execPath, [scriptPath], {
				cwd: repo,
				encoding: "utf8",
			});
			assert.equal(cleanResult.status, 0, cleanResult.stderr);

			writeFileSync(join(repo, "roam/bad.ts"), "export const x = 1;\n/// @ts-nocheck\n");
			const badResult = spawnSync(process.execPath, [scriptPath], {
				cwd: repo,
				encoding: "utf8",
			});
			assert.equal(badResult.status, 1);
			assert.match(badResult.stderr, /^roam\/bad\.ts:2: /m);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}),
);

await Promise.all(suite);
