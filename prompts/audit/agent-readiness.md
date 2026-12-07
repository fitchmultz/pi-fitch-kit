---
description: Mine commit pitfalls and past feedback to propose a data-backed, inverse-pyramid refactor plan
argument-hint: "[scope path]"
---

Scope: ${1:-entire repository}

Audit this repository for recurring pitfalls that trip up agents and propose a data-backed plan to rearchitect it so the easy path is the right path.

Rank every fix on the inverse trust pyramid — spend effort as high up the pyramid as possible:

1. **Codebase improvements:** stronger architecture, types, invariants, and boundaries that categorically eliminate the mistake.
2. **Static analysis & verification:** lint rules with actionable errors, tests, CI checks, and formal/property verification.
3. **Minimal prose:** comments, rules, `AGENTS.md`, or skills only for judgment calls that cannot be enforced mechanically.
4. **Human review:** last resort only.

Workflow:

1. **Confirm intent first:** restate the scope, goals, and available evidence sources in your own words and confirm before executing.
2. **Gather evidence:** mine past commits/reverts/hotfixes, PR review and chat feedback (where accessible), past session steering transcripts, and existing workaround comments or lint/type suppressions to identify recurring pitfall classes.
3. **Prototype open questions:** resolve architectural tradeoffs with small throwaway prototypes and real measurements rather than deferring open questions back to me.
4. **Propose the plan:** return a prioritized, data-backed rearchitecture plan broken into small independently verifiable PRs mapped to the pyramid tiers, and wait for approval on what to execute.
