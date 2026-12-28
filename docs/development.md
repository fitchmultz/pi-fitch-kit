# Development and validation

## Local and CI checks

Use a host that meets the [Pi requirements](reference.md#requirements).

```bash
npm ci --ignore-scripts
npm run check:compat
```

- `npm run build` bundles the enabled coding-agent extensions in `dist/extensions/`, copies the writer skill, and builds the subpath bundles (`dist/durable/index.js` and `dist/tts/index.js`). Run `npm run build` before loading a source checkout installed with `--ignore-scripts` and after editing extensions or `durable/` modules. Git installs run `prepare` automatically. `extensions/setup-models.ts` keeps its original path so existing package filters still exclude it.
- `npm run types:generate` regenerates the public declarations in `types/tts.d.ts` and `types/durable/*`. Commit them with API changes. `scripts/export-types-smoke.ts` checks that they match fresh output and compile for consumers.
- `npm run check` builds the package, then `scripts/run-gates.ts` runs the root typecheck, type-aware Oxlint, Oxfmt, and the offline `node --test` suites listed in that script. When the nested Roam SDK is installed, it also typechecks, lints, and tests `roam/`, running both worker and component tests through `@earendil-works/pi-roam/v1/testing/register`; the register hook selects Chrome or Chromium and reports skipped component tests when none is available. The host checks below run separately.
- `scripts/validate.ts` verifies structural agreement across `setup-manifest.json`, `package.json`, `package-lock.json`, `examples/settings.json`, `templates/working-agreement.md`, `types/`, and the built subpath exports (`./durable`, `./tts`). Even without the Roam SDK, it checks plugin registration and version alignment, requires `decimal.js`, `expr-eval-fork`, and `unbash` at the root versions, and rejects runtime dependencies supplied by the host.
- `npm run smoke` (`scripts/package-smoke.ts`) loads the checkout through the selected Pi host's `DefaultResourceLoader` and offline CLI to verify prompt, extension, tool, hook, footer, and `calm` theme registration without diagnostics.
- `npm run check:compat` runs `check` plus `smoke` against the installed host graph. CI (`.github/workflows/pi-compatibility.yml`) qualifies both latest stable official Pi and current Fitch Pi across Node 24 and 26 on Ubuntu using each host's independent SDK, declaration, and CLI graphs without running paid providers. A separate Node 26 Roam job on Ubuntu installs the nested Roam SDK and runs `node scripts/run-gates.ts roam` for the Roam typecheck, lint, and both worker and component tests with the runner's Chrome. Audit the locked development cohort separately from any globally installed `pi` binary.

## Pi Roam qualification

The Roam SDK requires Node.js 26.15.1 or later, so it installs separately from the coding-agent dependencies. After `npm ci --ignore-scripts` at the root, run:

```bash
npm install --prefix roam --no-package-lock
npm run check
```

This adds `tsc --noEmit -p roam/tsconfig.json`, `oxlint --type-aware --deny-warnings --no-ignore=config --tsconfig roam/tsconfig.json roam`, and the Roam worker and component tests to the check, including the `.tsx` web UI. The Roam lint command overrides the root configuration's remaining `roam/` exclusions for the host-dependent sources; the root lint still covers the shared `roam/math.ts` and `roam/unbash.ts` modules.

From `roam/`, check the plugin and run the worker and component tests separately. Both use Pi Roam's `register` hook; component tests need Chrome or Chromium, and `register` selects one via `CHROMIUM_BIN`, `PATH`, an installed app, or Playwright's download, skipping them when none is available.

```bash
node_modules/.bin/pi-roam plugin check .. --json
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test test/worker.test.ts
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit test/web.component.test.tsx
```

## Source coverage

Compare the maintained sources from `git ls-files` plus new files with `npm run lint -- --debug=files` and `npm exec -- tsc --listFilesOnly`, and verify handwritten declarations and their consumers are included. Check the compiler project with `npm exec -- tsc --showConfig`. `oxlint --print-config` shows overrides, not the effective rules for a file. Check changed profiles with a temporary violation that needs a type imported from the project.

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
