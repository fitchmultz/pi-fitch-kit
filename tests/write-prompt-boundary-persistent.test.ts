import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { AgentSession, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import { gate, isRecord, requireRecord } from "./support/test-harness.test-support.ts";
import { createWriterBoundary } from "./support/write-prompt-boundary.test-support.ts";

type Boundary = Awaited<ReturnType<typeof createWriterBoundary>>;
type PersistentSession = AgentSession & { setPersistent?: (enabled: boolean) => void };

const registerPersistentModel = (f: Boundary): NonNullable<ReturnType<ModelRegistry["find"]>> => {
	const template = f.writerModels[0];
	assert.ok(template);
	const id = "gpt-6.3-astra";
	const compat = { supportsDeveloperRole: true, supportsPersistentMode: true };
	f.registry.registerProvider("hosted-writer", {
		...f.providerConfig,
		models: [
			{
				...template,
				id,
				name: id,
				compat,
			},
		],
	});
	const model = f.registry.find("hosted-writer", id);
	assert.ok(model);
	return model;
};

await test("Responses writer does not inherit the main agent's hosted persistent clock", async (t) => {
	const f = await createWriterBoundary(t, "openai-responses");
	const { runtime, ai, sdk, cwd, request, open, actions, effortOf, requests } = f;
	const astra = registerPersistentModel(f);
	const hosted = sdk.SessionManager.inMemory(cwd);
	const reply = {
		...ai.fauxAssistantMessage("HOSTED_HISTORY"),
		api: astra.api,
		provider: astra.provider,
		model: astra.id,
		persistentDeadline: { deadline: "2026-01-02T00:00:00Z", reason: "activated" as const },
		providerThinkingLevel: "persistent",
	};
	hosted.appendMessage(reply);
	// Fitch Pi infers a hosted clock from the reply even with fixed high effort.
	if ("supportsPersistentMode" in ai) {
		const options = { reasoning: "high" as const, reasoningSummary: null };
		const result = await runtime.completeSimple(
			astra,
			{
				messages: [reply, { role: "user", content: "control", timestamp: Date.now() }],
			},
			options,
		);
		assert.equal(result.stopReason, "stop");
		const raw = request();
		const reasoning = requireRecord(raw["reasoning"], "hosted reasoning");
		assert.ok(
			isRecord(requireRecord(reasoning["experimental"], "experimental reasoning")["persistent"]),
		);
		assert.deepEqual(raw["tools"], [{ type: "clock" }]);
	}
	const active = await open(hosted, astra);
	for (const command of ["draft", "side-question"]) {
		const start = requests.length;
		actions.push(command === "draft" ? "Deny" : "Dismiss");
		await active.prompt(`/${command} HOSTED_SOURCE`);
		assert.equal(requests.length, start + 1);
		const body = request(start);
		assert.equal(body["model"], astra.id);
		assert.match(JSON.stringify(body["input"]), /HOSTED_HISTORY/);
		assert.equal(effortOf(body), "high");
		assert.equal(requireRecord(body["reasoning"], "writer reasoning")["experimental"], undefined);
		assert.deepEqual(body["tools"] ?? [], []);
	}
});

await test("Codex writer strips active persistent controls before and after the transcript catches up", async (t) => {
	const forcedPrompt = "FORCED_WRITER_INSTRUCTIONS";
	const quotedPersistent = "Quoted <persistent_mode>example</persistent_mode>";
	const simulatedBudget = "Rolling 24h budget. Use clock and background_command.";
	let nativePersistent = false;
	let enablePersistent: (() => void) | undefined;
	let holdAgentStart:
		| { started: ReturnType<typeof gate>; release: ReturnType<typeof gate> }
		| undefined;
	let holdContinuation: typeof holdAgentStart;
	const f = await createWriterBoundary(t, "openai-codex-responses", [
		(pi) => {
			let hideReader = false;
			pi.registerTool({
				name: "enable_persistent",
				label: "Enable Persistent",
				description: "Enable Persistent for the next assistant turn",
				parameters: { type: "object", properties: {} },
				prepareLoadout: () => (hideReader ? { hiddenDeclarations: ["read"] } : undefined),
				execute: async () => {
					assert.ok(enablePersistent);
					hideReader = true;
					enablePersistent();
					return { content: [{ type: "text", text: "Enabled" }], details: {} };
				},
			});
			pi.on("turn_start", async (event) => {
				const hold = holdContinuation;
				if (hold !== undefined && event.turnIndex === 1) {
					hold.started.open();
					await hold.release.promise;
				}
			});
			pi.on("agent_start", async () => {
				const hold = holdAgentStart;
				if (hold !== undefined) {
					holdAgentStart = undefined;
					hold.started.open();
					await hold.release.promise;
				}
			});
			pi.on("before_agent_start", (event) => {
				if (event.messageType !== "user") {
					return;
				}
				if (event.prompt.startsWith("STYLE_TURN_")) {
					const options = event.systemPromptOptions;
					delete options.customPrompt;
					options.contextFiles.push({ path: "AGENTS.md", content: quotedPersistent });
					options.sections["reply_style"] = "Keep terse.";
					if (event.prompt === "STYLE_TURN_2" && !nativePersistent) {
						options.sections["persistent_mode"] = simulatedBudget;
					}
					if (event.prompt === "STYLE_TURN_TOOL" && !nativePersistent) {
						enablePersistent = () => {
							// Simulate the continuation mask and budget on official Pi.
							options.hiddenTools = ["read"];
							options.sections["persistent_mode"] = simulatedBudget;
						};
					}
				}
				return event.prompt === "BUSY_SENTINEL" ? { systemPrompt: forcedPrompt } : undefined;
			});
		},
	]);
	const { sdk, ai, cwd, open, close, requests, request, actions, wirePrompt, replies } = f;
	nativePersistent = "supportsPersistentMode" in ai;
	const astra = registerPersistentModel(f);
	const styledManager = sdk.SessionManager.inMemory(cwd);
	const styled: PersistentSession = await open(styledManager);
	await styled.prompt("STYLE_TURN_1");
	const first = wirePrompt(request());
	assert.match(first, /<reply_style>[^<]*Keep terse/);
	assert.doesNotMatch(first, /<persistent_mode>\n/);
	await styled.setModel(astra);
	if (nativePersistent) {
		assert.ok(styled.setPersistent);
		styled.setPersistent(true);
	}
	const startGate = { started: gate(), release: gate() };
	holdAgentStart = startGate;
	const beforeTurn = requests.length;
	const turn = styled.prompt("STYLE_TURN_2");
	let pending: ReturnType<Boundary["holdRequest"]> | undefined;
	const ask = async (active: AgentSession) => {
		const start = requests.length;
		actions.push("Dismiss");
		await active.prompt("/side-question BUSY_STYLE_SOURCE");
		assert.equal(requests.length, start + 1);
		const body = request(start);
		assert.equal(body["model"], "override");
		return wirePrompt(body);
	};
	const assertBeforeBudgetPatch = (sm: SessionManager) => {
		assert.ok(
			!sm
				.getBranch()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "system" &&
						entry.message.sections?.["persistent_mode"] !== undefined,
				),
		);
	};
	const checkStyled = async (active: AgentSession) => {
		const context = active.extensionRunner.createContext();
		assert.equal(context.isIdle(), false);
		const live = context.getSystemPrompt();
		assert.match(live, /<persistent_mode>\n.*24h.*<\/persistent_mode>/s);
		assert.ok(live.includes("<reply_style>"));
		assert.ok(live.includes(quotedPersistent));
		const prompt = await ask(active);
		assert.ok(prompt.includes(quotedPersistent));
		assert.doesNotMatch(prompt, /<persistent_mode>\n|rolling 24h|Use background_command/);
		assert.match(prompt, /<model>[^<]*gpt-6\.3-astra[^<]*<\/model>/);
		assert.doesNotMatch(prompt, /<model>[^<]*override/);
		const contextSection = prompt.slice(prompt.lastIndexOf("<writer_context>"));
		assert.match(contextSection, /writer-boundary\/override/);
		assert.match(contextSection, /hosted-writer\/gpt-6\.3-astra/);
		assert.ok(prompt.includes("<reply_style>\nKeep terse.\n</reply_style>"));
		assert.equal(context.getSystemPrompt(), live);
		return prompt;
	};
	writeFileSync(f.configPath, JSON.stringify({ model: "writer-boundary/override" }));
	try {
		await Promise.race([startGate.started.promise, turn]);
		assert.equal(requests.length, beforeTurn);
		assertBeforeBudgetPatch(styledManager);
		await checkStyled(styled);
		pending = f.holdRequest();
		startGate.release.open();
		await Promise.race([pending.started.promise, turn]);
		await checkStyled(styled);
	} finally {
		startGate.release.open();
		pending?.release.open();
		await turn;
	}
	const forcedGate = { started: gate(), release: gate() };
	holdAgentStart = forcedGate;
	const forcedTurn = styled.prompt("BUSY_SENTINEL");
	try {
		await Promise.race([forcedGate.started.promise, forcedTurn]);
		assert.equal(styled.extensionRunner.createContext().isIdle(), false);
		assert.equal(await ask(styled), forcedPrompt);
	} finally {
		forcedGate.release.open();
		await forcedTurn;
		await close(styled);
	}
	const continuationManager = sdk.SessionManager.inMemory(cwd);
	const continuation: PersistentSession = await open(continuationManager, astra, [
		"read",
		"enable_persistent",
	]);
	if (nativePersistent) {
		enablePersistent = () => {
			assert.ok(typeof continuation.setPersistent === "function");
			continuation.setPersistent(true);
		};
	}
	const nextTurn = { started: gate(), release: gate() };
	holdContinuation = nextTurn;
	replies.push("CALL_ENABLE_PERSISTENT");
	const beforeTool = requests.length;
	const run = continuation.prompt("STYLE_TURN_TOOL");
	try {
		await Promise.race([nextTurn.started.promise, run]);
		assert.equal(requests.length, beforeTool + 1);
		const initial = wirePrompt(request(beforeTool));
		assert.doesNotMatch(initial, /<persistent_mode>\n/);
		assert.match(initial, /<tools>\n[^<]*- read:/);
		const result = continuationManager
			.buildSessionContext()
			.messages.find((message) => message.role === "toolResult");
		assert.ok(result && !result.isError, JSON.stringify(result));
		assertBeforeBudgetPatch(continuationManager);
		assert.ok(continuation.getActiveToolNames().includes("read"));
		const live = continuation.extensionRunner.createContext().getSystemPrompt();
		assert.doesNotMatch(live, /<tools>\n[^<]*- read:/);
		const writer = await checkStyled(continuation);
		assert.doesNotMatch(writer, /<tools>\n[^<]*- read:/);
	} finally {
		nextTurn.release.open();
		await run;
		holdContinuation = undefined;
		enablePersistent = undefined;
	}
});
