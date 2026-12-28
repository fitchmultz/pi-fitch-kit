# Fitch Kit

Fitch Kit adds `ask_question`, `name_session`, and `calculator` to Pi Roam. Install the repository root so the worker can load the shared Durable code.

## Questions and handoffs

Answer an agent's question in the conversation or Inbox. Choose one or more options when offered, write your own answer, or decline. For a manual step, choose **Done** or **Unable to complete** and optionally add a note. The first participant to answer settles the request.

- `ask_question` accepts `question`, optional `options`, and `multiSelect`, or an ordered `questions` array. A missing ID becomes `question_1`, `question_2`, and so on. Repeated IDs get a numeric suffix.
- By default, the tool waits for the reply and resumes after a restart without asking twice. Set `handoff: true` with one instruction in `question` and no choices to wait for a manual step.
- With `delivery: "steer"`, the tool returns a pending receipt and `requestId` immediately. When the request settles, Roam sends a status update to the asking conversation. Fitch Kit includes the structured answer in the model's copy of that update.
- Send `readId` alone to `ask_question` to retrieve a request's status and answer from the same session. Send `dismissId` alone to withdraw a pending question. Both take the receipt's `requestId`.

Use `name_session` to set a short, lowercase kebab-case name for the session's overall goal. Keep `coordinator` and each numbered `subagent-<n>` identifier unless the person has explicitly confirmed the change. Only then pass `confirmDropReserved: true`.

## Workspace settings

By default, the calculator and both Bash guards are on. The backtick guard blocks backtick command substitution. The tmux guard checks commands and reads scripts through the session's execution environment to protect the default tmux server.

Workspace admins can add **Fitch Kit settings** to change these defaults, opt into provider service tiers, resize oversized Claude images, include the local date, or log Gemini cache usage. The nearest readable settings apply to the session. Changes take effect without a restart and survive server restarts.
