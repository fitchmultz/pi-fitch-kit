#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
	commandFor,
	jsonList,
	makeStoredPng,
	requireRecord,
	type DrivenHandler,
} from "./support/test-harness.test-support.ts";
import { ImageGuardCache, prepareClaudeImages } from "../extensions/anthropic-image-guard.ts";
import { resizeContextImages } from "../extensions/anthropic-image-resize.ts";
import { isImagePart } from "../extensions/anthropic-images.ts";
import type {
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

/** The host-selected Pi SDK surface this smoke drives. */
type HostSdk = {
	DefaultResourceLoader: typeof DefaultResourceLoader;
	SessionManager: typeof SessionManager;
	SettingsManager: typeof SettingsManager;
};
const isHostSdk = (module: unknown): module is HostSdk =>
	typeof module === "object" &&
	module !== null &&
	"DefaultResourceLoader" in module &&
	typeof module.DefaultResourceLoader === "function" &&
	"SessionManager" in module &&
	typeof module.SessionManager === "function" &&
	"SettingsManager" in module &&
	typeof module.SettingsManager === "function";

// Optional host root and extension path support read-only native host/RED probes.
const sdkPath =
	process.argv[2] !== undefined
		? pathToFileURL(join(process.argv[2], "dist/index.js")).href
		: import.meta.resolve("@earendil-works/pi-coding-agent");
const temp = mkdtempSync(join(tmpdir(), "pi-image-guard-"));
const cwd = join(temp, "project");
const agentDir = join(temp, "agent");
mkdirSync(cwd);
mkdirSync(agentDir);
process.env["PI_CODING_AGENT_DIR"] = agentDir;
process.env["PI_OFFLINE"] = "1";
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
const sdkModule: unknown = await import(sdkPath);
if (!isHostSdk(sdkModule)) {
	throw new Error("host Pi SDK did not expose the expected loader surface");
}
const {
	DefaultResourceLoader: HostLoader,
	SessionManager: HostSessionManager,
	SettingsManager: HostSettingsManager,
} = sdkModule;
const guardPath =
	process.argv[3] ?? join(import.meta.dirname, "../extensions/anthropic-image-guard.ts");
const loader = new HostLoader({
	cwd,
	agentDir,
	settingsManager: HostSettingsManager.inMemory({}),
	additionalExtensionPaths: [guardPath, join(dirname(guardPath), "write-prompt.ts")],
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
});
await loader.reload();
const loaded = loader.getExtensions();
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 2);
const guardExtension = loaded.extensions[0];
const writer = loaded.extensions[1];
if (guardExtension === undefined || writer === undefined) {
	throw new Error("expected the guard and writer extensions to load");
}
const { handlers } = guardExtension;
let sawNativeWorker = false;
const workerHook = createHook({
	init(_id: number, type: string) {
		if (type === "WORKER") {
			sawNativeWorker = true;
		}
	},
});
workerHook.enable();
// A warm worker can decode multiple captures. Count resize requests, not thread starts.
const dispatch = mock.method(Worker.prototype, "postMessage");
const decodeCount = (): number =>
	dispatch.mock.calls.filter((call) => {
		const message: unknown = call.arguments[0];
		return typeof message === "object" && message !== null && "inputBytes" in message;
	}).length;
process.once("exit", () => {
	dispatch.mock.restore();
	workerHook.disable();
});

const SMALL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const WIDE_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAIAAADmXckUAAAAH0lEQVR4nO3CMREAAAwDofdvuhWRFY6uVFVVVVXV/QNsD8mZm8ZR8gAAAABJRU5ErkJggg==";
const SMALL_BMP =
	"Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAAD/AA==";

const anthropicModel = { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5" };

const runHandlers = async (event: string, ...args: unknown[]): Promise<void> => {
	for (const handler of handlers.get(event) ?? []) {
		await handler(...args);
	}
};

const context: DrivenHandler | undefined = handlers.get("context_with_system")?.[0];
if (context === undefined) {
	throw new Error("expected a context_with_system handler registration");
}
assert.equal(typeof handlers.get("session_start")?.[0], "function");
assert.equal(typeof handlers.get("session_compact")?.[0], "function");

/** The rewritten messages of a guard pass result. */
const contextResult = (result: unknown): Array<Record<string, unknown>> =>
	jsonList(requireRecord(result, "context result")["messages"], "context result messages").map(
		(message, index) => requireRecord(message, `context result messages[${index}]`),
	);

/** The content items of one rewritten message. */
const messageContent = (message: Record<string, unknown>): Array<Record<string, unknown>> =>
	jsonList(message["content"], "message content").map((item, index) =>
		requireRecord(item, `message content[${index}]`),
	);

/** The text of one content item, empty when absent. */
const contentText = (item: Record<string, unknown>): string =>
	typeof item["text"] === "string" ? item["text"] : "";

// Distinct valid captures reproduce the old cyclic LRU miss, including when a
// request exceeds the byte ceiling: retained results must still get reused.
const captures = Array.from({ length: 10 }, (_, seed) =>
	makeStoredPng(160, 160, 123456789 + seed * 997),
);
assert.equal(new Set(captures).size, captures.length);
const singleChars = captures[0]?.length ?? 0;
assert.ok(singleChars > 0);
// Set a test cache budget where 4 captures (sources + unchanged results) fit
// completely, while 10 sources alone fit but 10 sources + results force eviction.
const testCacheBytes = Math.floor(singleChars * 28);
const cacheReceipts = [];
for (const count of [4, 10]) {
	const budgetCache = new ImageGuardCache(testCacheBytes);
	const originals = captures.slice(0, count).map((data, timestamp) => ({
		role: "user",
		timestamp,
		content: [{ type: "image", data, mimeType: "image/png" }],
	}));
	const sourceChars = originals.reduce((sum, message) => {
		const first = message.content.at(0);
		assert.ok(first !== undefined, "each capture must carry an image");
		return sum + first.data.length;
	}, 0);
	assert.ok(
		sourceChars < 64 * 1024 * 1024,
		"all captures must fit the existing source admission budget",
	);
	if (count === 10) {
		assert.ok(2 * sourceChars < testCacheBytes);
		assert.ok(4 * sourceChars > testCacheBytes);
	}
	const deltas = [];
	for (let pass = 0; pass < 3; pass++) {
		const outgoing = structuredClone(originals);
		const before = decodeCount();
		await prepareClaudeImages(anthropicModel, outgoing, budgetCache);
		const delta = decodeCount() - before;
		deltas.push(delta);
		assert.deepEqual(outgoing, originals, "in-limit captures and chronology stay intact");
		if (pass === 0) {
			assert.ok(sawNativeWorker, "cold control must create a native worker");
			assert.equal(delta, count, "cold control must dispatch one decode per capture");
		} else if (count === 4) {
			assert.equal(delta, 0, "admitted captures must reuse every real resize result");
		} else {
			assert.ok(
				delta > 0 && delta < count,
				"byte eviction must bound sources AND results without cyclic all-miss thrash",
			);
		}
	}
	cacheReceipts.push({ count, sourceChars, workers: deltas });
}
// Lifecycle clearing through the real loaded guard extension.
await runHandlers("session_start");
const lifecycleOriginals = captures.slice(0, 4).map((data, timestamp) => ({
	role: "user",
	timestamp,
	content: [{ type: "image", data, mimeType: "image/png" }],
}));
{
	const beforeCold = decodeCount();
	await context({ messages: structuredClone(lifecycleOriginals) }, { model: anthropicModel });
	assert.equal(decodeCount() - beforeCold, 4, "loaded guard decodes each capture once");
	const beforeWarm = decodeCount();
	await context({ messages: structuredClone(lifecycleOriginals) }, { model: anthropicModel });
	assert.equal(decodeCount() - beforeWarm, 0, "loaded guard reuses cached results");
}
for (const event of ["session_start", "session_compact"]) {
	await runHandlers(event);
	const before = decodeCount();
	await context({ messages: structuredClone(lifecycleOriginals) }, { model: anthropicModel });
	assert.equal(decodeCount() - before, 4, `${event} must discard cached results`);
}
console.log(JSON.stringify({ nativeCache: cacheReceipts, sdkPath }));

// Pi gives each extension its own module instance; the writer must still reuse
// the guard's results instead of decoding the session's captures again.
await runHandlers("session_start");
const writerSession = HostSessionManager.inMemory(cwd);
for (const [timestamp, data] of captures.slice(0, 4).entries()) {
	writerSession.appendMessage({
		role: "user",
		timestamp,
		content: [{ type: "image", data, mimeType: "image/png" }],
	});
}
const beforeGuard = decodeCount();
await context(
	{ messages: writerSession.buildSessionContext().messages },
	{ model: anthropicModel },
);
assert.equal(decodeCount() - beforeGuard, 4, "the guard decodes each capture once");
let writerRequest: unknown;
let writerCompletions = 0;
loaded.runtime.appendUsage = () => {
	writerCompletions++;
};
loaded.runtime.getSettings = () => ({});
const beforeWriter = decodeCount();
const draftContext = {
	hasUI: true,
	mode: "rpc",
	isIdle: () => true,
	model: anthropicModel,
	thinkingLevel: "off",
	getSystemPrompt: () => "",
	sessionManager: writerSession,
	modelRegistry: {
		getAvailable: () => [],
		find: () => undefined,
		streamSimple: (_model: unknown, request: unknown) => {
			writerRequest = request;
			return {
				result: async () => ({
					role: "assistant",
					content: [{ type: "text", text: "draft" }],
					stopReason: "stop",
				}),
			};
		},
	},
	ui: {
		notify() {
			return;
		},
		select: async () => "Deny",
	},
};
await commandFor(writer.commands, "draft").handler("reuse guard results", draftContext);
assert.equal(decodeCount() - beforeWriter, 0, "the writer reuses the guard's native results");
assert.equal(writerCompletions, 1, "the guarded writer run completes");
assert.deepEqual(
	jsonList(requireRecord(writerRequest, "writer request")["messages"], "writer request messages")
		.flatMap((message) =>
			jsonList(requireRecord(message, "writer message")["content"], "message content"),
		)
		.filter((item) => requireRecord(item, "content item")["type"] === "image")
		.map((item) => requireRecord(item, "content item")["data"]),
	captures.slice(0, 4),
);

const nonAnthropic = [
	{ role: "user", content: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
];
const beforeNonClaude = decodeCount();
assert.equal(
	await context(
		{ messages: nonAnthropic },
		{ model: { provider: "openai", api: "openai-responses" } },
	),
	undefined,
);
const nonAnthropicFirst = nonAnthropic.at(0);
assert.ok(nonAnthropicFirst !== undefined, "the non-anthropic fixture must carry a message");
assert.equal(messageContent(nonAnthropicFirst).at(0)?.["type"], "image");
assert.equal(decodeCount(), beforeNonClaude);

const unchanged = [
	{ role: "user", content: [{ type: "image", data: SMALL_PNG, mimeType: "image/png" }] },
];
assert.equal(await context({ messages: unchanged }, { model: anthropicModel }), undefined);
const unchangedFirst = unchanged.at(0);
assert.ok(unchangedFirst !== undefined, "the unchanged fixture must carry a message");
assert.equal(messageContent(unchangedFirst).at(0)?.["data"], SMALL_PNG);

await runHandlers("session_start", {}, {});
const mislabeled = [
	{ role: "user", content: [{ type: "image", data: SMALL_PNG, mimeType: "image/jpeg" }] },
];
await context({ messages: mislabeled }, { model: anthropicModel });
const correctlyLabeled = [
	{ role: "user", content: [{ type: "image", data: SMALL_PNG, mimeType: "image/png" }] },
];
assert.equal(await context({ messages: correctlyLabeled }, { model: anthropicModel }), undefined);
const labeledFirst = correctlyLabeled.at(0);
assert.ok(labeledFirst !== undefined, "the labeled fixture must carry a message");
assert.equal(messageContent(labeledFirst).at(0)?.["mimeType"], "image/png");

const system = Object.freeze({ role: "system", content: "head", timestamp: 0 });
const widePart = Object.freeze({ type: "image", data: WIDE_PNG, mimeType: "image/png" });
const wide = Object.freeze([
	system,
	...unchanged,
	Object.freeze({ role: "user", content: Object.freeze([widePart]) }),
]);
const wideMessages = contextResult(await context({ messages: wide }, { model: anthropicModel }));
assert.equal(wideMessages[0], system);
assert.equal(wideMessages[1], unchangedFirst);
assert.notEqual(wideMessages[2], wide[2]);
const wideFirst = wideMessages.at(2);
assert.ok(wideFirst !== undefined, "the wide rewrite must carry a message");
const wideContent = messageContent(wideFirst);
assert.match(
	contentText(requireRecord(wideContent.at(0), "first content item")),
	/original 2001x1, displayed at 2000x1/,
);
assert.equal(wideContent.at(1)?.["type"], "image");
assert.notEqual(wideContent.at(1)?.["data"], WIDE_PNG);

const custom = [
	{
		role: "custom",
		customType: "image-fixture",
		content: [{ type: "image", data: WIDE_PNG, mimeType: "image/png" }],
		display: false,
		timestamp: 0,
	},
];
const beforeCustom = decodeCount();
const customMessages = contextResult(
	await context({ messages: custom }, { model: anthropicModel }),
);
const customFirst = customMessages.at(0);
assert.ok(customFirst !== undefined, "the custom rewrite must carry a message");
const customContent = messageContent(customFirst);
assert.match(
	contentText(requireRecord(customContent.at(0), "first content item")),
	/original 2001x1, displayed at 2000x1/,
);
assert.equal(customContent.at(1)?.["type"], "image");
assert.equal(
	decodeCount(),
	beforeCustom,
	"reuse resized data and its coordinate note without another native decode",
);

const customBmp = [
	{
		role: "custom",
		customType: "image-fixture",
		content: [{ type: "image", data: SMALL_BMP, mimeType: "image/bmp" }],
		display: false,
		timestamp: 0,
	},
];
const customBmpMessages = contextResult(
	await context({ messages: customBmp }, { model: anthropicModel }),
);
const customBmpFirst = customBmpMessages.at(0);
assert.ok(customBmpFirst !== undefined, "the BMP rewrite must carry a message");
const customBmpContent = messageContent(customBmpFirst);
assert.match(
	contentText(requireRecord(customBmpContent.at(0), "first content item")),
	/does not support this image type/,
);
assert.equal(
	customBmpContent.some((item) => item["type"] === "image"),
	false,
);

const anthropic = [
	{ role: "user", content: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
];
const invalidMessages = contextResult(
	await context({ messages: anthropic }, { model: anthropicModel }),
);
const invalidFirst = invalidMessages.at(0);
assert.ok(invalidFirst !== undefined, "the invalid-image rewrite must carry a message");
const invalidContent = messageContent(invalidFirst);
assert.equal(requireRecord(invalidContent.at(0), "first content item")["type"], "text");
assert.match(
	contentText(requireRecord(invalidContent.at(0), "first content item")),
	/Image omitted/,
);
const beforeRetry = decodeCount();
const retry = [
	{ role: "user", content: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
];
const retryMessages = contextResult(await context({ messages: retry }, { model: anthropicModel }));
const retryFirst = retryMessages.at(0);
assert.ok(retryFirst !== undefined, "the retry rewrite must carry a message");
assert.match(
	contentText(requireRecord(messageContent(retryFirst).at(0), "first content item")),
	/Image omitted/,
);
assert.equal(
	decodeCount() - beforeRetry,
	1,
	"failed decoding must be retried, never retained as a successful cache entry",
);

const oversized = [
	{
		role: "user",
		content: [
			{ type: "image", data: "A".repeat(32 * 1024 * 1024 + 1), mimeType: "image/png" },
			{ type: "image", data: SMALL_PNG, mimeType: "image/png" },
		],
	},
];
const oversizedMessages = contextResult(
	await context({ messages: oversized }, { model: anthropicModel }),
);
const oversizedFirst = oversizedMessages.at(0);
assert.ok(oversizedFirst !== undefined, "the oversized rewrite must carry a message");
const oversizedContent = messageContent(oversizedFirst);
assert.match(
	contentText(requireRecord(oversizedContent.at(0), "first content item")),
	/resize safety limit/,
);
assert.equal(oversizedContent.at(1)?.["type"], "image");

// The guard requires a Claude model on the anthropic-messages API: Claude
// behind a gateway or proxy hits the same Anthropic image limits, while
// non-Claude models sharing that wire API (and non-Anthropic APIs from the
// same providers) keep their source images untouched.
const gatewayWide = [
	{ role: "user", content: [{ type: "image", data: WIDE_PNG, mimeType: "image/png" }] },
];
const gatewayMessages = contextResult(
	await context(
		{ messages: gatewayWide },
		{
			model: { provider: "cloudflare-ai-gateway", api: "anthropic-messages", id: "claude-fable-5" },
		},
	),
);
const gatewayFirst = gatewayMessages.at(0);
assert.ok(gatewayFirst !== undefined, "the gateway rewrite must carry a message");
const gatewayContent = messageContent(gatewayFirst);
assert.match(
	contentText(requireRecord(gatewayContent.at(0), "first content item")),
	/original 2001x1, displayed at 2000x1/,
);
assert.equal(gatewayContent.at(1)?.["type"], "image");
const namespacedClaude = [
	{ role: "user", content: [{ type: "image", data: SMALL_BMP, mimeType: "image/bmp" }] },
];
const namespacedMessages = contextResult(
	await context(
		{ messages: namespacedClaude },
		{
			model: {
				provider: "vercel-ai-gateway",
				api: "anthropic-messages",
				id: "anthropic/claude-opus-5",
			},
		},
	),
);
const namespacedFirst = namespacedMessages.at(0);
assert.ok(namespacedFirst !== undefined, "the namespaced rewrite must carry a message");
assert.match(
	contentText(requireRecord(messageContent(namespacedFirst).at(0), "first content item")),
	/does not support this image type/,
);
const vercelNonClaude = [
	{ role: "user", content: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
];
assert.equal(
	await context(
		{ messages: vercelNonClaude },
		{
			model: { provider: "vercel-ai-gateway", api: "anthropic-messages", id: "openai/gpt-5.6-sol" },
		},
	),
	undefined,
	"non-Claude models on the anthropic-messages API must keep source images",
);
const gatewayNonClaude = [
	{ role: "user", content: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
];
assert.equal(
	await context(
		{ messages: gatewayNonClaude },
		{ model: { provider: "cloudflare-ai-gateway", api: "openai-completions", id: "gpt-5.6-sol" } },
	),
	undefined,
);

// Official Pi catalog entries declare maxPerRequest + ingestion resize (not enforced at
// request time when images.autoResize is false); the kit guard must stay active on that shape.
await runHandlers("session_start");
const officialCatalogMessages = [
	{ role: "user", content: [{ type: "image", data: WIDE_PNG, mimeType: "image/png" }] },
];
const beforeOfficialCatalog = decodeCount();
const officialCatalogResult = contextResult(
	await context(
		{ messages: officialCatalogMessages },
		{
			model: {
				...anthropicModel,
				inputLimits: {
					maxRequestBytes: 33_554_432,
					images: {
						maxPerRequest: 600,
						resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
					},
				},
			},
		},
	),
);
assert.equal(
	decodeCount() - beforeOfficialCatalog,
	1,
	"official catalog inputLimits shape (maxPerRequest + resize only) must still run the kit image guard",
);
assert.notEqual(
	messageContent(requireRecord(officialCatalogResult.at(0), "official catalog user")).at(0)?.[
		"data"
	],
	WIDE_PNG,
);

await test("only a native-budget host with a positive dimension or byte limit defers resizing", async () => {
	const native =
		("supportsNativeImageBudget" in sdkModule && sdkModule.supportsNativeImageBudget === true) ||
		("applyRequestImageBudget" in sdkModule &&
			typeof sdkModule.applyRequestImageBudget === "function");
	for (const [images, defer] of [
		[{ maxDimension: 8000, maxBase64Bytes: 10_485_760 }, native],
		[{ maxDimension: 8000 }, native],
		[{ maxBase64Bytes: 10_485_760 }, native],
		[{ maxDimension: Infinity, maxBase64Bytes: 0 }, false],
		[{ maxDimension: -1, maxBase64Bytes: NaN }, false],
	] as const) {
		await runHandlers("session_start");
		const before = decodeCount();
		const result = await context(
			{ messages: officialCatalogMessages },
			{ model: { ...anthropicModel, inputLimits: { maxRequestBytes: 33_554_432, images } } },
		);
		assert.equal(result === undefined, defer);
		assert.equal(decodeCount() - before, defer ? 0 : 1);
		assert.equal(officialCatalogMessages[0]?.content[0]?.data, WIDE_PNG);
	}
});

await test("malformed image parts are ignored and synchronous decode failures release all slots", async () => {
	for (const part of [
		{ type: "image", data: 1, mimeType: "image/png" },
		{ type: "image", data: "foo" },
	]) {
		assert.equal(isImagePart(part), false);
		assert.equal(
			await context({ messages: [{ role: "user", content: [part] }] }, { model: anthropicModel }),
			undefined,
		);
	}
	const cache = new ImageGuardCache();
	const content = Array.from({ length: 9 }, (_, i) => ({
		type: "image",
		mimeType: "image/png",
		data: Buffer.from([i]).toString("base64"),
	}));
	let calls = 0;
	const result = await resizeContextImages([{ role: "user", content }], cache, {
		resizeImage: () => {
			calls++;
			throw new Error("decoder unavailable");
		},
	});
	assert.equal(calls, content.length);
	assert.equal(
		result?.[0]?.content.every((part) => part.type === "text"),
		true,
	);
	assert.equal(cache.entries.size, 0);
});

await runHandlers("session_compact");
const afterCompaction = [
	{ role: "compactionSummary", summary: "Earlier context" },
	{ role: "branchSummary", summary: "Earlier branch" },
	{ role: "bashExecution", command: "pwd", output: "/tmp" },
	{ role: "user", content: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
];
const compactionMessages = contextResult(
	await context({ messages: afterCompaction }, { model: anthropicModel }),
);
const compactionUser = compactionMessages.at(3);
assert.ok(compactionUser !== undefined, "the post-compaction rewrite must carry the user message");
assert.equal(
	requireRecord(messageContent(compactionUser).at(0), "first content item")["type"],
	"text",
);

console.log(
	JSON.stringify({
		ok: true,
		nonAnthropic: "unchanged",
		anthropicUnchanged: "preserved",
		anthropicResize: "resized",
		mimeAwareCache: "preserved",
		customImage: "resized",
		unsupportedCustomImage: "omitted",
		anthropicResizeFailure: "omitted",
		oversizedSource: "omitted",
		claudeRoutes: "gateway+namespaced claude guarded, non-claude and non-anthropic APIs untouched",
		compaction: "cleared",
	}),
);
