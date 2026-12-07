# Engineering records

Appendix B repository records for the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md).

## Adoption record

- **Repository and standard:** `fitchmultz/pi-fitch-kit`, adopting **v5.8** (`https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md`), verified in [PR #172](https://github.com/fitchmultz/pi-fitch-kit/pull/172) (`20b0f06b907398ad043be08848da3007808aecb2` and follow-up) across local gates and hosted official/Fitch Pi Node 24/26 compatibility lanes.
- **Runtimes and toolchain:** Node `>=24.22.3 <25 || >=26.13.1`, `npm@12.2.0`, `oxlint 1.96.0`, `tsrs 7.1.0-beta.tsrs8`, `oxfmt 0.81.0`, `typescript 7.0.2`.
- **Configurations, compiler projects, and profiles:** `.oxlintrc.json` (Appendix A v5.8 baseline plus test override `overrides[0]` for regression/smoke/boundary/live scripts and declaration override `overrides[1]` for `extensions/expr-eval-fork.d.ts`; production profile covers `extensions/**/*.ts` and non-test scripts including `scripts/stash-process-fixture.ts`), `tsconfig.json` (`noCheck: false`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`), `tsconfig.declarations.json` (`skipLibCheck: false` over `extensions/expr-eval-fork.d.ts` and `extensions/calculator-eval.ts`), and `.oxfmtrc.json` (`sortPackageJson: true`, tabs for TypeScript, 2 spaces for JSON).
- **Acceptance and formatting ownership:** `npm run check:compat` (`npm run check && npm run smoke`, where `check` runs `tsc --noEmit`, declaration check, `oxlint --deny-warnings .`, `oxfmt --check .`, and `node --test` suites). Oxfmt owns all maintained `.ts`, `.md`, `.json`, and `.yml` files except `package-lock.json` (npm); no generated source is committed.

## Active quality-exception records

### QX-002 — Partial Pi fixtures behind narrowing casts in regression scripts

- **Rule and scope:** `typescript/no-unsafe-type-assertion` (`oxlint 1.96.0`, `tsrs 7.1.0-beta.tsrs8`, `typescript 7.0.2`) at 6 fixture-boundary directives in offline regressions: `scripts/test-harness.ts:88` (module-scoped shared recorder), `scripts/clean-footer-regression.ts:327`, `scripts/image-budget-regression.ts:207`, `scripts/session-name-regression.ts:547` and `:624`, and `scripts/write-prompt-regression.ts:288`.
- **Contract and compliant alternative:** Offline regressions drive real kit entry points with minimal `ExtensionAPI` / `ExtensionCommandContext` / `ExtensionUIContext` stubs containing only the members exercised by each scenario. Implementing complete fake Pi runtimes would duplicate and drift from the host under test (`supported-contract harm`).
- **Safety evidence, retained protection, and revisit trigger:** Only `no-unsafe-type-assertion` is suppressed at those fixture casts while all other type-aware rules stay active; accessing an unstubbed member fails the regression at runtime (`npm run check` passes across all suites). Revisit when adding any new cast in `scripts/` or if Pi's context interfaces shrink to match a fixture.

### QX-003 — Offline transport disable via `WebSocket` override

- **Rule and scope:** `typescript/no-unsafe-type-assertion` at `scripts/session-name-boundary.ts:77` and `scripts/write-prompt-boundary.ts:152` on `globalThis.WebSocket = undefined as unknown as typeof WebSocket`.
- **Contract and compliant alternative:** Offline boundary regressions poison `globalThis.WebSocket` so Pi's auto transport must fall back to the local fake `fetch` endpoint and fail if any code path constructs a `WebSocket`; patching `fetch` alone leaves `WebSocket` live (`supported-contract harm`).
- **Safety evidence, retained protection, and revisit trigger:** Only those two next-line assignments are exempt while fake `fetch` assertions verify every outbound URL (`npm run regression:session-name`, `npm run regression:write-prompt`, `npm run check`). Revisit if a new offline boundary script needs transport poisoning or Pi adds a first-class offline transport switch.

### QX-005 — Unawaited abort when closing a native dialog

- **Rule and scope:** `typescript/no-floating-promises` at `scripts/session-name-boundary.ts:736` on `current.abort()` inside the dialog-answer stub.
- **Contract and compliant alternative:** `current.abort()` resolves the dialog that the callback is executing inside, so `await current.abort()` deadlocks, `void current.abort()` still trips `ignoreVoid: false`, and `.catch(() => {})` misrepresents an intentional synchronous close trigger (`supported-contract harm`).
- **Safety evidence, retained protection, and revisit trigger:** The subsequent `closed` promise resolved by the abort listener is awaited and asserted (`npm run regression:session-name`, `npm run check`), and `no-floating-promises` remains active everywhere else. Revisit if Pi's dialog close API makes awaiting `abort()` non-reentrant.

### QX-007 — Configured stash shortcut IDs

- **Rule and scope:** `typescript/no-unsafe-type-assertion` at `extensions/stash.ts:61` on `return value as KeyId` inside `resolveShortcut`.
- **Contract and compliant alternative:** User config accepts arbitrary Pi shortcut strings (or `false` to disable), while Pi TUI's keybinding-ID parser used by `matchesKey` is private (`parseKey` parses terminal input, not keybinding IDs); restricting to a static `Key` subset or reimplementing Pi's parser would reject valid bindings or drift (`supported-contract harm`).
- **Safety evidence, retained protection, and revisit trigger:** `resolveShortcut` validates non-blank strings and rejects non-string/non-`false` config inputs before forwarding to Pi's runtime matcher, which safely ignores unrecognized bindings (`npm run check`, `npm run smoke`). Revisit if Pi exposes a public keybinding-ID validator or stash shortcut configuration changes.
