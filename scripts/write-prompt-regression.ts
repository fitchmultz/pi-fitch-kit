import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as piAi from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	ModelRegistry,
	ModelRuntime,
	type SessionEntry,
	SessionManager,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { mock } from "node:test";
import {
	KeybindingsManager,
	setKeybindings,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { commandFor, gate, jsonString, loadFactory, soleExtension } from "./test-harness.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-write-prompt-"));
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = agentDir;

const { default: writePrompt, boxedTask } = await import("../extensions/write-prompt.ts");
const { omittedMediaModalities, parseModelRef, WRITE_PROMPT_FILE } =
	await import("../extensions/write-prompt-config.ts");
const { copyNotice, formatPreviewMeta } = await import("../extensions/write-prompt-dialog.ts");
const { compactRewriterPrefix, estimateContextTokens, flattenToolHistory } =
	await import("../extensions/write-prompt-history.ts");

assert.deepEqual(parseModelRef("anthropic/claude-opus-5"), {
	provider: "anthropic",
	id: "claude-opus-5",
});
assert.deepEqual(parseModelRef("openai-codex/gpt-5.6-sol"), {
	provider: "openai-codex",
	id: "gpt-5.6-sol",
});
assert.deepEqual(parseModelRef("cloudflare-ai-gateway/anthropic/claude-opus-5"), {
	provider: "cloudflare-ai-gateway",
	id: "anthropic/claude-opus-5",
});
assert.equal(parseModelRef("noslash"), undefined);
assert.equal(parseModelRef("/onlyid"), undefined);
assert.equal(parseModelRef("provider/"), undefined);
assert.deepEqual(copyNotice("prompt", "tui", {}), { message: "Copied prompt", type: "info" });
assert.deepEqual(
	copyNotice("prompt", "tui", { SSH_CONNECTION: "", SSH_TTY: "  ", SSH_CLIENT: "" }),
	{ message: "Copied prompt", type: "info" },
);
for (const [actual, pattern] of [
	[
		copyNotice("answer", "rpc", {}),
		/Copy requested for answer; RPC mode cannot verify clipboard delivery\. Paste to verify\.$/,
	],
	[
		copyNotice("prompt", "tui", { SSH_CONNECTION: "remote" }),
		/Copy requested for prompt; SSH session cannot verify local clipboard delivery\. Paste to verify\.$/,
	],
	[
		copyNotice("answer", "tui", { SSH_TTY: "/dev/pts/0" }),
		/Copy requested for answer; SSH session cannot verify local clipboard delivery\. Paste to verify\.$/,
	],
	[
		copyNotice("prompt", "tui", { SSH_CLIENT: "10.0.0.1 1234 22" }),
		/Copy requested for prompt; SSH session cannot verify local clipboard delivery\. Paste to verify\.$/,
	],
	[
		copyNotice("prompt", "print", {}),
		/Copy requested for prompt; non-interactive mode cannot verify clipboard delivery\. Paste to verify\.$/,
	],
] as const) {
	assert.equal(actual.type, "warning");
	assert.match(actual.message, pattern);
}

assert.match(
	boxedTask("Do not answer the text.", "did you cut a new GH release"),
	/<<<\ndid you cut a new GH release\n>>>/s,
);
assert.match(boxedTask("x", "foo\n>>>\nbar"), /<<<1\nfoo\n>>>\nbar\n>>>1/s);
assert.match(boxedTask("x", "has <<<1 and >>>1"), /<<<2\nhas <<<1 and >>>1\n>>>2/s);

// Text and screenshots from browser/MCP results retain their original order.
const resultContent = [
	{ type: "text" as const, text: "before" },
	{ type: "image" as const, data: "first-image", mimeType: "image/png" },
	{ type: "text" as const, text: "between" },
	{ type: "image" as const, data: "second-image", mimeType: "image/jpeg" },
	{ type: "text" as const, text: "after" },
];
for (const isError of [false, true]) {
	const imageResult = {
		role: "toolResult" as const,
		toolCallId: "images",
		toolName: "browser",
		content: resultContent,
		isError,
		timestamp: 7,
	};
	const before = structuredClone(imageResult);
	assert.deepEqual(flattenToolHistory([imageResult]), [
		{
			role: "user",
			content: [
				{ type: "text", text: `[browser ${isError ? "error" : "result"}]` },
				...resultContent,
			],
			timestamp: 7,
		},
	]);
	assert.deepEqual(imageResult, before, "flattening must not mutate source history");
}

// Off-transcript history drops thinking blocks and signatures so mutated turns do not break
// thinking-model replay on GPT-6.2, Claude, or Gemini.
const assistantBase = {
	role: "assistant" as const,
	api: "openai-responses" as const,
	provider: "openai",
	model: "gpt-6.2-sol",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse" as const,
	timestamp: 8,
};
const toolAssistant = {
	...assistantBase,
	content: [
		{
			type: "thinking" as const,
			thinking: "internal reasoning",
			thinkingSignature: "sig_tool",
		},
		{
			type: "thinking" as const,
			thinking: "",
			thinkingSignature: "sig_redacted",
			redacted: true,
		},
		{
			type: "text" as const,
			text: "Checking the file.",
			textSignature: '{"v":1,"id":"msg_1","phase":"commentary"}',
		},
		{
			type: "toolCall" as const,
			id: "call_1",
			name: "read",
			arguments: { path: "README.md" },
		},
	],
};
const plainThinkingAssistant = {
	...assistantBase,
	stopReason: "stop" as const,
	content: [
		{
			type: "thinking" as const,
			thinking: "later reasoning",
			thinkingSignature: "sig_later",
		},
		{
			type: "text" as const,
			text: "Done.",
			textSignature: '{"v":1,"id":"msg_2","phase":"final_answer"}',
		},
	],
};
const thinkingOnlyAssistant = {
	...assistantBase,
	stopReason: "stop" as const,
	content: [
		{
			type: "thinking" as const,
			thinking: "",
			thinkingSignature: "sig_only",
		},
	],
};
const assistantSnapshot = structuredClone([
	toolAssistant,
	plainThinkingAssistant,
	thinkingOnlyAssistant,
]);
assert.deepEqual(
	flattenToolHistory([toolAssistant, plainThinkingAssistant, thinkingOnlyAssistant]),
	[
		{
			...toolAssistant,
			content: [
				{ type: "text", text: "Checking the file." },
				{ type: "text", text: '[called read {"path":"README.md"}]' },
			],
		},
		{
			...plainThinkingAssistant,
			content: [{ type: "text", text: "Done." }],
		},
		{
			...thinkingOnlyAssistant,
			content: [{ type: "text", text: "[empty]" }],
		},
	],
);
assert.deepEqual(
	[toolAssistant, plainThinkingAssistant, thinkingOnlyAssistant],
	assistantSnapshot,
	"assistant flattening must not mutate source history",
);

// Post-providerSummary compaction transcripts start with system(providerSummary) + assistant.
// On hosts that export getProviderSummaryStandIn (Fitch Pi), flattening prepends the host's
// stand-in user message so Anthropic/Gemini do not reject a leading assistant turn, and never
// duplicates it when messages already start with user. On official Pi (no providerSummary),
// flattening leaves the transcript without a fabricated stand-in.
const hasProviderSummaryStandIn =
	typeof Reflect.get(piAi, "getProviderSummaryStandIn") === "function";
const anthropicSummarySystem = {
	role: "system" as const,
	content: "session system",
	providerSummary: {
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-opus-5",
		block: { type: "compaction", content: "Prior architecture decisions." },
		timestamp: 42,
	},
	timestamp: 1,
};
const anthropicSummaryInput = [anthropicSummarySystem, plainThinkingAssistant];
const anthropicSummarySnapshot = structuredClone(anthropicSummaryInput);
const anthropicFlattened = flattenToolHistory(anthropicSummaryInput);
const flattenedPlainAssistant = {
	...plainThinkingAssistant,
	content: [{ type: "text", text: "Done." }],
};
if (hasProviderSummaryStandIn) {
	assert.deepEqual(anthropicFlattened, [
		{
			role: "user",
			content: "Summary of the earlier conversation:\n\nPrior architecture decisions.",
			timestamp: 42,
		},
		flattenedPlainAssistant,
	]);
	assert.equal(anthropicFlattened[0]?.role, "user");
	assert.deepEqual(
		flattenToolHistory(anthropicFlattened),
		anthropicFlattened,
		"flattening a transcript that already starts with user must not duplicate the stand-in",
	);
} else {
	assert.deepEqual(anthropicFlattened, [flattenedPlainAssistant]);
}
assert.deepEqual(
	anthropicSummaryInput,
	anthropicSummarySnapshot,
	"providerSummary flattening must not mutate source history",
);

const openaiSummarySystem = {
	role: "system" as const,
	content: "session system",
	providerSummary: {
		provider: "openai",
		api: "openai-responses",
		model: "gpt-6.2-sol",
		block: { type: "compaction", encrypted_content: "SYNTHETIC_COMPACTION" },
	},
	timestamp: 12,
};
const openaiFlattened = flattenToolHistory([openaiSummarySystem, plainThinkingAssistant]);
if (hasProviderSummaryStandIn) {
	assert.deepEqual(openaiFlattened, [
		{
			role: "user",
			content:
				"The earlier conversation was summarized. Its summary is not available to this model.",
			timestamp: 12,
		},
		flattenedPlainAssistant,
	]);
	assert.equal(openaiFlattened[0]?.role, "user");
} else {
	assert.deepEqual(openaiFlattened, [flattenedPlainAssistant]);
}

const plainSystemWithUser = [
	{ role: "system" as const, content: "session system", timestamp: 1 },
	{ role: "user" as const, content: "first real user turn", timestamp: 2 },
	plainThinkingAssistant,
];

// Both layouts exceed the normal 24k prefix budget. Ordinary compaction ends
// the backwards scan at the summary. Fitch puts the summary after kept turns.
{
	const large = "x".repeat(110_000);
	const kept: piAi.Message[] = [
		{ role: "user", content: "kept question", timestamp: 43 },
		toolAssistant,
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "kept result" }],
			isError: false,
			timestamp: 44,
		},
		plainThinkingAssistant,
	];
	const summary = { role: "user" as const, content: "typed summary", timestamp: 46 };
	const ordinary: piAi.Message[] = [
		{ role: "user", content: large, timestamp: 1 },
		{ role: "user", content: "already summarized", timestamp: 2 },
		summary,
		...kept,
	];
	const bounded = compactRewriterPrefix(ordinary, undefined, 2);
	assert.deepEqual(bounded[0], summary);
	assert.deepEqual(bounded.slice(-kept.length), flattenToolHistory(kept));
	assert.doesNotMatch(JSON.stringify(bounded), /already summarized/);
	if (hasProviderSummaryStandIn) {
		for (const oversized of ["early", "summary"]) {
			const projection: piAi.Message[] = [
				anthropicSummarySystem,
				{
					...plainThinkingAssistant,
					timestamp: 41,
					content: [{ type: "text", text: oversized === "early" ? large : "kept opening reply" }],
				},
				...kept,
				{ ...summary, content: `typed summary ${oversized === "summary" ? large : ""}` },
				{ role: "user", content: "after compaction", timestamp: 47 },
			];
			assert.ok(estimateContextTokens("", flattenToolHistory(projection)) > 24_000);
			const compacted = compactRewriterPrefix(projection, undefined, projection.length - 2);
			assert.ok(estimateContextTokens("", compacted) <= 24_000);
			assert.deepEqual(compacted[0], anthropicFlattened[0]);
			assert.deepEqual(compacted.slice(-kept.length - 2, -2), flattenToolHistory(kept));
			assert.match(writerText(compacted.at(-2)), /typed summary/);
			assert.equal(writerText(compacted.at(-1)), "after compaction");
		}
	}
}
assert.deepEqual(flattenToolHistory(plainSystemWithUser), [
	{ role: "user", content: "first real user turn", timestamp: 2 },
	{
		...plainThinkingAssistant,
		content: [{ type: "text", text: "Done." }],
	},
]);

const loaded = await loadFactory(agentDir, writePrompt);
const { commands } = soleExtension(loaded);
const writerCommand = (name: string) => commandFor(commands, name);
loaded.runtime.getSettings = () => ({});
let sent: string | undefined;
let sendOptions: { deliverAs?: string } | undefined;
let sendFailure: Error | undefined;
type SavedDraft = {
	type: "custom";
	customType: string;
	data: unknown;
};
const savedDrafts: Array<SavedDraft> = [];
const usageRecords: UsageRecord[] = [];
let usageFailure: Error | undefined;

loaded.runtime.sendUserMessage = (content, options) => {
	if (sendFailure !== undefined) {
		throw sendFailure;
	}
	sent = jsonString(content, "writer message");
	sendOptions = options;
};
loaded.runtime.appendUsage = (record) => {
	if (usageFailure !== undefined) {
		throw usageFailure;
	}
	usageRecords.push(record);
};
loaded.runtime.appendEntry = (customType, data) => {
	savedDrafts.push({ type: "custom", customType, data: structuredClone(data) });
};

const notices: string[] = [];
const baseUi = {
	notify(message: string) {
		notices.push(message);
	},
	editor: async (_title: string, prefill?: string) => prefill,
	select: async () => {
		return;
	},
	custom: async () => {
		throw new Error("custom should not run in rpc");
	},
};

function journalFixture(entries: SessionEntry[], leafId: string) {
	return {
		getBranch: () => entries,
		getLeafId: () => leafId,
		buildSessionProjection: () => buildSessionProjection(entries, leafId),
	};
}

const registryDefaults = {
	find: () => undefined,
	hasConfiguredAuth: () => true,
	getAvailable: () => [],
};

type StreamArgs = Parameters<ModelRegistry["streamSimple"]>;
type WriterRegistry = {
	find?: (provider: string, id: string) => unknown;
	hasConfiguredAuth?: (model: StreamArgs[0]) => boolean;
	getAvailable?: () => unknown[];
	complete: (
		model: StreamArgs[0],
		context: StreamArgs[1],
		options: NonNullable<StreamArgs[2]>,
	) => Promise<unknown>;
};

type XaiCompletion = { text: string; stopReason?: piAi.StopReason };
const xaiModel = { provider: "xai", id: "grok-4.6", reasoning: true };

function xaiRegistry(
	complete: (
		model: StreamArgs[0],
		context: StreamArgs[1],
		options: NonNullable<StreamArgs[2]>,
	) => Promise<XaiCompletion> | XaiCompletion,
): WriterRegistry {
	return {
		find: (provider, id) =>
			provider === xaiModel.provider && id === xaiModel.id ? xaiModel : undefined,
		hasConfiguredAuth: () => true,
		getAvailable: () => [xaiModel],
		complete: async (model, context, options) => {
			const reply = await complete(model, context, options);
			return {
				...piAi.fauxAssistantMessage(reply.text, { stopReason: reply.stopReason ?? "stop" }),
				provider: xaiModel.provider,
				model: xaiModel.id,
			};
		},
	};
}

function writerText(message: piAi.Message | undefined): string {
	assert.ok(message?.role === "user");
	return typeof message.content === "string"
		? message.content
		: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function ctx(overrides: Record<string, unknown> & { modelRegistry?: WriterRegistry } = {}) {
	const context = {
		hasUI: true,
		mode: "rpc",
		isIdle: () => true,
		model: { id: "grok-4.6", provider: "xai", reasoning: true },
		thinkingLevel: "high",
		getSystemPrompt: () => "session system",
		sessionManager: {
			getEntries: () => [],
			buildSessionProjection: () => buildSessionProjection([], null),
			getLeafId: () => null,
			getBranch: (): SavedDraft[] => [],
		},
		modelRegistry: {
			...registryDefaults,
			complete: async () => ({
				role: "assistant",
				content: [{ type: "text", text: "better prompt" }],
				stopReason: "stop",
			}),
		},
		ui: { ...baseUi },
		signal: undefined,
		...overrides,
	};
	const registry = context.modelRegistry;
	return {
		...context,
		sessionManager: {
			getSessionId: () => "session",
			getHeader: () => null,
			...context.sessionManager,
		},
		modelRegistry: {
			...registryDefaults,
			...registry,
			streamSimple: (...[model, request, options]: StreamArgs) => {
				assert.ok(options, "writer must supply streaming options");
				return { result: () => registry.complete(model, request, options) };
			},
		},
	};
}

const writerUsage = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};
for (const [command, stopReason] of [
	["draft", "stop"],
	["side-question", "stop"],
	["draft", "error"],
	["side-question", "aborted"],
] as const) {
	await writerCommand(command).handler(
		"Help me plan the release",
		ctx({
			modelRegistry: {
				hasConfiguredAuth: () => true,
				complete: async () => ({
					...piAi.fauxAssistantMessage("Release plan", { stopReason }),
					provider: "xai",
					model: "grok-4.6",
					...(command === "draft" ? { responseModel: "grok-4.6-actual" } : {}),
					usage: writerUsage,
				}),
			},
		}),
	);
}
assert.deepEqual(usageRecords, [
	{ kind: "write_prompt", provider: "xai", model: "grok-4.6-actual", usage: writerUsage },
	{ kind: "side_question", provider: "xai", model: "grok-4.6", usage: writerUsage },
	{ kind: "write_prompt", provider: "xai", model: "grok-4.6-actual", usage: writerUsage },
	{ kind: "side_question", provider: "xai", model: "grok-4.6", usage: writerUsage },
]);
notices.length = 0;

// Independent fields inherit from the session; the legacy provider/id form stays valid.
for (const [config, expected] of [
	[undefined, ["xai", "grok-4.6", "high"]],
	[{}, ["xai", "grok-4.6", "high"]],
	[
		{ provider: " alternate ", model: " other ", thinkingLevel: "low" },
		["alternate", "other", "low"],
	],
	[{ provider: "alternate" }, ["alternate", "grok-4.6", "high"]],
	[{ model: "other" }, ["xai", "other", "high"]],
	[{ thinkingLevel: "medium" }, ["xai", "grok-4.6", "medium"]],
	[{ model: "alternate/other" }, ["alternate", "other", "high"]],
	[{ provider: "alternate", model: "vendor/other" }, ["alternate", "vendor/other", "high"]],
	[{ thinkingLevel: "off" }, ["xai", "grok-4.6", undefined]],
	[{ thinkingLevel: "max" }, ["xai", "grok-4.6", "high"]],
] as const) {
	const path = join(agentDir, WRITE_PROMPT_FILE);
	if (config === undefined) {
		rmSync(path, { force: true });
	} else {
		writeFileSync(path, JSON.stringify(config));
	}
	const calls: unknown[][] = [];
	const context = ctx({
		modelRegistry: {
			find: (provider: string, id: string) =>
				["google", "anthropic"].includes(provider) ? undefined : { provider, id, reasoning: true },
			hasConfiguredAuth: () => true,
			getAvailable: () => [{ provider: expected[0], id: expected[1], reasoning: true }],
			complete: async (
				model: { provider: string; id: string },
				_context: unknown,
				options: { reasoning?: string },
			) => {
				calls.push([model.provider, model.id, options.reasoning]);
				return {
					role: "assistant",
					content: [{ type: "text", text: "configured draft" }],
					stopReason: "stop",
				};
			},
		},
		ui: { ...baseUi, select: async () => "Deny" },
	});
	const originalModel = context.model;
	await writerCommand("draft").handler("configuration test", context);
	assert.deepEqual(calls, [expected], JSON.stringify(config));
	assert.equal(context.model, originalModel, "writer selection must not change the active model");
	assert.equal(context.thinkingLevel, "high", "writer selection must not change session thinking");
	if (config && "thinkingLevel" in config && config.thinkingLevel === "max") {
		assert.ok(notices.some((text) => /does not support max thinking; using high/.test(text)));
	}
}

{
	const sessionDir = mkdtempSync(join(agentDir, "session-"));
	writeFileSync(join(sessionDir, WRITE_PROMPT_FILE), JSON.stringify({ thinkingLevel: "low" }));
	const levels: unknown[] = [];
	const sessionCtx = ctx({
		agentDir: sessionDir,
		modelRegistry: {
			complete: async (_model, _request, options) => {
				levels.push(options.reasoning);
				return piAi.fauxAssistantMessage("private draft");
			},
		},
	});
	await writerCommand("draft").handler("session settings", sessionCtx);
	writeFileSync(join(sessionDir, WRITE_PROMPT_FILE), "invalid json");
	await writerCommand("reframe").handler("ignore session settings", sessionCtx);
	assert.deepEqual(levels, ["low", "high"]);
}

for (const [raw, diagnostic] of [
	["not json", /not valid JSON/],
	["null", /Expected an object/],
	["[]", /Expected an object/],
	['{"provider":false}', /provider must be a non-empty string/],
	['{"provider":2}', /provider must be a non-empty string/],
	['{"model":""}', /model must be a non-empty string/],
	['{"thinkingLevel":"extreme"}', /thinkingLevel must be one of:/],
	['{"thinking":"low"}', /Unknown field: thinking/],
	['{"model":"missing"}', /Unknown model: xai\/missing/],
	['{"provider":"unauthenticated"}', /No auth for unauthenticated\/grok-4\.6/],
] as const) {
	writeFileSync(join(agentDir, WRITE_PROMPT_FILE), raw);
	notices.length = 0;
	let called = false;
	await writerCommand("draft").handler(
		"invalid configuration",
		ctx({
			modelRegistry: {
				find: (provider: string, id: string) =>
					id === "missing" ? undefined : { provider, id, reasoning: true },
				hasConfiguredAuth: (model: { provider: string }) => model.provider !== "unauthenticated",
				complete: async () => {
					called = true;
					throw new Error("must not call a model");
				},
			},
		}),
	);
	assert.equal(called, false, raw);
	assert.match(notices[0] ?? "", /^write-prompt\.json: /);
	assert.match(notices[0] ?? "", diagnostic, raw);
}
rmSync(join(agentDir, WRITE_PROMPT_FILE));

// Missing default model is not a write-prompt.json error, so it omits the config prefix.
{
	notices.length = 0;
	await writerCommand("draft").handler(
		"no session or default model",
		ctx({
			model: undefined,
			modelRegistry: xaiRegistry(() => assert.fail("No writer call without a selected model")),
		}),
	);
	const missingModelNotice = notices[0];
	assert.equal(missingModelNotice, "No model selected");
}

// Route announcements and thinking-clamp warnings emit at most once per command,
// including across composition and Tweak passes that reuse the same request.
{
	const configPath = join(agentDir, WRITE_PROMPT_FILE);
	writeFileSync(
		configPath,
		JSON.stringify({ provider: "xai", model: "grok-4.6", thinkingLevel: "max" }),
	);
	notices.length = 0;
	let completions = 0;
	let selections = 0;
	try {
		await writerCommand("xqc").handler(
			"repeat notices",
			ctx({
				modelRegistry: xaiRegistry(() => {
					completions += 1;
					return { text: `pass ${completions}` };
				}),
				ui: {
					...baseUi,
					editor: async (title: string) => (title === "Tweak notes" ? "shorter" : undefined),
					select: async () => (selections++ === 0 ? "Tweak" : "Deny"),
				},
			}),
		);
	} finally {
		rmSync(configPath, { force: true });
	}
	assert.equal(completions, 4, "xqc initial and Tweak passes each run extraction and composition");
	assert.equal(
		notices.filter((note) => note === "Using xai/grok-4.6 (high thinking)").length,
		1,
		"route announcement emits once across composition and Tweak",
	);
	assert.equal(
		notices.filter((note) => /does not support max thinking; using high/.test(note)).length,
		1,
		"thinking-clamp warning emits once across composition and Tweak",
	);
}

// Availability exclusions from filterModels or scoped refreshes must block both
// explicit overrides and default candidates even when find() and hasConfiguredAuth()
// still report the model.
{
	const excludedOverride = { provider: "google", id: "gemini-4-neon", reasoning: true };
	const allowedFallback = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true };
	writeFileSync(
		join(agentDir, WRITE_PROMPT_FILE),
		JSON.stringify({ provider: "google", model: "gemini-4-neon" }),
	);
	notices.length = 0;
	let called = false;
	await writerCommand("draft").handler(
		"excluded override",
		ctx({
			modelRegistry: {
				find: (provider: string, id: string) =>
					[excludedOverride, allowedFallback].find((m) => m.provider === provider && m.id === id),
				hasConfiguredAuth: () => true,
				getAvailable: () => [allowedFallback],
				complete: async () => {
					called = true;
					throw new Error("unavailable override must not be called");
				},
			},
		}),
	);
	assert.equal(called, false, "override excluded from getAvailable() must not run");
	assert.match(notices[0] ?? "", /^write-prompt\.json: Model unavailable: google\/gemini-4-neon$/);
	rmSync(join(agentDir, WRITE_PROMPT_FILE));

	const defaultCalls: string[] = [];
	notices.length = 0;
	await writerCommand("draft").handler(
		"excluded default",
		ctx({
			modelRegistry: {
				find: (provider: string, id: string) =>
					[excludedOverride, allowedFallback].find((m) => m.provider === provider && m.id === id),
				hasConfiguredAuth: () => true,
				getAvailable: () => [allowedFallback],
				complete: async (model: { provider: string; id: string }) => {
					defaultCalls.push(`${model.provider}/${model.id}`);
					return {
						...piAi.fauxAssistantMessage("from fallback", { stopReason: "stop" }),
						provider: model.provider,
						model: model.id,
					};
				},
			},
			ui: { ...baseUi, select: async () => "Deny" },
		}),
	);
	assert.deepEqual(
		defaultCalls,
		["anthropic/claude-opus-5-5"],
		"defaultCandidates must skip default writers excluded from getAvailable()",
	);

	// Real ModelRuntime + ModelRegistry with provider.filterModels excluding a known, authed model.
	const credentials = new piAi.InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "synthetic-key" }));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const realRegistry = new ModelRegistry(runtime);
	const modelBase = {
		api: "openai-completions" as const,
		baseUrl: "https://writer.invalid/v1",
		reasoning: true,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1_000,
	};
	realRegistry.registerProvider(
		piAi.createProvider({
			id: "google",
			name: "Google Fixture",
			auth: {
				apiKey: {
					name: "Synthetic Google Key",
					resolve: async ({ credential }) =>
						credential?.key === undefined ? undefined : { auth: { apiKey: credential.key } },
				},
			},
			api: {
				stream: () => {
					throw new Error("unused");
				},
				streamSimple: () => {
					throw new Error("unused");
				},
			},
			models: [
				{ ...modelBase, id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google" },
				{ ...modelBase, id: "gemini-4-other", name: "Gemini 4 Other", provider: "google" },
			],
			filterModels: (models) => models.filter((model) => model.id !== "gemini-4-neon"),
		}),
	);
	// Registration starts an asynchronous refresh. Await the registry snapshot before reading it.
	await realRegistry.refresh({ allowNetwork: false });
	const filteredOut = realRegistry.find("google", "gemini-4-neon");
	assert.ok(filteredOut !== undefined);
	assert.equal(realRegistry.hasConfiguredAuth(filteredOut), true);
	assert.deepEqual(
		realRegistry
			.getAvailable()
			.filter((model) => model.provider === "google")
			.map((model) => model.id),
		["gemini-4-other"],
	);
	writeFileSync(
		join(agentDir, WRITE_PROMPT_FILE),
		JSON.stringify({ provider: "google", model: "gemini-4-neon" }),
	);
	notices.length = 0;
	let realCalled = false;
	await writerCommand("draft").handler(
		"real filterModels override",
		ctx({
			modelRegistry: {
				find: (provider, id) => realRegistry.find(provider, id),
				hasConfiguredAuth: (model) => realRegistry.hasConfiguredAuth(model),
				getAvailable: () => realRegistry.getAvailable(),
				complete: async () => {
					realCalled = true;
					throw new Error("filtered model must not stream");
				},
			},
		}),
	);
	rmSync(join(agentDir, WRITE_PROMPT_FILE), { force: true });
	assert.equal(realCalled, false, "real filterModels exclusion must block override");
	assert.match(notices[0] ?? "", /^write-prompt\.json: Model unavailable: google\/gemini-4-neon$/);
}

const googleWriter = { provider: "google", id: "gemini-4-neon", reasoning: true };
const claudeWriter = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true };
type FixtureProvider = "google" | "anthropic" | "xai";
const routeCases: Array<{
	label: string;
	config?: object;
	missing?: string[];
	unauth?: string[];
	google?: string;
	googleText?: string;
	claude?: string;
	xai?: string;
	want: FixtureProvider[];
	used?: FixtureProvider;
	sessionEffort?: string;
	explicit?: boolean;
	truncated?: boolean;
}> = [
	{ label: "missing config", want: ["google"], used: "google" },
	{ label: "empty config", config: {}, want: ["google"], used: "google" },
	{ label: "Google missing", missing: ["google"], want: ["anthropic"], used: "anthropic" },
	{ label: "Google has no auth", unauth: ["google"], want: ["anthropic"], used: "anthropic" },
	{
		label: "Google rate limited",
		google: "error",
		want: ["google", "anthropic"],
		used: "anthropic",
	},
	{
		label: "Google unreachable",
		google: "throw",
		want: ["google", "anthropic"],
		used: "anthropic",
	},
	{
		label: "Google output truncated with partial text",
		google: "length",
		want: ["google", "anthropic"],
		used: "anthropic",
	},
	{
		label: "all routes truncated with partial text",
		google: "length",
		claude: "length",
		xai: "length",
		want: ["google", "anthropic", "xai"],
		used: "google",
		truncated: true,
	},
	{
		label: "truncated then remaining routes fail",
		google: "length",
		claude: "throw",
		xai: "error",
		want: ["google", "anthropic", "xai"],
		used: "google",
		truncated: true,
	},
	{
		label: "Google output limit empty",
		google: "length",
		googleText: "",
		want: ["google", "anthropic"],
		used: "anthropic",
	},
	{
		label: "Google output empty",
		googleText: "",
		want: ["google", "anthropic"],
		used: "anthropic",
	},
	{
		label: "Google output invisible",
		googleText: "\u200b \u200b",
		want: ["google", "anthropic"],
		used: "anthropic",
	},
	{
		label: "both fail",
		google: "error",
		claude: "throw",
		want: ["google", "anthropic", "xai"],
		used: "xai",
	},
	{
		label: "both unavailable",
		missing: ["google"],
		unauth: ["anthropic"],
		want: ["xai"],
		used: "xai",
	},
	{
		label: "thinking-only",
		config: { thinkingLevel: "medium" },
		google: "error",
		claude: "error",
		want: ["google", "anthropic", "xai"],
		used: "xai",
		sessionEffort: "medium",
	},
	{ label: "provider abort", google: "aborted", want: ["google"] },
	{ label: "signal abort with failure", google: "signal-error", want: ["google"] },
	{ label: "signal abort with late success", google: "signal-stop", want: ["google"] },
	{
		label: "explicit provider",
		config: { provider: "google", model: "gemini-4-neon" },
		google: "error",
		want: ["google"],
		explicit: true,
	},
];

function writerOutcome(outcome: string | undefined, controller: AbortController): piAi.StopReason {
	if (outcome === "throw") {
		throw new Error("Writer is unreachable");
	}
	if (outcome?.startsWith("signal-") === true) {
		controller.abort();
	}
	if (outcome === "signal-error") {
		return "error";
	}
	return outcome === "error" || outcome === "length" || outcome === "aborted" ? outcome : "stop";
}

for (const item of routeCases) {
	const configPath = join(agentDir, WRITE_PROMPT_FILE);
	if (item.config === undefined) {
		rmSync(configPath, { force: true });
	} else {
		writeFileSync(configPath, JSON.stringify(item.config));
	}
	const controller = new AbortController();
	const outcomes = new Map<string, string | undefined>([
		["google", item.google],
		["anthropic", item.claude],
		["xai", item.xai],
	]);
	const usageStart = usageRecords.length;
	const calls: Array<[string, string | undefined]> = [];
	notices.length = 0;
	let reviewed: string | undefined;
	await writerCommand("draft").handler(
		item.label,
		ctx({
			thinkingLevel: "low",
			signal: controller.signal,
			modelRegistry: {
				find: (provider: string, id: string) =>
					item.missing?.includes(provider) === true
						? undefined
						: [googleWriter, claudeWriter].find(
								(model) => model.provider === provider && model.id === id,
							),
				hasConfiguredAuth: ({ provider }: { provider: string }) =>
					item.unauth?.includes(provider) !== true,
				getAvailable: () =>
					[googleWriter, claudeWriter].filter(
						(model) =>
							item.missing?.includes(model.provider) !== true &&
							item.unauth?.includes(model.provider) !== true,
					),
				complete: async (
					model: { provider: string; id: string },
					_context: unknown,
					{ reasoning }: { reasoning?: string },
				) => {
					calls.push([model.provider, reasoning]);
					const outcome = outcomes.get(model.provider);
					const stopReason = writerOutcome(outcome, controller);
					const text = model.provider === "google" ? item.googleText : undefined;
					return {
						...piAi.fauxAssistantMessage(text ?? `draft from ${model.provider}`, { stopReason }),
						provider: model.provider,
						model: model.id,
						errorMessage: "Rate limited",
						usage:
							outcome === "signal-error"
								? {
										...writerUsage,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									}
								: writerUsage,
					};
				},
			},
			ui: {
				...baseUi,
				select: async (text: string) => {
					reviewed = text;
					return "Deny";
				},
			},
		}),
	);
	const wantEffort = {
		google: item.explicit === true ? "low" : "high",
		anthropic: "high",
		xai: item.sessionEffort ?? "low",
	};
	assert.deepEqual(
		calls,
		item.want.map((provider) => [provider, wantEffort[provider]]),
		item.label,
	);
	assert.equal(
		reviewed,
		item.used === undefined ? undefined : `draft from ${item.used}`,
		item.label,
	);
	assert.deepEqual(
		usageRecords.slice(usageStart).map((entry) => entry.provider),
		item.want.filter((provider) => outcomes.get(provider) !== "throw"),
		item.label,
	);
	assert.equal(
		notices.filter((note) => note.includes("; trying ")).length,
		item.want.length - 1,
		item.label,
	);
	assert.equal(
		notices.some((note) => note.includes("this draft may be incomplete")),
		item.truncated === true,
		item.label,
	);
	if (item.explicit === true) {
		assert.equal(notices.at(-1), "Rate limited", item.label);
	}
}
rmSync(join(agentDir, WRITE_PROMPT_FILE));
console.log(`PASS ${routeCases.length} writer route and cancellation cases`);

// Output-limit stops preserve usable partial drafts with a warning; stops without
// usable text give each reason its own recovery guidance.
{
	notices.length = 0;
	let reviewed: string | undefined;
	await writerCommand("draft").handler(
		"length partial",
		ctx({
			modelRegistry: xaiRegistry(() => ({
				text: "partial usable draft",
				stopReason: "length",
			})),
			ui: {
				...baseUi,
				select: async (text: string) => {
					reviewed = text;
					return "Deny";
				},
			},
		}),
	);
	assert.equal(reviewed, "partial usable draft", "length stop preserves partial draft for review");
	assert.ok(
		notices.some((note) => /hit the output limit.*incomplete.*shorten the text/i.test(note)),
		"length stop reports a clear truncation warning",
	);

	notices.length = 0;
	await writerCommand("draft").handler(
		"length empty",
		ctx({
			modelRegistry: xaiRegistry(() => ({ text: "", stopReason: "length" })),
		}),
	);
	assert.match(
		notices.join("\n"),
		/hit the output limit before returning text; shorten the text or choose a writer model/i,
	);

	for (const [stopReason, pattern] of [
		["error", /Writer failed before returning text/i],
		["toolUse", /tried to call a tool/i],
		["pending", /still pending/i],
		["deferred", /deferred its response/i],
	] as const) {
		notices.length = 0;
		await writerCommand("draft").handler(
			`stop reason ${stopReason}`,
			ctx({
				modelRegistry: xaiRegistry(() => ({ text: "", stopReason })),
			}),
		);
		assert.match(notices.at(-1) ?? "", pattern, stopReason);
		assert.doesNotMatch(notices.at(-1) ?? "", /output limit/i, stopReason);
	}

	// /xqc does not expose the internal brief or hide a failed composition pass.
	notices.length = 0;
	let xqcCalls = 0;
	let xqcReviewed: string | undefined;
	await writerCommand("xqc").handler(
		"length partial brief",
		ctx({
			modelRegistry: xaiRegistry(async () => {
				xqcCalls += 1;
				if (xqcCalls === 1) {
					return { text: "partial brief cues", stopReason: "length" };
				}
				throw new Error("composition unavailable");
			}),
			ui: {
				...baseUi,
				select: async (text: string) => {
					xqcReviewed = text;
					return "Deny";
				},
			},
		}),
	);
	assert.equal(xqcCalls, 2);
	assert.equal(xqcReviewed, undefined, "xqc does not return the internal brief");
	assert.ok(notices.includes("composition unavailable"));
}

// Zero-usage errors do not add entries, and accounting errors never trigger a retry.
for (const scenario of ["zero-error", "accounting-error", "accounting-success"] as const) {
	const failAccounting = scenario !== "zero-error";
	const start = usageRecords.length;
	const calls: string[] = [];
	notices.length = 0;
	usageFailure = failAccounting ? new Error("Journal full") : undefined;
	await writerCommand("draft").handler(
		"accounting",
		ctx({
			modelRegistry: {
				find: (provider: string) =>
					[googleWriter, claudeWriter].find((model) => model.provider === provider),
				hasConfiguredAuth: () => true,
				getAvailable: () => [googleWriter, claudeWriter],
				complete: async (model: { provider: string }) => {
					calls.push(model.provider);
					return {
						...piAi.fauxAssistantMessage("", {
							stopReason:
								model.provider === "google" && scenario !== "accounting-success" ? "error" : "stop",
						}),
						content:
							model.provider === "google" && scenario !== "accounting-success"
								? []
								: [{ type: "text", text: "ok" }],
						provider: model.provider,
						usage: failAccounting ? writerUsage : piAi.fauxAssistantMessage("").usage,
					};
				},
			},
		}),
	);
	usageFailure = undefined;
	assert.deepEqual(calls, failAccounting ? ["google"] : ["google", "anthropic"]);
	assert.deepEqual(
		usageRecords.slice(start).map((entry) => entry.provider),
		failAccounting ? [] : ["anthropic"],
	);
	if (failAccounting) {
		assert.equal(notices.at(-1), "Could not record writer usage: Journal full");
	}
}

notices.length = 0;
await writerCommand("draft").handler("", ctx());
assert.equal(notices[0], "Usage: /draft <text>");
assert.equal(sent, undefined);

async function checkHeadless(command: string, args: string): Promise<void> {
	const diagnostic = mock.method(process.stderr, "write", () => true);
	const notify = mock.fn((_message: string, _level: string) => undefined);
	try {
		await writerCommand(command).handler(
			args,
			ctx({ hasUI: false, mode: "print", ui: { ...baseUi, notify } }),
		);
		assert.deepEqual(
			notify.mock.calls.map(({ arguments: values }) => values),
			[["Needs an interactive UI", "error"]],
		);
		assert.deepEqual(
			diagnostic.mock.calls.map(({ arguments: values }) => values[0]),
			[`/${command} requires an interactive UI\n`],
		);
	} finally {
		diagnostic.mock.restore();
	}
}
await checkHeadless("draft", "do the thing");
await checkHeadless("draft", "");
await checkHeadless("side-question", "private question");

sent = undefined;
await writerCommand("draft").handler(
	"do the thing",
	ctx({
		ui: {
			...baseUi,
			select: async () => "Accept",
		},
	}),
);
assert.equal(sent, "better prompt");
assert.equal(sendOptions, undefined, "idle acceptance keeps normal delivery");

sent = undefined;
await writerCommand("draft").handler(
	"do the thing",
	ctx({
		ui: {
			...baseUi,
			select: async () => "Deny",
		},
	}),
);
assert.equal(sent, undefined);

sent = undefined;
let idleNow = true;
await writerCommand("draft").handler(
	"busy acceptance",
	ctx({
		isIdle: () => idleNow,
		ui: {
			...baseUi,
			select: async () => {
				idleNow = false;
				return "Accept";
			},
		},
	}),
);
assert.equal(sent, "better prompt", "Accept must not discard a draft when the agent becomes busy");
assert.deepEqual(sendOptions, { deliverAs: "steer" });

// Busy from the start is valid too, including recovery after a failed send.
sent = undefined;
await writerCommand("draft").handler(
	"already busy",
	ctx({
		isIdle: () => false,
		ui: { ...baseUi, select: async () => "Accept" },
	}),
);
assert.equal(sent, "better prompt");
assert.deepEqual(sendOptions, { deliverAs: "steer" });

// A synchronous send failure leaves the same dialog open, with no rewrite
// or automatic retry. Both exact inputs are saved before the send attempt.
sent = undefined;
sendFailure = new Error("send unavailable");
let attempts = 0;
const original = "original input\nwith a second line  ";
await writerCommand("draft").handler(
	original,
	ctx({
		ui: {
			...baseUi,
			select: async (title: string) => {
				assert.equal(title, "better prompt");
				if (++attempts === 2) {
					assert.equal(sent, undefined);
					assert.equal(notices.at(-1), "send unavailable");
					assert.deepEqual(savedDrafts.at(-1)?.data, { source: original, draft: title });
					sendFailure = undefined;
				}
				assert.ok(attempts <= 2, "retry must finish");
				return "Accept";
			},
		},
	}),
);
assert.equal(attempts, 2);
assert.equal(sent, "better prompt");

// Reopening needs no model request; the original is available in the editor.
let restored: string | undefined;
const recovery = ctx({
	modelRegistry: {
		complete: () => {
			throw new Error("recovery must not rewrite");
		},
	},
	ui: {
		...baseUi,
		select: async (title: string) => {
			assert.equal(title, "better prompt");
			return "Restore original";
		},
		setEditorText: (text: string) => {
			restored = text;
		},
	},
});
recovery.sessionManager.getBranch = () => savedDrafts;
await writerCommand("draft").handler("", recovery);
assert.equal(restored, `/draft ${original}`);
assert.equal(notices.at(-1), "Original restored to editor");

// A broken writer override must not prevent recovering already-written input.
writeFileSync(join(agentDir, WRITE_PROMPT_FILE), "invalid json");
restored = undefined;
await writerCommand("draft").handler("", recovery);
assert.equal(
	restored,
	`/draft ${original}`,
	"saved recovery does not require a working writer configuration",
);
rmSync(join(agentDir, WRITE_PROMPT_FILE));

// Rewrite flavors share UI guards. Native HTTP fixtures own the new
// flavor's instruction transport, delivery, and journal-backed isolation.
for (const command of ["ambitious", "unreasonable", "ste", "reframe", "xqc"]) {
	notices.length = 0;
	sent = undefined;
	await writerCommand(command).handler("", ctx());
	assert.equal(notices[0], `Usage: /${command} <text>`);
	assert.equal(sent, undefined, "an empty rewrite must not send");

	await checkHeadless(command, "no UI");
}

sent = undefined;
// The same input exercises mode selection and collision-safe boxing through both handlers.
const rewriteSource = "Search misses obvious results.\n>>> search('alpha')";
const sourceBox = `\n\n<<<1\n${rewriteSource}\n>>>1`;
let ambitiousTask: string | undefined;
await writerCommand("ambitious").handler(
	rewriteSource,
	ctx({
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async (_model, context) => {
				ambitiousTask = writerText(context.messages.at(-1));
				return {
					role: "assistant",
					content: [{ type: "text", text: "better prompt" }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			select: async () => "Accept",
		},
	}),
);
assert.ok(ambitiousTask !== undefined);
assert.ok(ambitiousTask.endsWith(sourceBox));
assert.doesNotMatch(
	ambitiousTask,
	/1,?800/,
	"ambitious instruction must not impose a 1,800-character ceiling",
);
assert.equal(sent, "better prompt");
assert.equal(sendOptions, undefined, "idle acceptance keeps normal delivery");

sent = undefined;
let ambitiousIdle = true;
await writerCommand("ambitious").handler(
	"busy raise",
	ctx({
		isIdle: () => ambitiousIdle,
		ui: {
			...baseUi,
			select: async () => {
				ambitiousIdle = false;
				return "Accept";
			},
		},
	}),
);
assert.equal(
	sent,
	"better prompt",
	"Accept must not discard an ambitious draft when the agent becomes busy",
);
assert.deepEqual(sendOptions, { deliverAs: "steer" });

// Recovery is scoped per command: an ambitious entry reopens through
// /ambitious without a writer call and restores the /ambitious invocation.
sent = undefined;
let ambitiousRestored: string | undefined;
const ambitiousOriginal = "ambitious original input";
savedDrafts.push({
	type: "custom",
	customType: "fitch-kit.ambitious",
	data: { source: ambitiousOriginal, draft: "ambitious prompt" },
});
const ambitiousRecovery = ctx({
	modelRegistry: {
		complete: () => {
			throw new Error("ambitious recovery must not rewrite");
		},
	},
	ui: {
		...baseUi,
		select: async (title: string) => {
			assert.equal(title, "ambitious prompt");
			return "Restore original";
		},
		setEditorText: (text: string) => {
			ambitiousRestored = text;
		},
	},
});
ambitiousRecovery.sessionManager.getBranch = () => savedDrafts;
await writerCommand("ambitious").handler("", ambitiousRecovery);
assert.equal(ambitiousRestored, `/ambitious ${ambitiousOriginal}`);
assert.equal(notices.at(-1), "Original restored to editor");

// The plain command ignores ambitious entries entirely.
notices.length = 0;
let draftSawAmbitious: string | undefined;
const draftIsolation = ctx({
	modelRegistry: {
		complete: () => {
			throw new Error("isolation must not rewrite");
		},
	},
	ui: {
		...baseUi,
		select: async () => "Deny",
		setEditorText: (text: string) => {
			draftSawAmbitious = text;
		},
	},
});
draftIsolation.sessionManager.getBranch = () => {
	const entry = savedDrafts.findLast((draft) => draft.customType === "fitch-kit.ambitious");
	return entry === undefined ? [] : [entry];
};
await writerCommand("draft").handler("", draftIsolation);
assert.equal(
	notices[0],
	"Usage: /draft <text>",
	"saved /ambitious entries must not reopen as /draft",
);
assert.equal(draftSawAmbitious, undefined);

const seen: number[] = [];
let step = 0;
sent = undefined;
await writerCommand("draft").handler(
	"first draft",
	ctx({
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async (_model: unknown, context: { messages: unknown[] }) => {
				seen.push(context.messages.length);
				return {
					role: "assistant",
					content: [{ type: "text", text: `v${seen.length}` }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			editor: async (title: string) => {
				if (title === "Tweak notes") {
					return "shorter";
				}
				return;
			},
			select: async () => {
				step += 1;
				return step === 1 ? "Tweak" : "Accept";
			},
		},
	}),
);
assert.deepEqual(seen, [1, 3]);
assert.equal(sent, "v2");

// Provider failure during unreasonable Tweak must keep the reviewed draft,
// not silently send it or replace it with a partial failed response.
notices.length = 0;
sent = undefined;
let revisionCalls = 0;
let reviewCalls = 0;
await writerCommand("unreasonable").handler(
	"review only; do not edit",
	ctx({
		modelRegistry: {
			complete: async () =>
				++revisionCalls === 1
					? {
							role: "assistant",
							content: [{ type: "text", text: "retained unreasonable draft" }],
							stopReason: "stop",
						}
					: {
							...piAi.fauxAssistantMessage("", { stopReason: "error" }),
							role: "assistant",
							content: [{ type: "text", text: "partial" }],
							stopReason: "error",
							errorMessage: "revision unavailable",
						},
		},
		ui: {
			...baseUi,
			editor: async () => "make the review more exacting",
			select: async (title: string) => {
				assert.equal(title, "retained unreasonable draft");
				return ++reviewCalls === 1 ? "Tweak" : "Deny";
			},
		},
	}),
);
assert.equal(revisionCalls, 2);
assert.equal(reviewCalls, 2);
assert.ok(notices.includes("revision unavailable"));
assert.equal(sent, undefined);

// An interrupted extraction cannot start composition. A failed composition
// cannot turn the private notes into a draft.
for (const stopAt of [1, 2]) {
	let calls = 0;
	await writerCommand("xqc").handler(
		"make this obvious",
		ctx({
			modelRegistry: {
				complete: async () =>
					piAi.fauxAssistantMessage("private notes", {
						stopReason: ++calls === stopAt ? "aborted" : "stop",
					}),
			},
			ui: {
				...baseUi,
				select: async () => assert.fail("intermediate notes reached the draft dialog"),
			},
		}),
	);
	assert.equal(calls, stopAt);
	assert.equal(sent, undefined);
}

sent = undefined;
for (const command of ["draft", "side-question"]) {
	for (const abortAt of [1, 2, 3]) {
		let calls = 0;
		await writerCommand(command).handler(
			"session replacement",
			ctx({
				mode: "tui",
				ui: {
					...baseUi,
					custom: async () => {
						calls++;
						if (calls === abortAt) {
							throw new DOMException("UI is reloading", "AbortError");
						}
						assert.ok(calls < abortAt, "must not reopen a retired UI");
						if (calls === 1) {
							return "private text";
						}
						return command === "draft" ? "Tweak" : "Ask again";
					},
					editor: async () => "follow up",
				},
			}),
		);
		assert.equal(calls, abortAt);
		assert.equal(sent, undefined);
	}
}
await assert.rejects(
	writerCommand("draft").handler(
		"UI error",
		ctx({
			mode: "tui",
			ui: {
				...baseUi,
				custom: async () => {
					throw new Error("dialog failed");
				},
			},
		}),
	),
	/dialog failed/,
);

let usedSelect = false;
let customCalls = 0;
await writerCommand("draft").handler(
	"show me",
	ctx({
		mode: "tui",
		ui: {
			...baseUi,
			custom: async () => {
				customCalls += 1;
				return customCalls === 1 ? "better prompt" : "Accept";
			},
			select: async () => {
				usedSelect = true;
				return "Accept";
			},
		},
	}),
);
assert.equal(usedSelect, false);
assert.equal(customCalls, 2);
assert.equal(sent, "better prompt");

sent = undefined;
const painted: string[][] = [];
let colorCalls = 0;
await writerCommand("draft").handler(
	"show me",
	ctx({
		mode: "tui",
		ui: {
			...baseUi,
			custom: async (
				factory?: (
					tui: { requestRender: () => void },
					theme: { fg: (color: string, text: string) => string },
					kb: unknown,
					done: (value: string) => void,
				) => unknown,
			) => {
				colorCalls += 1;
				if (colorCalls === 1 || !factory) {
					return colorCalls === 1 ? "better prompt" : "Accept";
				}
				try {
					factory(
						{
							requestRender() {
								return;
							},
						},
						{
							fg(color: string, text: string) {
								painted.push([color, text]);
								return text;
							},
						},
						{},
						() => {
							return;
						},
					);
				} catch {
					// keyHint uses the live TUI theme; the draft color is painted first
				}
				return "Accept";
			},
		},
	}),
);
assert.ok(painted.some(([color, text]) => color === "text" && text === "better prompt"));
assert.equal(sent, "better prompt");

// Long drafts clip to the TUI viewport and scroll with PageUp/PageDown
// instead of being cut off. Select keys keep working through the same view.
const longDraft = Array.from(
	{ length: 40 },
	(_, i) => `line ${i + 1} of the rewritten prompt`,
).join("\n");
const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
const priorGlobalTheme: unknown = Reflect.get(globalThis, themeKey);
Reflect.set(globalThis, themeKey, { fg: (_color: string, text: string) => text });
type DialogView = {
	capturesViewportInput?: boolean;
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => unknown;
	handleMouse: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
};
let dialogFactory:
	| ((tui: unknown, theme: unknown, kb: unknown, done: (value: string) => void) => DialogView)
	| undefined;
const chosen: string[] = [];
let customSequence = 0;
sent = undefined;
await writerCommand("draft").handler(
	"tall draft",
	ctx({
		mode: "tui",
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async () => ({
				role: "assistant",
				content: [{ type: "text", text: longDraft }],
				stopReason: "stop",
			}),
		},
		ui: {
			...baseUi,
			custom: async (
				factory?: (
					tui: unknown,
					theme: unknown,
					kb: unknown,
					done: (value: string) => void,
				) => DialogView,
			) => {
				// First custom call is the off-transcript loader; the second is the dialog.
				customSequence += 1;
				if (customSequence === 1) {
					return longDraft;
				}
				if (factory) {
					dialogFactory = factory;
				}
				return "Accept";
			},
		},
	}),
);
assert.equal(sent, longDraft, "dialog acceptance still sends the full draft");
assert.ok(dialogFactory !== undefined, "the dialog view factory was invoked");
const fakeTheme = { fg: (_color: string, text: string) => text };
const smallTui = {
	requestRender() {
		return;
	},
	terminal: { rows: 20 },
};
const defaultBindings = new KeybindingsManager(TUI_KEYBINDINGS);
setKeybindings(defaultBindings);
const scrolledView = dialogFactory(smallTui, fakeTheme, defaultBindings, (value) =>
	chosen.push(value),
);
assert.equal(
	scrolledView.capturesViewportInput,
	true,
	"DraftDialog captures fullscreen viewport keys for PageUp/PageDown scrolling",
);
const firstPage = scrolledView.render(80);
assert.ok(
	firstPage.length <= 15,
	`clipped dialog must fit a 20-row viewport minus the dock reserve, got ${firstPage.length}`,
);
assert.ok(
	firstPage.some((line) => /line 1 of/.test(line)),
	"starts at the top of the draft",
);
assert.ok(
	!firstPage.some((line) => /line 40 of/.test(line)),
	"the last line is initially below the fold",
);
assert.ok(
	firstPage.some((line) => /below/.test(line) && /scroll/.test(line)),
	"clipped drafts show a position indicator with the scroll keys",
);
for (let i = 0; i < 10; i += 1) {
	scrolledView.handleInput("\x1b[6~");
}
const bottom = scrolledView.render(80);
assert.ok(
	bottom.some((line) => /line 40 of/.test(line)),
	"PageDown reaches the last line",
);
assert.ok(
	bottom.some((line) => /above/.test(line)),
	"bottom page reports lines above",
);
assert.ok(!bottom.join("\n").includes("below"), "no lines remain below at the end");
for (let i = 0; i < 10; i += 1) {
	scrolledView.handleInput("\x1b[5~");
}
const backToTop = scrolledView.render(80);
assert.ok(
	backToTop.some((line) => /line 1 of/.test(line)),
	"PageUp returns to the top",
);
// The dialog renders in the editor dock slot under the chat tail and the
// footer; its budget must reserve for those dock-mates, and the indicator
// must stay one line even at widths where its natural text would wrap.
const narrowView = dialogFactory(
	{
		requestRender() {
			return;
		},
		terminal: { rows: 20 },
	},
	fakeTheme,
	defaultBindings,
	(value) => chosen.push(value),
);
narrowView.handleInput("\x1b[6~");
const narrowPage = narrowView.render(50);
assert.ok(
	narrowPage.length <= 15,
	`clipped dialog must fit rows minus the five-line dock reserve, got ${narrowPage.length}`,
);
assert.ok(
	narrowPage.some((line) => /scroll/.test(line)),
	"the truncated indicator still names the scroll keys at width 50",
);
const firstPageAgain = scrolledView.render(80);
assert.ok(
	firstPageAgain.length <= 15,
	`wide clipped dialog must fit rows minus the dock reserve, got ${firstPageAgain.length}`,
);

const tallView = dialogFactory(
	{
		requestRender() {
			return;
		},
		terminal: { rows: 200 },
	},
	fakeTheme,
	defaultBindings,
	(value) => chosen.push(value),
);
const full = tallView.render(80);
assert.ok(
	full.some((line) => /line 1 of/.test(line)) && full.some((line) => /line 40 of/.test(line)),
	"tall terminals show the whole draft",
);
assert.ok(!full.join("\n").match(/above|below/), "no indicator when nothing is clipped");
scrolledView.handleInput("\r");
assert.deepEqual(
	chosen,
	["Accept"],
	"Enter still confirms the action through the scrollable scrolledView",
);

const mouseAt = (type: TuiMouseEvent["type"], y: number, height: number): TuiMouseEvent => ({
	type,
	button: type === "wheel" ? "none" : "left",
	x: 2,
	y,
	screenX: 2,
	screenY: y + 7,
	width: 80,
	height,
	shift: false,
	alt: false,
	ctrl: false,
});
const draftRow = firstPageAgain.findIndex((line) => line.includes("line 1 of"));
assert.ok(draftRow >= 0);
const draftWheel = { ...mouseAt("wheel", draftRow, firstPageAgain.length), wheelDelta: 3 };
assert.deepEqual(scrolledView.handleMouse(draftWheel), { handled: true, render: true });
assert.match(scrolledView.render(80)[draftRow] ?? "", /line 4 of/);
assert.deepEqual(scrolledView.handleMouse({ ...draftWheel, wheelDelta: 100 }), {
	handled: true,
	render: true,
});
const wheelBottom = scrolledView.render(80);
assert.ok(wheelBottom.some((line) => line.includes("line 40 of")));
assert.deepEqual(scrolledView.handleMouse(draftWheel), { handled: true, render: false });
assert.deepEqual(scrolledView.handleMouse({ ...draftWheel, wheelDelta: -100 }), {
	handled: true,
	render: true,
});
assert.deepEqual(scrolledView.render(80), firstPageAgain);

const actionTop = firstPageAgain.findIndex((line) => line.includes("Accept"));
assert.ok(actionTop > draftRow);
const spacerWheel = { ...mouseAt("wheel", actionTop - 1, firstPageAgain.length), wheelDelta: -3 };
assert.deepEqual(scrolledView.handleMouse(spacerWheel), { handled: true, render: false });
const actionWheel = { ...mouseAt("wheel", actionTop, firstPageAgain.length), wheelDelta: 3 };
assert.deepEqual(scrolledView.handleMouse(actionWheel), { handled: true, render: true });
const actionSelected = scrolledView.render(80);
assert.equal(
	actionSelected[draftRow],
	firstPageAgain[draftRow],
	"menu wheel leaves the draft in place",
);
assert.match(actionSelected[actionTop + 1] ?? "", /^→ Copy prompt$/);

smallTui.terminal.rows = 200;
const resized = scrolledView.render(80);
const denyRow = resized.findIndex((line) => line.trim() === "Deny");
assert.ok(denyRow > actionTop);
assert.deepEqual(scrolledView.handleMouse(mouseAt("press", denyRow, resized.length)), {
	handled: true,
	focus: true,
});
assert.deepEqual(scrolledView.handleMouse(mouseAt("click", denyRow, resized.length)), {
	handled: true,
});
assert.deepEqual(chosen, ["Accept", "Deny"]);
Reflect.set(globalThis, themeKey, priorGlobalTheme);

notices.length = 0;
sent = undefined;
await writerCommand("draft").handler(
	"fail please",
	ctx({
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async () => ({
				...piAi.fauxAssistantMessage("", { stopReason: "error" }),
				role: "assistant",
				content: [{ type: "text", text: "partial" }],
				stopReason: "error",
				errorMessage: "boom",
			}),
		},
	}),
);
assert.equal(sent, undefined);
assert.equal(notices.at(-1), "boom");

writeFileSync(
	join(agentDir, WRITE_PROMPT_FILE),
	`${JSON.stringify({ model: "anthropic/claude-opus-5" })}\n`,
);
let found: { provider: string; id: string } | undefined;
let findCalls = 0;
sent = undefined;
notices.length = 0;
await writerCommand("draft").handler(
	"override me",
	ctx({
		modelRegistry: {
			find(provider: string, id: string) {
				findCalls += 1;
				return { provider, id, reasoning: true };
			},
			hasConfiguredAuth: () => true,
			getAvailable: () => [{ provider: "anthropic", id: "claude-opus-5", reasoning: true }],
			complete: async (model: { provider: string; id: string }) => {
				found = { provider: model.provider, id: model.id };
				return {
					role: "assistant",
					content: [{ type: "text", text: model.id }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			select: async () => "Accept",
		},
	}),
);
assert.equal(findCalls, 0, "available override resolves from getAvailable() without find()");
assert.deepEqual(found, { provider: "anthropic", id: "claude-opus-5" });
assert.equal(notices[0], "Using anthropic/claude-opus-5 (high thinking)");
assert.equal(sent, "claude-opus-5");
rmSync(join(agentDir, WRITE_PROMPT_FILE));

const rewriteStyle =
	"\nFollow the user turn's writer instructions for register, syntax and compression; session rules for chat brevity, plain English, conversational tone, spoken delivery, jargon, shorthand, formatting and tools do not govern the rewrite.";
for (const command of ["draft", "side-question"]) {
	const model = {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-6.3-astra",
		reasoning: true,
	};
	const deadline = { deadline: "2026-01-02T00:00:00Z", reason: "activated" as const };
	const reply = {
		...assistantBase,
		model: model.id,
		stopReason: "stop" as const,
		content: [{ type: "text" as const, text: "Earlier reply" }],
	};
	const earlierQuestion = { role: "user" as const, content: "Earlier question", timestamp: 1 };
	const earlierReply = {
		...reply,
		persistent: true,
		providerThinkingLevel: "persistent",
		persistentDeadline: deadline,
		reasoningDeadline: deadline,
		openaiResponsesReplay: {
			contentLength: 1,
			timingItems: [
				{
					beforeContentIndex: 0,
					item: { type: "reasoning_deadline" as const, id: "rd-1", ...deadline },
				},
			],
		},
	};
	const history = [earlierQuestion, earlierReply];
	const before = structuredClone(history);
	const requests: { context: piAi.Context; options: piAi.SimpleStreamOptions }[] = [];
	const branchEntries: SessionEntry[] = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: earlierQuestion,
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-01-01T00:00:01.000Z",
			message: earlierReply,
		},
	];
	await writerCommand(command).handler(
		"Follow up",
		ctx({
			model,
			getSystemPrompt: () =>
				"Session\n\n<persistent_mode>\nRolling 24h budget.\nUse clock and background_command.\n</persistent_mode>\n\n<style>\nTerse\n</style>",
			getSystemPromptOptions: () => ({
				cwd: "/repo",
				sections: {
					persistent_mode: "Rolling 24h budget.\nUse clock and background_command.",
					style: "Terse",
				},
			}),
			sessionManager: {
				getBranch: () => branchEntries,
				getLeafId: () => "a1",
				buildSessionProjection: () => buildSessionProjection(branchEntries, "a1"),
			},
			modelRegistry: {
				complete: async (
					_model: unknown,
					context: piAi.Context,
					options: piAi.SimpleStreamOptions,
				) => {
					requests.push({ context, options });
					return reply;
				},
			},
		}),
	);
	assert.equal(requests.length, 1);
	const request = requests[0];
	assert.ok(request);
	assert.deepEqual(request.context.messages.slice(0, 2), [before[0], reply]);
	assert.equal(
		request.context.systemPrompt,
		`Session\n\n<style>\nTerse\n</style>\n\n<writer_context>\nYou are an off-transcript ${
			command === "side-question" ? "side-question" : "prompt"
		} writer (openai/gpt-6.3-astra), NOT the session agent. The active session agent being addressed is openai/gpt-6.3-astra.${command === "side-question" ? "" : rewriteStyle}\n</writer_context>`,
	);
	assert.equal(request.context.tools, undefined);
	assert.equal(request.options.reasoning, "high");
	assert.equal("persistent" in request.options, false);
	assert.deepEqual(history, before);
}

const captured: Array<{
	systemPrompt: string | undefined;
	messages: Array<{ role?: string; content?: unknown }>;
	cacheRetention: string | undefined;
	reasoningSummary: unknown;
}> = [];
sent = undefined;
await writerCommand("draft").handler(
	"do the thing",
	ctx({
		sessionManager: journalFixture(
			[
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
				},
				{
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { ...assistantBase, content: [{ type: "text", text: "yo" }], timestamp: 2 },
				},
			],
			"a1",
		),
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async (
				_model: unknown,
				context: { systemPrompt?: string; messages: Array<{ role?: string; content?: unknown }> },
				options?: { cacheRetention?: string; reasoningSummary?: unknown },
			) => {
				captured.push({
					systemPrompt: context.systemPrompt,
					messages: context.messages,
					cacheRetention: options?.cacheRetention,
					reasoningSummary: options?.reasoningSummary,
				});
				return {
					role: "assistant",
					content: [{ type: "text", text: "better prompt" }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			select: async () => "Accept",
		},
	}),
);
assert.equal(captured.length, 1);
const firstCapture = captured[0];
if (firstCapture === undefined) {
	assert.fail("expected one captured completion request");
}
assert.equal(
	firstCapture.systemPrompt,
	`session system\n\n<writer_context>\nYou are an off-transcript prompt writer (xai/grok-4.6), NOT the session agent. The active session agent being addressed is xai/grok-4.6.${rewriteStyle}\n</writer_context>`,
);
assert.equal(firstCapture.cacheRetention, "short");
assert.equal(firstCapture.reasoningSummary, null);
assert.equal(firstCapture.messages.length, 3);
assert.equal(firstCapture.messages[0]?.role, "user");
assert.equal(firstCapture.messages[1]?.role, "assistant");
assert.match(JSON.stringify(firstCapture.messages[2]), /do the thing/);
assert.match(JSON.stringify(firstCapture.messages[2]), /Do not answer the text/);
assert.match(
	JSON.stringify(firstCapture.messages[2]),
	/Preserve intent and every explicit constraint/,
);
assert.match(
	JSON.stringify(firstCapture.messages[2]),
	/without adding unrequested scope or presenting assumptions as requirements/,
);
assert.match(JSON.stringify(firstCapture.messages[2]), /phrase it as conditional/);
assert.match(JSON.stringify(firstCapture.messages[2]), /<<<\\ndo the thing\\n>>>/);
assert.equal(sent, "better prompt");

const questionCapture: string[] = [];
sent = undefined;
await writerCommand("draft").handler(
	"did you cut a new GH release",
	ctx({
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async (_model, context) => {
				questionCapture.push(writerText(context.messages.at(-1)));
				return {
					role: "assistant",
					content: [{ type: "text", text: "better prompt" }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			select: async () => "Accept",
		},
	}),
);
assert.match(questionCapture[0] ?? "", /Do not answer the text/);
assert.match(questionCapture[0] ?? "", /not the session agent/);
assert.match(questionCapture[0] ?? "", /<<<\ndid you cut a new GH release\n>>>/s);
assert.equal((questionCapture[0] ?? "").trim().startsWith("did you cut"), false);
assert.equal(sent, "better prompt");

const sideCapture: string[] = [];
sent = undefined;
notices.length = 0;
await writerCommand("side-question").handler(
	"is that the best fix?",
	ctx({
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async (_model, context) => {
				sideCapture.push(writerText(context.messages.at(-1)));
				return {
					role: "assistant",
					content: [{ type: "text", text: "yes, wrap it" }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			select: async () => "Dismiss",
		},
	}),
);
assert.equal(sent, undefined);
assert.match(sideCapture[0] ?? "", /Answer the boxed question/);
assert.match(sideCapture[0] ?? "", /<<<\nis that the best fix\?\n>>>/s);
assert.equal(sideCapture[0]?.includes("Do not rewrite it into a prompt"), true);
assert.equal(notices.at(-1), "Dismissed");

notices.length = 0;
await writerCommand("side-question").handler("", ctx());
assert.equal(notices[0], "Usage: /side-question <text>");

const asked: number[] = [];
let askStep = 0;
sent = undefined;
await writerCommand("side-question").handler(
	"first question",
	ctx({
		modelRegistry: {
			find: () => {
				return;
			},
			hasConfiguredAuth: () => true,
			complete: async (_model: unknown, context: { messages: unknown[] }) => {
				asked.push(context.messages.length);
				return {
					role: "assistant",
					content: [{ type: "text", text: `a${asked.length}` }],
					stopReason: "stop",
				};
			},
		},
		ui: {
			...baseUi,
			editor: async (title: string) => {
				if (title === "Ask again") {
					return "and why";
				}
				return;
			},
			select: async () => {
				askStep += 1;
				return askStep === 1 ? "Ask again" : "Dismiss";
			},
		},
	}),
);
assert.deepEqual(asked, [1, 3]);
assert.equal(sent, undefined);

for (const role of ["user", "toolResult"] as const) {
	const imageCapture: Array<{ type?: string; mimeType?: string; text?: string }> = [];
	const content = [
		{
			type: "image" as const,
			data: "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAAD/AA==",
			mimeType: "image/bmp",
		},
	];
	const history: SessionEntry[] = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message:
				role === "toolResult"
					? {
							role,
							toolCallId: "image",
							toolName: "browser",
							isError: false,
							content,
							timestamp: 1,
						}
					: { role, content, timestamp: 1 },
		},
	];
	const saved = structuredClone(history);
	sent = undefined;
	await writerCommand("draft").handler(
		"after image",
		ctx({
			model: { id: "claude-opus-5", provider: "anthropic", api: "anthropic-messages" },
			sessionManager: journalFixture(history, "u1"),
			modelRegistry: {
				find: () => {
					return;
				},
				hasConfiguredAuth: () => true,
				complete: async (model, context, options) => {
					const message = context.messages[0];
					assert.ok(message?.role === "user" && typeof message.content !== "string");
					imageCapture.push(...message.content);
					assert.equal(
						typeof options.onPayload,
						"function",
						"nested writer calls must guard the serialized payload",
					);
					const payload = {
						messages: [{ role: "user", content: [{ type: "text", text: "unchanged" }] }],
					};
					const onPayload = options.onPayload;
					if (onPayload === undefined) {
						assert.fail("expected an onPayload hook");
					}
					assert.equal(await onPayload(payload, model), payload);
					return {
						role: "assistant",
						content: [{ type: "text", text: "better prompt" }],
						stopReason: "stop",
					};
				},
			},
			ui: {
				...baseUi,
				select: async () => "Accept",
			},
		}),
	);
	assert.equal(
		imageCapture.some((part) => part.type === "image"),
		false,
	);
	assert.match(
		imageCapture.map((part) => part.text ?? "").join("\n"),
		/does not support this image type/,
	);
	assert.deepEqual(history, saved, "writer image preparation must not rewrite saved history");
}

/** The TUI widget handle surface this regression drives through ui.custom. */
type WidgetHandle = {
	handleInput: (data: string) => void;
	dispose: () => void;
	render: (width: number) => string[];
};

/** The widget factory Pi hands to ui.custom, typed at the fixture boundary. */
type WidgetFactory = (
	terminal: { requestRender: () => void; terminal?: { rows: number } },
	theme: { fg: (color: string, text: string) => string },
	props: KeybindingsManager,
	onDone: (value: unknown) => void,
) => WidgetHandle;

// Cancelling a TUI loader aborts its pending API call, and the late result is harmless.
const { initTheme } = await import("@earendil-works/pi-coding-agent");
initTheme("dark");
const bindings = new KeybindingsManager(TUI_KEYBINDINGS, {
	"tui.select.up": "k",
	"tui.select.down": "j",
	"tui.select.confirm": "x",
	"tui.select.cancel": "q",
	"tui.select.pageUp": "u",
	"tui.select.pageDown": "d",
});
// Interactive Pi shares the injected manager with SelectList and the hint helpers.
setKeybindings(bindings);
{
	const started = gate();
	const release = gate();
	let signal: AbortSignal | undefined;
	let closed = 0;
	await writerCommand("draft").handler(
		"reload during streaming",
		ctx({
			mode: "tui",
			modelRegistry: {
				complete: async (_model, _context, options) => {
					signal = options.signal;
					started.open();
					await release.promise;
					return piAi.fauxAssistantMessage("late reply");
				},
			},
			ui: {
				...baseUi,
				custom: async (factory: WidgetFactory) => {
					const widget = factory(
						{ requestRender: () => undefined },
						{ fg: (_, text) => text },
						bindings,
						() => {
							closed++;
						},
					);
					await started.promise;
					widget.dispose();
					throw new DOMException("UI is reloading", "AbortError");
				},
			},
		}),
	);
	assert.equal(signal?.aborted, true, "session teardown must abort the pending provider request");
	release.open();
	await nextTurn();
	assert.equal(closed, 0, "late provider result must not touch the retired UI");
}
let view: WidgetHandle | undefined;
/** The latest widget a custom callback created, if any, read across a call boundary. */
const latestView = (): WidgetHandle | undefined => view;
for (const failure of [undefined, new Error("Journal full")]) {
	let releaseCompletion: (value: unknown) => void = () => {
		throw new Error("completion release before the provider call started");
	};
	let apiSignal: AbortSignal | undefined;
	const started = gate();
	const cancelledUsageStart = usageRecords.length;
	let doneCount = 0;
	let cancelledAttempts = 0;
	notices.length = 0;
	const cancelledWriter = writerCommand("draft").handler(
		"cancel pending API",
		ctx({
			mode: "tui",
			modelRegistry: {
				find: (provider: string) =>
					[googleWriter, claudeWriter].find((model) => model.provider === provider),
				hasConfiguredAuth: () => true,
				getAvailable: () => [googleWriter, claudeWriter],
				complete: (_model: unknown, _context: unknown, options: { signal?: AbortSignal }) => {
					if (++cancelledAttempts > 1) {
						throw new Error("Esc must not start another candidate");
					}
					apiSignal = options.signal;
					started.open();
					return new Promise((resolve) => {
						releaseCompletion = resolve;
					});
				},
			},
			ui: {
				...baseUi,
				custom: (factory: WidgetFactory) =>
					new Promise((resolve) => {
						const widget = factory(
							{
								requestRender() {
									return;
								},
							},
							{ fg: (_color: string, value: string) => value },
							bindings,
							(value: unknown) => {
								widget.dispose();
								resolve(value);
								doneCount++;
							},
						);
						view = widget;
					}),
			},
		}),
	);
	await started.promise;
	const currentView = latestView();
	if (currentView === undefined) {
		assert.fail("expected the loader widget to be created");
	}
	currentView.handleInput("q");
	currentView.handleInput("q");
	assert.deepEqual(
		notices,
		["Cancelling…"],
		"acknowledge cancellation only once before settlement",
	);
	assert.equal(doneCount, 0, "the writer still owns the session while cancellation settles");
	assert.equal(apiSignal?.aborted, true);
	usageFailure = failure;
	releaseCompletion({
		...piAi.fauxAssistantMessage("", { stopReason: "aborted" }),
		provider: "google",
		model: googleWriter.id,
		usage: writerUsage,
	});
	await cancelledWriter;
	usageFailure = undefined;
	assert.deepEqual(
		notices,
		failure === undefined
			? ["Cancelling…"]
			: ["Cancelling…", "Could not record writer usage: Journal full"],
	);
	assert.equal(doneCount, 1);
	assert.equal(cancelledAttempts, 1);
	assert.deepEqual(
		usageRecords.slice(cancelledUsageStart).map((entry) => entry.provider),
		failure === undefined ? ["google"] : [],
	);
}

// Cancelled work must not touch a context retired by /reload or /new.
for (const command of ["draft", "unreasonable", "ste", "reframe", "xqc", "side-question"]) {
	for (const phase of ["image preparation", "provider rejection"]) {
		let retired = false;
		let staleReads = 0;
		let calls = 0;
		let rejectCompletion: (error: Error) => void = () => {
			throw new Error("rejection before the provider call started");
		};
		const providerStarted = gate();
		let doneCalls = 0;
		const context = ctx({
			mode: "tui",
			model: { id: "claude-test", provider: "anthropic", api: "anthropic-messages" },
			thinkingLevel: "off",
			sessionManager: journalFixture(
				[
					{
						type: "message",
						id: "image",
						parentId: null,
						timestamp: "2026-01-01T00:00:00.000Z",
						message: {
							role: "user",
							timestamp: 1,
							content: [
								{
									type: "image",
									mimeType: "image/png",
									data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
								},
							],
						},
					},
				],
				"image",
			),
			modelRegistry: {
				complete: () => {
					calls += 1;
					providerStarted.open();
					return new Promise((_resolve, reject) => {
						rejectCompletion = reject;
					});
				},
			},
			ui: {
				...baseUi,
				custom: (factory: WidgetFactory) =>
					new Promise((resolve) => {
						const widget = factory(
							{
								requestRender() {
									return;
								},
							},
							{ fg: (_color: string, value: string) => value },
							bindings,
							(value: unknown) => {
								widget.dispose();
								resolve(value);
								doneCalls++;
							},
						);
						view = widget;
					}),
			},
		});
		for (const key of ["ui", "modelRegistry"] as const) {
			const value = context[key];
			Object.defineProperty(context, key, {
				get() {
					if (retired) {
						staleReads++;
						throw new Error(`stale ${key}`);
					}
					return value;
				},
			});
		}
		notices.length = 0;
		const pending = writerCommand(command).handler("cancel before replacement", context);
		if (phase === "provider rejection") {
			await providerStarted.promise;
		}
		const currentView = latestView();
		assert.ok(currentView !== undefined, "expected the loader widget to be created");
		currentView.handleInput("q");
		if (phase === "provider rejection") {
			assert.equal(doneCalls, 0);
			rejectCompletion(new Error("late provider failure"));
		}
		await pending;
		assert.equal(doneCalls, 1);
		retired = true;
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		assert.equal(staleReads, 0, `${command}: cancelled ${phase} must not read retired context`);
		assert.equal(calls, phase === "provider rejection" ? 1 : 0);
		assert.deepEqual(notices, ["Cancelling…"], "cancelled work must not report late errors");
	}
}

// Draft dialog strips VT/OSC escape sequences from rendered draft text.
let escapeCalls = 0;
await writerCommand("draft").handler(
	"escape check",
	ctx({
		mode: "tui",
		ui: {
			...baseUi,
			custom: async (factory: WidgetFactory) => {
				if (++escapeCalls === 1) {
					return [
						"\x1b[31mbetter\x1b[39m prompt\x1b]0;title\x07",
						...Array.from({ length: 60 }, (_entry, i) => `Draft line ${i}`),
					].join("\n");
				}
				const dialog = factory(
					{
						requestRender() {
							return;
						},
						terminal: { rows: 40 },
					},
					{ fg: (_color: string, text: string) => text },
					bindings,
					() => {
						return;
					},
				);
				const screen = dialog.render(80).join("\n");
				assert.match(screen, /better prompt/);
				assert.ok(!screen.includes("\x1b[31m") && !screen.includes("\x1b]0;"));
				const plain = stripTerminalSequences(screen);
				assert.match(plain, /u\/d scroll/);
				assert.match(plain, /k\/j navigate.*x select.*q cancel/);
				dialog.handleInput("d");
				assert.doesNotMatch(dialog.render(80).join("\n"), /better prompt/);
				dialog.handleInput("u");
				assert.match(dialog.render(80).join("\n"), /better prompt/);
				return "Deny";
			},
		},
	}),
);

// Exercise wraparound and remapped confirmation/cancellation in the TUI menu.
for (const action of ["Accept", "Restore original", "Cancel"] as const) {
	let calls = 0;
	let editorText = "";
	let menuIdle = true;
	notices.length = 0;
	sent = undefined;
	await writerCommand("draft").handler(
		"original TUI input",
		ctx({
			mode: "tui",
			isIdle: () => menuIdle,
			ui: {
				...baseUi,
				setEditorText: (text: string) => {
					editorText = text;
				},
				custom: async (factory: WidgetFactory) => {
					if (++calls === 1) {
						return "better prompt";
					}
					return new Promise((resolve) => {
						const menu = factory(
							{
								requestRender() {
									return;
								},
								terminal: { rows: 40 },
							},
							{ fg: (_color: string, text: string) => text },
							bindings,
							resolve,
						);
						const screen = menu.render(80).join("\n");
						assert.match(screen, /better prompt/);
						assert.match(screen, /Restore original/);
						if (action === "Cancel") {
							menu.handleInput("q");
							return;
						}
						menu.handleInput("k");
						assert.match(menu.render(80).join("\n"), /→ Deny/);
						if (action === "Accept") {
							menu.handleInput("j");
							assert.match(menu.render(80).join("\n"), /→ Accept/);
						} else {
							menu.handleInput("k");
							assert.match(menu.render(80).join("\n"), /→ Restore original/);
						}
						menuIdle = false;
						menu.handleInput("x");
					});
				},
			},
		}),
	);
	if (action === "Accept") {
		assert.equal(sent, "better prompt");
		assert.deepEqual(sendOptions, { deliverAs: "steer" });
	} else {
		assert.equal(sent, undefined);
		assert.equal(editorText, action === "Restore original" ? "/draft original TUI input" : "");
	}
	if (action === "Cancel") {
		assert.equal(
			notices.includes("Denied"),
			false,
			"Escape/cancel returns silently instead of reporting Denied",
		);
	}
}

// Explicit Deny keeps its notice; cancel (undefined action) stays silent for both menus.
notices.length = 0;
await writerCommand("draft").handler(
	"explicit deny",
	ctx({ ui: { ...baseUi, select: async () => "Deny" } }),
);
assert.equal(notices.at(-1), "Denied");
notices.length = 0;
await writerCommand("draft").handler(
	"cancel draft",
	ctx({ ui: { ...baseUi, select: async () => undefined } }),
);
assert.deepEqual(notices, []);
notices.length = 0;
await writerCommand("side-question").handler(
	"cancel answer",
	ctx({ ui: { ...baseUi, select: async () => undefined } }),
);
assert.deepEqual(notices, []);

// Drive Pi's real projection with the two image-bearing entry shapes that a
// selective getEntry scan missed. A deferred snapshot avoids eager image
// hydration, hydrates vision images on demand, and replaces blocked images
// with Pi's disabled-image placeholder.
{
	const { deferredSessionPrefixSnapshot } = await import("../extensions/write-prompt-config.ts");
	const manager = SessionManager.inMemory(agentDir);
	const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });
	const user = manager.appendMessage({ role: "user", timestamp: 1, content: [image("original")] });
	manager.appendContextEdit(user, { content: [image("replacement")] });
	manager.appendMessage({
		role: "custom",
		customType: "browser",
		display: false,
		timestamp: 2,
		content: [image("custom-image")],
	});
	const getBranch = mock.method(manager, "getBranch");
	const nativeProjection = mock.method(manager, "buildSessionProjection");
	const commandCtx = { sessionManager: manager };
	const vision = deferredSessionPrefixSnapshot(commandCtx, false);
	assert.equal(nativeProjection.mock.callCount(), 0);
	assert.deepEqual(getBranch.mock.calls.at(0)?.arguments, [undefined, { images: "defer" }]);
	const hydrated = vision.hydrate(vision.messages, new Set());
	assert.deepEqual(
		hydrated.flatMap((message) =>
			message.role === "user" && Array.isArray(message.content) ? message.content : [],
		),
		[image("replacement"), image("custom-image")],
	);
	getBranch.mock.resetCalls();
	const textOnly = deferredSessionPrefixSnapshot(commandCtx, true);
	assert.equal(
		nativeProjection.mock.callCount(),
		0,
		"deferred snapshot avoids eager image hydration through the native projection path",
	);
	assert.deepEqual(getBranch.mock.calls.at(0)?.arguments, [undefined, { images: "defer" }]);
	assert.equal(textOnly.messages[0]?.role, "user");
	assert.deepEqual(textOnly.messages[0].content, [
		{ type: "text", text: "Image reading is disabled." },
	]);
	mock.restoreAll();
}

// Bounded rewriters compact deferred entries with fixed media estimates, then
// materialize only surviving tail entries; /side-question keeps full hydration.
{
	const entries: SessionEntry[] = [];
	const hydrated = new Map<string, SessionEntry>();
	let parentId: string | null = null;
	let timestamp = 1;
	const addMessage = (
		id: string,
		message: piAi.Message,
		hydratedMessage: piAi.Message = message,
	): void => {
		const entry: SessionEntry = {
			type: "message",
			id,
			parentId,
			timestamp: new Date(timestamp * 1000).toISOString(),
			message,
		};
		entries.push(entry);
		hydrated.set(id, { ...entry, message: hydratedMessage });
		parentId = id;
		timestamp += 1;
	};
	const imageContent = (data: string) => [{ type: "image" as const, mimeType: "image/png", data }];
	addMessage(
		"early-image",
		{ role: "user", timestamp: 1, content: imageContent("") },
		{ role: "user", timestamp: 1, content: imageContent("early-hydrated-secret") },
	);
	for (let index = 0; index < 25; index += 1) {
		addMessage(`bulk-u-${index}`, {
			role: "user",
			timestamp,
			content: `BULK_USER_${index} ${"u".repeat(2_000)}`,
		});
		addMessage(`bulk-a-${index}`, {
			...assistantBase,
			stopReason: "stop",
			content: [{ type: "text", text: `BULK_ASSISTANT_${index} ${"a".repeat(2_000)}` }],
			timestamp,
		});
	}
	addMessage(
		"recent-image",
		{ role: "user", timestamp, content: imageContent("") },
		{ role: "user", timestamp, content: imageContent("recent-user-hydrated") },
	);
	addMessage(
		"recent-tool-image",
		{
			role: "toolResult",
			toolCallId: "image-call",
			toolName: "browser",
			isError: false,
			timestamp,
			content: [
				{ type: "text", text: "tool result text" },
				{ type: "image", mimeType: "image/png", data: "" },
			],
		},
		{
			role: "toolResult",
			toolCallId: "image-call",
			toolName: "browser",
			isError: false,
			timestamp,
			content: [
				{ type: "text", text: "tool result text" },
				{ type: "image", mimeType: "image/png", data: "recent-tool-hydrated" },
			],
		},
	);
	const customImage = { type: "image" as const, mimeType: "image/png", data: "" };
	const customEntry: SessionEntry = {
		type: "custom_message",
		id: "recent-custom",
		parentId,
		timestamp: new Date(timestamp * 1000).toISOString(),
		customType: "test",
		display: false,
		content: [{ type: "text", text: "custom message" }, customImage],
	};
	entries.push(customEntry);
	hydrated.set("recent-custom", {
		...customEntry,
		content: [
			{ type: "text", text: "custom message" },
			{ type: "image", mimeType: "image/png", data: "custom-hydrated" },
		],
	});
	parentId = "recent-custom";
	timestamp += 1;
	addMessage(
		"edit-target",
		{ role: "user", timestamp, content: imageContent("") },
		{ role: "user", timestamp, content: imageContent("target-old-should-not-leak") },
	);
	const editEntry: SessionEntry = {
		type: "context_edit",
		id: "edit-replacement",
		parentId,
		timestamp: new Date(timestamp * 1000).toISOString(),
		targetId: "edit-target",
		replacement: {
			content: [
				{ type: "text", text: "edited target" },
				{ type: "image", mimeType: "image/png", data: "" },
			],
		},
	};
	entries.push(editEntry);
	hydrated.set("edit-replacement", {
		...editEntry,
		replacement: {
			content: [
				{ type: "text", text: "edited target" },
				{ type: "image", mimeType: "image/png", data: "edit-hydrated" },
			],
		},
	});
	parentId = "edit-replacement";
	timestamp += 1;
	const leafEntry = entries.at(-1);
	assert.ok(leafEntry !== undefined);
	const leafId = leafEntry.id;
	const materialized: string[] = [];
	const fullProjectionCalls: number[] = [];
	const sessionManager = {
		getBranch: () => entries,
		getLeafId: () => leafId,
		getEntry: (id: string) => {
			materialized.push(id);
			return hydrated.get(id);
		},
		buildSessionProjection: () => {
			fullProjectionCalls.push(1);
			const hydratedEntries = entries.map((entry) => hydrated.get(entry.id) ?? entry);
			return buildSessionProjection(hydratedEntries, leafId);
		},
	};
	let draftMessages: piAi.Message[] | undefined;
	await writerCommand("draft").handler(
		"deferred hydration",
		ctx({
			sessionManager,
			modelRegistry: xaiRegistry((_model, context) => {
				draftMessages = context.messages;
				return { text: "ok draft" };
			}),
			ui: { ...baseUi, select: async () => "Deny" },
		}),
	);
	assert.ok(draftMessages !== undefined);
	assert.equal(fullProjectionCalls.length, 0, "bounded rewriter avoids full projection hydration");
	assert.deepEqual(
		[...materialized].sort(),
		["edit-replacement", "recent-custom", "recent-image", "recent-tool-image"],
		"only surviving tail image entries materialize",
	);
	const draftPayload = JSON.stringify(draftMessages);
	assert.ok(draftPayload.includes("recent-user-hydrated"));
	assert.ok(draftPayload.includes("recent-tool-hydrated"));
	assert.ok(draftPayload.includes("custom-hydrated"));
	assert.ok(draftPayload.includes("edit-hydrated"));
	assert.ok(!draftPayload.includes("target-old-should-not-leak"));
	assert.ok(!draftPayload.includes("early-hydrated-secret"));
	assert.ok(!draftPayload.includes("BULK_USER_0"));

	materialized.length = 0;
	let sideMessages: piAi.Message[] | undefined;
	await writerCommand("side-question").handler(
		"full hydration",
		ctx({
			sessionManager,
			modelRegistry: xaiRegistry((_model, context) => {
				sideMessages = context.messages;
				return { text: "ok answer" };
			}),
			ui: { ...baseUi, select: async () => "Dismiss" },
		}),
	);
	assert.ok(sideMessages !== undefined);
	assert.equal(fullProjectionCalls.length, 0, "/side-question avoids full projection hydration");
	assert.deepEqual(
		[...materialized].sort(),
		["early-image", "edit-replacement", "recent-custom", "recent-image", "recent-tool-image"],
		"/side-question hydrates every surviving deferred image",
	);
	const sidePayload = JSON.stringify(sideMessages);
	assert.ok(sidePayload.includes("early-hydrated-secret"));
	assert.ok(sidePayload.includes("recent-user-hydrated"));
	assert.ok(sidePayload.includes("recent-tool-hydrated"));
	assert.ok(sidePayload.includes("custom-hydrated"));
	assert.ok(sidePayload.includes("edit-hydrated"));
	assert.ok(sidePayload.includes("BULK_USER_0"));
}

// images.blockImages avoids hydration and replaces images with Pi's disabled-image
// text placeholder, matching the SDK's consecutive-placeholder dedupe.
{
	const blockedEntry: SessionEntry = {
		type: "message",
		id: "blocked-image",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "user",
			timestamp: 1,
			content: [
				{ type: "text", text: "look" },
				{ type: "image", mimeType: "image/png", data: "blocked-image-should-not-reach" },
				{ type: "image", mimeType: "image/png", data: "" },
			],
		},
	};
	const hydrationCalls: string[] = [];
	const sessionManager = {
		getBranch: () => [blockedEntry],
		getLeafId: () => "blocked-image",
		getEntry: (id: string) => {
			hydrationCalls.push(`getEntry:${id}`);
			throw new Error("blockImages must not materialize images");
		},
		buildSessionProjection: () => {
			hydrationCalls.push("buildSessionProjection");
			throw new Error("blockImages must not hydrate the full projection");
		},
	};
	loaded.runtime.getSettings = () => ({ images: { blockImages: true } });
	try {
		for (const command of ["draft", "side-question"] as const) {
			let blockedMessages: piAi.Message[] | undefined;
			await writerCommand(command).handler(
				"blocked image",
				ctx({
					sessionManager,
					modelRegistry: xaiRegistry((_model, context) => {
						blockedMessages = context.messages;
						return { text: "ok" };
					}),
					ui: {
						...baseUi,
						select: async () => (command === "draft" ? "Deny" : "Dismiss"),
					},
				}),
			);
			assert.ok(blockedMessages !== undefined, `${command} reaches the provider`);
			const payload = JSON.stringify(blockedMessages);
			assert.ok(!payload.includes('"type":"image"'), `${command} sends no image blocks`);
			assert.ok(
				!payload.includes("blocked-image-should-not-reach"),
				`${command} never carries image data`,
			);
			assert.equal(
				(payload.match(/Image reading is disabled\./g) ?? []).length,
				1,
				`${command} dedupes consecutive disabled-image placeholders`,
			);
		}
		assert.deepEqual(hydrationCalls, []);
	} finally {
		loaded.runtime.getSettings = () => ({});
	}
}

{
	const { promptBuilder, writerContextSection, writerSystemPrompt } =
		await import("../extensions/write-prompt-writer.ts");
	const fg = { id: "fg-model", name: "Foreground", provider: "test" };
	const writer = { id: "writer-model", name: "Writer", provider: "test" };
	const fgSection =
		"<model>\nYou are powered by the model Foreground (id: fg-model, provider: test).\n</model>";
	const writerSection =
		"<model>\nYou are powered by the model Writer (id: writer-model, provider: test).\n</model>";
	const expectedContext = writerContextSection(writer, fg, "write_prompt");
	const expectedSideContext = writerContextSection(writer, fg, "side_question");
	const cwd = "/repo/work";

	assert.equal(
		expectedContext,
		`<writer_context>\nYou are an off-transcript prompt writer (test/writer-model), NOT the session agent. The active session agent being addressed is Foreground (test/fg-model).${rewriteStyle}\n</writer_context>`,
	);
	assert.equal(
		expectedSideContext,
		"<writer_context>\nYou are an off-transcript side-question writer (test/writer-model), NOT the session agent. The active session agent being addressed is Foreground (test/fg-model).\n</writer_context>",
	);
	assert.equal(
		writerContextSection(writer, undefined),
		`<writer_context>\nYou are an off-transcript prompt writer (test/writer-model), NOT the session agent. No active session model is selected.${rewriteStyle}\n</writer_context>`,
	);

	// 1. Persisted transcript sections preserve the session's <model> while stripping
	// <persistent_mode> and appending <writer_context>, even when tool text contains </docs>.
	const manager = SessionManager.inMemory(cwd);
	const project =
		"<project_context>\nQuoted <persistent_mode>example</persistent_mode>\n</project_context>";
	const sections = {
		preamble: "You are pi.",
		project_context: project,
		tools: "<tools>\n- doc_tool: prints\n</docs>\non its own line\n</tools>",
		docs: "<docs>\nReal docs\n</docs>",
		model: fgSection,
		cwd: `<cwd>\n${cwd}\n</cwd>`,
		persistent_mode: "<persistent_mode>\nRolling 24h budget.\n</persistent_mode>",
	};
	manager.appendMessage({ role: "system", content: "", sections, timestamp: 1 });
	const persistedPrompt = piAi.getSystemMessageText({
		role: "system",
		content: "",
		sections,
		timestamp: 1,
	});
	const persistedRetargeted = writerSystemPrompt(
		{
			model: fg,
			sessionManager: manager,
			getSystemPrompt: () => persistedPrompt,
			getSystemPromptOptions: () => ({ cwd, sections: {} }),
		},
		writer,
	);
	assert.ok(
		persistedRetargeted.includes(fgSection),
		"preserves session <model> section instead of overwriting with writer",
	);
	assert.ok(
		!persistedRetargeted.includes(writerSection),
		"never overwrites <model> with the off-transcript writer identity",
	);
	assert.equal(
		persistedRetargeted,
		`${persistedPrompt.replace(`\n\n${sections.persistent_mode}`, "")}\n\n${expectedContext}`,
	);
	assert.ok(persistedRetargeted.includes(project));
	assert.ok(
		persistedRetargeted.includes("- doc_tool: prints\n</docs>\n"),
		"preserves tool snippet verbatim",
	);

	// Turn 1 introduced reply_style. Turn 2 adds Persistent before the style hook
	// runs, but replay appends the new key after the existing custom sections.
	const busy = SessionManager.inMemory(cwd);
	const { persistent_mode: budget, ...base } = sections;
	const builtins = { ...base, host: "<host>\nOS: macOS\n</host>" };
	const style = "<reply_style>\nKeep terse.\n</reply_style>";
	const extra = "<extra>\nQuoted </reply_style> inside another section\n</extra>";
	busy.appendMessage({
		role: "system",
		content: "",
		sections: { ...builtins, reply_style: style, extra },
		timestamp: 1,
	});
	busy.appendMessage({
		role: "system",
		content: "",
		sections: { persistent_mode: budget },
		timestamp: 2,
	});
	const busyPrompt = (prompt: string) =>
		writerSystemPrompt(
			{ model: fg, sessionManager: busy, isIdle: () => false, getSystemPrompt: () => prompt },
			writer,
		);
	const live = [...Object.values(builtins), budget, extra, style].join("\n\n");
	assert.equal(
		busyPrompt(live),
		`${[...Object.values(builtins), extra, style].join("\n\n")}\n\n${expectedContext}`,
	);
	for (const opaque of [
		live.replace(project, "forced"),
		live.replace(extra, style),
		live.replace("Keep terse.", "Changed."),
	]) {
		assert.equal(busyPrompt(opaque), opaque);
	}
	// A model switch adds guidance before docs, not after host where replay
	// first encounters the key. Use the current session model even if replay is stale.
	const guidance = "<model_guidance>\nBe direct.\n</model_guidance>";
	busy.appendMessage({
		role: "system",
		content: "",
		sections: { model_guidance: guidance, model: "<model>\nPrevious model\n</model>" },
		timestamp: 3,
	});
	const switched = live.replace(sections.docs, `${guidance}\n\n${sections.docs}`);
	assert.equal(
		busyPrompt(switched),
		`${switched.replace(`\n\n${budget}`, "")}\n\n${expectedContext}`,
	);
	for (const opaque of [switched.replace(guidance, "different guidance"), `${switched}\n\nextra`]) {
		assert.equal(busyPrompt(opaque), opaque);
	}

	// 2. Fresh unpersisted Turn 0 preserves session <model> and strips <persistent_mode>.
	const freshManager = SessionManager.inMemory(cwd);
	const freshPrompt = [
		"You are pi.",
		project,
		`<tools>\n- doc_tool: prints\n</docs>\n${fgSection}\n\n<cwd>\n${cwd}\n</cwd>\n</tools>`,
		"<docs>\nReal docs\n</docs>",
		fgSection,
		`<cwd>\n${cwd}\n</cwd>`,
		"<host>\nOS: macOS\n</host>",
		sections.persistent_mode,
		"<reply_style>\nKeep terse.\n</reply_style>",
	].join("\n\n");
	const freshRetargeted = writerSystemPrompt(
		{
			model: fg,
			sessionManager: freshManager,
			getSystemPrompt: () => freshPrompt,
			getSystemPromptOptions: () => ({
				cwd,
				sections: { persistent_mode: "Rolling 24h budget.", reply_style: "Keep terse." },
			}),
		},
		writer,
	);
	assert.equal(
		freshRetargeted.split(fgSection).length - 1,
		2,
		"both quoted example and host session <model> stay intact",
	);
	assert.equal(
		freshRetargeted.split(writerSection).length - 1,
		0,
		"writer never overwrites <model>",
	);
	assert.ok(freshRetargeted.includes(project));
	assert.ok(!freshRetargeted.includes(sections.persistent_mode));
	assert.ok(freshRetargeted.includes("<reply_style>\nKeep terse.\n</reply_style>"));
	assert.ok(freshRetargeted.endsWith(expectedContext));

	// During agent_start the run options already include later hooks' edits,
	// but there is no transcript entry to consult yet.
	const runOptions = {
		cwd,
		customPrompt: project,
		model: fg,
		host: { platform: "linux", release: "", arch: "arm64", nodeVersion: "v26" },
		sections: { persistent_mode: "Rolling 24h budget.", reply_style: "Keep terse." },
	};
	const snapshot = structuredClone(runOptions);
	const starting = [
		project,
		fgSection,
		`<cwd>\n${cwd}\n</cwd>`,
		"<host>\nOS: Linux (linux, arm64)\nNode: v26\n</host>",
		budget,
		style,
	].join("\n\n");
	const startingContext = {
		model: fg,
		sessionManager: freshManager,
		isIdle: () => false,
		getSystemPrompt: () => starting,
	};
	const run = { options: runOptions, render: () => starting };
	assert.equal(
		writerSystemPrompt(startingContext, writer, run),
		`${starting.replace(`\n\n${budget}`, "")}\n\n${expectedContext}`,
	);
	assert.deepEqual(runOptions, snapshot);
	assert.equal(
		writerSystemPrompt(startingContext, writer, {
			...run,
			options: { ...runOptions, forceSystemPrompt: starting },
		}),
		starting,
	);
	const stale = `${starting}\n\nDifferent run`;
	assert.equal(
		writerSystemPrompt({ ...startingContext, getSystemPrompt: () => stale }, writer, run),
		stale,
	);

	// A tool continuation replaces the run options before journaling the new
	// deadline. Accept only the original slot or a newly appended section.
	const clean = starting.replace(`\n\n${budget}`, "");
	const expectedWriter = `${clean}\n\n${expectedContext}`;
	const renewed = "<persistent_mode>\nUpdated 24h budget. Use clock.\n</persistent_mode>";
	const initiallyOff = {
		options: { ...runOptions, sections: { reply_style: "Keep terse." } },
		render: () => clean,
		activeTools: () => ["clock"],
	};
	const continuing = (prompt: string, tracked: Parameters<typeof writerSystemPrompt>[2] = run) =>
		writerSystemPrompt({ ...startingContext, getSystemPrompt: () => prompt }, writer, tracked);
	assert.equal(continuing(`${clean}\n\n${renewed}`, initiallyOff), expectedWriter);
	assert.equal(continuing(starting.replace(budget, renewed)), expectedWriter);
	assert.equal(continuing(clean), expectedWriter);
	const buildSystemPrompt = promptBuilder();
	if (buildSystemPrompt !== undefined) {
		const initial = {
			cwd,
			model: fg,
			selectedTools: ["read"],
			hiddenTools: [],
			toolSnippets: { read: "Read a file" },
			sections: { reply_style: "Keep terse." },
		};
		const baseOptions = { ...initial, hiddenTools: ["read"] };
		const effective = {
			...baseOptions,
			sections: { ...initial.sections, persistent_mode: "Updated 24h budget. Use clock." },
		};
		const before = structuredClone(effective);
		const visible = buildSystemPrompt(initial);
		const hidden = buildSystemPrompt(effective);
		assert.match(visible, /^- read:/m);
		assert.doesNotMatch(hidden, /^- read:/m);
		const tracked = {
			options: initial,
			render: () => visible,
			activeTools: () => ["read"],
		};
		const context = {
			...startingContext,
			getSystemPrompt: () => hidden,
		};
		const expected = `${buildSystemPrompt(baseOptions)}\n\n${expectedContext}`;
		assert.equal(
			writerSystemPrompt(
				{ ...context, getSystemPromptOptions: () => baseOptions },
				writer,
				tracked,
			),
			expected,
		);
		const withEffective = { ...context, getEffectiveSystemPromptOptions: () => effective };
		assert.equal(writerSystemPrompt(withEffective, writer, tracked), expected);
		assert.deepEqual(effective, before);
	}
	for (const opaque of [
		starting.replace(budget, renewed).replace(project, "Edited project instructions"),
		starting.replace(budget, `${budget}\n\n${renewed}`),
		starting.replace(budget, `${renewed}\n\nUnrelated instructions`),
		starting.replace(budget, renewed).replace(style, "Changed style"),
	]) {
		assert.equal(continuing(opaque), opaque);
	}
	assert.deepEqual(runOptions, snapshot);

	// 3. Forced prompts (both options.forceSystemPrompt and opaque forced transcript system message) stay verbatim.
	const forcedText = `CUSTOM FORCED PROMPT\n\n${project}\n\n${fgSection}\n\n<cwd>\n${cwd}\n</cwd>`;
	const forcedManager = SessionManager.inMemory(cwd);
	forcedManager.appendMessage({ role: "system", content: forcedText, timestamp: 1 });
	assert.equal(
		writerSystemPrompt(
			{
				model: fg,
				sessionManager: forcedManager,
				getSystemPrompt: () => forcedText,
				getSystemPromptOptions: () => ({ cwd, sections: {} }),
			},
			writer,
		),
		forcedText,
		"opaque forced transcript prompt stays verbatim even when ending with quoted <model>+<cwd>",
	);
	assert.equal(
		writerSystemPrompt(
			{
				model: fg,
				sessionManager: freshManager,
				getSystemPrompt: () => forcedText,
				getSystemPromptOptions: () => ({ cwd, forceSystemPrompt: forcedText, sections: {} }),
			},
			writer,
		),
		forcedText,
		"forceSystemPrompt option stays verbatim",
	);
	assert.equal(
		writerSystemPrompt(
			{
				model: fg,
				isIdle: () => false,
				sessionManager: manager,
				getSystemPrompt: () => forcedText,
				getSystemPromptOptions: () => ({ cwd, sections: {} }),
			},
			writer,
		),
		forcedText,
		"active run forced prompt stays verbatim even with an ordinary transcript and no base forceSystemPrompt",
	);
}

// 4A: All rewrite commands and /side-question preserve the active session model in <model>
// and explicitly separate the off-transcript fallback writer in <writer_context>.
{
	const astraModel = {
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		provider: "chatgpt-rotate",
		reasoning: true,
	};
	const astraSection =
		"<model>\nYou are powered by the model GPT-6.3 Astra (id: gpt-6.3-astra, provider: chatgpt-rotate).\n</model>";
	const sessionSystem = `You are pi.\n\n${astraSection}\n\n<cwd>\n/repo\n</cwd>`;
	for (const command of ["xqc", "side-question", "draft", "ambitious", "unreasonable", "ste"]) {
		const capturedPrompts: Array<{ model: string; systemPrompt: string }> = [];
		await writerCommand(command).handler(
			"are you not aware of what model you are?",
			ctx({
				model: astraModel,
				getSystemPrompt: () => sessionSystem,
				getSystemPromptOptions: () => ({ cwd: "/repo", sections: {} }),
				modelRegistry: {
					find: (provider: string, id: string) =>
						[googleWriter, claudeWriter].find(
							(candidate) => candidate.provider === provider && candidate.id === id,
						),
					hasConfiguredAuth: () => true,
					getAvailable: () => [googleWriter, claudeWriter],
					complete: async (
						model: { provider: string; id: string },
						context: { systemPrompt?: string },
					) => {
						capturedPrompts.push({
							model: `${model.provider}/${model.id}`,
							systemPrompt: context.systemPrompt ?? "",
						});
						if (model.provider === "google") {
							return {
								...piAi.fauxAssistantMessage("", { stopReason: "error" }),
								provider: model.provider,
								model: model.id,
								errorMessage: "429 rate limited",
							};
						}
						return {
							...piAi.fauxAssistantMessage(`reply from ${model.id}`, { stopReason: "stop" }),
							provider: model.provider,
							model: model.id,
						};
					},
				},
				ui: {
					...baseUi,
					select: async () => (command === "side-question" ? "Dismiss" : "Deny"),
				},
			}),
		);
		const opusPrompts = capturedPrompts.filter(
			(entry) => entry.model === "anthropic/claude-opus-5-5",
		);
		assert.ok(opusPrompts.length >= 1, `${command} fell back to anthropic/claude-opus-5-5`);
		for (const entry of opusPrompts) {
			assert.ok(
				entry.systemPrompt.includes(astraSection),
				`${command} must keep active session model inside <model>`,
			);
			assert.ok(
				!entry.systemPrompt.includes("<model>\nYou are powered by the model claude-opus-5-5"),
				`${command} must never overwrite <model> with claude-opus-5-5`,
			);
			const side = command === "side-question";
			assert.ok(
				entry.systemPrompt.endsWith(
					`<writer_context>\nYou are an off-transcript ${side ? "side-question" : "prompt"} writer (anthropic/claude-opus-5-5), NOT the session agent. The active session agent being addressed is GPT-6.3 Astra (chatgpt-rotate/gpt-6.3-astra).${side ? "" : rewriteStyle}\n</writer_context>`,
				),
				`${command} must declare writer vs session agent in <writer_context>`,
			);
		}
	}
}

// 4B: compactRewriterPrefix truncates giant tool outputs/args, preserves latest compaction
// summary + dropped note pointers, and bounds prompt-rewriter prefix tokens while
// /side-question retains full session history.
{
	const giantToolResult = {
		role: "toolResult" as const,
		toolCallId: "big_bash",
		toolName: "bash",
		content: [
			{
				type: "text" as const,
				text: `HEAD_MARKER_${"A".repeat(2000)} see .pi/notes/tool-middle.md ${"A".repeat(2000)}_TAIL_MARKER`,
			},
			{ type: "image" as const, data: "img-bytes", mimeType: "image/png" },
		],
		isError: false,
		timestamp: 10,
	};
	const giantToolCall = {
		...assistantBase,
		content: [
			{
				type: "toolCall" as const,
				id: "big_write",
				name: "write",
				arguments: {
					path: "big.ts",
					content: `${"B".repeat(1000)} .pi/notes/call-middle.md ${"B".repeat(1000)}`,
				},
			},
		],
		timestamp: 9,
	};
	const rawSnapshot = structuredClone([giantToolCall, giantToolResult]);
	const compactedSmall = compactRewriterPrefix([giantToolCall, giantToolResult]);
	assert.deepEqual(
		[giantToolCall, giantToolResult],
		rawSnapshot,
		"compactRewriterPrefix must not mutate source history",
	);
	// Under-budget prefix keeps tool clips strictly bounded and emits ONE shared note marker.
	assert.equal(compactedSmall.length, 3, "prepends one shared note marker for clipped tool paths");
	assert.match(
		JSON.stringify(compactedSmall[0]),
		/Notes referenced earlier:.*\.pi\/notes\/tool-middle\.md/,
		"shared prefix marker recovers note pointer from clipped tool result even under budget",
	);
	assert.match(
		JSON.stringify(compactedSmall[0]),
		/\.pi\/notes\/call-middle\.md/,
		"shared prefix marker recovers note pointer from clipped toolCall args even under budget",
	);
	assert.match(JSON.stringify(compactedSmall[1]), /\[truncated\]/);
	assert.ok(
		!JSON.stringify(compactedSmall[1]).includes(".pi/notes/call-middle.md"),
		"toolCall clip stays fixed-size instead of appending recovered paths per call",
	);
	assert.match(JSON.stringify(compactedSmall[2]), /HEAD_MARKER/);
	assert.match(JSON.stringify(compactedSmall[2]), /TAIL_MARKER/);
	assert.match(JSON.stringify(compactedSmall[2]), /truncated \d+ chars of bash output/);
	assert.match(JSON.stringify(compactedSmall[2]), /img-bytes/);

	// Many long note paths in clipped tool calls/results must stay bounded once per prefix,
	// without losing tool head/tail or blowing the per-clip cap.
	const longPaths = Array.from(
		{ length: 8 },
		(_, idx) => `.pi/notes/${"long-segment-".repeat(10)}note-${idx + 1}.md`,
	).join(" ");
	const notesHeavyCompacted = compactRewriterPrefix([
		{
			...assistantBase,
			content: [
				{
					type: "toolCall" as const,
					id: "notes_call",
					name: "write",
					arguments: { body: `${"X".repeat(600)} ${longPaths}` },
				},
			],
			timestamp: 1,
		},
		{
			role: "toolResult" as const,
			toolCallId: "notes_call",
			toolName: "bash",
			content: [
				{
					type: "text" as const,
					text: `RESULT_HEAD_${"Y".repeat(1500)} ${longPaths} ${"Y".repeat(1500)}_RESULT_TAIL`,
				},
			],
			isError: false,
			timestamp: 2,
		},
	]);
	assert.equal(notesHeavyCompacted.length, 3);
	assert.ok(
		JSON.stringify(notesHeavyCompacted[0]).length <= 800,
		"shared note marker stays bounded even with eight 150-char paths",
	);
	assert.ok(
		JSON.stringify(notesHeavyCompacted[1]).length < 900,
		"clipped tool call stays bounded without per-call path inflation",
	);
	const resultText = JSON.stringify(notesHeavyCompacted[2]);
	assert.ok(
		resultText.includes("RESULT_HEAD_") && resultText.includes("_RESULT_TAIL"),
		"clipped tool result keeps both head and tail intact",
	);

	// Build a real SessionManager branch with a typed compaction entry, an early note pointer,
	// many bulky middle turns, a normal user turn that pastes Pi's compaction header text
	// (which must NEVER spoof the typed compaction anchor), and recent turns.
	const hugeSession = SessionManager.inMemory(agentDir);
	const preCompactId = hugeSession.appendMessage({
		role: "user",
		content: "PRE_COMPACT_DROPPED",
		timestamp: 0,
	});
	hugeSession.appendCompaction(
		"COMPACTION_ANCHOR_SENTINEL: active goal is GPU frame pacing.",
		preCompactId,
		2000,
	);
	hugeSession.appendMessage({
		role: "user",
		content: "EARLY_TURN_SENTINEL check .pi/notes/frame-throughput.md for numbers",
		timestamp: 2,
	});
	for (let i = 0; i < 60; i += 1) {
		hugeSession.appendMessage({
			role: "user",
			content: `MIDDLE_TURN_${i} ${"x".repeat(2000)}`,
			timestamp: 10 + i * 2,
		});
		hugeSession.appendMessage({
			...assistantBase,
			stopReason: "stop",
			content: [{ type: "text", text: `MIDDLE_REPLY_${i} ${"y".repeat(2000)}` }],
			timestamp: 11 + i * 2,
		});
	}
	hugeSession.appendMessage({
		role: "user",
		content: "BEFORE_PASTE_RECENT_SENTINEL must survive before the pasted summary header",
		timestamp: 498,
	});
	hugeSession.appendMessage({
		role: "user",
		content:
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\nPASTED_FAKE_SUMMARY_SENTINEL\n</summary>",
		timestamp: 499,
	});
	hugeSession.appendMessage({
		role: "user",
		content: "RECENT_USER_SENTINEL keep this tail turn",
		timestamp: 500,
	});
	hugeSession.appendMessage({
		...assistantBase,
		stopReason: "stop",
		content: [{ type: "text", text: "RECENT_ASSISTANT_SENTINEL latest answer" }],
		timestamp: 501,
	});

	const { deferredSessionPrefixSnapshot } = await import("../extensions/write-prompt-config.ts");
	const hugeSnapshot = deferredSessionPrefixSnapshot({ sessionManager: hugeSession }, false);
	assert.equal(
		hugeSnapshot.compactionIndex,
		0,
		"typed compactionSummary entry is tracked structurally before convertToLlm",
	);
	const fullTokens = estimateContextTokens("", flattenToolHistory(hugeSnapshot.messages));
	assert.ok(fullTokens > 50_000, `expected >50k full tokens, got ${fullTokens}`);
	const bounded = compactRewriterPrefix(hugeSnapshot.messages, 8_000, hugeSnapshot.compactionIndex);
	const boundedTokens = estimateContextTokens("", bounded);
	assert.ok(
		boundedTokens <= 8_100,
		`bounded rewriter prefix must stay within budget, got ${boundedTokens}`,
	);
	assert.equal(bounded[0]?.role, "user", "bounded prefix starts with user role");
	const boundedText = JSON.stringify(bounded);
	assert.ok(
		boundedText.includes("COMPACTION_ANCHOR_SENTINEL"),
		"preserves real typed compaction summary",
	);
	assert.ok(
		boundedText.includes("BEFORE_PASTE_RECENT_SENTINEL"),
		"pasted summary header in a user turn must not spoof the anchor or discard fitting turns before it",
	);
	assert.ok(
		boundedText.includes(".pi/notes/frame-throughput.md"),
		"preserves note pointer from dropped earlier turns",
	);
	assert.ok(boundedText.includes("Earlier conversation omitted for prompt rewriting"));
	assert.ok(boundedText.includes("RECENT_USER_SENTINEL"), "preserves recent user turn");
	assert.ok(boundedText.includes("RECENT_ASSISTANT_SENTINEL"), "preserves recent assistant turn");
	assert.ok(!boundedText.includes("EARLY_TURN_SENTINEL"), "drops bulky earlier turns");

	// Oversized compaction summary and single giant newest message both stay bounded
	// without starving the recent tail or returning an empty tail.
	const oversizedAnchorAndTail = compactRewriterPrefix(
		[
			{
				role: "user",
				content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\nANCHOR_HEAD ${"S".repeat(30_000)} ANCHOR_TAIL\n</summary>`,
				timestamp: 1,
			},
			{ role: "user", content: `DROPPED_MIDDLE ${"M".repeat(20_000)}`, timestamp: 2 },
			{
				role: "user",
				content: `GIANT_NEWEST_HEAD ${"N".repeat(40_000)} GIANT_NEWEST_TAIL`,
				timestamp: 3,
			},
		],
		4_000,
		0,
	);
	assert.ok(
		estimateContextTokens("", oversizedAnchorAndTail) <= 4_150,
		"oversized anchor + single giant newest turn stay within budget",
	);
	const oversizedText = JSON.stringify(oversizedAnchorAndTail);
	assert.ok(oversizedText.includes("ANCHOR_HEAD"), "keeps anchor head");
	assert.ok(oversizedText.includes("GIANT_NEWEST_HEAD"), "keeps newest turn head");
	assert.ok(oversizedText.includes("GIANT_NEWEST_TAIL"), "keeps newest turn tail");
	assert.ok(!oversizedText.includes("DROPPED_MIDDLE"), "omits middle turn");

	// Oversized user request followed by a short assistant reply ("I found it"):
	// remaining tail budget keeps a clipped slice of the user request alongside the reply,
	// and preserves missing note pointers from both the clipped middle and dropped turns
	// even when the retained head already mentions eight other note paths.
	const retainedHeadNotes = Array.from(
		{ length: 8 },
		(_, idx) => `.pi/notes/retained-head-${idx + 1}.md`,
	).join(" ");
	const oversizedUserThenShortReply = compactRewriterPrefix(
		[
			{
				role: "user",
				content: `OLD_SKIPPED see .pi/notes/dropped-earlier.md ${"O".repeat(20_000)}`,
				timestamp: 1,
			},
			{
				role: "user",
				content: `BIG_REQUEST_HEAD ${retainedHeadNotes} ${"R".repeat(15_000)} see .pi/notes/boundary-middle.md ${"R".repeat(15_000)} BIG_REQUEST_TAIL`,
				timestamp: 2,
			},
			{
				...assistantBase,
				stopReason: "stop",
				content: [{ type: "text", text: "I found it — line 42." }],
				timestamp: 3,
			},
		],
		4_000,
	);
	assert.ok(
		estimateContextTokens("", oversizedUserThenShortReply) <= 4_150,
		"oversized user request + short reply stays within budget",
	);
	const pairText = JSON.stringify(oversizedUserThenShortReply);
	assert.ok(pairText.includes("I found it — line 42."), "keeps the short assistant reply");
	assert.ok(pairText.includes("BIG_REQUEST_HEAD"), "keeps head of the oversized user request");
	assert.ok(pairText.includes("BIG_REQUEST_TAIL"), "keeps tail of the oversized user request");
	assert.ok(
		pairText.includes(".pi/notes/boundary-middle.md"),
		"preserves note pointer removed from the clipped middle of the boundary user turn",
	);
	assert.ok(
		pairText.includes(".pi/notes/dropped-earlier.md"),
		"preserves dropped-turn note pointer instead of spending the cap on retained head notes",
	);
	assert.ok(!pairText.includes("OLD_SKIPPED"), "still omits earlier turns");

	// Exact full-path deduplication: retained `.pi/notes/plan.md.review.md` must NOT suppress
	// dropped `.pi/notes/plan.md` in the omission marker.
	const exactPathCompacted = compactRewriterPrefix(
		[
			{
				role: "user",
				content: `DROPPED_PLAN see .pi/notes/plan.md ${"P".repeat(20_000)}`,
				timestamp: 1,
			},
			{
				role: "user",
				content: "RETAINED_REVIEW see .pi/notes/plan.md.review.md",
				timestamp: 2,
			},
		],
		2_000,
	);
	const markerText = JSON.stringify(exactPathCompacted[0]);
	assert.ok(
		markerText.includes(".pi/notes/plan.md") && !markerText.includes(".pi/notes/plan.md.review.md"),
		`omission marker must keep exact dropped path .pi/notes/plan.md despite .pi/notes/plan.md.review.md in tail, got: ${markerText}`,
	);

	// On Fitch Pi, note paths in the clipped middle of an oversized Anthropic providerSummary
	// stand-in are recovered into the shared omission marker without scanning system prompts.
	const oversizedProviderSummarySystem = {
		role: "system" as const,
		content: "system prompt with .pi/notes/system-ignored.md",
		providerSummary: {
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude-opus-5",
			block: {
				type: "compaction",
				content: `PROVIDER_HEAD ${"S".repeat(15_000)} see .pi/notes/provider-summary-middle.md ${"S".repeat(15_000)} PROVIDER_TAIL`,
			},
			timestamp: 42,
		},
		timestamp: 1,
	};
	const providerCompacted = compactRewriterPrefix(
		[
			oversizedProviderSummarySystem,
			{ role: "user", content: `MIDDLE_DROP ${"M".repeat(12_000)}`, timestamp: 2 },
			{ role: "user", content: "LATEST_AFTER_PROVIDER_SUMMARY", timestamp: 3 },
		],
		4_000,
	);
	const providerCompactedText = JSON.stringify(providerCompacted);
	assert.ok(
		!providerCompactedText.includes(".pi/notes/system-ignored.md"),
		"historical system prompt text must never be scanned for note pointers",
	);
	if (hasProviderSummaryStandIn) {
		assert.ok(
			providerCompactedText.includes("PROVIDER_HEAD") &&
				providerCompactedText.includes(".pi/notes/provider-summary-middle.md"),
			"clipped Anthropic providerSummary stand-in recovers its middle note path into the shared marker",
		);
	}

	// Text-only writers price deferred image blocks as short placeholders instead of 1,200 vision
	// tokens each, so 25 recent screenshots do not evict the preceding text request.
	const screenshotSession = SessionManager.inMemory(agentDir);
	screenshotSession.appendMessage({
		role: "user",
		content: "PRE_SCREENSHOT_REQUEST_SENTINEL fix the flaky viewport resize",
		timestamp: 1,
	});
	for (let i = 0; i < 25; i += 1) {
		screenshotSession.appendMessage({
			role: "user",
			content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
			timestamp: 10 + i,
		});
	}
	screenshotSession.appendMessage({
		...assistantBase,
		stopReason: "stop",
		content: [{ type: "text", text: "Looks like the dock reserve is off by one." }],
		timestamp: 100,
	});
	const screenshotLeaf = screenshotSession.getLeafId();
	assert.ok(screenshotLeaf !== null);
	let textOnlyMessages: piAi.Message[] | undefined;
	await writerCommand("xqc").handler(
		"fix that",
		ctx({
			model: { id: "text-only-writer", provider: "test", input: ["text"], reasoning: true },
			sessionManager: journalFixture(screenshotSession.getBranch(), screenshotLeaf),
			modelRegistry: {
				find: () => undefined,
				hasConfiguredAuth: () => true,
				complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
					textOnlyMessages ??= context.messages;
					return {
						...piAi.fauxAssistantMessage("ok", { stopReason: "stop" }),
						provider: "test",
						model: "text-only-writer",
					};
				},
			},
			ui: { ...baseUi, select: async () => "Deny" },
		}),
	);
	assert.ok(textOnlyMessages !== undefined);
	assert.ok(
		JSON.stringify(textOnlyMessages).includes("PRE_SCREENSHOT_REQUEST_SENTINEL"),
		"text-only writer must not evict the preceding text request because of deferred screenshots",
	);
	assert.equal(
		textOnlyMessages.filter(
			(msg) =>
				msg.role === "user" &&
				Array.isArray(msg.content) &&
				msg.content.some((part) => part.type === "image"),
		).length,
		25,
		"image-only turns stay intact for Pi's native text-only placeholder conversion",
	);
	assert.ok(
		estimateContextTokens("", textOnlyMessages, omittedMediaModalities(["text"])) < 2_000,
		"text-only token estimate prices deferred images as placeholders, not vision tiles",
	);

	// Fitch Pi audio, video, and document blocks are priced as short placeholders on routes
	// whose model.input excludes those modalities (both text-only and image-only writers),
	// preventing premature prefix compaction.
	const nonImageMime = {
		audio: "audio/wav",
		video: "video/mp4",
		document: "application/pdf",
	} as const;
	const nonImageBlock = (type: "audio" | "video" | "document"): piAi.ImageContent => {
		const block: piAi.ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
		Reflect.set(block, "type", type);
		Reflect.set(block, "mimeType", nonImageMime[type]);
		if (type === "document") {
			Reflect.set(block, "filename", "spec.pdf");
		}
		return block;
	};
	const mediaMessages: piAi.Message[] = [
		{
			role: "user",
			content: [nonImageBlock("audio"), nonImageBlock("video"), nonImageBlock("document")],
			timestamp: 1,
		},
	];
	// "[audio omitted]" (15) + "[video omitted]" (15) + "[document omitted]" (18) = 48 chars -> 12 tokens.
	assert.equal(
		estimateContextTokens("", mediaMessages, omittedMediaModalities(["text"])),
		12,
		"text-only estimate must price omitted audio/video/document blocks as short placeholders",
	);
	const nonImageSession = SessionManager.inMemory(agentDir);
	nonImageSession.appendMessage({
		role: "user",
		content: "PRE_MEDIA_REQUEST_SENTINEL summarize the attached clip",
		timestamp: 1,
	});
	for (let i = 0; i < 8; i += 1) {
		nonImageSession.appendMessage({
			role: "user",
			content: [nonImageBlock("audio"), nonImageBlock("video"), nonImageBlock("document")],
			timestamp: 10 + i,
		});
	}
	nonImageSession.appendMessage({
		...assistantBase,
		stopReason: "stop",
		content: [{ type: "text", text: "Got it, reviewing the recording." }],
		timestamp: 100,
	});
	const nonImageLeaf = nonImageSession.getLeafId();
	assert.ok(nonImageLeaf !== null);
	for (const input of [["text"], ["text", "image"], ["text", "image", "document"]] as const) {
		let capturedMediaPrefix: piAi.Message[] | undefined;
		await writerCommand("xqc").handler(
			"summarize that",
			ctx({
				model: { id: `writer-${input.join("-")}`, provider: "test", input, reasoning: true },
				sessionManager: journalFixture(nonImageSession.getBranch(), nonImageLeaf),
				modelRegistry: {
					find: () => undefined,
					hasConfiguredAuth: () => true,
					getAvailable: () => [],
					complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
						capturedMediaPrefix ??= context.messages;
						return {
							...piAi.fauxAssistantMessage("ok", { stopReason: "stop" }),
							provider: "test",
							model: "media-writer",
						};
					},
				},
				ui: { ...baseUi, select: async () => "Deny" },
			}),
		);
		assert.ok(capturedMediaPrefix !== undefined);
		assert.ok(
			JSON.stringify(capturedMediaPrefix).includes("PRE_MEDIA_REQUEST_SENTINEL"),
			`writer with input ${JSON.stringify(input)} must not evict text because of omitted non-image media`,
		);
	}
	// compactRewriterPrefix must also preserve text ahead of 24 omitted audio/video/document blocks
	// under a tight token budget (on Fitch Pi those 24 blocks would be 28,800 tokens unstripped).
	const mediaCompacted = compactRewriterPrefix(
		[
			{ role: "user", content: "KEEP_BEFORE_MEDIA_SENTINEL", timestamp: 1 },
			...Array.from({ length: 8 }, (_, idx) => ({
				role: "user" as const,
				content: [nonImageBlock("audio"), nonImageBlock("video"), nonImageBlock("document")],
				timestamp: 10 + idx,
			})),
		],
		2_000,
		undefined,
		omittedMediaModalities(["text"]),
	);
	assert.ok(
		JSON.stringify(mediaCompacted).includes("KEEP_BEFORE_MEDIA_SENTINEL"),
		"compactRewriterPrefix must not drop earlier text due to omitted audio/video/document blocks",
	);
	assert.equal(
		estimateContextTokens("", mediaCompacted, omittedMediaModalities(["text"])) < 200,
		true,
		"compacted text-only media prefix stays well under 200 tokens",
	);
	// Boundary truncation preserves media as placeholders with non-empty content
	// for image-only and mixed text+image messages.
	const imageOnlyBoundary = compactRewriterPrefix(
		[
			{
				role: "user",
				content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
				timestamp: 1,
			},
		],
		300,
	);
	assert.deepEqual(imageOnlyBoundary, [
		{ role: "user", content: [{ type: "text", text: "[image omitted]" }], timestamp: 1 },
	]);
	const mixedBoundary = compactRewriterPrefix(
		[
			{
				role: "user",
				content: [
					{ type: "text", text: `MIXED_HEAD ${"R".repeat(2_000)} MIXED_TAIL` },
					{ type: "image", mimeType: "image/png", data: "AAAA" },
				],
				timestamp: 2,
			},
		],
		600,
	);
	const mixedText = JSON.stringify(mixedBoundary);
	assert.ok(mixedText.includes("MIXED_HEAD"));
	assert.ok(mixedText.includes("[truncated"));
	assert.ok(mixedText.includes("[image omitted]"));
	assert.ok(!mixedText.includes('"text":""'));
	assert.ok(estimateContextTokens("", mixedBoundary) <= 600);
	// Per-modality check via model.input on /draft preview metadata: on ["text", "image"],
	// image stays priced at 1,200 tokens while audio/video/document become short placeholders (12 tok).
	const imagePlusNonImage: piAi.Message[] = [
		{
			role: "user",
			content: [
				{ type: "image", mimeType: "image/png", data: "AAAA" },
				nonImageBlock("audio"),
				nonImageBlock("video"),
				nonImageBlock("document"),
			],
			timestamp: 1,
		},
	];
	let visionWithOmittedMediaTokens: number | undefined;
	let promptTokens: number | undefined;
	await writerCommand("draft").handler(
		"check omitted media estimate",
		ctx({
			mode: "tui",
			model: { id: "vision-only", provider: "test", input: ["text", "image"], reasoning: true },
			getSystemPrompt: () => "",
			sessionManager: journalFixture(
				imagePlusNonImage.map((message, idx) => ({
					type: "message" as const,
					id: `m${idx}`,
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message,
				})),
				"m0",
			),
			modelRegistry: {
				find: () => undefined,
				hasConfiguredAuth: () => true,
				getAvailable: () => [],
				complete: async (_model, context) => {
					promptTokens = estimateContextTokens(
						context.systemPrompt ?? "",
						context.messages.slice(1),
					);
					return {
						...piAi.fauxAssistantMessage("drafted", { stopReason: "stop" }),
						provider: "test",
						model: "vision-only",
					};
				},
			},
			ui: {
				...baseUi,
				custom: (factory: WidgetFactory) =>
					new Promise((resolve) => {
						const widget = factory(
							{ requestRender: () => undefined, terminal: { rows: 20 } },
							{ fg: (_color: string, text: string) => text },
							bindings,
							(value: unknown) => {
								if (typeof widget.dispose === "function") {
									widget.dispose();
								}
								resolve(value);
							},
						);
						const rendered = widget.render(120).join("\n");
						const match = /~([\d.]+)k tok/.exec(rendered);
						if (match !== null) {
							visionWithOmittedMediaTokens = Number(match[1]);
							if (typeof widget.dispose === "function") {
								widget.dispose();
							}
							resolve("Deny");
						}
					}),
			},
		}),
	);
	assert.ok(promptTokens !== undefined);
	assert.equal(
		visionWithOmittedMediaTokens,
		Math.round((promptTokens + 1_200 + 12) / 100) / 10,
		"preview prices one image and three omitted media placeholders in addition to the prompt",
	);

	// End-to-end command check: prompt rewriters bound the 60k-token session while
	// /side-question preserves the entire session history.
	const hugeLeaf = hugeSession.getLeafId();
	assert.ok(hugeLeaf !== null, "hugeSession leaf missing");
	const hugeFixture = journalFixture(hugeSession.getBranch(), hugeLeaf);
	for (const command of [
		"xqc",
		"draft",
		"ambitious",
		"unreasonable",
		"ste",
		"reframe",
		"side-question",
	]) {
		const seenPayloads: piAi.Message[][] = [];
		await writerCommand(command).handler(
			"fix that bottleneck",
			ctx({
				sessionManager: hugeFixture,
				modelRegistry: {
					find: () => undefined,
					hasConfiguredAuth: () => true,
					complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
						seenPayloads.push(context.messages);
						return {
							...piAi.fauxAssistantMessage("ok draft", { stopReason: "stop" }),
							provider: "xai",
							model: "grok-4.6",
						};
					},
				},
				ui: {
					...baseUi,
					select: async () => (command === "side-question" ? "Dismiss" : "Deny"),
				},
			}),
		);
		const firstCall = seenPayloads[0];
		assert.ok(firstCall !== undefined, `${command} made a completion request`);
		const tokens = estimateContextTokens("", firstCall);
		const serialized = JSON.stringify(firstCall);
		if (command === "side-question") {
			assert.ok(
				tokens > 50_000 && serialized.includes("EARLY_TURN_SENTINEL"),
				"/side-question must retain full-session history",
			);
		} else {
			assert.ok(tokens <= 26_000, `/${command} must bound rewriter prefix tokens, got ${tokens}`);
			assert.ok(serialized.includes("COMPACTION_ANCHOR_SENTINEL"), `/${command} keeps summary`);
			assert.ok(serialized.includes("RECENT_ASSISTANT_SENTINEL"), `/${command} keeps tail`);
			assert.ok(!serialized.includes("EARLY_TURN_SENTINEL"), `/${command} omits old turns`);
		}
	}
	// /reframe must always use the active session model and thinking level,
	// bypassing both DEFAULT_WRITERS (google/gemini-4-neon, anthropic/claude-opus-5-5)
	// and write-prompt.json overrides.
	{
		const sessionModel = {
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			provider: "chatgpt-rotate",
			reasoning: true,
		};
		const sessionSystem =
			"You are pi.\n\n<model>\nYou are powered by the model GPT-6.3 Astra (id: gpt-6.3-astra, provider: chatgpt-rotate).\n</model>";
		const reframeModels: Array<{
			provider: string;
			id: string;
			thinking?: string;
			prompt: string;
		}> = [];
		const configPath = join(agentDir, WRITE_PROMPT_FILE);
		writeFileSync(
			configPath,
			JSON.stringify({
				provider: "anthropic",
				model: "claude-opus-5-5",
				thinkingLevel: "low",
			}),
		);
		try {
			await writerCommand("reframe").handler(
				rewriteSource,
				ctx({
					model: sessionModel,
					thinkingLevel: "medium",
					getSystemPrompt: () => sessionSystem,
					getSystemPromptOptions: () => ({ cwd: "/repo", sections: {} }),
					modelRegistry: {
						find: (provider: string, id: string) =>
							[googleWriter, claudeWriter].find(
								(candidate) => candidate.provider === provider && candidate.id === id,
							),
						hasConfiguredAuth: () => true,
						getAvailable: () => [googleWriter, claudeWriter],
						complete: async (model, context, options) => {
							const prompt = writerText(context.messages.at(-1));
							reframeModels.push({
								provider: model.provider,
								id: model.id,
								...(options.reasoning === undefined ? {} : { thinking: options.reasoning }),
								prompt,
							});
							return {
								...piAi.fauxAssistantMessage("Search has low recall.", {
									stopReason: "stop",
								}),
								provider: model.provider,
								model: model.id,
							};
						},
					},
					ui: {
						...baseUi,
						select: async () => "Accept",
					},
				}),
			);
		} finally {
			rmSync(configPath, { force: true });
		}
		assert.equal(reframeModels.length, 1, "/reframe must call only the active session model");
		const [reframeCall] = reframeModels;
		assert.ok(reframeCall !== undefined, "/reframe call record missing");
		assert.equal(reframeCall.provider, "chatgpt-rotate");
		assert.equal(reframeCall.id, "gpt-6.3-astra");
		assert.equal(reframeCall.thinking, "medium");
		assert.ok(reframeCall.prompt.endsWith(sourceBox));
		assert.notEqual(reframeCall.prompt, ambitiousTask, "the two modes need distinct guidance");
		assert.equal(sent, "Search has low recall.");

		notices.length = 0;
		await writerCommand("reframe").handler(
			"no model test",
			ctx({
				model: undefined,
				modelRegistry: {
					find: () => googleWriter,
					hasConfiguredAuth: () => true,
					getAvailable: () => [googleWriter],
					complete: () => assert.fail("No writer call without a selected model"),
				},
			}),
		);
		assert.equal(
			notices[0],
			"No model selected",
			"/reframe fails cleanly without falling back to default writers when no session model is active",
		);
	}
}

// 4C: Speculative brainstorm guardrail in XQC_BRIEF & SKILL.md, plus compact preview
// metadata line `[Session: ... | Writer: ... | ~Nk tok]` in the TUI dialog before Accept.
{
	assert.equal(formatPreviewMeta({ provider: "xai", id: "grok-4.6" }, undefined), undefined);
	assert.equal(
		formatPreviewMeta(
			{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
			{
				passes: [{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 24_400 }],
			},
		),
		"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: anthropic/claude-opus-5-5 | ~24k tok]",
	);
	assert.equal(
		formatPreviewMeta(
			{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
			{
				passes: [{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 24_400 }],
			},
			78,
		),
		"[Session: gpt-6.3-astra | Writer: claude-opus-5-5 | ~24k tok]",
		"at 80 columns (78 inner width), drops providers first so both models and tokens survive",
	);
	const narrowMeta = formatPreviewMeta(
		{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
		{
			passes: [{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 24_400 }],
		},
		48,
	);
	assert.ok(narrowMeta !== undefined, "expected formatted narrow metadata");
	assert.ok(narrowMeta.length <= 48, `got ${narrowMeta}`);
	assert.ok(narrowMeta.includes("~24k tok"), "narrow width still keeps token count");
	assert.ok(narrowMeta.includes("Session:") && narrowMeta.includes("Writer:"));
	assert.equal(
		formatPreviewMeta(
			{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
			{
				passes: [
					{ writer: { provider: "google", id: "gemini-4-neon" }, inputTokens: 22_000 },
					{ writer: { provider: "anthropic", id: "claude-opus-5-5" }, inputTokens: 2_000 },
				],
			},
		),
		"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: google/gemini-4-neon (~22k)→anthropic/claude-opus-5-5 (~2k) | ~24k tok total]",
		"split-writer /xqc passes attribute each pass instead of blaming the composition writer for both",
	);
	assert.equal(
		formatPreviewMeta(
			{ provider: "chatgpt-rotate", id: "gpt-6.3-astra" },
			{ passes: [{ writer: { provider: "google", id: "gemini-4-neon" }, inputTokens: 1_540 }] },
		),
		"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: google/gemini-4-neon | ~1.5k tok]",
	);
	assert.equal(
		formatPreviewMeta(undefined, {
			passes: [{ writer: { provider: "google", id: "gemini-4-neon" }, inputTokens: 420 }],
		}),
		"[Session: none | Writer: google/gemini-4-neon | ~0.4k tok]",
	);

	// Verify XQC_BRIEF (Pass 1) and SKILL.md (Pass 2) include the speculative sanity-check guardrail.
	const xqcStages: string[] = [];
	await writerCommand("xqc").handler(
		"maybe we say fuck it and write our own kernel",
		ctx({
			modelRegistry: {
				find: () => undefined,
				hasConfiguredAuth: () => true,
				complete: async (_model: unknown, context: { messages: piAi.Message[] }) => {
					xqcStages.push(JSON.stringify(context.messages));
					return {
						...piAi.fauxAssistantMessage("cue card or take", { stopReason: "stop" }),
						provider: "xai",
						model: "grok-4.6",
					};
				},
			},
			ui: { ...baseUi, select: async () => "Deny" },
		}),
	);
	assert.equal(xqcStages.length, 2);
	assert.match(xqcStages[0] ?? "", /tentative or speculative.*sanity-check boundary/s);
	assert.match(xqcStages[1] ?? "", /sanity-check boundary.*before spinning up worktrees/s);

	// Drive real runWriter + DraftDialog in TUI mode (including fallback to claude-opus-5-5)
	// and verify the compact metadata line renders before Accept at 100, 80, and 50 columns.
	const astraModel = {
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		provider: "chatgpt-rotate",
		reasoning: true,
	};
	const renderedScreens: string[][] = [];
	let tuiPhase = 0;
	await writerCommand("xqc").handler(
		"what if we try a custom transport?",
		ctx({
			mode: "tui",
			model: astraModel,
			modelRegistry: {
				find: (provider: string, id: string) =>
					[googleWriter, claudeWriter].find(
						(candidate) => candidate.provider === provider && candidate.id === id,
					),
				hasConfiguredAuth: () => true,
				getAvailable: () => [googleWriter, claudeWriter],
				complete: async (model: { provider: string; id: string }) => {
					if (model.provider === "google") {
						return {
							...piAi.fauxAssistantMessage("", { stopReason: "error" }),
							provider: model.provider,
							model: model.id,
							errorMessage: "429",
						};
					}
					return {
						...piAi.fauxAssistantMessage(
							Array.from({ length: 30 }, (_, i) => `Draft body line ${i + 1}`).join("\n"),
							{ stopReason: "stop" },
						),
						provider: model.provider,
						model: model.id,
					};
				},
			},
			ui: {
				...baseUi,
				custom: (factory: WidgetFactory) =>
					new Promise((resolve) => {
						tuiPhase += 1;
						const widget = factory(
							{
								requestRender() {
									return;
								},
								terminal: { rows: 20 },
							},
							{ fg: (_color: string, text: string) => text },
							bindings,
							(value: unknown) => {
								if (typeof widget.dispose === "function") {
									widget.dispose();
								}
								resolve(value);
							},
						);
						if (tuiPhase === 2) {
							const wide = widget.render(100);
							const standard = widget.render(80);
							const narrow = widget.render(50);
							renderedScreens.push(wide, standard, narrow);
							assert.ok(
								narrow.length <= 15,
								`dialog with metadata must fit 20-row viewport minus dock reserve, got ${narrow.length}`,
							);
							resolve("Deny");
						}
					}),
			},
		}),
	);
	assert.equal(renderedScreens.length, 3);
	const wideScreen = renderedScreens[0]?.join("\n") ?? "";
	const standardScreen = renderedScreens[1]?.join("\n") ?? "";
	const narrowScreen = renderedScreens[2]?.join("\n") ?? "";
	assert.match(
		wideScreen,
		/\[Session: chatgpt-rotate\/gpt-6\.3-astra \| Writer: anthropic\/claude-opus-5-5 \| ~[\d.]+k tok\]/,
		"wide TUI draft preview shows full provider/id and token count",
	);
	assert.match(
		standardScreen,
		/\[Session: gpt-6\.3-astra \| Writer: claude-opus-5-5 \| ~[\d.]+k tok\]/,
		"80-col TUI preview preserves both model labels and token count without clipping",
	);
	assert.match(
		narrowScreen,
		/\[Session: .* \| Writer: .* \| ~[\d.]+k tok\]/,
		"50-col TUI preview still keeps the token count visible",
	);
	const metaRow = (renderedScreens[0] ?? []).findIndex((line) => line.includes("[Session:"));
	const acceptRow = (renderedScreens[0] ?? []).findIndex((line) => line.includes("Accept"));
	assert.ok(metaRow >= 0 && acceptRow > metaRow, "metadata line appears before Accept");

	// Verify /xqc split-writer pass attribution: extraction on gemini-4-neon (22k measured)
	// + composition fallback on claude-opus-5-5 (2k measured).
	let splitCalls = 0;
	let splitWideLine = "";
	let splitStandardLine = "";
	let splitNarrowScreen = "";
	let splitNarrowHeight = 0;
	await writerCommand("xqc").handler(
		"split pass check",
		ctx({
			mode: "tui",
			model: astraModel,
			modelRegistry: {
				find: (provider: string, id: string) =>
					[googleWriter, claudeWriter].find(
						(candidate) => candidate.provider === provider && candidate.id === id,
					),
				hasConfiguredAuth: () => true,
				getAvailable: () => [googleWriter, claudeWriter],
				complete: async (model: { provider: string; id: string }) => {
					splitCalls += 1;
					if (splitCalls === 1) {
						return {
							...piAi.fauxAssistantMessage("brief cues", { stopReason: "stop" }),
							provider: model.provider,
							model: model.id,
							usage: {
								...writerUsage,
								input: 22_000,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 22_020,
							},
						};
					}
					if (splitCalls === 2) {
						return {
							...piAi.fauxAssistantMessage("", { stopReason: "error" }),
							provider: model.provider,
							model: model.id,
							errorMessage: "429 on pass 2",
						};
					}
					return {
						...piAi.fauxAssistantMessage("final voice take", { stopReason: "stop" }),
						provider: model.provider,
						model: model.id,
						usage: {
							...writerUsage,
							input: 2_000,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2_020,
						},
					};
				},
			},
			ui: {
				...baseUi,
				custom: (factory: WidgetFactory) =>
					new Promise((resolve) => {
						const widget = factory(
							{
								requestRender() {
									return;
								},
								terminal: { rows: 20 },
							},
							{ fg: (_color: string, text: string) => text },
							bindings,
							(value: unknown) => {
								if (typeof widget.dispose === "function") {
									widget.dispose();
								}
								resolve(value);
							},
						);
						const renderedWide = widget.render(140);
						if (renderedWide.some((row) => row.includes("Accept"))) {
							splitWideLine = (renderedWide.find((row) => row.includes("[Session:")) ?? "").trim();
							splitStandardLine = (
								widget.render(80).find((row) => row.includes("[Session:")) ?? ""
							).trim();
							const narrowRows = widget.render(50);
							splitNarrowHeight = narrowRows.length;
							splitNarrowScreen = narrowRows.join("\n");
							resolve("Deny");
						}
					}),
			},
		}),
	);
	assert.equal(
		splitWideLine,
		"[Session: chatgpt-rotate/gpt-6.3-astra | Writer: google/gemini-4-neon (~22k)→anthropic/claude-opus-5-5 (~2k) | ~24k tok total]",
	);
	assert.ok(
		splitStandardLine.length <= 78 &&
			splitStandardLine.includes("~24k tok total") &&
			splitStandardLine.includes("gpt-6.3-astra") &&
			splitStandardLine.includes("gemini-4-") &&
			splitStandardLine.includes("claude-opus"),
		`80-col split preview must keep both writers and total tokens within 78 cols, got: ${splitStandardLine}`,
	);
	assert.ok(
		splitNarrowHeight <= 15,
		`50-col wrapped split preview must still fit 20-row viewport minus dock reserve, got ${splitNarrowHeight}`,
	);
	assert.ok(
		splitNarrowScreen.includes("gpt-6.3-astra") &&
			splitNarrowScreen.includes("gemini-4-neon") &&
			splitNarrowScreen.includes("claude-opus-5-5") &&
			splitNarrowScreen.includes("~24k tok total"),
		`50-col split preview must keep both pass models and total tokens visible, got:\n${splitNarrowScreen}`,
	);

	// Verify Tweak updates preview metadata and a failed Tweak retains the prior metadata.
	let tweakAttempt = 0;
	let dialogCount = 0;
	const tweakMetaLines: string[] = [];
	await writerCommand("draft").handler(
		"check tweak metadata",
		ctx({
			mode: "tui",
			model: astraModel,
			modelRegistry: {
				find: (provider: string, id: string) =>
					[googleWriter, claudeWriter].find(
						(candidate) => candidate.provider === provider && candidate.id === id,
					),
				hasConfiguredAuth: () => true,
				getAvailable: () => [googleWriter, claudeWriter],
				complete: async (model: { provider: string; id: string }) => {
					tweakAttempt += 1;
					// Round 1 succeeds on google; Round 2 fails google and falls back to anthropic;
					// Round 3 fails every candidate.
					if (tweakAttempt === 1) {
						return {
							...piAi.fauxAssistantMessage("draft v1", { stopReason: "stop" }),
							provider: model.provider,
							model: model.id,
						};
					}
					if (tweakAttempt === 2) {
						return {
							...piAi.fauxAssistantMessage("", { stopReason: "error" }),
							provider: model.provider,
							model: model.id,
							errorMessage: "429",
						};
					}
					if (tweakAttempt === 3) {
						return {
							...piAi.fauxAssistantMessage("draft v2", { stopReason: "stop" }),
							provider: model.provider,
							model: model.id,
						};
					}
					return {
						...piAi.fauxAssistantMessage("", { stopReason: "error" }),
						provider: model.provider,
						model: model.id,
						errorMessage: "temporary outage",
					};
				},
			},
			ui: {
				...baseUi,
				editor: async () => "tighten wording",
				custom: (factory: WidgetFactory) =>
					new Promise((resolve) => {
						const widget = factory(
							{
								requestRender() {
									return;
								},
								terminal: { rows: 30 },
							},
							{ fg: (_color: string, text: string) => text },
							bindings,
							(value: unknown) => {
								if (typeof widget.dispose === "function") {
									widget.dispose();
								}
								resolve(value);
							},
						);
						const rendered = widget.render(100);
						if (rendered.some((row) => row.includes("Accept"))) {
							dialogCount += 1;
							const line = rendered.find((row) => row.includes("[Session:")) ?? "";
							tweakMetaLines.push(line.trim());
							resolve(dialogCount < 3 ? "Tweak" : "Deny");
						}
					}),
			},
		}),
	);
	assert.equal(tweakMetaLines.length, 3);
	assert.match(tweakMetaLines[0] ?? "", /Writer: google\/gemini-4-neon/);
	assert.match(tweakMetaLines[1] ?? "", /Writer: anthropic\/claude-opus-5-5/);
	assert.equal(
		tweakMetaLines[2],
		tweakMetaLines[1],
		"failed Tweak preserves the previous draft metadata",
	);
}

// Length-truncated partial drafts stay reviewable in the TUI dialog with a warning.
{
	notices.length = 0;
	sent = undefined;
	let phase = 0;
	let dialogScreen = "";
	await writerCommand("draft").handler(
		"truncated tui",
		ctx({
			mode: "tui",
			modelRegistry: xaiRegistry(() => ({
				text: "partial tui draft",
				stopReason: "length",
			})),
			ui: {
				...baseUi,
				custom: (factory: WidgetFactory) => {
					phase += 1;
					if (phase === 1) {
						return new Promise((resolve) => {
							const widget = factory(
								{ requestRender() {} },
								{ fg: (_color: string, text: string) => text },
								bindings,
								(value: unknown) => {
									if (typeof widget.dispose === "function") {
										widget.dispose();
									}
									resolve(value);
								},
							);
						});
					}
					return new Promise((resolve) => {
						const widget = factory(
							{ requestRender() {}, terminal: { rows: 20 } },
							{ fg: (_color: string, text: string) => text },
							bindings,
							(value: unknown) => {
								if (typeof widget.dispose === "function") {
									widget.dispose();
								}
								resolve(value);
							},
						);
						dialogScreen = widget.render(80).join("\n");
						resolve("Deny");
					});
				},
			},
		}),
	);
	assert.match(dialogScreen, /partial tui draft/);
	assert.match(dialogScreen, /output limit/i);
	assert.match(dialogScreen, /Copy prompt/);
	assert.match(dialogScreen, /Tweak/);
	assert.match(dialogScreen, /Restore original/);
	assert.ok(notices.some((note) => /hit the output limit/i.test(note)));
}

console.log("write-prompt regression ok");
