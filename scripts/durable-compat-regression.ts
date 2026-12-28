import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { build } from "esbuild";
import {
	createAnthropicImageGuardHook,
	createBacktickGuardHook,
	createCalculatorTool,
	createFastModePayloadHook,
	createFitchKitDurableExtension,
	createGeminiCacheTelemetryHooks,
	createLocalDateSection,
	createTmuxGuardBashPrepare,
	createTmuxGuardBeforeToolHook,
	createTmuxGuardToolWrap,
	type DurableEnv,
	type DurableToolApi,
	type GeminiCacheSample,
	type PayloadHook,
} from "../durable/index.ts";
import { collectImages, MAX_REQUEST_BYTES, payloadBytes } from "../extensions/anthropic-images.ts";
import { MAX_EXPRESSION_LENGTH } from "../extensions/calculator-eval.ts";
import { formatLocalDateMetadata } from "../extensions/local-date-metadata.ts";

await test("Durable bundles as standalone neutral ESM with no Pi, host, or Node runtime", async () => {
	const result = await build({
		absWorkingDir: join(import.meta.dirname, ".."),
		entryPoints: ["durable/index.ts"],
		tsconfig: "tsconfig.json",
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		metafile: true,
		write: false,
	});
	const inputs = Object.keys(result.metafile.inputs);
	assert.ok(inputs.includes("extensions/backtick-guard-inspect.ts"));
	assert.ok(!inputs.includes("extensions/backtick-guard.ts"));
	assert.ok(!inputs.includes("extensions/host.ts"));
	for (const input of inputs.filter((path) => path.includes("node_modules/"))) {
		assert.match(input, /node_modules\/(?:decimal\.js|expr-eval-fork|unbash)\//);
	}
	assert.equal(result.outputFiles.length, 1);
	assert.deepEqual(
		Object.values(result.metafile.outputs).flatMap(({ imports }) => imports),
		[],
	);
	assert.equal(result.outputFiles[0]?.text.match(/\bBuffer\b|["']node:|@earendil-works\//), null);
});

await test("only the deferred calculator and both shell guards are enabled by default", () => {
	const defaults = createFitchKitDurableExtension();
	assert.equal(defaults.name, "fitch-kit");
	assert.deepEqual(
		defaults.tools?.map(({ name }) => name),
		["calculator"],
	);
	assert.equal(defaults.tools[0]?.deferred, true);
	assert.deepEqual(
		defaults.hooks?.map(({ task }) => task),
		["pi.tool", "pi.tool"],
	);
	assert.deepEqual(
		defaults.wraps?.map(({ kind, tool }) => [kind, tool]),
		[
			["tool", "bash"],
			["tool", "background_command"],
		],
	);
	assert.ok(!("sections" in defaults));
	assert.deepEqual(
		createFitchKitDurableExtension({
			name: "empty",
			calculator: false,
			backtickGuard: false,
			tmuxGuard: false,
			fastMode: {},
		}),
		{ name: "empty" },
	);
	const enabled = createFitchKitDurableExtension({
		calculator: { deferred: false, callers: ["tools"] },
		backtickGuard: false,
		tmuxGuard: false,
		fastMode: { googleTier: "flex" },
		anthropicImageGuard: true,
		localDate: { getDate: () => "2026-12-27" },
		geminiCacheTelemetry: { onSample: () => {} },
	});
	assert.deepEqual(
		enabled.hooks?.map(({ task }) => task),
		["pi.generation", "pi.generation", "pi.generation"],
	);
	assert.ok(!("wraps" in enabled));
	assert.equal(enabled.sections?.[0]?.key, "fitch_kit_local_date");
	assert.equal(enabled.tools?.[0]?.deferred, undefined);
	assert.deepEqual(enabled.tools?.[0]?.callers, ["tools"]);
});

await test("calculator has safe replay, bounded JSON schema, exact decimals, and structured results", async () => {
	const calculator = createCalculatorTool();
	assert.equal(calculator.replay, "safe");
	assert.deepEqual(calculator.parameters, {
		type: "object",
		properties: { expression: { type: "string", minLength: 1, maxLength: MAX_EXPRESSION_LENGTH } },
		required: ["expression"],
		additionalProperties: false,
	});
	assert.partialDeepStrictEqual(calculator.structuredOutputSchema, {
		required: ["expression", "value"],
	});
	for (const [expression, value] of [
		["0.1 + 0.2", "0.3"],
		["[2^8, mean([1,2])]", ["256", "1.5"]],
	] as const) {
		const expected = { expression, value };
		assert.deepEqual(await calculator.execute({ expression }), {
			output: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
			structuredOutput: expected,
			details: expected,
		});
	}
});

await test("calculator rejects invalid arguments with a single matching diagnostic", async () => {
	const calculator = createCalculatorTool();
	for (const args of [
		null,
		{},
		{ expression: 1 },
		{ expression: "1", extra: true },
		{ expression: " " },
		{ expression: "1/0" },
		{ expression: "1".repeat(MAX_EXPRESSION_LENGTH + 1) },
	]) {
		const result = await calculator.execute(args);
		assert.ok("isError" in result && result.isError);
		const message = result.output[0]?.text;
		assert.ok(message !== undefined && message !== "");
		assert.deepEqual(result.diagnostics, [
			{ severity: "error", code: "invalid_expression", message },
		]);
	}
});

const bash = (command: string) => ({ name: "bash", arguments: { command } });
await test("beforeTool blocks direct and inline kills pre-intent and leaves remote reads to the wrapper", async () => {
	const { beforeTool } = createTmuxGuardBeforeToolHook().handlers;
	for (const command of [
		"tmux kill-server",
		"sh -c 'tmux kill-session -a'",
		"python -c 'import os; os.system(\"tmux kill-server\")'",
	]) {
		const decision = await beforeTool(bash(command));
		assert.ok(decision);
		assert.deepEqual(Object.keys(decision), ["block"]);
		assert.match(decision.block, /tmux/);
	}
	for (const command of [
		"tmux -L isolated kill-server",
		"bash remote.sh",
		"cat <<'END'\ntmux kill-server\nEND",
	]) {
		assert.equal(await beforeTool(bash(command)), undefined);
	}
	assert.equal(
		await beforeTool({ name: "read", arguments: { command: "tmux kill-server" } }),
		undefined,
	);
});

await test("backticks are inspected only in executable bash syntax", async () => {
	const { beforeTool } = createBacktickGuardHook().handlers;
	assert.match((await beforeTool(bash("echo `date`")))?.block ?? "", /backtick/);
	assert.equal(await beforeTool(bash("cat <<'END'\n`date`\nEND")), undefined);
	assert.equal(await beforeTool(bash("echo $(date)")), undefined);
	assert.equal(await beforeTool({ name: "bash", arguments: null }), undefined);
	assert.equal(
		await beforeTool({ name: "read", arguments: { command: "echo `date`" } }),
		undefined,
	);
});

await test("both beforeTool guards inspect only background launches", async () => {
	for (const [hook, command, reason] of [
		[createBacktickGuardHook(), "echo `date`", /backtick/],
		[createTmuxGuardBeforeToolHook(), "tmux kill-server", /tmux/],
	] as const) {
		const { beforeTool } = hook.handlers;
		const name = "background_command";
		for (const args of [{ command }, { action: "start", command }]) {
			assert.match((await beforeTool({ name, arguments: args }))?.block ?? "", reason);
		}
		for (const action of ["status", "cancel"]) {
			assert.equal(await beforeTool({ name, arguments: { action, command } }), undefined);
		}
	}
});

const context = { request: 1 };
type ToolApi = DurableToolApi<typeof context>;
function remote(mode: "ok" | "large" | "error" | "throw" = "ok") {
	const opened: string[] = [];
	const closed: string[] = [];
	const reads: number[] = [];
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const missing = { ok: false as const, error: new Error("not found") };
	const env: DurableEnv<typeof context> = {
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
			return path === "/workspace/sub/remote.sh" ||
				path === "/home/remote/nuke.sh" ||
				path === "/home/remote/scripts/nuke.sh"
				? ok({ kind: "file", size: mode === "large" ? 256 * 1024 + 1 : 16 })
				: missing;
		},
		async openBinaryReader(path, options, ctx) {
			assert.equal(ctx, context);
			assert.equal(options, undefined);
			opened.push(path);
			return ok({
				async read(offset: number, length: number, readContext: typeof context) {
					assert.equal(readContext, context);
					assert.equal(offset, 0);
					reads.push(length);
					if (mode === "throw") {
						throw new Error("transport lost");
					}
					return mode === "error" ? missing : ok(new TextEncoder().encode("tmux kill-server"));
				},
				async close(closeContext: typeof context) {
					assert.equal(closeContext, context);
					closed.push(path);
				},
			});
		},
	};
	return { env, opened, closed, reads };
}

function bashBase() {
	const executed: string[] = [];
	const park = { kind: "sleep" as const, until: 100 };
	const base = {
		name: "bash",
		parameters: {},
		replay: "unsafe" as const,
		cancel: async () => {},
		async execute(args: { command: string }, _api: ToolApi, ctx: typeof context) {
			assert.equal(ctx, context);
			executed.push(args.command);
			return park;
		},
	};
	return { executed, park, base };
}

await test("the bash wrapper preserves cancellation, replay, schema, and park identity", async () => {
	const { base, park, executed } = bashBase();
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	assert.equal(wrapped.cancel, base.cancel);
	assert.equal(wrapped.replay, base.replay);
	assert.equal(wrapped.parameters, base.parameters);
	assert.equal(await wrapped.execute({ command: "echo ok" }, { env: undefined }, context), park);
	assert.deepEqual(executed, ["echo ok"]);
});

await test("bash rechecks changed arguments and reads only the execution host's bounded script", async () => {
	const { base, executed } = bashBase();
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	const host = remote();
	for (const command of ["cd sub && bash remote.sh", "echo `date`", "tmux kill-server"]) {
		const result = await wrapped.execute({ command }, host, context);
		assert.ok("isError" in result && result.isError);
		assert.deepEqual(result.diagnostics, [
			{ severity: "error", code: "blocked", message: result.output[0]?.text },
		]);
	}
	assert.deepEqual(host.reads, [256 * 1024]);
	assert.deepEqual(host.opened, ["/workspace/sub/remote.sh"]);
	assert.deepEqual(host.closed, host.opened);
	assert.deepEqual(executed, []);
});

await test("bash inspects home-relative scripts and cd on the execution host", async () => {
	const { base, executed } = bashBase();
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	for (const command of ["bash ~/nuke.sh", "cd ~ && bash nuke.sh", "cd && bash nuke.sh"]) {
		const host = remote();
		const result = await wrapped.execute({ command }, host, context);
		assert.ok("isError" in result && result.isError, command);
		assert.match(result.output[0]?.text ?? "", /tmux/);
		assert.deepEqual(host.opened, ["/home/remote/nuke.sh"]);
		assert.deepEqual(host.closed, host.opened);
	}
	assert.deepEqual(executed, []);
});

await test("background launches inspect scripts in the host cwd override and leave job controls untouched", async () => {
	const host = remote();
	const args = { command: "bash ./remote.sh", cwd: "sub" };
	type BackgroundArgs = typeof args & { action?: string };
	const executed: BackgroundArgs[] = [];
	const wrapped = createTmuxGuardToolWrap(true, "background_command").wrap({
		async execute(input: BackgroundArgs, api: ToolApi, ctx: typeof context) {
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
		assert.match(result.output[0]?.text ?? "", /tmux/);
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

await test("remote script size, read errors, and reader lifetime follow Durable's env contract", async () => {
	const { base, park } = bashBase();
	const wrapped = createTmuxGuardToolWrap().wrap(base);
	for (const mode of ["large", "error", "throw"] as const) {
		const host = remote(mode);
		const result = wrapped.execute({ command: "bash sub/remote.sh" }, host, context);
		if (mode === "throw") {
			await assert.rejects(result, /transport lost/);
		} else {
			assert.equal(await result, park);
		}
		assert.equal(host.opened.length, mode === "large" ? 0 : 1);
		assert.deepEqual(host.closed, host.opened);
	}
});

await test("bash prepare inspects the prefixed or rewritten command in its final cwd", async () => {
	const host = remote();
	const execution = { command: "echo ok", cwd: host.env.cwd, env: {}, inheritEnv: true };
	const prepare = createTmuxGuardBashPrepare((next, _api: ToolApi, ctx: typeof context) => {
		assert.equal(ctx, context);
		next.cwd = "sub";
		next.command = "bash remote.sh";
	});
	await assert.rejects(async () => prepare(execution, host, context), /tmux/);
	assert.deepEqual(host.closed, ["/workspace/sub/remote.sh"]);
	const check = createTmuxGuardBashPrepare();
	await assert.rejects(
		async () => check({ ...execution, command: "echo `date`\necho ok" }, host, context),
		/backtick/,
	);
});

await test("disabling the backtick guard also disables its defensive wrapper check", async () => {
	const wrap = createFitchKitDurableExtension({ backtickGuard: false }).wraps?.[0];
	assert.ok(wrap);
	const { base, park } = bashBase();
	assert.equal(await wrap.wrap(base).execute({ command: "echo `date`" }, remote(), context), park);
});

const api = { conversationId: 7, taskId: 19 };
const gpt = {
	provider: "openai",
	api: "openai-responses",
	id: "gpt-6.2-astra",
	baseUrl: "https://api.openai.com/v1",
};
const grok = { provider: "xai", api: "openai-completions", id: "grok-4" };
const gemini = { provider: "google", api: "google-generative-ai", id: "gemini-4-neon" };
const claude = { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet" };
const opus = { ...claude, id: "claude-opus-5-5" };
const beta = "fast-mode-2026-02-01";

await test("Durable Anthropic Fast preserves pi-ai betas on the wire and respects tombstones", async () => {
	const provider = getApiProvider("anthropic-messages");
	assert.ok(provider);
	const extension = createFitchKitDurableExtension({ fastMode: { anthropicFast: true } });
	const hook = extension.hooks?.find(({ task }) => task === "pi.generation");
	assert.ok(hook && "beforeProviderRequest" in hook.handlers);
	const { beforeProviderRequest } = hook.handlers;
	const originalFetch = globalThis.fetch;
	const requests: Request[] = [];
	try {
		globalThis.fetch = async (input, init) => {
			requests.push(new Request(input, init));
			return new Response(
				'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
					'event: message_stop\ndata: {"type":"message_stop"}\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		};
		for (const configured of [undefined, "existing-beta-1", null]) {
			const model = {
				...getBuiltinModel("anthropic", "claude-opus-5-5"),
				baseUrl: "https://example.invalid",
			};
			if (configured !== undefined) {
				// The runtime honors null tombstones even though Model.headers types values as strings.
				Object.assign(model, { headers: { "anthropic-beta": configured } });
			}
			const message = await provider
				.streamSimple(
					model,
					normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }),
					{
						apiKey: "sk-ant-oat01-test",
						maxRetries: 0,
						onPayload: async (payload, requestModel) =>
							(await beforeProviderRequest({ model: requestModel, payload }, api))?.payload,
					},
				)
				.result();
			assert.equal(message.errorMessage, undefined);
			assert.equal(requests.length, 1);
			const request = requests.pop();
			assert.ok(request);
			const betas =
				request.headers
					.get("anthropic-beta")
					?.split(",")
					.map((value) => value.trim()) ?? [];
			const body: unknown = await request.json();
			assert.ok(typeof body === "object" && body !== null && !("betas" in body));
			if (configured === null) {
				assert.ok(!betas.includes(beta));
				assert.ok(!("speed" in body));
			} else {
				assert.ok("speed" in body && body.speed === "fast");
				assert.ok(betas.includes(beta));
				if (configured === undefined) {
					assert.ok(betas.includes("claude-code-20250219"));
					assert.ok(betas.includes("oauth-2025-04-20"));
				} else {
					assert.ok(betas.includes(configured));
				}
			}
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

await test("Anthropic Fast merges SDK betas atomically and resolves each request independently", async () => {
	let enabled = true;
	const { beforeProviderRequest } = createFastModePayloadHook(() => ({
		anthropicFast: enabled,
	})).handlers;
	const payload = Object.freeze({
		speed: "standard",
		betas: Object.freeze(["first", "second", "first"]),
	});
	for (const model of [
		opus,
		{ ...opus, id: "claude-opus-4-8", provider: "cloudflare-ai-gateway" },
	]) {
		assert.deepEqual(await beforeProviderRequest({ model, payload }, api), {
			payload: { speed: "fast", betas: ["first", "second", beta] },
		});
		assert.deepEqual(await beforeProviderRequest({ model, payload: { speed: "fast" } }, api), {
			payload: { speed: "fast", betas: [beta] },
		});
		for (const invalidOrUnchanged of [{ speed: "fast", betas: [beta] }, null, [], "invalid"]) {
			assert.equal(
				await beforeProviderRequest({ model, payload: invalidOrUnchanged }, api),
				undefined,
			);
		}
	}
	enabled = false;
	assert.equal(await beforeProviderRequest({ model: opus, payload }, api), undefined);
});

await test("Anthropic Fast skips ineligible models and case-insensitive beta tombstones", async () => {
	const hook = createFastModePayloadHook({ anthropicFast: true }).handlers;
	for (const model of [
		claude,
		gpt,
		{ ...opus, headers: { "Anthropic-Beta": null } },
		{ ...opus, provider: "github-copilot" },
		{ ...opus, api: "openai-responses" },
		{ ...opus, id: "claude-opus-4-7" },
	]) {
		assert.equal(await hook.beforeProviderRequest({ model, payload: {} }, api), undefined);
	}
});

await test("pricing is explicit, provider-specific, and idempotent", async () => {
	const { beforeProviderRequest } = createFastModePayloadHook({
		openaiTier: "priority",
		googleTier: "flex",
	}).handlers;
	const payload = Object.freeze({ config: { temperature: 0.5 } });
	assert.deepEqual(await beforeProviderRequest({ model: gpt, payload }, api), {
		payload: { ...payload, service_tier: "priority" },
	});
	assert.deepEqual(await beforeProviderRequest({ model: gemini, payload }, api), {
		payload: { config: { temperature: 0.5, serviceTier: "flex" } },
	});
	assert.deepEqual(
		await beforeProviderRequest({ model: { ...gemini, api: "google-interactions" }, payload }, api),
		{ payload: { ...payload, service_tier: "flex" } },
	);
	for (const model of [claude, grok, { ...gpt, api: "anthropic-messages" }]) {
		assert.equal(await beforeProviderRequest({ model, payload }, api), undefined);
	}
	assert.equal(
		await beforeProviderRequest({ model: gpt, payload: { service_tier: "priority" } }, api),
		undefined,
	);
	assert.equal(
		await beforeProviderRequest(
			{ model: gemini, payload: { config: { serviceTier: "flex" } } },
			api,
		),
		undefined,
	);
	assert.deepEqual(payload, { config: { temperature: 0.5 } });
	const xai = createFastModePayloadHook({ xaiTier: "priority" }).handlers;
	assert.deepEqual(await xai.beforeProviderRequest({ model: grok, payload: {} }, api), {
		payload: { service_tier: "priority" },
	});
	assert.equal(await xai.beforeProviderRequest({ model: gpt, payload: {} }, api), undefined);
});

await test("tier resolution is per conversation and still enforces native Ultrafast routes", async () => {
	const { beforeProviderRequest } = createFastModePayloadHook(({ conversationId, model }) =>
		conversationId === "7" && model?.id === gpt.id ? { openaiTier: "ultrafast" } : undefined,
	).handlers;
	const payload = { model: gpt.id };
	assert.deepEqual(await beforeProviderRequest({ model: gpt, payload }, api), {
		payload: { ...payload, service_tier: "ultrafast" },
	});
	assert.equal(
		await beforeProviderRequest({ model: gpt, payload }, { ...api, conversationId: 8 }),
		undefined,
	);
	assert.equal(
		await beforeProviderRequest(
			{ model: { ...gpt, baseUrl: "https://example.org" }, payload },
			api,
		),
		undefined,
	);
	assert.equal(
		await beforeProviderRequest({ model: gpt, payload: { model: "other" } }, api),
		undefined,
	);
});

const image = (data: string, media_type = "image/png") => ({
	type: "image",
	source: { type: "base64", data, media_type },
});
function oversized(...blocks: object[]) {
	return {
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "x".repeat(MAX_REQUEST_BYTES - 2000) }, ...blocks],
			},
		],
	};
}
async function fitted(hook: PayloadHook, payload: object): Promise<object> {
	const changed = await hook.handlers.beforeProviderRequest({ model: claude, payload }, api);
	assert.ok(typeof changed?.payload === "object" && changed.payload !== null);
	assert.notEqual(changed.payload, payload);
	assert.ok(payloadBytes(changed.payload) <= MAX_REQUEST_BYTES);
	return changed.payload;
}

await test("image processing is Claude-only and bypassed for small or irreducible bodies", async () => {
	let attempts = 0;
	const { beforeProviderRequest } = createAnthropicImageGuardHook({
		fitImage: async (part) => {
			attempts++;
			return part;
		},
	}).handlers;
	const payload = oversized(image("A".repeat(3000)));
	for (const model of [gpt, { ...claude, id: "other" }, { ...claude, api: "other" }]) {
		assert.equal(await beforeProviderRequest({ model, payload }, api), undefined);
	}
	for (const body of [
		{ messages: [{ content: [image("AAAA")] }] },
		oversized({ type: "text", text: "x".repeat(3000) }, image("A".repeat(3000))),
	]) {
		assert.equal(await beforeProviderRequest({ model: claude, payload: body }, api), undefined);
	}
	assert.equal(attempts, 0);
});

await test("oversized nested captures are fitted through a host processor without editing history", async () => {
	const payload = oversized({ type: "tool_result", content: [image("A".repeat(3000))] });
	const calls: number[] = [];
	const copy = await fitted(
		createAnthropicImageGuardHook({
			processor: {
				async prepare(bytes, mimeType, limits) {
					calls.push(bytes.byteLength);
					assert.ok(limits.maxBytes < 3000 && limits.maxBytes > 0);
					return { data: "AAAA", mimeType };
				},
			},
		}),
		payload,
	);
	assert.deepEqual(calls, [2250]);
	assert.equal(collectImages(copy)[0]?.image.source.data, "AAAA");
	assert.equal(collectImages(payload)[0]?.image.source.data.length, 3000);
});

await test("processor failures are omitted before healthy earlier captures; no processor drops oldest", async () => {
	const older = "A".repeat(1200);
	const newer = "B".repeat(1200);
	const payload = oversized(image(older), image(newer));
	const guarded = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part) => {
				if (part.data === newer) {
					throw new Error("decoder failure");
				}
				return part;
			},
		}),
		payload,
	);
	assert.deepEqual(
		collectImages(guarded).map(({ image: block }) => block.source.data),
		[older],
	);
	const fallback = await fitted(createAnthropicImageGuardHook(), payload);
	assert.deepEqual(
		collectImages(fallback).map(({ image: block }) => block.source.data),
		[newer],
	);
	assert.equal(collectImages(payload).length, 2);
});

await test("dropping a failed capture stops processing once the remaining images fit", async () => {
	const healthy = "A".repeat(1200);
	const payload = oversized(image("!".repeat(1200)), image(healthy));
	let calls = 0;
	const copy = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part) => {
				calls++;
				if (part.data.startsWith("!")) {
					throw new Error("decode failed");
				}
				return { ...part, data: "AAAA" };
			},
		}),
		payload,
	);
	assert.equal(calls, 1);
	assert.equal(collectImages(copy)[0]?.image.source.data, healthy);
});

await test("the remaining image budget grows after an earlier failed capture is dropped", async () => {
	const budgets: number[] = [];
	const copy = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part, budget) => {
				budgets.push(budget);
				if (part.data.startsWith("!")) {
					throw new Error("decode failed");
				}
				return { ...part, data: "AAAA" };
			},
		}),
		oversized(image("!".repeat(2400)), image("A".repeat(2400))),
	);
	const [first, second] = budgets;
	assert.ok(first !== undefined && second !== undefined && second > first);
	assert.equal(collectImages(copy).length, 1);
});

await test("an optional omission note cannot put a recoverable request over the byte ceiling", async () => {
	const text = { type: "text", text: "" };
	const payload = { messages: [{ role: "user", content: [text] }] };
	text.text = "x".repeat(MAX_REQUEST_BYTES - payloadBytes(payload));
	const copy = await fitted(createAnthropicImageGuardHook(), {
		messages: [{ role: "user", content: [text, image("A".repeat(1200))] }],
	});
	assert.equal(payloadBytes(copy), MAX_REQUEST_BYTES);
	assert.equal(collectImages(copy).length, 0);
});

await test("empty images can be removed without growing the request or passing a nonfinite budget", async () => {
	const budgets: number[] = [];
	const payload = oversized(...Array.from({ length: 32 }, () => image("", "")));
	const copy = await fitted(
		createAnthropicImageGuardHook({
			fitImage: async (part, budget) => {
				budgets.push(budget);
				return part;
			},
		}),
		payload,
	);
	assert.ok(budgets.length > 0 && budgets.every(Number.isFinite));
	assert.equal(collectImages(copy).length, 32 - budgets.length);
});

await test("an untagged date section renders only host-committed, conversation-specific dates", async () => {
	const dates = new Map([[api.conversationId, "2026-12-27"]]);
	const section = createLocalDateSection({
		getDate: async (input, ctx) => {
			assert.equal(ctx, context);
			return dates.get(input.conversationId);
		},
	});
	assert.equal(section.tag, false);
	assert.equal(await section.render(api, context), formatLocalDateMetadata("2026-12-27"));
	assert.equal(await section.render({ conversationId: 8 }, context), undefined);
	dates.set(api.conversationId, "2026-12-28");
	assert.equal(await section.render(api, context), formatLocalDateMetadata("2026-12-28"));
});

await test("Gemini telemetry stays content-free across interleaved conversations", async () => {
	const samples: GeminiCacheSample[] = [];
	const { beforeProviderRequest, afterResponse } = createGeminiCacheTelemetryHooks({
		onSample: async (sample) => {
			samples.push(sample);
		},
	}).handlers;
	const other = { conversationId: 8, taskId: 21 };
	const usage = { input: 4, output: 2, cacheRead: 2, cacheWrite: 1, totalTokens: 9 };
	const response = {
		model: gemini.id,
		provider: gemini.provider,
		api: gemini.api,
		content: "secret",
		usage: { ...usage, extra: "secret" },
	};
	for (const target of [api, other]) {
		await beforeProviderRequest({ model: gemini, payload: "secret" }, target);
	}
	for (const target of [other, api]) {
		await afterResponse(response, target);
	}
	await beforeProviderRequest({ model: { ...gemini, id: "other" }, payload: {} }, api);
	await afterResponse({ ...response, api: "anthropic-messages" }, api);
	const meta = { model: gemini.id, api: gemini.api, provider: gemini.provider };
	assert.deepEqual(samples, [
		{ ...meta, ...api, phase: "request" },
		{ ...meta, ...other, phase: "request" },
		{ ...meta, ...other, phase: "response", usage },
		{ ...meta, ...api, phase: "response", usage },
	]);
});
