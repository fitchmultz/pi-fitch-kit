import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	asOwner,
	runTool,
	shellHarness,
	stageKit,
	stageProbe,
	startHarness,
	startServer,
	stubTmux,
} from "./worker-support.ts";

await it("exposes interaction tools directly in the main conversation and calculator only in code mode", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const harness = await startHarness(cleanup, server, { plugins: [kit] });
	const plugins = await harness.host.registry(HarnessPlugins, context);
	const tools = [...plugins.value.values()].flatMap(({ value }) => value.tools ?? []);
	for (const name of ["ask_question", "name_session"]) {
		assert.partialDeepStrictEqual(
			tools.find((tool) => tool.name === name),
			{ direct: true, scope: "main" },
		);
	}
	const result = await runTool(harness, "codemode", {
		code: 'return (await tools.calculator({ expression: "0.1 + 0.2" })).value',
	});
	assert.equal(result.isError, false, result.text);
	assert.match(result.text, /(?:^|\n)0\.3\s*$/);
	assert.match(
		harness.sections().get("codemode") ?? "",
		/fitchmultz__fitch_kit: Fitch Kit calculator\./,
	);
	assert.equal((await runTool(harness, "calculator", { expression: "1+2" })).isError, true);
});

await it("blocks unsafe shell commands and reads scripts from the session's execution environment", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const marker = await stubTmux(server);
	await writeFile(join(server.home, "cleanup.sh"), "PATH=.\ntmux kill-server\n");
	const harness = await shellHarness(cleanup, server, kit);
	const run = (command: string) => runTool(harness, "bash", { command });
	const substitutionMarker = join(server.home, "backtick-ran");
	for (const [command, path, reason] of [
		["echo `touch backtick-ran`", substitutionMarker, /backtick command substitution/],
		["PATH=. tmux kill-server", marker, /unisolated tmux kill-server/],
		["bash cleanup.sh", marker, /unisolated tmux kill-server/],
	] as const) {
		const result = await run(command);
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, reason);
		assert.equal(existsSync(path), false, command);
	}
	const safe = await run("echo ok");
	assert.equal(safe.isError, false, safe.text);
	assert.equal(safe.text.trim(), "ok");
});

await it("preserves coordinator and exact numbered subagent tokens until removal is confirmed", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const harness = await startHarness(cleanup, server, { plugins: [kit] });
	const name = () =>
		asOwner(
			server,
			async (ctx) => (await ctx.get(Workspace, { workspace: harness.workspace })).info.value.name,
		);
	const rename = (value: string, confirmDropReserved = false) =>
		runTool(harness, "name_session", { name: value, confirmDropReserved });
	const original = "garden-coordinator-subagent-2";
	assert.equal((await rename(original)).isError, false);
	for (const proposed of ["garden-subagent-2", "garden-coordinator-subagent-20"]) {
		const rejected = await rename(proposed);
		assert.equal(rejected.isError, true, rejected.text);
		assert.match(rejected.text, /confirmDropReserved/);
		assert.equal(await name(), original);
	}
	assert.equal((await rename("Not kebab case", true)).isError, true);
	assert.equal((await rename("new-goal", true)).isError, false);
	assert.equal(await name(), "new-goal");
});

await it("runs unrelated tools alongside naming and serializes competing names", async () => {
	await using capture = await mkdtempDisposable(join(tmpdir(), "fitchkit-naming-"));
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const path = join(capture.path, "sibling-ran");
	const probe = await stageProbe(cleanup, "test.fitch-kit-naming", {
		"worker.ts": `
		import { writeFile } from "node:fs/promises";
		import { setTimeout as delay } from "node:timers/promises";
		import { bool, defineFacet, obj } from "@earendil-works/pi-roam/v1";
		import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
		export default defineFacet((_host, self) => {
			const siblingReady = Promise.withResolvers();
			self.contribute(HarnessPlugins, [{
				name: "test.fitch-kit-naming.batch",
				tools: [defineTool({
					name: "batch_sibling", direct: true, replay: "safe", parameters: obj({}),
					structuredOutputSchema: obj({ ok: bool() }),
					execute: async () => { siblingReady.resolve(true); return answered({ ok: true }); },
				})],
				hooks: [{ task: "pi.tool", handlers: { async beforeTool(call, _api, ctx) {
					if (call.name !== "name_session" || call.arguments?.name !== "wait-for-sibling") return;
					const wait = new AbortController();
					const signal = ctx?.abortSignal ? AbortSignal.any([wait.signal, ctx.abortSignal]) : wait.signal;
					try {
						const ran = await Promise.race([siblingReady.promise, delay(10_000, false, { ref: false, signal })]);
						if (ran) await writeFile(${JSON.stringify(path)}, "parallel");
					} finally {
						wait.abort();
					}
				} } }],
			}]);
		});
	`,
	});
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER, probe] });
	const harness = await startHarness(cleanup, server, { plugins: [kit, probe] });
	const name = () =>
		asOwner(
			server,
			async (ctx) => (await ctx.get(Workspace, { workspace: harness.workspace })).info.value.name,
		);
	harness.respond([
		fauxAssistantMessage(
			[
				fauxToolCall("name_session", { name: "wait-for-sibling" }),
				fauxToolCall("batch_sibling", {}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	assert.equal((await harness.ask("Run a tool batch", context)).status, "done");
	assert.equal(await readFile(path, "utf8"), "parallel");
	assert.equal(await name(), "wait-for-sibling");

	const previous = harness.results().length;
	harness.respond([
		fauxAssistantMessage(
			[
				fauxToolCall("name_session", { name: "alpha-coordinator" }),
				fauxToolCall("name_session", { name: "beta" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	assert.equal((await harness.ask("Rename twice", context)).status, "done");
	assert.equal(await name(), "alpha-coordinator");
	const results = harness.results().slice(previous);
	assert.deepEqual(
		results.map(({ tool, isError }) => ({ tool, isError })),
		[
			{ tool: "name_session", isError: false },
			{ tool: "name_session", isError: true },
		],
	);
});

await it("refreshes the worker's local date across midnight", async (t) => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const harness = await startHarness(cleanup, server, { plugins: [kit] });
	t.mock.timers.enable({ apis: ["Date"], now: new Date(2031, 11, 31, 23, 50).getTime() });
	try {
		for (const [now, expected] of [
			[new Date(2031, 11, 31, 23, 50), "2031-12-31"],
			[new Date(2032, 0, 1, 0, 10), "2032-01-01"],
		] as const) {
			t.mock.timers.setTime(now.getTime());
			harness.respond([fauxAssistantMessage([fauxText("Done.")])]);
			assert.equal((await harness.ask(`Check the date for ${expected}`, context)).status, "done");
			assert.equal(
				harness.sections().get("fitch_kit_local_date")?.includes(`Local date: ${expected}`),
				true,
			);
		}
	} finally {
		t.mock.timers.reset();
	}
});
