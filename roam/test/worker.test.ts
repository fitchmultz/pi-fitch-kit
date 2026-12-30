import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	constant,
	defineFacet,
	idOf,
	type InputOf,
	type JsonObject,
	type JsonValue,
	method,
	obj,
	Request,
	type RequestId,
	RequestInbox,
	type SessionId,
	sessionOf,
	SessionRequests,
	str,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	makeThing,
	makeWorkspace,
	OneThing,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	AgentKind,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	callAnswer,
	callsAnswer,
	ids,
	owner,
	person,
	type PagePerson,
	PolicySnapshots,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	namespacesOf,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, HeldThings } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	DEFAULT_FITCH_KIT_SETTINGS,
	fields,
	FitchAskQuestionOutcome,
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
	FitchKitSettingsKind,
} from "../own.ts";
import { fitchKitPlugin } from "../plugin.ts";
import { Provider } from "./provider.ts";

const REPO_ROOT = join(import.meta.dirname, "../..");
const RUNTIME_DEPENDENCIES = ["decimal.js", "expr-eval-fork", "unbash"] as const;

async function stagePluginFixture(): Promise<string> {
	const fixture = await mkdtemp(join(tmpdir(), "zzz-fitchkit-plugin-"));
	try {
		await cp(join(REPO_ROOT, "package.json"), join(fixture, "package.json"));
		for (const directory of ["extensions", "durable"]) {
			await cp(join(REPO_ROOT, directory), join(fixture, directory), { recursive: true });
		}
		const roam = join(REPO_ROOT, "roam");
		await cp(roam, join(fixture, "roam"), {
			recursive: true,
			filter: (source) => {
				const top = relative(roam, source).split(sep)[0];
				return top !== "node_modules" && top !== "test";
			},
		});
		const modules = join(fixture, "roam", "node_modules");
		await mkdir(modules, { recursive: true });
		for (const dependency of RUNTIME_DEPENDENCIES) {
			await cp(join(roam, "node_modules", dependency), join(modules, dependency), {
				recursive: true,
			});
		}
		return fixture;
	} catch (error) {
		await rm(fixture, { recursive: true, force: true });
		throw error;
	}
}

const PLUGIN_ROOT = await stagePluginFixture();
function removePluginFixture(): void {
	rmSync(PLUGIN_ROOT, { recursive: true, force: true });
}
process.once("exit", removePluginFixture);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		process.exit(128 + constants.signals[signal]);
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type GenerationHandlers = {
	readonly beforeProviderRequest?: (
		request: { readonly model: unknown; readonly payload: unknown },
		api: unknown,
	) => unknown;
	readonly afterResponse?: (message: unknown, api: unknown) => Promise<void> | void;
};

function isGenerationHandlers(value: unknown): value is GenerationHandlers {
	if (!isRecord(value)) {
		return false;
	}
	const { beforeProviderRequest, afterResponse } = value;
	return (
		(beforeProviderRequest === undefined || typeof beforeProviderRequest === "function") &&
		(afterResponse === undefined || typeof afterResponse === "function")
	);
}

function generationHandlers(extension: {
	readonly hooks?: readonly { readonly task: string; readonly handlers: object }[];
}): GenerationHandlers[] {
	const result: GenerationHandlers[] = [];
	for (const hook of extension.hooks ?? []) {
		if (hook.task === "pi.generation" && isGenerationHandlers(hook.handlers)) {
			result.push(hook.handlers);
		}
	}
	return result;
}

function heldProviderType(ref: unknown): string {
	if (!isRecord(ref)) {
		throw new Error("Expected a held provider reference.");
	}
	const info = ref["info"];
	if (
		!isRecord(info) ||
		!isRecord(info["value"]) ||
		typeof info["value"]["providerType"] !== "string"
	) {
		throw new Error("Expected held provider info with a providerType.");
	}
	return info["value"]["providerType"];
}

function isView(value: unknown): value is { readonly entries: readonly unknown[] } {
	return (
		typeof value === "object" &&
		value !== null &&
		"entries" in value &&
		Array.isArray(value.entries)
	);
}

type Transcript = NonNullable<ReturnType<typeof readView>>;

function readView(value: unknown) {
	if (!isView(value)) {
		return;
	}
	const entries = value.entries.map((entry) => {
		assert.ok(isRecord(entry) && typeof entry["kind"] === "string");
		const model = entry["model"];
		const message: unknown = Array.isArray(model) ? model[0] : undefined;
		return { kind: entry["kind"], message };
	});
	const docs = "docs" in value ? value.docs : undefined;
	const live = isRecord(docs) ? docs["pi.live"] : undefined;
	return { entries, live: isRecord(live) ? live : undefined };
}

function entryText({ message }: Transcript["entries"][number]): string {
	if (!isRecord(message)) {
		return "";
	}
	const content = message["content"];
	if (typeof content === "string") {
		return content;
	}
	assert.ok(Array.isArray(content));
	return content
		.map((part: unknown) => {
			if (!isRecord(part) || part["type"] !== "text") {
				return "";
			}
			assert.ok(typeof part["text"] === "string");
			return part["text"];
		})
		.join("");
}

function isToolResult(
	message: unknown,
): message is { readonly role: "toolResult"; readonly isError: boolean } {
	return (
		isRecord(message) && message["role"] === "toolResult" && typeof message["isError"] === "boolean"
	);
}

function lastResult(view: Transcript): unknown {
	const entry = view.entries.findLast(({ kind }) => kind === "pi.tool-result");
	assert.ok(entry);
	assert.ok(isToolResult(entry.message) && !entry.message.isError, entryText(entry));
	const result: unknown = JSON.parse(entryText(entry));
	return result;
}

const choices = { question: "Which fruit?", options: ["Apple", "Pear"] };

function choice(id: string, selectedOptions: string[], customText?: string) {
	return {
		id,
		selectedOptions,
		wasCustom: customText !== undefined,
		...(customText === undefined ? {} : { customText }),
		display: [...selectedOptions, ...(customText === undefined ? [] : [customText])].join(", "),
	};
}

const mixed = { mode: "questions", answers: [choice("question_1", ["Apple", "Pear"], "Plum")] };

async function guardHarness(server: TestServer) {
	const device = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
	const machine = ids.thing(
		await until(device.thing, (id) => id !== "", within("This device", context)),
		ThisDevice,
	);
	// The only executable on the test command's PATH is this disposable stub.
	await writeFile(join(server.home, "tmux"), "#!/bin/sh\necho ran > tmux-ran\n", { mode: 0o755 });
	return testHarness(
		server,
		{
			plugins: [PLUGIN_ROOT, builtInPlugin("environments"), builtInPlugin("tools")],
			location: { machine, folder: ids.folder(server.home) },
		},
		context,
	);
}

async function seededSettings(server: TestServer) {
	return server.host.root(async (ctx) => {
		const seed = await ctx.get(OneThing, { kind: FitchKitSettingsKind.name });
		const id = await until(seed.thing, (value) => value !== "", within("Fitch Kit seed", ctx));
		const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
		return { workspace, thing: ids.thing(id, FitchKitSettingsKind) };
	}, context);
}

async function configuredKit(harness: TestHarness) {
	// The default kit already has generation hooks, so wait for the held settings to apply.
	await (await harness.harness(context)).ready(within("configured kit", context));
	const plugins = await harness.host.registry(HarnessPlugins, context);
	const extension = plugins.value.get(fitchKitPlugin.id("agent"))?.value;
	assert.ok(extension);
	return extension;
}

async function runTool(harness: TestHarness, tool: string, args: JsonObject) {
	const count = harness.results().length;
	harness.respond([
		fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	assert.equal((await harness.ask(`Call ${tool}`, context)).status, "done");
	assert.ok(harness.results().length === count + 1);
	const result = harness.results().at(-1);
	assert.ok(result);
	assert.ok(result.tool === tool);
	return result;
}

await describe("Fitch Kit session requests", async () => {
	let server: TestServer | undefined;
	let by: PagePerson;
	let probe: string | undefined;
	type RootCtx = Parameters<Parameters<TestServer["host"]["root"]>[0]>[0];

	function runningServer(): TestServer {
		assert.ok(server);
		return server;
	}

	function probeDirectory(): string {
		assert.ok(probe !== undefined);
		return probe;
	}

	before(async () => {
		// A later generation hook observes what the model receives, not the unmodified
		// transcript. The real worker runs in another process, including after restart.
		probe = await mkdtemp(join(tmpdir(), "zzz-fitchkit-probe-"));
		await writeFile(
			join(probe, "plugin.json"),
			JSON.stringify({
				name: "test.fitch-kit-probe",
				version: "1.0.0",
				title: "Request probe",
				description: "Capture model-facing notices.",
			}),
		);
		await cp(join(import.meta.dirname, "provider.ts"), join(probe, "provider.ts"));
		await writeFile(
			join(probe, "server.ts"),
			`
			import { constant, defineFacet } from "@earendil-works/pi-roam/v1";
			import { DEFAULT_PROMPT_CACHE } from "@earendil-works/pi-roam/v1/providers";
			import { thingServer } from "@earendil-works/pi-roam/v1/server";
			import { ModelDefinitions, ModelRows, modelInfo, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
			import { probe, Provider } from "./provider.ts";
			const model = {
				provider: "google", api: "google-generative-ai", id: "gemini-2.5-pro",
				name: "Offline", baseUrl: "http://localhost:0", input: ["text"], reasoning: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384,
			};
			const Rows = probe.local("rows", { version: 1, params: {}, members: { rows: ModelRows } });
			export default defineFacet((host, self) => {
				host.serve(Rows, (_, object) => ({ rows: modelRows(object, constant([modelInfo(model)])) }));
				thingServer(host, Provider, { implement: ({ self }) => ({
					info: constant({ providerType: model.provider, providerName: "Offline", method: "api_key", status: "signedIn", catalog: { kind: "listed" } }),
					models: self.list("models", self.get(Rows, {}).rows).value,
					modelsRefreshedAt: constant({ kind: "none" }), promptCache: constant(DEFAULT_PROMPT_CACHE),
					authorize: async () => ({ auth: { apiKey: "test" } }), refreshModels: async () => null,
					signInAgain: async () => null, setPromptCache: async () => DEFAULT_PROMPT_CACHE,
				}) });
				self.contribute(ModelDefinitions, [{ kind: Provider.name, definition: async () => model, typed: async () => [] }]);
			});`,
		);
		await writeFile(
			join(probe, "worker.ts"),
			`
			import { writeFile } from "node:fs/promises";
			import { setTimeout as delay } from "node:timers/promises";
			import { bool, defineFacet, obj, untilAborted } from "@earendil-works/pi-roam/v1";
			import { fauxAssistantMessage, fauxProvider, GenerationTask, hook } from "@earendil-works/pi-roam/v1/worker";
			import { answered, defineTool, HarnessPlugins, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
			import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
			import { Provider } from "./provider.ts";
			export default defineFacet((_host, self) => {
			const siblingReady = Promise.withResolvers();
			thingHarness(self, Provider);
			self.contribute(ModelProviderCode, [{ kind: Provider.name, load: async () => {
				const faux = fauxProvider({ provider: "google", api: "google-generative-ai" });
				faux.setResponses([async (_, options, state, model) => {
					const payload = await options.onPayload({}, model);
					return fauxAssistantMessage(JSON.stringify(payload ?? {}));
				}]);
				return faux.provider;
			} }]);
			self.contribute(HarnessPlugins, [{
				name: "test.fitch-kit-probe.notices",
				// Hold the first attempt after the raise, before Durable can store the park.
				// An eager signal read would also be interrupted here.
				wraps: [{ kind: "tool", tool: "ask_question", wrap: (base) => ({
					...base,
					async execute(args, api, ctx) {
						if (args.question !== "Interrupt before park?" || await api.memo("held", ctx)) {
							return base.execute(args, api, ctx);
						}
						const hold = async () => {
							await api.memo("held", true, ctx);
							await api.details("before park", ctx);
							await untilAborted(ctx);
						};
						const result = await base.execute(args, {
							...api,
							async readSignal(...params) {
								await hold();
								return api.readSignal(...params);
							},
						}, ctx);
						if (result.kind === "sleep") await hold();
						return result;
					},
				}) }],
				tools: [defineTool({
					name: "batch_sibling",
					direct: true,
					replay: "safe",
					parameters: obj({}),
					structuredOutputSchema: obj({ ok: bool() }),
					execute: async () => {
						siblingReady.resolve(true);
						return answered({ ok: true });
					},
				})],
				hooks: [hook(GenerationTask, { beforeRequest: async ({ messages }) => {
					const notices = messages.filter((message) => message.role === "user" &&
						typeof message.content === "string" && message.content.startsWith("Request status update"));
					if (notices.length > 0) {
						await writeFile(${JSON.stringify(join(probe, "notices"))}, JSON.stringify(notices.map(({ content }) => content)));
					}
				} }), {
					task: "pi.generation",
					handlers: {
						async beforeProviderRequest({ model }) {
							if (model.id === "gemini-2.5-pro") {
								await writeFile(${JSON.stringify(join(probe, "model.json"))}, JSON.stringify(model));
							}
						},
					},
				}, {
					task: "pi.tool",
					handlers: {
						async beforeTool(call, _api, ctx) {
							if (call.name !== "name_session" || call.arguments?.name !== "wait-for-sibling") return;
							const wait = new AbortController();
							const signal = ctx?.abortSignal ? AbortSignal.any([wait.signal, ctx.abortSignal]) : wait.signal;
							let ran = false;
							try {
								ran = await Promise.race([
									siblingReady.promise,
									delay(10_000, false, { ref: false, signal }).catch(() => false),
								]);
							} finally {
								wait.abort();
							}
							await writeFile(${JSON.stringify(join(probe, "naming-wait"))}, ran ? "parallel" : "serial");
						},
					},
				}],
			}]);
			});
		`,
		);
		server = await testServer({ plugins: [PLUGIN_ROOT, TEST_MODEL_PROVIDER, probe] }, context);
		by = await owner(server, context);
	});

	after(async () => {
		try {
			await server?.close(context);
		} finally {
			if (probe !== undefined) {
				await rm(probe, { recursive: true, force: true });
			}
		}
	});

	function asOwner<T>(fn: (ctx: RootCtx) => Promise<T>) {
		return runningServer().host.root(fn, withAbortSignal(AbortSignal.timeout(15_000), context), {
			principal: by,
		});
	}

	function asWorker<T>(session: SessionId, fn: (ctx: RootCtx) => Promise<T>) {
		return runningServer().host.root(fn, context, { principal: { kind: "worker", session } });
	}

	async function sessionScript(
		script: readonly string[],
		offline = false,
		seen?: { provider?: string },
	) {
		const current = runningServer();
		const workspace = await current.host.root(
			async (ctx) => (await ctx.get(Things, {})).pi({}, ctx),
			context,
		);
		const provider = offline
			? await current.host.root(
					async (ctx) =>
						(
							await makeThing(
								await ctx.get(Things, {}),
								Provider,
								{
									workspace,
									name: "Offline",
									by: { kind: "person", person: by.person },
									input: {},
								},
								ctx,
							)
						).thing,
					context,
				)
			: await testModelProvider(
					current,
					{
						workspace,
						by,
						name: uuidv7(),
						script,
					},
					context,
				);
		if (seen !== undefined) {
			seen.provider = provider;
		}
		const session = await current.host.root(async (ctx) => {
			const made = await makeWorkspace(
				await ctx.get(Things, {}),
				SessionWorkspace,
				{
					workspace,
					name: "Questions",
					by: { kind: "person", person: by.person },
					input: {
						model: {
							provider,
							model: ids.model(offline ? "gemini-2.5-pro" : "faux-1"),
							thinking: "off",
						},
					},
				},
				ctx,
			);
			return sessionOf(made.workspace);
		}, context);
		await send(session);
		return session;
	}

	async function sessionAsking(args: JsonObject, followUp = ["Steered."]) {
		return sessionScript([callAnswer("ask_question", args), "Done.", ...followUp]);
	}

	function send(session: SessionId) {
		return asOwner(async (ctx) => {
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }),
				"send",
			);
			assert.ok(feed);
			await feed.submit({ parts: ["Go."], whenBusy: "steer", requestId: uuidv7() }, ctx);
		});
	}

	function transcript(session: SessionId, done: (view: Transcript) => boolean) {
		return asOwner(async (ctx) => {
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }),
				"read",
			);
			assert.ok(feed);
			const currentView = await until(
				feed.view,
				(value) => {
					const view = readView(value);
					return view !== undefined && done(view);
				},
				within("the conversation", ctx),
			);
			const view = readView(currentView);
			assert.ok(view);
			return view;
		});
	}

	function finished(session: SessionId, text = "Done.") {
		return transcript(session, (view) =>
			view.entries.some((entry) => entry.kind === "pi.assistant" && entryText(entry) === text),
		);
	}

	await it("applies the Google tier on the first request through a held provider", async () => {
		const seed = await seededSettings(runningServer());
		await asOwner(async (ctx) => {
			const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
			assert.ok(edit);
			await edit.configure({ googleTier: "flex" }, ctx);
		});
		const seen: { provider?: string } = {};
		const session = await sessionScript([], true, seen);
		const view = await transcript(session, (now) =>
			now.entries.some(({ kind }) => kind === "pi.assistant"),
		);
		const reply = view.entries.find(({ kind }) => kind === "pi.assistant");
		assert.ok(reply);
		assert.equal(entryText(reply), '{"config":{"serviceTier":"flex"}}');
		const model: unknown = JSON.parse(await readFile(join(probeDirectory(), "model.json"), "utf8"));
		assert.ok(isRecord(model));
		assert.equal(model["provider"], seen.provider);
		assert.equal("underlyingProvider" in model, false);
	});

	await it("resolves held provider info live and ignores stale info after withdrawal", async (t) => {
		const seed = await seededSettings(runningServer());
		await asOwner(async (ctx) => {
			const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
			assert.ok(edit);
			await edit.configure({ googleTier: "flex" }, ctx);
		});
		const local = await testHarness(
			runningServer(),
			{ plugins: [PLUGIN_ROOT, TEST_MODEL_PROVIDER, probeDirectory()] },
			context,
		);
		t.after(() => local.close(context));
		const provider = await asOwner(async (ctx) => {
			const made = await makeThing(
				await ctx.get(Things, {}),
				Provider,
				{
					workspace: seed.workspace,
					name: "Offline Held",
					by: { kind: "person", person: by.person },
					input: {},
				},
				ctx,
			);
			return made.thing;
		});
		await local.held(
			seed.thing,
			(held) => held.granted.has("read"),
			within("configured settings", context),
		);
		const holding = await local.host.registry(HeldThings, context);
		const heldProvider = () => {
			for (const list of holding.value?.things.values() ?? []) {
				const held = list.find((item) => item.thing === provider);
				if (held !== undefined) {
					return held;
				}
			}
			return;
		};
		await until(holding, () => heldProvider() !== undefined, within("held provider", context));
		const saved = heldProvider();
		assert.ok(saved);
		assert.equal(heldProviderType(saved.ref), "google");

		const handlers = generationHandlers(await configuredKit(local));
		const apply = async (model: Record<string, unknown>) => {
			let payload: unknown = { config: {} };
			for (const { beforeProviderRequest } of handlers) {
				const changed = await beforeProviderRequest?.(
					{ model, payload },
					{ conversationId: 1, taskId: 2 },
				);
				if (isRecord(changed) && "payload" in changed) {
					payload = changed["payload"];
				}
			}
			return payload;
		};
		const official = { provider, api: "google-generative-ai", id: "gemini-2.5-pro" };
		assert.deepEqual(await apply(official), { config: { serviceTier: "flex" } });

		const setAgentRole = (role: "none" | undefined) =>
			asOwner(async (ctx) => {
				const share = withTicks(await ctx.get(Workspace, { workspace: local.workspace }), "share");
				assert.ok(share);
				const party = { kind: "agent", session: local.session } as const;
				if (role === undefined) {
					await share.unsetRole({ thing: provider, party }, ctx);
				} else {
					await share.setRole({ thing: provider, party, role }, ctx);
				}
			});
		await setAgentRole("none");
		await until(holding, () => heldProvider() === undefined, within("provider withdrawn", context));
		assert.notEqual(saved.ref.state.value.kind, "live");
		assert.equal(heldProviderType(saved.ref), "google");
		assert.deepEqual(await apply(official), { config: {} });
		await setAgentRole(undefined);
		await until(holding, () => heldProvider() !== undefined, within("provider restored", context));
		assert.deepEqual(await apply(official), { config: { serviceTier: "flex" } });
	});

	function pending() {
		return asOwner(async (ctx) => {
			const inbox = await ctx.get(RequestInbox, {});
			const watching = await inbox.revision.watch(ctx);
			try {
				for (;;) {
					const revision = inbox.revision.value;
					const { rows } = await inbox.actionablePage({ limit: 10 }, ctx);
					const row = rows.at(0);
					if (row !== undefined) {
						assert.equal(rows.length, 1);
						return row;
					}
					await until(
						inbox.revision,
						(next) => next !== revision,
						within("the pending question", ctx),
					);
				}
			} finally {
				await watching.stop();
			}
		});
	}

	function answer(request: RequestId, value: JsonValue) {
		return asOwner(async (ctx) => {
			const card = withTicks(await ctx.get(Request, { request }), "respond");
			assert.ok(card);
			return card.answer({ answer: value }, ctx);
		});
	}

	async function settled(session: SessionId, expected: JsonValue) {
		const view = await finished(session);
		assert.deepEqual(lastResult(view), expected);
		assert.equal(view.entries.filter(({ kind }) => kind === "pi.things.request").length, 1);
		assert.ok(!view.entries.some(({ kind }) => kind === "pi.things.request-status"));
	}

	for (const [label, args, reply] of [
		["single choice", choices, { mode: "questions", answers: [choice("question_1", ["Apple"])] }],
		["written Other", choices, { mode: "questions", answers: [choice("question_1", [], "Plum")] }],
		["multiple choices with Other", { ...choices, multiSelect: true }, mixed],
		[
			"completed handoff with an empty options list",
			{ handoff: true, question: "Sign in", options: [] },
			{ mode: "handoff", handoff: "done" },
		],
		[
			"unable handoff with note",
			{ handoff: true, question: "Sign in" },
			{ mode: "handoff", handoff: "unable", note: "No access" },
		],
	] satisfies [string, JsonObject, JsonValue][]) {
		await it(`parks and returns the structured reply: ${label}`, async () => {
			const session = await sessionAsking(args);
			const row = await pending();
			assert.ok(row.type === FitchAskQuestionWaitRequest.name);
			await answer(row.request, reply);
			await settled(session, reply);
		});
	}

	await it("repairs JSON-stringified options and questions arrays before validation", async () => {
		const direct = await sessionAsking({
			question: "Which fruit?",
			options: JSON.stringify(["Apple", "Pear"]),
		});
		let row = await pending();
		assert.ok(row.type === FitchAskQuestionWaitRequest.name);
		assert.deepEqual(row.input, {
			mode: "questions",
			questions: [
				{
					id: "question_1",
					question: "Which fruit?",
					options: ["Apple", "Pear"],
					multiSelect: false,
				},
			],
		});
		let reply = { mode: "questions", answers: [choice("question_1", ["Apple"])] };
		await answer(row.request, reply);
		await settled(direct, reply);

		const batched = await sessionAsking({
			question: "Ignored single question",
			readId: null,
			options: { ignored: true },
			questions: JSON.stringify([
				{
					id: "fruit",
					question: "Which fruit?",
					multiSelect: null,
					options: JSON.stringify(["Apple", "Pear"]),
				},
			]),
		});
		row = await pending();
		assert.ok(row.type === FitchAskQuestionWaitRequest.name);
		assert.deepEqual(row.input, {
			mode: "questions",
			questions: [
				{ id: "fruit", question: "Which fruit?", options: ["Apple", "Pear"], multiSelect: false },
			],
		});
		reply = { mode: "questions", answers: [choice("fruit", ["Pear"])] };
		await answer(row.request, reply);
		await settled(batched, reply);
	});

	await it("runs name_session in parallel batches while serializing naming calls", async () => {
		await rm(join(probeDirectory(), "naming-wait"), { force: true });
		const parallel = await sessionScript([
			callsAnswer([
				{ tool: "name_session", args: { name: "wait-for-sibling" } },
				{ tool: "batch_sibling", args: {} },
			]),
			"Done.",
		]);
		await finished(parallel);
		assert.equal(await readFile(join(probeDirectory(), "naming-wait"), "utf8"), "parallel");

		const workspaceName = (session: SessionId) =>
			asOwner(async (ctx) => (await ctx.get(Workspace, { workspace: session })).info.value.name);
		assert.equal(await workspaceName(parallel), "wait-for-sibling");

		const ordered = await sessionScript([
			callsAnswer([
				{ tool: "name_session", args: { name: "alpha-coordinator" } },
				{ tool: "name_session", args: { name: "beta" } },
			]),
			"Done.",
		]);
		const view = await finished(ordered);
		assert.equal(await workspaceName(ordered), "alpha-coordinator");
		assert.equal(
			view.entries.filter(
				({ kind, message }) =>
					kind === "pi.tool-result" && isToolResult(message) && message.isError,
			).length,
			1,
		);
	});

	function liveTool({ live }: Transcript): Record<string, unknown> | undefined {
		const tools = live?.["tools"];
		const tool: unknown = Array.isArray(tools) ? tools[0] : undefined;
		return isRecord(tool) ? tool : undefined;
	}

	async function beforePark() {
		const session = await sessionAsking({ ...choices, question: "Interrupt before park?" });
		const { request } = await pending();
		await transcript(session, (view) => liveTool(view)?.["details"] === "before park");
		return { session, request };
	}

	await it("withdraws the open question when stopped before the first park commits", async () => {
		const { session, request } = await beforePark();
		await asOwner(async (ctx) => {
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }),
				"stop",
			);
			assert.ok(feed);
			await feed.abort(ctx);
		});
		await transcript(session, (view) => view.live?.["run"] === undefined);
		const outcome = await asWorker(session, async (ctx) =>
			(await ctx.get(FitchAskQuestionOutcome, { session })).read({ request }, ctx),
		);
		assert.equal(outcome.status, "withdrawn");
		assert.equal(await asOwner(async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)), 0);
	});

	await it("reattaches the same open question after a restart before the first park", async () => {
		const { session, request } = await beforePark();
		server = await runningServer().restart(context);
		await transcript(session, (view) => liveTool(view)?.["status"] === "sleeping");
		assert.ok((await pending()).request === request);
		const reply = { mode: "questions", answers: [choice("question_1", ["Pear"])] };
		await answer(request, reply);
		await settled(session, reply);
	});

	await it("validates every batch answer and resumes one parked call after a server and worker restart", async () => {
		const session = await sessionAsking({
			delivery: "wait",
			questions: [
				{ ...choices, id: "fruit" },
				{ ...choices, id: "fruit" },
				{ question: "Anything else?" },
			],
		});
		const row = await pending();
		assert.deepEqual(row.input, {
			mode: "questions",
			questions: [
				{ ...choices, id: "fruit", multiSelect: false },
				{ ...choices, id: "fruit_2", multiSelect: false },
				{ id: "question_3", question: "Anything else?", options: [], multiSelect: false },
			],
		});
		const view = await transcript(session, (now) =>
			now.entries.some(({ kind }) => kind === "pi.things.request"),
		);
		assert.ok(!view.entries.some(({ kind }) => kind === "pi.tool-result"));
		server = await runningServer().restart(context);
		assert.ok((await pending()).request === row.request);
		const second = choice("fruit_2", ["Pear"]);
		const third = choice("question_3", [], "Thank you");
		for (const answers of [
			[second],
			[second, second, third],
			[choice("fruit", ["Kiwi"]), second, third],
			[choice("fruit", ["Apple", "Pear"]), second, third],
			[choice("fruit", [], " "), second, third],
		]) {
			await assert.rejects(answer(row.request, { mode: "questions", answers }), {
				code: "invalid",
			});
		}
		const reply = { mode: "questions", answers: [choice("fruit", ["Apple"]), second, third] };
		await answer(row.request, reply);
		await settled(session, reply);
		const closed = await asWorker(session, async (ctx) =>
			(await ctx.get(SessionRequests, { session })).page({ closed: true, limit: 10 }, ctx),
		);
		assert.ok(closed.rows.length === 1 && closed.rows[0]?.request === row.request);
	});

	await it("returns a decline without failing the tool", async () => {
		const session = await sessionAsking(choices);
		const { request } = await pending();
		await asOwner(async (ctx) => {
			const card = withTicks(await ctx.get(Request, { request }), "respond");
			assert.ok(card);
			await card.decline({}, ctx);
		});
		await settled(session, { status: "declined", requestId: request });
	});

	/** Change the script after the server has assigned the request ID. */
	async function nextCall(session: SessionId, args: JsonObject) {
		const provider = await testModelProvider(
			runningServer(),
			{
				workspace: session,
				by,
				name: uuidv7(),
				script: ["", "", callAnswer("ask_question", args), "Looked up."],
			},
			context,
		);
		await asOwner(async (ctx) => {
			const list = await ctx.get(ThingsList, {
				workspace: session,
				kind: AgentKind.name,
				from: "",
			});
			const row = (await until(list.list, (value) => value.rows.length > 0, ctx)).rows.at(0);
			assert.ok(row);
			const thing = idOf(AgentKind, row);
			assert.ok(thing);
			const agent = withTicks(
				await ctx.get(AgentKind.contract, { workspace: session, thing }),
				"configure",
			);
			assert.ok(agent);
			await agent.setModel(
				{
					conversation: ROOT_CONVERSATION,
					model: { provider, model: ids.model("faux-1"), thinking: "off" },
				},
				ctx,
			);
		});
	}

	async function assertNotices(view: Transcript, replies: (typeof mixed)[]) {
		const notices = view.entries
			.filter(({ kind }) => kind === "pi.things.request-status")
			.map(entryText);
		assert.ok(notices.length === replies.length);
		const path = join(probeDirectory(), "notices");
		const received: unknown = JSON.parse(await readFile(path, "utf8"));
		await rm(path);
		assert.ok(Array.isArray(received));
		assert.ok(received.length === replies.length);
		const answerTexts = replies.flatMap(({ answers }) =>
			answers.flatMap(({ selectedOptions, customText }) =>
				customText === undefined ? selectedOptions : [...selectedOptions, customText],
			),
		);
		for (const [index, notice] of notices.entries()) {
			assert.ok(!notice.includes("\nAnswer (JSON): "));
			for (const text of answerTexts) {
				assert.ok(!notice.includes(text), "Durable keeps the status-only transcript");
			}
			const prefix = `${notice}\nAnswer (JSON): `;
			const content: unknown = received[index];
			assert.ok(typeof content === "string" && content.startsWith(prefix));
			assert.deepEqual(JSON.parse(content.slice(prefix.length)), replies[index]);
		}
	}

	await it("hydrates every resolved steer on later turns and after a restart", async () => {
		const args = { ...choices, delivery: "steer" };
		const session = await sessionAsking(args, [
			callAnswer("ask_question", args),
			"Asked again.",
			"Both answered.",
			"Next turn.",
			"Restarted.",
		]);
		const first = { mode: "questions", answers: [choice("question_1", ["Pear"])] };
		const second = { mode: "questions", answers: [choice("question_1", [], "Plum")] };
		await finished(session);
		await answer((await pending()).request, first);
		await assertNotices(await finished(session, "Asked again."), [first]);
		await answer((await pending()).request, second);
		await assertNotices(await finished(session, "Both answered."), [first, second]);
		await send(session);
		await assertNotices(await finished(session, "Next turn."), [first, second]);
		server = await runningServer().restart(context);
		await send(session);
		await assertNotices(await finished(session, "Restarted."), [first, second]);
	});

	await it("steers after restart, trims readId and dismissId, and isolates session answers", async () => {
		const session = await sessionAsking({ ...choices, multiSelect: true, delivery: "steer" });
		const view = await finished(session);
		const { request, type } = await pending();
		assert.ok(type === FitchAskQuestionSteerRequest.name);
		assert.partialDeepStrictEqual(lastResult(view), {
			status: "pending",
			requestId: request,
			delivery: "steer",
		});
		const outcome = (caller: SessionId, target: SessionId) =>
			asWorker(caller, async (ctx) =>
				(await ctx.get(FitchAskQuestionOutcome, { session: target })).read({ request }, ctx),
			);
		assert.deepEqual(await outcome(session, session), { status: "open" });
		await nextCall(session, { readId: ` ${request} ` });
		server = await runningServer().restart(context);
		await answer(request, mixed);
		const result = await finished(session, "Looked up.");
		assert.deepEqual(lastResult(result), { status: "resolved", requestId: request, answer: mixed });
		await assertNotices(result, [mixed]);
		const other = await sessionAsking({ ...choices, delivery: "steer" });
		await finished(other);
		await assert.rejects(outcome(other, session));
		await assert.rejects(outcome(other, other), { code: "forbidden" });
		const second = await pending();
		await nextCall(other, { dismissId: ` ${second.request} ` });
		await send(other);
		const withdrawn = await finished(other, "Looked up.");
		assert.deepEqual(lastResult(withdrawn), { status: "withdrawn", requestId: second.request });
		assert.equal(await asOwner(async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)), 0);
	});

	await it("leaves person-typed notices unchanged and still delivers the next answer", async (t) => {
		const harness = await testHarness(runningServer(), { plugins: [PLUGIN_ROOT] }, context);
		t.after(() => harness.close(context));
		const result = await runTool(harness, "ask_question", { ...choices, delivery: "steer" });
		assert.equal(result.isError, false, result.text);
		const { request } = await pending();
		const reply = { mode: "questions", answers: [choice("question_1", ["Apple"])] };
		await answer(request, reply);

		// Use plain pi.user text so the hook sees strings without Roam's extra sender block.
		const root = await (await harness.harness(context)).durable.root(context);
		const notice = (id: string) =>
			`Request status update (JSON): ${JSON.stringify({ request: id, status: "resolved" })}`;
		const notices = [notice(""), notice("unknown-request"), notice(request)] as const;
		const received: unknown[] = [];
		for (const content of notices) {
			harness.respond([
				({ messages }) => {
					received.push(messages.findLast((message) => message.role === "user")?.content);
					return fauxAssistantMessage([fauxText("Done.")]);
				},
			]);
			const input = await root.submit({ type: "input", content }, context);
			assert.equal((await input.wait(context)).status, "done");
		}
		assert.deepEqual(received, [
			notices[0],
			notices[1],
			`${notices[2]}\nAnswer (JSON): ${JSON.stringify(reply)}`,
		]);
	});

	await it("commits independent configuration edits and keeps the settings across server restart", async () => {
		const { thing, workspace } = await seededSettings(runningServer());
		await asOwner(async (ctx) => {
			const edit = withTicks(
				await ctx.get(FitchKitSettingsKind.contract, { thing, workspace }),
				"edit",
			);
			assert.ok(edit);
			assert.equal(edit.tmuxGuard.value, true);
			assert.equal(edit.searchGuard.value, true);
			await edit.configure({ tmuxGuard: false, searchGuard: false }, ctx);
			await edit.configure({ openaiTier: "priority", googleTier: "flex" }, ctx);
			await edit.configure(
				{
					anthropicFast: true,
					backtickGuard: false,
					anthropicImageGuard: false,
					localDate: false,
					geminiTelemetry: false,
				},
				ctx,
			);
		});
		server = await runningServer().restart(context);
		await asOwner(async (ctx) => {
			const read = withTicks(
				await ctx.get(FitchKitSettingsKind.contract, { thing, workspace }),
				"read",
			);
			assert.ok(read);
			assert.equal(read.tmuxGuard.value, false);
			assert.equal(read.searchGuard.value, false);
			assert.equal(read.calculator.value, true);
			assert.equal(read.openaiTier.value, "priority");
			assert.equal(read.googleTier.value, "flex");
			assert.equal(read.anthropicFast.value, true);
			assert.equal(read.anthropicImageGuard.value, false);
			assert.equal(read.localDate.value, false);
			assert.equal(read.geminiTelemetry.value, false);
		});
		const activeServer = runningServer();
		const worker = await guardHarness(activeServer);
		try {
			await worker.held(
				thing,
				(held) => held.granted.has("read"),
				within("inherited settings", context),
			);
			const run = (command: string) => runTool(worker, "bash", { command });
			const substitution = 'echo "`printf ok`"';
			const stub = 'PATH="$PWD" tmux kill-server';
			const search = "touch search-ran; find . -name search-ran";
			assert.ok((await run("pwd")).text.trim() === activeServer.home);
			assert.equal((await run(substitution)).text.trim(), "ok");
			assert.equal((await run(stub)).isError, false);
			const marker = join(activeServer.home, "tmux-ran");
			assert.ok(existsSync(marker));
			await rm(marker);
			const searchMarker = join(activeServer.home, "search-ran");
			assert.equal((await run(search)).text.trim(), "./search-ran");
			await rm(searchMarker);
			await asOwner(async (ctx) => {
				const edit = withTicks(
					await ctx.get(FitchKitSettingsKind.contract, { thing, workspace }),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ backtickGuard: true, tmuxGuard: true, searchGuard: true }, ctx);
			});
			assert.match((await run(substitution)).text, /Blocked: backtick/);
			assert.match((await run(stub)).text, /Blocked: unisolated tmux kill-server/);
			assert.equal(existsSync(marker), false);
			assert.match((await run(search)).text, /Blocked: recursive find\. Nothing ran\./);
			assert.equal(existsSync(searchMarker), false);
			assert.equal((await run("find . -maxdepth 1 -name search-ran")).isError, false);
		} finally {
			await worker.close(context);
		}
	});
});

await it("upgrades a persisted v1 settings document without resetting existing choices", async (t) => {
	const { searchGuard: _field, ...legacyFields } = fields;
	const { searchGuard: _default, ...legacyDefaults } = DEFAULT_FITCH_KIT_SETTINGS;
	const legacy = { ...legacyDefaults, calculator: false, googleTier: "flex" } as const;
	const stored = fitchKitPlugin.document("configuration", {
		version: 1,
		schema: obj({ value: obj(legacyFields) }),
		keyed: true,
		persist: true,
		initial: () => ({ value: legacyDefaults }),
		checkpointWhen: () => true,
	});
	// Write through Chord under the production owner and document name.
	const store = fitchKitPlugin.local("configuration", {
		version: 2,
		params: {},
		members: { seed: method(obj({ thing: str() })) },
	});
	const facet = defineFacet((host) => {
		host.serve(store, (_params, self) => {
			const configurations = self.document(stored);
			return {
				seed: ({ thing }, ctx) =>
					self.tx(async (tx) => {
						const draft = await tx.draft(configurations, thing);
						draft.value = legacy;
						return null;
					}, ctx),
			};
		});
		thingServer(host, FitchKitSettingsKind, {
			implement: () => ({
				calculator: () => constant(legacy.calculator),
				backtickGuard: () => constant(legacy.backtickGuard),
				tmuxGuard: () => constant(legacy.tmuxGuard),
				searchGuard: () => constant(true),
				openaiTier: () => constant(legacy.openaiTier),
				xaiFast: () => constant(legacy.xaiFast),
				anthropicFast: () => constant(legacy.anthropicFast),
				googleTier: () => constant(legacy.googleTier),
				anthropicImageGuard: () => constant(legacy.anthropicImageGuard),
				localDate: () => constant(legacy.localDate),
				geminiTelemetry: () => constant(legacy.geminiTelemetry),
				configure: () => Promise.resolve(null),
			}),
			making: async ({ thing }, ctx) => {
				await (await ctx.get(store, {})).seed({ thing }, ctx);
			},
		});
	});
	const old = await testServer({ facets: [{ name: fitchKitPlugin.name, facet }] }, context);
	let upgraded = old;
	t.after(async () => {
		try {
			await upgraded.close(context);
		} finally {
			if (upgraded !== old) {
				await old.close(context);
			}
		}
	});
	const seed = await seededSettings(old);
	await old.stop(context);

	upgraded = await testServer({ dataDir: old.dataDir, plugins: [PLUGIN_ROOT] }, context);
	assert.deepEqual(await seededSettings(upgraded), seed);
	await upgraded.host.root(
		async (ctx) => {
			const read = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "read");
			assert.ok(read);
			assert.equal(read.searchGuard.value, true);
			assert.equal(read.calculator.value, false);
			assert.equal(read.googleTier.value, "flex");
		},
		context,
		{ principal: await owner(upgraded, context) },
	);
	assert.deepEqual(upgraded.errors, []);
});

await it("seeds context and telemetry on, then applies and locks pi.json opt-outs", async (t) => {
	const server = await testServer({ plugins: [PLUGIN_ROOT, TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	const seed = await seededSettings(server);
	const principal = await owner(server, context);
	await server.host.root(
		async (ctx) => {
			const read = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "read");
			assert.ok(read);
			assert.equal(read.anthropicImageGuard.value, true);
			assert.equal(read.localDate.value, true);
			assert.equal(read.geminiTelemetry.value, true);
		},
		context,
		{ principal },
	);
	const value = {
		anthropicImageGuard: false,
		localDate: false,
		geminiTelemetry: false,
		googleTier: "flex",
	};
	const configure = async (lock: boolean) => {
		const kinds = { [FitchKitSettingsKind.name]: { value, lock } };
		await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), { mode: 0o600 });
	};
	await configure(false);
	await server.host.root(
		async (ctx) => {
			const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
			assert.ok(edit);
			await until(edit.googleTier, (tier) => tier === "flex", within("unlocked policy", ctx));
			await edit.configure({ calculator: false }, ctx);
		},
		context,
		{ principal },
	);
	await configure(true);
	await until(
		await server.host.registry(PolicySnapshots, context),
		(now) => now?.locked.has(FitchKitSettingsKind.name) === true,
		within("Fitch Kit policy", context),
	);
	await server.host.root(
		async (ctx) => {
			const settings = await ctx.get(FitchKitSettingsKind.contract, seed);
			assert.equal(settings.name.value, "Fitch Kit settings");
			assert.equal(withTicks(settings, "edit"), undefined);
			const read = withTicks(settings, "read");
			assert.ok(read);
			assert.equal(read.anthropicImageGuard.value, false);
			assert.equal(read.localDate.value, false);
			assert.equal(read.geminiTelemetry.value, false);
			assert.equal(read.googleTier.value, "flex");
			assert.equal(read.calculator.value, false);
		},
		context,
		{ principal },
	);
	await server.host.root(async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
		assert.ok(edit);
		await assert.rejects(edit.configure({ googleTier: "off" }, ctx), { code: "forbidden" });
	}, context);
	const worker = await guardHarness(server);
	t.after(() => worker.close(context));
	worker.respond([fauxAssistantMessage([fauxText("Done.")])]);
	assert.equal((await worker.ask("First request", context)).status, "done");

	assert.equal(worker.sections().has("fitch_kit_local_date"), false);
	assert.doesNotMatch(worker.sections().get("codemode") ?? "", /fitchmultz__fitch_kit/);
	assert.deepEqual(server.errors, []);
});

await describe("Fitch Kit", async () => {
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;

	before(async () => {
		server = await testServer({ plugins: [PLUGIN_ROOT, TEST_MODEL_PROVIDER] }, context);
		harness = await guardHarness(server);
	});

	after(async () => {
		try {
			await harness?.close(context);
		} finally {
			await server?.close(context);
		}
	});

	async function call(tool: string, args: JsonObject) {
		assert.ok(harness);
		return runTool(harness, tool, args);
	}

	async function settingsHarness(t: TestContext, input: InputOf<typeof FitchKitSettingsKind>) {
		const localServer = await testServer({ plugins: [PLUGIN_ROOT, TEST_MODEL_PROVIDER] }, context);
		t.after(() => localServer.close(context));
		const localHarness = await guardHarness(localServer);
		t.after(() => localHarness.close(context));
		const by = await owner(localServer, context);
		const { thing } = await localServer.host.root(
			async (ctx) =>
				makeThing(
					await ctx.get(Things, {}),
					FitchKitSettingsKind,
					{
						workspace: localHarness.workspace,
						name: "Kit",
						input,
						by: { kind: "person", person: by.person },
					},
					ctx,
				),
			context,
		);
		await localHarness.held(
			thing,
			(held) => held.granted.has("read"),
			within("configured settings", context),
		);
		return localHarness;
	}

	await it("keeps questions and session naming in the main conversation", async () => {
		assert.ok(harness);
		const plugins = await harness.host.registry(HarnessPlugins, context);
		const interaction = plugins.value.get(fitchKitPlugin.id("interaction"))?.value;
		for (const name of ["ask_question", "name_session"]) {
			assert.partialDeepStrictEqual(
				interaction?.tools?.find((tool) => tool.name === name),
				{
					direct: true,
					scope: "main",
				},
			);
		}
	});

	await it("offers calculator only through code mode and preserves decimal precision", async () => {
		assert.ok(harness);
		const result = await call("codemode", {
			code: 'return (await tools.calculator({ expression: "0.1 + 0.2" })).value',
		});
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text.trim().split("\n").at(-1), "0.3");
		assert.match(
			harness.sections().get("codemode") ?? "",
			/fitchmultz__fitch_kit: Fitch Kit calculator\./,
		);
		const root = await (await harness.harness(context)).durable.root(context);
		const agent = await root.agent(context);
		assert.equal(namespacesOf(agent.extensions).get("calculator")?.name, "fitchmultz__fitch_kit");
		assert.deepEqual(agent.callable.find(({ name }) => name === "calculator")?.callers, ["tools"]);
		const direct = await call("calculator", { expression: "1+2" });
		assert.ok(direct.isError);
	});

	await it("blocks backtick substitution before bash runs", async () => {
		const result = await call("bash", { command: "echo `id`" });
		assert.equal(result.isError, true);
		assert.match(result.text, /Blocked: backtick command substitution/);
	});

	async function expectTmuxBlock(command: string) {
		assert.ok(server);
		const result = await call("bash", { command });
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, /Blocked: unisolated tmux kill-server/);
		assert.equal(existsSync(join(server.home, "tmux-ran")), false);
	}

	await it("blocks a direct tmux server shutdown before bash runs", async () => {
		await expectTmuxBlock("PATH=. tmux kill-server");
	});

	await it("reads scripts through the session's execution environment before bash runs", async () => {
		assert.ok(server);
		await writeFile(join(server.home, "cleanup.sh"), "PATH=.\ntmux kill-server\n");
		await expectTmuxBlock("bash cleanup.sh");
	});

	await it("allows safe bash commands", async () => {
		const result = await call("bash", { command: "echo ok" });
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text.trim(), "ok");
	});

	await it("protects coordinator and exact numbered subagent tokens on the real session", async () => {
		assert.ok(harness);
		const workspace = harness.workspace;
		const name = async () => {
			assert.ok(harness);
			return harness.host.root(
				async (ctx) => (await ctx.get(Workspace, { workspace })).info.value.name,
				context,
			);
		};
		const original = "garden-coordinator-subagent-2";
		assert.equal((await call("name_session", { name: original })).isError, false);
		assert.equal(await name(), original);
		for (const proposed of ["garden-subagent-2", "garden-coordinator-subagent-20"]) {
			const rejected = await call("name_session", { name: proposed });
			assert.ok(rejected.isError);
			assert.match(rejected.text, /confirmDropReserved/);
			assert.equal(await name(), original);
		}
		assert.ok(
			(await call("name_session", { name: "Not kebab case", confirmDropReserved: true })).isError,
		);
		assert.equal(
			(await call("name_session", { name: "new-goal", confirmDropReserved: true })).isError,
			false,
		);
		assert.equal(await name(), "new-goal");
	});

	await it("applies the nearest settings across workspaces and refuses duplicate settings things", async () => {
		assert.ok(server && harness);
		const activeServer = server;
		const activeHarness = harness;
		const by = await owner(server, context);
		const workspace = harness.workspace;
		const parent = await seededSettings(server);
		await server.host.root(
			async (ctx) => {
				const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, parent), "edit");
				assert.ok(edit);
				await edit.configure({ calculator: false }, ctx);
			},
			context,
			{ principal: by },
		);
		await harness.held(
			parent.thing,
			(held) => held.granted.has("read"),
			within("inherited parent settings", context),
		);
		assert.match(
			(await call("bash", { command: "echo `echo blocked`" })).text,
			/Blocked: backtick/,
		);
		const root = await (await harness.harness(context)).durable.root(context);
		const hasCalculator = async () =>
			(await root.agent(context)).callable.some(({ name }) => name === "calculator");
		assert.ok(!(await hasCalculator()));
		assert.ok(harness.sections().has("fitch_kit_local_date"));

		// Hiding the inherited setting must withdraw the previous give, even if
		// its last edit and the hide arrive before the next request.
		const holding = await harness.host.registry(HeldThings, context);
		const setShown = (shown: boolean) =>
			activeServer.host.root(
				async (ctx) => {
					const hide = withTicks(await ctx.get(Workspace, { workspace }), "hide");
					assert.ok(hide);
					await hide.hideThing({ thing: parent.thing, shown }, ctx);
				},
				context,
				{ principal: by },
			);
		await server.host.root(
			async (ctx) => {
				const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, parent), "edit");
				const hide = withTicks(await ctx.get(Workspace, { workspace }), "hide");
				assert.ok(edit && hide);
				await edit.configure({ localDate: false }, ctx);
				await hide.hideThing({ thing: parent.thing, shown: false }, ctx);
			},
			context,
			{ principal: by },
		);
		await until(
			holding,
			(value) =>
				value?.things
					.get(FitchKitSettingsKind.name)
					?.some(({ thing }) => thing === parent.thing) !== true,
			within("hidden settings", context),
		);
		await call("bash", { command: "echo hidden" });
		assert.ok(await hasCalculator());
		assert.ok(harness.sections().has("fitch_kit_local_date"));
		await setShown(true);
		await harness.held(
			parent.thing,
			(held) => held.granted.has("read"),
			within("shown parent settings", context),
		);
		await call("bash", { command: "echo shown" });
		assert.ok(!(await hasCalculator()));
		assert.equal(harness.sections().has("fitch_kit_local_date"), false);

		// Revoking the inherited read grant must withdraw the previous give.
		const setAgentRole = (thing: typeof parent.thing, role: "none" | undefined) =>
			activeServer.host.root(
				async (ctx) => {
					const share = withTicks(await ctx.get(Workspace, { workspace }), "share");
					assert.ok(share);
					const party = { kind: "agent", session: activeHarness.session } as const;
					if (role === undefined) {
						await share.unsetRole({ thing, party }, ctx);
					} else {
						await share.setRole({ thing, party, role }, ctx);
					}
				},
				context,
				{ principal: by },
			);
		await setAgentRole(parent.thing, "none");
		await until(
			holding,
			(value) =>
				value?.things
					.get(FitchKitSettingsKind.name)
					?.some(({ thing }) => thing === parent.thing) !== true,
			within("revoked settings", context),
		);
		await call("bash", { command: "echo revoked" });
		assert.ok(await hasCalculator());
		assert.ok(harness.sections().has("fitch_kit_local_date"));
		await setAgentRole(parent.thing, undefined);
		await harness.held(
			parent.thing,
			(held) => held.granted.has("read"),
			within("restored parent settings", context),
		);
		await call("bash", { command: "echo restored" });
		assert.ok(!(await hasCalculator()));
		assert.equal(harness.sections().has("fitch_kit_local_date"), false);

		const { thing } = await server.host.root(
			async (ctx) =>
				makeThing(
					await ctx.get(Things, {}),
					FitchKitSettingsKind,
					{
						workspace,
						name: "Kit",
						input: { calculator: true, backtickGuard: false },
						by: { kind: "person", person: by.person },
					},
					ctx,
				),
			context,
		);
		await harness.held(
			thing,
			(held) => held.granted.has("read"),
			within("Fitch Kit settings", context),
		);
		const result = await call("bash", { command: "echo `echo allowed`" });
		assert.equal(result.text.trim(), "allowed");
		assert.ok(await hasCalculator());
		assert.match(
			harness.sections().get("fitch_kit_local_date") ?? "",
			/Local date: \d{4}-\d\d-\d\d/,
		);
		await setAgentRole(thing, "none");
		await until(
			holding,
			(value) =>
				value?.things
					.get(FitchKitSettingsKind.name)
					?.some((candidate) => candidate.thing === thing) !== true,
			within("revoked child settings", context),
		);
		const fallback = await call("bash", { command: "echo `echo blocked`" });
		assert.match(fallback.text, /Blocked: backtick/);
		assert.ok(!(await hasCalculator()));
		assert.equal(harness.sections().has("fitch_kit_local_date"), false);
		await setAgentRole(thing, undefined);
		await harness.held(
			thing,
			(held) => held.granted.has("read"),
			within("restored child settings", context),
		);
		const childAgain = await call("bash", { command: "echo `echo allowed`" });
		assert.equal(childAgain.text.trim(), "allowed");
		assert.ok(await hasCalculator());
		await assert.rejects(
			server.host.root(
				async (ctx) =>
					makeThing(
						await ctx.get(Things, {}),
						FitchKitSettingsKind,
						{
							workspace,
							name: "Duplicate Kit",
							input: {},
							by: { kind: "person", person: by.person },
						},
						ctx,
					),
				context,
			),
			{ code: "invalid" },
		);
		await server.host.root(
			async (ctx) => {
				const edit = withTicks(
					await ctx.get(FitchKitSettingsKind.contract, { workspace, thing }),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ backtickGuard: true, calculator: false, localDate: false }, ctx);
			},
			context,
			{ principal: by },
		);
		const blocked = await call("bash", { command: "echo `echo blocked`" });
		assert.match(blocked.text, /Blocked: backtick/);
		assert.equal(harness.sections().has("fitch_kit_local_date"), false);
		assert.ok(!(await hasCalculator()));
	});

	await it("requires Admin to remove settings things", async () => {
		const activeServer = server;
		assert.ok(activeServer);
		const by = await owner(activeServer, context);
		const workspace = await activeServer.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const home = await things.pi({}, ctx);
			const made = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: home,
					name: "Settings roles",
					by: { kind: "person", person: by.person },
					input: { model: null, location: null },
				},
				ctx,
			);
			const settings = await makeThing(
				things,
				FitchKitSettingsKind,
				{
					workspace: made.workspace,
					name: "Kit",
					input: {},
					by: { kind: "person", person: by.person },
				},
				ctx,
			);
			return { workspace: made.workspace, thing: settings.thing };
		}, context);
		const editor = await person(
			activeServer,
			{ name: "Settings editor", in: [workspace.workspace], role: "editor" },
			context,
		);
		const removeSettings = (principal: PagePerson) =>
			activeServer.host.root(
				async (ctx) => {
					const place = await ctx.get(Workspace, { workspace: workspace.workspace });
					const move = withTicks(place, "move");
					assert.ok(move);
					await move.removeThing({ thing: workspace.thing }, ctx);
				},
				context,
				{ principal },
			);
		await assert.rejects(removeSettings(editor), (error: unknown) => {
			assert.ok(isRecord(error));
			assert.equal(error["code"], "forbidden");
			assert.match(String(error["message"]), /admin/i);
			return true;
		});
		await removeSettings(by);
	});

	await it("wires configured fast tiers and default-on image guard and Gemini telemetry", async (t) => {
		const localHarness = await settingsHarness(t, {
			openaiTier: "priority",
			googleTier: "standard",
			xaiFast: true,
			anthropicFast: true,
		});
		const handlers = generationHandlers(await configuredKit(localHarness));
		const requestHandlers = handlers.flatMap((handler) =>
			handler.beforeProviderRequest === undefined ? [] : [handler.beforeProviderRequest],
		);
		const applyBefore = async (native: Record<string, unknown>, payload: unknown) => {
			const model = { ...native, provider: uuidv7(), underlyingProvider: native["provider"] };
			let current = payload;
			for (const handler of requestHandlers) {
				const changed = await handler(
					{ model, payload: current },
					{ conversationId: 1, taskId: 2 },
				);
				if (isRecord(changed) && "payload" in changed) {
					current = changed["payload"];
				}
			}
			return current;
		};
		const openAi = await applyBefore(
			{
				api: "openai-responses",
				provider: "openai",
				id: "gpt-6.2-astra",
				baseUrl: "https://api.openai.com/v1",
			},
			{ model: "gpt-6.2-astra" },
		);
		assert.ok(isRecord(openAi));
		assert.equal(openAi["service_tier"], "priority");
		const xai = await applyBefore(
			{
				api: "openai-completions",
				provider: "xai",
				id: "grok-4",
				baseUrl: "https://api.x.ai/v1",
			},
			{ model: "grok-4" },
		);
		assert.ok(isRecord(xai));
		assert.equal(xai["service_tier"], "priority");
		const google = await applyBefore(
			{ api: "google-generative-ai", provider: "google", id: "gemini-2.5-pro" },
			{ config: {} },
		);
		assert.ok(isRecord(google) && isRecord(google["config"]));
		assert.equal(google["config"]["serviceTier"], "standard");
		const claude = await applyBefore(
			{
				api: "anthropic-messages",
				provider: "anthropic",
				id: "claude-opus-5",
				baseUrl: "https://api.anthropic.com",
			},
			{
				messages: [
					{
						role: "user",
						content: [
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: "A".repeat(32_000_001),
								},
							},
						],
					},
				],
			},
		);
		assert.ok(isRecord(claude) && Array.isArray(claude["messages"]));
		const claudeMessage: unknown = claude["messages"][0];
		assert.ok(isRecord(claudeMessage) && Array.isArray(claudeMessage["content"]));
		const claudeBlock: unknown = claudeMessage["content"][0];
		assert.ok(isRecord(claudeBlock));
		assert.notEqual(claudeBlock["type"], "image");
		assert.match(String(claudeBlock["text"]), /Image omitted|resize/);
		assert.equal(claude["speed"], "fast");
		const betas = claude["betas"];
		assert.ok(Array.isArray(betas));
		assert.ok(betas.includes("fast-mode-2026-02-01"));

		const samples: unknown[][] = [];
		const originalInfo = console.info;
		console.info = (...args: unknown[]) => {
			samples.push(args);
		};
		try {
			for (const handler of handlers) {
				if (handler.afterResponse !== undefined) {
					await handler.afterResponse(
						{
							model: "gemini-4-pro",
							api: "google-generative-ai",
							provider: "google",
							usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 },
						},
						{ conversationId: 7, taskId: 8 },
					);
				}
			}
		} finally {
			console.info = originalInfo;
		}
		assert.equal(samples.length, 1);
		assert.equal(samples[0]?.[0], "Gemini cache");
	});

	await it("uses the current local date on fresh sessions and across local midnight", async (t) => {
		const localHarness = await settingsHarness(t, {});
		t.mock.timers.enable({
			apis: ["Date"],
			now: new Date(2031, 11, 31, 23, 50, 0).getTime(),
		});
		t.after(() => t.mock.timers.reset());
		localHarness.respond([fauxAssistantMessage([fauxText("First")])]);
		assert.equal((await localHarness.ask("First", context)).status, "done");
		assert.match(
			localHarness.sections().get("fitch_kit_local_date") ?? "",
			/Local date: 2031-12-31/,
		);
		t.mock.timers.setTime(new Date(2032, 0, 1, 0, 10, 0).getTime());
		localHarness.respond([fauxAssistantMessage([fauxText("Second")])]);
		assert.equal((await localHarness.ask("Second", context)).status, "done");
		assert.match(
			localHarness.sections().get("fitch_kit_local_date") ?? "",
			/Local date: 2032-01-01/,
		);
	});
});
