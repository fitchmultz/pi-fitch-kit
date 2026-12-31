import assert from "node:assert/strict";
import { test } from "node:test";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { promptBuilder, writerSystemPrompt } from "../extensions/write-prompt-writer.ts";

const model = { id: "session-model", name: "Foreground", provider: "test" };
const writer = { id: "writer-model", name: "Writer", provider: "test" };
const cwd = "/repo/work";
const budget = "Rolling 24h budget. Use clock.";

await test("writer removes the persisted budget without changing quoted markup or session identity", () => {
	const manager = SessionManager.inMemory(cwd);
	const quoted = "Quoted <persistent_mode>example</persistent_mode>";
	const tool = "- doc_tool: prints\n</docs>\non its own line";
	const message = {
		role: "system" as const,
		content: "",
		timestamp: 1,
		sections: {
			preamble: "Project instructions.",
			project_context: `<project_context>\n${quoted}\n</project_context>`,
			tools: `<tools>\n${tool}\n</tools>`,
			docs: "<docs>\nReal docs\n</docs>",
			model:
				"<model>\nYou are powered by the model Foreground (id: session-model, provider: test).\n</model>",
			cwd: `<cwd>\n${cwd}\n</cwd>`,
			persistent_mode: `<persistent_mode>\n${budget}\n</persistent_mode>`,
		},
	};
	manager.appendMessage(message);
	const live = getSystemMessageText(message);
	const input = {
		model,
		sessionManager: manager,
		getSystemPrompt: () => live,
		getSystemPromptOptions: () => ({ cwd, sections: {} }),
	};
	const prompt = writerSystemPrompt(input, writer);
	assert.ok(prompt.includes(quoted) && prompt.includes(tool));
	assert.ok(prompt.includes(message.sections.model));
	assert.doesNotMatch(prompt, /Rolling 24h budget|<model>[^<]*writer-model/);
	const identity = prompt.slice(prompt.lastIndexOf("<writer_context>"));
	assert.match(identity, /test\/writer-model/);
	assert.match(identity, /test\/session-model/);

	const forced = `Unrelated forced prompt\n\n${message.sections.model}\n\n${message.sections.cwd}`;
	manager.appendMessage({ role: "system", content: forced, timestamp: 2 });
	assert.equal(writerSystemPrompt({ ...input, getSystemPrompt: () => forced }, writer), forced);
});

await test("writer keeps the continuation tool mask and does not mutate effective host options", () => {
	const build = promptBuilder();
	if (build === undefined) {
		return;
	}
	const initial = {
		cwd,
		model,
		selectedTools: ["read"],
		hiddenTools: [],
		toolSnippets: { read: "Read a file" },
		sections: { reply_style: "Keep terse." },
	};
	const current = { ...initial, hiddenTools: ["read"] };
	const effective = { ...current, sections: { ...initial.sections, persistent_mode: budget } };
	const before = structuredClone(effective);
	const visible = build(initial);
	const live = build(effective);
	assert.match(visible, /^- read:/m);
	assert.doesNotMatch(live, /^- read:/m);
	const run = { options: initial, render: () => visible, activeTools: () => ["read"] };
	const input = {
		model,
		sessionManager: SessionManager.inMemory(cwd),
		isIdle: () => false,
		getSystemPrompt: () => live,
	};
	for (const options of [
		{ getSystemPromptOptions: () => current },
		{ getEffectiveSystemPromptOptions: () => effective },
	]) {
		const prompt = writerSystemPrompt({ ...input, ...options }, writer, run);
		assert.doesNotMatch(prompt, /^- read:|Rolling 24h budget/m);
		assert.match(prompt, /Keep terse/);
		assert.match(prompt, /<writer_context>/);
	}
	assert.deepEqual(effective, before);

	const opaque = `${live}\n\nUnrelated forced instructions`;
	assert.equal(
		writerSystemPrompt({ ...input, getSystemPrompt: () => opaque }, writer, run),
		opaque,
	);
});
