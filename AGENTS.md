# pi-fitch-kit

## Overview

Git-only package for official Pi and Fitch Pi ≥1.9.0. Pi loads the session extensions, prompts, and theme; the optional setup composes independent packages.

- Apple Silicon macOS and Linux are actively tested, as is native Android/Termux. Windows (`win32`) support is best-effort and is not tested in CI. If you encounter a Windows issue, please file an issue or open a PR.

## Architecture and code map

- `package.json#pi` lists each entry. Under `extensions/`, start with `ask-question.ts` → `ask-question/pending.ts`, `stash.ts` → `stash-state.ts`, and `write-prompt.ts` → `write-prompt-history.ts` for interaction and saved state.
- Provider hooks: `extensions/fast-mode.ts` and `extensions/google-tier.ts`.
- `prompts/fitch-setup.md` reads `setup-manifest.json`, checks routes via `extensions/setup-models.ts`, and previews changes against `examples/settings.json`. `scripts/validate.ts` checks agreement.

## Documentation map

- Human: [README.md](README.md) for installation and first use. `docs/pi-setup.md` explains the workflow; `docs/reference.md` owns commands and settings.
- Agent (runtime): `prompts/fitch-setup.md`, `prompts/audit/*.md`, `templates/working-agreement.md`. `extensions/skills/xqc/SKILL.md` is internal writer input, not a registered skill.
- Agent (contributor/explorer): `docs/development.md` for gates; `docs/engineering-records.md` for quality decisions.

## Invariants and gotchas

- For the public `/fitch-setup` starter, [setup-manifest.json](setup-manifest.json) defines the packages and model context windows, and [examples/settings.json](examples/settings.json) defines the settings. List only public packages and providers. In `README.md` and `docs/pi-setup.md`, link to those files instead of mirroring private dotfiles.
- Keep this package a leaf composition layer: independent extensions and skill packages must not depend on it. `pi-subagents` owns delegation (do not add agent profiles, routing tables, or sync code here), and other packages own their tool names, floors, and skill lists—link to them without pinning install sources.
- State the fast-mode and Ultrafast contract once in [`docs/reference.md#fast-modes`](docs/reference.md#fast-modes); link to it elsewhere.

- Use the [supported Pi floor](docs/reference.md#requirements). Qualify latest stable official Pi and current Fitch Pi separately using public APIs on both hosts; a matching version string does not identify the fork build, and no shims or dropped APIs are restored for older hosts. Do not reintroduce a kit `/restart` command.
- Keep bundled extensions listed individually in `package.json#pi.extensions` and `setup-manifest.json#kitResources.extensions` so `-extensions/...` package filters stay individually toggleable. `/fitch-setup` removes retired standalones; bundled extensions do not probe for them at runtime.
- **Guards (`backtick-guard.ts`, `tmux-guard.ts`):** Parse commands with `unbash` (never naïve string scans that reject quoted heredocs), inspect script/subprocess wrappers in `tmux-guard`, require explicit non-default `-L <name>` or `-S <path>` sockets (never `TMUX_TMPDIR` alone) for server/all-session kills, and put remediation guidance in refusal messages rather than system prompts.
- **Image guard (`anthropic-image-guard.ts`):** Scope strictly to Claude models on `anthropic-messages`; defer 2000×2000 context resizing only when `model.inputLimits.images` declares request-wide `maxDimension` or `maxBase64Bytes` while keeping the 32 MB request ceiling.
- **Footer (`clean-footer.ts`):** Keep cumulative token, cache, and cost counters out; wrap whole status items without truncation and keep unchanged redraws free of history rescans.
- **Fast modes (`fast-mode.ts`, `google-tier.ts`):** Follow [`docs/reference.md#fast-modes`](docs/reference.md#fast-modes) for delegated-child suppression (including the same-model inherited-`cacheSessionId` Anthropic Fast exception and `/ultrafast ... --session` overrides). Never opt in on install; keep Google/OpenAI/xAI on payload hooks without provider overrides, and keep Anthropic's `anthropic-messages` override atomic (never send `speed` without the beta header).
- **Session naming (`session-name.ts`):** Keep name metadata inert at run/turn boundaries (preserving prompt-prefix cache stability) and require user confirmation before removing `coordinator` or numbered subagent identifiers.
- **Writer commands (`write-prompt.ts`):** Keep `/draft`, `/ambitious`, `/unreasonable`, `/ste`, `/reframe`, `/xqc`, and `/side-question` off the main transcript with toolless native streaming and isolated draft entry types. `/unreasonable`, `/ste`, and `/reframe` never widen scope or authority. `/reframe` recasts the ask in the field's working language without changing who acts or what the user is asking. Keep it single-pass on the active session model and thinking level, bypassing writer defaults and `write-prompt.json`. `/side-question` never sends to the session.

## Verification

- Docs: `npm run format:check`.
- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md) and [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) (local adoption and active `QX-*` exception records: [`docs/engineering-records.md`](docs/engineering-records.md)). Default local gate: `npm run check:compat` (runs `npm run check` — `typecheck`, `declarations`, `oxlint`, `oxfmt`, and all regression/boundary/validator tests — plus `npm run smoke`). `scripts/validate.ts` checks structural data agreement, never prose wording.
- When adding scripts, extensions or fixtures, check [source coverage](docs/development.md#source-coverage) and the actual test runner list. Prefer Pi's factory loader and native runner contexts; keep any unavoidable exception on the single operation it covers.
- Start a fresh Pi process before live runtime verification after changing extension code or dependencies. A fresh process also resets cached dependencies and provider registrations.
- Offline HTTP fixtures own writer transport/isolation; `npm run check:ambitious:live` (see [`docs/development.md`](docs/development.md)) is opt-in real-model quality verification.
