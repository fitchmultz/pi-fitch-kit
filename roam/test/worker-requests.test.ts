import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	type JsonObject,
	type JsonValue,
	Request,
	type RequestId,
	RequestInbox,
	type SessionId,
	SessionRequests,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { AgentConversation, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { isRecord } from "../ask-question-arguments.ts";
import {
	FitchAskQuestionOutcome,
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
} from "../own.ts";
import { it } from "node:test";
import {
	asOwner,
	entryText,
	finished,
	openConversation,
	restartServer,
	runTool,
	seededSettings,
	send,
	stageKit,
	stageProbe,
	startHarness,
	startServer,
	transcript,
	type Transcript,
} from "./worker-support.ts";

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

function reply(...answers: ReturnType<typeof choice>[]) {
	return { mode: "questions", answers };
}

function lastResult(view: Transcript): unknown {
	const entry = view.entries.findLast(({ kind }) => kind === "pi.tool-result");
	assert.ok(entry);
	assert.ok(isRecord(entry.message) && entry.message["isError"] === false, entryText(entry));
	return JSON.parse(entryText(entry));
}

function requestServer(cleanup: AsyncDisposableStack, kit: string, probe?: string) {
	return startServer(cleanup, {
		plugins: [kit, TEST_MODEL_PROVIDER, ...(probe === undefined ? [] : [probe])],
	});
}

async function ask(server: TestServer, args: JsonObject, followUp = ["Steered."]) {
	const { workspace } = await seededSettings(server);
	const provider = await testModelProvider(
		server,
		{
			workspace,
			by: await owner(server, context),
			name: uuidv7(),
			script: [callAnswer("ask_question", args), "Done.", ...followUp],
		},
		context,
	);
	const session = await openConversation(server, provider);
	await send(server, session);
	return session;
}

function outcome(server: TestServer, caller: SessionId, target: SessionId, request: RequestId) {
	return server.host.root(
		async (ctx) =>
			(await ctx.get(FitchAskQuestionOutcome, { session: target })).read({ request }, ctx),
		context,
		{ principal: { kind: "worker", session: caller } },
	);
}

function pending(server: TestServer) {
	return asOwner(server, async (ctx) => {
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

function answer(server: TestServer, request: RequestId, value: JsonValue) {
	return asOwner(server, async (ctx) => {
		const card = withTicks(await ctx.get(Request, { request }), "respond");
		assert.ok(card);
		return card.answer({ answer: value }, ctx);
	});
}

async function settled(server: TestServer, session: SessionId, expected: JsonValue) {
	const view = await finished(server, session);
	assert.deepEqual(lastResult(view), expected);
	assert.equal(view.entries.filter(({ kind }) => kind === "pi.things.request").length, 1);
	assert.ok(!view.entries.some(({ kind }) => kind === "pi.things.request-status"));
}

await it("returns multi-select with Other and manual handoff replies from parked requests", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await requestServer(cleanup, kit);
	for (const [args, value] of [
		[{ ...choices, multiSelect: true }, reply(choice("question_1", ["Apple", "Pear"], "Plum"))],
		[
			{ handoff: true, question: "Sign in", options: [] },
			{ mode: "handoff", handoff: "done" },
		],
		[
			{ handoff: true, question: "Sign in" },
			{ mode: "handoff", handoff: "unable", note: "No access" },
		],
	] satisfies [JsonObject, JsonValue][]) {
		const session = await ask(server, args);
		const row = await pending(server);
		assert.equal(row.type, FitchAskQuestionWaitRequest.name);
		await answer(server, row.request, value);
		await settled(server, session, value);
	}
});

await it("repairs encoded choice lists and batches before validating tool arguments", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await requestServer(cleanup, kit);
	const options = JSON.stringify(choices.options);
	for (const [args, id] of [
		[{ question: choices.question, options }, "question_1"],
		[
			{
				question: "Ignored single question",
				readId: null,
				options: { ignored: true },
				questions: JSON.stringify([
					{ id: "fruit", question: choices.question, multiSelect: null, options },
				]),
			},
			"fruit",
		],
	] satisfies [JsonObject, string][]) {
		const session = await ask(server, args);
		const row = await pending(server);
		assert.deepEqual(row.input, {
			mode: "questions",
			questions: [{ ...choices, id, multiSelect: false }],
		});
		const value = reply(choice(id, ["Apple"]));
		await answer(server, row.request, value);
		await settled(server, session, value);
	}
});

function liveTool(view: Transcript) {
	const tools = view.live?.["tools"];
	const tool: unknown = Array.isArray(tools) ? tools[0] : undefined;
	return isRecord(tool) ? tool : undefined;
}

const beforeParkWorker = `
	import { defineFacet, untilAborted } from "@earendil-works/pi-roam/v1";
	import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
	export default defineFacet((_host, self) => self.contribute(HarnessPlugins, [{
		name: "test.fitch-kit-park.hold",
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
	}]));
`;

for (const action of ["stop", "restart"] as const) {
	await it(`${action} before the first park commits ${action === "stop" ? "withdraws the request" : "reattaches the existing request"}`, async () => {
		await using cleanup = new AsyncDisposableStack();
		const kit = await stageKit(cleanup);
		const probe = await stageProbe(cleanup, "test.fitch-kit-park", {
			"worker.ts": beforeParkWorker,
		});
		const server = await requestServer(cleanup, kit, probe);
		const session = await ask(server, { ...choices, question: "Interrupt before park?" });
		const { request } = await pending(server);
		await transcript(server, session, (view) => liveTool(view)?.["details"] === "before park");

		if (action === "stop") {
			await asOwner(server, async (ctx) => {
				const feed = withTicks(
					await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }),
					"stop",
				);
				assert.ok(feed);
				await feed.abort(ctx);
			});
			await transcript(server, session, (view) => view.live?.["run"] === undefined);
			assert.equal((await outcome(server, session, session, request)).status, "withdrawn");
			assert.equal(
				await asOwner(server, async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)),
				0,
			);
		} else {
			const restarted = await restartServer(cleanup, server);
			await transcript(restarted, session, (view) => liveTool(view)?.["status"] === "sleeping");
			assert.equal((await pending(restarted)).request, request);
			const value = reply(choice("question_1", ["Pear"]));
			await answer(restarted, request, value);
			await settled(restarted, session, value);
		}
	});
}

await it("validates every batch answer and resumes the same parked request after restart", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await requestServer(cleanup, kit);
	const session = await ask(server, {
		questions: [
			{ ...choices, id: "fruit" },
			{ ...choices, id: "fruit" },
			{ question: "Anything else?" },
		],
	});
	const { request, input } = await pending(server);
	assert.deepEqual(input, {
		mode: "questions",
		questions: [
			{ ...choices, id: "fruit", multiSelect: false },
			{ ...choices, id: "fruit_2", multiSelect: false },
			{ id: "question_3", question: "Anything else?", options: [], multiSelect: false },
		],
	});
	const parked = await transcript(
		server,
		session,
		(view) => liveTool(view)?.["status"] === "sleeping",
	);
	assert.ok(!parked.entries.some(({ kind }) => kind === "pi.tool-result"));
	const restarted = await restartServer(cleanup, server);
	assert.equal((await pending(restarted)).request, request);
	const second = choice("fruit_2", ["Pear"]);
	const third = choice("question_3", [], "Thank you");
	for (const answers of [
		[second],
		[second, second, third],
		[choice("fruit", ["Kiwi"]), second, third],
		[choice("fruit", ["Apple", "Pear"]), second, third],
		[choice("fruit", [], " "), second, third],
	]) {
		await assert.rejects(answer(restarted, request, reply(...answers)), { code: "invalid" });
	}
	const value = reply(choice("fruit", ["Apple"]), second, third);
	await answer(restarted, request, value);
	await settled(restarted, session, value);
	const closed = await restarted.host.root(
		async (ctx) =>
			(await ctx.get(SessionRequests, { session })).page({ closed: true, limit: 10 }, ctx),
		context,
		{ principal: { kind: "worker", session } },
	);
	assert.deepEqual(
		closed.rows.map((row) => row.request),
		[request],
	);
});

await it("returns a decline without failing the tool", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await requestServer(cleanup, kit);
	const session = await ask(server, choices);
	const { request } = await pending(server);
	await asOwner(server, async (ctx) => {
		const card = withTicks(await ctx.get(Request, { request }), "respond");
		assert.ok(card);
		await card.decline({}, ctx);
	});
	await settled(server, session, { status: "declined", requestId: request });
});

/** Change the script after the server has assigned the request ID. */
async function nextCall(server: TestServer, session: SessionId, args: JsonObject) {
	const provider = await testModelProvider(
		server,
		{
			workspace: session,
			by: await owner(server, context),
			name: uuidv7(),
			script: ["", "", callAnswer("ask_question", args), "Looked up."],
		},
		context,
	);
	await asOwner(server, async (ctx) => {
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

await it("hydrates all steered answers for the model on later turns and after restart, without rewriting the transcript", async () => {
	await using capture = await mkdtempDisposable(join(tmpdir(), "fitchkit-steer-"));
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const path = join(capture.path, "model-notices.json");
	const probe = await stageProbe(cleanup, "test.fitch-kit-steer", {
		"worker.ts": `
		import { writeFile } from "node:fs/promises";
		import { defineFacet } from "@earendil-works/pi-roam/v1";
		import { GenerationTask, hook } from "@earendil-works/pi-roam/v1/worker";
		import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
		export default defineFacet((_host, self) => self.contribute(HarnessPlugins, [{
			name: "test.fitch-kit-steer.notices",
			hooks: [hook(GenerationTask, { beforeRequest: async ({ messages }) => {
				const notices = messages.filter((message) => message.role === "user" &&
					typeof message.content === "string" && message.content.startsWith("Request status update"));
				if (notices.length > 0) {
					await writeFile(${JSON.stringify(path)}, JSON.stringify(notices.map(({ content }) => content)));
				}
			} })],
		}]));
	`,
	});
	const server = await requestServer(cleanup, kit, probe);
	const args = { ...choices, delivery: "steer" };
	const session = await ask(server, args, [
		callAnswer("ask_question", args),
		"Asked again.",
		"Both answered.",
		"Next turn.",
		"Restarted.",
	]);
	const first = reply(choice("question_1", ["Pear"]));
	const second = reply(choice("question_1", [], "Plum"));

	async function assertDelivered(view: Transcript, expected: (typeof first)[]) {
		const notices = view.entries
			.filter(({ kind }) => kind === "pi.things.request-status")
			.map(entryText);
		const received: unknown = JSON.parse(await readFile(path, "utf8"));
		await rm(path);
		assert.ok(Array.isArray(received));
		assert.equal(received.length, expected.length);
		assert.equal(notices.length, expected.length);
		for (const [index, notice] of notices.entries()) {
			const serialized = JSON.stringify(expected[index]);
			const content: unknown = received[index];
			assert.ok(typeof content === "string" && content.startsWith(notice));
			assert.ok(content.includes(serialized), "the model sees the structured answer");
			assert.ok(!notice.includes("Answer (JSON):"));
			for (const value of expected.flatMap(({ answers }) => answers)) {
				assert.ok(
					!notice.includes(value.display),
					"the transcript contains only the request status",
				);
			}
		}
	}

	await finished(server, session);
	await answer(server, (await pending(server)).request, first);
	await assertDelivered(await finished(server, session, "Asked again."), [first]);
	await answer(server, (await pending(server)).request, second);
	await assertDelivered(await finished(server, session, "Both answered."), [first, second]);
	await send(server, session);
	await assertDelivered(await finished(server, session, "Next turn."), [first, second]);
	const restarted = await restartServer(cleanup, server);
	await send(restarted, session);
	await assertDelivered(await finished(restarted, session, "Restarted."), [first, second]);
});

await it("looks up and dismisses steered requests by trimmed ID without exposing another session's answer", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await requestServer(cleanup, kit);
	const session = await ask(server, { ...choices, multiSelect: true, delivery: "steer" });
	const view = await finished(server, session);
	const { request, type } = await pending(server);
	assert.equal(type, FitchAskQuestionSteerRequest.name);
	assert.partialDeepStrictEqual(lastResult(view), {
		status: "pending",
		requestId: request,
		delivery: "steer",
	});
	assert.deepEqual(await outcome(server, session, session, request), { status: "open" });
	await nextCall(server, session, { readId: ` ${request} ` });

	const restarted = await restartServer(cleanup, server);
	const value = reply(choice("question_1", ["Apple", "Pear"], "Plum"));
	await answer(restarted, request, value);
	const result = await finished(restarted, session, "Looked up.");
	assert.deepEqual(lastResult(result), { status: "resolved", requestId: request, answer: value });

	const other = await ask(restarted, { ...choices, delivery: "steer" });
	await finished(restarted, other);
	await assert.rejects(outcome(restarted, other, session, request));
	await assert.rejects(outcome(restarted, other, other, request), { code: "forbidden" });
	const second = await pending(restarted);
	await nextCall(restarted, other, { dismissId: ` ${second.request} ` });
	await send(restarted, other);
	assert.deepEqual(lastResult(await finished(restarted, other, "Looked up.")), {
		status: "withdrawn",
		requestId: second.request,
	});
	assert.equal(
		await asOwner(restarted, async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)),
		0,
	);
});

await it("leaves malformed and unknown notices unchanged and still hydrates the next real answer", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await requestServer(cleanup, kit);
	const harness = await startHarness(cleanup, server, { plugins: [kit] });
	const result = await runTool(harness, "ask_question", { ...choices, delivery: "steer" });
	assert.equal(result.isError, false, result.text);
	const { request } = await pending(server);
	const value = reply(choice("question_1", ["Apple"]));
	await answer(server, request, value);

	// Plain Durable input reaches the generation hook without Roam's sender block.
	const root = await (await harness.harness(context)).durable.root(context);
	const notice = (id: string) =>
		`Request status update (JSON): ${JSON.stringify({ request: id, status: "resolved" })}`;
	const malformed = ["Request status update (JSON): {", notice(""), notice("unknown-request")];
	const received: unknown[] = [];
	for (const content of [...malformed, notice(request)]) {
		harness.respond([
			({ messages }) => {
				received.push(messages.findLast((message) => message.role === "user")?.content);
				return fauxAssistantMessage([fauxText("Done.")]);
			},
		]);
		const input = await root.submit({ type: "input", content }, context);
		assert.equal((await input.wait(context)).status, "done");
	}
	assert.deepEqual(received.slice(0, malformed.length), malformed);
	const hydrated = received.at(-1);
	assert.ok(typeof hydrated === "string" && hydrated.startsWith(notice(request)));
	assert.ok(hydrated.includes(JSON.stringify(value)));
});
