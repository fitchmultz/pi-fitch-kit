import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getInitialSystemMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	DefaultResourceLoader,
	type AgentSession,
	type ExtensionAPI,
	initTheme,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import type { OverlayCustomFactory } from "../extensions/ctx-info/overlay.ts";
import {
	isPreviewSectionsRequest,
	PREVIEW_SECTIONS_EVENT,
} from "../extensions/system-prompt-preview.ts";
import {
	commandFor,
	drivenCommands,
	jsonField,
	jsonString,
	requireRecord,
	toolContextFrom,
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
		defaultTools: ["read", "codemode", "ask_question"],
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

const kit = fileURLToPath(new URL("..", import.meta.url));
const emphasisFixture = join(cwd, "standalone");
const emphasisPackage = "@fitchmultz/pi-emphasis";
mkdirSync(emphasisFixture);
writeFileSync(
	join(emphasisFixture, "package.json"),
	JSON.stringify({ name: emphasisPackage, version: "1.0.0", pi: { extensions: ["./index.ts"] } }),
);
writeFileSync(
	join(emphasisFixture, "index.ts"),
	`export default function (pi) {
		pi.registerMarkdownTransformer((markdown) => markdown, { messageTypes: ["assistant"] });
		pi.on("before_agent_start", (event, ctx) => {
			if (ctx.mode === "tui") event.systemPromptOptions.sections.reply_style = "Standalone guidance";
			else delete event.systemPromptOptions.sections.reply_style;
		});
	}\n`,
);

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
			toolContextFrom({ ...runner.createCommandContext() }),
		);
		assert.equal(
			requireRecord(result.details, "setup result").supportsBuiltinChangeWorkingDir,
			stderr.trim() === "true",
		);
	} finally {
		session.dispose();
	}
});

await test("emphasis honors explicit CLI loads rather than suppressed disk packages", async (t) => {
	const agentDir = join(cwd, "emphasis-cli");
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [emphasisFixture] }));
	// Seed Pi's temporary npm cache without a registry request.
	const npmCacheKey = createHash("sha256").update("npm-").digest("hex").slice(0, 8);
	cpSync(
		emphasisFixture,
		join(agentDir, "tmp", "extensions", "npm", npmCacheKey, "node_modules", emphasisPackage),
		{ recursive: true },
	);
	const probe = join(cwd, "emphasis-probe.ts");
	writeFileSync(
		probe,
		`export default function (pi) {
			pi.registerCommand("emphasis-probe", {
				handler: async (_args, ctx) => {
					const sections = { reply_style: "Inherited guidance" };
					pi.events.emit(${JSON.stringify(PREVIEW_SECTIONS_EVENT)}, { ctx, sections });
					process.stderr.write((sections.reply_style ?? "No inherited guidance") + "\\n");
				},
			});
		}\n`,
	);
	for (const [sources, expected] of [
		[[kit], "Inherited guidance"],
		[[kit, emphasisFixture], "No inherited guidance"],
		[[emphasisFixture, kit], "No inherited guidance"],
	] as const) {
		const { status, stderr } = runPrint(
			agentDir,
			["-ne", ...sources.flatMap((source) => ["-e", source]), "-e", probe],
			"/emphasis-probe",
		);
		assert.equal(status, 0, stderr);
		assert.equal(stderr.trim(), expected, JSON.stringify(sources));
	}
	for (const source of ["~/standalone", `npm:${emphasisPackage}`]) {
		await t.test(`yields to standalone loaded with -e ${source}`, () => {
			const { status, stderr } = runPrint(
				agentDir,
				["-ne", "-e", kit, "-e", source, "-e", probe],
				"/emphasis-probe",
			);
			assert.equal(status, 0, stderr);
			assert.equal(stderr.trim(), "No inherited guidance");
		});
	}
});

await test("emphasis yields to an in-memory standalone package in either load order", async (t) => {
	for (const packages of [[kit], [kit, emphasisFixture], [emphasisFixture, kit]]) {
		await t.test(
			packages.map((entry) => (entry === kit ? "kit" : "standalone")).join(" then "),
			async () => {
				const settingsManager = SettingsManager.inMemory({ packages });
				const loader = new DefaultResourceLoader({
					cwd,
					agentDir: cwd,
					settingsManager,
					noSkills: true,
					noContextFiles: true,
				});
				await loader.reload();
				const loaded = loader.getExtensions();
				assert.deepEqual(loaded.errors, []);
				const { session } = await createAgentSession({
					cwd,
					agentDir: cwd,
					resourceLoader: loader,
					settingsManager,
					sessionManager: SessionManager.inMemory(cwd),
				});
				try {
					await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
					const bundled = loaded.extensions.find(
						({ path }) => path === join(kit, "extensions/emphasis.ts"),
					);
					assert.ok(bundled);
					const runner = session.extensionRunner;
					initTheme("dark", false);
					runner.setUIContext(runner.createContext().ui, "tui");
					await runner.emit({ type: "session_start", reason: "startup" });
					const sample = "All **checks** passed.\n\n[[Done]]";
					if (bundled.markdownTransformer !== undefined) {
						const rendered = bundled.markdownTransformer.transformer(sample, {
							messageType: "assistant",
							isStreaming: false,
							availableWidth: 80,
						});
						assert.equal(rendered !== sample, packages.length === 1);
					} else if ("markdownRenderDecorator" in bundled) {
						const createDecorator: unknown = Reflect.get(bundled, "markdownRenderDecorator");
						if (typeof createDecorator !== "function") {
							assert.fail("markdownRenderDecorator is not a function");
						}
						const decorator: unknown = Reflect.apply(createDecorator, undefined, [
							runner.createContext().ui.theme,
						]);
						const textHook = requireRecord(decorator, "render decorator").text;
						if (typeof textHook !== "function") {
							assert.fail("render decorator missing text hook");
						}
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
						assert.equal(decorated !== undefined, packages.length === 1);
					} else {
						assert.fail("emphasis extension did not register a Markdown renderer");
					}
					const { systemPromptOptions } = await runner.emitBeforeAgentStart(
						{ ...prompt, images: [] },
						runner.createCommandContext().getSystemPromptOptions(),
					);
					if (packages.length === 1) {
						assert.match(systemPromptOptions.sections.reply_style ?? "", /Status pills/);
					} else {
						assert.equal(systemPromptOptions.sections.reply_style, "Standalone guidance");
					}
				} finally {
					session.dispose();
				}
			},
		);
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
		await commandFor(drivenCommands(extension), "ctx").handler("", ctx);
		assert.equal(custom.mock.callCount(), 0);
		assert.deepEqual(
			diagnostic.mock.calls.map(({ arguments: args }) => args[0]),
			["/ctx requires interactive mode\n"],
		);
	} finally {
		session.dispose();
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
			toolContextFrom({
				...runner.createCommandContext(),
			}),
		);
		assert.deepEqual(output.details, {
			questions: [{ ...questions[0], multiSelect: false }],
			answers: [],
			cancelled: true,
			timedOut: false,
		});
	} finally {
		session.dispose();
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
		session.dispose();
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
		const context = runner.createCommandContext();
		const result = await tool.execute(
			"optional-arguments",
			await tool.prepareArguments({
				questions: [{ question: "Which venue?", id: null, options: null }],
			}),
			undefined,
			undefined,
			toolContextFrom({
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
			}),
		);
		assert.deepEqual(requireRecord(result.details, "ask_question result").answers, [
			{ id: "question_1", question: "Which venue?", answer: "Cinema", wasCustom: true },
		]);
	} finally {
		session.dispose();
	}
});

async function readOverlay(loader: DefaultResourceLoader, session: AgentSession): Promise<string> {
	const extension = loader.getExtensions().extensions.find(({ commands }) => commands.has("ctx"));
	assert.ok(extension);
	const ctx = session.extensionRunner.createCommandContext();
	let screen = "";
	await commandFor(drivenCommands(extension), "ctx").handler("", {
		...ctx,
		mode: "tui",
		hasUI: true,
		ui: {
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
	});
	return screen;
}

await test("/ctx counts cold Codemode loadout descriptions and captures later prompt transforms", async () => {
	const journal = SessionManager.inMemory(cwd);
	journal.appendCustomEntry("ask-question.grill-me", { enabled: true });
	const { session, loader } = await makeSession(journal, ["ctx-info", "emphasis", "ask-question"]);
	try {
		await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
		const cold = await readOverlay(loader, session);
		assert.match(cold, /reply_style\s+\d+/);
		assert.match(cold, /posthorse\s+12/);
		assert.match(cold, /grill_me\s+\d+/);
		const read = session.state.tools.find((tool) => tool.name === "read");
		assert.ok(read);
		assert.match(read.description, /Codemode:/);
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
		const prepared = await readOverlay(loader, session);
		const posthorse = getInitialSystemMessage(transformed)?.sections?.posthorse;
		assert.equal(typeof posthorse, "string");
		const guidanceCount = Math.ceil(String(posthorse).length / 4);
		assert.notEqual(guidanceCount, 12);
		assert.match(prepared, new RegExp(`posthorse\\s+${guidanceCount}\\b`));
		assert.match(prepared, /reply_style\s+\d+/);
	} finally {
		session.dispose();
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
		session.dispose();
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
			toolContextFrom({ ...ctx }),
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
		session.dispose();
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
	"question form handles fullscreen paging and wheel and leaves conversation reading with Ctrl+O or Esc",
	{ timeout: 8_000 },
	async () => {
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
		try {
			await mode.init();
			const tool = runtime.session.state.tools.find(({ name }) => name === "ask_question");
			assert.ok(tool);
			const question = Array.from({ length: 32 }, (_, i) => `Decision line ${i + 1}`).join("\n");
			const answer = tool.execute("tui-choice", { question, options: ["Accept", "Decline"] });
			await delay(35);
			assert.match(device.output(), /Decision line 1\b/);
			device.clear();
			device.send("\x1b[6~");
			await delay(35);
			assert.match(device.output(), /Decision line (1[1-9]|2\d)\b/);
			device.clear();
			device.send("\x1b[<64;5;20M");
			await delay(35);
			assert.match(device.output(), /Decision line \d+/);
			device.send("\x0f");
			await delay(35);
			assert.match(device.output(), /return to question/);
			device.send("\x1b[5~");
			device.send("\x1b[5~");
			await delay(35);
			assert.match(device.output(), /Command output line \d+\b/);
			device.clear();
			device.send("\x0f");
			await delay(35);
			assert.match(device.output(), /ctrl\+o read context/);
			device.clear();
			device.send("\x0f");
			await delay(35);
			assert.match(device.output(), /return to question/);
			device.clear();
			device.send("\x1b");
			await delay(35);
			assert.match(device.output(), /ctrl\+o read context/);
			device.send("\r");
			const result = await answer;
			assert.equal(result.isError, undefined);
			assert.match(JSON.stringify(result.content), /Accept/);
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
