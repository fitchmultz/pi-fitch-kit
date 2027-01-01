# Changelog

## Unreleased

- `/ambitious` adds positive conviction and, where there’s room for judgment, a concrete invitation to try a bolder approach. It keeps the ask and its limits intact, leaves methods open, and keeps questions as questions. Use `/unreasonable` to raise the standard of execution and proof.

- `/reframe` recasts an ask in concise specialist terms without inventing facts. New `/reframe-ambitious` combines that precision with the full `/ambitious` treatment in one pass. Both use the active model and thinking level, bypass writer overrides, and preview, copy, and send the rewrite with a fixed disclosure and the verbatim original. Reopening an older `/reframe` draft applies the same format without a model call.

- Pending voice, speed, and Fast mode commands stop when their session closes. Overlapping `/tts` commands keep the latest choice for each setting, including in PocketMux.

- Pi sessions no longer overwrite each other's voice and speed changes or lose concurrent Fast and Ultrafast toggles.

- Cancelling `/tts` stops it from trying more speech routes. `/copy-message` now recovers when a clipboard reader ignores its timeout.

- Roam now applies service tiers and records Gemini cache usage by native provider name. New settings enable Claude image resizing, the local date in prompts, and Gemini cache telemetry by default. Existing settings are unchanged. Configure the automatically created **Fitch Kit settings** in `pi.json`. The calculator runs through code mode, and only the main conversation can ask questions or rename the session.

- The compact footer shows `directory@branch` and the latest cache hit rate on its first line when they fit. `calculator` now loads on demand through `tool_search` and remains available in `codemode`.

- `/copy-message` now shows, numbers, and copies only user and assistant messages by default. Use `--all`, press `Alt+A`, or click the picker title pill to include tools, summaries, and other messages.

- `/copy-message`, `/tts`, and writer commands skip assistant replies that contain only whitespace, invisible characters, or terminal formatting.

- `/tts` and `Ctrl+Shift+A` read completed assistant replies aloud at 1.25x by default. Playback follows the active PocketMux client in tmux. Voice and speed pickers and optional auto-readout are available on the host and in PocketMux.

- **Breaking:** The kit now loads prebuilt JavaScript. To keep extensions disabled after upgrading, change each kit exclusion from `-extensions/<name>.ts` to `-dist/extensions/<name>.js` in your settings. Keep `-extensions/setup-models.ts` unchanged.

- Fixed first-use failures in `/copy-message`, `/copy-user`, the keyboard question form, and Claude image resizing when official Pi supplies the kit’s dependencies.

- Record local cache telemetry for `gemini-helium` just as for its `gemini-4-helium` alias.

- The kit no longer provides `watch_video`. Video support now comes from Fitch Pi.

- Agents and subagents get the local date automatically, including when a task crosses midnight, without changing the cached prompt prefix. (PIF-402)

- Keep answers to questions asked through Codemode in the session journal, including replies sent later with `/answer`. (PIF-401)

- Pi can dismiss a pending question when it finds the answer itself, so you don’t have to cancel it. (PFK-242)

- Keep working while a decision is pending. Press F8 or use `/answer` to reply, even after a restart. Manual steps still wait for you to confirm what happened. (PFK-239)

- Fitch Pi restarts keep the latest shared Fast or Ultrafast setting. A conflict between `--fast` and `--ultrafast` no longer blocks messages on other providers or in other sessions. (PIF-362)

- Preserve the selected Claude effort when Pi hides thinking, with or without Fast mode. (PFK-237)

- Show `• persistent` instead of the thinking level while Persistent mode is active on reasoning models. (PFK-232)

- Send the session name only once when Pi automatically compacts the conversation before a new prompt. (PIF-358)

- Remove paths and branches from the compact footer. Narrow panes prioritize the model, thinking level, context usage, and active statuses over the session name and provider. (PFK-231)

- Add `/xqc <text>` to review a high-energy voice prompt before sending it. The default keeps the profanity and cheers the agent on. Each draft and tweak uses two writer calls: one to extract intent and one to build a fresh take from those notes.

- Keep Anthropic Fast on cache-sharing forks of unsaved sessions, but skip it after a model fallback and on provider summary requests. (PSA-246)

- Question dialogs show `option` instead of `alt` on macOS.

- Verify user-wide model routes before offering them at setup. Count usage reported for failed and cancelled writer calls.
- Require Pi 1.9.0 or later. Bundled extensions no longer skip registration for retired standalones; `/fitch-setup` removes those packages (PEA-243).

- Remove the 1,800-character limit and shortening retry loop on `/ambitious` so all rewrite commands use native provider limits with no kit-specific size cap.
- Add local Gemini 4 cache telemetry that distinguishes continuation replays and missing cached-token fields without changing requests or growing session journals.
- Add four standalone audit prompt templates under `prompts/audit/`: `/agent-readiness`, `/agent-text-ablation`, `/bug-history-property-tests`, and `/implicit-invariants`.
- Fold reply styling, `ask_question`, `/grill-me`, and `/ctx` into the kit (`PFK-220`). `/ctx` reports when a terminal UI is required, and `ask_question` ignores single-question fields when it receives a question list. Setup removes the standalone `pi-change-working-dir` only when the host provides the enabled built-in replacement.
- Fold `stash`, `copy-message`, and `calculator` into `pi-fitch-kit` as individually toggleable extensions (`PFK-220`). Stash follows the active execution directory and serializes writes with the same atomic lock directory (`mkdir`/`rmdir`) as standalone `pi-stash` 0.4.17. It retries a busy lock 50 times at 20 ms intervals and never reclaims it by age. Its picker supports the mouse wheel and clicks (`PST-203`, `PIF-328`). Copy-message uses the active context for `latest`, `last`, and `newest`, defers images when reading the stored branch, keeps the picker window stable on mouse click, and drops Windows and WSL clipboard support (`PCM-202`, `PIF-328`). Calculator adds 40-digit decimal math and exact sparse statistics. It uses a minimal parser-table module augmentation in `extensions/expr-eval-fork.d.ts`.
- Defer Claude screenshot resizing in `anthropic-image-guard` when the host model declares request-wide `inputLimits.images.maxDimension` or `maxBase64Bytes`, letting Fitch Pi's native 8000 px / 10 MiB image budgeter handle Claude captures without double-downscaling to 2000 px while keeping the guard active on official Pi's `maxPerRequest`/`resize`-only catalog entries. (PFK-218)
- Suppress shared Anthropic fast mode, Google request tiers, and xAI priority in headless delegated child sessions (`!ctx.hasUI && PI_INTERCOM_PARENT_SESSION_ID`), matching OpenAI fast mode; skip `name_session` activation and null-name prompts in unnamed headless fresh subagents while keeping forked tool declarations cache-stable; follow the active virtual execution directory and git branch in `clean-footer` while removing the retired `verbosity` reader and preserving legacy same-session `clean-footer-checkpoint` recovery; use `gh-personal` / `gh-work` in `/github-open-issues-prs`; and pass `{ images: "defer" }` when building `write-prompt` session prefixes so historical and text-only runs do not hydrate multi-gigabyte image journals. (PFK-219, PIF-328)
- Refuse shell calls (directly, from `codemode`, or through `background_command`) that run unisolated `tmux kill-server`, `tmux kill-session -a`, `pkill tmux`, or `killall tmux`—including inside `sh -c`, `eval`, `trap`, inline scripts, heredocs, and local script files passed to `bun`/`node`/`python`. Explicit non-default `-L <name>` or `-S <path>` sockets and targeted single-session kills continue to run; `TMUX_TMPDIR` alone is no longer treated as isolation. See the [tmux guard reference](docs/reference.md#tmux-guard).
- Hide the Google service-tier footer status when Standard is active, and shorten the Flex and Priority footer labels to `Google flex` and `Google priority`.
- Scroll long prompt drafts with the mouse wheel in fullscreen Pi. Use the wheel over the action list to move the selection, or click an action to choose it.
- Require Pi 1.8.0 or later, and record sidecar model usage for `/draft`, `/ambitious`, `/unreasonable`, `/ste`, and `/side-question` on the active session through `pi.appendUsage()`.
- Suggest arguments for `/anthropic-fast`, `/codex-fast`, `/fast`, `/xai-fast`, `/ultrafast`, and `/google-tier` using Pi's fuzzy matching.

- Strip `thinking` blocks and text signatures when `write-prompt` flattens assistant history so off-transcript writer calls do not replay invalid reasoning signatures. (PFK-208)

- Add `/ste <text>` to `write-prompt`: an off-transcript prompt rewrite into ASD-STE100 Issue 9 Simplified Technical English that preserves intent, explicit constraints, settled session context, and verbatim code, paths, flags, and identifiers while applying STE vocabulary, multi-word noun, verb/voice, sentence/paragraph length, list, punctuation, and clarity rules. It shares the writer dialog, model configuration, Tweak (retaining STE rules), busy steering, and recovery path with isolated `fitch-kit.ste` saved drafts and no kit-specific total character cap. (PFK-207)

- Raise the Pi floor to 1.6.0 in the manifest, setup validation, documentation, and development cohort, and tighten the `openai-codex-responses` `max_output_tokens` writer boundary check now that Pi 1.6.0 sends `max_output_tokens` natively. (PEA-222)

- Clarify `name_session` guidance so sessions keep their name across subtasks, follow-up issues, phases, or detours within the same workstream and rename when pivoting to a clearly different primary project or goal, while preserving `coordinator` and numbered subagent identifiers and keeping the current name when unsure. (PFK-206)

- Keep shared OpenAI Fast and Ultrafast out of delegated children. After a tier rejection or a reported Standard retry, pause that tier for the same provider and model on the active branch. Pauses survive reload and resume; they never fall back to another paid tier. (PFK-205)

- Request Ultrafast for GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra, and GPT-6.1 Sol on native `openai` and `chatgpt-rotate` routes. Direct `openai-codex` no longer requests Ultrafast; regular Fast is unchanged. `/ultrafast status` distinguishes the requested mode from the tier OpenAI last reported for the selected route. (PFK-204)

- Show Ultrafast in the footer only when it is enabled on a compatible model and route. Switching models keeps the saved preference. (PFK-203)

- Move the setup's ChatGPT subscription routes to GPT-6.2. `modelContextWindows` and the settings example list `openai-codex/gpt-6.2-astra` and `openai-codex/gpt-6.2-sol` in place of `openai-codex/gpt-6-astra` and `openai-codex/gpt-6.1-sol`, at 400,000 tokens, and the example's default model is `openai-codex/gpt-6.2-astra`. Official Pi 1.5.2 lists the two models for `openai-codex` after a catalog refresh. The Cloudflare AI Gateway routes stay on `gpt-6-astra` and `gpt-6.1-sol`, the newest Astra and Sol models in the official gateway catalog.
- Accept exact `gpt-6.2-astra` and `gpt-6.2-sol` for OpenAI Ultrafast on the same native routes as `gpt-6-astra`, and send the tier only when the serialized model is the selected model. Notices state each model's price and Codex plan access: GPT-6.2 Astra and GPT-6.2 Sol are 3× standard API and credit prices through 28 February 2027 and 6× afterwards, with 6× Codex included usage (Pro $200 for GPT-6.2 Sol; Pro $500 or eligible Enterprise/Edu for both). See the [fast-mode reference](docs/reference.md#fast-modes).
- Refuse a `bash` call whose command contains a backtick command substitution, before the shell starts. A model often puts prose in a double-quoted shell argument, such as a pull request body. A Markdown code span such as `` `env` `` then runs as a command and its output replaces the span, which can publish private data. The guard also checks calls from codemode scripts and Fitch Pi's `background_command`. Commands with literal backticks in single quotes or quoted heredocs remain allowed unless passed to a nested shell, and the refusal tells the model to write `$(...)` for a real substitution. See the [backtick guard reference](docs/reference.md#backtick-guard). The guard reads commands with `unbash`.
- Raise the Pi floor to 1.5.2 in the manifest, setup validation, and development cohort, and use native `@earendil-works/pi-tui` `styleText`/`indexedColor`, `crypto.hash`, `Promise.withResolvers`, and `timers/promises`.
- Add `/google-tier standard|flex|priority` to the fast-mode controls, with read-only blank/status commands, shared saved policy, and a requested-tier footer. It uses Google's native SDK payload through the existing Google route, including Cloudflare AI Gateway, without changing other providers or enabling a tier on install. Keep Flex's slower, best-effort behavior and Google's Priority downgrade visible; native Pi owns cost estimates from the returned tier.

- **Breaking:** remove the paged reader: the `reader_present` tool, the `/reader` command, and `extensions/paged-reader.ts`. Reader documents and notes that earlier versions saved in a session stay in its file as inert entries. Remove a `-extensions/paged-reader.ts` filter from the kit entry in your settings.
- **Breaking:** bring the setup up to date with the stack it describes. The manifest (schema 9) lists the public packages in daily use, all from Git: it adds `pi-posthorse`, moves `macuse` to `optionalPackages`, and drops `pi-todo-list`, `pi-tool-duration`, `pi-verbosity-control`, `ponytail`, and the archived `pi-edit-session-in-place`. Packages already installed stay installed; setup no longer installs or checks the dropped ones.
- Replace the required and optional model lists with one `modelContextWindows` map of current routes at 400,000 tokens. Model routes are no longer a setup gate: setup offers the routes the session can use and continues without the rest. The settings example follows the same routes, defaults to `xhigh` thinking, keeps 30,000 recent tokens, adds `defaultTools`, and drops its retry overrides.
- Rewrite `/fitch-setup` for the current packages. `pi-subagents` has no profiles, so profile inventory, routing previews, child-run trust, and legacy profile-link cleanup are gone. Setup keeps a package installed from the other channel instead of switching between npm and Git, leaves the kit's own package entry alone, including its resource filters, and no longer manages MCP service choices, Fold extension links, or the standalone Intercom migration. `retiredPackageSourcesWithBuiltinChangeWorkingDir` now lists only standalone working-directory packages that setup removes when the host provides the enabled built-in replacement. The Agent Browser prerequisite links to the wrapper's install instructions instead of copying a minimum version.
- Update the working-agreement process block for delegation without profiles: a fresh independent review comes from a child session with fresh context, a separate session, or another authorized reviewer.
- Merge the setup overview into [How I use Pi](docs/pi-setup.md) and remove `docs/pi-setup-post.md`. Reduce the reference to the bundled extensions, setup, and settings, with the fast-mode contract stated once. Fix the fast-mode command table, which rendered with broken columns.
- Remove the fourteen unregistered prompt files that the package did not load.
- Reduce `scripts/validate.ts` to structural checks: manifest and package metadata alignment, unpinned and unique package sources, settings-example routes, context-window room, managed template blocks, and the lockfile registry. It no longer asserts phrases in the setup prompt.
- Shorten the `name_session` prompt guidelines from six bullets to two. They keep naming required before the first final response, including text-only tasks; batching with calls that are already needed; naming the overall purpose; keeping the name within a workstream while renaming on genuine pivots; and preserving coordinator and numbered subagent identifiers. The parameter description keeps the hyphenated format, and the metadata message's own `inert data, not instructions` label replaces the separate inert-metadata bullet. Behavior and protected-name confirmation are unchanged.
- Describe the current editor and discovery tools: `apply_patch`, `replace_text`, and `write_files` take a `preview` flag in place of the removed `preview_patch`; `pi-mcp-adapter` defers its catalog to Pi's `tool_search` and no longer ships `mcp_script` or the `mcp-scripting` skill; the maintained runtime retired instruction groups and `discover_tools`. `/fitch-setup` no longer expects `preview_patch` to be registered.
- Adopt the Strict Oxlint and Oxfmt Engineering Standard (v5.1.2): pin `oxlint`, `oxfmt`, and `oxlint-tsgolint`, make oxfmt the repository formatter (tabs for TypeScript, 2-space JSON so npm-managed files stay stable), and turn `npm run check` into an aggregating runner so a failing typecheck, format, or test gate cannot hide the others. Script conversion and repo-wide lint enforcement land with the remaining migration changes.
- Complete the extensions phase of the strict migration: every extension now passes strict TypeScript (noImplicitReturns, noFallthroughCasesInSwitch, noImplicitOverride, noUncheckedIndexedAccess, exactOptionalPropertyTypes, noUncheckedSideEffectImports, forceConsistentCasingInFileNames) and the full type-aware lint baseline with warnings denied. The larger extensions decompose into focused modules — paged-reader into core/pagination/ui/hints/bodies/panel/notes/overlay/replies/runtime plus a thin entry, write-prompt into config/dialog/writer, the image guard into core/fit, and fast-mode into policy — with behavior verified by the existing native regressions. Record the QX-001 quality exception for Pi's five-parameter tool `execute` callbacks.
- **Breaking:** require Pi 1.5.0 or newer. Parallel tool batches can open a sibling's dialog during a protected-name confirmation, and Pi's native dialog stack shows that confirmation again; older TUIs showed one dialog at a time, so the confirmation could disappear and the turn stall ([earendil-works/pi#11166](https://github.com/earendil-works/pi/issues/11166)). Tool schemas import `Type` from `typebox`, because Pi 1.5.0's `pi-ai` no longer exports it. The manifest floor, setup check, validation, and locked development cohort now use 1.5.0. Official Pi 1.5.0 depends on Undici 8.12.3, which fixes the advisories behind the former security notice, so the README and setup guides drop it ([#130](https://github.com/fitchmultz/pi-fitch-kit/issues/130)).
- Keep tool calls batched with `name_session` parallel whenever Pi's native batch is otherwise parallel. The tool no longer marks itself sequential, which made Pi run every sibling call in the batch one at a time; a sequential sibling or the agent's `toolExecution: "sequential"` option still serializes the batch natively. Naming calls now queue among themselves, so each one checks the current name, at most one protected-name confirmation is open, and cancelling the batch applies no queued rename. Extend the native boundary regression with a sibling tool and accepted, denied, and cancelled confirmations.
- Add `/unreasonable <text>`: an off-transcript, forceful outcome-driven rewrite that raises task-appropriate methods and proof without widening the deliverable, constraints, budget, or authority. Bounded fixes stay bounded, design exploration seeks genuinely distinct directions, and non-code work demands reasoning and source fidelity. It shares the writer dialog, model configuration, Tweak, busy steering, and recovery path, with isolated `fitch-kit.unreasonable` saved drafts and no kit-specific character cap; `/ambitious` stays at 1,800 characters.
- Extend the existing opt-in native live writer harness to select `/unreasonable`, with bounded-fix, design-exploration, and non-code review-only cases. Document local authenticated reproduction and the unverified live-quality gate; offline fixtures do not establish model compliance.
- Keep one writer provider session per Pi session, so repeated `/draft`, `/ambitious`, `/unreasonable`, and `/side-question` commands can reuse prompt-cache affinity and cached-token accounting instead of starting a new provider session each time. Resume keeps it, even with a replacement working directory; new and forked sessions, and other sessions that reuse a custom session ID, get their own. It is a fixed-length hash of the session's persisted ID, original working directory, and creation time, never the main agent's own provider session, and fits the native 64-character cache-key limit. Providers still decide cache hits, so this does not guarantee a hit or a faster answer. Native HTTP regressions cover continuity and isolation on every route.

- Honor shared OpenAI Fast/priority mode for the `chatgpt-rotate` provider from `pi-chatgpt-sub-rotate`, including the priority footer, without changing routing, authentication, or Ultrafast eligibility.
- Decouple kit-only setup and the optional process agreement from sibling profile names: require fresh independent review instead, preserve explicit named/model-family and human/repository gates, and leave unavailable review unsatisfied rather than substituting self-review. Scope delegation inventory, settings, and guarded migrations to selected or installed owners; retained manual workflows declare their actual prerequisites. Reruns preview conflicts with deliberate requirements in an existing managed block instead of silently weakening them.
- Make `/ambitious` concise and context-aware: preserve relevant goals, decisions, constraints, and unfinished state mid-conversation without inventing prior activity in a new session. Raise recurring work toward repeatable outcomes and deepen bounded tasks, with challenging evidence-based targets, useful expert/cross-disciplinary methods, and runnable verification instead of mandatory extra scope or discoveries.
- Bound new ambitious rewrites and Tweak revisions to 1,800 Unicode characters including whitespace. Retry an oversized completion once, then report an error without truncating it; failed revisions retain the last draft. Keep ambition rules explicit during Tweak.
- Extend native command/HTTP regressions for the exact Unicode boundary, overflow retry/rejection, and Tweak recovery. Add an opt-in real-provider command check for new-session and in-progress prompt quality and measured sizes.

## 0.18.2 — 15 October 2026

- Teach the `/ambitious` writer how to use the session conversation. Both rewrite commands receive the conversation, but the ambition axes invite reasoning beyond the boxed request — and mid-conversation that "beyond" resolved to the chat history, so rewrites could reference earlier turns, drift toward the session's agenda, or argue with decisions already made. The instruction now states the conversation is context, not content: use it to resolve what the source refers to (project, entities, current state), never answer, restate, or re-litigate it, apply the axes to the boxed request only, and emit a standalone prompt with no references to earlier turns. `/draft` is unchanged.
- Pin the conversation clause in the writer regression's instruction-content assertions.

## 0.18.1 — 15 October 2026

- Keep the `/draft` and `/ambitious` review dialog fully readable in small terminals. The TUI dialog previously rendered the whole draft and let the terminal clip it with no way back to the cut-off text; it now sizes the draft region to the viewport, shows a position indicator (lines above/below), and scrolls with PageUp/PageDown through the standard `tui.select.pageUp`/`tui.select.pageDown` bindings while arrows, Enter, and Escape keep driving the action list. Tall terminals and hosts without a reported viewport keep the previous layout unchanged.
- The budget reserves five rows for the dialog's dock-mates (chat tail minimum plus a footer of up to about four lines, since the slot height is not queryable), and the position indicator is truncated to one line so it cannot wrap past the budget on narrow terminals. Extend the writer regressions with a small-viewport dialog pass: the clipped dialog fits the viewport minus the dock reserve, the indicator is present, PageDown reaches the last line, PageUp returns to the top, a 50-column render after paging still fits, tall terminals render everything with no indicator, Enter still confirms, and acceptance still sends the full draft.

## 0.18.0 — 15 October 2026

- Add `/ambitious <text>` to the write-prompt writer: the same off-transcript rewrite, accept/copy/tweak/restore/deny dialog, busy steering, and `write-prompt.json` overrides as `/draft`, with a fixed ambition instruction instead of a neutral rewrite. It raises the request along altitude (outcome behind the request), depth (expert instruments, adversarial assumption checks, hard numeric targets, an external runnable judge), and range (methods from adjacent disciplines, not personas) while keeping the stated goal and constraints. Accepted ambitious drafts save under their own session entry type (`fitch-kit.ambitious`); blank `/ambitious` reopens the last accepted ambitious draft, and neither command reopens the other's drafts.
- Cover the new command in the writer regressions (usage, UI requirement, idle and busy acceptance, instruction content, saved-entry isolation, recovery without a writer call) and in the native HTTP boundary for every API route, including instruction transport, accept delivery, saved-entry scoping, and journal-backed recovery.

## 0.17.3 — 12 October 2026

- Stop re-resizing every capture on each Claude request over Anthropic's 32 MB limit. A capture keeps its request-size result while it still fits, the running size is tracked without reserializing the request after every resize, and idle workers start the next largest captures early. With thirty 1080p captures, each later request drops from about 10 s to 73 ms and the first from 10 s to 2.9 s. In a session growing from 24 to 30 captures, every request matched the previous output byte for byte while dropping from 4.6–11.2 s to 0.06–1.1 s.
- Decode cold Claude context images in up to four native workers at once (twelve mixed captures: 3.7 s to 1.2 s). `/draft` and `/side-question` reuse the guard's results instead of decoding every capture again (3.6 s to about 1 ms) and no longer clone the session history.
- Add worker-count regressions for writer reuse and repeated over-limit requests, and check that writer image preparation leaves saved history untouched.
- Run `npm run check` in parallel through Node's built-in test runner after type-checking: 16.8 s to 4.4 s locally. The individual regression commands are unchanged.

## 0.17.2 — 9 October 2026

- Fix repeated Claude image decoding once a request contains more than eight distinct captures. Cache by an estimated 128 MiB source-and-result byte budget, and retain a bounded request-start snapshot so LRU eviction cannot turn the entire next request into cache misses.
- Preserve original images, Claude-only routes, newest-first source admission, coordinate notes, request-size handling, failure retries and lifecycle clearing. Requests larger than the cache still reuse retained results without dropping images to save cache memory.
- Exercise the real native loader/resizer with worker-count regressions for full reuse, over-budget partial reuse, failed decoding and lifecycle clearing. Keep distribution Git/GitHub-only (`private: true`); there is no npm publication.

## 0.17.1 — 9 October 2026

- Point bundled calm's editor metadata at Pi's current published theme schema; retain its location, palette and native optional-color fallbacks.
- Load calm in the existing package smoke and validate it through the selected Pi host's offline native CLI, where the full schema validator is installed. Observe the actual active theme to reject silent fallback, and verify a missing required color is rejected; SDK-only loading still checks resource presence and diagnostics.
- Correct Ultrafast setup guidance: the current c2031ab fork already applies an exact-Astra 6× monetary estimate on native OpenAI/Codex Responses only after terminal tier confirmation. Retain the official Pi 1.0 caveat, authoritative provider billing, and lack of live billing or speed proof. Installation still does not select Ultrafast or change any resource filters.
- Keep distribution Git/GitHub-only (`private: true`); this patch has no npm publication.

## 0.17.0 — 1 October 2026

- Require and qualify official Pi 1.0.0; keep real fork capabilities optional and distribution Git/GitHub-only.
- Bootstrap the footer's file-wide name/cache facts once, then reconcile only appended facts from the persisted suffix after leaf advancement or settlement, including later `message_end` replacements. Cache native usage by dirty/session/leaf/model state; unchanged redraws do no history work. Lifecycle refresh is required for unsignalled SDK journal edits.
- Cache naming's latest branch compaction using a backward stop-at-first walk, including next-request reconciliation of retain-none drafts. Preserve supplied request metadata, prefix placement and protected names.
- Restore OpenAI session policy once per session lifecycle and update it after successful local commands; retain fresh shared-file reads for every request and all tier/billing gates. Official 1.0 still lacks native Ultrafast accounting; the kit does not manufacture costs.
- Index reader notes/replies in its existing reducer; use native mouse regions on the supported floor, preserving unread-first selection and keyboard navigation.
- Follow the owner's confirmed Pi 1.0 keep list: remove obsolete metadata/revision/source/checkpoint hooks on both targets, preserving old footer checkpoint-entry recovery. Existing shared policy files and native custom entries remain canonical.
- Retain the public Anthropic `/compat` lazy factory: official 1.0's Jiti root alias currently misresolves narrow `api/*` imports. Types and host-owned auxiliary model dispatch remain native; no removed pi-ai root globals are used.

## 0.16.1 — 1 October 2026

- Qualify the exact official Pi 0.99.2 development cohort and maintained `0c2722b7` fork without changing the Pi 0.87.1 or Node 24.15 floors.
- Confirm `/draft` Restore original in the UI so the restored editor text is immediately rendered instead of appearing blank until the next keypress.
- Read footer names and cache statistics through lightweight entry metadata when the host supports it, avoiding historical message-body reads. Keep the complete official-Pi fallback and revision-based redraw cache.
- Update the pinned shared compatibility automation to v1.0.1 and development npm to 12.2.0.
- Resolve the retired Responses metadata follow-up as not planned in the kit; provider diagnostics, message types, and retry policy remain Pi-core responsibilities. The original upstream hardening checklist is not claimed complete.
- Keep distribution Git-only (`private: true`); there is no matching npm publication.

## 0.16.0 — 29 September 2026

- Add `/ultrafast [on|off|toggle|status]`, global by default: blank means toggle, on selects Ultrafast, off disables kit OpenAI tiers, and toggle maps Ultrafast to off or another mode to Ultrafast. Optional `--session` stores a local Ultrafast/off override; `/ultrafast reset --session` clears it and follows the current shared mode. Local off suppresses kit priority/Ultrafast injection, not native Auto or project defaults. Read-only status accepts `--session` and shows shared and effective settings and mismatches.
- Persist overrides in native metadata across same-ID resume, reload, `/tree`, and compaction; forks/new IDs follow shared state without inheriting overrides. Global Fast commands never clear them. Preserve `openai-codex-fast.json`, legacy `enabled: true` as priority, existing Fast semantics, global `/codex-fast ultrafast` without a session alias, and startup-only global `--ultrafast` conflicting with `--fast`.
- Validate exact GPT-6 Astra/native OpenAI Responses or plan-entitled native Codex Responses before writing either scope, without switching models, credentials, or endpoints. Off/reset remain available on unsupported routes. Invalid startup leaves state unchanged, blocks interactive requests until an explicit mode-changing command resolves it, and exits headless orderly/nonzero with clear stderr before paid requests. Leave extension-sourced input unchanged instead of silently swallowing it; startup/restored-Ultrafast notices disclose cost and entitlement.
- Keep gateway and other routes ineligible for Ultrafast, with priority support unchanged and no unsupported-route fallback. Shared footer labels are `ultrafast requested/unavailable`; local labels are `session ultrafast requested/unavailable` or `session OpenAI tiers off`, describing kit policy rather than confirmation. OpenAI modes follow normal agent payload hooks; compaction and bare nested streams retain native policy. Changes do not retier in-flight requests; hosts with live successor chains may retain their tier until the next ordinary request. Use the stock payload hook without a custom OpenAI provider or routing header.
- Disclose 6× standard API/credit prices, Codex 8× included allowance, plan prerequisites, and global processing/US-only data residency. Installation does not opt users in or change setup defaults. Native confirmed-returned 6× monetary estimates require a fork release containing [commit `18acca18`](https://github.com/fitchmultz/pi/commit/18acca18fbc5d38e6fcf52da01bea8be2b4f3818); official Pi 0.99.1 and older can send the tier but lack that accounting change. Existing payload/provider-stream raw hooks expose requested and returned tiers without persisting tier metadata. No live Ultrafast measurement or 8× task-speed gain is claimed.

## 0.15.2 — 27 September 2026

- Keep session-name metadata append-only so enabling naming and renaming no longer replace the previous prompt prefix. Preserve truthful names across reload, branches, compaction, overflow retries and the first request of a fresh context window, with unchanged protected-role confirmation.
- Fork-native fresh windows require core `b75da498c` or newer with custom-message window drafts; update the fork before this kit. Official Pi 0.87.1 remains supported. Removing the old synthetic metadata head can cause one cache miss at upgrade.

## 0.15.1 — 26 September 2026

- Batch session naming with useful tool calls when possible instead of encouraging a separate naming-only model round. Text-only naming, stable names, inert metadata, and protected-role confirmation remain unchanged on official Pi 0.87.1 and the maintained fork.
- Document optional host-owned integration discovery without adding a fork dependency, machine-specific paths, or automatic changes to tool exposure.

## 0.15.0 — 26 September 2026

- Add a bounded native reader for long, sectioned explanations. `/reader` resumes the saved page, `/reader list` browses prior documents, and `/reader demo` works without a model. Local section drafts enter model context only on explicit send; busy feedback waits for successful agent settlement and cannot leak after cancellation. Linked replies wait behind the current page until opened, while incomplete or ambiguous responses remain readable in the library. Pointer controls use `pi-tui`'s native mouse regions when the host provides them; keyboard controls always work.
- CI qualifies fork `3d29fc65`.

## 0.14.0 — 26 September 2026

- **Breaking:** require Pi 0.87.1 or newer (official or the fork) and Node.js 24.15 or newer. The Pi 0.84.2 shims are gone: `/draft` and `/side-question` always use the registry's native simple streaming, fast mode relies on Pi's own tool-choice serialization, and session naming always uses the system-aware context hook. Fork-only checkpoints and entry revisions stay behind feature checks, so official Pi is unaffected.
- CI qualifies official Pi 0.87.1 and fork `b1b4ac34` on Node 24 with the tagged `fitchmultz/.github` v1.0.0 automation; the historical 0.84.2 job is removed.
- Pin all development tooling exactly and regenerate the lockfile from scratch against the public npm registry.

## 0.13.0 — 25 September 2026

- Remove the kit's `/restart` helper. On official Pi it could only refuse, and on the maintained fork Pi's native launcher already owns `/restart`; official Pi users quit and relaunch after extension updates. The writer activity counter, which only answered that helper, is removed too.
- Prefer a ChatGPT/Codex subscription for GPT-6 Astra and fall back to an OpenAI API key. Required models are ordered alternative lists: Astra via `openai-codex` then `openai`, and Claude via reviewer-claude's chain of Opus 5.5, Fable 5.1, and Cloudflare AI Gateway Opus 5. The settings example defaults to the subscription route, and setup offers the first available alternative. Matches pi-subagents 0.41.0 role routing.
- Update development tooling to TypeScript 7, npm 12, and `@types/node` 24.19.0.

## 0.12.0 — 25 September 2026

- Sync setup with the current harness. Require Claude Fable 5.1 alongside Opus 5 and GPT-6 Astra, and offer Opus 5.5, GPT-6 Sol, and Grok 4.7. The settings example now defaults to medium thinking with a 150-second provider timeout, and setup offers flat 300k context budgets. Retired private routes (cf-google Gemini, gateway Grok 4.6, Fireworks GLM/Kimi) are no longer proposed. Existing user settings and budgets are preserved.
- Pair the browser wrapper with its recommended Agent Browser 0.38.1, and qualify against official Pi 0.87.1 and fork `be5fc2ec`. Complete core needs Pi 0.87.0 or newer; the kit's own floor stays at 0.84.2. `/anthropic-fast` covers Opus 5.5.
- Restore `pi-ask-question` as a core package and install Ponytail from the maintained fork, carrying existing Ponytail filters across the move. A core package can no longer also be listed as retired.
- Check setup models through the running session's read-only `fitch_setup_models` tool instead of a migration-capable `pi --list-models` run. Retiring an old package no longer runs a blanket `pi update --extensions`.
- Fit image-bearing Claude requests, including writer calls, within Anthropic's 32 MB payload limit. The guard resizes further before omitting anything, keeps the newest images, and preserves conversation order and saved originals.
- Preserve Claude reasoning when a request also sets tool choice.
- Keep an explicit fast-mode OFF across reload, new, resume, and fork; `--fast` applies only at process startup. OpenAI labels now describe the request policy (`priority requests ON/OFF`, `priority enabled`).
- Cancelling `/draft` or `/side-question` during image preparation no longer crashes a later `/reload` or `/new`.
- The legacy restart helper recovers a one-run `--api-key` provider from Pi's runtime auth record instead of guessing by model name.

## 0.11.2 — 22 September 2026

- Inherit the selected session provider, model, and thinking level for `/draft` and `/side-question` off-transcript calls. Optional writer configuration can override each; saved conversation history and session model selection remain unchanged.
- Steer accepted drafts when the agent is busy instead of dropping them. Restore original text to the editor, or reopen the last accepted draft with `/draft` and no text.
- Qualify registered tool identity against Pi's public tool definitions so compatibility checks do not depend on private registry keys.

## 0.11.1 — 22 September 2026

- Align setup verification and workflow guidance with the editor package's `apply_patch`, `replace_text`, `write_files`, and `preview_patch` tools. Respect explicit tool scopes, keep-builtins choices, custom writers, and preview-only selection. Check the editor's Pi 0.87 minimum separately from the kit's Pi 0.84.2 floor, and require pi-subagents 0.39.1 or newer when paired with the new editor. Package source and extension entry remain unchanged.

## 0.11.0 — 22 September 2026

- Select Astra for the public OpenAI default while preserving max reasoning, the optional public context budgets, and existing user settings. Setup can preview full-model-to-override migrations without freezing native capabilities or replacing personal profiles.
- Keep naming metadata after Pi's leading system message on 0.87 and newer, preserving incremental prompt and tool updates. Retain the legacy hook on older supported hosts.
- Preserve screenshots in off-transcript writer context, with native Responses and Codex boundary coverage and unchanged writer request policy.
- Read verbosity from the owning controller's native status instead of a second configuration parser and watcher. Setup selects the maintained controller fork and preserves existing verbosity settings during migration.
- Derive validation from the manifest and settings, point to the owning subagent profiles, and require a fresh process after extension-code updates. Retain the Pi 0.84.2 floor and current official/fork qualification.

## 0.10.6 — 16 September 2026

- Keep `/draft` and `/side-question` completions tool-free on transcript-based Pi hosts: send current instructions once, omit historical system/tool declarations, and retain flattened conversational tool history. Preserve stock Pi behavior without fork-only APIs. Exercise both commands, follow-ups, file-backed resume, fresh sessions, and supported new-context rollover through native completion and HTTP serialization offline.
- Cache the clean footer's file-wide name and cache-hit data by Pi's native entry revision. Current context usage, model details, theme and wrapping remain live; Pi 0.84.2 retains a single uncached entry pass.

## 0.10.5 — 7 September 2026

- Add `/restart` for selected or all helper-enabled Pi sessions, preserving the exact saved session, current state, launch options and working directories in the same terminal. Busy work is skipped by default; confirmed Stop work and restart also stops reported owned foreground/background children. Restart requires the Pi fork's native Bash, pending-input and nextTurn activity APIs; older hosts report it as unavailable rather than guessing idle.
- Keep off-transcript writer calls and dialogs visible to restart activity checks, including cancelled dialogs whose API calls have not settled. Verify preservation, busy refusal and explicit stopping with real owned PTYs and disposable Ghostty panes.

## 0.10.4 — 7 September 2026

- Offer the native `compactView` preference separately during setup on supporting Pi runtimes. The fork defaults to off; `/compact-view` toggles the current session and saves the preference for new sessions, while `/compact-view off` restores the normal view. Official Pi remains supported, unsupported runtimes skip the setting, and installing the kit does not enable it. No new extension or core patch is added.
- Verify through real package installation that compact view remains unset initially and an explicit opt-out survives reinstall and resource reload.

## 0.10.3 — 5 September 2026

- `/codex-fast` and its footer now cover Cloudflare AI Gateway `o3` and `o4-mini`, including their `2025-04-16` snapshots, using OpenAI's documented Fast-mode support. Other gateway o-series models remain excluded; direct-provider, GPT, Grok, Workers AI, and toggle-state behavior is unchanged.
- Validate the exact 320000 context-window policy and report missing compaction settings with useful errors. Qualify the v0.9.0 headroom explanation as Anthropic-only.
- Resolve Pi's package root through its native API in the session-name regression so both regular and bundled CLI layouts run the same checks.

## 0.10.2 — 4 September 2026

- Align the Agent Browser prerequisite with `pi-agent-browser-native` 0.6.3 by installing its tested 0.36.0 target instead of the now-unsupported 0.34.0 release.

## 0.10.1 — 31 August 2026

- Restore the latest prompt cache hit rate (`CH`) to the compact footer while keeping cumulative token, cache, and cost counters hidden.

## 0.10.0 — 25 August 2026

- Treat Pi `0.84.2` and Node.js `24` as minimum runtime floors instead of requiring one exact installed Pi version; keep the `0.84.2` development dependencies exact for reproducible checks.
- Update the Agent Browser prerequisite to the live-verified `0.34.0` CLI baseline.
- Retain `/fast` and `--fast` as aliases for the kit's shared OpenAI priority toggle, without restoring the unhelpful `x-codex-routing-hint` header.
- Let `/fitch-setup` preview and retire only provenance-matching Fold footer and standalone fast-mode symlinks while preserving their source files; standalone session naming remains a retired package owned by the kit after reload.
- Keep schema 7 model requirements unchanged pending a separate model-manifest review.

## 0.9.14 — 22 August 2026

- Documented the live verification of `/codex-fast` on the `openai-codex` subscription route, which had never been measured. In one session on a single account, `gpt-5.6-sol` with output pinned at 603 tokens per sample ran 55.5 tok/s and 12502ms standard against 82.6 tok/s and 9074ms fast across three interleaved pairs, a 1.49x throughput and 1.38x completion speedup; time-to-first-token did not improve (1641ms standard against 1772ms fast). No code change: the stock `before_provider_request` payload field already carries it. Recorded two measurement traps: the Codex backend echoes `service_tier: "default"` while serving priority (openai/codex#14204), so the echoed tier proves nothing there, and the gain only appears as throughput on a fixed-length output. Adding the Codex CLI's `x-codex-routing-hint` header measured 84.1 tok/s against 82.6 without it, inside noise at that sample size, so the kit does not send it and keeps `before_provider_headers` unused.

## 0.9.13 — 22 August 2026

- `/codex-fast` and `/xai-fast` now also cover Cloudflare AI Gateway routes: gateway models with ids starting `gpt-` join the OpenAI toggle and ids starting `grok-` join the xAI toggle, so `cloudflare-ai-gateway/grok-4.6` and gateway GPT routes honor priority instead of silently ignoring the toggle. Direct `openai`/`openai-codex`/`xai` behavior is unchanged, the toggles stay mutually exclusive per model, and the footer follows the same eligibility. Live-verified through the real gateway: fast legs echoed `service_tier: "priority"` on `gpt-5.6-sol` (median TTFT 1168ms to 877ms) and `grok-4.6` (TTFT unchanged while idle, which matches xAI's queue-priority semantics), and gateway Opus confirmed `usage.speed: "fast"`.

## 0.9.12 — 20 August 2026

- Synced the public-safe settings snapshot to the active runtime: direct OpenAI GPT-5.6 Sol at max thinking, the current ten-route model cycle, five agent-level retries, and a two-minute provider timeout.
- Replaced stale Luna/Terra model requirements with the current direct fallback baseline and optional gateway, Codex, xAI, Fireworks, and cf-google routes. The context-window merge now covers only routes the kit can safely reproduce; private custom model definitions remain user-managed.
- Updated setup guidance and docs from fourteen stale Grok/Codex-heavy roles to the current sixteen-profile OpenAI, gateway Claude, and Kimi routing, including `watcher` and `reviewer-ponytail`.
- Added `pi-ctx-info` to the core extension set, and retired the disabled `pi-ask-question` and `pi-fff` packages in favor of the clarification skill and native repository search.
- Documented the user-local extension exceptions kept outside Complete core: force-disabled nested repository instructions and a loaded 500k Sol Pro alias that is not in the enabled model cycle.

## 0.9.11 — 18 August 2026

- The fast-mode footer shows `fast` only while a toggle is on, instead of a permanent muted `fast:off` whenever an eligible model is selected. Off and ineligible models show nothing, identically across the Anthropic, OpenAI/Codex, and xAI toggles.

## 0.9.10 — 17 August 2026

- `/xai-fast [on|off|toggle|status]` requests xAI Priority Processing (`service_tier: "priority"`) on the `xai` provider through the same `before_provider_request` hook as `/codex-fast`. State lives in `xai-fast.json`. Reported cost is not request-doubled: Pi already applies the 2x Responses multiplier when the response confirms priority, and Completions accounting stays on catalog rates.

## 0.9.9 — 16 August 2026

- `/draft` no longer sends tools to the nested writer. Tool history is flattened to text so the writer cannot stop on `toolUse`. The rewrite instruction now says it is not the session agent.

## 0.9.8 — 16 August 2026

- Renamed `/write-prompt` to `/draft`. `/side-question` can Ask again on the same writer.

## 0.9.7 — 16 August 2026

- `/write-prompt` boxes source with a fence that cannot appear in the text. `/side-question` exits with Dismiss. An override model notifies `Using provider/id` for both commands.

## 0.9.6 — 16 August 2026

- `/write-prompt` wraps the source and says do not answer it, so a question-shaped input is rewritten instead of answered. `/side-question` uses the same session snapshot to answer off-transcript; Copy answer never sends to the agent.

## 0.9.5 — 16 August 2026

- `/write-prompt` rewrites against a snapshot of the current session: same system prompt and conversation prefix, rewrite instructions as the last user turn, `cacheRetention: "short"`, and a fresh nested session id. Tool-bearing history includes the matching tool defs so Anthropic does not 400. Claude-bound images go through the same resize/omit path as the main turn. The draft on the action screen uses the theme body text color instead of the selector accent.

## 0.9.4 — 16 August 2026

- `/write-prompt` shows the rewritten prompt and Accept / Copy prompt / Tweak / Deny on one screen. The extra editor confirm before choosing an action is gone.

## 0.9.3 — 16 August 2026

- Added `/write-prompt <text>`: a nested writer rewrites the text off-transcript, then Accept sends it, Copy prompt puts it on the clipboard without touching the editor, Tweak continues the same writer, and Deny discards it. Optional writer model lives in `~/.pi/agent/write-prompt.json` as `{ "model": "provider/id" }`; missing or invalid config uses the active session model. Print and JSON modes refuse rather than auto-send.

## 0.9.2 — 14 August 2026

- Aligned the shipped compaction policy with the config it was derived from. `examples/settings.json` now carries `compaction.reserveTokens: 64000` (it had drifted to the stock 16384 while the real subset it mirrors uses 64000), and the setup manifest gains `modelContextWindows` (schema 7): flat 320k `contextWindow` overrides for the manifest-managed codex, anthropic, and openai fallback routes, merged narrowly into `models.json` as a new `/fitch-setup` consent step with keep-or-overwrite rerun semantics, preview disclosure, and verify-mode drift coverage. Paired with the 64k reserve the overrides compact at a 256k threshold with roughly 60k of near-threshold generation runway. The override means two things by route family: on the ~1M-catalog anthropic routes it compacts far earlier than the catalog edge (the regime the 0.9.0 rationale described), while on the 272k-catalog openai and openai-codex gpt-5.6 routes it raises the advertised window and requests whose input exceeds 272k bill at OpenAI's long-context tier for the entire request, a deliberate quality-over-cost choice the consent step now discloses. `xai/grok-4.6` is absent because it runs as a full custom model definition already carrying a 320k window. Validation pins the settings example's compaction values, requires every override route to be manifest-managed with a sane positive integer, and asserts the prompt carries the new consent step.
- Documented the one accepted gap from the v0.9.0 patch retirement: stock Pi 0.84.2 does not classify OpenAI's bare transient `Sorry, something went wrong` response as retryable, and the kit will not re-patch core or carry an extension shim around message handling for it; the classification fix belongs upstream. Until it lands those turns fail instead of silently recovering.

## 0.9.1 — 14 August 2026

- `anthropic-image-guard` now gates on Claude models over the `anthropic-messages` wire API instead of the `anthropic` provider name, so Claude behind Cloudflare AI Gateway or proxies such as GitHub Copilot gets the same resize/omission protection as the direct route. Previously a gateway-default setup ran its daily Claude models with no image guard at all. The API alone would be too broad: providers such as `vercel-ai-gateway`, `kimi-coding`, and `minimax` speak `anthropic-messages` for non-Claude models whose image limits differ, so those keep full-resolution sources (Claude ids are matched anywhere in the id to cover namespaced forms like `anthropic/claude-opus-5`). Smoke coverage drives gateway and namespaced-Claude routes and asserts non-Claude `anthropic-messages` models and non-Anthropic APIs stay untouched.

## 0.9.0 — 14 August 2026

- Retired the Pi core patch stack. Pi 0.84.2 plus current settings replaced its motivation: the Cloudflare "exceeded request buffer limit while retrying upstream" retry classification landed upstream in pi-ai, and flat 320k `contextWindow` overrides against ~1M catalog windows (on Anthropic routes) leave stock post-run compaction roughly 700k tokens of headroom before real overflow, with stock overflow recovery behind it. Deleted the patch artifact and archives, the guarded applicator, the core runbook, and the applicator, retry, and Anthropic-stall regressions. The kit no longer modifies any Pi core file, and the manifest no longer declares `piCorePatch`.
- Regrouped the extensions by function. New `extensions/fast-mode.ts` owns both fast toggles: `/anthropic-fast` (Opus fast mode, 2x token price, reported cost rates doubled to match) and `/codex-fast` (OpenAI priority tier), with per-model footer status and the existing `anthropic-fast.json` / `openai-codex-fast.json` state files, so current toggle state carries over. OpenAI priority rides the stock `before_provider_request` hook. Anthropic fast mode keeps the fetch-time beta append inside a scoped `anthropic-messages` stream override, because pi-ai assembles OAuth and feature beta markers after extension header hooks and merges headers last-write-wins, so a hook-written header would drop them; the override now also covers `cloudflare-ai-gateway`, extending Opus fast mode to gateway routes, and reproduces the gateway provider's endpoint-placeholder resolution so off-state dispatch stays base-equivalent, while other Opus proxies (`github-copilot`, `opencode`) stay stock. Live-verified end to end in an isolated Pi sandbox with real credentials: `cloudflare-ai-gateway/claude-opus-5` completes with fast off and fast on through the real gateway, and `anthropic/claude-opus-5` completes with fast on over subscription OAuth, so the appended beta arrives with Pi's OAuth markers intact (Anthropic rejects `speed` without the beta header, and the OAuth route rejects requests missing its identity markers). A fresh Pi process is still required after disabling or removing `fast-mode`; `/reload` does not clear model-runtime provider overrides.
- `anthropic-image-guard` is image handling only again, and `/reload` now suffices for it. Retired `codex-context.ts`: its `/codex-fast` moved to `fast-mode.ts`, and its alternate-model compaction router was removed with its consent block (the config had remained disabled; native active-model compaction is the behavior). Legacy `pi-codex-context.json` files are left untouched. While a stale standalone `pi-codex-context` install is still loaded alongside the kit, Pi exposes the duplicate registrations as `codex-fast:1`/`codex-fast:2` until `/fitch-setup` removes the standalone package.
- Pinned the validated runtime at Pi 0.84.2 across the manifest, devDependencies, lifecycle smoke, and docs. Added `regression:fast-mode`; simplified `npm run check` accordingly.

## 0.8.2 — 12 August 2026

- Compaction now uses Pi's active session model unless `pi-codex-context.json` explicitly enables custom routing and supplies a valid non-empty `compactionModels` list. Literal consent without model candidates, missing or malformed config, and invalid or empty lists all return control to Pi's native active-model compaction.
- Kept explicitly configured alternate-model routing, ordered failover, native retry/cancellation, fast-mode payload handling, usage accounting, and active-model fallback unchanged. The Pi core artifact is unchanged from v0.8.1.

## 0.8.1 — 9 August 2026

- Reverted v0.8.0's elapsed-time and interrupt-hint addition from `WorkingStatusIndicator`, restoring Pi 0.84.1's stock `Working...` row. Organic use proved the timer worked, but it was unrequested and added noise when live child-agent rows already showed progress. Healthy provider slowness is accepted without a token-silence watchdog, provider timeout, or Anthropic-specific retry.
- Kept the Anthropic stall diagnosis and transport regression: a truly byte-idle response still times out, while filtered SSE heartbeat pings can keep a healthy inference alive without visible assistant events. The correct product response is the diagnosis, not a behavior change.
- The runtime artifact is again byte-identical to v0.7.0's six-file OpenAI resilience and compaction stream (`sha256:c7917d7eda6b8d6020b52588f01d0fa2896971ae0362f9687ba13702d8de981e`). The guarded applicator still tracks the status-indicator path so it can recognize, reverse, restore, and recover v0.8.0's seven-file legacy era; complete legacy backups also refresh their recorded patch metadata during migration.
- Existing v0.8.0 installs remain `legacy-patched` until guarded `apply` runs. The UI revert then requires a full Pi process restart and may wait for the next natural approved maintenance window.

## 0.8.0 — 9 August 2026

- Long agent turns now stop looking like a frozen TUI: after 30 seconds the core working row adds turn-scoped elapsed wall time and the configured interrupt key, with `esc` as a defensive fallback (`Working... (9m 24s; esc to cancel)`). Updating a custom working message preserves the original start time, and disposal clears the new timer. This is visibility and user control only; it does not add a provider timeout or retry.
- Identified and reproduced a sufficient mechanism for the reported `anthropic/claude-fable-5` stall. Session evidence shows one normal assistant turn ran for 564.341 seconds with no tools, retries, or errors. Pi's configured HTTP idle timeout still correctly aborts a truly byte-idle response body, while synthetic Anthropic SSE `ping` events keep the transport active and are intentionally filtered before the assistant event stream. Redefining idle as “no visible model token” would kill a healthy long inference. A local synthetic regression now proves both transport cases and pins the v0.7.0 silent indicator red against the v0.8.0 fake-clock green.
- The guarded applicator now tracks seven files. It archives and checksum-pins v0.7.0 as the six-file legacy era, migrates released three-, four-, and six-file backups into the current seven-file layout, and verifies direct restore and interrupted-mutation recovery for the new era. Applying this TUI-only addition still requires a full Pi process restart. TARS may carry the unified patch bytes for parity, but its Slack surface does not use Pi's terminal working indicator and gains no runtime behavior from this line.

## 0.7.0 — 9 August 2026

- Adopted TARS's reviewed OpenAI Responses resilience patch into the kit's Pi 0.84.1 core artifact, unifying the two patch streams. The shared retry classifier now recognizes only the exact bare transient `Sorry, something went wrong` message (optional final period) and continues to use Pi's native bounded, abortable backoff; extra detail remains non-retryable. Vanilla Responses output now preserves HTTP status, `x-request-id`, terminal response status, and provider error code in additive runtime `providerMetadata`, plus terminal response ID in the existing top-level `responseId`: the terminal event's ID is preferred, falling back to the existing value (normal streams carry the same ID in both events). The kit corrects the original patch's SDK field lookup to read OpenAI 6.26's `APIError.requestID` while retaining a `request_id` wrapper fallback; a real local HTTP-500 regression pins request-ID survival. `providerMetadata` remains absent from Pi 0.84.1's emitted `AssistantMessage` type and is part of the upstream type-contract ask. Codex gains the exact generic retry classification and shared success-path response status only: its event mapper throws terminal failures before the patched shared failure branches run, and its catch records no metadata, so Codex failure and HTTP diagnostics remain unchanged.
- Expanded the real-binary retry regression with two distinct red/green contracts. Archived v0.6.0 must reject the exact generic classifier and omit response.failed diagnostics; current must classify the narrow shape and preserve HTTP/request/terminal metadata. The current patched `pi --mode rpc` binary also runs against a local Responses API: one `response.failed` recovers through one bounded retry, while persistent failures stop at the configured budget and surface final-attempt diagnostics. The test explicitly records that `server_error` was already retryable before v0.7.0, so this lifecycle leg does not falsely claim classifier causality.
- The applicator now tracks six files and supports intermediate legacy file bytes explicitly: v0.6.0 changed retry.js to bytes that are neither stock nor current, represented by a checksum-pinned per-era override. Archived 0.4.2/0.4.3/0.5.0 three-file backups and v0.6.0 four-file backups migrate through the existing exact-layout, preflighted, atomic upgrade machinery to the current six-file backup. Restore now also pairs the accepted layout with the installed era before journaling: every file that era's patch can reverse must have a recorded stock preimage, so a v0.6.0 install cannot start restore against an otherwise valid older three-file backup. Archived v0.6.0 remains a permanent migration fixture. The runbook also documents the fail-closed recovery for a hand-built current-patch/four-file-backup state: reinstall exact stock Pi, verify stock, then guarded apply; never forge backup metadata.
- Documented two upstream Pi asks (the narrow retry pattern and additive Responses diagnostics), credited the patch as TARS-original, and carried the shared-parser dead fallback expression as an upstream-only cleanup rather than changing the reviewed adoption.

## 0.6.0 — 9 August 2026

- The core patch now classifies the Cloudflare-edge "exceeded request buffer limit while retrying upstream" response as transient, so Pi's native bounded auto-retry (settings budget, exponential backoff, abortable, honest exhaustion) recovers the turn instead of stalling the session until a manual bump message. Root-caused from live captures: the failed attempt streams no output and Pi rebuilds the request from session state per attempt, so retrying cannot accumulate or loop; an identical follow-up request succeeded immediately.
- Archived the v0.5.0 patch identity for checksum-pinned legacy migration, taught the applicator that legacy patches leave the retry classifier at stock bytes, and added a red/green regression that drives the real patched `pi --mode rpc` binary against a local model server: the archived patch must still stall (one request, no retry), the current patch must recover through one bounded retry and stop honestly after the budget when the error persists.
- Interrupted-mutation recovery preflights that every tracked file outside the backup's manifest already sits at stock bytes and otherwise fails closed without touching anything; a pre-existing recovery journal could previously drive a legacy-layout backup to mutate a fully patched install into a mixed state. Released layouts are recognized per archived legacy patch rather than assuming all archives left the same files untouched.
- Backup manifests must match one of the released layouts exactly (the legacy three-file set or the complete current set); a truncated path set could otherwise make interrupted-mutation recovery restore fewer files than a patch step touched and wedge the install, and a fully patched install with a legacy-layout backup refuses restore before journaling for the same reason.
- Backups written by released kits are now verified against the file set their own manifest records and upgraded in place before mutation: missing stock preimages are staged from the install (which legacy patches never touched) and the manifest is atomically rewritten last, refreshing stale recorded patch metadata. Previously a real released-era backup failed `status` and `apply` with a missing-path error before migration could run. The migration regression now rebuilds era-accurate three-file backups, including a stale-metadata variant, instead of backups the current applicator created itself, and missing tracked core paths fail closed with a named error.

## 0.5.0 — 9 August 2026

- Hardened request-boundary compaction against unsummarizable high-usage sessions, retry-classifier collisions, cancelled-compaction restarts, removed error-assistant resurrection, pre-aborted and pending-auth cancellation races, and stale manual preflight snapshots. Alternate-model compaction now receives Pi's native retry policy and lifecycle callbacks, and cancellation no longer waits for candidate authentication.
- Made the exact-version core applicator concurrency- and crash-safe with `/usr/bin/patch`, atomic PID locking, symlink confinement, staged stock backups, action-scoped artifact checksums, canonical manifests, durable recovery journals, early backup-health failures, and targeted wrapper diagnostics. Read-only status reports interrupted mutations without repairing them, and released 0.4.1–0.4.3 patch identities migrate through checksum-pinned archives. Added isolated security, migration, and interruption fixtures.
- Made `/fitch-setup` consent revocable, normalized filtered/pinned/duplicate kit entries with one identity-aware removal per scope, added separately confirmed Complete-core patch status/apply/restore handling, stopped on the first failed step, and distinguished `/reload` from the full restart required by Pi core changes.
- Added a real isolated install/filter-and-duplicate-normalization/reload smoke, exact theme-manifest validation, and portable consent-gate coverage. Fixed `/anthropic-fast` typo handling, the documented `fast:on|off` label and reload behavior, canonical agent-directory lookup in clean-footer and the Codex regression, and the full-restart requirement after removing the Anthropic provider override.

## 0.4.3 — 8 August 2026

- The tool-loop compaction patch now also compacts at the turn boundary, after tool results and before queued steering drains, so messages queued during an in-run compaction ride the immediate next provider request instead of arriving one request late; interactive input enqueued by the fire-and-forget compaction flush is included on a best-effort basis. The request-boundary check remains as a fail-closed backstop for messages injected after the turn boundary.
- Boundary compaction now threads the run's `AbortSignal` into auto-compaction, so `session.abort()` and `agent.abort()` cancel an in-flight pre-request summarization promptly instead of hanging until it completes and appending a post-abort compaction entry.
- Auto-compaction classifies an exit as a clean `aborted` compaction event only when its combined signal is aborted; an `AbortError` with a live signal stays a failure with its message. A blocked provider request no longer retriggers post-run auto-compaction, and the boundary hook skips already-aborted runs entirely, so cancelling a pre-request compaction with Escape surfaces once instead of silently restarting.
- The guarded reapply command now recognizes installs patched by kit 0.4.1/0.4.2 as a sha-pinned `legacy-patched` state and migrates them in one run — reverse the archived superseded patch, verify the stock intermediate, apply the current patch — with the same fail-closed rollback; `restore` returns them directly to reviewed stock.
- Documented the verified provider-recovery tradeoffs the patch intentionally leaves to stock Pi: no-usage first requests, system-prompt and tool-schema estimate deltas, post-transform final-fit, mid-turn model switches, and terminating tool batches compacting one step early because the loop keeps its continuation decision private.
- Aligned development validation, the setup manifest, and install instructions with Pi 0.84.1 while retaining the reviewed Pi 0.84.0 reapply identity.

## 0.4.2 — 7 August 2026

- Footer model names render as the last path segment of router-style ids, so `(fireworks) accounts/fireworks/routers/kimi-k3-fast` becomes `(fireworks) kimi-k3-fast`.
- Anthropic and Codex fast-mode indicators both read `fast:on|off`. Each appears only for its own provider, so the shared label stays unambiguous.
- Inside a git repository the footer location shows the repo name in a stable per-repo color hashed from the repo root into a low-chroma 256-color palette. Under the `worktrees/<repo>/<slug>` convention it shows `repo/slug` with the color keyed on the repo. Non-repo directories and a home-dir dotfiles repo fall back to the last-two-segments path, and the branch renders only alongside a real project repo.
- Added the bundled `calm` theme: event-horizon's neutrals with accents collapsed to a single steel-blue family, a gray-to-blue thinking ramp in place of the hot-pink top end, and muted labels and syntax colors.

## 0.4.1 — 7 August 2026

- Added guarded Pi 0.84.1 tool-loop compaction restoration while retaining Pi 0.84.0 validation support.
- Made the active-install regression cover each configured GPT-5.6 context-window override without requiring inactive providers.

## 0.4.0 — 6 August 2026

- Raised the minimum supported Pi version to 0.84.0 and pinned development validation to the exact 0.84.0 Pi packages.
- Routed alternate-model compaction through Pi 0.84's composed providers while preserving provider header deletion markers, credential-resolved base URLs, and environment overrides.
- Added a checksum-guarded, idempotent Pi 0.84.0 core reapply/restore command with a reviewed patch artifact and stock backup. Revalidated the bundled extensions, package loader, and tool-loop compaction patch against the released implementation and types.
- Restored `pi-verbosity-control`'s configured `🗣 low`, `🗣 medium`, or `🗣 high` indicator beside model thinking details in the compact footer.

## 0.3.2 — 4 August 2026

- Added a compact footer that removes cumulative input, output, cache, cache-hit, and cost counters while preserving the working directory, session name, context usage, model, thinking level, and extension statuses.
- Footer content wraps instead of truncating at narrow terminal widths. `/clean-footer` toggles between the compact and built-in footers for comparison.

## 0.3.1 — 4 August 2026

- Moved `pi-session-name` into the kit as `extensions/session-name.ts` and retired the duplicate package source from new installs. Existing Pi session names remain in their session files; removing the standalone extension does not reset them.
- Preserved the `name_session` tool, inert context metadata, stable-name guidance, and confirmation before removing coordinator or numbered subagent identities.
- During upgrades, the bundled extension defers when Pi's effective tools already contain `name_session`, then activates after `/fitch-setup` removes the standalone package and Pi reloads. Added a focused regression for naming behavior and both migration load orders.

## 0.3.0 — 4 August 2026

- Moved `pi-codex-context` into the kit as `extensions/codex-context.ts` and retired the duplicate package source from new installs. Existing `openai-codex-fast.json` state and `pi-codex-context.json` consent config remain canonical, so migration does not reset either setting.
- Preserved hook-only OpenAI priority routing, literal opt-in alternate-model compaction, the active-install regression, and the Pi core restoration runbook. Repeated session starts now unwatch before watching the shared fast-mode state file, matching the kit's leak-free Anthropic footer.
- During upgrades, the bundled extension defers when Pi's effective resources already contain the standalone `/codex-fast` command. `/fitch-setup` removes that managed source before restart or reload, keeping the command, request rewriting, and custom compaction single-owner without reimplementing Pi's package resolution.

## 0.2.4

- Added an `anthropic-fast:on|off` footer indicator, matching the one in pi-codex-context. It appears only on Opus 5 and Opus 4.8, is colored by state, and clears on every other model. It reports the toggle and the selected model, which is what a session can know before a request; a request that supplies its own `client` still runs at standard speed while the footer reads `on`.
- The footer watches the shared state file every 5 seconds, so a session picks up a toggle made in another session rather than showing stale state. Toggling inside a session updates its own footer immediately, so the poll only covers cross-session changes and does not need to be fast.

## 0.2.3 — 4 August 2026

- Verified against the live Claude subscription OAuth route on 4 August 2026: `speed: "fast"` and the beta header are both server-validated, the request is accepted, and identical output returned in 4.8s against 9.5s with fast mode off. Reported cost still doubles, which tracks Anthropic's metered pricing exactly for API-key routes and stands in as a premium-usage signal on subscription auth, where Pi's cost figures are notional.
- Added `/anthropic-fast [on|off]` to the Anthropic extension: off by default, persisted in the Pi agent directory, and limited to Opus 5 and Opus 4.8 because fast mode is Opus-only and bills double per token. Reported cost rates double with it so session totals match Anthropic's premium billing.
- Documented the accepted caveat: this override owns Anthropic streaming while loaded, so it should not be combined with another Anthropic provider override unreviewed, Pi should be restarted rather than reloaded after disabling or removing it, and it should be revalidated on each Pi upgrade.
- Pi's provider composer collapses full and simple stream calls into a single extension callback and drops the provenance, so the extension classifies full-stream callers by their Anthropic-native options and leaves everything else on the simple path. Requests that supply their own `client` bypass `options.fetch` in pi-ai and therefore stay at standard speed rather than risk `speed: "fast"` without its required beta header.

## 0.2.2 — 4 August 2026

- Reorganized the public documentation around the active stack: linked extensions, the fourteen-agent bench, directly linked source-managed skills including `diagram-creation`, and authenticated MCP capabilities.
- Reconciled the release manifest with the currently loaded public packages, removed inactive routes, and made every extension install source unpinned.
- Made consolidated `pi-subagents` the sole source for the fourteen specialist profiles and Intercom, then removed this kit's duplicate profiles, sync machinery, and standalone Intercom package.
- Registered only `/fitch-setup` and `/github-open-issues-prs`; retained the rest of the prompt files as unloaded source material.
- Bundled the Anthropic image guard and a safe settings example so full-resolution image handling is reproducible without sharing private configuration; bounded source decoding and added success, failure, and oversize smoke coverage.
- Kept the released Agent Browser wrapper paired with its tested 0.33.0 CLI baseline instead of holding the kit release on an unreleased wrapper update; the CLI keeps the Node.js floor at 24.
- Removed the inactive Cursor model fallbacks from the public agent profiles.
- Added GitHub to the authenticated MCP catalog, documented optional MCP scripting as trusted local execution, prevented setup from persisting mutable npm package tags, and switched to the secured public MCP fork containing the UI capability-isolation fix.
- Made cross-provider custom compaction separately disclosed and consent-gated, with xAI and OpenAI Codex destinations recorded explicitly in the manifest.
- Switched `pi-edit-session-in-place` to its public Git source after removing the stale Node engine ceiling.
- Updated `deslop` to simplify ceremonial test tables while retaining malformed-input coverage at real trust boundaries.
- Documented Macuse as a linked, selective experimental extension for native macOS automation.
- Reframed the kit as a working composition-layer reference for a model-agnostic organization harness.

## 0.2.1 — 3 August 2026

- Made tagged releases explicit known-good setup snapshots instead of claiming continuous parity with the live installation.
- Reconciled replace-mode agent profiles, Luna fallbacks for `scout`, and Sol routing for `reviewer-security`.
- Pinned the documented install path to `v0.2.1`.

## Earlier history

Earlier prompt, routing, and package experiments remain available in Git history. The active public surface is documented by the latest tagged release.
