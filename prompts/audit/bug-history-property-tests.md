---
description: Mine past bug fixes and reverts to write generalized property and invariant tests
argument-hint: "[scope path or git range]"
---

Scope: ${1:-entire repository (full git history)}

Turn the bugs we have fixed in scope into generalized property-based or invariant tests so whole failure classes cannot recur.

1. **Mine bug history:** inspect git history (fix commits, reverts, hotfixes, and linked PRs/issues where available) and cluster real bugs by root-cause class (for example: round-trip loss, parser edge cases, state-transition races, idempotency/retry duplication, boundary errors, normalization mismatches).
2. **Define the general property:** for each high-leverage class, write the invariant or algebraic property that must always hold across generated inputs — not just the single regression input.
3. **Implement and verify:** add property tests using an appropriate property-testing library or deterministic generator for this codebase, with reproducible seeds and shrunk counterexamples. Verify each new test fails on at least one historical pre-fix commit and passes on `HEAD`.
4. **Report:** list the bug classes covered, historical commits mapped to each property test, pre-fix failure / `HEAD` pass proof, any live bugs uncovered on `HEAD`, and any classes better enforced with types or static checks.
