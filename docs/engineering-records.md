# Engineering records

## Standards adoption

[`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) pins Agentic Engineering Baseline v1.8 and Strict Oxlint and Oxfmt v6.4 and records the active standing waivers. Narrow lint exceptions carry their rationale inline. See [development and validation](development.md) for the checks.

## Package and build boundaries

- The kit is a Git-only Pi package. Git installs run `prepare`, which uses esbuild to bundle extensions and the `./durable` and `./tts` entrypoints under untracked `dist/` and copies the writer skill. `extensions/setup-models.ts` ships as raw TypeScript at its original path so existing Pi package filters keep working.
- Commit public declarations under `types/` alongside API changes. The [export smoke test](../tests/export-types-smoke.test.ts) checks them against fresh declarations and compiles consumers of the packed tarball, exercising the shipped package exports and files.
- Roam has a separate install with its own lockfile. The root project checks its SDK-free modules without requiring the Roam SDK. [`.oxlintrc.roam.jsonc`](../.oxlintrc.roam.jsonc) checks the complete plugin against the nested SDK once installed.
- [`durable/tsconfig.json`](../durable/tsconfig.json) checks the Durable worker against its Web APIs without Node ambient types. The build bundles its runtime dependencies so consumers do not need Node or the Pi SDK.

## Stash locking

An atomic `mkdir` of the adjacent lock directory grants exclusive ownership of the read, modify, and write cycle. Stash replaces the data file atomically and releases the lock when the operation finishes. It never reclaims a lock by age: another Pi process may be paused. When retries run out, leave the lock intact and report how to recover after closing all Pi processes that share the agent directory.
