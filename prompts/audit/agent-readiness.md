---
description: Mine commit pitfalls and past feedback to propose a data-backed, inverse-pyramid refactor plan
argument-hint: "[scope path]"
---

Scope: ${1:-entire repository}

Audit this repository for recurring pitfalls that trip up agents and design a data-backed rearchitecture so the easy path is the right path.

Rank every fix on the inverse trust pyramid — spend effort as high up the pyramid as possible:

1. **Codebase improvements:** stronger architecture, types, invariants, and boundaries that categorically eliminate the mistake.
2. **Static analysis & verification:** lint rules with actionable errors, tests, CI checks, and formal/property verification.
3. **Minimal prose:** comments, rules, `AGENTS.md`, or skills only for judgment calls that cannot be enforced mechanically.
4. **Human review:** last resort only.

Workflow:

1. **Gather evidence directly (no restate-and-confirm preamble):** mine past commits/reverts/hotfixes, PR review and chat feedback (where accessible), session steering transcripts, and workaround comments or lint/type suppressions to identify recurring pitfall classes.
2. **Prototype open questions:** resolve architectural tradeoffs with small throwaway prototypes and real measurements rather than deferring open questions back to the user.
3. **Deliver:** when implementation or a saved report/note was requested or authorized, write the full prioritized multi-PR plan and evidence map to a repo doc or durable note and return 3–6 terse ranked bullets in chat (beginning implementation of the top reversible item immediately when changes were requested). For read-only audits without write authorization, make zero file/note writes and deliver the complete prioritized plan directly in chat as compact numbered plain bullets (no Markdown table walls).
