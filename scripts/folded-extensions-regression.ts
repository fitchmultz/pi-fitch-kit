import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getInitialSystemMessage,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	DefaultResourceLoader,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionFactory,
	initTheme,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import { QUESTION_TIMEOUT_MS } from "../extensions/ask-question/types.ts";
import askQuestion from "../extensions/ask-question.ts";
import type { OverlayCustomFactory } from "../extensions/ctx-info/overlay.ts";
import { renderDecorator } from "../extensions/emphasis/render.ts";
import { pill, toneOf } from "../extensions/emphasis/style.ts";
import {
	isPreviewSectionsRequest,
	PREVIEW_SECTIONS_EVENT,
} from "../extensions/system-prompt-preview.ts";
import {
	commandFor,
	disposeSession,
	drivenHandlers,
	handlerFor,
	jsonField,
	jsonString,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./test-harness.ts";

const cwd = mkdtempSync(join(tmpdir(), "pi-kit-folded-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = cwd;
process.on("exit", () => {
	if (previousAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
	rmSync(cwd, { recursive: true, force: true });
});

function posthorseFixture(pi: ExtensionAPI): void {
	pi.events.on(PREVIEW_SECTIONS_EVENT, (request) => {
		if (isPreviewSectionsRequest(request)) {
			const { sections } = request;
			sections.posthorse = "Idle guidance preview";
		}
	});
	pi.on("context_with_system", (event) => {
		const head = getInitialSystemMessage(event.messages);
		if (head !== undefined) {
			head.sections = {
				...head.sections,
				posthorse: "<posthorse>\nPrepared guidance with a different length\n</posthorse>",
			};
		}
	});
}

async function makeSession(
	journal: SessionManager,
	extensions: string[],
	fixtures: ((pi: ExtensionAPI) => void)[] = [],
) {
	const settingsManager = SettingsManager.inMemory({
		defaultTools: ["read", "codemode", "ask_question", "calculator"],
	});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [
			...extensions.map((name) => join(process.cwd(), `extensions/${name}.ts`)),
			"builtin:codemode",
		],
		extensionFactories: [
			{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
			posthorseFixture,
			...fixtures,
		],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		resourceLoader: loader,
		sessionManager: journal,
		settingsManager,
	});
	return { session, loader };
}

const prompt = { messageType: "user", prompt: "Check the prepared prompt", images: [] } as const;

const kit = resolve(import.meta.dirname, "..");

function runPrint(agentDir: string, args: string[], command: string) {
	const host = fileURLToPath(new URL("..", import.meta.resolve("@earendil-works/pi-coding-agent")));
	const manifest = requireRecord(
		JSON.parse(readFileSync(join(host, "package.json"), "utf8")),
		"Pi package",
	);
	const cli = jsonString(jsonField(manifest, "bin", "Pi package bin").pi, "Pi package bin.pi");
	return spawnSync(
		process.execPath,
		[
			resolve(host, cli),
			"--offline",
			"--no-session",
			"--no-approve",
			"--no-skills",
			"--no-context-files",
			"--no-prompt-templates",
			"--provider",
			"openai",
			"--model",
			"gpt-6-astra",
			"--api-key",
			"fixture-only",
			...args,
			"-p",
			command,
		],
		{
			cwd,
			env: { PATH: process.env.PATH, HOME: cwd, PI_CODING_AGENT_DIR: agentDir },
			encoding: "utf8",
			timeout: 15_000,
		},
	);
}

await test("setup reports working-directory support only when the host ships it", async () => {
	const agentDir = join(cwd, "setup-cwd-probe");
	mkdirSync(agentDir);
	const probe = join(agentDir, "probe.ts");
	writeFileSync(
		probe,
		`export default function (pi) {
			pi.registerCommand("probe-cwd", { handler: async () => {
				const builtin = pi.getAllTools().some(({ name, sourceInfo }) =>
					name === "change_dir" && sourceInfo.path === "builtin:change-working-dir");
				process.stderr.write(String(builtin));
			} });
		}\n`,
	);
	const { status, stderr } = runPrint(agentDir, ["-e", probe], "/probe-cwd");
	assert.equal(status, 0, stderr);
	assert.match(stderr.trim(), /^(true|false)$/);
	const { session } = await makeSession(SessionManager.inMemory(cwd), ["setup-models"]);
	try {
		const runner = session.extensionRunner;
		const tool = runner.getToolDefinition("fitch_setup_models");
		assert.ok(tool);
		const result = await tool.execute(
			"setup-cwd-support",
			{ routes: [] },
			undefined,
			undefined,
			runner.createToolContext("setup-cwd-support", undefined),
		);
		assert.equal(
			requireRecord(result.details, "setup result").supportsBuiltinChangeWorkingDir,
			stderr.trim() === "true",
		);
	} finally {
		await disposeSession(session);
	}
});

await test("bundled emphasis styles assistant replies and adds TUI guidance", async () => {
	const { session, loader } = await makeSession(SessionManager.inMemory(cwd), ["emphasis"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const bundled = loader
			.getExtensions()
			.extensions.find(({ path }) => path === join(kit, "extensions/emphasis.ts"));
		assert.ok(bundled);
		const runner = session.extensionRunner;
		initTheme("dark", false);
		runner.setUIContext(runner.createContext().ui, "tui");
		await runner.emit({ type: "session_start", reason: "startup" });
		if (bundled.markdownTransformer !== undefined) {
			const sample = "All **checks** passed.\n\n[[Done]]";
			assert.notEqual(
				bundled.markdownTransformer.transformer(sample, {
					messageType: "assistant",
					isStreaming: false,
					availableWidth: 80,
				}),
				sample,
			);
		} else {
			const createDecorator: unknown = Reflect.get(bundled, "markdownRenderDecorator");
			assert.ok(typeof createDecorator === "function");
			const decorator: unknown = Reflect.apply(createDecorator, undefined, [
				runner.createContext().ui.theme,
			]);
			const textHook = requireRecord(decorator, "render decorator").text;
			assert.ok(typeof textHook === "function");
			const decorated: unknown = Reflect.apply(textHook, decorator, [
				{
					kind: "text",
					text: "[[Done]]",
					linked: false,
					linePrefix: "",
					headingLevel: 0,
					inStrong: false,
					inItalic: false,
					inQuote: false,
				},
			]);
			assert.notEqual(decorated, undefined);
		}
		const { systemPromptOptions } = await runner.emitBeforeAgentStart(
			{ ...prompt, images: [] },
			runner.createCommandContext().getSystemPromptOptions(),
		);
		const style = systemPromptOptions.sections.reply_style ?? "";
		assert.match(style, /Status pills/);
		assert.match(
			style,
			/When instructions require a final status line, let it carry the closing pill/,
		);
		assert.match(style, /\[\[Needs you\]\]/);
		assert.match(style, /\[\[Decision\]\]/);
		assert.doesNotMatch(style, /\[\[Blocked\]\]/);
		assert.doesNotMatch(style, /an optional \[\[In progress\]\] pill is fine/);
	} finally {
		await disposeSession(session);
	}
});

await test("/ctx without a UI reports the terminal requirement in print and headless RPC", async (t) => {
	const agentDir = join(cwd, "ctx-print");
	mkdirSync(agentDir);
	const { status, stdout, stderr } = runPrint(agentDir, ["-ne", "-e", kit], "/ctx");
	assert.equal(status, 0, stderr);
	assert.equal(stdout.trim(), "");
	assert.equal(stderr.trim(), "/ctx requires interactive mode");

	const { session, loader } = await makeSession(SessionManager.inMemory(cwd), ["ctx-info"]);
	try {
		await session.bindExtensions({ mode: "rpc", onError: ({ error }) => assert.fail(error) });
		const ctx = session.extensionRunner.createCommandContext();
		assert.equal(ctx.hasUI, false);
		const extension = loader.getExtensions().extensions.find(({ commands }) => commands.has("ctx"));
		assert.ok(extension);
		const diagnostic = t.mock.method(process.stderr, "write", () => true);
		const custom = t.mock.method(ctx.ui, "custom", () =>
			assert.fail("headless RPC opened an overlay"),
		);
		const command = extension.commands.get("ctx");
		assert.ok(command);
		await command.handler("", ctx);
		assert.equal(custom.mock.callCount(), 0);
		assert.deepEqual(
			diagnostic.mock.calls.map(({ arguments: args }) => args[0]),
			["/ctx requires interactive mode\n"],
		);
	} finally {
		await disposeSession(session);
	}
});

await test("ask_question prepares the question list without validating ignored single fields", async () => {
	const { session } = await makeSession(SessionManager.inMemory(cwd), ["ask-question"]);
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

function removedCwd(pi: ExtensionAPI): void {
	pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
		Reflect.set(requireRecord(request, "cwd request"), "result", {
			error: "Working directory unavailable",
		});
	});
}

await test("ask_question treats null optional arguments as omitted", async () => {
	const { session } = await makeSession(SessionManager.inMemory(cwd), ["ask-question"]);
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

await test("ask_question opens without the selected cwd and generates an ID when given null", async () => {
	const { session } = await makeSession(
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
		assert.deepEqual(requireRecord(result.details, "ask_question result").answers, [
			{ id: "question_1", question: "Which venue?", answer: "Cinema", wasCustom: true },
		]);
	} finally {
		await disposeSession(session);
	}
});

await test("Codemode journals only completed answers and pending receipts before its own result", async () => {
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	const { session } = await makeSession(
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
			assert.equal(data.parentToolCallId, script.id);
			return [{ call: data.toolCallId, details: requireRecord(data.details, "details") }];
		});
		assert.deepEqual(
			receipts.map(({ call }) => call),
			[`${script.id}/1`, `${script.id}/3`, `${script.id}/4`],
		);
		assert.deepEqual(receipts[0]?.details.answers, [
			{ id: "question_1", question: "Ship?", answer: "Hold", wasCustom: false },
		]);
		const pending = receipts.slice(1).map(({ details }) => {
			assert.equal(details.pending, true);
			return jsonString(details.id, "pending request ID");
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
						requireRecord(entry.details, "reply").id === id,
				);
			assert.ok(reply);
		}
		assert.deepEqual(dialogs.slice(4), ["Color?", "Where?"]);
	} finally {
		await disposeSession(session);
	}
});

await test("pending questions survive reload, follow the active branch and close on delivered replies", async (t) => {
	const journal = SessionManager.inMemory(cwd);
	const before = journal.appendCustomEntry("before-question");
	const { session } = await makeSession(journal, ["ask-question"]);
	const ui = session.extensionRunner.createContext().ui;
	const dialogs: string[] = [];
	let widget = "";
	const choices: (string | undefined)[] = [];
	let hold: Promise<string | undefined> | undefined;
	const send = t.mock.method(session, "sendCustomMessage", async () => {
		/* delivered below */
	});
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				select: async (title) => {
					dialogs.push(title);
					return hold ?? choices.shift();
				},
				input: async () => "  YAML  ",
			},
			onError: ({ error }) => assert.fail(error),
		});
		const answer = async () => {
			const runner = session.extensionRunner;
			const command = runner.getCommand("answer");
			assert.ok(command);
			await command.handler("", runner.createCommandContext());
		};
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const context = session.extensionRunner.createToolContext("steer", undefined);
		const result = await tool.execute(
			"steer",
			{
				delivery: "steer",
				questions: [
					{ question: "Format?", options: ["CSV", "JSON"] },
					{ question: "Destination?", options: ["Local", "Cloud"] },
				],
			},
			undefined,
			undefined,
			context,
		);
		const queued = requireRecord(result.details, "pending");
		assert.equal(queued.pending, true);
		const id = jsonString(queued.id, "pending request ID");
		assert.ok(
			result.content.some(
				(block) =>
					block.type === "text" && block.text.includes(`ask_question({dismissId:"${id}"})`),
			),
		);
		assert.match(widget, /Format\?/);
		assert.deepEqual(dialogs, []);
		const pending = journal.getLeafId();
		assert.ok(pending !== null);
		await session.reload();
		assert.match(widget, /Format\?/);
		const deferred = Promise.withResolvers<string | undefined>();
		hold = deferred.promise;
		const stale = answer();
		journal.branch(before);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: pending,
			newLeafId: before,
		});
		deferred.resolve("CSV");
		await stale;
		assert.equal(send.mock.callCount(), 0);
		assert.equal(widget, "");
		journal.branch(pending);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: before,
			newLeafId: pending,
		});
		assert.match(widget, /Format\?/);
		hold = undefined;
		choices.push("JSON", "Local");
		await answer();
		await answer();
		assert.equal(send.mock.callCount(), 1);
		const first = send.mock.calls[0];
		assert.ok(first);
		const [reply, options] = first.arguments;
		assert.ok(reply);
		assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
		assert.match(jsonString(reply.content, "answer"), /Format\?\nJSON/);
		assert.deepEqual(reply.details, {
			id,
			questions: queued.questions,
			answers: [
				{ id: "question_1", question: "Format?", answer: "JSON", wasCustom: false },
				{ id: "question_2", question: "Destination?", answer: "Local", wasCustom: false },
			],
			cancelled: false,
			timedOut: false,
		});
		await session.extensionRunner.emit({ type: "agent_settled", aborted: true });
		assert.match(widget, /Format\?/, "aborting before delivery restores the question");
		await session.reload();
		assert.match(widget, /Format\?/, "queue admission alone is not proof of delivery");
		choices.push("Type a custom answer", undefined);
		await answer();
		const cancel = send.mock.calls[1]?.arguments[0];
		assert.ok(cancel);
		assert.match(jsonString(cancel.content, "cancellation"), /cancelled.*No answer or approval/);
		assert.deepEqual(cancel.details, {
			id,
			questions: queued.questions,
			answers: [{ id: "question_1", question: "Format?", answer: "YAML", wasCustom: true }],
			cancelled: true,
			timedOut: false,
		});
		journal.appendCustomMessageEntry(
			cancel.customType,
			cancel.content,
			cancel.display,
			cancel.details,
		);
		await session.reload();
		assert.equal(widget, "");
		await answer();
		assert.equal(send.mock.callCount(), 2);
	} finally {
		await disposeSession(session);
	}
});

await test("ask-question shares one deferred branch scan across pending and grill-me restore", async (t) => {
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("fitch-kit-pending-question", {
		sessionId: journal.getSessionId(),
		id: "shared-scan-question",
		questions: [
			{
				id: "question_1",
				question: "Ship shared scan?",
				options: ["Yes", "No"],
				multiSelect: false,
			},
		],
	});
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	const loaded = await loadFactory(cwd, askQuestion);
	const handlers = drivenHandlers(soleExtension(loaded));
	const getBranch = t.mock.method(journal, "getBranch");
	let widget: unknown;
	const ctx = {
		hasUI: true,
		mode: "rpc",
		sessionManager: journal,
		ui: {
			setWidget: (_key: string, content: unknown) => {
				widget = content;
			},
			setStatus: () => undefined,
			notify: () => undefined,
			theme: { fg: (_color: string, text: string) => text },
		},
	};
	const startEvent = { type: "session_start", reason: "startup" };
	for (const handler of handlers.session_start ?? []) {
		await handler(startEvent, ctx);
	}
	assert.equal(getBranch.mock.callCount(), 1, "session_start must read the deferred branch once");
	assert.ok(Array.isArray(widget));
	assert.match(widget.join("\n"), /Ship shared scan\?/);
	const treeEvent = { type: "session_tree", oldLeafId: null, newLeafId: null };
	for (const handler of handlers.session_tree ?? []) {
		await handler(treeEvent, ctx);
	}
	assert.equal(getBranch.mock.callCount(), 2, "session_tree must read the deferred branch once");
});

await test("dismiss only the requested pending question, never a queued reply", async (t) => {
	const journal = SessionManager.inMemory(cwd);
	const { session } = await makeSession(journal, ["ask-question"]);
	const opened = Promise.withResolvers<AbortSignal>();
	const choice = Promise.withResolvers<string>();
	let widget = "";
	const send = t.mock.method(session, "sendCustomMessage", async () => {
		/* Keep the reply queued. */
	});
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				select: async (_title, _options, opts) => {
					assert.ok(opts?.signal);
					opened.resolve(opts.signal);
					return choice.promise;
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const call = async (args: Record<string, unknown>) => {
			const runner = session.extensionRunner;
			const tool = runner.getToolDefinition("ask_question");
			assert.ok(tool?.prepareArguments);
			const params = await tool.prepareArguments(args);
			const result = await tool.execute(
				"ask",
				params,
				undefined,
				undefined,
				runner.createToolContext("ask", undefined),
			);
			return requireRecord(result.details, "question result");
		};
		const queue = async (question: string) =>
			jsonString((await call({ delivery: "steer", question, options: ["Yes"] })).id, "request ID");
		const answer = async () => {
			const runner = session.extensionRunner;
			const command = runner.getCommand("answer");
			assert.ok(command);
			await command.handler("", runner.createCommandContext());
		};
		const first = await queue("First?");
		const second = await queue("Second?");
		const original = journal.getLeafId();
		assert.ok(original !== null);
		for (const extra of [
			{ question: "New?" },
			{ questions: [] },
			{ delivery: "wait" },
			{ handoff: false },
			{ options: [] },
			{ multiSelect: false },
		]) {
			await assert.rejects(call({ dismissId: first, ...extra }), /dismissId/);
		}
		await assert.rejects(call({ dismissId: "  " }), /dismissId/);
		assert.equal(journal.getLeafId(), original);
		assert.match(widget, /First\?/);

		const answering = answer();
		const signal = await opened.promise;
		assert.equal((await call({ dismissId: second })).dismissed, true);
		assert.equal(signal.aborted, false);
		const third = await queue("Third?");
		assert.deepEqual(await call({ dismissId: first }), {
			id: first,
			dismissed: true,
			cancelled: true,
			timedOut: false,
			questions: [],
			answers: [],
		});
		assert.equal(signal.aborted, true);
		assert.match(widget, /Third\?/);
		choice.resolve("Yes");
		await answering;
		assert.equal(send.mock.callCount(), 0);
		const dismissed = journal.getLeafId();
		assert.ok(dismissed !== null);
		await session.reload();
		assert.match(widget, /Third\?/);
		assert.equal((await call({ dismissId: first })).dismissed, false);
		await answer();
		assert.equal((await call({ dismissId: third })).dismissed, false);
		await answer();
		assert.equal(send.mock.callCount(), 1);
		assert.equal(
			requireRecord(send.mock.calls[0]?.arguments[0]?.details, "queued reply").id,
			third,
		);
		assert.equal(journal.getLeafId(), dismissed);

		journal.branch(original);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: dismissed,
			newLeafId: original,
		});
		assert.equal((await call({ dismissId: third })).dismissed, false);
		assert.equal(journal.getLeafId(), original);
		assert.match(widget, /First\?/);
		await call({ dismissId: first });
		assert.match(widget, /Second\?/);
	} finally {
		await disposeSession(session);
	}
});

function recordBlockingPrompts() {
	const events: unknown[] = [];
	return {
		events,
		observe: (pi: ExtensionAPI) => {
			pi.events.on("pi-fitch-kit:blocking-prompt", (event) => {
				events.push(event);
			});
		},
		started(summary: string, handoff: boolean) {
			const id = jsonString(requireRecord(events[0], "blocking prompt").id, "prompt ID");
			assert.notEqual(id, "");
			assert.deepEqual(events, [{ active: true, id, summary, handoff }]);
			return id;
		},
		ended(id: string) {
			assert.deepEqual(events.slice(1), [{ active: false, id }]);
			events.length = 0;
		},
	};
}

await test("blocking dialogs clear their signal on cancel, abort and timeout", async (t) => {
	const prompts = recordBlockingPrompts();
	const { session } = await makeSession(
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
			assert.equal(details.timedOut, reason === "timeout");
			assert.equal(details.cancelled, reason !== "timeout");
		}
	} finally {
		t.mock.timers.reset();
		await disposeSession(session);
	}
});

await test("only an explicit manual handoff response completes the step", async () => {
	const { session } = await makeSession(SessionManager.inMemory(cwd), ["ask-question"]);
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
		assert.equal(requireRecord((await ask({ options: [] })).details, "done").handoff, "done");
		selected = 1;
		note = "Device is offline";
		const failure = await ask();
		assert.equal(requireRecord(failure.details, "unable").handoff, "unable");
		assert.match(JSON.stringify(failure.content), /Unable to complete: Device is offline/);
		cancelNote = true;
		const cancelled = requireRecord((await ask()).details, "cancelled");
		assert.equal(cancelled.cancelled, true);
		assert.equal(cancelled.handoff, undefined);
	} finally {
		await disposeSession(session);
	}
});

async function readOverlay(
	loader: DefaultResourceLoader,
	session: AgentSession,
	overrides: object = {},
): Promise<string> {
	const extension = loader.getExtensions().extensions.find(({ commands }) => commands.has("ctx"));
	assert.ok(extension);
	const ctx = session.extensionRunner.createCommandContext();
	let screen = "";
	const overlayContext = {
		...ctx,
		...overrides,
		mode: "tui",
		hasUI: true,
		ui: {
			...ctx.ui,
			custom: async (factory: OverlayCustomFactory) => {
				const theme = {
					fg: (_name: unknown, text: string) => text,
					bg: (_name: unknown, text: string) => text,
					bold: (text: string) => text,
				};
				const overlay = factory(
					{
						requestRender() {
							return;
						},
						terminal: { rows: 100 },
					},
					theme,
					{ getKeys: () => [], matches: () => false },
					() => {
						return;
					},
				);
				overlay.handleInput?.("e");
				screen = stripTerminalSequences(overlay.render(100).join("\n"));
				return null;
			},
		},
	};
	await commandFor(extension.commands, "ctx").handler("", overlayContext);
	return screen;
}

await test("/ctx skips prompt construction in print and RPC sessions", async () => {
	const { session, loader } = await makeSession(SessionManager.inMemory(cwd), ["ctx-info"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const extension = loader.getExtensions().extensions.find(({ commands }) => commands.has("ctx"));
		assert.ok(extension);
		const handlers = drivenHandlers(extension);
		const ctx = session.extensionRunner.createCommandContext();
		let builds = 0;
		let current = "settled";
		const getSystemPrompt = () => {
			builds++;
			return current;
		};
		const settle = async (mode: string) => {
			const target = {
				...ctx,
				mode,
				hasUI: mode !== "print",
				getSystemPrompt,
			};
			await handlerFor(handlers, "context_with_system")(
				{
					messages: Object.freeze([
						Object.freeze({ role: "system", content: "prepared", timestamp: 1 }),
					]),
				},
				target,
			);
			await handlerFor(handlers, "before_provider_request")({}, target);
			await handlerFor(handlers, "agent_settled")({}, target);
		};
		await settle("print");
		await settle("rpc");
		assert.equal(builds, 0);
		await settle("tui");
		assert.equal(builds, 1, "TUI snapshots rendered text at settlement");
		assert.match(
			await readOverlay(loader, session, { getSystemPrompt }),
			/last prepared request prompt/,
		);
		current = "changed";
		assert.match(await readOverlay(loader, session, { getSystemPrompt }), /current Pi prompt/);
	} finally {
		await disposeSession(session);
	}
});

await test("/ctx counts cold Codemode loadout descriptions and captures later prompt transforms", async () => {
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	const { session, loader } = await makeSession(journal, [
		"ctx-info",
		"emphasis",
		"ask-question",
		"calculator",
	]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const cold = await readOverlay(loader, session);
		assert.match(cold, /reply_style\s+\d+/);
		assert.match(cold, /posthorse\s+12/);
		assert.match(cold, /grill_me\s+\d+/);
		const ctxExtension = loader
			.getExtensions()
			.extensions.find(({ commands }) => commands.has("ctx"));
		assert.ok(ctxExtension);
		assert.equal(ctxExtension.handlers.has("before_agent_start"), false);
		const calculator = session.state.tools.find((tool) => tool.name === "calculator");
		assert.ok(calculator);
		// Official Pi 1.10.0 uses "Codemode: "; Fitch Pi #799 uses "Codemode returns ".
		const codemodeFooter = /Codemode(?::| returns) /;
		assert.match(calculator.description, codemodeFooter);
		const calculatorCount = Math.ceil(
			(calculator.name + calculator.description + JSON.stringify(calculator.parameters)).length / 4,
		);
		assert.match(cold, new RegExp(`\\bcalculator\\s+${calculatorCount}\\b`));
		const read = session.state.tools.find((tool) => tool.name === "read");
		assert.ok(read);
		assert.match(read.description, codemodeFooter);
		const count = Math.ceil(
			(read.name + read.description + JSON.stringify(read.parameters)).length / 4,
		);
		assert.match(cold, new RegExp(`\\bread\\s+${count}\\b`));

		const runner = session.extensionRunner;
		runner.setUIContext(runner.createContext().ui, "tui");
		const options = runner.createCommandContext().getSystemPromptOptions();
		const { systemPromptOptions } = await runner.emitBeforeAgentStart(
			{ ...prompt, images: [] },
			options,
		);
		const sections = {
			reply_style: `<reply_style>\n${systemPromptOptions.sections.reply_style ?? ""}\n</reply_style>`,
		};
		const transformed = await runner.emitContext([
			{
				role: "system",
				content: "System",
				sections,
				toolsAdded: session.state.tools.map(({ name, description }) => ({
					name,
					description,
					parameters: session.getToolDefinition(name)?.parameters ?? {},
				})),
				timestamp: 1,
			},
		]);
		await runner.emitBeforeProviderRequest({});
		await runner.emit({ type: "agent_settled", aborted: false });
		const prepared = await readOverlay(loader, session);
		const posthorse = getInitialSystemMessage(transformed)?.sections?.posthorse;
		assert.equal(typeof posthorse, "string");
		const guidanceCount = Math.ceil(String(posthorse).length / 4);
		assert.notEqual(guidanceCount, 12);
		assert.match(prepared, new RegExp(`posthorse\\s+${guidanceCount}\\b`));
		assert.match(prepared, /reply_style\s+\d+/);
		assert.match(prepared, /last prepared request prompt/);
		session.setActiveToolsByName(
			session.getActiveToolNames().filter((name) => name !== "calculator"),
		);
		assert.match(await readOverlay(loader, session), /current Pi prompt/);
	} finally {
		await disposeSession(session);
	}
});

await test("/ctx opens when the selected execution directory was removed", async () => {
	const { session, loader } = await makeSession(
		SessionManager.inMemory(cwd),
		["ctx-info"],
		[removedCwd],
	);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		assert.match(await readOverlay(loader, session), /\bread\s+\d+/);
	} finally {
		await disposeSession(session);
	}
});

async function headless(fork: boolean): Promise<{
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
	const { session } = await makeSession(journal, ["emphasis", "ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const runtime = session.extensionRunner;
		const ctx = runtime.createCommandContext();
		const options = await runtime.emitBeforeAgentStart(
			{ ...prompt, images: [] },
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
		const style = options.systemPromptOptions.sections.reply_style;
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

await test("forked headless children retain parent reply style and a callable error path without UI", async () => {
	const previous = process.env.PI_INTERCOM_PARENT_SESSION_ID;
	process.env.PI_INTERCOM_PARENT_SESSION_ID = "parent";
	try {
		assert.deepEqual(await headless(false), {
			style: undefined,
			available: true,
			nestedAvailable: true,
			error: true,
		});
		const fork = await headless(true);
		assert.equal(fork.available, true);
		assert.equal(fork.nestedAvailable, true);
		assert.equal(fork.error, true);
	} finally {
		if (previous === undefined) {
			delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
		} else {
			process.env.PI_INTERCOM_PARENT_SESSION_ID = previous;
		}
	}
});

// Native Pi owns dispatch, focus, and mouse hit testing; only terminal I/O is in memory.
function memoryTerminal() {
	let input: ((data: string) => void) | undefined;
	let resize: (() => void) | undefined;
	let columns = 80;
	let output = "";
	const terminal: Terminal = {
		get columns() {
			return columns;
		},
		rows: 24,
		kittyProtocolActive: false,
		start(onInput, onResize) {
			input = onInput;
			resize = onResize;
		},
		stop() {
			input = undefined;
			resize = undefined;
		},
		async drainInput() {
			return;
		},
		write(data) {
			output += data;
		},
		moveBy() {
			return;
		},
		hideCursor() {
			return;
		},
		showCursor() {
			return;
		},
		clearLine() {
			return;
		},
		clearFromCursor() {
			return;
		},
		clearScreen() {
			return;
		},
		setTitle() {
			return;
		},
		setProgress() {
			return;
		},
		setProgramStatus() {
			return;
		},
	};
	return {
		terminal,
		send(data: string) {
			assert.ok(input, "Pi started terminal input");
			input(data);
		},
		resize(nextColumns: number) {
			assert.ok(resize, "Pi started terminal resize");
			columns = nextColumns;
			resize();
		},
		output: () => stripTerminalSequences(output),
		clear() {
			output = "";
		},
	};
}

async function stopInteractive(mode: { stop: () => void | Promise<void> }): Promise<void> {
	await mode.stop();
}

await test(
	"question form stays blocked through paging, context and editing, but not deferred answers",
	{ timeout: 8_000 },
	async (t) => {
		const prompts = recordBlockingPrompts();
		const states: unknown[] = [];
		const keybindingsPath = join(cwd, "keybindings.json");
		writeFileSync(keybindingsPath, JSON.stringify({ "tui.select.confirm": ["enter", "alt+x"] }));
		t.after(() => rmSync(keybindingsPath));
		const settingsManager = SettingsManager.inMemory({
			tuiMode: "fullscreen",
			theme: "dark",
			quietStartup: true,
		});
		const journal = SessionManager.inMemory(cwd);
		journal.appendMessage({
			role: "bashExecution",
			command: "printed output",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			output: Array.from({ length: 30 }, (_, i) => `Command output line ${i + 1}`).join("\n"),
			timestamp: 1,
		});
		const runtime = await createAgentSessionRuntime(
			async ({ cwd: sessionCwd, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd: sessionCwd,
					agentDir: cwd,
					settingsManager,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						additionalExtensionPaths: [join(process.cwd(), "extensions/ask-question.ts")],
						extensionFactories: [
							prompts.observe,
							(pi) => {
								pi.events.on("pi-ask-question:state", (event) => {
									states.push(event);
								});
							},
						],
					},
				});
				return {
					...(await createAgentSessionFromServices({
						services,
						sessionManager,
						tools: ["ask_question"],
					})),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd, agentDir: cwd, sessionManager: journal },
		);
		const device = memoryTerminal();
		const mode = new InteractiveMode(runtime, {
			terminal: device.terminal,
			initialThemeSetting: "dark",
		});
		const waitForOutput = (pattern: RegExp) =>
			t.waitFor(
				() => {
					assert.match(device.output(), pattern);
				},
				{ interval: 10, timeout: 2_000 },
			);
		try {
			await mode.init();
			const tool = runtime.session.state.tools.find(({ name }) => name === "ask_question");
			assert.ok(tool);
			const runner = runtime.session.extensionRunner;
			const custom = t.mock.method(runner.createContext().ui, "custom");
			const question = Array.from({ length: 32 }, (_, i) => `Decision line ${i + 1}`).join("\n");
			const answer = tool.execute("tui-choice", {
				question,
				options: ["Accept", "Decline"],
				delivery: "wait",
			});
			await t.waitFor(
				() => {
					assert.match(device.output(), /Decision line 1\b/);
				},
				{ interval: 10, timeout: 2_000 },
			);
			const summary = question.replaceAll("\n", " ").slice(0, 180);
			const id = prompts.started(summary, false);
			assert.equal(requireRecord(states[0], "remote prompt").promptId, id);
			assert.deepEqual(custom.mock.calls[0]?.arguments[1]?.blocked, {
				kind: "question",
				message: summary,
			});
			const modifier = process.platform === "darwin" ? "option" : "alt";
			assert.ok(device.output().includes(`enter/${modifier}+x select`));
			device.clear();
			device.send("\x1b[6~");
			await waitForOutput(/Decision line (1[1-9]|2\d)\b/);
			device.clear();
			device.send("\x1b[<64;5;20M");
			await waitForOutput(/Decision line \d+/);
			device.send("\x0f");
			await waitForOutput(/return to question/);
			const beforePageUp = device.output();
			device.send("\x1b[5~");
			device.send("\x1b[5~");
			await t.waitFor(
				() => {
					const output = device.output();
					assert.match(output.slice(beforePageUp.length), /Command output line \d+\b/);
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.equal(prompts.started(summary, false), id);
			device.clear();
			device.send("\x0f");
			await waitForOutput(/ctrl\+o read context/);
			device.clear();
			device.send("\x0f");
			await waitForOutput(/return to question/);
			device.clear();
			device.send("\x1b");
			await waitForOutput(/ctrl\+o read context/);
			device.send("\x1b[B");
			device.send("\x1b[B");
			device.send("\r");
			device.send("reviewing");
			await t.waitFor(
				() => {
					assert.match(device.output(), /reviewing/);
					assert.deepEqual(states.at(-1), { status: "closed", promptId: id });
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.equal(prompts.started(summary, false), id);
			device.send("\x1b");
			device.send("\x1b[A");
			device.send("\x1b[A");
			device.send("\r");
			const result = await answer;
			prompts.ended(id);
			assert.equal(result.isError, undefined);
			assert.match(JSON.stringify(result.content), /Accept/);
			const manual = tool.execute("manual", {
				question: "  \x1b[1mSign\x1b[0m \n\t in  ",
				handoff: true,
			});
			await t.waitFor(
				() => {
					prompts.started("Sign in", true);
					assert.deepEqual(custom.mock.calls[1]?.arguments[1]?.blocked, {
						kind: "question",
						message: "Sign in",
					});
				},
				{ interval: 10, timeout: 2_000 },
			);
			const manualId = prompts.started("Sign in", true);
			device.send("\r");
			device.send("\r");
			assert.equal(requireRecord((await manual).details, "handoff").handoff, "done");
			prompts.ended(manualId);
			device.clear();
			const pending = await tool.execute("later", {
				question: "Choose format",
				options: ["CSV", "JSON"],
				delivery: "steer",
			});
			assert.equal(requireRecord(pending.details, "pending").pending, true);
			await waitForOutput(/Pending question · \/answer · F8 · Choose format/);
			const send = t.mock.method(runtime.session, "sendCustomMessage", async () => {
				/* inspect submission below */
			});
			device.clear();
			const command = runner.getCommand("answer");
			assert.ok(command);
			const deferred = command.handler("", runner.createCommandContext());
			await t.waitFor(
				() => {
					assert.match(device.output(), /Ready · question pending · f8 later/);
					assert.deepEqual(prompts.events, []);
					assert.ok(
						!("blocked" in requireRecord(custom.mock.calls[2]?.arguments[1], "deferred overlay")),
					);
				},
				{ interval: 10, timeout: 2_000 },
			);
			device.send("\x1b[B");
			device.send("\x1b[B");
			device.send("\r");
			device.send("draft");
			device.clear();
			device.send("\x1b[19~");
			await deferred;
			await t.waitFor(
				() => {
					assert.equal(send.mock.callCount(), 0);
					assert.match(device.output(), /Pending question · \/answer/);
					assert.deepEqual(prompts.events, []);
				},
				{ interval: 10, timeout: 2_000 },
			);
			device.clear();
			device.send("\x1b[19~");
			await waitForOutput(/draft/);
			const interrupt = tool.execute("blocking", {
				question: "Destination?",
				options: ["Local", "Cloud"],
			});
			await waitForOutput(/Destination\?/);
			device.send("\r");
			assert.match(JSON.stringify((await interrupt).content), /Local/);
			device.clear();
			device.send("\x1b[19~");
			await waitForOutput(/draft/);
			device.clear();
			device.send("\x1b");
			await waitForOutput(/options/);
			// JSON is the sixth row from the bottom of the 24-line terminal.
			device.send("\x1b[<0;6;19M");
			device.send("\x1b[<64;6;19M");
			device.clear();
			device.resize(75);
			await waitForOutput(/JSON/);
			device.send("\x1b[<0;6;19m");
			await t.waitFor(
				() => {
					assert.equal(send.mock.callCount(), 1);
				},
				{ interval: 10, timeout: 2_000 },
			);
			assert.match(
				jsonString(send.mock.calls[0]?.arguments[0]?.content, "submitted answer"),
				/Choose format\nJSON/,
			);
		} finally {
			await stopInteractive(mode);
			await runtime.dispose();
		}
	},
);

await test(
	"emphasis styles restored assistant messages across /resume (switchSession) and /reload",
	{ timeout: 8_000 },
	async () => {
		const settingsManager = SettingsManager.inMemory({
			tuiMode: "regular",
			theme: "dark",
			quietStartup: true,
		});
		const saved = SessionManager.create(cwd, cwd);
		saved.appendMessage({
			role: "user",
			content: "Status?",
			timestamp: 1,
		});
		saved.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "All **checks** passed.\n\n[[Done]]" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-6-astra",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		const savedPath = saved.getSessionFile();
		assert.ok(savedPath !== undefined && savedPath.length > 0);

		const runtime = await createAgentSessionRuntime(
			async ({ cwd: sessionCwd, sessionManager }) => {
				const services = await createAgentSessionServices({
					cwd: sessionCwd,
					agentDir: cwd,
					settingsManager,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noContextFiles: true,
						additionalExtensionPaths: [join(process.cwd(), "extensions/emphasis.ts")],
					},
				});
				return {
					...(await createAgentSessionFromServices({
						services,
						sessionManager,
					})),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) },
		);
		const device = memoryTerminal();
		const mode = new InteractiveMode(runtime, {
			terminal: device.terminal,
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			device.clear();
			const switched = await runtime.switchSession(savedPath);
			assert.equal(switched.cancelled, false);
			await delay(50);
			const resumed = device.output();
			assert.match(resumed, /All checks passed\./);
			assert.doesNotMatch(
				resumed,
				/\[\[Done\]\]/,
				"resumed assistant message should render [[Done]] as a styled pill",
			);
			assert.match(
				resumed,
				/\uf00c\s+Done/,
				"resumed assistant message should include the Done pill icon",
			);

			// Reloading keeps emphasis styling on the rebuilt transcript.
			device.clear();
			await runtime.session.extensionRunner.createCommandContext().reload();
			await delay(50);
			assert.match(device.output(), /Reloaded keybindings/);
			// Clear pre-reload frames captured while handleReloadCommand showed its reload box,
			// then force a clean post-reload full-frame repaint via terminal resize.
			device.clear();
			device.resize(81);
			await delay(50);
			const reloaded = device.output();
			assert.match(reloaded, /All checks passed\./);
			assert.doesNotMatch(
				reloaded,
				/\[\[Done\]\]/,
				"reloaded assistant message should render [[Done]] as a styled pill",
			);
			assert.match(
				reloaded,
				/\uf00c\s+Done/,
				"reloaded assistant message should include the Done pill icon",
			);
		} finally {
			await stopInteractive(mode);
			await runtime.dispose();
		}
	},
);

await test("context hooks request shared messages; only finite stream routes get a provider filter", async (t) => {
	const { default: guard } = await import("../extensions/anthropic-image-guard.ts");
	const { default: ctxInfo } = await import("../extensions/ctx-info.ts");
	const { default: localDate } = await import("../extensions/local-date.ts");
	const { default: sessionName } = await import("../extensions/session-name.ts");
	const { default: fast } = await import("../extensions/fast-mode.ts");
	const { default: telemetry } = await import("../extensions/gemini-cache-telemetry.ts");

	async function subscription(factory: ExtensionFactory, event: string, expected: unknown) {
		return loadFactory(cwd, async (pi) => {
			const on = t.mock.method(pi, "on");
			await factory(pi);
			const calls: readonly { arguments: readonly unknown[] }[] = on.mock.calls;
			const matches = calls.filter((call) => call.arguments[0] === event);
			assert.equal(matches.length, 1, factory.name);
			assert.deepEqual(matches[0]?.arguments[2], expected, factory.name);
		});
	}
	for (const factory of [guard, ctxInfo, sessionName]) {
		await subscription(factory, "context_with_system", { readOnly: true });
	}
	await subscription(fast, "provider_stream_event", { providers: ["openai", "chatgpt-rotate"] });
	await subscription(telemetry, "provider_stream_event", undefined);

	const loaded = await subscription(localDate, "context_with_system", { readOnly: true });
	const [extension] = loaded.extensions;
	assert.ok(extension);
	const handlers = drivenHandlers(extension);
	const sessionManager = SessionManager.inMemory(cwd);
	loaded.runtime.appendEntry = (type, data) => sessionManager.appendCustomEntry(type, data);
	const system = Object.freeze({ role: "system", content: "prompt", timestamp: 1 });
	const user = Object.freeze({ role: "user", content: "next", timestamp: 2 });
	const messages = Object.freeze([system, user]);
	await handlerFor(handlers, "turn_start")({});
	const result = await handlerFor(handlers, "context_with_system")(
		{ messages },
		{ sessionManager },
	);
	const replay = requireRecord(result, "local date replay").messages;
	assert.ok(Array.isArray(replay));
	assert.equal(replay.length, 3);
	assert.equal(replay[0], system);
	assert.equal(replay[1], user);
	assert.equal(requireRecord(replay[2], "date marker").customType, "fitch-kit-local-date");
});

await test("extension startup defers command UIs, media processing and calculation", async () => {
	const probeScript = [
		"import { registerHooks } from 'node:module';",
		"const loaded = [];",
		"registerHooks({",
		"  resolve(specifier, context, nextResolve) {",
		"    if (!context.parentURL?.includes('/node_modules/')) loaded.push(specifier);",
		"    return nextResolve(specifier, context);",
		"  },",
		"});",
		"const entries = (await import('./package.json', { with: { type: 'json' } })).default.pi.extensions;",
		"for (const spec of entries) if (spec !== './extensions/setup-models.ts') await import(spec);",
		"const calcMod = await import('./dist/extensions/calculator.js');",
		"const { default: registerGuard, inspectShellCommand } = await import('./dist/extensions/tmux-guard.js');",
		"let guard;",
		"registerGuard({ on(name, handler) { if (name === 'tool_call') guard = handler; } });",
		"for (const toolName of ['bash', 'background_command']) {",
		"  await guard({ type: 'tool_call', toolName, input: { command: 'git status' } }, { cwd: process.cwd() });",
		"}",
		"await inspectShellCommand('git status', process.cwd());",
		"const { prepareClaudeImages, fitClaudeRequest } = await import('./dist/extensions/anthropic-image-guard.js');",
		"const model = { api: 'anthropic-messages', id: 'claude-test' };",
		"const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];",
		"await prepareClaudeImages(model, messages);",
		"await fitClaudeRequest(model, { messages });",
		"const loadedAtStartup = [...loaded];",
		"let tool;",
		"calcMod.default({ registerTool(def) { tool = def; } });",
		"const result = await tool.execute('id-1', { expression: '0.1 + 0.2' });",
		"console.log(JSON.stringify({ loadedAtStartup, loadedAfterCalc: [...loaded], value: result.details.value }));",
	].join("\n");
	const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
		cwd: kit,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	const parsed = requireRecord(JSON.parse(probe.stdout.trim()), "lazy import probe");
	const startupSpecs = Array.isArray(parsed.loadedAtStartup)
		? parsed.loadedAtStartup.map(String)
		: [];
	const afterCalcSpecs = Array.isArray(parsed.loadedAfterCalc)
		? parsed.loadedAfterCalc.map(String)
		: [];
	const deferredPackages = new Set([
		"decimal.js",
		"entities",
		"entities/decode",
		"eventsource-parser",
		"eventsource-parser/stream",
		"expr-eval-fork",
		"marked",
		"unbash",
	]);
	const deferred = [
		"anthropic-image-resize-",
		"ask-dialogs-",
		"ask-keyboard-",
		"question-form-",
		"copy-message-clipboard-",
		"copy-message-content-",
		"copy-message-view-",
		"breakdown-",
		"stash-picker-",
		"overlay-",
		"tmux-guard-inspect-",
		"tts-speech-",
		"tts-player-",
		"tts-picker-",
		"write-prompt-dialog-",
		"write-prompt-history-",
		"calculator-eval-",
	];
	assert.deepEqual(
		startupSpecs.filter(
			(spec) =>
				deferredPackages.has(spec) ||
				spec.endsWith(".ts") ||
				deferred.some((chunk) => spec.includes(`/${chunk}`)),
		),
		[],
		"startup, plain shell calls and text requests must not load heavy modules",
	);
	assert.equal(
		afterCalcSpecs.some((spec) => spec.includes("/calculator-eval-")),
		true,
		"executing calculator must dynamically import its evaluation chunk",
	);
	assert.equal(parsed.value, "0.3");

	// ctx-info must defer createCodemodeExtension() preview setup until /ctx is invoked in TUI.
	const ctxProbeScript = [
		"const { default: registerCtx } = await import('./extensions/ctx-info.ts');",
		"let codemodeSpreads = 0;",
		"let schemaReads = 0;",
		"const hooks = new Map();",
		"const parameters = { toJSON() { schemaReads++; return {}; } };",
		"const registered = new Map();",
		"const basePi = {",
		"  on(name, handler) { hooks.set(name, handler); return () => undefined; },",
		"  registerCommand(name, def) { registered.set(name, def); },",
		"  registerMessageRenderer() { throw new Error('preview must not register a host message renderer'); },",
		"  registerTool() {},",
		"  getActiveTools() { return ['test']; },",
		"  getAllTools() { return [{ name: 'test', description: 'tool', parameters }]; },",
		"  events: { emit() {}, on() { return () => undefined; } },",
		"};",
		"const fakePi = new Proxy(basePi, {",
		"  ownKeys(target) {",
		"    codemodeSpreads += 1;",
		"    return Reflect.ownKeys(target);",
		"  },",
		"});",
		"const ret = registerCtx(fakePi);",
		"const spreadsAfterRegister = codemodeSpreads;",
		"await registered.get('ctx').handler('', { hasUI: false, mode: 'print' });",
		"const spreadsAfterHeadlessCtx = codemodeSpreads;",
		"const tuiCtx = {",
		"  hasUI: true,",
		"  mode: 'tui',",
		"  cwd: process.cwd(),",
		"  model: { id: 'test', provider: 'test', contextWindow: 100000 },",
		"  getSystemPrompt: () => 'sys',",
		"  getSystemPromptOptions: () => ({ cwd: process.cwd() }),",
		"  getContextUsage: () => undefined,",
		"  sessionManager: { getSessionId: () => 's1', getBranch: () => [], getLeafId: () => null },",
		"  ui: { custom: async () => null, notify() {} },",
		"};",
		"for (let i = 0; i < 2; i++) {",
		"  hooks.get('context_with_system')({ messages: [{ role: 'system', content: 'sys', timestamp: i }] });",
		"  hooks.get('before_provider_request')({}, tuiCtx);",
		"}",
		"if (schemaReads !== 0) throw new Error('provider requests serialized the tool schemas');",
		"await registered.get('ctx').handler('', tuiCtx);",
		"const spreadsAfterFirstTuiCtx = codemodeSpreads;",
		"await registered.get('ctx').handler('', tuiCtx);",
		"const spreadsAfterSecondTuiCtx = codemodeSpreads;",
		"console.log(JSON.stringify({ syncRegister: ret === undefined, spreadsAfterRegister, spreadsAfterHeadlessCtx, spreadsAfterFirstTuiCtx, spreadsAfterSecondTuiCtx }));",
	].join("\n");
	const ctxProbe = spawnSync(process.execPath, ["--input-type=module", "-e", ctxProbeScript], {
		cwd: kit,
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(ctxProbe.status, 0, ctxProbe.stderr);
	const ctxParsed = requireRecord(JSON.parse(ctxProbe.stdout.trim()), "ctx lazy probe");
	assert.equal(
		ctxParsed.syncRegister,
		true,
		"registerCtx must register synchronously without awaiting codemode preview",
	);
	assert.equal(
		ctxParsed.spreadsAfterRegister,
		0,
		"registerCtx must not invoke createCodemodeExtension() at startup",
	);
	assert.equal(
		ctxParsed.spreadsAfterHeadlessCtx,
		0,
		"headless /ctx must not invoke createCodemodeExtension()",
	);
	assert.equal(
		ctxParsed.spreadsAfterFirstTuiCtx,
		1,
		"first TUI /ctx must lazily invoke createCodemodeExtension() once",
	);
	assert.equal(
		ctxParsed.spreadsAfterSecondTuiCtx,
		1,
		"subsequent TUI /ctx must reuse cached codemode preview",
	);
});

await test("emphasis render fast-path, tone map, and preview-listener shutdown cleanup", async () => {
	const palette = {
		bold: (text: string) => `<B>${text}</B>`,
		passed: (text: string) => `<OK>${text}</OK>`,
		failed: (text: string) => `<ERR>${text}</ERR>`,
		arrow: (text: string) => `<ARW>${text}</ARW>`,
		tree: (text: string) => `<TR>${text}</TR>`,
		pills: {
			success: { label: "[S]", cap: "" },
			error: { label: "[E]", cap: "" },
			warning: { label: "[W]", cap: "" },
			danger: { label: "[D]", cap: "" },
			mode: { label: "[M]", cap: "" },
			owner: { label: "[O]", cap: "" },
			neutral: { label: "[N]", cap: "" },
		},
		roundCaps: false,
	};
	const decorator = renderDecorator(palette);
	const baseSpan = {
		kind: "text" as const,
		linked: false,
		linePrefix: "",
		headingLevel: 0,
		inStrong: false,
		inItalic: false,
		inQuote: false,
	};
	assert.equal(decorator.text({ ...baseSpan, text: "plain prose without markers" }), undefined);
	assert.deepEqual(
		decorator.text({ ...baseSpan, inStrong: true, text: "plain bold without markers" }),
		{ style: { open: "<B>", close: "</B>" } },
	);
	// Repeated decorated spans must not suffer stateful regex lastIndex drift.
	for (let i = 0; i < 3; i++) {
		const decorated = decorator.text({ ...baseSpan, text: "✓ [[Done]] → ├──" });
		assert.equal(decorated?.replacements?.length, 4, `iteration ${i} must match all 4 decorations`);
	}
	assert.equal(toneOf("Destructive"), "danger");
	assert.equal(toneOf("Blocked"), "error");
	assert.equal(toneOf("In progress"), "warning");
	assert.equal(toneOf("Passed 12/12"), "success");
	assert.equal(toneOf("Verify"), "mode");
	assert.equal(toneOf("Owned"), "owner");
	assert.equal(toneOf("Custom"), "neutral");
	assert.match(pill("ok", palette.pills, false, false, false), /\[S\].*Done/);

	// Unsubscribing PREVIEW_SECTIONS_EVENT on session_shutdown detaches both emphasis and grill-me listeners.
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	let emitPreview: ((payload: unknown) => void) | undefined;
	const { session } = await makeSession(
		journal,
		["emphasis", "ask-question"],
		[
			(pi) => {
				emitPreview = (payload) => pi.events.emit(PREVIEW_SECTIONS_EVENT, payload);
			},
		],
	);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		assert.ok(emitPreview !== undefined);
		const runner = session.extensionRunner;
		initTheme("dark", false);
		runner.setUIContext(runner.createContext().ui, "tui");
		await runner.emit({ type: "session_start", reason: "startup" });
		const beforeSections: Record<string, string> = {};
		emitPreview({
			ctx: runner.createCommandContext(),
			sections: beforeSections,
		});
		assert.ok(
			beforeSections.reply_style !== undefined,
			"emphasis preview listener active before shutdown",
		);
		assert.ok(
			beforeSections.grill_me !== undefined,
			"grill-me preview listener active before shutdown",
		);

		await runner.emit({ type: "session_shutdown", reason: "quit" });
		const afterSections: Record<string, string> = {};
		emitPreview({
			ctx: runner.createCommandContext(),
			sections: afterSections,
		});
		assert.equal(
			afterSections.reply_style,
			undefined,
			"emphasis must unsubscribe PREVIEW_SECTIONS_EVENT on session_shutdown",
		);
		assert.equal(
			afterSections.grill_me,
			undefined,
			"grill-me must unsubscribe PREVIEW_SECTIONS_EVENT on session_shutdown",
		);
	} finally {
		await disposeSession(session);
	}
});

await test("pending questions stay consistent across context_edit removals and replacements", async () => {
	const journal = SessionManager.inMemory(cwd);
	const { session } = await makeSession(journal, ["ask-question"]);
	let widget = "";
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const queued = requireRecord(
			(
				await tool.execute(
					"edit-pending",
					{ delivery: "steer", question: "Keep after edit?", options: ["Yes", "No"] },
					undefined,
					undefined,
					session.extensionRunner.createToolContext("edit-pending", undefined),
				)
			).details,
			"queued question",
		);
		const id = jsonString(queued.id, "pending id");
		assert.match(widget, /Keep after edit\?/);

		const replyId = journal.appendCustomMessageEntry(
			"fitch-kit-question-reply",
			"User answered: Yes",
			true,
			{ id, questions: queued.questions, answers: [], cancelled: false, timedOut: false },
		);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: null,
			newLeafId: replyId,
		});
		assert.equal(widget, "", "delivered reply closes pending question");

		const deletedReply = journal.appendContextEdit(replyId, null);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: replyId,
			newLeafId: deletedReply,
		});
		assert.match(
			widget,
			/Keep after edit\?/,
			"context_edit omitting the reply must reopen the pending question",
		);

		const restoredReply = journal.appendContextEdit(replyId, {
			content: "User answered: No",
		});
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: deletedReply,
			newLeafId: restoredReply,
		});
		assert.equal(widget, "", "latest non-null context_edit restores the delivered reply");
	} finally {
		await disposeSession(session);
	}

	const sessionId = "synthetic-session";
	const loaded = await loadFactory(cwd, askQuestion);
	const handlers = drivenHandlers(soleExtension(loaded));
	const pendingEntry = {
		type: "custom",
		id: "p1",
		parentId: null,
		timestamp: "2026-12-27T00:00:00.000Z",
		customType: "fitch-kit-pending-question",
		data: {
			sessionId,
			id: "q-1",
			questions: [
				{ id: "question_1", question: "Still open?", options: ["Yes"], multiSelect: false },
			],
		},
	};
	const dismissalEntry = {
		type: "custom",
		id: "d1",
		parentId: "p1",
		timestamp: "2026-12-27T00:00:01.000Z",
		customType: "fitch-kit-question-dismissal",
		data: "q-1",
	};
	for (const [entries, expected] of [
		[
			[
				pendingEntry,
				dismissalEntry,
				{
					type: "context_edit",
					id: "e1",
					parentId: "d1",
					timestamp: "2026-12-27T00:00:02.000Z",
					targetId: "d1",
					replacement: null,
				},
			],
			/Still open\?/,
		],
		[
			[
				pendingEntry,
				{
					type: "context_edit",
					id: "e2",
					parentId: "p1",
					timestamp: "2026-12-27T00:00:02.000Z",
					targetId: "p1",
					replacement: null,
				},
			],
			/^$/,
		],
	] as const) {
		let captured = "";
		const ctx = {
			hasUI: true,
			mode: "rpc",
			sessionManager: {
				getSessionId: () => sessionId,
				getLeafId: () => entries.at(-1)?.id ?? null,
				getBranch: () => entries,
			},
			ui: {
				setWidget: (_key: string, content: unknown) => {
					captured = Array.isArray(content) ? content.join("\n") : "";
				},
				setStatus: () => undefined,
				notify: () => undefined,
				theme: { fg: (_color: string, text: string) => text },
			},
		};
		for (const handler of handlers.session_start ?? []) {
			await handler({ type: "session_start", reason: "startup" }, ctx);
		}
		assert.match(captured, expected);
	}
});

await test("pending questions reopen and remain answerable after native agent_before_settle context_edit", async () => {
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	let replyId: string | undefined;
	let editedOnce = false;
	const { session } = await makeSession(
		journal,
		["ask-question"],
		[
			(pi) => {
				pi.registerProvider(faux.provider);
				pi.on("agent_before_settle", () => {
					if (editedOnce || replyId === undefined) {
						return;
					}
					editedOnce = true;
					return { entries: [{ type: "context_edit", targetId: replyId, replacement: null }] };
				});
			},
		],
	);
	let widget = "";
	const notices: string[] = [];
	const dialogs: string[] = [];
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				notify: (message) => {
					notices.push(message);
				},
				select: async (title, options) => {
					dialogs.push(title);
					return options[0];
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		await session.setModel(faux.getModel());
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const queued = requireRecord(
			(
				await tool.execute(
					"settle-edit",
					{ delivery: "steer", question: "Reopened after settle?", options: ["Yes", "No"] },
					undefined,
					undefined,
					session.extensionRunner.createToolContext("settle-edit", undefined),
				)
			).details,
			"queued question",
		);
		const id = jsonString(queued.id, "pending id");
		replyId = journal.appendCustomMessageEntry(
			"fitch-kit-question-reply",
			"User answered: Yes",
			true,
			{ id, questions: queued.questions, answers: [], cancelled: false, timedOut: false },
		);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: null,
			newLeafId: replyId,
		});
		assert.equal(widget, "", "reply initially closes pending question");

		faux.setResponses([fauxAssistantMessage("Done."), fauxAssistantMessage("Acknowledged.")]);
		await session.prompt("Trigger settle");
		await session.waitForIdle();
		assert.equal(editedOnce, true, "native agent_before_settle must have committed context_edit");
		assert.match(
			widget,
			/Reopened after settle\?/,
			"widget must reopen after native agent_before_settle context_edit",
		);

		const answerCmd = session.extensionRunner.getCommand("answer");
		assert.ok(answerCmd);
		await answerCmd.handler("", session.extensionRunner.createCommandContext());
		await session.waitForIdle();
		assert.deepEqual(dialogs, ["Reopened after settle?"]);
		assert.equal(notices.includes("No pending question."), false);
	} finally {
		await disposeSession(session);
	}
});

await test("agent_before_settle restoring a reply aborts an open reopened answer dialog", async () => {
	const journal = SessionManager.inMemory(cwd);
	const faux = fauxProvider();
	let replyId: string | undefined;
	let settlePhase = 0;
	const { session } = await makeSession(
		journal,
		["ask-question"],
		[
			(pi) => {
				pi.registerProvider(faux.provider);
				pi.on("agent_before_settle", () => {
					if (replyId === undefined) {
						return;
					}
					if (settlePhase === 0) {
						settlePhase = 1;
						return { entries: [{ type: "context_edit", targetId: replyId, replacement: null }] };
					}
					if (settlePhase === 1) {
						settlePhase = 2;
						const original = journal.getEntry(replyId);
						if (original?.type === "custom_message") {
							return {
								entries: [{ type: "context_edit", targetId: replyId, replacement: original }],
							};
						}
					}
					return;
				});
			},
		],
	);
	let widget = "";
	let dialogAborted = false;
	let resolveDialog: ((value: string | undefined) => void) | undefined;
	const dialogOpened = Promise.withResolvers<undefined>();
	let sendCount = 0;
	try {
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...session.extensionRunner.createContext().ui,
				setWidget: (_key, content) => {
					widget = Array.isArray(content) ? content.join("\n") : "";
				},
				notify: (message) => {
					assert.notEqual(message, "");
				},
				select: async (_title, _options, opts) => {
					dialogOpened.resolve(undefined);
					return new Promise<string | undefined>((finishSelect) => {
						resolveDialog = finishSelect;
						opts?.signal?.addEventListener(
							"abort",
							() => {
								dialogAborted = true;
								finishSelect(undefined);
							},
							{ once: true },
						);
					});
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
		const originalSend = session.sendCustomMessage.bind(session);
		session.sendCustomMessage = async (message, options) => {
			sendCount += 1;
			return originalSend(message, options);
		};
		await session.setModel(faux.getModel());
		const tool = session.extensionRunner.getToolDefinition("ask_question");
		assert.ok(tool);
		const queued = requireRecord(
			(
				await tool.execute(
					"restore-edit",
					{ delivery: "steer", question: "Still pending?", options: ["Yes", "No"] },
					undefined,
					undefined,
					session.extensionRunner.createToolContext("restore-edit", undefined),
				)
			).details,
			"queued question",
		);
		const id = jsonString(queued.id, "pending id");
		replyId = journal.appendCustomMessageEntry(
			"fitch-kit-question-reply",
			"User answered: Yes",
			true,
			{ id, questions: queued.questions, answers: [], cancelled: false, timedOut: false },
		);
		await session.extensionRunner.emit({
			type: "session_tree",
			oldLeafId: null,
			newLeafId: replyId,
		});

		faux.setResponses([fauxAssistantMessage("Removed."), fauxAssistantMessage("Restored.")]);
		await session.prompt("Remove reply");
		await session.waitForIdle();
		assert.equal(settlePhase, 1);

		const answerCmd = session.extensionRunner.getCommand("answer");
		assert.ok(answerCmd);
		const answerRun = answerCmd.handler("", session.extensionRunner.createCommandContext());
		await dialogOpened.promise;

		await session.prompt("Restore reply");
		await session.waitForIdle();
		assert.equal(settlePhase, 2);
		assert.equal(
			dialogAborted,
			true,
			"restoring the reply must abort the open reopened answer dialog",
		);
		resolveDialog?.("Yes");
		await answerRun;
		assert.equal(sendCount, 0, "aborted dialog must never attempt to send a discarded answer");
		assert.equal(widget, "", "restoring the reply must clear the pending widget");
	} finally {
		await disposeSession(session);
	}
});

await test("clean footer notifies outside the TUI and reconciles once after disabled updates", async (t) => {
	const { default: cleanFooter } = await import("../extensions/clean-footer.ts");
	const loaded = await loadFactory(cwd, cleanFooter);
	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	const notices: Array<[string, string | undefined]> = [];
	const footerFactories: unknown[] = [];
	const entries = [
		{
			type: "session_info",
			id: "i1",
			parentId: null,
			timestamp: "2026-12-28T00:00:00.000Z",
			name: "While disabled",
		},
		{
			type: "message",
			id: "m1",
			parentId: "i1",
			timestamp: "2026-12-28T00:00:01.000Z",
			message: { role: "assistant", usage: { input: 10, cacheRead: 90, cacheWrite: 0 } },
		},
	];
	let entryScans = 0;
	const sessionManager = {
		getSessionId: () => "s1",
		getSessionFile: () => "s1.jsonl",
		getLeafId: () => "m1",
		getCwd: () => cwd,
		getBranch: () => entries,
		getEntries: () => {
			entryScans += 1;
			return entries;
		},
		getEntry: () => entries[1],
	};
	const notify = (message: string, level?: string): void => {
		notices.push([message, level]);
	};
	const tuiCtx = {
		mode: "tui",
		hasUI: true,
		sessionManager,
		ui: {
			setFooter: (factory: unknown) => {
				footerFactories.push(factory);
			},
			notify,
		},
	};
	const rpcCtx = {
		mode: "rpc",
		hasUI: true,
		sessionManager,
		ui: { notify },
	};
	const printCtx = {
		mode: "print",
		hasUI: false,
		sessionManager,
		ui: { notify },
	};
	const command = commandFor(extension.commands, "clean-footer");
	await command.handler("", rpcCtx);
	assert.deepEqual(notices.at(-1), ["Clean footer requires interactive mode", "warning"]);

	const stderr: string[] = [];
	const stderrMock = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	const noticesBeforePrint = notices.length;
	await command.handler("", printCtx);
	stderrMock.mock.restore();
	assert.deepEqual(stderr, ["Clean footer requires interactive mode\n"]);
	assert.equal(notices.length, noticesBeforePrint);

	await handlerFor(handlers, "session_start")({ type: "session_start", reason: "startup" }, tuiCtx);
	assert.equal(entryScans, 1);
	await command.handler("", tuiCtx);
	assert.equal(footerFactories.at(-1), undefined);

	entryScans = 0;
	await handlerFor(handlers, "message_end")(
		{
			type: "message_end",
			message: { role: "assistant", usage: { input: 1, cacheRead: 9, cacheWrite: 0 } },
		},
		tuiCtx,
	);
	await handlerFor(handlers, "session_info_changed")(
		{ type: "session_info_changed", name: "Renamed while disabled" },
		tuiCtx,
	);
	await handlerFor(handlers, "model_select")({ type: "model_select" }, tuiCtx);
	await handlerFor(handlers, "session_tree")({ type: "session_tree" }, tuiCtx);
	await handlerFor(handlers, "session_compact")({ type: "session_compact" }, tuiCtx);
	await handlerFor(handlers, "agent_settled")({ type: "agent_settled" }, tuiCtx);
	assert.equal(entryScans, 0, "disabled footer events must not scan session history");

	await command.handler("", tuiCtx);
	assert.equal(entryScans, 1, "re-enabling reconciles stale footer facts once");
	assert.equal(notices.at(-1)?.[0], "Clean footer enabled");
});
