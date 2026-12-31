import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createBacktickGuardHook,
	createFitchKitDurableExtension,
	createTmuxGuardBashPrepare,
	createTmuxGuardBeforeToolHook,
	createTmuxGuardToolWrap,
	type DurableEnv,
	type DurableToolApi,
} from "../durable/index.ts";

type TestContext = { readonly request: number };
type ToolApi = DurableToolApi<TestContext>;
type RemoteMode =
	| "ok"
	| "large"
	| "error"
	| "throw"
	| "symlink"
	| "symlink-large"
	| "close-after-ok"
	| "close-after-throw";

const bashCall = (command: string) => ({ name: "bash", arguments: { command } });

function createRemoteHost(context: TestContext, mode: RemoteMode = "ok") {
	const opened: string[] = [];
	const closed: string[] = [];
	const reads: number[] = [];
	const readError = new Error("transport lost");
	const closeError = new Error("close failed");
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const missing = { ok: false as const, error: new Error("not found") };
	const env: DurableEnv<TestContext> = {
		cwd: "/workspace",
		async absolutePath(path, ctx) {
			assert.equal(ctx, context);
			return ok(path.replace(/^~(?=\/|$)/, "/home/remote"));
		},
		async joinPath(parts, ctx) {
			assert.equal(ctx, context);
			return ok(parts.join("/"));
		},
		async fileInfo(path, ctx) {
			assert.equal(ctx, context);
			if (path === "/workspace/sub" || path === "/home/remote") {
				return ok({ kind: "directory", size: 0 });
			}
			if (
				path === "/workspace/sub/remote.sh" ||
				path === "/home/remote/nuke.sh" ||
				path === "/home/remote/scripts/nuke.sh"
			) {
				if (mode === "symlink" || mode === "symlink-large") {
					return ok({
						kind: "symlink",
						size: mode === "symlink" ? 256 * 1024 + 1 : 16,
					});
				}
				return ok({ kind: "file", size: mode === "large" ? 256 * 1024 + 1 : 16 });
			}
			return missing;
		},
		async openBinaryReader(path, options, ctx) {
			assert.equal(ctx, context);
			assert.equal(options, undefined);
			opened.push(path);
			return ok({
				async read(offset: number, length: number, readContext: TestContext) {
					assert.equal(readContext, context);
					assert.equal(offset, 0);
					reads.push(length);
					if (mode === "throw" || mode === "close-after-throw") {
						throw readError;
					}
					if (mode === "error") {
						return missing;
					}
					return mode === "symlink-large"
						? ok(new Uint8Array(length))
						: ok(new TextEncoder().encode("tmux kill-server"));
				},
				async close(closeContext: TestContext) {
					assert.equal(closeContext, context);
					closed.push(path);
					if (mode === "close-after-ok" || mode === "close-after-throw") {
						throw closeError;
					}
				},
			});
		},
	};
	return { env, opened, closed, reads, readError, closeError };
}

function createBashBase(context: TestContext) {
	const executed: string[] = [];
	const park = { kind: "sleep" as const, until: 100 };
	const base = {
		name: "bash",
		parameters: {},
		replay: "unsafe" as const,
		cancel: async () => {},
		async execute(args: { command: string }, _api: ToolApi, ctx: TestContext) {
			assert.equal(ctx, context);
			executed.push(args.command);
			return park;
		},
	};
	return { executed, park, base };
}

await test("beforeTool guards inspect bash and background_command launches pre-intent", async () => {
	const [search] =
		createFitchKitDurableExtension({ backtickGuard: false, tmuxGuard: false }).hooks ?? [];
	assert.equal(search?.task, "pi.tool");
	const cases = [
		{
			hook: createTmuxGuardBeforeToolHook(),
			reason: /tmux/,
			blocked: [
				"tmux kill-server",
				"sh -c 'tmux kill-session -a'",
				"python -c 'import os; os.system(\"tmux kill-server\")'",
			],
			allowed: [
				"tmux -L isolated kill-server",
				"bash remote.sh",
				"cat <<'END'\ntmux kill-server\nEND",
			],
			otherTool: "read",
		},
		{
			hook: createBacktickGuardHook(),
			reason: /backtick/,
			blocked: ["echo `date`"],
			allowed: ["cat <<'END'\n`date`\nEND", "echo $(date)"],
			otherTool: "read",
		},
		{
			hook: search,
			reason: /Nothing ran.*native (?:grep|find) tool/,
			blocked: ["grep -r foo .", "find ."],
			allowed: ["grep foo file.ts", "find . -maxdepth 1"],
			otherTool: "find",
		},
	] as const;

	for (const { hook, reason, blocked, allowed, otherTool } of cases) {
		const { beforeTool } = hook.handlers;
		for (const command of blocked) {
			const decision = await beforeTool(bashCall(command));
			assert.ok(decision);
			assert.deepEqual(Object.keys(decision), ["block"]);
			assert.match(decision.block, reason);
		}
		for (const command of allowed) {
			assert.equal(await beforeTool(bashCall(command)), undefined);
		}
		const sample = blocked[0];
		assert.equal(await beforeTool({ name: "bash", arguments: null }), undefined);
		assert.equal(await beforeTool({ name: otherTool, arguments: { command: sample } }), undefined);
		for (const args of [{ command: sample }, { action: "start", command: sample }]) {
			assert.match(
				(await beforeTool({ name: "background_command", arguments: args }))?.block ?? "",
				reason,
			);
		}
		for (const action of ["status", "cancel"]) {
			assert.equal(
				await beforeTool({ name: "background_command", arguments: { action, command: sample } }),
				undefined,
			);
		}
	}
});

await test("bash wrapper preserves metadata and park identity, rechecks arguments, and honors backtick opt-out", async () => {
	const context: TestContext = { request: 1 };
	const { base, park, executed } = createBashBase(context);
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	assert.equal(wrapped.cancel, base.cancel);
	assert.equal(wrapped.replay, base.replay);
	assert.equal(wrapped.parameters, base.parameters);
	assert.equal(await wrapped.execute({ command: "echo ok" }, { env: undefined }, context), park);
	assert.deepEqual(executed, ["echo ok"]);

	executed.length = 0;
	const host = createRemoteHost(context);
	for (const command of ["cd sub && bash remote.sh", "echo `date`", "tmux kill-server"]) {
		const result = await wrapped.execute({ command }, host, context);
		assert.ok("isError" in result && result.isError);
		assert.deepEqual(result.output, []);
		assert.equal(result.diagnostics.length, 1);
		const [diagnostic] = result.diagnostics;
		assert.ok(diagnostic);
		assert.equal(diagnostic.severity, "error");
		assert.equal(diagnostic.code, "blocked");
		assert.ok(diagnostic.message !== "");
	}
	assert.deepEqual(host.reads, [256 * 1024 + 1]);
	assert.deepEqual(host.opened, ["/workspace/sub/remote.sh"]);
	assert.deepEqual(host.closed, host.opened);
	assert.deepEqual(executed, []);

	const wrapWithoutBackticks = createFitchKitDurableExtension({ backtickGuard: false }).wraps?.[0];
	assert.ok(wrapWithoutBackticks);
	assert.equal(
		await wrapWithoutBackticks.wrap(base).execute({ command: "echo `date`" }, host, context),
		park,
	);
});

await test("bash wrapper inspects home-relative scripts and cd on the execution host", async () => {
	const context: TestContext = { request: 2 };
	const { base, executed } = createBashBase(context);
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	for (const command of ["bash ~/nuke.sh", "cd ~ && bash nuke.sh", "cd && bash nuke.sh"]) {
		const host = createRemoteHost(context);
		const result = await wrapped.execute({ command }, host, context);
		assert.ok("isError" in result && result.isError, command);
		assert.match(result.diagnostics[0]?.message ?? "", /tmux/);
		assert.deepEqual(host.opened, ["/home/remote/nuke.sh"]);
		assert.deepEqual(host.closed, host.opened);
	}
	assert.deepEqual(executed, []);
});

await test("background wrapper inspects scripts in host cwd overrides and leaves job controls untouched", async () => {
	const context: TestContext = { request: 3 };
	const host = createRemoteHost(context);
	const args = { command: "bash ./remote.sh", cwd: "sub" };
	type BackgroundArgs = typeof args & { action?: string };
	const executed: BackgroundArgs[] = [];
	const wrapped = createTmuxGuardToolWrap(true, "background_command").wrap({
		async execute(input: BackgroundArgs, api: ToolApi, ctx: TestContext) {
			assert.equal(api, host);
			assert.equal(ctx, context);
			executed.push(input);
			return input;
		},
	});
	for (const input of [
		{ ...args, action: "start" },
		{ ...args, cwd: "/workspace/sub" },
		{ command: "bash nuke.sh", cwd: "~/scripts", action: "start" },
	]) {
		const result = await wrapped.execute(input, host, context);
		assert.ok("isError" in result && result.isError);
		assert.match(result.diagnostics[0]?.message ?? "", /tmux/);
	}
	assert.deepEqual(executed, []);
	for (const action of ["status", "cancel"]) {
		const input = { ...args, action };
		assert.equal(await wrapped.execute(input, host, context), input);
	}
	assert.equal(executed.length, 2);
	assert.deepEqual(host.opened, [
		"/workspace/sub/remote.sh",
		"/workspace/sub/remote.sh",
		"/home/remote/scripts/nuke.sh",
	]);
	assert.deepEqual(host.closed, host.opened);
});

await test("symlinked scripts use bounded reads rather than link metadata", async () => {
	const context: TestContext = { request: 4 };
	const { base, park, executed } = createBashBase(context);
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	const link = createRemoteHost(context, "symlink");
	const blocked = await wrapped.execute({ command: "bash sub/remote.sh" }, link, context);
	assert.ok("isError" in blocked && blocked.isError);
	assert.match(blocked.diagnostics[0]?.message ?? "", /tmux/);
	assert.deepEqual(link.reads, [256 * 1024 + 1]);
	assert.deepEqual(link.closed, link.opened);

	const large = createRemoteHost(context, "symlink-large");
	assert.equal(await wrapped.execute({ command: "bash sub/remote.sh" }, large, context), park);
	assert.deepEqual(large.opened, ["/workspace/sub/remote.sh"]);
	assert.deepEqual(large.reads, [256 * 1024 + 1]);
	assert.deepEqual(large.closed, large.opened);
	assert.deepEqual(executed, ["bash sub/remote.sh"]);
});

await test("Windows root-relative paths resolve through absolutePath instead of joinPath", async () => {
	const context: TestContext = { request: 5 };
	const absolute: string[] = [];
	const joined: string[][] = [];
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const env: DurableEnv<TestContext> = {
		cwd: "C:\\workspace",
		async absolutePath(path, ctx) {
			assert.equal(ctx, context);
			absolute.push(path);
			if (path === "~") {
				return ok("C:\\Users\\mitch");
			}
			return ok(path === "\\scripts" ? "C:\\scripts" : path);
		},
		async joinPath(parts, ctx) {
			assert.equal(ctx, context);
			joined.push(parts);
			return ok(parts.join("\\"));
		},
		async fileInfo(path, ctx) {
			assert.equal(ctx, context);
			return path === "C:\\scripts\\nuke.sh"
				? ok({ kind: "file", size: 16 })
				: { ok: false as const, error: new Error("not found") };
		},
		async openBinaryReader(path, options, ctx) {
			assert.equal(ctx, context);
			assert.equal(options, undefined);
			assert.equal(path, "C:\\scripts\\nuke.sh");
			return ok({
				async read(offset: number, _length: number, readContext: TestContext) {
					assert.equal(readContext, context);
					assert.equal(offset, 0);
					return ok(new TextEncoder().encode("tmux kill-server"));
				},
				async close(closeContext: TestContext) {
					assert.equal(closeContext, context);
				},
			});
		},
	};
	const executed: unknown[] = [];
	const wrapped = createTmuxGuardToolWrap(true, "background_command").wrap({
		async execute(
			input: { command: string; cwd?: string; action?: string },
			api: ToolApi,
			ctx: TestContext,
		) {
			assert.equal(api.env, env);
			assert.equal(ctx, context);
			executed.push(input);
			return input;
		},
	});
	const result = await wrapped.execute(
		{ command: "bash nuke.sh", cwd: "\\scripts", action: "start" },
		{ env },
		context,
	);
	assert.ok("isError" in result && result.isError);
	assert.match(result.diagnostics[0]?.message ?? "", /tmux/);
	assert.deepEqual(joined, []);
	assert.ok(absolute.includes("~"));
	assert.ok(absolute.includes("\\scripts"));
	assert.deepEqual(executed, []);
});

await test("remote script size, read errors, and reader close precedence follow Durable's env contract", async () => {
	const context: TestContext = { request: 6 };
	const { base, park } = createBashBase(context);
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	const cases: readonly { mode: RemoteMode; expectedOpens: number; rejects?: "read" | "close" }[] =
		[
			{ mode: "large", expectedOpens: 0 },
			{ mode: "error", expectedOpens: 1 },
			{ mode: "throw", expectedOpens: 1, rejects: "read" },
			{ mode: "close-after-ok", expectedOpens: 1, rejects: "close" },
			{ mode: "close-after-throw", expectedOpens: 1, rejects: "read" },
		];
	for (const { mode, expectedOpens, rejects } of cases) {
		const host = createRemoteHost(context, mode);
		const result = wrapped.execute({ command: "bash sub/remote.sh" }, host, context);
		if (rejects === undefined) {
			assert.equal(await result, park, mode);
		} else {
			const expected = rejects === "read" ? host.readError : host.closeError;
			await assert.rejects(result, (error) => error === expected, mode);
		}
		assert.equal(host.opened.length, expectedOpens, mode);
		assert.deepEqual(host.closed, host.opened, mode);
	}
});

await test("bash prepare inspects rewritten commands in final cwd and honors backtick opt-out", async () => {
	const context: TestContext = { request: 7 };
	const host = createRemoteHost(context);
	const execution = { command: "echo ok", cwd: host.env.cwd, env: {}, inheritEnv: true };
	const prepare = createTmuxGuardBashPrepare((next, _api: ToolApi, ctx: TestContext) => {
		assert.equal(ctx, context);
		next.cwd = "sub";
		next.command = "bash remote.sh";
	});
	await assert.rejects(async () => prepare(execution, host, context), /tmux/);
	assert.deepEqual(host.closed, ["/workspace/sub/remote.sh"]);

	await assert.rejects(
		async () =>
			createTmuxGuardBashPrepare()(
				{ ...execution, command: "echo `date`\necho ok" },
				host,
				context,
			),
		/backtick/,
	);
	await assert.doesNotReject(async () => {
		await createTmuxGuardBashPrepare(undefined, false)(
			{ ...execution, command: "echo `date`" },
			host,
			context,
		);
	});
});
