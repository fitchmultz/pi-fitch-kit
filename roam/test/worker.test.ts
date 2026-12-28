import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const REPO_ROOT = join(import.meta.dirname, "../..");
await describe("Fitch Kit", async () => {
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;

	before(async () => {
		server = await testServer({ plugins: [REPO_ROOT, TEST_MODEL_PROVIDER] }, context);
		const device = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
		const machine = ids.thing(
			await until(device.thing, (id) => id !== "", within("This device", context)),
			ThisDevice,
		);
		harness = await testHarness(
			server,
			{
				plugins: [REPO_ROOT, builtInPlugin("environments"), builtInPlugin("tools")],
				location: { machine, folder: ids.folder(server.home) },
			},
			context,
		);
		// Even without a guard, these commands can only find the disposable fixture.
		await writeFile(join(server.home, "tmux"), "#!/bin/sh\necho ran > tmux-ran\n", { mode: 0o755 });
	});

	after(async () => {
		try {
			await harness?.close(context);
		} finally {
			await server?.close(context);
		}
	});

	async function call(tool: string, args: Record<string, string>) {
		assert.ok(harness);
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

	await it("offers calculator directly and preserves decimal precision", async () => {
		const result = await call("calculator", { expression: "0.1 + 0.2" });
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text, "0.3");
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
});
