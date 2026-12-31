import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	until,
	uuidv7,
	withTicks,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { HarnessPlugins, HeldThings } from "@earendil-works/pi-roam/v1/worker/harness";
import { isRecord } from "../ask-question-arguments.ts";
import { FitchKitSettingsKind } from "../own.ts";
import { fitchKitPlugin } from "../plugin.ts";
import { Provider } from "./provider.ts";
import {
	asOwner,
	entryText,
	openConversation,
	seededSettings,
	send,
	stageKit,
	stageProbe,
	startHarness,
	startServer,
	transcript,
} from "./worker-support.ts";

const kit = await stageKit();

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

async function configuredKit(harness: TestHarness) {
	// The default kit already has generation hooks, so wait for the held settings to apply.
	await (await harness.harness(context)).ready(within("configured kit", context));
	const plugins = await harness.host.registry(HarnessPlugins, context);
	const extension = plugins.value.get(fitchKitPlugin.id("agent"))?.value;
	assert.ok(extension);
	return extension;
}

await it("applies the configured Google tier on the first held-provider request and stops after withdrawal", async () => {
	await using capture = await mkdtempDisposable(join(tmpdir(), "fitchkit-provider-"));
	await using cleanup = new AsyncDisposableStack();
	const modelPath = join(capture.path, "model.json");
	const probe = await stageProbe(cleanup, "test.fitch-kit-probe", {
		"provider.ts": await readFile(join(import.meta.dirname, "provider.ts"), "utf8"),
		"server.ts": `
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
			});
		`,
		"worker.ts": `
			import { writeFile } from "node:fs/promises";
			import { defineFacet } from "@earendil-works/pi-roam/v1";
			import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-roam/v1/worker";
			import { HarnessPlugins, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
			import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
			import { Provider } from "./provider.ts";
			export default defineFacet((_host, self) => {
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
					name: "test.fitch-kit-probe.model",
					hooks: [{
						task: "pi.generation",
						handlers: { async beforeProviderRequest({ model }) {
							if (model.id === "gemini-2.5-pro") await writeFile(${JSON.stringify(modelPath)}, JSON.stringify(model));
						} },
					}],
				}]);
			});
		`,
	});
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER, probe] });
	const seed = await seededSettings(server);
	const by = await owner(server, context);
	const provider = await asOwner(server, async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
		assert.ok(edit);
		await edit.configure({ googleTier: "flex" }, ctx);
		const { thing } = await makeThing(
			await ctx.get(Things, {}),
			Provider,
			{
				workspace: seed.workspace,
				name: "Offline",
				by: { kind: "person", person: by.person },
				input: {},
			},
			ctx,
		);
		return thing;
	});
	const session = await openConversation(server, provider, "gemini-2.5-pro");
	await send(server, session);
	const view = await transcript(server, session, (now) =>
		now.entries.some(({ kind }) => kind === "pi.assistant"),
	);
	const reply = view.entries.find(({ kind }) => kind === "pi.assistant");
	assert.ok(reply);
	assert.partialDeepStrictEqual(JSON.parse(entryText(reply)), { config: { serviceTier: "flex" } });
	const model: unknown = JSON.parse(await readFile(modelPath, "utf8"));
	assert.ok(isRecord(model));
	assert.equal(model["provider"], provider);
	assert.equal("underlyingProvider" in model, false);

	const local = await startHarness(cleanup, server, { plugins: [kit, TEST_MODEL_PROVIDER, probe] });
	await local.held(
		seed.thing,
		(held) => held.granted.has("read"),
		within("configured settings", context),
	);
	const holding = await local.host.registry(HeldThings, context);
	const heldProvider = () =>
		[...(holding.value?.things.values() ?? [])].flat().find((item) => item.thing === provider);
	await until(holding, () => heldProvider() !== undefined, within("held provider", context));
	const saved = heldProvider();
	assert.ok(saved);
	const handlers = generationHandlers(await configuredKit(local));
	const apply = async () => {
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
	assert.deepEqual(await apply(), { config: { serviceTier: "flex" } });

	// Once withdrawn this provider cannot be selected for a real request. Reuse the
	// captured model to check that a caller cannot get its old tier via a stale hold.
	const setAgentRole = (role: "none" | undefined) =>
		asOwner(server, async (ctx) => {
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
	assert.deepEqual(await apply(), { config: {} });
	await setAgentRole(undefined);
	await until(holding, () => heldProvider() !== undefined, within("provider restored", context));
	assert.deepEqual(await apply(), { config: { serviceTier: "flex" } });
});

await it("wires configured fast tiers and default-on image guard and Gemini telemetry", async (t) => {
	await using cleanup = new AsyncDisposableStack();
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const localHarness = await startHarness(cleanup, server, { plugins: [kit] });
	const settings = await seededSettings(server);
	await asOwner(server, async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, settings), "edit");
		assert.ok(edit);
		await edit.configure({
			openaiTier: "priority",
			googleTier: "standard",
			xaiFast: true,
			anthropicFast: true,
		});
	});
	await localHarness.held(
		settings.thing,
		(held) => held.granted.has("read"),
		within("configured provider settings", context),
	);
	const handlers = generationHandlers(await configuredKit(localHarness));
	const requestHandlers = handlers.flatMap((handler) =>
		handler.beforeProviderRequest === undefined ? [] : [handler.beforeProviderRequest],
	);
	const applyBefore = async (native: Record<string, unknown>, payload: unknown) => {
		const model = { ...native, provider: uuidv7(), underlyingProvider: native["provider"] };
		let current = payload;
		for (const handler of requestHandlers) {
			const changed = await handler({ model, payload: current }, { conversationId: 1, taskId: 2 });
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
	const log = t.mock.method(console, "info", (...args: unknown[]) => {
		samples.push(args);
	});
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
		log.mock.restore();
	}
	assert.equal(samples.length, 1);
	assert.equal(samples[0]?.[0], "Gemini cache");
});
