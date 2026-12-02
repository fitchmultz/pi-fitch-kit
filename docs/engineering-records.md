# Engineering records

Records for the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md), adopted at **v5.8** (`https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md`). The standard's Appendix B defines the required record shapes.

## Adoption record

- **Repository:** `fitchmultz/pi-fitch-kit`; adopted standard version **v5.8** (`https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md`).
- **Runtimes and package manager:** Node `^24.22.3 || >=26.13.1` (npm `12.2.0`).
- **Installed tool versions:** `oxlint 1.96.0`, `tsrs 7.1.0-beta.tsrs8`, `oxfmt 0.81.0`, `typescript 7.0.2`.
- **Config paths:** `.oxlintrc.json` (Appendix A v5.8 baseline plus test-script profile overrides), `.oxfmtrc.json` (Section 7.1 baseline with `sortPackageJson: true` and the established tab convention for TypeScript; JSON keeps 2-space output so npm-managed files stay stable), `tsconfig.json` (Section 4.2 strict options plus `noCheck: false`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, and `allowImportingTsExtensions: true`).
- **Acceptance paths:** `npm run check` (`scripts/run-gates.ts`: `typecheck`, `lint`, `format`, and `node --test` across the 15 test suites), `npm run check:compat` (`npm run check && npm run smoke`), `npm run lint` (`oxlint --deny-warnings .`), `npm run format:check` (`oxfmt --check .`), and `npm run typecheck` (`tsc --noEmit`); hosted CI runs `npm run check:compat` through the fleet `pi-compatibility` workflow.
- **Compiler projects and source profiles:** single `tsconfig.json` project covering `extensions/**/*.ts` and `scripts/**/*.ts`. Production profile: `extensions/*.ts`, `scripts/run-gates.ts`, `scripts/test-harness.ts`, `scripts/validate.ts`. Test profile: regression, smoke, boundary, and live-harness scripts under `scripts/` (`overrides[0]` in `.oxlintrc.json`). No handwritten declarations exist in this repository, so `skipLibCheck: true` retains no unchecked handwritten declaration.
- **Formatter and generator ownership:** Oxfmt owns all supported maintained files (`.ts`, `.md`, `.json`, `.yml`) except `package-lock.json`, whose formatting owner is npm. No maintained generator output exists in this repository.
- **Preserved stricter rules (Section 9.5):** Kept root production `"max-params": 4` (v5.8 baseline is `5`; tests keep `6`). It passes cleanly across all maintained production code without wrapper boilerplate, leaving only Pi's fixed five-parameter `ToolDefinition.execute` callbacks under `QX-001`.
- **Upgrade notes (v5.1.2 → v5.8):** Retired the vendored `docs/engineering-standard.md` copy, removed `max-lines-per-function` and `max-statements`, raised `max-lines` to `800`, preserved root `max-params: 4` (Section 9.5; tests keep `6`), added `array-callback-return`, updated `typescript/no-misused-promises` (`flagUnions: "strict"`), `import/no-cycle` (`ignoreExternal: true`), and `unicorn/no-useless-undefined` (`checkArguments: false`, `checkArrowFunctionBody: false`), enabled `sortPackageJson: true` in `.oxfmtrc.json`, added `noCheck: false`, `erasableSyntaxOnly: true`, and `verbatimModuleSyntax: true` to `tsconfig.json`, and collapsed the cap-driven file splits in `extensions/anthropic-image-guard.ts`, `extensions/tmux-guard.ts`, and `extensions/watch-video.ts`. Retired `QX-006` (`tsrs` is now the standard §5.1 backend).
- **Verification evidence:** verified on branch `chore/oxlint-oxfmt-v5-8` (`oxlint --print-config`, `oxlint --debug=files` covering all 35 `.ts` files, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run check`, `npm run check:compat`, and `npm pack --dry-run`; hosted compatibility CI tracks the PR).

## Quality-exception record

### QX-001 — Five-parameter tool `execute` callbacks in kit extensions

```text
ID and title: QX-001 — five-parameter tool execute callbacks in kit extensions.
Rule, option, or threshold; installed tool versions: max-params (maximum 4, preserved under Section 9.5); oxlint 1.96.0, tsrs 7.1.0-beta.tsrs8, typescript 7.0.2.
Scope: files, authorized operations, origins, or bounded pattern: execute callbacks passed to pi.registerTool in extensions/*.ts; the callback implements Pi's documented tool contract and cannot drop a parameter.
Directive selectors/inventory and optional duplication bounds: oxlint-disable-next-line eslint/max-params on the three execute sites: extensions/session-name.ts:313, extensions/setup-models.ts:18, and extensions/watch-video.ts:618. No other max-params directive exists in the repository.
Diagnostic and required contract: oxlint reports eslint(max-params) "5 parameters, maximum allowed is 4" on each callback. Pi's installed declaration requires all five — execute(toolCallId, params, signal, onUpdate, ctx) at @earendil-works/pi-coding-agent dist/core/extensions/types.d.ts — and the callbacks are assigned against that declaration.
Best reasonable compliant alternative and demonstrated quality cost: bundling the parameters is impossible because the signature is Pi's, not the kit's; adapter wrappers that take five parameters still trip the rule, and wrappers that hide arguments behind closures add an indirection layer per tool with no behavioral gain.
Eligibility ground: supported-contract harm — Pi's ToolDefinition.execute signature fixes five positional parameters.
Chosen adjustment and why its scope is appropriate: one next-line directive per execute site, tagged QX-001 in the reason, so the exception is grep-auditable and suppresses nothing else.
Structural comparison or unsafe-type evidence (where applicable): none needed; the parameter count comes from the upstream declaration cited above.
Verification commands, relevant tests, and results: `npx oxlint --deny-warnings extensions/` exits 0 with the directives in place, and removing any one directive reproduces the max-params error at that line. `npm run check:compat` runs typecheck, lint, format, and tests, and the smoke test loads all 9 extensions with all three kit tools registered.
Retained protection, lost detection, and remaining assumptions: only max-params is suppressed on those three lines; every other type-aware rule still applies there, and every other 5+ parameter function in the repository still fails lint. Assumes Pi keeps the five-parameter execute contract.
Review and revisit trigger: any new pi.registerTool execute site, any change to Pi's ToolDefinition.execute arity, or the annual exception review.
```

### QX-002 — Partial Pi fixtures behind narrowing casts in regression scripts

```text
ID and title: QX-002 — partial Pi fixtures behind narrowing casts in regression scripts.
Rule, option, or threshold; installed tool versions: typescript/no-unsafe-type-assertion; oxlint 1.96.0, tsrs 7.1.0-beta.tsrs8, typescript 7.0.2.
Scope: files, authorized operations, origins, or bounded pattern: offline regression scripts under scripts/ that drive real kit extensions with deliberately partial fixtures — recorders for ExtensionAPI/ExtensionCommandContext, a setFooter stub, a narrower ui.custom fixture, and a partial handler-context for one hook member.
Directive selectors/inventory and optional duplication bounds: five oxlint-disable/oxlint-disable-next-line typescript/no-unsafe-type-assertion directives, all tagged QX-002 — scripts/test-harness.ts:88 (module-scoped), scripts/clean-footer-regression.ts:293, scripts/image-budget-regression.ts:207, scripts/session-name-regression.ts:546, scripts/write-prompt-regression.ts:280. No other no-unsafe-type-assertion directive exists outside QX-003's transport disables.
Diagnostic and required contract: oxlint reports unsafe narrowing casts (e.g. "type 'X' is more narrow than the original type") where a partial fixture is cast to Pi's complete context interfaces. The fixtures intentionally provide only the members the code under test reads; building complete ExtensionAPI/ExtensionUIContext/TUI implementations would mock the very surfaces these regressions verify against the real host.
Best reasonable compliant alternative and demonstrated quality cost: satisfying the complete interfaces requires either full fake implementations of Pi's extension runtime (duplicating the host under test and drifting from it) or abandoning native entry points for hand-rolled seams, which is exactly what these regressions exist to prevent. The kit's validation rules require driving the real loader, extension entry, and dialog plumbing.
Eligibility ground: supported-contract harm — full fakes duplicate and drift from the host runtime being tested.
Chosen adjustment and why its scope is appropriate: casts live only at fixture-to-boundary lines, each tagged QX-002 with an inline reason naming the fixture and the member actually read; the shared harness module concentrates the generic allowance so call sites pass raw partial objects rather than casting repeatedly.
Structural comparison or unsafe-type evidence (where applicable): the casts narrow from partial records to Pi interfaces whose extra members are never dereferenced by the code under test in these scenarios; each regression's assertions cover the exercised members, so an accessed-but-absent member fails the test rather than type-checks.
Verification commands, relevant tests, and results: `npx oxlint --deny-warnings scripts/` exits 0; removing the harness directive surfaces the unsafe-assertion errors it suppresses. `npm run check` passes and each affected regression (clean-footer, image-budget, session-name, write-prompt) exits 0.
Retained protection, lost detection, and remaining assumptions: only no-unsafe-type-assertion is suppressed at the named boundaries; every other type-aware rule still applies, and unsafe casts elsewhere in scripts still fail lint. Assumes the fixtures stay partial — a fixture that grows members should drop its cast where possible.
Review and revisit trigger: any new cast-to-Pi-interface site in scripts/, changes to Pi's context interfaces that make a fixture's members complete, or the annual exception review.
```

### QX-003 — Offline transport disable via WebSocket override

```text
ID and title: QX-003 — offline transport disable via WebSocket override.
Rule, option, or threshold; installed tool versions: typescript/no-unsafe-type-assertion; oxlint 1.96.0, tsrs 7.1.0-beta.tsrs8, typescript 7.0.2.
Scope: files, authorized operations, origins, or bounded pattern: offline boundary regressions that must guarantee no network transport can leave the process; assigning undefined to globalThis.WebSocket forces Pi's native auto transport onto the stubbed fetch endpoint.
Directive selectors/inventory and optional duplication bounds: two oxlint-disable-next-line directives, both tagged QX-003 — scripts/session-name-boundary.ts:77 and scripts/write-prompt-boundary.ts:152. No other transport-disable cast exists.
Diagnostic and required contract: `globalThis.WebSocket = undefined as unknown as typeof WebSocket` is an intentionally invalid runtime state (the global read thereafter yields undefined), so the assertion is flagged unsafe. The boundary regressions require exactly this: with WebSockets unavailable, the native transport must fall back to the fake HTTP endpoint, and any code path that still constructs a WebSocket fails the run.
Best reasonable compliant alternative and demonstrated quality cost: there is no type-correct way to remove a declared global; alternatives (patching fetch only) leave the WebSocket transport live, which these regressions exist to rule out.
Eligibility ground: supported-contract harm — leaving WebSocket active breaks the offline-only test boundary.
Chosen adjustment and why its scope is appropriate: one directive per boundary script at the single assignment line, tagged QX-003, adjacent to the comment explaining the offline guarantee; nothing else on those lines is suppressed.
Structural comparison or unsafe-type evidence (where applicable): the assertion widens then narrows a deliberately poisoned global; the tests' fetch stub asserts every outbound request URL, proving the fallback path and the absence of WebSocket use.
Verification commands, relevant tests, and results: `npx oxlint --deny-warnings scripts/` exits 0; `npm run regression:session-name` and `npm run regression:write-prompt` exit 0 with all requests captured by the stub endpoint.
Retained protection, lost detection, and remaining assumptions: only the two named assignment lines are exempt from no-unsafe-type-assertion; all other rules still apply. Assumes the offline guarantee is still required — if a boundary regression ever permits real transport, the override and its directives go.
Review and revisit trigger: any new offline boundary script needing the transport disable, or Pi gaining a first-class offline switch that replaces the WebSocket override.
```

### QX-005 — Unawaited abort when closing a native dialog

```text
ID and title: QX-005 — unawaited abort when closing a native dialog.
Rule, option, or threshold; installed tool versions: typescript/no-floating-promises; oxlint 1.96.0, tsrs 7.1.0-beta.tsrs8, typescript 7.0.2.
Scope: files, authorized operations, origins, or bounded pattern: scripts/session-name-boundary.ts:736, a dialog-answer stub that closes the dialog by aborting its own signal.
Directive selectors/inventory and optional duplication bounds: exactly one oxlint-disable-next-line typescript/no-floating-promises, tagged QX-005.
Diagnostic and required contract: current.abort() returns a promise that the stub intentionally does not await. Awaiting it would deadlock: the abort resolves the dialog the awaiting code is inside, and the boundary regression drives the dialog through its real close path.
Best reasonable compliant alternative and demonstrated quality cost: `void current.abort()` trips no-floating-promises with `ignoreVoid: false`; awaiting deadlocks the dialog, and `.catch(() => {})` adds a no-op handler that misrepresents the deliberate fire-and-forget abort.
Eligibility ground: supported-contract harm — awaiting inside the dialog callback deadlocks dialog closure.
Chosen adjustment and why its scope is appropriate: one next-line directive naming the deadlock; nothing else suppressed.
Structural comparison or unsafe-type evidence (where applicable): the unawaited promise is the abort trigger itself; the subsequent `closed` promise (resolved by the abort listener) is awaited and carries the behavioral assertion.
Verification commands, relevant tests, and results: `npx oxlint --deny-warnings scripts/` exits 0; `npm run regression:session-name` exits 0 including the dialog-close scenario.
Retained protection, lost detection, and remaining assumptions: no-floating-promises still enforces every other promise in the repository. Assumes the dialog stub keeps the abort-to-close shape.
Review and revisit trigger: any new fire-and-forget abort in scripts/ or a Pi dialog API change that makes awaiting abort safe.
```
