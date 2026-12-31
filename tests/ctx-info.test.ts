import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxProvider, getInitialSystemMessage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	estimateTokens,
	type ExtensionAPI,
	type ExtensionContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	KIT_ROOT,
	makeSession,
	preparedPrompt,
	readOverlay,
	runPrint,
	useFoldedWorkspace,
} from "./support/folded-extensions-harness.test-support.ts";
import {
	disposeSession,
	drivenHandlers,
	handlerFor,
	makeStoredPng,
	requireRecord,
} from "./support/test-harness.test-support.ts";

async function contextFixture(
	t: TestContext,
	options: {
		extensions?: string[];
		fixtures?: ((pi: ExtensionAPI) => void)[];
		seed?: (journal: SessionManager) => void;
	} = {},
) {
	const resources: { session?: AgentSession } = {};
	t.after(() => disposeSession(resources.session));
	const cwd = useFoldedWorkspace(t);
	const journal = SessionManager.inMemory(cwd);
	options.seed?.(journal);
	const { session, loader } = await makeSession(
		cwd,
		journal,
		["ctx-info", ...(options.extensions ?? [])],
		options.fixtures,
	);
	resources.session = session;
	await session.bindExtensions({
		mode: "rpc",
		onError: ({ error }) => assert.fail(error),
	});
	const extension = loader.getExtensions().extensions.find(({ commands }) => commands.has("ctx"));
	assert.ok(extension);
	const handlers = drivenHandlers(extension);
	return {
		cwd,
		session,
		on: (name: string) => handlerFor(handlers, name),
		show: (overrides?: object) => readOverlay(loader, session, overrides),
	};
}

function rowCount(screen: string, label: string): number {
	const match = new RegExp(`^.*\\b${RegExp.escape(label)}\\s+([\\d,]+)\\b`, "m").exec(screen);
	assert.ok(match?.[1] !== undefined, `${label} has a token count`);
	return Number(match[1].replaceAll(",", ""));
}

await test("/ctx reports the terminal requirement in print and headless RPC", async (t) => {
	const { cwd, session } = await contextFixture(t);
	const agentDir = join(cwd, "ctx-print");
	mkdirSync(agentDir);
	const { status, stdout, stderr } = runPrint(cwd, agentDir, ["-ne", "-e", KIT_ROOT], "/ctx");
	assert.equal(status, 0, stderr);
	assert.equal(stdout.trim(), "");
	assert.equal(stderr.trim(), "/ctx requires interactive mode");

	const runner = session.extensionRunner;
	const command = runner.getCommand("ctx");
	assert.ok(command);
	const ctx = runner.createCommandContext();
	assert.equal(ctx.hasUI, false);
	const diagnostic = t.mock.method(process.stderr, "write", () => true);
	try {
		await command.handler("", {
			...ctx,
			ui: { ...ctx.ui, custom: () => assert.fail("headless RPC must not open an overlay") },
		});
	} finally {
		diagnostic.mock.restore();
	}
	assert.deepEqual(
		diagnostic.mock.calls.map((call) => call.arguments),
		[["/ctx requires interactive mode\n"]],
	);
});

await test("/ctx tracks prepared prompts for the selected and routed model until the selection or prompt changes", async (t) => {
	const { session, on, show } = await contextFixture(t);
	const base = fauxProvider({}).getModel();
	const selected = { ...base, provider: "router", id: "auto" };
	const physical = { ...base, provider: "google", id: "gemini-test" };
	let prompt = "settled prompt";
	const getSystemPrompt = t.mock.fn(() => prompt);
	const ctx = {
		...session.extensionRunner.createContext(),
		mode: "tui",
		hasUI: true,
		model: selected,
		getSystemPrompt,
	};
	const prepare = async (target: typeof ctx) => {
		await on("context_with_system")(
			{ messages: [{ role: "system", content: "prepared", timestamp: 1 }] },
			target,
		);
		await on("before_provider_request")({}, { ...target, model: physical });
		await on("agent_settled")({}, target);
	};
	await on("session_start")({}, ctx);
	for (const mode of ["print", "rpc"]) {
		await prepare({ ...ctx, mode, hasUI: mode === "rpc" });
	}
	assert.equal(getSystemPrompt.mock.callCount(), 0);

	await prepare(ctx);
	assert.equal(getSystemPrompt.mock.callCount(), 1);
	for (const [model, provenance] of [
		[selected, /last prepared request prompt/],
		[physical, /last prepared request prompt/],
		[{ ...selected, provider: "other" }, /current Pi prompt/],
	] as const) {
		assert.match(await show({ model, getSystemPrompt }), provenance);
	}
	prompt = "prompt changed after settlement";
	assert.match(await show({ model: selected, getSystemPrompt }), /current Pi prompt/);
	const next = { ...selected, id: "next" };
	await on("model_select")({ model: next }, ctx);
	assert.match(await show({ model: next, getSystemPrompt }), /current Pi prompt/);
	await prepare({ ...ctx, model: next });
	assert.match(await show({ model: next, getSystemPrompt }), /last prepared request prompt/);
	assert.match(await show({ model: selected, getSystemPrompt }), /current Pi prompt/);
});

await test("/ctx does not serialize tool schemas during request preparation", async (t) => {
	const schema = Type.Object({ query: Type.String() });
	const tool = { name: "probe_tool", description: "Search a fixture", parameters: schema };
	const { session, on, show } = await contextFixture(t, {
		fixtures: [
			(pi) => {
				pi.registerTool({
					...tool,
					label: "Probe",
					execute: async () => assert.fail("a context snapshot must not execute tools"),
				});
			},
		],
	});
	session.setActiveToolsByName([...session.getActiveToolNames(), tool.name]);
	const serialize = t.mock.fn(() => ({
		type: "object",
		properties: { query: { type: "string" } },
	}));
	Object.defineProperty(schema, "toJSON", { value: serialize });
	const ctx = { ...session.extensionRunner.createContext(), mode: "tui", hasUI: true };
	await on("session_start")({}, ctx);
	await on("context_with_system")(
		{ messages: [{ role: "system", content: "prepared", toolsAdded: [tool], timestamp: 1 }] },
		ctx,
	);
	await on("before_provider_request")({}, ctx);
	await on("agent_settled")({}, ctx);
	assert.equal(serialize.mock.callCount(), 0);
	const screen = await show();
	assert.match(screen, /last prepared request prompt/);
	assert.match(screen, /probe_tool\s+\d+/);
	assert.ok(serialize.mock.callCount() > 0);
});

await test("cold /ctx shows native Codemode descriptions and excludes hidden direct declarations in Codemode-only mode", async (t) => {
	const { session, show } = await contextFixture(t, { extensions: ["calculator"] });
	const screen = await show();
	const tools = screen.slice(screen.indexOf("Tool definitions"));
	for (const name of ["calculator", "read"]) {
		const declaration = session.state.tools.find((tool) => tool.name === name);
		assert.ok(declaration);
		// Official Pi and Fitch Pi append differently worded native descriptions.
		assert.match(declaration.description, /Codemode(?::| returns) /);
		const chars =
			declaration.name.length +
			declaration.description.length +
			JSON.stringify(declaration.parameters).length;
		assert.equal(rowCount(tools, name), Math.ceil(chars / 4));
	}
	const settings = session.settingsManager.getSettings();
	t.mock.method(session.settingsManager, "getSettings", () => ({
		...settings,
		codemode: { ...settings.codemode, mode: "only" },
	}));
	const only = await show();
	const direct = only.slice(only.indexOf("Tool definitions"));
	assert.ok(rowCount(direct, "codemode") > 0);
	assert.doesNotMatch(direct, /\bread\s+\d+/);
});

await test("/ctx replaces cold prompt previews with the prompt that includes later context transforms", async (t) => {
	const { session, show } = await contextFixture(t, {
		extensions: ["emphasis", "ask-question", "calculator"],
		seed: (journal) => journal.appendCustomEntry("ask-question.grill-me", { enabled: true }),
	});
	const cold = await show();
	assert.match(cold, /reply_style\s+\d+/);
	assert.match(cold, /grill_me\s+\d+/);
	const coldGuidance = rowCount(cold, "posthorse");

	const runner = session.extensionRunner;
	runner.setUIContext(runner.createContext().ui, "tui");
	const { systemPromptOptions } = await runner.emitBeforeAgentStart(
		{ ...preparedPrompt, images: [] },
		runner.createCommandContext().getSystemPromptOptions(),
	);
	const transformed = await runner.emitContext([
		{
			role: "system",
			content: "System",
			sections: {
				reply_style: `<reply_style>\n${systemPromptOptions.sections["reply_style"] ?? ""}\n</reply_style>`,
			},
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
	const prepared = await show();
	const posthorse = getInitialSystemMessage(transformed)?.sections?.["posthorse"];
	assert.ok(typeof posthorse === "string");
	assert.notEqual(rowCount(prepared, "posthorse"), coldGuidance);
	assert.equal(rowCount(prepared, "posthorse"), Math.ceil(posthorse.length / 4));
	assert.match(prepared, /reply_style\s+\d+/);
	assert.match(prepared, /last prepared request prompt/);
	session.setActiveToolsByName(
		session.getActiveToolNames().filter((name) => name !== "calculator"),
	);
	assert.match(await show(), /current Pi prompt/);
});

await test("cold /ctx resolves the execution directory and still opens if it was removed", async (t) => {
	const cwd = "/pending/effective-working-directory";
	let result: { cwd: string } | { error: string } = { cwd };
	let resolutions = 0;
	const { show } = await contextFixture(t, {
		fixtures: [
			(pi) => {
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
					resolutions += 1;
					requireRecord(request, "execution cwd request")["result"] = result;
				});
			},
		],
	});
	const screen = await show();
	assert.ok(resolutions > 0);
	const host: object = sdk;
	if ("buildSystemPromptSections" in host && typeof host.buildSystemPromptSections === "function") {
		assert.equal(rowCount(screen, "cwd"), Math.ceil(`<cwd>\n${cwd}\n</cwd>`.length / 4));
	} else {
		assert.match(screen, /current Pi prompt/);
		assert.doesNotMatch(screen, /^\s+cwd\s+\d+/m);
	}
	result = { error: "Working directory unavailable" };
	assert.match(await show(), /\bread\s+\d+/);
});

await test("cold /ctx counts image tokens using the active route model when the host supports it", async (t) => {
	const image = {
		type: "image" as const,
		mimeType: "image/png",
		data: makeStoredPng(16, 16),
		width: 16,
		height: 16,
	};
	const message = { role: "user" as const, content: [image], timestamp: 1 };
	const { show } = await contextFixture(t, { seed: (journal) => journal.appendMessage(message) });
	const model = {
		...fauxProvider({}).getModel(),
		provider: "anthropic",
		id: "claude-test",
		api: "anthropic-messages",
		input: ["text", "image"],
	} satisfies NonNullable<ExtensionContext["model"]>;
	const estimateWithModel: (
		input: Parameters<typeof estimateTokens>[0],
		hiddenDeclarations?: ReadonlySet<string>,
		route?: ExtensionContext["model"],
	) => number = estimateTokens;
	const expected = estimateWithModel(message, undefined, model);
	if (process.env["PI_COMPAT_HOST"] === "fork") {
		assert.notEqual(expected, estimateTokens(message), "fixture must distinguish route pricing");
	}
	assert.equal(rowCount(await show({ model }), "User messages"), expected);
});
