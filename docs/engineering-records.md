# Engineering records

## Strict Oxlint and Oxfmt v6.0

The kit follows the [v6.0 release](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md). [Development](development.md) describes the gate and how to repeat the source comparison. Use the [current standard](https://fitchhub.com/standards/oxlint-oxfmt.md) when making changes.

- **Runtime:** Git-only Pi resources, loaded as TypeScript by official and Fitch Pi. The [package](../package.json) declares the Node 24 and 26 support range, npm version, host peers and public entry points. Keep Node declarations on the oldest supported major. Native Node scripts use NodeNext, explicit extensions, erasable syntax and type-only imports. There is no build or generated source prerequisite. The working-agreement template and prompts are Markdown, not standalone JS packages.
- **Ownership:** [Oxlint](../.oxlintrc.json) applies Appendix A to extensions, `scripts/validate.ts` and `scripts/run-gates.ts`. The test override covers regression, smoke and boundary scripts plus the live writer harness, stash subprocess and shared test harness. Node tests await registration directly or as a group. No safe-call exemptions. [Oxfmt](../.oxfmtrc.json) owns supported files with the kit's tab style and two-space JSON; npm owns the lockfile.
- **Compiler:** [The root project](../tsconfig.json) checks implementations, tests and scripts. With full library checking, official Pi 1.10.0's generated model declarations trigger TS1543 under NodeNext (JSON imports without attributes). [The declaration project](../tsconfig.declarations.json) checks the maintained `expr-eval-fork` declaration and its real calculator consumer with `skipLibCheck: false`. Both projects use the same strict compiler settings. `tsrs` supplies lint semantics, not the compiler gate.
- **Acceptance:** [Pi compatibility](../.github/workflows/pi-compatibility.yml) runs [the gate](../scripts/run-gates.ts) and package smoke via `npm run check:compat` on the two hosts. The runner collects independent failures, including process launch failures, and exits unsuccessfully if any gate failed. The smoke loads the package in an isolated agent directory. Paid writer evaluation is separate.

### Adoption evidence

At [faf0042](https://github.com/fitchmultz/pi-fitch-kit/commit/faf0042c51e7df1ec022afacf47fcb8713c52d7f), the locked tools were npm 12.2.3, TypeScript 7.1.2, Oxlint 1.98.0, tsrs 7.1.0-rc.5 and Oxfmt 0.83.0. The previous [compatibility run](https://github.com/fitchmultz/pi-fitch-kit/actions/runs/50161314825) qualified the starting revision.

- The `git ls-files` JS/TS inventory, `oxlint --type-aware --deny-warnings --debug=files .` and the root `tsc --listFilesOnly` project paths matched exactly: 84 production, 22 test or test-support and one declaration. No maintained JS, negative type tests or bulk suppression file. `--showConfig` confirmed strictness and unused checks in both programs. The second compiler list included `extensions/expr-eval-fork.d.ts`, `calculator-eval.ts` and its constants, decimal and statistics modules.
- `--print-config` and temporary probes through `npm run lint` verified the production-only predicate check, typed floating Promise reports for an imported harness gate in both profiles, `forEach` return and concise `void` rejection, unused directives and inactive ESLint disables. Removing the two directives below reproduced both unsafe assertions. No probes or stock-rule test suite ship.
- Local verification used a clean `npm ci --ignore-scripts`, both compiler checks, type-aware lint, formatting and targeted official-host regressions. These exercised writer route choice and cancellation, the real fast-mode provider over offline HTTP, footer redraws, native video and delegated fallback, pending-question dismissal, stash shortcuts and protected rename cancellation. The package smoke loaded all declared extensions.

## Quality exceptions

These exceptions apply only to `typescript/no-unsafe-type-assertion` at the indicated operation, with the tool versions above. Unused directives are errors. Recheck on SDK, tool or consumer changes.

### QX-002 — Invoking a registered command with a partial scenario

[`commandFor`](../scripts/test-harness.ts) looks up a real `RegisteredCommand` in Pi's map. Its one assertion is the context argument to `command.handler`. The handler requires an `ExtensionCommandContext`; the scenarios supply a branch reader and either a headless context or a notification UI, plus the capabilities under test. There is no assertion on the map, handler, registration API, footer or tool contexts.

For example, the [writer regression](../scripts/write-prompt-regression.ts) uses Pi's factory loader, records native runtime actions, and substitutes a registry that drives the typed stream arguments through controlled completions, cancellation and errors. Its journal intentionally includes only the branch entries for that scenario. A real command context cannot accept this fixture as its nominal `ModelRegistry` or its partial journal as a complete session manager. Implementing the entire host here would duplicate the independent [session and transport test](../scripts/write-prompt-boundary.ts). Other callers assert status and mode changes, rendered overlays, clipboard/editor content, saved drafts or image reuse.

The cast cannot prove that every property a command might start reading is present. In particular an omitted optional property may change a branch without throwing. Keep real session tests for host integration; use Pi's `createCommandContext()` directly where a bound session already supplies the contract. Remove this allowance when these scenarios can use that context or the registration API accepts the smaller surface.

### QX-007 — Configured stash shortcut IDs

[`resolveShortcut`](../extensions/stash.ts) accepts a nonblank configured string and passes it unchanged to Pi's `KeyId` API. `false` disables registration; other invalid types fail. This check does not establish membership in the literal union. Pi's public `parseKey` decodes terminal input, not binding IDs. A second parser or a fixed key list would duplicate Pi's matcher or reject supported names. An unknown string may never match. The [stash regression](../scripts/stash-copy-calc-regression.ts) loads custom and disabled bindings and passes the registered key to Pi's `matchesKey`. Remove the assertion if Pi exposes a binding-ID parser or accepts strings directly.

### QX-008 — Deferred `AssistantMessageEventStream` without loading `compat`

[`deferredAssistantStream`](../extensions/fast-mode-policy.ts) returns a `DeferredAssistantMessageEventStream` implementing the full public surface of `@earendil-works/pi-ai`'s `AssistantMessageEventStream` (`push`, `end`, `result`, `[Symbol.asyncIterator]`, FIFO queues, and monotonic `durationMs` timing), checked via `Pick<AssistantMessageEventStream, ...>`. At startup under Pi's Jiti loader, `@earendil-works/pi-ai` resolves to `pi-ai-extension-view.js` (which statically re-exports `@earendil-works/pi-ai/compat`), `@earendil-works/pi-ai/utils/event-stream` fails under that root alias, and `@earendil-works/pi-coding-agent` does not re-export `AssistantMessageEventStream` or `createAssistantMessageEventStream`. Because `AssistantMessageEventStream` declares `#private` and private class fields, returning the public implementation from `streamSimple` requires one `as unknown as AssistantMessageEventStream` assertion. Remove this class and exception once Pi exposes a Jiti-safe `createAssistantMessageEventStream` without loading `@earendil-works/pi-ai/compat`, or accepts the public structural stream surface on `streamSimple`.

### Retired during this upgrade

Node's `mock.property` disables and restores WebSocket in the offline writer and naming tests (QX-003). The naming dialog starts cancellation, returns on its abort signal and leaves the prompt driver to await the abort promise in `finally` (QX-005). This avoids waiting for an active dialog from inside that dialog.

## Stash locking

Stash uses the atomic lock directory protocol from standalone `pi-stash` 0.4.17. The multiprocess regression checks concurrent writers. The command regression verifies that pre-existing locks stay in place and the command reports manual recovery when retries run out.
