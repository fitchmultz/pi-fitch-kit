# Reference

Behavior and configuration for [pi-fitch-kit](../README.md). Start with the README for installation. Read [How I use Pi](pi-setup.md) for the workflow around these pieces.

The kit runs on official Pi and [Fitch Pi](https://github.com/fitchmultz/pi) through public extension APIs. It does not patch Pi.

## Requirements

Requires Pi 1.9.0 or later. Apple Silicon macOS and Linux are actively tested, as is native Android/Termux. Windows (`win32`) support is best-effort and is not tested in CI. If you encounter a Windows issue, please file an issue or open a PR.

## Command guide

Use `/fitch-setup` to preview package and settings changes, or `/fitch-setup verify` to check without making changes. See [setup](#setup) for the manifest. The last five entries below are [audit prompt templates](../prompts/audit), not extension commands.

| Command                                                            | Use                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/draft <text>`                                                    | Rewrite a request in a separate dialog. Review the result before you accept it.                                                                                                                                                          |
| `/answer` or F8                                                    | Open the oldest [pending question](#questions-and-grill-mode) without interrupting Pi’s work. Press F8 again to answer later.                                                                                                            |
| `/ambitious <text>`                                                | Rewrite a request to aim higher: the outcome, expert methods, justified targets, and runnable verification.                                                                                                                              |
| `/unreasonable <text>`                                             | Rewrite a tentative request as a forceful mandate with stronger methods and proof. It adds no scope or permissions.                                                                                                                      |
| `/ste <text>`                                                      | Rewrite a request into ASD-STE100 Issue 9 Simplified Technical English. Keeps code, paths, flags, and constraints intact.                                                                                                                |
| `/reframe <text>`                                                  | Rewrite a request with precise domain vocabulary using the active session model. Keeps intent, scope, and constraints intact.                                                                                                            |
| `/xqc <text>`                                                      | Turn a request into a hyped, profane xQc-style voice prompt. Review, tweak, or copy it before sending.                                                                                                                                   |
| `/side-question <text>`                                            | Ask a question with session context. The answer stays outside the main conversation.                                                                                                                                                     |
| `/stash [text]`, `/stash-list`                                     | Stash and restore editor drafts per working directory (`Ctrl+Shift+S` to stash, `Ctrl+Shift+R` to restore or pick).                                                                                                                      |
| `/copy-message [latest\|N] [--with-meta]`, `/copy-user`            | Search, preview, and copy session messages or the most recent user message to the clipboard.                                                                                                                                             |
| `/ctx`                                                             | See how prompts, tools, and conversation use the context window.                                                                                                                                                                         |
| `/grill-me [on\|off\|status]`                                      | Turn on one blocking question at a time before work starts.                                                                                                                                                                              |
| `/clean-footer`                                                    | Switch between the compact footer and Pi's built-in footer.                                                                                                                                                                              |
| `/fast`                                                            | Toggle shared OpenAI priority. See [fast modes](#fast-modes) for provider support and costs.                                                                                                                                             |
| `/codex-fast status`, `/anthropic-fast status`, `/xai-fast status` | Check the fast-mode setting for each provider.                                                                                                                                                                                           |
| `/google-tier status`                                              | Check the shared Google request tier. See the [fast-mode reference](#fast-modes).                                                                                                                                                        |
| `/ultrafast status`                                                | Check OpenAI Ultrafast. The example Codex and gateway routes do not support it; see [how to choose an eligible model and check costs](#fast-modes).                                                                                      |
| `/agent-readiness [scope path]`                                    | Mine past commits, review feedback, and session steering history to propose a prototype-backed, inverse-pyramid refactor plan for agent-friendly architecture.                                                                           |
| `/agent-text-ablation [scope path]`                                | Audit unstructured agent-facing docs/rules/skills, replace enforceable claims with code/lints/tests, and run a blinded A/B/C ablation to prune prose that fails to earn its context window.                                              |
| `/bug-history-property-tests [scope path or git range]`            | Mine past bug fixes and reverts by root-cause class and write generalized property or invariant tests proven to fail pre-fix and pass on `HEAD`.                                                                                         |
| `/github-open-issues-prs [owner]`                                  | Audit open issues and PRs in non-archived public non-fork repos owned by the account. For an explicitly named user, also find all their authored issues and PRs across non-archived accessible repos, including private repos and forks. |
| `/implicit-invariants [scope path or subsystem]`                   | Discover implicit invariants and hidden state machines, formally prove them or produce failing counterexamples, and visualize critical flows.                                                                                            |

## Bundled extensions

### Footer

[`clean-footer`](../extensions/clean-footer.ts) highlights the session name alongside the model, thinking level, context usage, and latest prompt cache hit rate. The provider drops out first. In narrow panes the name can move to a status row or shorten with an ellipsis. It gets its own line only when no row has room for a readable name. The footer omits the working directory, repository, branch, and cumulative counters. Use `/cwd` to check the current directory with Fitch Pi or the working-directory extension.

Extension statuses wrap as whole items unless an item exceeds the pane width. Resizing, theme switches, and status changes don't rescan session history. `/clean-footer` switches between this layout and Pi's built-in footer.

`/clean-footer` sets the footer for the running Pi instance; toggles are not saved. Startup, reload, new, fork, and in-process resume start with the compact footer, and `/tree` leaves the current choice alone.

### Local date

[`local-date`](../extensions/local-date.ts) gives agents and subagents the calendar date on the machine running Pi (`YYYY-MM-DD`). Pi sends it as hidden runtime metadata, explicitly labeled as neither user input nor authorization. No shell command or extra model request is needed.

The first request includes the date. After local midnight, the next request appends the new date without changing the system prompt, tool declarations, or earlier messages. This also works during a tool loop. Reopening or forking a session reuses the date already in context; if compaction removes it, Pi supplies it again.

### Session naming

[`session-name`](../extensions/session-name.ts) provides the `name_session` tool and inert session-name metadata that keep `/resume` searchable: sessions keep their name across subtasks and follow-ups within the same workstream, while renaming when a session pivots to a different primary project or goal. It preserves coordinator and numbered subagent identities unless the user confirms their removal. When useful tools are already needed, naming joins the same tool-call batch rather than requiring a naming-only model round. Naming does not force that batch to run one call at a time: siblings stay parallel whenever Pi's native batch is otherwise parallel (Pi's default, unless another tool in the batch or the agent's `toolExecution` option is sequential). Only naming calls wait for one another, so each one checks the name its predecessor left and a cancelled batch applies no queued rename. A sibling tool may open its own dialog during a protected-name confirmation; Pi's native dialog stack shows the confirmation again when that dialog closes. Text-only tasks still receive names; unrelated work must not be invented to batch naming. This guidance works on official Pi and the Fitch runtime. Name metadata is stored as append-only conversation messages at native run/turn boundaries, not injected near the start of every request. Enabling naming and subsequent renames preserve the previous prompt prefix. A cached backward boundary walk stops at the first compaction (and reconciles committed retain-none drafts on the next request); supplied native request messages still own recovery placement. Native branch projection prevents duplicate metadata across reloads and restores the current name after compaction or tree navigation. Official Pi and the maintained Fitch runtime use the public lifecycle and compaction path, including truthful metadata on the first in-run request after retain-none compaction. Naming preserves other extensions' boundary drafts and continuation decisions. When recovery is needed after those drafts commit, its saved metadata stays at its originally submitted position in later requests, including after rename or reload.

### Setup model check

[`setup-models`](../extensions/setup-models.ts) provides `fitch_setup_models` for `/fitch-setup` to check requested routes in the running session and whether Pi ships built-in working-directory support. `available` describes this session. `sessionOnly` flags routes using a runtime authentication override such as `--api-key`. The check uses Pi's registry and provider status without reading credentials, making network calls, or starting another Pi process.

### Calculator

[`calculator`](../extensions/calculator.ts) provides the `calculator` tool for deterministic 40-significant-digit decimal arithmetic, scientific functions (`sin`, `cos`, `tan`, `atan2`, `expm1`, `log1p`, `hypot`), factorials (`0–1000`), and sparse exact statistics (`sum`, `mean`, `median`, `stdev`, `stdevs`, `roundTo`, `percent`), returning a single decimal string or a flat array of decimal strings with bounded expression depth, work budgets, and 50 KiB output size.

### Draft stash

[`stash`](../extensions/stash.ts) provides `/stash [text]`, `/stash-list`, `Ctrl+Shift+S`, and `Ctrl+Shift+R` (configurable in `pi-stash.json`). It stores up to ten editor drafts per active working directory in `pi-stash/<hash>.json`.

Like standalone `pi-stash` 0.4.17, each writer takes the lock by atomically creating `<hash>.json.lock` with `mkdir`. It rereads the drafts, applies the change, and atomically replaces the stash file. It releases the lock with `rmdir`, even if the update fails.

The kit retries a busy lock 50 times, waiting 20 ms asynchronously between attempts. It never removes a lock because of its age: the owner might be paused. If the lock is still busy after about one second, the command reports the lock path and leaves the editor unchanged. If a crash left the lock behind, close every Pi process using that agent directory, then remove only the affected empty `<hash>.json.lock` directory. Keep the JSON stash file and any temporary draft files.

The picker supports keyboard and mouse wheel and click selection, `Ctrl+D` to delete one draft, and `Ctrl+X` to clear all drafts. Stash imports legacy session-entry drafts without hydrating archived images on Fitch Pi.

### Message copy

[`copy-message`](../extensions/copy-message.ts) copies text on macOS and Linux and checks that it reached the clipboard. `/copy-message latest` and its aliases `last` and `newest` use Pi's active context, including context edits and compaction. The picker, `/copy-message N`, and `/copy-user` read the stored branch with `{ images: "defer" }` so Fitch Pi does not load archived images. Pass `--with-meta` to include the role and timestamp.

In the picker, search or filter (`Ctrl+U`, `Ctrl+A`, `Ctrl+T`, `Alt+C`), peek (`Tab`), or toggle metadata (`Alt+M`). The visible list stays in place when you click a message.

### Questions and grill mode

[`ask-question`](../extensions/ask-question.ts) provides `ask_question` in the TUI and RPC clients. It accepts one `question` or a `questions` list, with optional `options` and `multiSelect`. The first option is the recommendation, and you can type a custom answer. Codemode can also call it. Without a UI it returns an error.

- **Wait** (default, `delivery: "wait"`): Pi opens the form and waits. After 10 minutes without interaction, Pi reports that you’re away. Silence or cancellation never answers a question or grants approval.
- **Answer later** (`delivery: "steer"`): Pi leaves your editor free and can continue independent, authorized work. Click the pending question in fullscreen mode, press F8, or run `/answer` (also available in RPC). F8 puts the form away without sending anything. Esc on the choices cancels the question. A reply or cancellation steers Pi at the next opportunity or starts a turn if Pi is idle.
- **Dismiss** (`ask_question({dismissId:"<request id>"})`): If Pi no longer needs your input, it can withdraw a pending request using the ID returned by `steer`. This closes only that request on the current branch, including an open form, without sending an answer or granting approval. A reply you’ve already submitted stays queued.
- **Manual step** (`handoff: true`): Pi waits for you to do something, such as signing in on another device. Send a single `question` with the instructions, without choices or `steer`. Choose **Done** or **Unable to complete**, then press Enter to send an optional note or leave it blank. The normal wait timeout applies. The remote answer bus cannot complete this step.

Pending questions have no timer. `/answer` opens the oldest one on the current session branch. F8 and intervening blocking questions preserve unfinished answers in memory. Returning to a branch, resuming Pi or reloading restores unanswered questions from the journal, without unsent drafts. A fork does not inherit them. An interrupted reply that never reached the conversation leaves the question open.

When Codemode or another tool asks a question, the kit saves the completed answer or pending request ID in the session journal. This lets extensions recognize your decision even if the script leaves it out of its output. The journal entry doesn’t add a second message to the conversation.

Set `PI_ANSWER_KEY` to `f1` through `f12` to change the shortcut, or `off` to use only the command and mouse. PocketMux’s Answer action uses the default F8.

In the TUI, use Page Up, Page Down, or the mouse wheel to scroll. Click an option or use the arrow keys and Enter. Ctrl+O lets you read the conversation. In that view, Ctrl+O or Esc returns to the question and a separately bound tool-output shortcut still works.

Remote answers retain the [standalone protocol limits](https://github.com/fitchmultz/pi-ask-question/blob/d4ffe19e75c9dadaf2210b0ceba50d00daf92313/extensions/lib/types.ts#L49-L57): 16,384 UTF-16 code units per answer and 1,024 accepted requests per prompt. The runtime retains the [latest 1,024 receipts](https://github.com/fitchmultz/pi-ask-question/blob/d4ffe19e75c9dadaf2210b0ceba50d00daf92313/extensions/lib/question-observer.ts#L136-L141) for lookup.

`/grill-me [on|off|status]` asks one blocking question at a time before committing to a plan. The setting follows the session branch.

### Context breakdown

[`ctx-info`](../extensions/ctx-info.ts) shows the system prompt, tool definitions, and conversation in `/ctx` in Pi's terminal interface. Press `e` to expand the rows. Counts are estimates. Before the first request, the command previews the active tool definitions, including built-in Codemode description overhead, and system sections from participating extensions. After a request, it can use the prepared prompt and declarations, including `reply_style` and Posthorse guidance.

### Reply styling

[`emphasis`](../extensions/emphasis.ts) colors bold text, adds icons to known labels, and draws status pills such as `[[Passed]]` in assistant replies. The styling does not change the stored Markdown. Set `PI_EMPHASIS_GUIDANCE=0` to disable the TUI's reply-style guidance, `PI_EMPHASIS_PILL_ICONS=0` to omit icons, or `PI_EMPHASIS_ROUND_CAPS=0` for square pills. `PI_EMPHASIS_COLOR` changes the bold text theme token (default: `mdLink`). A headless fork carries forward the exact reply-style guidance it inherited. A fresh headless session omits it.

Run `/fitch-setup` to remove archived standalone copies before using the bundled extensions. Disable a bundled extension separately with a package filter such as `-extensions/emphasis.ts`.

### Video analysis

[`watch_video`](../extensions/watch-video.ts) stays directly available across all models, including in Codemode. Pass a path relative to Pi's working directory, an absolute path, or a `~/` path, plus optional focus and analysis controls:

| Parameter     | Default                                | Purpose                                                                                                                                                           |
| ------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`        | _(required)_                           | Local video path (relative, absolute, or `~/...`).                                                                                                                |
| `question`    | Timestamped summary prompt             | Focus prompt for visual, text, and audio analysis.                                                                                                                |
| `start`/`end` | unset (full clip)                      | Gemini static clip bounds in seconds (`12.5`) or `MM:SS` / `HH:MM:SS`.                                                                                            |
| `fps`         | Astra: automatic; Gemini static: 1 FPS | Native Astra: set the rate for each frame read up to the source FPS (e.g. 60 or 120). Gemini static: `(0, 24]`.                                                   |
| `resolution`  | `"high"` on Gemini 3/4                 | Per-frame detail: `"high"` (280 tokens/frame) for dense text, code, or small UI elements; `"low"` (70 tokens/frame) for general scenes.                           |
| `layers`      | unset (`["frames", "audio"]`)          | Static content layers (`"frames"`, `"audio"`, `"transcript"`) on Gemini 4 and supported 3.5+ models.                                                              |
| `processing`  | `"auto"` on supported routes           | Let Gemini choose a single pass (`"static"`) for short clips or timeline navigation (`"agentic"`) for longer recordings, or specify either mode.                  |
| `thinking`    | `"medium"` _(delegated only)_          | Delegated reasoning level: `"low"`, `"medium"`, `"high"`, or `"xhigh"`.                                                                                           |
| `model`       | unset (native or best fallback)        | Bare model ID (e.g. `"gemini-4-hydrogen"`, `"gemini-4-neon"`, `"gemini-4-carbon"`) or exact `provider/id`. Passing `model` on a native session delegates cleanly. |

Gemini 4 and supported Gemini 3.5+ models default to `"auto"` on direct Google and Cloudflare AI Gateway's Google AI Studio routes. Setting `start`, `end`, `fps`, or `layers` selects static processing; don't combine these with `"auto"` or `"agentic"`. Use `processing: "static"` to keep small clips inline. Native Vertex AI uses static processing. Only explicit options are saved in the session journal; switching models reapplies the new route's defaults.

When `model` is omitted and the active model and endpoint pair natively supports inline video (and the call is not from a nested Codemode script), `watch_video` validates route capability for any requested options, attaches clips inline or via the [Gemini Files API](https://aistudio.google.com/docs/files) on supported Google routes, records only a lightweight file reference and option metadata in the session journal, and splices the video into the main conversation's provider requests (filtering Google Interactions delta payloads to clips present in the delta and enforcing full-request inline byte caps at send time). If conversation growth pushes an inline clip past the route's inline byte cap in a full-replay payload, or if the session switches to a model/route that cannot carry that clip or its options (or the source file is removed after cache eviction), the request replaces or annotates the tool result with an explicit omission notice so the model never answers blind.

On Fitch Pi with client video support, GPT-6.3 Astra reads local videos in-session through the OpenAI Responses API with an API key, either directly or through Cloudflare AI Gateway's `/openai` route. Install `ffmpeg` and `ffprobe` on `PATH`. If either is missing, the call delegates when a video route is available. Otherwise it tells you to install the decoders. Astra fetches metadata, frames, and audio as needed. Setting `fps` overrides Astra's sampling rate for each interval it requests. For frame-by-frame inspection, set it at least as high as the fastest part of the recording and use short intervals. Clipping, layers, and resolution controls are Gemini-only. Media stays out of the session journal; older slices can be read again while the source file is still available. ChatGPT sign-in (including rotation), Codex, Azure, and Pi hosts without the client-video protocol use delegated analysis.

If a single native-resolution frame exceeds the request budget, `watch_video` returns the first full-resolution PNG tile and gives Astra the remaining `frames.crop` coordinates. Astra reads them one per turn at the same timestamps, without resizing or lowering FPS. The decoder converts the whole frame to the PNG color format before cropping so adjacent tiles meet without gaps or color shifts. A tile covers only part of the frame; inspect each region before reporting full coverage.

When the active model does not natively support video, when called from a nested Codemode script, or when `model` is passed explicitly, `watch_video` delegates across configured video-capable routes (`google/gemini-4-hydrogen` preferred with `"medium"` reasoning by default, honoring `/google-tier` on eligible direct Google calls outside headless delegated children, and advancing past routes that reject the file's format, options, or inline size cap). Gemini Files API uploads are cached per session by `(path, size, mtime, endpoint, auth)` with in-flight deduplication so parallel or multi-pass zoom-in calls share one active URI without re-uploading, automatically recover once if a cached URI expires, re-upload cleanly across auth switches or session forks/resumes, and issue best-effort `DELETE` cleanup on poll failure/abort and session shutdown.

If every delegated route rejects the file or its options, `watch_video` reports the highest-priority route’s reason. For example, if the clip exceeds Hydrogen’s inline limit and a later route lacks `layers` support, you’ll see the size limit and can trim or compress the clip.

If Gemini Interactions closes the stream before completion, delegated analysis moves to the next eligible route with the same video options. An exact `provider/id` pins the route. If no eligible route remains, `watch_video` reports the interruption.

Verified native-video model and endpoint pairs:

| Route                                                                                                                                                                                                         | Models                                                                                                                                                                   | Default inline request cap                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Gemini API](https://aistudio.google.com/docs/video-understanding), including the [Cloudflare Google AI Studio gateway route](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/) | Gemini 2.5 Flash, Flash-Lite, and Pro; Gemini 3-series Flash, Flash-Lite, and Pro; Gemini 4 Argon, Carbon, Hydrogen, and Neon; `gemini-pro-latest`; Gemini Robotics ER 2 | 100 MB direct; 32 MiB via Cloudflare ([Pi's gateway budget](https://github.com/fitchmultz/pi/blob/a10a7a5e056d7bf1aee7dde5cbe29702ccfc9170/packages/ai/src/api/cloudflare.ts#L27-L35))                                                                                                                                                                    |
| [Google Vertex AI](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/video-understanding#api-endpoint-and-context-window-limits)                                             | Eligible Gemini models on the native Vertex route                                                                                                                        | 256 MB direct, using the [Gemini 2.5](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/2-5-pro) and Gemini 3+ GenerateContent inline-part limit as a budget for the encoded request. 32 MiB via Cloudflare. Google's separate 256 MiB compressed Interactions limit does not apply to the kit's Vertex GenerateContent route. |
| [Amazon Bedrock Converse](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_VideoSource.html)                                                                                               | Amazon Nova Lite, Pro, Premier, and Nova 2 Lite                                                                                                                          | 25 MB                                                                                                                                                                                                                                                                                                                                                     |
| [Alibaba Model Studio](https://www.alibabacloud.com/help/en/model-studio/vision) Chat Completions                                                                                                             | Qwen VL and Omni models with inline video                                                                                                                                | 10 MB                                                                                                                                                                                                                                                                                                                                                     |
| [Moonshot](https://platform.kimi.ai/docs/api/chat) Chat Completions                                                                                                                                           | Kimi K3 and K3.1 Pro                                                                                                                                                     | 100 MiB, bounded by the [documented file limit](https://platform.kimi.ai/docs/api/files-upload)                                                                                                                                                                                                                                                           |
| [Z.ai](https://docs.z.ai/api-reference/llm/chat-completion) Chat Completions                                                                                                                                  | GLM-5.3-Flash/FlashX and GLM-4.5V                                                                                                                                        | 200 MB                                                                                                                                                                                                                                                                                                                                                    |
| [Fireworks](https://docs.fireworks.ai/guides/video-audio-inputs) Chat Completions                                                                                                                             | GLM-5.3-Flash                                                                                                                                                            | Uses `model.inputLimits.maxRequestBytes` if set, up to Node's local base64 and JSON string ceiling ([`buffer.constants.MAX_STRING_LENGTH`](https://nodejs.org/api/buffer.html#bufferconstantsmax_string_length)). Without a configured limit, only the local ceiling applies before sending.                                                              |
| [MiniMax](https://platform.minimax.io/docs/api-reference/text-chat-anthropic) Anthropic-compatible Messages                                                                                                   | MiniMax M3 and M3.1 Flash                                                                                                                                                | 64 MB                                                                                                                                                                                                                                                                                                                                                     |

Image support alone does not qualify for native in-context video. Auto and batch routes, retired or specialized image-generation and classifier models, and local proxies use delegated analysis instead. Fitch Pi supports native video over API-key Google Interactions on Gemini 4 Argon, Carbon, Hydrogen, and Neon (plus `gemini-pro-latest`). Official Pi uses GenerateContent for ordinary API-key Google models. Both hosts support `/login google-ai-ultra`, but that subscription uses stateless Interactions (`:createPerUserQuota`), not the API-key Files API or native video route. When Google AI Ultra is selected, `watch_video` delegates to a separately configured video-capable model.

The tool checks both the extension and file signature (probing the file header without loading oversized clips into memory). It recognizes MP4/M4V, MOV, WebM, MPEG/MPG, AVI, MKV, WMV, 3GP, and FLV. Exact formats depend on the route. MP4 has the widest support. A configured `inputLimits.maxRequestBytes` can lower a provider cap or set a cap for Fireworks. Inline video needs about four encoded bytes per three file bytes, plus the question and request fields. Direct Google (`generativelanguage.googleapis.com`) and Cloudflare AI Gateway (`/google-ai-studio`) use the Gemini Files API for clips over the inline cap and for all `"auto"` and `"agentic"` clips, up to 2 GB. This keeps video bytes out of agentic processing signatures. On Cloudflare, upload setup, status checks, and cleanup go through the gateway; the video streams directly to Google's resumable upload URL. On other routes, including Vertex AI, trim or compress oversized clips before retrying.

**Bedrock stream failures:** An upstream model can fail after Bedrock opens the stream with HTTP 200. When the stream event or Fitch Pi’s failure diagnostic reports an upstream 502, 503, or 504, delegated analysis can try the next eligible route. Official Pi 1.10.0 loses that status when the AWS SDK throws an exception before delivering the event. A 400 can even say `upstream returned HTTP 503`. Without a reported status, `watch_video` stops rather than sending the clip to another route based on the exception text.

Raw video bytes never enter the persisted `.jsonl` journal. On native-video routes, an in-memory cache bounded at 256 MB (matching Vertex AI GenerateContent's documented inline-part limit) plus a session-scoped Files API URI cache attaches the active context's clips at provider-request time until compaction rolls them out; on delegated routes, the clip goes only into a separate delegated request, returns text plus file size, media type, transport, thinking, and model metadata, and adds completed model usage to the session's totals. Your provider and gateway's own data-handling policies still apply.

### Fast modes

[`fast-mode`](../extensions/fast-mode.ts) owns shared per-user settings for four providers, plus an optional OpenAI override for one session. Installing or updating the kit never opts you into Ultrafast or changes the default model routes.

| Command                                            | Request policy                                                               | State                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| `/codex-fast [on\|off\|toggle\|status\|ultrafast]` | Shared OpenAI off, priority, or Ultrafast; only one at a time                | `openai-codex-fast.json`                    |
| `/fast`                                            | Toggle shared OpenAI priority                                                | `openai-codex-fast.json`                    |
| `/ultrafast [on\|off\|toggle\|status] [--session]` | Ultrafast toggle, shared by default; `--session` overrides only this session | The shared file, or native session metadata |
| `/ultrafast reset --session`                       | Clear this session's override and follow the shared mode                     | Native session metadata                     |
| `/anthropic-fast [on\|off\|toggle\|status]`        | Anthropic Opus fast mode                                                     | `anthropic-fast.json`                       |
| `/xai-fast [on\|off\|toggle\|status]`              | xAI priority                                                                 | `xai-fast.json`                             |
| `/google-tier [standard\|flex\|priority\|status]`  | Google request tier                                                          | `google-tier.json`                          |

State files live in the Pi agent directory.

Shared settings affect interactive and ordinary headless sessions sharing that directory. Non-interactive children launched by [pi-subagents](https://github.com/fitchmultz/pi-subagents) (`PI_INTERCOM_PARENT_SESSION_ID` with `!ctx.hasUI`) suppress shared OpenAI, xAI, Google, and Anthropic tiers. Interactive child panes (`ctx.hasUI`) still follow shared settings.

Anthropic splits caches by speed. A headless fork can keep Fast (`speed: "fast"`, 2× token rate) while the shared toggle is on and the host routes the request to the inherited `cacheSessionId` with caching enabled, even if the parent used `--no-session`. The latest reply (initially the copied parent reply) must record Fast and a cache read or write on the same provider and model within [Anthropic's cache lifetime](https://platform.claude.com/docs/en/build-with-claude/prompt-caching): five minutes from request start, or one hour for a recorded extended write. A reply from a fallback model does not qualify. Compaction, context edits, and branch summaries invalidate earlier evidence. Missing or expired evidence, a fresh request `sessionId`, or `cacheRetention: "none"` keeps the child at standard speed.

For OpenAI, an explicit `--session` override takes precedence over both the shared mode and delegated-child suppression; without one, the kit leaves the host's native tier alone. OpenAI, xAI, and Google settings apply to normal agent requests through Pi's payload hook (and delegated `watch_video` requests on direct Google routes reuse the same `/google-tier` policy). Built-in compaction and other bare registry/nested streams bypass that hook on the verified hosts and retain their native policy. Anthropic's provider override also covers eligible internal calls outside headless delegated children, but never requests Fast for provider summaries. Footers follow changes made in other sessions. Changing a setting does not retier requests already in flight.

#### OpenAI: priority and explicit Ultrafast

**Shared controls stay compatible with Fast.** `/codex-fast on` selects priority; `/codex-fast off` disables either shared kit mode. Blank `/fast`, or the existing `toggle` action, turns an enabled shared mode off and turns off into priority; none of those actions enables Ultrafast. Blank `/codex-fast` only reports status. Existing `enabled: true` state means priority, not Ultrafast. `/codex-fast ultrafast` remains a global alias with no `--session` form.

**Ultrafast is global by default.** `/ultrafast` with no arguments means `toggle`; `on` selects shared Ultrafast, `off` disables shared kit OpenAI tiers, and `toggle` changes shared Ultrafast to off or any other shared mode to Ultrafast. For example, `/ultrafast on` changes the shared setting like `/fast` does, while `/ultrafast on --session` affects only this session.

**Use `--session` for an override.** `/ultrafast on --session` stores `ultrafast`; `/ultrafast off --session` stores `off`, suppressing both kit priority and Ultrafast injection even when the shared setting is enabled. `/ultrafast toggle --session` changes effective Ultrafast to local off, or any other effective mode to local Ultrafast. Local off does **not** guarantee standard processing: native Auto or project defaults may still select a tier. Only `/ultrafast reset --session` clears the override and resumes the current shared setting; `reset` without `--session` is invalid.

An override takes precedence until cleared. It is saved in native session metadata and survives same-ID resume, reload, `/tree`, and compaction. Durability follows Pi's normal session saving, starting with the first user message; custom-only sessions are not yet restart-durable. Forks and new session IDs do not inherit it; they follow the current shared setting. Global `/fast` and `/codex-fast` commands never clear an override. `/ultrafast status`, including `/ultrafast status --session`, and the existing Fast status commands are read-only and show both shared and effective settings, including any mismatch. A shared change may therefore leave this session's effective setting unchanged.

The startup-only `--ultrafast` flag selects the **shared** mode; `--fast` selects shared priority. Both apply on a fresh launch, not again on reload, new, resume, or fork. When Fitch Pi marks a working session as restored (including `/restart`), the kit keeps the current shared setting. For example, if you launch with `--fast` and then run `/fast off`, restarting keeps Fast off.

Combining the flags, or requesting Ultrafast on an unsupported startup route, leaves state unchanged. In interactive Pi, the error blocks your messages only on OpenAI tier routes in that session. You can still send messages on other providers. The error survives `/reload` in the same session. Run `/codex-fast off` to turn off shared tiers or `/ultrafast off --session` to keep the shared setting and turn off tiers just here. New, resumed, forked and restored sessions do not inherit the error.

On an invalid fresh launch, headless Pi reports the error on stderr and exits with a nonzero status before making paid requests. Extension-sourced input is left unchanged, so recovery does not swallow queued extension messages. Startup and restored-Ultrafast notices disclose cost and entitlement requirements.

Non-interactive children launched by [pi-subagents](https://github.com/fitchmultz/pi-subagents) follow the delegated-child tier policy under [Fast modes](#fast-modes): shared OpenAI tiers remain suppressed (a child can still use its own explicit `--session` override); interactive child panes and ordinary headless Pi sessions still honor the shared settings and the startup flags.

Explicit Ultrafast enablement validates an eligible model and the native route **before writing** shared state or a session override, without switching models, credentials, or endpoints. Off and session reset remain available on unsupported routes.

If OpenAI rejects a kit-requested tier with `service_tier_not_allowed`, later requests on that branch omit the tier for the same provider and model. The kit learns from either a failed turn or a fallback diagnostic when Fitch Pi retries the turn at Standard. Pi owns any retry; the kit never changes Ultrafast to priority, forces Standard, or changes the saved preference.

The footer shows the paused tier, and the status command explains why. A successful OpenAI mode command, including reselecting the same mode, clears pauses on the active branch. Pauses survive `/reload` and resume on the same branch. `/tree` restores the pauses for the branch you select. New and forked sessions start without pauses.

The example settings start on `openai-codex`; none of their Codex or gateway routes can request Ultrafast. To try it without changing the defaults, authenticate `openai` with `OPENAI_API_KEY` or `/login openai` using an eligible ChatGPT account. Start `pi --model openai/gpt-6.2-sol`, then run `/ultrafast on --session`. If you installed `chatgpt-rotate` separately, you can select `chatgpt-rotate/gpt-6.2-sol` instead.

Ultrafast uses the four exact IDs in [OpenAI's Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode): `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, and `gpt-6.1-sol`. `gpt-6.3-astra` supports Fast (`service_tier: "priority"`) and does not support Ultrafast.

| Selected provider | Eligible route                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai`          | Native Responses at the global or US API endpoint. GPT-6.1 Sol also supports the [EU API endpoint](https://developers.openai.com/api/docs/guides/data-residency). |
| `chatgpt-rotate`  | Native global OpenAI Responses or ChatGPT Codex Responses. Rotation still chooses the account and backend; OpenAI decides that account's entitlement.             |

The kit never sends Ultrafast on direct `openai-codex` selections, Completions, Cloudflare AI Gateway, or other proxies. Direct `openai-codex` can still request priority. The footer shows `ultrafast requested` or `session ultrafast requested` only when the setting is active on a compatible route. Switching to an unsupported route hides the label without changing the saved setting or falling back to priority. Use `/ultrafast status` to see why the saved setting is inactive. Local off shows `session OpenAI tiers off` on routes that support kit priority.

The kit sends `service_tier: "ultrafast"` through Pi's stock `before_provider_request` payload hook on each eligible ordinary request whose serialized model is the selected model. It adds no OpenAI provider override, custom transport, or routing header. The hook exposes the selected session model, not an internal call's actual destination: custom code forwarding that agent's payload callback to a different provider or endpoint is unsupported. OpenAI supports HTTP streaming and strongly recommends WebSockets for this mode. The kit adds no transport: official Pi and Fitch Pi use HTTP streaming on the direct API route. Codex WebSockets are a different route, not a substitute for direct API support.

**GPT-6.2 Astra and GPT-6.2 Sol cost and access, checked 18 November 2026:** [OpenAI's pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast), the [GPT-6.2 Astra model documentation](https://developers.openai.com/api/docs/models/gpt-6.2-astra), and the [GPT-6.2 Sol model documentation](https://developers.openai.com/api/docs/models/gpt-6.2-sol) set Ultrafast for both models at **3× standard API prices through 28 February 2027 and 6× from 1 March 2027 (Pacific time)**. Per million tokens for `gpt-6.2-astra` at the 3× rate, requests with at most 272k input tokens cost $24 input, $1.20 cached input, $30 cache write, and $120 output; above 272k they cost $48/$2.40/$60/$180; at the 6× rate they cost $48/$2.40/$60/$240 and $96/$4.80/$120/$360. Per million tokens for `gpt-6.2-sol` at the 3× rate, requests with at most 272k input tokens cost $6 input, $0.30 cached input, $7.50 cache write, and $30 output; above 272k they cost $12/$0.60/$15/$45; at the 6× rate they cost $12/$0.60/$15/$60 and $24/$1.20/$30/$90. The [Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode) publishes no default token limit for either model: check your organization's rate limits. Ultrafast data residency is limited to the US.

**GPT-6 Astra cost and access, checked 29 September 2026:** [OpenAI's Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode) and [pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast) make Astra Ultrafast available to all API users at **6× standard API prices (3× Fast)**. Per million tokens, requests with at most 272k input tokens cost $60 input, $6 cached input, $75 cache write, and $300 output; above 272k they cost $120/$12/$150/$450. The [Astra model documentation](https://developers.openai.com/api/docs/models/gpt-6-astra) applies long-context pricing to the whole request. Initial Ultrafast limits are 500k tokens/minute for API tiers 1–3, 1M for tier 4, and 5M for tier 5. Processing supports global processing and US data residency only, not EU or other non-US regional inference. Astra's broad release is recorded in the [API changelog](https://developers.openai.com/api/docs/changelog).

**GPT-6.1 Sol cost:** [OpenAI prices Ultrafast](https://developers.openai.com/api/docs/models/gpt-6.1-sol) at **6× standard API prices**. All API users with model access can request it, subject to separate Ultrafast rate limits.

[Codex Ultrafast access](https://learn.chatgpt.com/docs/agent-configuration/speed) requires Pro $200 for GPT-6.2 Sol only, Pro $500 for all four models, or an eligible Enterprise/Edu workspace with Ultrafast enabled. These plan rules do not guarantee that a particular rotated request runs at Ultrafast. For GPT-6 Astra and GPT-6.1 Sol, Ultrafast consumes **8× included allowance** or **6× purchased credits/PAYG**. For GPT-6.2 Astra and GPT-6.2 Sol, the [speed multipliers](https://learn.chatgpt.com/docs/pricing?codex-pricing-speed=ultrafast#speed-multipliers) are **6× included allowance** and **3× purchased credits/PAYG through 28 February 2027, then 6×**. Activation, startup, and restored-Ultrafast notices disclose the costs and plan requirements.

**Native accounting is separate from this kit.** Official Pi sends the tier without adjusting its cost estimates. [Fitch Pi](https://github.com/fitchmultz/pi) estimates **6× for `gpt-6-astra` and `gpt-6.1-sol`**, and **3× through 28 February 2027 then 6× for `gpt-6.2-astra` and `gpt-6.2-sol`**, when a native terminal response confirms `service_tier: "ultrafast"`. A matching Pi version does not imply the same accounting. Provider billing remains authoritative.

Run `/ultrafast status` to see what OpenAI reported in the last reply observed for the current model and route while the setting was active. `ultrafast` confirms the reported tier, `default` reports Standard, and an absent or other value does not confirm Ultrafast. The observation is not saved and does not change the requested mode.

Priority continues to use `service_tier: "priority"` on `openai`, `openai-codex`, and the native OpenAI clone `chatgpt-rotate` supplied by `pi-chatgpt-sub-rotate`, plus gateway models whose IDs start with `gpt-` or are `o3`/`o4-mini` (including their exact `2025-04-16` snapshots). Gateway o-series eligibility follows OpenAI's [Fast pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=fast) and [o3](https://developers.openai.com/api/docs/models/o3) / [o4-mini](https://developers.openai.com/api/docs/models/o4-mini) documentation. Other gateway o-series and namespaced Workers AI models remain excluded. Local regression checks cover serialized requests and footer state; no live gateway o-series measurement is claimed. The priority footer reads `priority enabled`; notifications say `priority requests ON/OFF`. These describe request policy, not confirmed response handling.

#### Google Standard, Flex, and Priority

`/google-tier standard`, `/google-tier flex`, and `/google-tier priority` select the shared tier for `google/*` models using `google-generative-ai` or `google-interactions`. This includes the native GenerateContent route through Cloudflare AI Gateway. Google Vertex AI and other providers are unchanged. Google enforces each model's tier availability.

Both hosts support GenerateContent. Fitch Pi also uses Interactions by default for ordinary API-key `google` Gemini 4+ chat models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`). The `google-ai-ultra` subscription uses a separate Interactions route and is not affected by `/google-tier`.

Blank `/google-tier` and `/google-tier status` report the saved policy without changing it. A missing or invalid state file leaves native defaults unchanged; Google's default is Standard. Selecting Standard explicitly requests Standard. The choice survives restart, reload, resume, and new or forked sessions because it is shared, not session metadata. It does not change OpenAI, xAI, or Anthropic settings. Installation creates no Google tier preference.

On an eligible model, the footer shows `Google flex` or `Google priority` when Flex or Priority is active, and adds no footer status when Standard is active. These labels describe requested tiers, not confirmation from Google. Switching to another provider hides the label while retaining the preference.

The kit uses Pi's native payload hook on both routes:

- [GenerateContent](https://aistudio.google.com/api-reference/generate-content/stream-generate-content): The kit sets `config.serviceTier` on the SDK request. The SDK serializes it as `serviceTier`. Google reports the served tier in `usageMetadata.serviceTier`.
- [Interactions](https://googleapis.github.io/js-genai/release%5Fdocs/types/gaos_models_interactions_create-model-interaction.CreateModelInteraction.html): The kit sets `service_tier` at the top level of the request.

There is no Google provider override, custom transport, or gateway reconfiguration.

[Flex](https://aistudio.google.com/docs/flex-inference) costs half the Standard rate in exchange for slower, best-effort availability. Capacity errors retain Pi's normal retry behavior; the kit never upgrades Flex to paid Standard automatically. [Priority](https://aistudio.google.com/docs/priority-inference) costs more and can be served as Standard when Google's Priority limits are exceeded. For Gemini 4 Carbon, the [published price](https://aistudio.google.com/docs/pricing#gemini-4-carbon) is 1.8× Standard for Priority; other models can differ. Batch is a separate asynchronous job API, not a session tier.

Google recommends a client timeout of at least ten minutes for queued Flex requests. Both verified Pi hosts default `httpIdleTimeoutMs` to `300000` (five minutes), so Flex can time out while waiting for capacity. Pi's existing setting accepts `600000` for ten minutes. The kit leaves timeouts unchanged.

The kit does not calculate Google tier prices; monetary estimates depend on the host's native accounting of the **returned** tier (official Pi keeps catalog-rate estimates, and provider billing remains authoritative).

#### xAI priority

`/xai-fast` requests `service_tier: "priority"` on `xai` and gateway models whose IDs start with `grok-`. Gateway `grok-4.6` is live-verified to echo priority. Time-to-first-token is often unchanged when idle; the tier buys queue priority under load. The footer shows `fast` only while enabled on an eligible model. Reported cost is not request-doubled: Pi applies the 2× Responses multiplier when the response confirms priority (`grok-4.5`); Completions models including `grok-4.6` stay on catalog rates.

#### Anthropic Opus fast mode

`/anthropic-fast` requests Anthropic's research-preview fast mode for Opus 5.5, Opus 5, and Opus 4.8 at double the token price, with reported cost rates doubled to match. It is verified on this setup's Claude subscription OAuth route, where identical output ran roughly 2× faster. The footer shows `fast` only while enabled on an eligible model.

Anthropic fast mode cannot ride the stock hooks: pi-ai assembles `anthropic-beta` (OAuth identity and feature markers) inside its client after extension header hooks run and merges headers last-write-wins. A hook-written value would drop Pi's own markers. The extension therefore owns the `anthropic-messages` stream callback for exactly `anthropic` and `cloudflare-ai-gateway`, appending the mandatory beta at fetch time so `speed` and header travel atomically. Other Opus proxies such as `github-copilot` and `opencode` stay stock; caller-supplied `client` requests stay at standard speed.
Accepted caveats of owning that callback: do not combine it with another Anthropic or gateway provider override without reviewing both, since Pi merges registrations last-write-wins; start a fresh Pi process after disabling or removing it, because `/reload` does not clear model-runtime provider overrides; and revalidate it when upgrading Pi, since it depends on Pi's provider composition and header-merge behavior.

### Gemini 4 cache telemetry

The kit writes one local diagnostic row per Gemini 4 assistant turn on Google Interactions or GenerateContent. The default file is `~/.pi/agent/telemetry/gemini-cache-telemetry.jsonl` under Pi's active agent directory. Set `PI_GEMINI_CACHE_TELEMETRY_PATH` to write to another file, or exclude `extensions/gemini-cache-telemetry.ts` in the package's extension filters to stop collecting. The file is append-only; remove it when you finish the diagnostic window.

Rows record whether Pi built a continuation or full replay, HTTP statuses the provider hook reported, and Google's latest raw usage alongside Pi's normalized counts. A missing cached-token field is distinct from an explicit zero. The request fields describe the last payload seen by the hook; `attemptCount` counts payload builds, which may differ from network attempts. The missed-token estimate accounts for Gemini 4's 2,050-token trailing window on small follow-ups with a cache hit. Hashes and the estimate are diagnostic clues, not proof of server eviction. Errors and aborts do not replace the comparison baseline. Compaction, tree navigation, and starting a new extension instance clear it. If disk writes back up, the collector can drop rows and will not hold up session shutdown indefinitely.

The extension does not change requests, add journal entries, or log prompts, tool results, response text, or credentials. It keeps only counts, short hashes, route and session metadata, and the first 16 characters of the previous interaction ID.

### Image guard

[`anthropic-image-guard`](../extensions/anthropic-image-guard.ts) preserves full-resolution images for other models while resizing only Claude-bound images to Anthropic's inline limits, on every route that speaks `anthropic-messages` (direct, Cloudflare AI Gateway, proxies such as GitHub Copilot). Non-Claude models sharing that wire API keep their source images.

Pi's `images.autoResize` defaults to `true`, which shrinks every image to at most 2000×2000 pixels. I turn it off so models can inspect the original detail:

```json
{
	"images": {
		"autoResize": false
	}
}
```

Anthropic has stricter image limits. On [Fitch Pi](https://github.com/fitchmultz/pi), direct `anthropic` and `cloudflare-ai-gateway` Claude entries declare request-wide `inputLimits.images.maxDimension` / `maxBase64Bytes` (`8000` px single-image cap, `10` MiB base64, and `3000` px above 20 images), and `ModelRuntime` enforces that budget natively—so the kit skips its 2000×2000 context pass on those routes to avoid double-downscaling screenshots while retaining its 32 MB `fitClaudeRequest` payload ceiling. On Fitch Pi's other Claude proxy routes (`github-copilot`, `opencode`, `vercel-ai-gateway`) and on official Pi (where catalog entries declare only `maxPerRequest` and ingestion `resize`, which `images.autoResize: false` disables), the kit guard stays active and handles the Claude boundary directly instead of giving up source quality everywhere. When active, it runs only on Claude models over `anthropic-messages` across providers, reuses Pi's native image resizer with a bounded 128 MiB in-memory cache, and skips sources above 32 MiB of base64 (admitting newest images within a 64 MiB source budget while preserving saved originals). On the bundled direct Anthropic and Cloudflare routes and in writer calls, it also budgets complete serialized requests (including text and tool definitions) against Anthropic's 32 MB limit by resizing images further before omitting oldest images as a last resort; other proxy routes do not run that serialized-payload pass, and text/tool-only overflow retains native handling.

### Backtick guard

[`backtick-guard`](../extensions/backtick-guard.ts) refuses a `bash` call whose command contains a backtick command substitution. It refuses the call before the shell starts, so no part of the command runs. Calls that a codemode script makes are checked the same way. On Fitch Pi the guard also checks `background_command`.

A model often puts prose inside a double-quoted shell argument, for example the body of a pull request. The shell still expands that text. A Markdown code span such as `` `env` `` then runs as a command, and its output replaces the span. With `env`, the published text contains every environment variable.

The guard reads the command with [`unbash`](https://github.com/webpro-nl/unbash), a zero-dependency JavaScript Bash 5.3 parser, and refuses only the backticks that bash would run:

| Command text                                                | Result  |
| ----------------------------------------------------------- | ------- |
| Backticks in double quotes or in an unquoted word           | Refused |
| Backticks in a heredoc with an unquoted delimiter (`<<EOF`) | Refused |
| A command with a backtick that the parser cannot read       | Refused |
| Backticks in single quotes                                  | Runs    |
| Backticks in a heredoc with a quoted delimiter (`<<'EOF'`)  | Runs    |
| Backticks in a comment, or after a backslash                | Runs    |
| `$(...)` command substitution                               | Runs    |

An unreadable command is refused because bash runs the lines before a syntax error.

The refusal tells the model what to do: write `$(...)` for a real substitution, or put the text in a file and pass the file, for example with `--body-file`. The guard adds no text to the system prompt or to the tool declarations. It does not check a command that you type with `!`.

To turn the guard off, run `pi config`, or add `-extensions/backtick-guard.ts` to the `extensions` list of the kit's package entry in your settings.

### Tmux guard

[`tmux-guard`](../extensions/tmux-guard.ts) refuses a `bash` call (directly, from `codemode`, or through Fitch Pi's `background_command`) that would kill an unisolated tmux server or wipe all sessions before the shell starts.

Test scripts often try to isolate tmux with `TMUX_TMPDIR`, then run `tmux kill-server` during cleanup. That breaks whenever `TMUX` is still set in the environment or a runtime such as `Bun.spawnSync` ignores `process.env` mutations because `env` was omitted, killing every live tmux session on the machine.

The guard parses the shell command with [`unbash`](https://github.com/webpro-nl/unbash) and also inspects `sh -c`, `eval`, `trap`, inline script flags (`-e`/`-c`), heredocs, and local script files executed by `bun`, `node`, `deno`, `tsx`, `python`, `ruby`, or `perl`:

| Command or script                                                                 | Result  |
| --------------------------------------------------------------------------------- | ------- |
| `tmux kill-server` (or `kill-ser` prefix) without `-L <name>` or `-S <path>`      | Refused |
| `TMUX_TMPDIR=... tmux kill-server` without `-L` or `-S`                           | Refused |
| `tmux -L default kill-server` or `tmux -S .../default kill-server`                | Refused |
| `tmux -L "$SOCK" kill-server` (the socket depends on shell expansion)             | Refused |
| `tmux kill-session -a` without `-L` or `-S`, `pkill tmux`, `killall tmux`         | Refused |
| Inline, heredoc, or local file script calling `spawnSync(['tmux','kill-server'])` | Refused |
| Local script in `change_dir` or `background_command(cwd)` directory               | Refused |
| `tmux -L <unique-name> kill-server` or `tmux -S <temp-path> kill-server`          | Runs    |
| `tmux kill-session -t "=<name>"` (single named session)                           | Runs    |
| `pkill -0 tmux` or `killall -0 tmux` (signal-zero process checks)                 | Runs    |
| Prose or arguments mentioning `tmux kill-server` (e.g. `git commit`, `rg`)        | Runs    |

The guard checks the effective socket: the last `-S` takes precedence over any `-L`; without `-S`, the last `-L` applies. The refusal tells the model to pass a literal non-default socket or kill only its named session with `tmux kill-session -t =<name>`. The guard adds no text to the system prompt or tool declarations, and does not check commands you type with `!`.

To turn the guard off, run `pi config`, or add `-extensions/tmux-guard.ts` to the `extensions` list of the kit's package entry in your settings.

### Voice prompt skill

`/xqc Make checkout feel expensive. Keep the colors.` turns that request into an improvised voice prompt. Expect false starts, affectionate profanity, and bursts of excitement about what you and the agent could pull off. Real problems and limits stay in the prompt without adding blame or warnings. Tentative or speculative brainstorms (“maybe”, “what if”, “just wondering”) keep an explicit sanity-check boundary instead of inflating into launch orders. It leaves open decisions to the agent while keeping your constraints. Use the draft dialog to copy, tweak, or discard the result. Only Accept sends it to the agent. Blank `/xqc` reopens its own last accepted draft.

Each new draft and Tweak uses two writer calls. The first uses the conversation to extract goals, open questions, examples, and limits. It keeps successful Tweak notes in order while the dialog is open. The second starts with the model that produced the notes and uses the [xqc skill](../extensions/skills/xqc/SKILL.md) to speak from them. It keeps the system prompt but doesn't get the conversation, raw command arguments, or previous draft. Only the final take appears in the dialog. Use `/xqc`, not `/skill:xqc`.

### Prompt-writing commands

[`write-prompt`](../extensions/write-prompt.ts) adds `/draft <text>`, `/ambitious <text>`, `/unreasonable <text>`, `/ste <text>`, `/reframe <text>`, `/xqc <text>`, and `/side-question <text>`. All seven use the current session system prompt once—preserving the active session model inside `<model>` and declaring the off-transcript writer separately in `<writer_context>`—and flatten past tool-call semantics off-transcript while retaining tool-result images, without replaying historical system messages or exposing tools. Prompt rewriters (`/draft`, `/ambitious`, `/unreasonable`, `/ste`, `/reframe`, `/xqc`) compact their conversation prefix to a bounded recent tail (~24k tokens plus the latest compaction summary and note pointers, truncating oversized raw tool outputs and tool-call arguments), while `/side-question` keeps the full session history. `/draft` rewrites the source into an agent request, then offers Accept, Copy prompt, Tweak, Restore original, or Deny. Accept sends normally when idle and steers the active agent when busy. Before sending, it saves the draft and original input in native session metadata outside model context. `/draft` without text reopens the last accepted draft on the current branch without another rewrite, including after a failed send. Restore original puts the original command back in the editor; synchronous send errors keep the dialog open for retry.

In the TUI, the draft preview shows a compact metadata line (`[Session: <session-model> | Writer: <writer-model> | ~<N>k tok]`) above the action list before you Accept. Use PageUp and PageDown to scroll a long draft. The dialog shows how many lines are above and below the visible text. Use the arrow keys, Enter, and Escape to navigate, select, or cancel. In fullscreen mode, you can also scroll the draft with the mouse wheel. Over the action list, the wheel moves the selection and clicking chooses an action.

`/ambitious` rewrites your next turn with high-intensity, hyped founder energy—defaulting to raw profanity on fresh rewrites (ask for clean or workplace-safe language in the request or Tweak notes to opt out; Tweak preserves the current draft's tone unless you change it)—to attack the root bottleneck, burn fragile workarounds to the ground, and demand primary evidence, ruthless adversarial checks, and end-to-end proof within your constraints and permissions. At session start it invents no prior work. Mid-session it uses the conversation without recapping settled history: earlier work, decisions, and ambitious prompts are the baseline for raising the bar again.

Tweak keeps the same standards, and a failed Tweak keeps the previous draft available. There is no kit-specific character cap. With text, `/ambitious` always writes a fresh prompt. Without text, it reopens only the most recent accepted `/ambitious` draft on the current branch.

`/unreasonable` turns a tentative request into a forceful, outcome-driven mandate for exceptional completion—not merely a harsher tone or a longer `/ambitious`. It demands the strongest useful, task-appropriate methods and inspectable evidence: root-cause proof at the failing boundary for bounded fixes, genuinely distinct directions and comparison for design exploration, competing explanations and primary evidence for investigations, or rigorous reasoning and source fidelity for non-code work. These are choices, not a mandatory checklist. It preserves the requested deliverable, relevant settled context, constraints, targets, budgets, and authority; review-only stays review-only. It adds no permission to deploy, spend, disclose private data, or change data, and does not require arbitrary repetition or invented discoveries, measurements, or certainty. Compact, direct prose is required, with **no kit-specific character cap** beyond native provider limits. Tweak keeps the same standards. It shares the review dialog, configuration, and idle/busy delivery path above; accepted drafts use the separate `fitch-kit.unreasonable` entry type. Blank `/unreasonable` reopens only its own last accepted draft on the current branch without a writer call; Restore original restores the `/unreasonable` invocation.

`/ste` rewrites a request into [ASD-STE100 Issue 9](https://www.asd-ste100.org/) Simplified Technical English without answering the request or widening scope, targets, or authority. It preserves intent, explicit constraints, settled session context, and exact code, file paths, CLI flags, commands, symbols, identifiers, error strings, and quoted text verbatim while rewriting the surrounding prose to obey STE rules: approved core vocabulary and domain technical nouns/verbs, consistent terminology, multi-word nouns of at most three words, approved verb forms and active voice, no contractions or omitted words, flat vertical lists, direct imperative procedural sentences (maximum 20 words, one instruction per sentence, condition before command), descriptive sentences (maximum 25 words, one-topic paragraphs of at most 6 sentences), no semicolons or Latin abbreviations, and `WARNING:`/`CAUTION:` alerts only for real hazards present in the source. It has **no kit-specific character cap** beyond native provider limits; Tweak retains the same STE rules. It shares the review dialog, configuration, and idle/busy delivery path above; accepted drafts use the separate `fitch-kit.ste` entry type. Blank `/ste` reopens only its own last accepted draft on the current branch without a writer call; Restore original restores the `/ste` invocation.

`/reframe` turns vague requests into high-density coding-agent prompts. It can restructure, compress, or expand the wording to clarify the objective, what must stay true, what’s failing, and how to tell whether the result is correct. It uses domain terms when they sharpen the request. For example, “search misses obvious results” can become “diagnose low search recall” without assuming what caused it.

Your request sets the scope. `/reframe` treats possible causes as questions to investigate and adds no invented internals, implementation checklists, or lists of subsystems, credentials, or policies you didn’t name. It uses context only to resolve references and honor settled decisions, constraints, and permissions. It doesn’t repeat workflow rules or add speculative hardening, redaction requirements, or approval gates.

Casual examples, rough numbers, and “like X” comparisons convey the underlying principle. Any example that stays is labeled as illustrative. Only explicit requirements become thresholds, exact matches, or special cases. Code, identifiers, and quoted text stay verbatim. If you ask for a visual or diagram, `/reframe` preserves any explicitly requested format; otherwise it keeps the request for a rendered image rather than substituting ASCII art or text boxes.

`/reframe` always uses your active session model and thinking level, bypassing `write-prompt.json` and the default Neon/Opus writer chain. It has **no kit-specific character cap** beyond native provider limits; Tweak retains the same rules. It shares the review dialog and idle/busy delivery path above; accepted drafts use the separate `fitch-kit.reframe` entry type. Blank `/reframe` reopens only its own last accepted draft on the current branch without a writer call; Restore original restores the `/reframe` invocation.

`/side-question` answers off-transcript and offers Copy answer, Ask again, or Dismiss; it never sends to the agent. Copy does not touch the editor. All seven commands work while the agent is streaming and see the current branch, including the in-flight user message and any tool results Pi has already recorded.

Cancelling in the terminal shows “Cancelling…” once and waits for the provider to finish reporting usage before closing. Failed and cancelled calls count toward the session's usage totals when the provider reports usage. An accounting failure stops the command without trying another model.

#### Writer provider, model, and thinking

The writer tries `google/gemini-4-neon` first, then `anthropic/claude-opus-5-5`, both at `high` thinking. It skips models that are unavailable or lack configured authentication. If neither can complete the request, it tries the active session model at the session's thinking level. It notifies you when a call fails and it tries another model, and never falls back when you cancel. It uses Pi's native provider-neutral model API and configured authentication, without changing the session's settings. Pi handles provider-specific thinking mappings and token budgets, with no kit-specific size cap. Main-agent verbosity hooks are not applied.

Optional overrides live in `~/.pi/agent/write-prompt.json` (or `write-prompt.json` inside `PI_CODING_AGENT_DIR`). The file is read when each command first calls the writer; edits need no restart. Reopening, accepting, copying, or restoring a saved draft does not need a valid writer configuration. For example:

```json
{
	"provider": "openai-codex",
	"model": "gpt-6.3-astra",
	"thinkingLevel": "high"
}
```

Every field is optional. A missing file or `{}` uses the default chain. `{ "thinkingLevel": "low" }` changes thinking only for the session-model fallback. Setting `provider` or `model` uses that route directly without fallback. A model-only override keeps the session's provider and thinking level unless the model specifies a provider. A provider-only override keeps the session's model ID, which must exist under the selected provider. This is separate from the defaults in Pi's `settings.json`, which initialize sessions rather than override their active selections.

The existing `{ "model": "provider/model-id" }` form remains supported when `provider` is omitted. With an explicit `provider`, `model` is the literal model ID, including any slashes.

`thinkingLevel` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Pi adjusts unsupported levels to the selected model's capabilities and the writer reports the adjustment, including when `off` is unavailable. Malformed JSON, unknown fields, invalid values, unknown models, and missing authentication produce a named configuration error before a model call; they do not silently fall back to a different model.

## Setup

`/fitch-setup` is a prompt, not an installer program. The main session follows it: it inspects the host, asks for the choices you have not already given, shows one preview, applies it, and verifies the result. `/fitch-setup verify` makes no changes.

Setup does these things:

- Checks that the running Node.js and Pi versions satisfy the manifest's supported version ranges and each selected package's requirements. It stops before any write if a host version is outside those ranges, including an excluded major or vulnerable patch. It does not upgrade Node.js or Pi.
- Checks routes with `fitch_setup_models`. Start `pi --no-approve` without extra extensions or authentication overrides to verify user-wide availability. Setup excludes session-only routes from the startup pair, `enabledModels`, and context windows. If a trusted project or a one-off extension could supply models, setup skips those settings and continues with other choices.
- Installs each selected package with `pi install <source> --no-approve`, exactly as the manifest lists it.
- Keeps a package that is already installed from the other channel. Pi treats npm and Git sources as different packages, and two copies would register the same tools twice.
- Offers to remove an installed package that the manifest lists as retired, because its replacement registers the same tool or command.
- Offers the settings example, the context windows, and the working-agreement blocks as separate choices.
- Preserves everything else: other packages, resource filters, unrelated settings, and fast-mode state.

Setup never reads credentials, adds MCP servers, or makes provider calls. Provider login, MCP server configuration, and the `agent-browser` command-line tool remain your steps. Start a new Pi process after setup installs or removes a package.

### Setup manifest

[`setup-manifest.json`](../setup-manifest.json) is the source of truth for setup.

| Field                                              | Meaning                                                                                                                                                                                                        |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`                                          | Supported Pi and Node.js semver ranges for the kit itself                                                                                                                                                      |
| `kit`                                              | The kit's package name and install source                                                                                                                                                                      |
| `kitResources`                                     | The extensions, prompts, and theme the package loads, plus the working-agreement template and settings example                                                                                                 |
| `corePackages`                                     | The packages in complete core. Each entry has an `id`, an unpinned `source`, and what it `provides`. `externalPrerequisite` names a command-line tool the package needs and links to its install instructions. |
| `optionalPackages`                                 | Packages outside complete core. `platform` limits an entry to one operating system.                                                                                                                            |
| `retiredPackageSourcesWithBuiltinChangeWorkingDir` | Standalone working-directory sources that setup removes only when Pi provides the enabled built-in replacement. Official Pi still needs the standalone for `/cwd` and `change_dir`.                            |
| `modelContextWindows`                              | The model routes this setup uses, and the context window chosen for each                                                                                                                                       |
| `workingAgreementSections`                         | The managed blocks in the working-agreement template                                                                                                                                                           |

### Settings example

[`examples/settings.json`](../examples/settings.json) is the public subset of my Pi settings. It has no credentials, paths, package list, or trust setting.

| Key                               | Value                                                | Effect                                                                                                                             |
| --------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `defaultProvider`, `defaultModel` | [Settings example](../examples/settings.json)        | Setup previews and saves the startup route as a pair or leaves both keys unchanged.                                                |
| `defaultThinkingLevel`            | [Settings example](../examples/settings.json)        | The initial thinking level, chosen separately from the route.                                                                      |
| `enabledModels`                   | See the [example](../examples/settings.json)         | The models used for startup selection and model cycling. Each is a key of `modelContextWindows`.                                   |
| `defaultTools`                    | `+codemode`, `+tool_search`, `+grep`, `+find`, `+ls` | Adds these built-in tools to Pi's default selection                                                                                |
| `extensions`                      | `-builtin:mcp`                                       | Turns off Pi's built-in MCP support, which `pi-mcp-adapter` replaces. Without it, Pi reports the replacement in a startup warning. |
| `steeringMode`                    | `all`                                                | Delivers every queued steering message at once                                                                                     |
| `compactView`                     | `true`                                               | Groups tool activity in the transcript. Fitch Pi documents this setting; official Pi does not.                                     |
| `images.autoResize`               | `false`                                              | Sends source images at full detail. See [Image guard](#image-guard).                                                               |
| `terminal.imageWidthCells`        | `120`                                                | Preferred inline image width                                                                                                       |
| `compaction`                      | Reserve 64,000; keep 30,000 recent                   | Where automatic compaction starts, and how much recent conversation it keeps. Posthorse uses the same values for rollover.         |

Setup merges each selected [context budget](pi-setup.md#long-tasks-and-context) into `models.json` as `providers.<provider>.modelOverrides.<model-id>.contextWindow`. This preserves native capabilities and pricing. Check the route's long-context price tier before raising its window.

### Working agreement

[`templates/working-agreement.md`](../templates/working-agreement.md) has two managed blocks that setup can merge into `AGENTS.md` in the Pi agent directory:

- **Baseline** covers authority, evidence, and delivery through a repository's PR workflow.
- **Process** covers issue tracking, worktrees, child session reuse, and review.

Independent review is optional unless the user or repository requires it. A fresh child session can review the work when the applicable rules permit it. Self-review does not satisfy an independent review requirement.

A working agreement is model policy. It is not a technical authorization boundary.

## Host features

The kit uses these Pi features but does not own them.

**Tool discovery.** Pi supplies `tool_search` and `codemode`. An extension can register an optional tool as deferred, which keeps it out of the prompt until `tool_search` loads it or a `codemode` script calls it. Loading a tool does not widen its permissions. The first use of a deferred tool adds a search round.

**Compact view.** On Fitch Pi, `/compact-view` switches between grouped tool activity and the normal transcript, and remembers the choice for new sessions. Installing the kit never turns it on. Official Pi has no compact view, and setup skips the setting there.

**Restart.** Fitch Pi supplies `/restart` and `pi restart`. On official Pi, quit and start Pi again.

## Trust and security

- Pi extensions run with the permissions of the user who started Pi. Project trust is not a sandbox.
- Every person authenticates their own model providers and services.
- The kit contains no keys, OAuth state, private endpoints, browser profiles, saved sessions, or copied service responses.
- Package sources in the manifest are unpinned: an install follows the package's current release or default branch. Review a package before you install it.
- The settings example leaves out the trust setting. Choose `defaultProjectTrust` for your environment.
- Setup consent covers the previewed installs and file changes only. It is not authority for service writes, deployments, or account changes.

For repository checks, see [Development](development.md).
