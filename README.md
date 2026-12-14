# pi-fitch-kit

Fitch Kit is a package for [Pi](https://github.com/earendil-works/pi), a terminal coding agent. It has two parts:

- **Session tools** that load with the package: a compact footer, session naming, fast-mode controls, prompt-writing commands, a Claude image guard, and guards that stop backtick command substitutions and unisolated `tmux kill-server` calls.
- **A setup prompt**, `/fitch-setup`, that installs the public packages I use with Pi and offers my settings.

![The kit loads session tools into Pi, which uses selected public extensions, task-specific skills, and optional authenticated MCP services.](.github/readme/kit-overview.png)

## Install

I run [Fitch Pi](https://github.com/fitchmultz/pi), my fork of Pi. The kit and every package in the setup also run on official Pi. Use the latest stable official Pi or the current Fitch Pi build, on a current Node.js 24 release. The kit needs the [supported Pi version](docs/reference.md#requirements) and **Node.js 24.22.3+ within 24.x, or 26.13.1+**. Some packages that setup installs need newer versions; setup checks them before it installs anything.

Apple Silicon macOS and Linux are actively tested, as is native Android/Termux. Windows (`win32`) support is best-effort and is not tested in CI. If you encounter a Windows issue, please file an issue or open a PR.

1. Install Pi if you do not have it.

   ```bash
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   ```

2. Start Pi. Complete your provider login.

   ```bash
   pi
   ```

3. Install the kit.

   ```bash
   pi install git:github.com/fitchmultz/pi-fitch-kit
   ```

4. Start `pi --no-approve` so project extensions cannot add models to the setup check. Run this command in the Pi editor.

   ```text
   /fitch-setup
   ```

Setup shows one preview of every package install and file change before it acts. Take the complete core or select packages. Start a new Pi process after setup installs packages. Run `/fitch-setup verify` to check a setup without changes.

The session tools need no setup and work with any model. Step 3 is enough if you want only those.

## Commands

The package loads sixteen extensions, six prompts, and the `calm` theme.

| Command                                                            | Use                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/draft <text>`                                                    | Rewrite a request in a separate dialog. Review the result before you accept it.                                                                                                                                                          |
| `/answer` or F8                                                    | Open the oldest [pending question](docs/reference.md#questions-and-grill-mode) without interrupting Pi’s work. Press F8 again to answer later.                                                                                           |
| `/ambitious <text>`                                                | Rewrite a request to aim higher: the outcome, expert methods, justified targets, and runnable verification.                                                                                                                              |
| `/unreasonable <text>`                                             | Rewrite a tentative request as a forceful mandate with stronger methods and proof. It adds no scope or permissions.                                                                                                                      |
| `/ste <text>`                                                      | Rewrite a request into ASD-STE100 Issue 9 Simplified Technical English. Keeps code, paths, flags, and constraints intact.                                                                                                                |
| `/reframe <text>`                                                  | Rewrite a request with precise domain vocabulary using the active session model. Keeps intent, code, and constraints intact without adding hindsight or unrequested guards.                                                              |
| `/xqc <text>`                                                      | Turn a request into a hyped, profane xQc-style voice prompt. Review, tweak, or copy it before sending.                                                                                                                                   |
| `/side-question <text>`                                            | Ask a question with session context. The answer stays outside the main conversation.                                                                                                                                                     |
| `/stash [text]`, `/stash-list`                                     | Stash and restore editor drafts per working directory (`Ctrl+Shift+S` to stash, `Ctrl+Shift+R` to restore or pick).                                                                                                                      |
| `/copy-message [latest\|N] [--with-meta]`, `/copy-user`            | Search, preview, and copy session messages or the most recent user message to the clipboard.                                                                                                                                             |
| `/ctx`                                                             | See how prompts, tools, and conversation use the context window.                                                                                                                                                                         |
| `/grill-me [on\|off\|status]`                                      | Turn on one blocking question at a time before work starts.                                                                                                                                                                              |
| `/clean-footer`                                                    | Switch between the compact footer and Pi's built-in footer.                                                                                                                                                                              |
| `/codex-fast status`, `/anthropic-fast status`, `/xai-fast status` | Check the fast-mode setting for each provider.                                                                                                                                                                                           |
| `/google-tier status`                                              | Check the shared Google request tier. See the [fast-mode reference](docs/reference.md#fast-modes).                                                                                                                                       |
| `/ultrafast status`                                                | Check OpenAI Ultrafast. The example Codex and gateway routes do not support it; see [how to choose an eligible model and check costs](docs/reference.md#fast-modes).                                                                     |
| `/agent-readiness [scope path]`                                    | Mine past commits, review feedback, and session steering history to propose a prototype-backed, inverse-pyramid refactor plan for agent-friendly architecture.                                                                           |
| `/agent-text-ablation [scope path]`                                | Audit unstructured agent-facing docs/rules/skills, replace enforceable claims with code/lints/tests, and run a blinded A/B/C ablation to prune prose that fails to earn its context window.                                              |
| `/bug-history-property-tests [scope path or git range]`            | Mine past bug fixes and reverts by root-cause class and write generalized property or invariant tests proven to fail pre-fix and pass on `HEAD`.                                                                                         |
| `/github-open-issues-prs [owner]`                                  | Audit open issues and PRs in non-archived public non-fork repos owned by the account. For an explicitly named user, also find all their authored issues and PRs across non-archived accessible repos, including private repos and forks. |
| `/implicit-invariants [scope path or subsystem]`                   | Discover implicit invariants and hidden state machines, formally prove them or produce failing counterexamples, and visualize critical flows.                                                                                            |

The kit also names sessions so you can find them later, provides `calculator` for 40-digit decimal arithmetic and statistics, and resizes images sent to Claude to fit Anthropic's limits. It refuses shell commands that contain backtick command substitutions or unisolated `tmux kill-server` calls. `/draft`, `/ambitious`, `/unreasonable`, `/ste`, `/xqc`, and `/side-question` send your request and session context to the [configured writer or its default providers](docs/reference.md#writer-provider-model-and-thinking) before you see the result (the writer may use a different provider from your active session); `/reframe` always uses your active session model and thinking level directly.

[`watch_video`](docs/reference.md#video-analysis) inspects local clips on supported models or delegates video analysis to a configured model.

See the [reference](docs/reference.md#bundled-extensions) for each extension's behavior and settings.

## What setup installs

Complete core is the set of public packages I run on every device. Each one is an independent repository; none depends on the kit.

| Package                                                                            | Provides                                                                                 |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`pi-subagents`](https://github.com/fitchmultz/pi-subagents)                       | Delegation to child sessions, saved child runs, and messaging between local sessions     |
| [`pi-apply-edits`](https://github.com/fitchmultz/pi-apply-edits)                   | File edits: `apply_patch`, `replace_text`, and `write_files`                             |
| [`pi-posthorse`](https://github.com/fitchmultz/pi-posthorse)                       | Context rollover without a model-written summary, task notes, and history search         |
| [`pi-agent-browser-native`](https://github.com/fitchmultz/pi-agent-browser-native) | Browser automation and web search. Needs the separate `agent-browser` command-line tool. |
| [`pi-mcp-adapter`](https://github.com/fitchmultz/pi-mcp-adapter)                   | MCP servers as searchable Pi tools that load only when a task needs them                 |
| [`pi-agent-skills`](https://github.com/fitchmultz/pi-agent-skills)                 | Skills for review, QA, diagrams, handoffs, and Pi development                            |

[`macuse`](https://github.com/fitchmultz/macuse) is an optional macOS package. Its signed Swift helper, `MacuseHelper.app`, controls native apps through macOS Accessibility and captures windows through ScreenCaptureKit. See the [installation and permissions guide](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md) before you install it.

The [setup manifest](setup-manifest.json) is the source of truth for this list. It uses the Git sources I run. Several packages also publish to npm and document that channel in their own READMEs. Pi treats npm and Git as different packages, so install only one channel for each package.

## Settings

Setup offers the startup provider and model as one choice. You can select the other [settings](examples/settings.json) and context windows individually. Setup keeps your existing values unless you select a change.

| Setting               | Choice                                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Model routes          | Astra through a ChatGPT subscription defaults to `high` thinking. Setup offers only routes verified outside project scope. |
| `images.autoResize`   | `false` sends source images at full detail. The Claude image guard still applies.                                          |
| `compaction`          | Reserve 64,000 tokens and keep 30,000 recent tokens. With Posthorse, these values set where context rolls over.            |
| `modelContextWindows` | Review each route's [context budget](docs/pi-setup.md#long-tasks-and-context) and long-context pricing before applying it. |
| `defaultTools`        | Turns on Pi's built-in `codemode`, `tool_search`, `grep`, `find`, and `ls`.                                                |
| `compactView`         | Optional. Needs a Pi runtime that documents compact view; Fitch Pi does.                                                   |

Use `/reload` after a settings change. See the [reference](docs/reference.md#settings-example) for details.

## Limits and safety

Fast modes can increase provider charges. Read the [fast-mode reference](docs/reference.md#fast-modes) before you turn one on. Installing the kit turns none of them on.

Extensions run with your operating-system permissions. Project trust and working agreements do not create a sandbox. Choose trust settings for your environment.

Your provider and service logins stay yours. The kit contains no credentials, private endpoints, browser profiles, or sessions, and setup does not read them. Setup does not patch or replace Pi.

## Documentation

- [How I use Pi](docs/pi-setup.md): the setup, one task from start to finish, and the reasons behind the structure.
- [Reference](docs/reference.md): bundled extensions, fast modes, the setup manifest, and settings.
- [Development](docs/development.md): local checks and CI.
- [Changelog](CHANGELOG.md): version history.

## License

[MIT](LICENSE).
