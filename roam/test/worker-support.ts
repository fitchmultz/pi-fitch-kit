import assert from "node:assert/strict";
import { cp, mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { after } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type IdOf,
	type JsonObject,
	type SessionId,
	sessionOf,
	until,
	uuidv7,
	withAbortSignal,
	withTicks,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	ids,
	owner,
	ROOT_CONVERSATION,
	type TestHarness,
	type TestHarnessOptions,
	type TestServer,
	type TestServerOptions,
	testHarness,
	testServer,
	type ToolResultText,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { isRecord } from "../ask-question-arguments.ts";
import { FitchKitSettingsKind } from "../own.ts";

const REPO_ROOT = join(import.meta.dirname, "../..");

// Chord builds a packaged copy without the checkout's other dependencies or tests.
export async function stageKit(): Promise<string> {
	const directory = await mkdtempDisposable(join(tmpdir(), "zzz-fitchkit-plugin-"));
	after(() => directory.remove());
	const { path } = directory;
	await cp(join(REPO_ROOT, "package.json"), join(path, "package.json"));
	for (const directory of ["extensions", "durable"]) {
		await cp(join(REPO_ROOT, directory), join(path, directory), { recursive: true });
	}
	const roam = join(REPO_ROOT, "roam");
	await cp(roam, join(path, "roam"), {
		recursive: true,
		filter: (source) => {
			const top = relative(roam, source).split(sep)[0];
			return top !== "node_modules" && top !== "test";
		},
	});
	const modules = join(path, "roam", "node_modules");
	await mkdir(modules, { recursive: true });
	for (const dependency of ["decimal.js", "expr-eval-fork", "unbash"]) {
		await cp(join(roam, "node_modules", dependency), join(modules, dependency), {
			recursive: true,
		});
	}
	return path;
}

export async function startServer(
	cleanup: AsyncDisposableStack,
	options: TestServerOptions,
): Promise<TestServer> {
	const server = await testServer(options, context);
	cleanup.defer(() => server.close(context));
	return server;
}

export async function restartServer(
	cleanup: AsyncDisposableStack,
	server: TestServer,
): Promise<TestServer> {
	const restarted = await server.restart(context);
	cleanup.defer(() => restarted.close(context));
	return restarted;
}

export async function startHarness(
	cleanup: AsyncDisposableStack,
	server: TestServer,
	options: TestHarnessOptions,
): Promise<TestHarness> {
	const harness = await testHarness(server, options, context);
	cleanup.defer(() => harness.close(context));
	return harness;
}

export async function shellHarness(
	cleanup: AsyncDisposableStack,
	server: TestServer,
	kit: string,
): Promise<TestHarness> {
	const device = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
	const machine = ids.thing(
		await until(device.thing, (id) => id !== "", within("This device", context)),
		ThisDevice,
	);
	return startHarness(cleanup, server, {
		plugins: [kit, builtInPlugin("environments"), builtInPlugin("tools")],
		location: { machine, folder: ids.folder(server.home) },
	});
}

export async function stubTmux(server: TestServer): Promise<string> {
	await writeFile(join(server.home, "tmux"), "#!/bin/sh\necho ran > tmux-ran\n", { mode: 0o755 });
	return join(server.home, "tmux-ran");
}

export async function seededSettings(server: TestServer): Promise<{
	workspace: WorkspaceId;
	thing: IdOf<typeof FitchKitSettingsKind>;
}> {
	return server.host.root(async (ctx) => {
		const seed = await ctx.get(OneThing, { kind: FitchKitSettingsKind.name });
		const id = await until(seed.thing, (value) => value !== "", within("Fitch Kit seed", ctx));
		const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
		return { workspace, thing: ids.thing(id, FitchKitSettingsKind) };
	}, context);
}

export async function runTool(
	harness: TestHarness,
	tool: string,
	args: JsonObject,
): Promise<ToolResultText> {
	const count = harness.results().length;
	harness.respond([
		fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	assert.equal((await harness.ask(`Call ${tool}`, context)).status, "done");
	assert.equal(harness.results().length, count + 1);
	const result = harness.results().at(-1);
	assert.ok(result);
	assert.equal(result.tool, tool);
	return result;
}

export async function stageProbe(
	cleanup: AsyncDisposableStack,
	name: string,
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtempDisposable(join(tmpdir(), "zzz-fitchkit-probe-"));
	cleanup.defer(() => directory.remove());
	const { path } = directory;
	await writeFile(
		join(path, "plugin.json"),
		JSON.stringify({ name, version: "1.0.0", title: name, description: name }),
	);
	for (const [file, text] of Object.entries(files)) {
		await writeFile(join(path, file), text);
	}
	return path;
}

type RootContext = Parameters<Parameters<TestServer["host"]["root"]>[0]>[0];

export async function asOwner<T>(
	server: TestServer,
	fn: (ctx: RootContext) => Promise<T>,
): Promise<T> {
	return server.host.root(fn, withAbortSignal(AbortSignal.timeout(15_000), context), {
		principal: await owner(server, context),
	});
}

export async function openConversation(
	server: TestServer,
	provider: IdOf<typeof ModelProvider>,
	model = "faux-1",
): Promise<SessionId> {
	const by = await owner(server, context);
	return asOwner(server, async (ctx) => {
		const things = await ctx.get(Things, {});
		const workspace = await things.pi({}, ctx);
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: "Worker test",
				by: { kind: "person", person: by.person },
				input: { model: { provider, model: ids.model(model), thinking: "off" } },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	});
}

function feed(ctx: RootContext, session: SessionId) {
	return ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
}

export async function send(server: TestServer, session: SessionId): Promise<void> {
	await asOwner(server, async (ctx) => {
		const sendTo = withTicks(await feed(ctx, session), "send");
		assert.ok(sendTo);
		await sendTo.submit({ parts: ["Go."], whenBusy: "steer", requestId: uuidv7() }, ctx);
	});
}

export type Transcript = {
	entries: { kind: string; message: unknown }[];
	live: Record<string, unknown> | undefined;
};

function readTranscript(value: unknown): Transcript | undefined {
	if (!isRecord(value) || !Array.isArray(value["entries"])) {
		return;
	}
	const entries = value["entries"].map((entry: unknown) => {
		assert.ok(isRecord(entry) && typeof entry["kind"] === "string");
		const model = entry["model"];
		const message: unknown = Array.isArray(model) ? model[0] : undefined;
		return { kind: entry["kind"], message };
	});
	const docs = value["docs"];
	const live = isRecord(docs) ? docs["pi.live"] : undefined;
	return { entries, live: isRecord(live) ? live : undefined };
}

export async function transcript(
	server: TestServer,
	session: SessionId,
	done: (view: Transcript) => boolean,
): Promise<Transcript> {
	return asOwner(server, async (ctx) => {
		const read = withTicks(await feed(ctx, session), "read");
		assert.ok(read);
		const view = await until(
			read.view,
			(value) => {
				const parsed = readTranscript(value);
				return parsed !== undefined && done(parsed);
			},
			within("the conversation", ctx),
		);
		const parsed = readTranscript(view);
		assert.ok(parsed);
		return parsed;
	});
}

export function entryText({ message }: Transcript["entries"][number]): string {
	const content = isRecord(message) ? message["content"] : undefined;
	if (typeof content === "string") {
		return content;
	}
	return Array.isArray(content)
		? content
				.map((part: unknown) =>
					isRecord(part) && part["type"] === "text" && typeof part["text"] === "string"
						? part["text"]
						: "",
				)
				.join("")
		: "";
}

export function finished(
	server: TestServer,
	session: SessionId,
	text = "Done.",
): Promise<Transcript> {
	return transcript(server, session, (view) =>
		view.entries.some((entry) => entry.kind === "pi.assistant" && entryText(entry) === text),
	);
}
