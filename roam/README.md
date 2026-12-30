# Fitch Kit

Install the repository root so the Pi Roam worker can load the shared Durable code. Only the main conversation can call `ask_question` and `name_session`. The calculator is available through code mode: `await tools.calculator({ expression: "0.1 + 0.2" })`.

## Questions and handoffs

Answer an agent's question in the conversation or Inbox. Choose one or more options when offered, write your own answer, or decline. For a manual step, choose **Done** or **Unable to complete** and optionally add a note. The first participant to answer settles the request.

- `ask_question` accepts `question`, optional `options`, and `multiSelect`, or an ordered `questions` array. A missing ID becomes `question_1`, `question_2`, and so on. Repeated IDs get a numeric suffix.
- By default, the tool waits for the reply and resumes after a restart without asking twice. Set `handoff: true` with one instruction in `question` and no choices to wait for a manual step.
- With `delivery: "steer"`, the tool returns a pending receipt and `requestId` immediately. When the request settles, Roam sends a status update to the asking conversation. Fitch Kit includes the structured answer in the model's copy of that update.
- Send `readId` alone to `ask_question` to retrieve a request's status and answer from the same session. Send `dismissId` alone to withdraw a pending question. Both take the receipt's `requestId`.

Use `name_session` to set a short, lowercase kebab-case name for the session's overall goal. Keep `coordinator` and each numbered `subagent-<n>` identifier unless the person has explicitly confirmed the change. Only then pass `confirmDropReserved: true`.

## Workspace settings

By default, the calculator and Bash guards are on. The backtick guard blocks backtick command substitution. The tmux guard checks commands and reads scripts through the session's execution environment to protect the default tmux server. The search guard redirects recursive `grep` and `find` searches to the native tools, or to `rg` and `fd` for pipelines.

With new settings, Roam also resizes oversized Claude images, includes the local date in prompts, and logs Gemini cache usage to the server log. Fast and priority tiers are opt-in.

Roam creates **Fitch Kit settings** in Pi. Upgrading keeps existing settings and `pi.json` opt-outs in place. Admins can edit the settings in Roam or turn features off in `pi.json`. For example:

```json
{
	"kinds": {
		"fitchmultz.fitchkit.settings": {
			"value": { "anthropicImageGuard": false, "localDate": false, "geminiTelemetry": false }
		}
	}
}
```

Only changed file values are pushed. Workspace admins can add their own settings, and the nearest readable settings apply without a restart. Set `"lock": true` alongside `value` to enforce Pi's settings and withhold editing.

If you created settings in Pi before automatic setup, Roam 1.12 keeps that item and its values. You can still edit it in the app. `pi.json` values and locks only target the automatically created item, which Roam cannot add while your existing item occupies that spot.
