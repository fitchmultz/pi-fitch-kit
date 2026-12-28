---
description: Audit agent-facing prose, replace enforceable rules with code/checks, and run a blinded A/B/C ablation
argument-hint: "[scope path]"
---

Scope: ${1:-entire repository}

Audit all unstructured agent-facing text in scope (`AGENTS.md`, `CLAUDE.md`, local skills, repo rules, architecture/spec markdown docs) and replace as much of it as possible with executable code, types, lints, and tests. Then prove empirically what text actually earns its context window.

1. **Inventory:** list every doc, rule, and skill file, its byte size, and classify each claim into:
   - Restates code or types (delete)
   - Mechanically enforceable (convert into a linter, compiler check, typed API, or test, then delete the prose)
   - Irreducible judgment call (candidate to keep, only if concise)

2. **Prune and enforce:** move enforceable rules into CI/lints/tests first, delete the dead prose, and shrink root instructions to only what automated checks cannot catch.

3. **Run a blinded ablation eval before keeping any remaining instructions/skills:**
   - Pick 1 to 2 representative real tasks from this repo with an objective rubric and stress tests.
   - Pre-register a prune rule before running (for example: drop the larger text set unless its median beats the smaller set by at least 2 points).
   - Run 3 fresh isolated replicates per condition on clean commits that differ **only** in the text under test:
     - **A:** full current instructions/skills (all root instructions, skills, and referenced docs)
     - **B:** domain-only instructions (root instructions plus only the skills and docs directly relevant to the selected task's domain; drop unrelated skills and docs)
     - **C:** minimal root instructions only (0 skills/extra docs)
   - Audit transcripts for leaks (verify which files were actually opened vs. just sitting in the system prompt).
   - Grade blinded diffs and built artifacts only (strip branch names, SHAs, and notes) using a separate judge model plus automated probe tests.

4. **Report and prune:** report the scorecard, which docs/skills were never opened, where extra text hurt or helped, and delete everything that fails the pre-registered prune rule. Turn any recurring failure modes into tests or lints, not new prose.
