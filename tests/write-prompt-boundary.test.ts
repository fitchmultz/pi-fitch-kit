import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { isRecord, requireRecord } from "./support/test-harness.test-support.ts";
import {
	createWriterBoundary,
	png,
	systemInstructions,
	writerApis,
	writerReply,
} from "./support/write-prompt-boundary.test-support.ts";
import { expectedReframeMessage } from "./support/write-prompt-harness.test-support.ts";

const historicalTool = {
	name: "historical_tool",
	description: "OLD_SCHEMA_SENTINEL",
	parameters: { type: "object", properties: {} },
};

for (const api of writerApis) {
	await test(`${api}: each writer stays off transcript and sends only the active context, without tools`, async (t) => {
		let toolExecutions = 0;
		const f = await createWriterBoundary(t, api, [
			(pi) => {
				pi.registerTool({
					...historicalTool,
					label: "Historical tool",
					execute: async () => {
						toolExecutions++;
						throw new Error("Writer executed a main-agent tool");
					},
				});
			},
		]);
		const responses = api !== "openai-completions";
		const summaryControl = { reasoning: "high" as const, reasoningSummary: null };
		const control = await f.runtime.completeSimple(
			f.model,
			{
				tools: [historicalTool],
				messages: [{ role: "user", content: "control", timestamp: 0 }],
			},
			summaryControl,
		);
		assert.equal(control.stopReason, "stop");
		assert.match(
			JSON.stringify(f.request()["tools"]),
			/historical_tool/,
			"the host serializer supports real tool declarations",
		);
		const controlReasoning = f.request()["reasoning"];
		const canOmitSummary = isRecord(controlReasoning) && controlReasoning["summary"] === undefined;

		const manager = f.sdk.SessionManager.inMemory(f.cwd);
		manager.appendMessage({
			role: "system",
			content: "",
			sections: { preamble: "OLD_INSTRUCTIONS" },
			toolsAdded: [historicalTool],
			timestamp: 1,
		});
		manager.appendMessage({ role: "user", content: "CONVERSATION_SENTINEL", timestamp: 2 });
		manager.appendMessage({
			...f.ai.fauxAssistantMessage("HISTORY_REPLY"),
			api: f.model.api,
			provider: f.model.provider,
			model: f.model.id,
			content: [
				{
					type: "thinking",
					thinking: "PRIVATE_THINKING",
					thinkingSignature: JSON.stringify({
						type: "reasoning",
						id: "rs_history",
						summary: [],
						encrypted_content: "ENCRYPTED_REASONING",
					}),
				},
				{
					type: "text",
					text: "HISTORY_REPLY",
					textSignature: JSON.stringify({ v: 1, id: "msg_history", phase: "commentary" }),
				},
				{
					type: "toolCall",
					id: "call-1",
					name: historicalTool.name,
					arguments: { query: "ARG_SENTINEL" },
				},
			],
			stopReason: "toolUse",
		});
		manager.appendMessage({
			role: "toolResult",
			toolName: historicalTool.name,
			toolCallId: "call-1",
			isError: true,
			timestamp: 4,
			content: [
				{ type: "text", text: "RESULT_HEAD" },
				{ type: "image", data: png, mimeType: "image/png" },
				{ type: "text", text: "RESULT_TAIL" },
			],
		});
		const leaf = manager.getLeafId();
		assert.ok(leaf !== null);
		manager.appendMessage({ role: "user", content: "OFF_BRANCH_SENTINEL", timestamp: 5 });
		manager.branch(leaf);
		const session = await f.open(manager, f.model, [historicalTool.name]);
		writeFileSync(f.configPath, JSON.stringify({ model: "writer-boundary/override" }));
		const before = structuredClone(manager.buildSessionContext().messages);
		const identityStart = f.identities.length;
		for (const command of [
			"draft",
			"ambitious",
			"unreasonable",
			"ste",
			"reframe",
			"reframe-ambitious",
			"xqc",
			"side-question",
		]) {
			const start = f.requests.length;
			const entriesBefore = structuredClone(manager.getEntries());
			const previewStart = f.previews.length;
			const isQuestion = command === "side-question";
			const isReframe = command === "reframe" || command === "reframe-ambitious";
			const stages = command === "xqc" ? 2 : 1;
			if (command === "xqc") {
				f.replies.push("EXTRACTED_BRIEF", writerReply);
			}
			f.actions.push(isQuestion ? "Dismiss" : "Deny");
			await session.prompt(`/${command} SOURCE_SENTINEL`);
			const calls = f.requests.slice(start);
			assert.equal(calls.length, stages, command);
			assert.deepEqual(
				f.previews.slice(previewStart),
				[isReframe ? expectedReframeMessage("SOURCE_SENTINEL", writerReply) : writerReply],
				"only the complete draft reaches review",
			);
			for (const body of calls) {
				const writer = isReframe ? "writer" : "override";
				assert.equal(body["model"], writer);
				assert.equal(f.effortOf(body), "high");
				const prompt = f.wirePrompt(body);
				assert.equal(JSON.stringify(body).split(systemInstructions).length - 1, 1);
				assert.match(prompt, /<model>[^<]*provider: writer-boundary\)[^<]*<\/model>/);
				assert.doesNotMatch(prompt, /<model>[^<]*override/);
				const context = prompt.slice(prompt.lastIndexOf("<writer_context>"));
				assert.ok(context.startsWith("<writer_context>"));
				assert.ok(context.includes(`writer-boundary/${writer}`));
				assert.deepEqual(body["tools"] ?? [], []);
				assert.doesNotMatch(
					JSON.stringify(f.wireMessages(body)),
					/tool_calls|tool_call_id|function_call|OLD_INSTRUCTIONS|OLD_SCHEMA_SENTINEL|OFF_BRANCH_SENTINEL|PRIVATE_THINKING|ENCRYPTED_REASONING|msg_history/,
				);
				if (responses) {
					assert.equal(body["max_output_tokens"], 1000);
					assert.equal(body["temperature"], undefined);
					if (canOmitSummary) {
						assert.equal(
							requireRecord(body["reasoning"], "writer reasoning")["summary"],
							undefined,
						);
					}
					if (api === "openai-codex-responses") {
						assert.equal(body["prompt_cache_options"], undefined);
					}
				}
			}
			const first = f.request(start);
			const serialized = JSON.stringify(first);
			assert.match(serialized, /CONVERSATION_SENTINEL.*HISTORY_REPLY.*ARG_SENTINEL/);
			assert.match(
				serialized,
				new RegExp(`RESULT_HEAD.*data:image/png;base64,${png.slice(0, 20)}.*RESULT_TAIL`),
			);
			assert.match(f.wireTask(start), /SOURCE_SENTINEL/);
			const entries = manager.getEntries();
			assert.deepEqual(entries.slice(0, entriesBefore.length), entriesBefore);
			assert.deepEqual(
				entries.slice(entriesBefore.length).map((entry) => {
					assert.ok(entry.type === "usage");
					return [entry.kind, entry.provider, entry.usage.totalTokens];
				}),
				Array.from({ length: stages }, () => [
					isQuestion ? "side_question" : "write_prompt",
					"writer-boundary",
					responses ? 12 : 0,
				]),
			);
		}
		assert.deepEqual(manager.buildSessionContext().messages, before);
		assert.equal(toolExecutions, 0);
		const writerIdentities = new Set(f.identities.slice(identityStart));
		assert.equal(writerIdentities.size, 1, "all writer commands share the same provider session");
		assert.equal(
			typeof f.identities.at(-1),
			"string",
			"the native serializer carried that provider session",
		);
	});
}
