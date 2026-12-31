import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { jsonList, jsonString, requireRecord } from "../scripts/json-values.ts";

const oxlint = fileURLToPath(new URL("./bin/oxlint", import.meta.resolve("oxlint/package.json")));
const plugin = fileURLToPath(new URL("../scripts/compiler-comments.mjs", import.meta.url));
const policyCode = "compiler-comments(ban-ts-comment)";

function lint(
	files: Readonly<Record<string, string>>,
	reportUnusedDisableDirectives: "error" | "off" = "error",
) {
	using fixture = mkdtempDisposableSync(join(tmpdir(), "check-directives-"));
	writeFileSync(
		join(fixture.path, ".oxlintrc.json"),
		JSON.stringify({
			jsPlugins: [plugin],
			categories: { correctness: "off" },
			options: { reportUnusedDisableDirectives, respectEslintDisableDirectives: false },
			rules: {
				"compiler-comments/ban-ts-comment": "error",
				"no-console": "error",
				"no-eval": "error",
			},
		}),
	);
	for (const [file, source] of Object.entries(files)) {
		writeFileSync(join(fixture.path, file), source);
	}
	const result = spawnSync(process.execPath, [oxlint, "--format=json", "--threads=1", "."], {
		cwd: fixture.path,
		encoding: "utf8",
	});
	assert.ifError(result.error);
	const output = `${result.stdout}\n${result.stderr}`;
	assert.equal(result.signal, null, output);
	const report = requireRecord(JSON.parse(result.stdout), "Oxlint report");
	const diagnostics = jsonList(report["diagnostics"], "Oxlint diagnostics").map((diagnostic) =>
		requireRecord(diagnostic, "Oxlint diagnostic"),
	);
	return { status: result.status, diagnostics, output };
}

function assertPolicyFindings(files: Readonly<Record<string, string>>): void {
	const { status, diagnostics, output } = lint(files);
	assert.equal(status, 1, output);
	const rejected = diagnostics
		.filter((diagnostic) => diagnostic["code"] === policyCode)
		.map((diagnostic) => basename(jsonString(diagnostic["filename"], "diagnostic filename")));
	assert.deepEqual(new Set(rejected), new Set(Object.keys(files)), output);
}

await test("rejects ESLint directives even when native ESLint compatibility is off", () => {
	assertPolicyFindings({
		"range.ts": "// eslint-disable",
		"next-line.ts": "/* eslint-disable-next-line no-console */",
		"same-line.ts": "const a = 1; // eslint-disable-line no-console",
		"enable.ts": "/**\n * ESLINT-ENABLE no-console\n */",
	});
});

await test("requires Oxlint disables to target the next line, name rules, and explain the exception", () => {
	assertPolicyFindings({
		"range.ts": "/* oxlint-disable no-eval */",
		"same-line.ts": "eval('1'); // oxlint-disable-line no-eval -- documented reason",
		"enable.ts": "// oxlint-enable no-eval",
		"undocumented.ts": "// oxlint-disable-next-line no-eval",
		"punctuation-reason.ts": "// oxlint-disable-next-line no-eval -- --",
		"invalid-rule.ts": "// oxlint-disable-next-line ? -- invalid rule name",
		"after-code.ts": "const a = 1; // oxlint-disable-next-line no-eval -- documented reason",
		"before-code.ts": "/* oxlint-disable-next-line no-eval -- documented reason */ const a = 1;",
		"after-comment.ts":
			"/* explanation */ /* oxlint-disable-next-line no-eval -- documented reason */",
		"triple-slash.ts": "/// oxlint-disable-next-line no-eval -- not recognized by Oxlint",
	});
});

await test("Oxlint directives cannot suppress the compiler-comment policy itself", () => {
	for (const source of [
		"// oxlint-disable\n// @ts-ignore",
		"//\u0085oxlint-disable\n// @ts-ignore",
		"// oxlint-disable-next-line , -- no rules\n// @ts-ignore",
		"/* oxlint-disable compiler-comments/ban-ts-comment */\n// @ts-ignore",
		"// oxlint-disable-line compiler-comments/ban-ts-comment -- suppress the policy",
		"// oxlint-disable-next-line ban-ts-comment -- unqualified rule name\nconst a = 1;",
	]) {
		// An unused-disable diagnostic would conceal a policy bypass in this fixture.
		const { status, output } = lint({ "bypass.ts": source }, "off");
		assert.equal(status, 1, `${source}\n${output}`);
	}
});

await test("rejects compiler suppressions in JavaScript and TypeScript, including compiler prefix matches", () => {
	assertPolicyFindings({
		"ignore.js": "// @ts-ignore",
		"nocheck.mjs": "///\t@ts-nocheck",
		"uppercase.cjs": "/* @TS-IGNORE */",
		"bom.jsx": "//\uFEFF@ts-expect-error suppresses a checked JavaScript error",
		"uppercase.ts": "// @TS-NOCHECK",
		"nocheck-prefix.ts": "// @ts-nocheck2",
		"ignore-prefix.ts": "// @ts-ignore_this",
		"expect-error-prefix.ts": "// @ts-expect-errorish",
		"block-nocheck.ts": "/* @ts-nocheck */",
		"block-prefix.ts": "/* block preface\r\n * @ts-expect-errorish */",
		"kelvin-suffix.ts": "// @TS-NOCHECKK",
		"carriage-return.ts": "/* preface\r * @ts-ignore */",
		"line-separator.ts": "/* preface\u2028 * @ts-ignore */",
		"paragraph-separator.ts": "/* preface\u2029 * @ts-ignore */",
	});
});

await test("detects real comments after division and inside template and JSX expressions", () => {
	assertPolicyFindings({
		"cast.ts": "foo as number / 2; // @ts-ignore",
		"non-null.ts": "a! / 2; // @ts-ignore",
		"template.ts": "const t = `${1 /* eslint-disable */ + 2}`;",
		"jsx.tsx": "const x = <div>{/* eslint-disable */}</div>;",
	});
});

await test("limits @ts-expect-error to named type tests with substantive descriptions", () => {
	const explained = "// @ts-expect-error: rejects a numeric value\nexport const text: string = 1;";
	assertPolicyFindings({
		"example.ts": explained,
		"short.test-d.ts": "// @ts-expect-error a b c d e",
		"punctuation.test-d.ts": "// @ts-expect-error !!!!!!!!!!",
		"bom.test-d.ts": `//\uFEFF${explained.slice(3)}`,
		"ignore.test-d.ts": "// @ts-ignore",
	});
	const { status, output } = lint({
		"a.test-d.ts": explained,
		"b.spec-d.tsx": explained,
		"c.test-d.mts": explained,
		"d.spec-d.cts": explained,
	});
	assert.equal(status, 0, output);
});

await test("accepts attached documented disables and ignores directive-like text outside comments", () => {
	const { status, output } = lint({
		"clean.tsx": [
			"// @ts-check",
			"// @TS-NOCHECKED",
			"/* oxlint-disable-next-line no-eval -- justifies the evaluation */",
			"eval('1');",
			"// oxlint-disable-next-line no-console, no-eval -- documented reason with -- inside",
			"console.log(eval('1'));",
			'const s = "// @ts-nocheck";',
			"const t = `hello ${1 + 2} /* oxlint-disable */`;",
			"const r = /[/*] @ts-ignore */g;",
			"const x = <div>/* eslint-disable */</div>;",
		].join("\n"),
	});
	assert.equal(status, 0, output);
});

await test("a documented next-line disable cannot skip a blank line and is reported as unused", () => {
	const { status, diagnostics, output } = lint({
		"unattached.ts": "// oxlint-disable-next-line no-eval -- documented reason\n\neval('1');",
	});
	assert.equal(status, 1, output);
	assert.equal(diagnostics.length, 2, output);
	assert.ok(
		diagnostics.some((diagnostic) => diagnostic["code"] === "eslint(no-eval)"),
		output,
	);
	assert.ok(
		diagnostics.some((diagnostic) =>
			/\bunused\b/iu.test(jsonString(diagnostic["message"], "diagnostic message")),
		),
		output,
	);
});
