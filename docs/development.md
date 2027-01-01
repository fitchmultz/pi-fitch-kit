# Development and validation

## Local and CI checks

Use a host that meets the [Pi requirements](reference.md#requirements). Install ShellCheck and actionlint on `PATH` for the static checks.

```bash
npm ci --ignore-scripts
npm run check:compat
```

- `npm run build` bundles the enabled coding-agent extensions in `dist/extensions/`, copies the writer skill, and builds the subpath bundles (`dist/durable/index.js` and `dist/tts/index.js`). Run `npm run build` before loading a source checkout installed with `--ignore-scripts` and after editing extensions or `durable/` modules. Git installs run `prepare` automatically. `extensions/setup-models.ts` keeps its original path so existing package filters still exclude it.
- `npm run types:generate` regenerates the public declarations in `types/tts.d.ts` and `types/durable/`. Commit them with API changes. [`tests/export-types-smoke.test.ts`](../tests/export-types-smoke.test.ts) checks them against fresh output, installs the packed package in an isolated consumer, and checks both `./durable` and `./tts` at runtime and with `skipLibCheck: false` and `exactOptionalPropertyTypes: true`.
- `npm run check:static` runs the compiler projects, type-aware Oxlint, and Oxfmt. In addition to the root `tsconfig.json`, [`tsconfig.declarations.json`](../tsconfig.declarations.json) checks handwritten and published declarations with full library checking, and [`durable/tsconfig.json`](../durable/tsconfig.json) checks the Durable worker without Node ambient types.
- `npm run check:runtime` runs the offline `node --test` suites. `npm run check` runs the static and runtime gates. Installing the nested Roam SDK adds the Roam checks described below.
- `scripts/validate.ts` verifies structural agreement across `setup-manifest.json`, `package.json`, `package-lock.json`, `examples/settings.json`, `templates/working-agreement.md`, `types/`, and the built subpath exports (`./durable`, `./tts`). Even without the Roam SDK, it checks plugin registration and version alignment, requires `decimal.js`, `expr-eval-fork`, and `unbash` at the root versions, and rejects runtime dependencies supplied by the host.
- `npm run smoke` (`tests/package-smoke.test.ts`) loads the checkout through the selected Pi host's `DefaultResourceLoader` and offline CLI to verify prompt, extension, tool, hook, footer, and `calm` theme registration without diagnostics.
- `npm run check:compat` runs `check` plus `smoke` against the installed host graph. [CI](../.github/workflows/pi-compatibility.yml) qualifies latest stable official Pi and current Fitch Pi independently on Node 26 without paid provider calls. A separate Roam job installs the nested SDK and runs `node scripts/run-gates.ts roam` with Chrome. Audit the locked development cohort separately from any globally installed `pi` binary.

The static gate also runs these policy checks:

- `sh tools/check-size.sh` checks file sizes and physical line counts against the baseline.
- `node tools/check-waivers.mjs --probe` validates [the standards record](../.fitchhub/standards-record.json) and fails on expired or orphaned waivers, resolved removal conditions, and broken probes.
- Both Oxlint profiles load [`scripts/compiler-comments.mjs`](../scripts/compiler-comments.mjs) alongside `typescript/ban-ts-comment` to enforce documented single-line lint exceptions and catch compiler directives in JavaScript and TypeScript.
- `node scripts/check-workflow-pins.ts` checks workflow action and image pins and permissions on reusable workflow callers.

## Pi Roam qualification

The Roam SDK requires Node.js 26.15.1 or later, so it installs separately from the coding-agent dependencies. After `npm ci --ignore-scripts` at the root, run:

```bash
npm ci --prefix roam --ignore-scripts
npm run check
```

This adds `tsc --noEmit -p roam/tsconfig.json`, `oxlint --type-aware --deny-warnings -c .oxlintrc.roam.jsonc roam`, and the worker and component tests to the check. The [root lint profile](../.oxlintrc.jsonc) excludes only the Roam SDK-dependent sources and still checks the SDK-free `roam/math.ts`, `roam/unbash.ts`, and `roam/ask-question-arguments.ts`. The [Roam profile](../.oxlintrc.roam.jsonc) checks all Roam sources and adds React and accessibility rules for the web UI.

From `roam/`, check the plugin and run the worker and component tests separately. Both use Pi Roam's `register` hook; component tests need Chrome or Chromium, and `register` selects one via `CHROMIUM_BIN`, `PATH`, an installed app, or Playwright's download, skipping them when none is available. `scripts/run-gates.ts` discovers `roam/test/*.test.ts` and `roam/test/*.test.tsx` automatically and runs both with Node's default per-file process isolation and parallel concurrency.

```bash
node_modules/.bin/pi-roam plugin check .. --json
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test "test/*.test.ts"
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit "test/*.test.tsx"
```

## Source coverage

Inventory tracked sources with `git ls-files -z` and include new files under review. Compare the maintained paths with `npm run lint -- --debug=files`, the Roam lint command with `--debug=files`, and `npm exec -- tsc --listFilesOnly` for the relevant compiler projects. Include handwritten declarations and their consumers. Use `npm exec -- tsc --showConfig` to inspect each project. `oxlint --print-config` shows overrides; to verify the effective semantic rules for a file, introduce a temporary violation that depends on an imported type.

Keep generated artifact ownership synchronized across [`.ignore`](../.ignore) for search, [`.gitattributes`](../.gitattributes) for Git and the size gate, and the lint and format profiles. npm owns both lockfiles. Generated `types/` are hidden from search but still linted, formatted, checked for freshness, and [strictly compiled](engineering-records.md#host-declarations).

Put root suites in `tests/*.test.ts` and shared test-only modules in `tests/support/*.test-support.ts`. `scripts/run-gates.ts` discovers root suites automatically, except `package-smoke.test.ts` (which runs via `npm run smoke`), and runs them with `node --test` using Node's default per-file process isolation and parallel concurrency. Keep test-only lint overrides aligned with the layout. Await test registration directly or as a group, and always await nested subtests.

## Live writer draft checks (opt-in)

```bash
npm run check:ambitious:live -- /path/to/pi-coding-agent provider/model 1 reframe-ambitious
```

Pass the host package directory containing `dist/index.js`, a configured `provider/model`, the number of repeats (1–5, default 1), and the command name without the slash: `ambitious` (default), `unreasonable`, `ste`, `reframe`, or `reframe-ambitious`. The harness makes real authenticated provider calls outside `npm run check`. It uses the real extension, the selected model at `high` thinking subject to Pi’s model limits, and isolated in-memory sessions with synthetic context. It captures each preview and selects Deny. No preview is sent to the main agent, no agent tools run, and no drafts are saved.

These are **draft checks only**. The harness checks both reframe previews for the exact disclosure and verbatim source. Each case logs the draft body, writer call count, and any errors as JSON. Inspect the drafts for fidelity and useful framing: passing the fixtures doesn’t establish that an agent gets a better result.

To evaluate downstream outcomes, run the original request and the exact message each rewrite would send in separate fresh sessions. Hold the starting context, model, thinking level, tools, and permissions constant. Judge the resulting work against the same acceptance checks or blind review rubric, and repeat the comparison so you can report both typical results and failures. Check that the work stayed within the original scope and constraints.

For the user setup workflow and design rationale, see [How I use Pi](pi-setup.md).
