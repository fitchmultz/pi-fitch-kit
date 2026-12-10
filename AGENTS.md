# AGENTS.md

## Project shape and source of truth

- `pi-fitch-kit` ships harness-coupled session extensions/prompts/themes and publishes the public Pi setup Mitch runs (`setup-manifest.json`, `examples/settings.json`, `prompts/fitch-setup.md`, `templates/working-agreement.md`, `README.md`, and `docs/pi-setup.md`).
- The manifest, settings example, `README.md` package table, and `docs/pi-setup.md` mirror Mitch's live public setup in private `fitchmultz/dotfiles` (`.chezmoitemplates/pi/settings.json` and `.chezmoitemplates/pi/models.json`). Update all four together when that public setup changes, and list only public packages and providers.
- Keep this package a leaf composition layer: independent extensions and skill packages must not depend on it. `pi-subagents` owns delegation (do not add agent profiles, routing tables, or sync code here), and other packages own their tool names, floors, and skill lists—link to them without pinning install sources.
- State the fast-mode and Ultrafast contract once in [`docs/reference.md#fast-modes`](docs/reference.md#fast-modes); link to it elsewhere.

## Host and extension invariants

- Apple Silicon macOS and Linux are actively tested, as is native Android/Termux. Windows (`win32`) support is best-effort and is not tested in CI. If you encounter a Windows issue, please file an issue or open a PR.
- Use the [supported Pi floor](docs/reference.md#requirements). Qualify latest stable official Pi and current Fitch Pi separately using public APIs on both hosts; a matching version string does not identify the fork build, and no shims or dropped APIs are restored for older hosts. Do not reintroduce a kit `/restart` command.
- Keep bundled extensions listed individually in `package.json#pi.extensions` and `setup-manifest.json#kitResources.extensions` so `-extensions/...` package filters stay individually toggleable. `/fitch-setup` removes retired standalones; bundled extensions do not probe for them at runtime.
- **Guards (`backtick-guard.ts`, `tmux-guard.ts`):** Parse commands with `sh-syntax` (never naïve string scans that reject quoted heredocs), inspect script/subprocess wrappers in `tmux-guard`, require explicit non-default `-L <name>` or `-S <path>` sockets (never `TMUX_TMPDIR` alone) for server/all-session kills, and put remediation guidance in refusal messages rather than system prompts.
- **Image guard (`anthropic-image-guard.ts`):** Scope strictly to Claude models on `anthropic-messages`; defer 2000×2000 context resizing only when `model.inputLimits.images` declares request-wide `maxDimension` or `maxBase64Bytes` while keeping the 32 MB request ceiling.
- **Footer (`clean-footer.ts`):** Keep cumulative token, cache, and cost counters out; wrap whole status items without truncation and keep unchanged redraws free of history rescans.
- **Fast modes (`fast-mode.ts`, `google-tier.ts`):** Follow [`docs/reference.md#fast-modes`](docs/reference.md#fast-modes). Never opt in on install; suppress shared OpenAI, Anthropic, xAI, and Google tiers in headless delegated children (`!ctx.hasUI && PI_INTERCOM_PARENT_SESSION_ID`) unless overridden by `/ultrafast ... --session`; keep Google/OpenAI/xAI on payload hooks without provider overrides, and keep Anthropic's `anthropic-messages` override atomic (never send `speed` without the beta header).
- **Session naming (`session-name.ts`):** Keep name metadata inert at run/turn boundaries (preserving prompt-prefix cache stability) and require user confirmation before removing `coordinator` or numbered subagent identifiers.
- **Video (`watch-video.ts`):** Expose `watch_video` directly across routes and Codemode; attach clips in-context via `before_provider_request` on verified video routes without persisting video bytes to `.jsonl`, delegate to a configured video-capable route (`google/gemini-4-hydrogen` preferred, `medium` reasoning by default, honoring `/google-tier` outside headless delegated children) when native video is unavailable or `model` is specified, support Gemini static/agentic video options (`start`, `end`, `fps`, `resolution`, `layers`, `processing`), and stream oversized direct-Google clips up to 2 GB via the Gemini Files API with session URI caching and shutdown cleanup.
- **Writer commands (`write-prompt.ts`):** Keep `/draft`, `/ambitious`, `/unreasonable`, `/ste`, and `/side-question` off the main transcript with toolless native streaming and isolated draft entry types; `/unreasonable` and `/ste` never widen scope or authority, and `/side-question` never sends to the session.

## Verification

- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) (local adoption and active `QX-*` exception records: [`docs/engineering-records.md`](docs/engineering-records.md)). Default local gate: `npm run check:compat` (runs `npm run check` — `typecheck`, `declarations`, `oxlint`, `oxfmt`, and all regression/boundary/validator tests — plus `npm run smoke`). `scripts/validate.ts` checks structural data agreement, never prose wording.
- Start a fresh Pi process before live runtime verification after changing extension code or dependencies (`/reload` only refreshes settings and non-code resources).
- Offline HTTP fixtures own writer transport/isolation; `npm run check:ambitious:live` (see [`docs/development.md`](docs/development.md)) is opt-in real-model quality verification.
