# Development and validation

## Local and CI checks

Use a host that meets the [Pi requirements](reference.md#requirements).

```bash
npm ci --ignore-scripts
npm run check:compat
```

- `npm run build` bundles the enabled entries in `dist/extensions/` and copies the writer skill. Run it before loading a source checkout installed with `--ignore-scripts` and after editing extensions. Git installs run `prepare` automatically. `extensions/setup-models.ts` keeps its original path so existing package filters still exclude it.
- `npm run check` builds the package, then `scripts/run-gates.ts` runs `tsc --noEmit`, declaration checking (`tsconfig.declarations.json`), `oxlint --type-aware --deny-warnings .`, `oxfmt --check .`, and all regression, boundary, lifecycle, and structural validator suites under `node --test`.
- `npm run smoke` (`scripts/package-smoke.ts`) loads the checkout through the selected Pi host's `DefaultResourceLoader` and offline CLI to verify prompt, extension, tool, hook, footer, and `calm` theme registration without diagnostics.
- `npm run check:compat` runs `check` plus `smoke` against the installed host graph. CI (`.github/workflows/pi-compatibility.yml`) qualifies both latest stable official Pi and current Fitch Pi across Node 24 and 26 on Ubuntu using each host's independent SDK, declaration, and CLI graphs without running paid providers. Audit the locked development cohort separately from any globally installed `pi` binary.

## Source coverage

Compare the maintained sources from `git ls-files` plus new files with `npm run lint -- --debug=files` and `npm exec -- tsc --listFilesOnly`. Check both compiler projects with `--showConfig` and verify `npm exec -- tsc -p tsconfig.declarations.json --listFilesOnly` includes handwritten declarations and their consumers. `oxlint --print-config` shows overrides, not the effective rules for a file. Check changed profiles with a temporary violation that needs a type imported from the project.

Add new suites to `scripts/run-gates.ts` and keep test-only paths in `.oxlintrc.json` aligned. Use `await test(...)` or await the registered suite as a group; always await nested subtests. The [adoption record](engineering-records.md) distinguishes test support from production tooling.

## Live writer quality checks (opt-in)

```bash
npm run check:ambitious:live -- /absolute/path/to/pi-coding-agent provider/model 5
npm run check:ambitious:live -- /absolute/path/to/pi-coding-agent provider/model 1 unreasonable
npm run check:ambitious:live -- /absolute/path/to/pi-coding-agent provider/model 1 ste
npm run check:ambitious:live -- /absolute/path/to/pi-coding-agent provider/model 1 reframe
```

This opt-in harness makes real authenticated provider calls outside `npm run check`. It loads the real `write-prompt` extension into an isolated session with synthetic context, invokes `/ambitious` (default), `/unreasonable`, `/ste`, or `/reframe` via `session.prompt()`, captures the generated rewrite in the dialog, and selects Deny so no main-agent tools or saved sessions run.

Fixture regex checks catch dropped constraints, review-only requests turning into execution, and STE rule violations, but passing regexes alone do not prove rewrite quality: inspect the printed JSON lines and prompts directly when changing writer instructions.

For the user setup workflow and design rationale, see [How I use Pi](pi-setup.md).
