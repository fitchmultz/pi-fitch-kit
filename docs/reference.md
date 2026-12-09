# Reference

Behavior and configuration for [pi-fitch-kit](../README.md). Start with the README for installation. Read [How I use Pi](pi-setup.md) for the workflow around these pieces.

The kit runs on official Pi and [Fitch Pi](https://github.com/fitchmultz/pi) through public extension APIs. It does not patch Pi.

## Bundled extensions

### Footer

[`clean-footer`](../extensions/clean-footer.ts) replaces Pi's footer with a compact one. It removes cumulative token, cache, and cost counters while retaining the latest prompt cache hit rate, active execution working directory and git branch, session name, context usage, model, thinking level, and extension statuses. Statuses come from Pi's native status API, so the footer shows what any extension reports and reads no other package's configuration. It uses two lines when everything fits and wraps whole status items onto additional lines instead of truncating them. `/clean-footer` toggles the compact and built-in footers for comparison.

The footer caches journal-derived name and cache-hit facts incrementally outside the render path so resizing, theme switches, and status-only redraws never rescan session history. It marks a selected working directory unavailable if it disappears; provider, model, thinking level, and extension statuses update live.

`/clean-footer` sets the footer for the running Pi instance; new toggles are not saved. A legacy same-session `clean-footer-checkpoint` entry from an earlier kit version can still disable the compact footer on cold resume (`startup`). Reload, new, fork, and in-process resume start with the compact footer, and `/tree` leaves the current choice alone.

### Session naming

[`session-name`](../extensions/session-name.ts) provides the `name_session` tool and inert session-name metadata that keep `/resume` searchable: sessions keep their name across subtasks and follow-ups within the same workstream, while renaming when a session pivots to a different primary project or goal. It preserves coordinator and numbered subagent identities unless the user confirms their removal. When useful tools are already needed, naming joins the same tool-call batch rather than requiring a naming-only model round. Naming does not force that batch to run one call at a time: siblings stay parallel whenever Pi's native batch is otherwise parallel (Pi's default, unless another tool in the batch or the agent's `toolExecution` option is sequential). Only naming calls wait for one another, so each one checks the name its predecessor left and a cancelled batch applies no queued rename. A sibling tool may open its own dialog during a protected-name confirmation; Pi's native dialog stack shows the confirmation again when that dialog closes. Text-only tasks still receive names; unrelated work must not be invented to batch naming. This guidance works on official Pi and the Fitch runtime. If the archived standalone `pi-session-name` package is still loaded, the kit defers to its `name_session` tool; `/fitch-setup` offers to remove that package. Name metadata is stored as append-only conversation messages at native run/turn boundaries, not injected near the start of every request. Enabling naming and subsequent renames preserve the previous prompt prefix. A cached backward boundary walk stops at the first compaction (and reconciles committed retain-none drafts on the next request); supplied native request messages still own recovery placement. Native branch projection prevents duplicate metadata across reloads and restores the current name after compaction or tree navigation. Official Pi 1.6 and the maintained Fitch runtime use the public lifecycle and compaction path, including truthful metadata on the first in-run request after retain-none compaction. Naming preserves other extensions' boundary drafts and continuation decisions. When recovery is needed after those drafts commit, its saved metadata stays at its originally submitted position in later requests, including after rename or reload.

### Setup model check

[`setup-models`](../extensions/setup-models.ts) provides `fitch_setup_models` for `/fitch-setup` to check requested model routes in the running session's registry and whether the host ships built-in working-directory support. It reads the current snapshot without opening credential files, making network calls, or starting another Pi process; a trusted project's models may be present, so the model results describe this session rather than proving user-global availability.

### Calculator

[`calculator`](../extensions/calculator.ts) provides the `calculator` tool for deterministic 40-significant-digit decimal arithmetic, scientific functions (`sin`, `cos`, `tan`, `atan2`, `expm1`, `log1p`, `hypot`), factorials (`0–1000`), and sparse exact statistics (`sum`, `mean`, `median`, `stdev`, `stdevs`, `roundTo`, `percent`), returning a single decimal string or a flat array of decimal strings with bounded expression depth, work budgets, and 50 KiB output size. At session start the bundled extension yields if `pi-calculator` registered the tool.

### Draft stash

[`stash`](../extensions/stash.ts) provides `/stash [text]`, `/stash-list`, `Ctrl+Shift+S`, and `Ctrl+Shift+R` (configurable in `pi-stash.json`). It stores up to ten editor drafts per active working directory in `pi-stash/<hash>.json`.

Like standalone `pi-stash` 0.4.17, each writer takes the lock by atomically creating `<hash>.json.lock` with `mkdir`. It rereads the drafts, applies the change, and atomically replaces the stash file. It releases the lock with `rmdir`, even if the update fails.

The kit retries a busy lock 50 times, waiting 20 ms asynchronously between attempts. It never removes a lock because of its age: the owner might be paused. If the lock is still busy after about one second, the command reports the lock path and leaves the editor unchanged. If a crash left the lock behind, close every Pi process using that agent directory, then remove only the affected empty `<hash>.json.lock` directory. Keep the JSON stash file and any temporary draft files.

The picker supports keyboard and mouse wheel and click selection, `Ctrl+D` to delete one draft, and `Ctrl+X` to clear all drafts. Stash imports legacy session-entry drafts without hydrating archived images on Fitch Pi. At session start the bundled extension yields if `pi-stash` registered `/stash`.

### Message copy

[`copy-message`](../extensions/copy-message.ts) copies text on macOS and Linux and checks that it reached the clipboard. `/copy-message latest` and its aliases `last` and `newest` use Pi's active context, including context edits and compaction. The picker, `/copy-message N`, and `/copy-user` read the stored branch with `{ images: "defer" }` so Fitch Pi does not load archived images. Pass `--with-meta` to include the role and timestamp.

In the picker, search or filter (`Ctrl+U`, `Ctrl+A`, `Ctrl+T`, `Alt+C`), peek (`Tab`), or toggle metadata (`Alt+M`). The visible list stays in place when you click a message. At session start the bundled extension yields if `pi-copy-message` registered `/copy-message`.

### Questions and grill mode

[`ask-question`](../extensions/ask-question.ts) provides the `ask_question` tool in the TUI and RPC clients. The first option is the recommendation, and the dialog provides a custom answer field. In the TUI, use Page Up, Page Down, or the mouse wheel to scroll the form. Press Ctrl+O to read the conversation. In that view, Ctrl+O or Esc returns to the question, while a separately bound tool-output shortcut still passes through. After 10 minutes without interaction, the tool reports that the user is away. The timeout does not answer a question, change scope, or grant approval. Codemode scripts and other nested callers can invoke `ask_question` (falling back to the headless error path when no interactive UI is available).

Remote answers retain the [standalone protocol limits](https://github.com/fitchmultz/pi-ask-question/blob/d4ffe19e75c9dadaf2210b0ceba50d00daf92313/extensions/lib/types.ts#L49-L57): 16,384 UTF-16 code units per answer and 1,024 accepted requests per prompt. The runtime retains the [latest 1,024 receipts](https://github.com/fitchmultz/pi-ask-question/blob/d4ffe19e75c9dadaf2210b0ceba50d00daf92313/extensions/lib/question-observer.ts#L136-L141) for lookup.

`/grill-me [on|off|status]` asks one blocking question at a time before committing to a plan. The setting follows the session branch.

### Context breakdown

[`ctx-info`](../extensions/ctx-info.ts) shows the system prompt, tool definitions, and conversation in `/ctx` in Pi's terminal interface. Press `e` to expand the rows. Counts are estimates. Before the first request, the command previews the active tool definitions, including built-in Codemode description overhead, and system sections from participating extensions. After a request, it can use the prepared prompt and declarations, including `reply_style` and Posthorse guidance.

### Reply styling

[`emphasis`](../extensions/emphasis.ts) colors bold text, adds icons to known labels, and draws status pills such as `[[Passed]]` in assistant replies. The styling does not change the stored Markdown. Set `PI_EMPHASIS_GUIDANCE=0` to disable the TUI's reply-style guidance, `PI_EMPHASIS_PILL_ICONS=0` to omit icons, or `PI_EMPHASIS_ROUND_CAPS=0` for square pills. `PI_EMPHASIS_COLOR` changes the bold text theme token (default: `mdLink`). A headless fork carries forward the exact reply-style guidance it inherited. A fresh headless session omits it.

Each of these extensions yields to its standalone counterpart during migration. Reply styling checks the session's effective settings and explicit `-e` sources. `-ne` ignores configured packages, so `-ne -e <pi-fitch-kit>` uses the bundled styling. Disable a bundled extension separately with a package filter such as `-extensions/emphasis.ts`.

### Video analysis

[`watch_video`](../extensions/watch-video.ts) stays directly available across all models, including in Codemode. Pass a path relative to Pi's working directory, an absolute path, or a `~/` path, plus optional focus and analysis controls:

| Parameter     | Default                          | Purpose                                                                                                                                                           |
| ------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`        | _(required)_                     | Local video path (relative, absolute, or `~/...`).                                                                                                                |
| `question`    | Timestamped summary prompt       | Focus prompt for visual, text, and audio analysis.                                                                                                                |
| `start`/`end` | unset (full clip)                | Static clip bounds in seconds (`12.5`) or `MM:SS` / `HH:MM:SS`. Gemini routes only; cannot combine with `processing: "agentic"`.                                  |
| `fps`         | unset (provider default, 1 FPS)  | Static frame sampling rate in `(0, 24]`. Lower (`0.25`–`0.5`) for slow footage/fast checks; higher (`2`–`6`) for rapid UI glitches. Gemini static mode only.      |
| `resolution`  | unset (70 tok/frame on Gemini 4) | Per-frame detail on Gemini 3/4: `"low"` (70 tok/frame) for general scenes, `"high"` (280 tok/frame) for dense text, code, or small UI elements.                   |
| `layers`      | unset (`["frames", "audio"]`)    | Static content layers (`"frames"`, `"audio"`, `"transcript"`). Supported on Gemini 4 and Gemini 3.5+/3.6/3.8 routes; cannot combine with `processing: "agentic"`. |
| `processing`  | unset (`"static"`)               | `"static"` for single-pass low latency on short clips, or `"agentic"` for dynamic timeline navigation on long (>5 min) recordings or targeted lookups.            |
| `thinking`    | `"medium"` _(delegated only)_    | Delegated reasoning level: `"low"`, `"medium"`, `"high"`, or `"xhigh"`.                                                                                           |
| `model`       | unset (native or best fallback)  | Bare model ID (e.g. `"gemini-4-hydrogen"`, `"gemini-4-neon"`, `"gemini-4-carbon"`) or exact `provider/id`. Passing `model` on a native session delegates cleanly. |

When `model` is omitted and the active model and endpoint pair natively supports inline video (and the call is not from a nested Codemode script), `watch_video` validates route capability for any requested options, attaches small clips inline or uploads clips exceeding the inline cap via the [Gemini Files API](https://aistudio.google.com/docs/files) (up to 2 GB on direct `generativelanguage.googleapis.com` routes), records only a lightweight file reference and option metadata in the session journal, and splices the video into the main conversation's provider requests (filtering Google Interactions delta payloads to clips present in the delta and enforcing full-request inline byte caps at send time). If conversation growth pushes an inline clip past the route's inline byte cap in a full-replay payload, or if the session switches to a model/route that cannot carry that clip or its options (or the source file is removed after cache eviction), the request replaces or annotates the tool result with an explicit omission notice so the model never answers blind.

When the active model does not natively support video, when called from a nested Codemode script, or when `model` is passed explicitly, `watch_video` delegates across configured video-capable routes (`google/gemini-4-hydrogen` preferred with `"medium"` reasoning by default, honoring `/google-tier` on eligible direct Google calls outside headless delegated children, and advancing past routes that reject the file's format, options, or inline size cap — including falling back from Cloudflare AI Gateway's 32 MiB cap to direct Google + Files API). Direct Google Files API uploads are cached per session by `(path, size, mtime, auth)` with in-flight deduplication so parallel or multi-pass zoom-in calls share one active URI without re-uploading, automatically recover once if a cached URI expires, re-upload cleanly across auth switches or session forks/resumes, and issue best-effort `DELETE` cleanup on poll failure/abort and session shutdown.

Verified native-video model and endpoint pairs:

| Route                                                                                                                                                                                                         | Models                                                                                                                                                                                      | Default inline request cap                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Gemini API](https://aistudio.google.com/docs/video-understanding), including the [Cloudflare Google AI Studio gateway route](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/) | Gemini 2.5 Flash, Flash-Lite, and Pro; Gemini 3-series Flash, Flash-Lite, and Pro; Gemini 4 Argon, Carbon, Hydrogen, and Neon; `gemini-pro-latest`; Gemini Robotics ER 2                    | 100 MB direct; 32 MiB via Cloudflare ([Pi's gateway budget](https://github.com/fitchmultz/pi/blob/a10a7a5e056d7bf1aee7dde5cbe29702ccfc9170/packages/ai/src/api/cloudflare.ts#L27-L35))                                                                                                                                                                                                                                                                      |
| [Google Vertex AI](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/video-understanding#api-endpoint-and-context-window-limits)                                             | Eligible Gemini models on the native Vertex route                                                                                                                                           | 256 MB direct, using the [Gemini 2.5](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/2-5-pro) and Gemini 3+ GenerateContent inline-part limit as a budget for the encoded request. 32 MiB via Cloudflare. Google's separate 256 MiB compressed Interactions limit does not apply to the kit's Vertex GenerateContent route.                                                                                                   |
| [Amazon Bedrock Converse](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_VideoSource.html)                                                                                               | Amazon Nova Lite, Pro, Premier, and Nova 2 Lite                                                                                                                                             | 25 MB                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [OpenRouter](https://openrouter.ai/docs/guides/overview/multimodal/videos) Chat Completions and Responses                                                                                                     | [Catalog models that list video input](https://openrouter.ai/api/v1/models?input_modalities=video), such as Gemini 4 Neon, Kimi K3, GLM-5.3-Flash, Nova 2 Lite, Gemma 4, and Step 5 Preview | OpenRouter's video guide does not list a single gateway-wide cap. The kit defaults to 10 MB, the smallest documented upstream base64-video limit found among its routed providers ([Alibaba's input file limits](https://www.alibabacloud.com/help/en/model-studio/vision#8211ccbe85avh) for an [OpenRouter Qwen route](https://openrouter.ai/api/v1/models/qwen/qwen3.8-omni-flash/endpoints)). `model.inputLimits.maxRequestBytes` overrides the default. |
| [Alibaba Model Studio](https://www.alibabacloud.com/help/en/model-studio/vision) Chat Completions                                                                                                             | Qwen VL and Omni models with inline video                                                                                                                                                   | 10 MB                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [Moonshot](https://platform.kimi.ai/docs/api/chat) Chat Completions                                                                                                                                           | Kimi K3 and K3.1 Pro                                                                                                                                                                        | 100 MiB, bounded by the [documented file limit](https://platform.kimi.ai/docs/api/files-upload)                                                                                                                                                                                                                                                                                                                                                             |
| [Z.ai](https://docs.z.ai/api-reference/llm/chat-completion) Chat Completions                                                                                                                                  | GLM-5.3-Flash/FlashX and GLM-4.5V                                                                                                                                                           | 200 MB                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [Fireworks](https://docs.fireworks.ai/guides/video-audio-inputs) Chat Completions                                                                                                                             | GLM-5.3-Flash                                                                                                                                                                               | Uses `model.inputLimits.maxRequestBytes` if set, up to Node's local base64 and JSON string ceiling ([`buffer.constants.MAX_STRING_LENGTH`](https://nodejs.org/api/buffer.html#bufferconstantsmax_string_length)). Without a configured limit, only the local ceiling applies before sending.                                                                                                                                                                |
| [MiniMax](https://platform.minimax.io/docs/api-reference/text-chat-anthropic) Anthropic-compatible Messages                                                                                                   | MiniMax M3 and M3.1 Flash                                                                                                                                                                   | 64 MB                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Image support alone does not qualify for native in-context video. Auto and batch routes, retired or specialized image-generation and classifier models, and local proxies use delegated analysis instead. The OpenRouter list is based on that route's catalog, even when a direct provider offers video for a model OpenRouter lists as image-only. Fitch Pi supports Gemini 4 Argon, Carbon, Hydrogen, and Neon (plus `gemini-pro-latest`) on Google Interactions; official Pi 1.8.0 does not register the Interactions API.

The tool checks both the extension and file signature (probing the file header without loading oversized clips into memory). It recognizes MP4/M4V, MOV, WebM, MPEG/MPG, AVI, MKV, WMV, 3GP, and FLV. Exact formats depend on the route. MP4 has the widest support. A configured `inputLimits.maxRequestBytes` can lower a provider cap, replace the OpenRouter default, or set a cap for Fireworks. Inline video needs about four encoded bytes per three file bytes, plus the question and request fields. Direct Google routes (`generativelanguage.googleapis.com`) automatically stream clips larger than the inline cap through the Gemini Files API up to 2 GB; on other routes, trim or compress oversized clips before retrying.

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

Shared settings affect interactive and ordinary headless sessions sharing that directory. Non-interactive children launched by [pi-subagents](https://github.com/fitchmultz/pi-subagents) (`PI_INTERCOM_PARENT_SESSION_ID` with `!ctx.hasUI`) do not inherit shared OpenAI, Anthropic, xAI, or Google request tiers (including Anthropic fast mode's 2× cost scaling); interactive child panes (`ctx.hasUI`) still follow shared settings. For OpenAI, an explicit `--session` override takes precedence over both the shared mode and delegated-child suppression; without one, the kit leaves the host's native tier alone. OpenAI, xAI, and Google settings apply to normal agent requests through Pi's payload hook (and delegated `watch_video` requests on direct Google routes reuse the same `/google-tier` policy). Built-in compaction and other bare registry/nested streams bypass that hook on the verified hosts and retain their native policy; Anthropic's provider override also covers eligible internal calls outside headless delegated children. Footers follow changes made in other sessions. Changing a setting does not retier requests already in flight.

#### OpenAI: priority and explicit Ultrafast

**Shared controls stay compatible with Fast.** `/codex-fast on` selects priority; `/codex-fast off` disables either shared kit mode. Blank `/fast`, or the existing `toggle` action, turns an enabled shared mode off and turns off into priority; none of those actions enables Ultrafast. Blank `/codex-fast` only reports status. Existing `enabled: true` state means priority, not Ultrafast. `/codex-fast ultrafast` remains a global alias with no `--session` form.

**Ultrafast is global by default.** `/ultrafast` with no arguments means `toggle`; `on` selects shared Ultrafast, `off` disables shared kit OpenAI tiers, and `toggle` changes shared Ultrafast to off or any other shared mode to Ultrafast. For example, `/ultrafast on` changes the shared setting like `/fast` does, while `/ultrafast on --session` affects only this session.

**Use `--session` for an override.** `/ultrafast on --session` stores `ultrafast`; `/ultrafast off --session` stores `off`, suppressing both kit priority and Ultrafast injection even when the shared setting is enabled. `/ultrafast toggle --session` changes effective Ultrafast to local off, or any other effective mode to local Ultrafast. Local off does **not** guarantee standard processing: native Auto or project defaults may still select a tier. Only `/ultrafast reset --session` clears the override and resumes the current shared setting; `reset` without `--session` is invalid.

An override takes precedence until cleared. It is saved in native session metadata and survives same-ID resume, reload, `/tree`, and compaction. Durability follows Pi 1.6's normal session saving, starting with the first user message; custom-only sessions are not yet restart-durable. Forks and new session IDs do not inherit it; they follow the current shared setting. Global `/fast` and `/codex-fast` commands never clear an override. `/ultrafast status`, including `/ultrafast status --session`, and the existing Fast status commands are read-only and show both shared and effective settings, including any mismatch. A shared change may therefore leave this session's effective setting unchanged.

The startup-only `--ultrafast` flag still selects the **shared** mode; `--fast` still selects shared priority. Both apply only at process startup, not again on reload, new, resume, or fork. Combining them, or requesting Ultrafast on an unsupported startup route, leaves state unchanged. Interactive Pi blocks requests until an explicit mode-changing command resolves the error; headless Pi reports the error on stderr and exits orderly with a nonzero status before making paid requests. Extension-sourced input is left unchanged, so recovery does not swallow queued extension messages. Startup and restored-Ultrafast notices disclose cost and entitlement requirements.

Non-interactive children launched by [pi-subagents](https://github.com/fitchmultz/pi-subagents) do not inherit shared OpenAI, Google, xAI, or Anthropic tiers. The kit identifies these headless children by `PI_INTERCOM_PARENT_SESSION_ID` with `!ctx.hasUI`. For OpenAI, a child can still use its own explicit `--session` override; otherwise, across all four providers, the kit leaves the host's native tier and catalog pricing alone. Interactive child panes and ordinary headless Pi sessions still honor the shared settings and the startup flags.

Explicit Ultrafast enablement validates an eligible model and the native route **before writing** shared state or a session override, without switching models, credentials, or endpoints. Off and session reset remain available on unsupported routes.

If OpenAI rejects a kit-requested tier with `service_tier_not_allowed`, later requests on that branch omit the tier for the same provider and model. The kit learns from either a failed turn or a fallback diagnostic when Fitch Pi retries the turn at Standard. Pi owns any retry; the kit never changes Ultrafast to priority, forces Standard, or changes the saved preference.

The footer shows the paused tier, and the status command explains why. A successful OpenAI mode command, including reselecting the same mode, clears pauses on the active branch. Pauses survive `/reload` and resume on the same branch. `/tree` restores the pauses for the branch you select. New and forked sessions start without pauses.

The example settings start on `openai-codex`; none of their Codex or gateway routes can request Ultrafast. To try it without changing the defaults, authenticate `openai` with `OPENAI_API_KEY` or `/login openai` using an eligible ChatGPT account. Start `pi --model openai/gpt-6.2-sol`, then run `/ultrafast on --session`. If you installed `chatgpt-rotate` separately, you can select `chatgpt-rotate/gpt-6.2-sol` instead.

Ultrafast uses the four exact IDs in [OpenAI's Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode): `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, and `gpt-6.1-sol`.

| Selected provider | Eligible route                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai`          | Native Responses at the global or US API endpoint. GPT-6.1 Sol also supports the [EU API endpoint](https://developers.openai.com/api/docs/guides/data-residency). |
| `chatgpt-rotate`  | Native global OpenAI Responses or ChatGPT Codex Responses. Rotation still chooses the account and backend; OpenAI decides that account's entitlement.             |

The kit never sends Ultrafast on direct `openai-codex` selections, Completions, Cloudflare AI Gateway, or other proxies. Direct `openai-codex` can still request priority. The footer shows `ultrafast requested` or `session ultrafast requested` only when the setting is active on a compatible route. Switching to an unsupported route hides the label without changing the saved setting or falling back to priority. Use `/ultrafast status` to see why the saved setting is inactive. Local off shows `session OpenAI tiers off` on routes that support kit priority.

The kit sends `service_tier: "ultrafast"` through Pi's stock `before_provider_request` payload hook on each eligible ordinary request whose serialized model is the selected model. It adds no OpenAI provider override, custom transport, or routing header. The hook exposes the selected session model, not an internal call's actual destination: custom code forwarding that agent's payload callback to a different provider or endpoint is unsupported. OpenAI supports HTTP streaming and strongly recommends WebSockets for this mode. The kit adds no transport: official Pi 1.8.0 and Fitch Pi use HTTP streaming on the direct API route. Codex WebSockets are a different route, not a substitute for direct API support.

**GPT-6.2 Astra and GPT-6.2 Sol cost and access, checked 18 November 2026:** [OpenAI's pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast), the [GPT-6.2 Astra model documentation](https://developers.openai.com/api/docs/models/gpt-6.2-astra), and the [GPT-6.2 Sol model documentation](https://developers.openai.com/api/docs/models/gpt-6.2-sol) set Ultrafast for both models at **3× standard API prices through 28 February 2027 and 6× from 1 March 2027 (Pacific time)**. Per million tokens for `gpt-6.2-astra` at the 3× rate, requests with at most 272k input tokens cost $24 input, $1.20 cached input, $30 cache write, and $120 output; above 272k they cost $48/$2.40/$60/$180; at the 6× rate they cost $48/$2.40/$60/$240 and $96/$4.80/$120/$360. Per million tokens for `gpt-6.2-sol` at the 3× rate, requests with at most 272k input tokens cost $6 input, $0.30 cached input, $7.50 cache write, and $30 output; above 272k they cost $12/$0.60/$15/$45; at the 6× rate they cost $12/$0.60/$15/$60 and $24/$1.20/$30/$90. The [Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode) publishes no default token limit for either model: check your organization's rate limits. Ultrafast data residency is limited to the US.

**GPT-6 Astra cost and access, checked 29 September 2026:** [OpenAI's Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode) and [pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast) make Astra Ultrafast available to all API users at **6× standard API prices (3× Fast)**. Per million tokens, requests with at most 272k input tokens cost $60 input, $6 cached input, $75 cache write, and $300 output; above 272k they cost $120/$12/$150/$450. The [Astra model documentation](https://developers.openai.com/api/docs/models/gpt-6-astra) applies long-context pricing to the whole request. Initial Ultrafast limits are 500k tokens/minute for API tiers 1–3, 1M for tier 4, and 5M for tier 5. Processing supports global processing and US data residency only, not EU or other non-US regional inference. Astra's broad release is recorded in the [API changelog](https://developers.openai.com/api/docs/changelog).

**GPT-6.1 Sol cost:** [OpenAI prices Ultrafast](https://developers.openai.com/api/docs/models/gpt-6.1-sol) at **6× standard API prices**. All API users with model access can request it, subject to separate Ultrafast rate limits.

[Codex Ultrafast access](https://learn.chatgpt.com/docs/agent-configuration/speed) requires Pro $200 for GPT-6.2 Sol only, Pro $500 for all four models, or an eligible Enterprise/Edu workspace with Ultrafast enabled. These plan rules do not guarantee that a particular rotated request runs at Ultrafast. For GPT-6 Astra and GPT-6.1 Sol, Ultrafast consumes **8× included allowance** or **6× purchased credits/PAYG**. For GPT-6.2 Astra and GPT-6.2 Sol, the [speed multipliers](https://learn.chatgpt.com/docs/pricing?codex-pricing-speed=ultrafast#speed-multipliers) are **6× included allowance** and **3× purchased credits/PAYG through 28 February 2027, then 6×**. Activation, startup, and restored-Ultrafast notices disclose the costs and plan requirements.

**Native accounting is separate from this kit.** Official Pi 1.8.0 sends the tier without adjusting its cost estimates. [Fitch Pi](https://github.com/fitchmultz/pi) estimates **6× for `gpt-6-astra` and `gpt-6.1-sol`**, and **3× through 28 February 2027 then 6× for `gpt-6.2-astra` and `gpt-6.2-sol`**, when a native terminal response confirms `service_tier: "ultrafast"`. A matching Pi version does not imply the same accounting. Provider billing remains authoritative.

Run `/ultrafast status` to see what OpenAI reported in the last reply observed for the current model and route while the setting was active. `ultrafast` confirms the reported tier, `default` reports Standard, and an absent or other value does not confirm Ultrafast. The observation is not saved and does not change the requested mode.

Priority continues to use `service_tier: "priority"` on `openai`, `openai-codex`, and the native OpenAI clone `chatgpt-rotate` supplied by `pi-chatgpt-sub-rotate`, plus gateway models whose IDs start with `gpt-` or are `o3`/`o4-mini` (including their exact `2025-04-16` snapshots). Gateway o-series eligibility follows OpenAI's [Fast pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=fast) and [o3](https://developers.openai.com/api/docs/models/o3) / [o4-mini](https://developers.openai.com/api/docs/models/o4-mini) documentation. Other gateway o-series and namespaced Workers AI models remain excluded. Local regression checks cover serialized requests and footer state; no live gateway o-series measurement is claimed. The priority footer reads `priority enabled`; notifications say `priority requests ON/OFF`. These describe request policy, not confirmed response handling.

#### Google Standard, Flex, and Priority

`/google-tier standard`, `/google-tier flex`, and `/google-tier priority` select the shared tier for `google/*` models using `google-generative-ai` or `google-interactions`. This includes the native GenerateContent route through Cloudflare AI Gateway. Google Vertex AI and other providers are unchanged. Google enforces each model's tier availability.

GenerateContent works on official Pi 1.7.0 and later, and on Fitch Pi. Interactions requires a host that exposes `google-interactions`. Fitch Pi added it in [commit `a10a7a5e0`](https://github.com/fitchmultz/pi/commit/a10a7a5e056d7bf1aee7dde5cbe29702ccfc9170) and uses it by default for canonical `google` Gemini 4+ chat models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`). Official Pi 1.8.0 does not expose Interactions.

Blank `/google-tier` and `/google-tier status` report the saved policy without changing it. A missing or invalid state file leaves native defaults unchanged; Google's default is Standard. Selecting Standard explicitly requests Standard. The choice survives restart, reload, resume, and new or forked sessions because it is shared, not session metadata. It does not change OpenAI, xAI, or Anthropic settings. Installation creates no Google tier preference.

On an eligible model, the footer shows `Google flex` or `Google priority` when Flex or Priority is active, and adds no footer status when Standard is active. These labels describe requested tiers, not confirmation from Google. Switching to another provider hides the label while retaining the preference.

The kit uses Pi's native payload hook on both routes:

- [GenerateContent](https://aistudio.google.com/api-reference/generate-content/stream-generate-content): The kit sets `config.serviceTier` on the SDK request. The SDK serializes it as `serviceTier`. Google reports the served tier in `usageMetadata.serviceTier`.
- [Interactions](https://googleapis.github.io/js-genai/release%5Fdocs/types/gaos_models_interactions_create-model-interaction.CreateModelInteraction.html): The kit sets `service_tier` at the top level of the request.

There is no Google provider override, custom transport, or gateway reconfiguration.

[Flex](https://aistudio.google.com/docs/flex-inference) costs half the Standard rate in exchange for slower, best-effort availability. Capacity errors retain Pi's normal retry behavior; the kit never upgrades Flex to paid Standard automatically. [Priority](https://aistudio.google.com/docs/priority-inference) costs more and can be served as Standard when Google's Priority limits are exceeded. For Gemini 4 Carbon, the [published price](https://aistudio.google.com/docs/pricing#gemini-4-carbon) is 1.8× Standard for Priority; other models can differ. Batch is a separate asynchronous job API, not a session tier.

Google recommends a client timeout of at least ten minutes for queued Flex requests. Both verified Pi hosts default `httpIdleTimeoutMs` to `300000` (five minutes), so Flex can time out while waiting for capacity. Pi's existing setting accepts `600000` for ten minutes. The kit leaves timeouts unchanged.

The kit does not calculate Google tier prices; monetary estimates depend on the host's native accounting of the **returned** tier (official Pi 1.8.0 keeps catalog-rate estimates, and provider billing remains authoritative).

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

Anthropic has stricter image limits. On [Fitch Pi](https://github.com/fitchmultz/pi), direct `anthropic` and `cloudflare-ai-gateway` Claude entries declare request-wide `inputLimits.images.maxDimension` / `maxBase64Bytes` (`8000` px single-image cap, `10` MiB base64, and `3000` px above 20 images), and `ModelRuntime` enforces that budget natively—so the kit skips its 2000×2000 context pass on those routes to avoid double-downscaling screenshots while retaining its 32 MB `fitClaudeRequest` payload ceiling. On Fitch Pi's other Claude proxy routes (`github-copilot`, `openrouter`, `opencode`, `vercel-ai-gateway`) and on official Pi (where catalog entries declare only `maxPerRequest` and ingestion `resize`, which `images.autoResize: false` disables), the kit guard stays active and handles the Claude boundary directly instead of giving up source quality everywhere. When active, it runs only on Claude models over `anthropic-messages` across providers, reuses Pi's native image resizer with a bounded 128 MiB in-memory cache, and skips sources above 32 MiB of base64 (admitting newest images within a 64 MiB source budget while preserving saved originals). On the bundled direct Anthropic and Cloudflare routes and in writer calls, it also budgets complete serialized requests (including text and tool definitions) against Anthropic's 32 MB limit by resizing images further before omitting oldest images as a last resort; other proxy routes do not run that serialized-payload pass, and text/tool-only overflow retains native handling.

### Backtick guard

[`backtick-guard`](../extensions/backtick-guard.ts) refuses a `bash` call whose command contains a backtick command substitution. It refuses the call before the shell starts, so no part of the command runs. Calls that a codemode script makes are checked the same way. On Fitch Pi the guard also checks `background_command`.

A model often puts prose inside a double-quoted shell argument, for example the body of a pull request. The shell still expands that text. A Markdown code span such as `` `env` `` then runs as a command, and its output replaces the span. With `env`, the published text contains every environment variable.

The guard reads the command with [`sh-syntax`](https://github.com/un-ts/sh-syntax), a WebAssembly build of the `mvdan/sh` bash parser, and refuses only the backticks that bash would run:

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

The guard parses the shell command with [`sh-syntax`](https://github.com/un-ts/sh-syntax) and also inspects `sh -c`, `eval`, `trap`, inline script flags (`-e`/`-c`), heredocs, and local script files executed by `bun`, `node`, `deno`, `tsx`, `python`, `ruby`, or `perl`:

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

### Prompt-writing commands

[`write-prompt`](../extensions/write-prompt.ts) adds `/draft <text>`, `/ambitious <text>`, `/unreasonable <text>`, `/ste <text>`, and `/side-question <text>`. All five use the current session system prompt once and conversation off-transcript, flattening past tool-call semantics while retaining tool-result images, without replaying historical system messages or exposing tools. `/draft` rewrites the source into an agent request, then offers Accept, Copy prompt, Tweak, Restore original, or Deny. Accept sends normally when idle and steers the active agent when busy. Before sending, it saves the draft and original input in native session metadata outside model context. `/draft` without text reopens the last accepted draft on the current branch without another rewrite, including after a failed send. Restore original puts the original command back in the editor; synchronous send errors keep the dialog open for retry.

In the TUI, use PageUp and PageDown to scroll a long draft. The dialog shows how many lines are above and below the visible text. Use the arrow keys, Enter, and Escape to navigate, select, or cancel. In fullscreen mode, you can also scroll the draft with the mouse wheel. Over the action list, the wheel moves the selection and clicking chooses an action.

`/ambitious` applies [Felix Rieseberg’s ambition principles](https://felixrieseberg.com/how-to-be-more-ambitious-a-tutorial-for-humans-with-models/) to raise the requested outcome and execution rather than add a bigger checklist: specify the outcome and, for recurring reports or toil, seek a repeatable way to achieve it while retaining the requested deliverable and verifying its timing (altitude); use task-appropriate expert methods and primary evidence with adversarial assumption checks and external runnable verification (depth); and borrow an adjacent discipline’s method only when useful (range). Deliberately bounded tasks gain depth rather than an unrequested standing workflow. It preserves supplied targets; improvement work gets a challenging, testable target justified by a measured baseline, not arbitrary numbers, promised feasibility, or mandatory novel findings. Missing semantic choices must be established from the existing contract, not invented.

At session start it uses the request and available project context without inventing prior activity. Mid-conversation it carries forward relevant goals, latest decisions, constraints, and current state—including unfinished work and unverified hypotheses—while ignoring unrelated or superseded material. The result stands alone without a transcript recap or references to earlier turns. New rewrites and Tweak revisions have a hard **1,800 Unicode-character maximum, including whitespace**, and should be shorter when possible. An oversized result gets one shortening attempt; another overflow reports an error instead of truncating constraints or offering the invalid draft. A failed Tweak keeps the previous draft available. It shares `/draft`’s dialog, writer configuration, and delivery behavior, but saves accepted drafts under its own session entry type. Blank `/ambitious` reopens the last accepted ambitious draft without rewriting it, including older saved drafts; recovery stays isolated from the other rewrite commands.

`/unreasonable` turns a tentative request into a forceful, outcome-driven mandate for exceptional completion—not merely a harsher tone or a longer `/ambitious`. It demands the strongest useful, task-appropriate methods and inspectable evidence: root-cause proof at the failing boundary for bounded fixes, genuinely distinct directions and comparison for design exploration, competing explanations and primary evidence for investigations, or rigorous reasoning and source fidelity for non-code work. These are choices, not a mandatory checklist. It preserves the requested deliverable, relevant settled context, constraints, targets, budgets, and authority; review-only stays review-only. It adds no permission to deploy, spend, disclose private data, or change data, and does not require arbitrary repetition or invented discoveries, measurements, or certainty. Compact, direct prose is required, with **no kit-specific character cap** beyond native provider limits. Tweak keeps the same standards. It shares the review dialog, configuration, and idle/busy delivery path above; accepted drafts use the separate `fitch-kit.unreasonable` entry type. Blank `/unreasonable` reopens only its own last accepted draft on the current branch without a writer call; Restore original restores the `/unreasonable` invocation.

`/ste` rewrites a request into [ASD-STE100 Issue 9](https://www.asd-ste100.org/) Simplified Technical English without answering the request or widening scope, targets, or authority. It preserves intent, explicit constraints, settled session context, and exact code, file paths, CLI flags, commands, symbols, identifiers, error strings, and quoted text verbatim while rewriting the surrounding prose to obey STE rules: approved core vocabulary and domain technical nouns/verbs, consistent terminology, multi-word nouns of at most three words, approved verb forms and active voice, no contractions or omitted words, flat vertical lists, direct imperative procedural sentences (maximum 20 words, one instruction per sentence, condition before command), descriptive sentences (maximum 25 words, one-topic paragraphs of at most 6 sentences), no semicolons or Latin abbreviations, and `WARNING:`/`CAUTION:` alerts only for real hazards present in the source. It has **no kit-specific character cap** beyond native provider limits; Tweak retains the same STE rules. It shares the review dialog, configuration, and idle/busy delivery path above; accepted drafts use the separate `fitch-kit.ste` entry type. Blank `/ste` reopens only its own last accepted draft on the current branch without a writer call; Restore original restores the `/ste` invocation.

`/side-question` answers off-transcript and offers Copy answer, Ask again, or Dismiss; it never sends to the agent. Copy does not touch the editor. All commands share the writer configuration below. Completed model calls add to the session's usage totals without adding the prompts or responses to the transcript.

#### Writer provider, model, and thinking

By default, the writer inherits the active session's provider, model, and thinking level when rewriting starts. It uses Pi's native provider-neutral model API and configured authentication, without changing the session's settings. Pi handles provider-specific thinking mappings and token budgets; `/ambitious` additionally checks the completed prompt’s visible character limit, independent of provider tokens. `/draft`, `/unreasonable`, `/ste`, and `/side-question` have no kit-specific size cap. Main-agent verbosity hooks are not applied.

Optional overrides live in `~/.pi/agent/write-prompt.json` (or `write-prompt.json` inside `PI_CODING_AGENT_DIR`). The file is read when each command first calls the writer; edits need no restart. Reopening, accepting, copying, or restoring a saved draft does not need a valid writer configuration. For example:

```json
{
	"provider": "openai-codex",
	"model": "gpt-6.2-astra",
	"thinkingLevel": "high"
}
```

Every field is optional. `{ "thinkingLevel": "low" }` keeps the session's provider and model; `{ "model": "gpt-6.2-astra" }` keeps its provider and thinking level. A provider-only override keeps the session's model ID, which must exist under the selected provider. A missing file or `{}` inherits all three values. This is separate from the defaults in Pi's `settings.json`, which initialize sessions rather than override their active selections.

The existing `{ "model": "provider/model-id" }` form remains supported when `provider` is omitted. With an explicit `provider`, `model` is the literal model ID, including any slashes.

`thinkingLevel` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Pi adjusts unsupported levels to the selected model's capabilities and the writer reports the adjustment, including when `off` is unavailable. Malformed JSON, unknown fields, invalid values, unknown models, and missing authentication produce a named configuration error before a model call; they do not silently fall back to a different model.

## Setup

`/fitch-setup` is a prompt, not an installer program. The main session follows it: it inspects the host, asks for the choices you have not already given, shows one preview, applies it, and verifies the result. `/fitch-setup verify` makes no changes.

Setup does these things:

- Checks that the running Node.js and Pi versions satisfy the manifest's supported version ranges and each selected package's requirements. It stops before any write if a host version is outside those ranges, including an excluded major or vulnerable patch. It does not upgrade Node.js or Pi.
- Checks model routes with the `fitch_setup_models` tool in the running session.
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
| `retiredPackageSources`                            | Standalone packages that setup no longer installs                                                                                                                                                              |
| `retiredPackageSourcesWithBuiltinChangeWorkingDir` | Standalone working-directory sources that setup removes only when Pi provides the enabled built-in replacement. Official Pi 1.8.0 still needs the standalone for `/cwd` and `change_dir`.                      |
| `modelContextWindows`                              | The model routes this setup uses, and the context window chosen for each                                                                                                                                       |
| `workingAgreementSections`                         | The managed blocks in the working-agreement template                                                                                                                                                           |

### Settings example

[`examples/settings.json`](../examples/settings.json) is the public subset of my Pi settings. It has no credentials, paths, package list, or trust setting.

| Key                                                       | Value                                                | Effect                                                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `defaultProvider`, `defaultModel`, `defaultThinkingLevel` | `openai-codex`, `gpt-6.2-astra`, `xhigh`             | The startup model                                                                                                                  |
| `enabledModels`                                           | Ten routes                                           | The models used for startup selection and model cycling. Each is a key of `modelContextWindows`.                                   |
| `defaultTools`                                            | `+codemode`, `+tool_search`, `+grep`, `+find`, `+ls` | Adds these built-in tools to Pi's default selection                                                                                |
| `extensions`                                              | `-builtin:mcp`                                       | Turns off Pi's built-in MCP support, which `pi-mcp-adapter` replaces. Without it, Pi reports the replacement in a startup warning. |
| `steeringMode`                                            | `all`                                                | Delivers every queued steering message at once                                                                                     |
| `compactView`                                             | `true`                                               | Groups tool activity in the transcript. Fitch Pi documents this setting; official Pi 1.8.0 does not.                               |
| `images.autoResize`                                       | `false`                                              | Sends source images at full detail. See [Image guard](#image-guard).                                                               |
| `terminal.imageWidthCells`                                | `120`                                                | Preferred inline image width                                                                                                       |
| `compaction`                                              | Reserve 64,000; keep 30,000 recent                   | Where automatic compaction starts, and how much recent conversation it keeps. Posthorse uses the same values for rollover.         |

The manifest's `modelContextWindows` sets each route to 400,000 tokens. Setup merges a selected route into `models.json` as `providers.<provider>.modelOverrides.<model-id>.contextWindow`, which keeps the model's native capabilities and pricing. With the example's 64,000-token reserve, context rolls over at about 336,000 tokens.

For some routes, 400,000 is above Pi's native window for the model. On OpenAI routes, input above 272,000 tokens uses long-context pricing for the whole request. Check a route's pricing before you raise its window.

### Working agreement

[`templates/working-agreement.md`](../templates/working-agreement.md) has two managed blocks that setup can merge into `AGENTS.md` in the Pi agent directory:

- **Baseline** covers authority, evidence, and delivery through a repository's PR workflow.
- **Process** adds team habits: an issue tracker, a worktree per task, and a fresh independent review before a shared-team PR is ready.

The process block requires an independent review, not a particular tool. A delegated child session with fresh context is one way to get it. If a required review is unavailable, the gate stays unsatisfied; self-review does not satisfy it.

A working agreement is model policy. It is not a technical authorization boundary.

## Host features

The kit uses these Pi features but does not own them.

**Tool discovery.** Pi 1.6 supplies `tool_search` and `codemode`. An extension can register an optional tool as deferred, which keeps it out of the prompt until `tool_search` loads it or a `codemode` script calls it. Loading a tool does not widen its permissions. The first use of a deferred tool adds a search round.

**Compact view.** On Fitch Pi, `/compact-view` switches between grouped tool activity and the normal transcript, and remembers the choice for new sessions. Installing the kit never turns it on. Official Pi 1.8.0 has no compact view, and setup skips the setting there.

**Restart.** Fitch Pi supplies `/restart` and `pi restart`. On official Pi, quit and start Pi again.

## Trust and security

- Pi extensions run with the permissions of the user who started Pi. Project trust is not a sandbox.
- Every person authenticates their own model providers and services.
- The kit contains no keys, OAuth state, private endpoints, browser profiles, saved sessions, or copied service responses.
- Package sources in the manifest are unpinned: an install follows the package's current release or default branch. Review a package before you install it.
- The settings example leaves out the trust setting. Choose `defaultProjectTrust` for your environment.
- Setup consent covers the previewed installs and file changes only. It is not authority for service writes, deployments, or account changes.

For repository checks, see [Development](development.md).
