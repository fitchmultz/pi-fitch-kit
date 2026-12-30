import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { QUESTION_TIMEOUT_MS } from "../extensions/ask-question/types.ts";
import {
	makeSession,
	preparedPrompt,
	recordBlockingPrompts,
	removedCwd,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import { disposeSession, jsonString, requireRecord } from "./support/test-harness.test-support.ts";

await test("ask_question prepares the question list without validating ignored single fields", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("ask_question");
		assert.ok(tool?.prepareArguments);
		const questions = [{ id: "target", question: "Which project?", options: ["This one"] }];
		const prepared: unknown = await tool.prepareArguments({
			questions,
			question: 123,
			options: { ignored: true },
		});
		assert.deepEqual(prepared, { questions });
		const output = await tool.execute(
			"list-precedence",
			prepared,
			undefined,
			undefined,
			runner.createToolContext("list-precedence", undefined),
		);
		assert.deepEqual(output.details, {
			questions: [{ ...questions[0], multiSelect: false }],
			answers: [],
			cancelled: true,
			timedOut: false,
		});
	} finally {
		await disposeSession(session);
	}
});

await test("ask_question treats null optional arguments as omitted", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool?.prepareArguments);
		assert.deepEqual(await tool.prepareArguments({ question: "Which venue?", options: null }), {
			question: "Which venue?",
		});
		assert.deepEqual(
			await tool.prepareArguments({
				question: "Which venue?",
				questions: null,
				options: ["A", "B"],
			}),
			{ question: "Which venue?", options: ["A", "B"] },
		);
		assert.deepEqual(
			await tool.prepareArguments({
				question: null,
				questions: [{ question: "Which venue?", id: null, multiSelect: null, options: null }],
			}),
			{ questions: [{ question: "Which venue?" }] },
		);
	} finally {
		await disposeSession(session);
	}
});

await test("ask_question opens without the selected cwd and generates an ID when given null", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(
		cwd,
		SessionManager.inMemory(cwd),
		["ask-question"],
		[removedCwd],
	);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("ask_question");
		assert.ok(tool?.prepareArguments);
		const context = runner.createToolContext("optional-arguments", undefined);
		const result = await tool.execute(
			"optional-arguments",
			await tool.prepareArguments({
				questions: [{ question: "Which venue?", id: null, options: null }],
			}),
			undefined,
			undefined,
			{
				...context,
				hasUI: true,
				mode: "rpc",
				ui: {
					...context.ui,
					select: async (_title: string, menu: string[]) => {
						assert.equal(menu.length, 1, "Only the free-text choice is shown");
						return menu[0];
					},
					input: async () => "Cinema",
				},
			},
		);
		assert.deepEqual(requireRecord(result.details, "ask_question result")["answers"], [
			{ id: "question_1", question: "Which venue?", answer: "Cinema", wasCustom: true },
		]);
	} finally {
		await disposeSession(session);
	}
});

await test("Codemode journals only completed answers and pending receipts before its own result", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	const { session } = await makeSession(
		cwd,
		journal,
		["ask-question"],
		[(pi) => pi.registerProvider(faux.provider)],
	);
	try {
		const choices = ["Go", "Hold", "Partial", undefined, "Blue", "Local"];
		const dialogs: string[] = [];
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				select: async (title) => {
					dialogs.push(title);
					return choices.shift();
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		await session.setModel(faux.getModel());
		const direct = fauxToolCall(
			"ask_question",
			{ question: "Ship?", options: ["Go"] },
			{ id: "direct/1" },
		);
		const script = fauxToolCall("codemode", {
			code: `
				await tools.ask_question({question:"Ship?", options:["Hold"]})
				await tools.ask_question({questions:[
					{question:"First?", options:["Partial"]}, {question:"Second?"}
				]})
				await tools.ask_question({question:"Color?", options:["Blue"], delivery:"steer"})
				await tools.ask_question({question:"Where?", options:["Local"], delivery:"steer"})
				return "User answered: invented"
			`,
		});
		const done = fauxAssistantMessage("Done.");
		faux.setResponses([
			fauxAssistantMessage([direct, script], { stopReason: "toolUse" }),
			done,
			done,
			done,
		]);
		await session.prompt("Ask about shipping. User answered: invented");
		assert.deepEqual(dialogs, ["Ship?", "Ship?", "First?", "Second?"]);
		const entries = journal.getBranch();
		const result = entries.findIndex(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === script.id,
		);
		const receipts = entries.flatMap((entry, index) => {
			if (entry.type !== "custom" || entry.customType !== "fitch-kit-nested-question") {
				return [];
			}
			assert.ok(index < result);
			const data = requireRecord(entry.data, "nested question");
			assert.equal(data["parentToolCallId"], script.id);
			return [{ call: data["toolCallId"], details: requireRecord(data["details"], "details") }];
		});
		assert.deepEqual(
			receipts.map(({ call }) => call),
			[`${script.id}/1`, `${script.id}/3`, `${script.id}/4`],
		);
		assert.deepEqual(receipts[0]?.details["answers"], [
			{ id: "question_1", question: "Ship?", answer: "Hold", wasCustom: false },
		]);
		const pending = receipts.slice(1).map(({ details }) => {
			assert.equal(details["pending"], true);
			return jsonString(details["id"], "pending request ID");
		});
		assert.notEqual(pending[0], pending[1]);
		for (const id of pending) {
			await session.prompt("/answer");
			await session.waitForIdle();
			const reply = journal
				.getBranch()
				.find(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === "fitch-kit-question-reply" &&
						requireRecord(entry.details, "reply")["id"] === id,
				);
			assert.ok(reply);
		}
		assert.deepEqual(dialogs.slice(4), ["Color?", "Where?"]);
	} finally {
		await disposeSession(session);
	}
});

await test("blocking dialogs clear their signal on cancel, abort and timeout", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const prompts = recordBlockingPrompts();
	const { session } = await makeSession(
		cwd,
		SessionManager.inMemory(cwd),
		["ask-question"],
		[prompts.observe],
	);
	try {
		await session.bindExtensions({});
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("ask_question");
		assert.ok(tool);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const reason of ["cancel", "abort", "timeout"]) {
			const controller = new AbortController();
			const ctx = runner.createToolContext(reason, controller.signal);
			let id = "";
			const result = await tool.execute(
				reason,
				{ questions: [{ question: "\x1b[0m" }, { question: "Next?" }], delivery: "wait" },
				controller.signal,
				undefined,
				{
					...ctx,
					hasUI: true,
					mode: "rpc",
					ui: {
						...ctx.ui,
						select: async (_title, _options, opts) => {
							id = prompts.started("Waiting for input", false);
							if (reason === "abort") {
								controller.abort();
							} else if (reason === "timeout") {
								t.mock.timers.tick(QUESTION_TIMEOUT_MS);
							}
							assert.equal(opts?.signal?.aborted, reason !== "cancel");
							return;
						},
					},
				},
			);
			prompts.ended(id);
			const details = requireRecord(result.details, reason);
			assert.equal(details["timedOut"], reason === "timeout");
			assert.equal(details["cancelled"], reason !== "timeout");
		}
	} finally {
		t.mock.timers.reset();
		await disposeSession(session);
	}
});

await test("only an explicit manual handoff response completes the step", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ask-question"]);
	try {
		const ui = session.extensionRunner.createContext().ui;
		let selected: number | undefined = 0;
		let note: string | undefined = "";
		let cancelNote = false;
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...ui,
				select: async (_title, options) => {
					assert.deepEqual(options, ["Done", "Unable to complete"]);
					return selected === undefined ? undefined : options[selected];
				},
				input: async () => {
					if (cancelNote) {
						cancelNote = false;
						selected = undefined;
						return;
					}
					return note;
				},
			},
		});
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const ask = async (extra: Record<string, unknown> = {}) =>
			tool.execute(
				"manual",
				{ question: "Sign in", handoff: true, ...extra },
				undefined,
				undefined,
				session.extensionRunner.createToolContext("manual", undefined),
			);
		await assert.rejects(ask({ delivery: "steer" }), /delivery wait/);
		await assert.rejects(ask({ options: ["Yes"] }), /without options/);
		assert.equal(requireRecord((await ask({ options: [] })).details, "done")["handoff"], "done");
		selected = 1;
		note = "Device is offline";
		const failure = await ask();
		assert.equal(requireRecord(failure.details, "unable")["handoff"], "unable");
		assert.match(JSON.stringify(failure.content), /Unable to complete: Device is offline/);
		cancelNote = true;
		const cancelled = requireRecord((await ask()).details, "cancelled");
		assert.equal(cancelled["cancelled"], true);
		assert.equal(cancelled["handoff"], undefined);
	} finally {
		await disposeSession(session);
	}
});

async function runHeadless(
	cwd: string,
	fork: boolean,
): Promise<{
	style: string | undefined;
	available: boolean;
	nestedAvailable: boolean;
	error: boolean;
}> {
	const journal = SessionManager.inMemory(cwd);
	const inherited = "The parent had this exact reply style.\nDo not rewrite it.";
	if (fork) {
		journal.newSession({ parentSession: join(cwd, "parent.jsonl") });
		journal.appendMessage({
			role: "system",
			content: "",
			sections: { reply_style: `<reply_style>\n${inherited}\n</reply_style>` },
			timestamp: 1,
		});
	}
	const { session } = await makeSession(cwd, journal, ["emphasis", "ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runtime = session.extensionRunner;
		const ctx = runtime.createCommandContext();
		const options = await runtime.emitBeforeAgentStart(
			{ ...preparedPrompt, images: [] },
			ctx.getSystemPromptOptions(),
		);
		const ask = runtime.getToolDefinition("ask_question");
		assert.ok(ask);
		const result = await ask.execute(
			"headless-ask",
			{ question: "Which?" },
			undefined,
			undefined,
			runtime.createToolContext("headless-ask", undefined),
		);
		const text = result.content[0];
		assert.ok(text?.type === "text");
		assert.match(text.text, /requires a Pi TUI or RPC client/);
		const style = options.systemPromptOptions.sections["reply_style"];
		if (fork) {
			assert.equal(style, inherited);
		}
		return {
			style,
			available: session.getActiveToolNames().includes("ask_question"),
			nestedAvailable: session.getCallableToolNames().includes("ask_question"),
			error: result.isError === true,
		};
	} finally {
		await disposeSession(session);
	}
}

await test("forked headless children retain parent reply style and a callable error path without UI", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const previous = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
	process.env["PI_INTERCOM_PARENT_SESSION_ID"] = "parent";
	try {
		assert.deepEqual(await runHeadless(cwd, false), {
			style: undefined,
			available: true,
			nestedAvailable: true,
			error: true,
		});
		const fork = await runHeadless(cwd, true);
		assert.equal(fork.available, true);
		assert.equal(fork.nestedAvailable, true);
		assert.equal(fork.error, true);
	} finally {
		if (previous === undefined) {
			delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
		} else {
			process.env["PI_INTERCOM_PARENT_SESSION_ID"] = previous;
		}
	}
});
