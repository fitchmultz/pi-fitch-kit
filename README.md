# pi-fitch-kit

Fitch Kit adds shortcuts to [Pi](https://pi.dev) for writing better prompts, saving drafts, and answering questions while Pi works. It also includes an optional guided setup for the extensions and settings I use.

![The kit loads session tools into Pi, which uses selected public extensions, task-specific skills, and optional authenticated MCP services.](.github/readme/kit-overview.png)

## Install and try it

Use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.9.0 or later with Node.js 26.13.1+ (Node 24 remains within the declared range but is not CI-qualified). If you’re new to Pi, [install it](https://pi.dev) and sign in to a provider first.

Run these commands in your shell:

```sh
pi install git:github.com/fitchmultz/pi-fitch-kit
pi
```

In the Pi editor, try:

> /draft Find out why the checkout test fails on Linux but passes on my Mac.

Review the rewritten request before sending it. To ask about the current task without adding to the main conversation, try:

> /side-question Which tests cover checkout retries?

## Everyday shortcuts

- Use `/draft` for a clearer request, `/ambitious` for more conviction and a bolder approach, or `/unreasonable` for more exacting execution and proof.
- Use `/reframe` for a compact, specialist rewrite or `/reframe-ambitious` for both specialist precision and a bolder approach. Both show the rewrite and your original wording together before you send.
- Press **F8** to answer a pending question, or use `/grill-me on` to have Pi ask one question at a time before starting.
- Save an unfinished draft with **Ctrl+Shift+S** and restore it with **Ctrl+Shift+R**.
- Use `/ctx` to see what’s filling the context window, `/copy-message` to find an earlier reply, and `/clean-footer` to switch footers.
- Press `Ctrl+Shift+A` or run `/tts` to hear the latest reply or stop playback. [Text-to-speech](docs/reference.md#text-to-speech) sends the spoken text to Google through your configured route. Automatic readout is off by default.
- Ask Pi to calculate statistics or review a project with one of the [audit prompts](docs/reference.md#command-guide).

The kit also gives agents and subagents the [local date](docs/reference.md#local-date), names sessions, resizes images for Claude, blocks backtick command substitutions and unisolated `tmux kill-server` calls, and [steers recursive searches to dedicated tools](docs/reference.md#search-guard).

## Optional guided setup

The kit works without setup. To add other packages, start `pi --no-approve` in your shell so project extensions can’t influence the model check. In the Pi editor, run `/fitch-setup`. Review the plan and choose packages and settings before anything changes. Restart Pi after installation. Use `/fitch-setup verify` for a read-only check.

| Package                                                                            | Provides                                                                                                              |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`pi-subagents`](https://github.com/fitchmultz/pi-subagents)                       | Delegation to child sessions, saved child runs, and messaging across devices, Pi, Claude Code, Codex, and Antigravity |
| [`pi-apply-edits`](https://github.com/fitchmultz/pi-apply-edits)                   | File edits: `apply_patch`, `replace_text`, and `write_files`                                                          |
| [`pi-posthorse`](https://github.com/fitchmultz/pi-posthorse)                       | Context rollover without a model-written progress summary, task notes, and history search                             |
| [`pi-agent-browser-native`](https://github.com/fitchmultz/pi-agent-browser-native) | Browser automation and web search. Needs the separate `agent-browser` command-line tool.                              |
| [`pi-mcp-adapter`](https://github.com/fitchmultz/pi-mcp-adapter)                   | MCP servers as searchable Pi tools that load only when a task needs them                                              |
| [`pi-agent-skills`](https://github.com/fitchmultz/pi-agent-skills)                 | Skills for review, QA, diagrams, handoffs, and Pi development                                                         |

On macOS, [macuse](https://github.com/fitchmultz/macuse) optionally adds native app control. Setup uses [Git sources](setup-manifest.json). If you already installed a package such as `pi-apply-edits` from npm, don’t install a second copy from Git.

## Compatibility and costs

The package supports six Pi hosts across three runtime surfaces (see the [compatibility matrix](docs/reference.md#target-compatibility)):

- **Coding-agent hosts (official Pi and Fitch Pi):** install the Pi package (`package.json#pi`) for all 18 individually toggleable extensions, prompts, and the `calm` theme. Setup capability-gates Fitch-only settings (`compactView`, `toolExposure`, and built-in `change_dir`).
- **Pi Durable hosts (official `@earendil-works/pi-durable` and Fitch Pi `packages/durable`):** import `@fitchmultz/pi-fitch-kit/durable` for `createFitchKitDurableExtension` or individual builders for the calculator, Bash guards, [Fast modes](docs/reference.md#fast-modes), Claude image resizing, local date, and Gemini cache telemetry.
- **Pi Roam hosts (official `@earendil-works/pi-roam` and Fitch Pi `apps/roam`):** install the [Roam plugin](docs/reference.md#roam-plugin) directly from the Git repository root. Answer questions and manual handoffs inline or in the Inbox, name sessions, and configure the calculator and Bash guards in **Fitch Kit settings**.

Apple Silicon macOS, Linux, and Android/Termux are tested. Windows support is best-effort; please file an issue or PR for Windows bugs. Setup checks each package’s requirements, which can be higher than the kit’s. Extensions run with your operating-system permissions.

[Writing commands](docs/reference.md#prompt-writing-commands) send your request and session context to a model before review. The [writer can use another provider](docs/reference.md#writer-provider-model-and-thinking); `/reframe` and `/reframe-ambitious` use the active session model and thinking level. [Fast modes](docs/reference.md#fast-modes) depend on the provider, can cost more, and are off by default.

## More docs

- [How I use Pi](docs/pi-setup.md) and [example settings](examples/settings.json)
- [All commands and settings](docs/reference.md) · [Development](docs/development.md) · [Changelog](CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](AGENTS.md) for the architecture map, invariants, and verification commands.

## License

[MIT](LICENSE).
