---
description: Install or verify the Fitch Pi setup
argument-hint: "[verify [packages...]]"
---

Run the Fitch Pi setup in `${1:-setup}` mode. Requested packages: `${@:2}`. Accept only `setup` (the default) or `verify`; if the mode is anything else, or if package names are given in `setup` mode, report the supported forms `/fitch-setup` and `/fitch-setup verify [packages...]` and stop without changes. Lead it as an ordinary session task: inspect, ask only for choices not already supplied, show one preview, apply, verify.

## Rules

1. Find this prompt's installed `@fitchmultz/pi-fitch-kit` package root from Pi's package and resource information. `<package-root>/setup-manifest.json` is the source of truth for packages, model routes, and bundled resources. Read the installed Pi documentation for packages, settings, and models before you change anything.
2. Install only sources listed in the manifest, exactly as written, using the active session's Pi binary (`<pi-bin> install <source> --no-approve`). Do not add a ref or version or substitute a different package. Use only routes verified for the user account and explicitly selected by the user.
3. Do not read or copy authentication files, credential stores, browser profiles, saved sessions, or private endpoints. Provider and service login belongs to the user. For context-window choices, read and merge only the targeted non-secret `providers.<provider>.modelOverrides` entries in `<Pi agent dir>/models.json`; do not read, copy, or print API keys, commands, headers, or other credential fields.
4. Make no service writes, commits, pushes, deployments, or account changes.
5. Preserve everything you were not asked to change. Merge only the selected JSON keys, and never print a whole configuration file. If a file is malformed or a path holds something unexpected, stop and ask.

## Inspect

Take `<Pi agent dir>` from `fitch_setup_models`'s `agentDir`; when the tool is unavailable, fall back to `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}`. Determine the active `<pi-bin>` that launched this session (for example, `pi-vanilla` vs `pi` when running under a separate `PI_CODING_AGENT_DIR` setup); do not assume bare `pi` on `PATH` is the running host binary when checking versions or running `list`, `install`, or `remove`. Whenever `<Pi agent dir>` differs from the default (`~/.pi/agent`) or the inherited `PI_CODING_AGENT_DIR`, pass `PI_CODING_AGENT_DIR=<Pi agent dir>` (or `--agent-dir <Pi agent dir>`) to every `<pi-bin>` subprocess (`list`, `install`, `remove`, and the recheck command).

- Run `node --version`, `<pi-bin> --version`, and `<pi-bin> list --no-approve`. Check that the running Node and Pi versions satisfy the manifest's `runtime` semver ranges, including every upper bound and `||` alternative. A version you cannot establish is unverified, not passing.
- Each package states its own Node and Pi requirements in its README or package metadata; some are stricter than the kit's. Check them for the packages in scope. If a host version falls outside a supported range, report the required upgrade and stop before any write. Setup does not upgrade Node or Pi.
- Call `fitch_setup_models` with every key of the manifest's `modelContextWindows` and any exact alternative routes the user names. It also reports host capabilities: `supportsBuiltinChangeWorkingDir`, `supportsToolExposure`, and `supportsCompactView`. If the tool is unavailable, report route availability and host capabilities as unverified. Never start another Pi process to check routes: startup migrations can change files.
- **User-wide routes:** With `projectTrusted: false`, use routes that report `available: true` and `sessionOnly: false`. A runtime `--api-key` override is session-only. For `extensionProvider: true`, verify that the provider comes from a user-installed package or extension. Exclude routes supplied only by a one-off `-e`/`--extension` flag. Never use an unverified route for `defaultProvider` and `defaultModel`, `enabledModels`, or context windows. Continue unrelated setup. To recheck, the user can start `<pi-bin> --agent-dir <Pi agent dir> --no-approve` (or keep `PI_CODING_AGENT_DIR=<Pi agent dir>`) without overrides and rerun this prompt in the same mode.
- Leave the kit's own package entry as it is, whatever its source, ref, or resource filters. A local path is a development checkout, and filters are the user's choice. Report an entry that is listed twice or pinned to a ref; do not change it. Note that the kit's 16 built extensions use `./dist/extensions/<name>.js` paths in package filters, while `./extensions/setup-models.ts` keeps its raw `.ts` path.
- A package already installed from npm or from Git counts as installed. Pi treats the two channels as different packages, so keep the existing channel and never install a second copy.

## Choose

Skip this section in `verify` mode. Reuse choices already given and ask only for the rest:

1. **Packages.** Complete core means every `corePackages` entry. Otherwise let the user pick; show each entry's `id` and `provides`. Offer each `optionalPackages` entry separately, and only on its `platform`.
2. **Working agreement.** The baseline block, the process block, both, or neither, from `<package-root>/templates/working-agreement.md`. Resolve the active context file in `<Pi agent dir>` as the first existing file in Pi's order: `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`; if none exists, use `AGENTS.md`. If any block is selected and that file is a symlink to another setup (for example, `~/.pi/vanilla/AGENTS.md -> ../agent/AGENTS.md`), show the resolved target and ask before previewing whether to skip the context file, replace the symlink with a standalone copy, or update the shared target.
3. **Settings.** Offer the startup route as one choice and each other key in `<package-root>/examples/settings.json` separately. All are optional.
   - Startup route: the provider and model Pi opens with. Offer only verified user-wide routes. If the example's default is unavailable, ask which verified route to use. Check any newly named alternative with `fitch_setup_models` before offering it. Preview and write `defaultProvider` and `defaultModel` together from the exact selected route. If declined or unverified, leave both unchanged.
   - `defaultThinkingLevel`: how hard the default model thinks at startup. Higher levels can take longer and cost more.
   - `enabledModels`: the models offered for startup selection and model cycling. Offer only verified user-wide routes. When merging the list, keep the startup route enabled. If an existing list excludes the new startup route, include the required addition in the preview and get approval before changing either.
   - Before adding `openai/*`, explain that signing into `openai-codex` does not sign the user into `openai`. An available `openai` route can charge an API key per token even without a context override. For subscription-only use, leave it out unless the user confirms separate ChatGPT sign-in for `openai`. Do not inspect credentials.
   - `defaultTools`: turns on Pi's built-in `codemode`, `tool_search`, `grep`, `find`, and `ls`.
   - `toolExposure`: keeps MCP tools out of the default prompt so `tool_search` loads them when needed (`toolExposure.mcp: "deferred"`). Apply it only when `fitch_setup_models` reports `supportsToolExposure: true`. Skip `toolExposure` whenever `supportsToolExposure` is `false` or unverified instead of writing an inert key.
   - `extensions: ["-builtin:mcp"]`: turns off Pi's built-in MCP support, which the MCP adapter replaces. Apply it only with the MCP adapter installed; Pi reports a startup warning until the built-in is turned off. Add the entry to an existing `extensions` list; do not replace the list.
   - `steeringMode: "all"`: sends every queued steering message to the model at once instead of one at a time.
   - `compactView`: groups tool activity in the transcript. Apply it only when `fitch_setup_models` reports `supportsCompactView: true`. Skip `compactView` whenever `supportsCompactView` is `false` or unverified instead of writing an inert key.
   - `images.autoResize: false`: sends source images at full detail. The kit's image guard still resizes images sent to Claude.
   - `terminal.imageWidthCells: 120`: sets the preferred width of inline images in terminal columns.
   - `compaction`: enables automatic compaction and sets the reserve and recent tail. With Posthorse installed, the same values set where context rolls over.
4. **Context windows.** For each verified user-wide route in `modelContextWindows`, whether to merge `providers.<provider>.modelOverrides.<model-id>.contextWindow` into `<Pi agent dir>/models.json`. Show the existing and proposed value for each route, and point out when the new window crosses a long-context price tier in that route's pricing. A route with a different existing value needs an explicit keep-or-overwrite answer. Leave a full `models[]` definition for the same route unchanged and report it; `modelOverrides` still applies above it.
5. **Project trust.** Explain Pi's `defaultProjectTrust` setting and its tradeoffs. Do not copy another person's trust setting.

## Preview and apply

Before any install or write, show one preview that lists:

- every `<pi-bin> install <source> --no-approve` command;
- every `<pi-bin> remove <source>` command for a listed source that matches `retiredPackageSourcesWithBuiltinChangeWorkingDir` in any ref or URL form, only if `supportsBuiltinChangeWorkingDir` is `true` and resource filters do not disable `builtin:change-working-dir`. Otherwise leave the standalone installed so `/cwd` and `change_dir` keep working. Removal leaves the retired package's saved state in place;
- for a package with an `externalPrerequisite`, the commands its linked instructions give for that command-line tool;
- every file that changes, and whether it is created or merged;
- the selected settings keys and context windows, with any values they replace;
- which reload step each change needs: a new Pi process or `/restart` for packages, `/reload` for settings and context files, and `/model` or a new process for `models.json` on official Pi (`/reload` also works on Fitch Pi).

Proceed when the choices cover everything in the preview. Ask about anything they do not cover.

Apply the steps in order and stop at the first failure. Inspect the error and the resulting state before you continue, and do not repeat a step whose outcome is unknown. If you cannot recover, report the completed steps, the failed step, the remaining steps, and what is needed to resume.

Merge each selected working-agreement block into the approved context-file destination by its managed markers (including when replacing a symlink with a standalone copy or updating a shared target): update an existing complete block in place, keep all other text, and never add an unselected block. Stop on partial, duplicated, or nested markers.

The MCP adapter installs without servers. Server configuration and login follow the adapter's own documentation and belong to the user. Do not add servers, infer endpoints, or read service data.

Setup never changes fast-mode state: the `*-fast.json` files in `<Pi agent dir>` and any session override stay as they are.

Package installs or removals need a new Pi process before verification: quit and relaunch Pi, or use `/restart` where the host provides it. A new conversation in the same process does not load new extension code. Settings and context-file changes need `/reload`. `models.json` changes apply after `/model` or a new Pi process on official Pi; `/reload` also applies them on Fitch Pi.

## Verify

In `verify` mode, make no changes, installs, downloads, or logins. Check the packages the user named (`${@:2}`), or complete core when they named none.

In either mode, verification is read-only and happens after the required new process or reload. Report:

- each package in scope: installed or missing, and from which channel;
- any installed source that qualifies for removal under the preview rules;
- whether the kit's bundled extensions, prompts, and theme loaded, and any resource filter that hides one;
- for each installed package, whether the tools or commands its README documents are registered;
- user-wide route availability, including the saved startup pair and selected alternatives, and context-window overrides compared with the manifest. Report session-only results as unverified for user-wide use;
- the selected settings keys compared with the example. A different or absent value is information, not a failure.

Use only harmless checks: version output, package and resource listings, tool presence, and a deterministic calculation. Open a browser page only when the browser package was selected, and only a page that needs no login. Make no provider calls and no service reads. If a capability has no harmless check, list it as a manual step.

Finish with the selected components, installed sources, changed and skipped paths, model results, check results, whether a new process or reload is still needed, and the remaining manual steps, such as provider login, MCP server configuration, and browser setup. Do not report success for anything skipped or unverified.
