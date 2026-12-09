---
description: Surface implicit invariants and hidden state machines, then formally prove them or find counterexamples
argument-hint: "[scope path or subsystem]"
---

Scope: ${1:-entire repository}

Find all implicit invariants and hidden state machines in scope, then formally prove them or produce concrete failing counterexamples.

1. **Discover:** scan the codebase to catalog implicit state machines (multi-flag booleans, status/lifecycle transitions, retry/reconnect loops, queues, caches, async/user flows) and implicit invariants (ordering, uniqueness, conservation, idempotency, cleanup, concurrency/re-entrancy assumptions). Rank by blast radius.
2. **Prove or break:** model the highest-risk subsystems and invariants using an appropriate verifier (such as TLA+/TLC, Kani, Z3, or an executable state-space/model-checking harness). Check both safety (impossible states, broken cross-field rules) and liveness (deadlocks, livelocks, stuck states, lost wakeups). For every violation, produce a minimal reproducible counterexample against the real code.
3. **Visualize:** render a statechart or transition diagram (Mermaid or ASCII) for each modeled critical flow showing states, triggers, guards, and any unreachable or broken transitions.
4. **Report:** when saving a report or note is requested or authorized, write the complete invariant catalog, minimal counterexamples, and flow diagrams there and return 3–6 terse ranked bullets in chat covering proven counterexamples/bugs, highest-leverage type/state-machine fixes, verification gaps, and the artifact path; on read-only audits without write authorization, make zero file/note writes and deliver those ranked invariants, minimal counterexamples, compact flow diagrams, and structural fixes directly in chat as terse plain bullets (no Markdown table dumps).
