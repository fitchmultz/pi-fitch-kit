# Engineering records

## Standards adoption

[`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) pins Agentic Engineering Baseline v1.9 and Strict Oxlint and Oxfmt v6.5. Narrow lint exceptions carry their rationale inline. See [development and validation](development.md) for the checks.

### Host declarations

Only the two host projects set `skipLibCheck: true`. On SDK or Node type updates, run `tsc --noEmit --skipLibCheck false -p tsconfig.json` and repeat with `-p roam/tsconfig.json` after installing both dependency sets. Remove the setting independently as each host clears. The published Pi 1.12.0 projects currently fail on:

- `tsconfig.json`: Node has no DOM. `@google/genai/dist/node/node.d.ts` uses `RequestInfo` (TS2552) and `HeadersInit` (TS2304). `@earendil-works/pi-coding-agent/dist/core/tools/find.d.ts` references `path.PlatformPath`, removed from Node 26 types (TS2694).
- `roam/tsconfig.json`: `@earendil-works/pi-env/dist/remote-env.d.ts` imports the same removed `PlatformPath` (TS2305). With exact optional properties, `chord/dist/contracts/evolve.d.ts` fails `MembersShape` constraints, and `pi-roam/dist/src/app.d.ts` and `things/jobs.d.ts` produce optional fields admitting `undefined` where `Principal` and `JsonObject` require JSON values (TS2344).

CI checks every handwritten and generated declaration under `tsconfig.declarations.json` with library checking enabled. The Roam plugin has no declarations of its own and shares `extensions/expr-eval-fork.d.ts`. Durable and the external packed consumers also compile with library checking enabled.

The two development installs override vulnerable exact dependency pins in the official SDKs: `minimatch` under `pi-coding-agent` and `ws` under `pi-roam`. Retire each override on an SDK update once the corresponding `npm audit --audit-level=moderate` and host checks pass without it.

## Package and build boundaries

- The kit is a Git-only Pi package. Git installs run `prepare`, which uses esbuild to bundle extensions and the `./durable` and `./tts` entrypoints under untracked `dist/` and copies the writer skill. `extensions/setup-models.ts` ships as raw TypeScript at its original path so existing Pi package filters keep working.
- Commit public declarations under `types/` alongside API changes. The [export smoke test](../tests/export-types-smoke.test.ts) checks them against fresh declarations and compiles consumers of the packed tarball, exercising the shipped package exports and files.
- Roam has a separate install with its own lockfile. The root project checks its SDK-free modules without requiring the Roam SDK. [`.oxlintrc.roam.jsonc`](../.oxlintrc.roam.jsonc) checks the complete plugin against the nested SDK once installed.
- [`durable/tsconfig.json`](../durable/tsconfig.json) checks the Durable worker against its Web APIs without Node ambient types. The build bundles its runtime dependencies so consumers do not need Node or the Pi SDK.

## Stash locking

An atomic `mkdir` of the adjacent lock directory grants exclusive ownership of the read, modify, and write cycle. Stash replaces the data file atomically and releases the lock when the operation finishes. It never reclaims a lock by age: another Pi process may be paused. When retries run out, leave the lock intact and report how to recover after closing all Pi processes that share the agent directory.

## Fast-mode state watching

The four fast-mode and Google tier JSON files stay in the agent directory. Existing sessions and external writers use the same files without migration or placeholders.

On macOS, [the state watcher](../extensions/state-watcher.ts) uses Node's [kqueue file watches](https://nodejs.org/api/fs.html#fswatchfilename-options-listener) instead of subscribing to the agent tree with FSEvents. It skips non-regular targets before opening a watch and closes the handle if the post-open check finds that the target changed. A check after kqueue arms catches saves that landed between the initial stat and registration.

One unref'd 500 ms timer checks the agent directory's device and inode, following symlinks. It rechecks all four file paths if the parent disappears or changes identity; otherwise it checks only unwatched or symlinked state files. Ordinary sibling writes don't trigger a refresh or poll healthy regular files. Headless sessions start no watcher. Rebinding and shutdown clear the timer, pending arm checks, and file handles. Other platforms keep the existing non-recursive directory watch.

## Shared settings writes

TTS patches and shared Fast-mode changes use an in-process per-path FIFO queue paired with [SQLite's `BEGIN IMMEDIATE`](https://sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions) on an adjacent `.lock` file to take an OS write lock before reading or writing settings. The kit loads Node's built-in SQLite only on writes, waits asynchronously when another writer holds the lock, and honors `AbortSignal` cancellation on shutdown or same-key supersession without applying stale updates. Readers still see either the old JSON or the complete replacement. Closing the connection or terminating the process releases the lock. Keep the empty lock files in place while Pi is running so every writer locks the same inode. Google tier commands replace a single value and don't need a read-modify-write lock.
