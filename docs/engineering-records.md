# Engineering records

## Agentic Engineering Baseline v1.5 and Strict Oxlint and Oxfmt v6.2

The kit adopts [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) and [Strict Oxlint and Oxfmt Engineering Standard v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md). Agent instructions in [AGENTS.md](../AGENTS.md) track the latest unpinned URLs ([baseline](https://fitchhub.com/standards/agent-baseline.md), [Oxlint and Oxfmt](https://fitchhub.com/standards/oxlint-oxfmt.md)). [Development](development.md) describes the gate and how to repeat the source comparison.

- **Runtime:** Git-only Pi package targeting Node 24 and 26, official Pi, and Fitch Pi. The [package](../package.json) declares the Node support range, npm version, host peers, and public entry points (including `./tts`). Keep Node declarations on the oldest supported major. `npm run build` (`scripts/build.mjs`, invoked by `scripts/prepare.mjs` on Git installs) uses `esbuild` to bundle `dist/extensions/*.js` and `dist/tts/index.js` and copy `extensions/skills/xqc/SKILL.md` into untracked `dist/` while keeping `extensions/setup-models.ts` as raw TypeScript. Native Node scripts use NodeNext, explicit extensions, erasable syntax, and type-only imports. The working-agreement template and prompts are Markdown, not standalone JS packages.
- **Ownership:** [Oxlint](../.oxlintrc.json) applies v6.2 Appendix A to `extensions/**/*.ts`, `scripts/validate.ts`, `scripts/run-gates.ts`, `scripts/build.mjs`, and `scripts/prepare.mjs`. The test override covers `scripts/*-boundary.ts`, `scripts/*-regression.ts`, `scripts/*-smoke.ts`, `scripts/ambitious-live.ts`, `scripts/stash-process-fixture.ts`, and `scripts/test-harness.ts` (`no-empty-function: "off"`, test structural limits, `checkTypePredicates: false`). Separate overrides cover `**/*.d.{ts,mts,cts}` and `**/*.{test,spec}-d.{ts,mts,cts}`. Node tests await registration directly or as a group with no safe-call exemptions. [Oxfmt](../.oxfmtrc.json) owns supported files with the kit's tab style and two-space JSON; npm owns `package-lock.json`; `esbuild` generates untracked `dist/` artifacts. `.github/workflows/pi-compatibility.yml` is checked with `actionlint` (with `shellcheck`).
- **Compiler:** [The root project](../tsconfig.json) checks all maintained TypeScript, JavaScript (`allowJs: true`, `checkJs: true`), and handwritten declarations (`extensions/expr-eval-fork.d.ts`), covering `extensions/**/*.ts`, `scripts/**/*.ts`, and `scripts/*.mjs`, with the full strict compiler option set and full library checking (`skipLibCheck` unset / `false`) on Pi `1.12.0` and TypeScript `7.1.2`. `tsrs` supplies type-aware lint semantics, not the compiler gate.
- **Acceptance:** [Pi compatibility](../.github/workflows/pi-compatibility.yml) runs [the gate](../scripts/run-gates.ts) and package smoke via `npm run check:compat` on official Pi and Fitch Pi. The runner collects independent failures, including process launch failures, and exits unsuccessfully if any gate failed. The smoke loads the package in an isolated agent directory. Paid writer evaluation is separate.

### Adoption evidence

Verified on branch `chore/standards-v1-5` based on `a4ae30f` with locked tools npm `12.2.3`, TypeScript `7.1.2`, Oxlint `1.99.0`, `tsrs` `7.1.0`, Oxfmt `0.84.0`, and Pi `1.12.0` (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`). Outstanding migration work: none.

- **Inventory and compiler coverage:** `git ls-files` JS/TS paths (104 files), `oxlint --type-aware --deny-warnings --debug=files .` (104 files), and root `tsc --listFilesOnly` (all 104 JS/TS files plus `package.json` imported by `scripts/build.mjs` and `scripts/prepare.mjs`) matched with zero gaps: 83 production (79 `extensions/**/*.ts` modules, `scripts/run-gates.ts`, `scripts/validate.ts`, and 2 maintained JS build scripts `scripts/build.mjs` and `scripts/prepare.mjs`), 20 test or test-support scripts, and 1 handwritten declaration (`extensions/expr-eval-fork.d.ts`). Zero negative type tests and no `oxlint-suppressions.json` bulk suppression file. `tsc --showConfig` confirmed full strictness, unused checks, `allowJs`/`checkJs`, and `skipLibCheck` unset (`false`) in the single root project (covering `extensions/expr-eval-fork.d.ts` and its calculator consumers without a separate declaration pass).
- **Directive integrity:** 3 active `typescript/no-unsafe-type-assertion` directives (`QX-002`, `QX-007`, and `QX-008`) are documented below and verified active under `reportUnusedDisableDirectives: "error"`. No other `oxlint-disable`, `eslint-disable`, or `@ts-*` suppression comments exist in maintained sources.
- **Verified commands:**
  - `npm install --ignore-scripts && npm ci --ignore-scripts` (frozen lockfile clean)
  - `npm run check` (`npm run build`, `tsc --noEmit`, `oxlint --type-aware --deny-warnings .`, `oxfmt --check .` across 128 files, and `node --test` across all 17 test suites: 161 tests, 159 passed, 0 failed, 2 skipped host-capability Gemini Interactions checks on official Pi `1.12.0`)
  - `oxfmt --check .` (128 files clean)
  - `actionlint -shellcheck "$(command -v shellcheck)" .github/workflows/*.yml` (0 findings)

## Quality exceptions

Three active exceptions apply only to `typescript/no-unsafe-type-assertion` at the indicated operations, with the tool versions above. Unused directives are errors. Recheck on SDK, tool, or consumer changes.

### QX-002 — Invoking a registered command with a partial scenario

[`commandFor`](../scripts/test-harness.ts) looks up a real `RegisteredCommand` in Pi's map. Its one assertion is the context argument to `command.handler`. The handler requires an `ExtensionCommandContext`; the scenarios supply a branch reader and either a headless context or a notification UI, plus the capabilities under test. There is no assertion on the map, handler, registration API, footer or tool contexts.

For example, the [writer regression](../scripts/write-prompt-regression.ts) uses Pi's factory loader, records native runtime actions, and substitutes a registry that drives the typed stream arguments through controlled completions, cancellation and errors. Its journal intentionally includes only the branch entries for that scenario. A real command context cannot accept this fixture as its nominal `ModelRegistry` or its partial journal as a complete session manager. Implementing the entire host here would duplicate the independent [session and transport test](../scripts/write-prompt-boundary.ts). Other callers assert status and mode changes, rendered overlays, clipboard/editor content, saved drafts or image reuse.

The cast cannot prove that every property a command might start reading is present. In particular an omitted optional property may change a branch without throwing. Keep real session tests for host integration; use Pi's `createCommandContext()` directly where a bound session already supplies the contract. Remove this allowance when these scenarios can use that context or the registration API accepts the smaller surface.

### QX-007 — Configured stash shortcut IDs

[`resolveShortcut`](../extensions/stash.ts) accepts a nonblank configured string and passes it unchanged to Pi's `KeyId` API. `false` disables registration; other invalid types fail. This check does not establish membership in the literal union. Pi's public `parseKey` decodes terminal input, not binding IDs. A second parser or a fixed key list would duplicate Pi's matcher or reject supported names. An unknown string may never match. The [stash regression](../scripts/stash-copy-calc-regression.ts) loads custom and disabled bindings and passes the registered key to Pi's `matchesKey`. Remove the assertion if Pi exposes a binding-ID parser or accepts strings directly.

### QX-008 — Deferred `AssistantMessageEventStream` without loading `compat`

[`deferredAssistantStream`](../extensions/fast-mode-policy.ts) returns a `DeferredAssistantMessageEventStream` implementing the full public surface of `@earendil-works/pi-ai`'s `AssistantMessageEventStream` (`push`, `end`, `result`, `[Symbol.asyncIterator]`, FIFO queues, and monotonic `durationMs` timing), checked via `Pick<AssistantMessageEventStream, ...>`. At startup under Pi's Jiti loader, `@earendil-works/pi-ai` resolves to `pi-ai-extension-view.js` (which statically re-exports `@earendil-works/pi-ai/compat`), `@earendil-works/pi-ai/utils/event-stream` fails under that root alias, and `@earendil-works/pi-coding-agent` does not re-export `AssistantMessageEventStream` or `createAssistantMessageEventStream`. Because `AssistantMessageEventStream` declares `#private` and private class fields, returning the public implementation from `streamSimple` requires one `as unknown as AssistantMessageEventStream` assertion. Remove this class and exception once Pi exposes a Jiti-safe `createAssistantMessageEventStream` without loading `@earendil-works/pi-ai/compat`, or accepts the public structural stream surface on `streamSimple`.

### Retired in earlier upgrades (v6.0, faf0042)

Node's `mock.property` disables and restores WebSocket in the offline writer and naming tests (QX-003). The naming dialog starts cancellation, returns on its abort signal and leaves the prompt driver to await the abort promise in `finally` (QX-005). This avoids waiting for an active dialog from inside that dialog.

## Stash locking

Stash uses the atomic lock directory protocol from standalone `pi-stash` 0.4.17. The multiprocess regression checks concurrent writers. The command regression verifies that pre-existing locks stay in place and the command reports manual recovery when retries run out.
