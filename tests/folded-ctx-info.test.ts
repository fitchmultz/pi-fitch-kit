import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getInitialSystemMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	KIT_ROOT,
	makeSession,
	preparedPrompt,
	readOverlay,
	removedCwd,
	runPrint,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import { disposeSession, drivenHandlers, handlerFor } from "./support/test-harness.test-support.ts";

await test("/ctx without a UI reports the terminal requirement in print and headless RPC", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const agentDir = join(cwd, "ctx-print");
	mkdirSync(agentDir);
	const { status, stdout, stderr } = runPrint(cwd, agentDir, ["-ne", "-e", KIT_ROOT], "/ctx");
	assert.equal(status, 0, stderr);
	assert.equal(stdout.trim(), "");
	assert.equal(stderr.trim(), "/ctx requires interactive mode");

	const { session, loader } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ctx-info"]);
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

await test("/ctx skips prompt construction in print and RPC sessions", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session, loader } = await makeSession(cwd, SessionManager.inMemory(cwd), ["ctx-info"]);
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

await test("/ctx counts cold Codemode loadout descriptions and captures later prompt transforms", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	const { session, loader } = await makeSession(cwd, journal, [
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
			{ ...preparedPrompt, images: [] },
			options,
		);
		const sections = {
			reply_style: `<reply_style>\n${systemPromptOptions.sections["reply_style"] ?? ""}\n</reply_style>`,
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
		const posthorse = getInitialSystemMessage(transformed)?.sections?.["posthorse"];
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

await test("/ctx opens when the selected execution directory was removed", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const { session, loader } = await makeSession(
		cwd,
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
