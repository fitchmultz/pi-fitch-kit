import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import {
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
	resizeImage,
} from "@earendil-works/pi-coding-agent";
import { ImageGuardCache, prepareClaudeImages } from "../extensions/anthropic-image-guard.ts";
import { resizeContextImages } from "../extensions/anthropic-image-resize.ts";
import { claudeModel, imagePart, screenshot } from "./support/anthropic-image.test-support.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	jsonList,
	makeStoredPng,
	requireRecord,
} from "./support/test-harness.test-support.ts";

await test("a context over the source-byte limit admits the newest screenshots without changing saved turns", async () => {
	const source = "A".repeat(22 * 1024 * 1024);
	const originals = Array.from({ length: 4 }, (_, i) => screenshot(source, i));
	const converted = imagePart(makeStoredPng(1, 1));
	const cases: ReadonlyArray<
		readonly [
			string,
			readonly {
				role: string;
				content: ReturnType<typeof screenshot>["content"];
			}[],
		]
	> = [
		["user turns", originals],
		[
			"one tool result",
			[{ role: "toolResult", content: originals.flatMap(({ content }) => content) }],
		],
	];
	for (const [placement, messages] of cases) {
		const cache = new ImageGuardCache();
		const output = await resizeContextImages(messages, cache, {
			resizeImage: async () => ({
				data: converted.data,
				mimeType: converted.mimeType,
				originalWidth: 1,
				originalHeight: 1,
				width: 1,
				height: 1,
				wasResized: true,
			}),
		});
		assert.ok(output, placement);
		const parts = output.flatMap(({ content }) => content);
		const labels = parts.map((part) => {
			if (part.type === "image") {
				return "image";
			}
			return /resize safety limit/.test(part.text) ? "omitted" : part.text;
		});
		assert.deepEqual(
			labels,
			[
				"Screenshot 0",
				"omitted",
				"Screenshot 1",
				"omitted",
				"Screenshot 2",
				"image",
				"Screenshot 3",
				"image",
			],
			placement,
		);
		assert.deepEqual(
			parts.filter(({ type }) => type === "image"),
			[converted, converted],
		);
		for (const [i, original] of originals.entries()) {
			assert.deepEqual(original, screenshot(source, i));
		}
	}
});

await test("the cache reuses admitted captures without re-decoding a whole branch after eviction", async (t) => {
	const captures = Array.from({ length: 10 }, (_, i) =>
		screenshot(makeStoredPng(160, 160, 123456789 + i * 997), i),
	);
	const first = captures[0]?.content[1];
	assert.ok(first?.type === "image");
	// Four sources and their decoded results fit; ten need eviction of some results.
	const budget = first.data.length * 28;
	for (const count of [4, 10]) {
		const cache = new ImageGuardCache(budget);
		const messages = captures.slice(0, count);
		const decode = t.mock.fn(resizeImage);
		assert.equal(await resizeContextImages(messages, cache, { resizeImage: decode }), undefined);
		assert.equal(decode.mock.callCount(), count);
		decode.mock.resetCalls();
		assert.equal(await resizeContextImages(messages, cache, { resizeImage: decode }), undefined);
		const warm = decode.mock.callCount();
		if (count === 4) {
			assert.equal(warm, 0);
		} else {
			assert.ok(warm > 0 && warm < count, `expected partial reuse, decoded ${warm} of ${count}`);
		}
	}
});

await test("synchronous decoder errors release every slot and failed captures can be retried", async (t) => {
	const messages = Array.from({ length: 9 }, (_, i) => screenshot(makeStoredPng(1, 1, i + 1), i));
	const cache = new ImageGuardCache();
	const fail = t.mock.fn(() => {
		throw new Error("decoder unavailable");
	});
	const output = await resizeContextImages(messages, cache, { resizeImage: fail });
	assert.equal(fail.mock.callCount(), messages.length);
	assert.deepEqual(
		output?.map(({ content }) => content.map(({ type }) => type)),
		messages.map(() => ["text", "text"]),
	);
	assert.equal(
		await prepareClaudeImages(claudeModel, messages, cache),
		undefined,
		"a working decoder can admit the same captures",
	);
});

await test("the context cache distinguishes identical bytes under different media types", async (t) => {
	const cache = new ImageGuardCache();
	const data = makeStoredPng(1, 1);
	const decode = t.mock.fn(async (_bytes: Uint8Array, mimeType: string) => ({
		data,
		mimeType,
		originalWidth: 1,
		originalHeight: 1,
		width: 1,
		height: 1,
		wasResized: false,
	}));
	for (const mimeType of ["image/jpeg", "image/png"]) {
		const result = await resizeContextImages(
			[{ role: "user", content: [imagePart(data, mimeType)] }],
			cache,
			{ resizeImage: decode },
		);
		assert.equal(result, undefined);
	}
	assert.deepEqual(
		decode.mock.calls.map(({ arguments: [, mimeType] }) => mimeType),
		["image/jpeg", "image/png"],
	);
});

await test("loaded guard and writer share results until session start or compaction", async (t) => {
	await using dir = await mkdtempDisposable(join(tmpdir(), "pi-guard-cache-"));
	const loader = new DefaultResourceLoader({
		cwd: dir.path,
		agentDir: dir.path,
		settingsManager: SettingsManager.inMemory({}),
		additionalExtensionPaths: ["anthropic-image-guard.ts", "write-prompt.ts"].map((name) =>
			join(import.meta.dirname, "../extensions", name),
		),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const { errors, extensions, runtime } = loader.getExtensions();
	assert.deepEqual(errors, []);
	const guard = extensions.find((extension) => extension.handlers.has("context_with_system"));
	const writer = extensions.find((extension) => extension.commands.has("draft"));
	assert.ok(guard && writer);
	const handlers = drivenHandlers(guard);
	const journal = SessionManager.inMemory(dir.path);
	const data = makeStoredPng(10, 10);
	journal.appendMessage(screenshot(data));
	const context = () =>
		handlerFor(handlers, "context_with_system")(
			{ messages: journal.buildSessionContext().messages },
			{ model: claudeModel },
		);
	const dispatch = t.mock.method(Worker.prototype, "postMessage");
	assert.equal(await context(), undefined);
	assert.equal(dispatch.mock.callCount(), 1, "a cold capture reaches Pi's resize worker");
	assert.equal(await context(), undefined);
	assert.equal(dispatch.mock.callCount(), 1, "the guard reuses the capture on the next turn");

	let writerRequest: unknown;
	const recordUsage = t.mock.fn(() => {});
	runtime.appendUsage = recordUsage;
	runtime.getSettings = () => ({});
	const draftContext = {
		agentDir: dir.path,
		hasUI: true,
		mode: "rpc",
		isIdle: () => true,
		model: claudeModel,
		thinkingLevel: "off",
		getSystemPrompt: () => "",
		sessionManager: journal,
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
		ui: { notify() {}, select: async () => "Deny" },
	};
	await commandFor(writer.commands, "draft").handler("reuse guard results", draftContext);
	assert.equal(recordUsage.mock.callCount(), 1, "the writer run completes");
	const outgoing = jsonList(
		requireRecord(writerRequest, "writer request")["messages"],
		"writer messages",
	);
	assert.ok(
		outgoing.some((message) => {
			const content = requireRecord(message, "writer message")["content"];
			return (
				Array.isArray(content) &&
				content.some((part: unknown) => requireRecord(part, "content item")["data"] === data)
			);
		}),
		"the writer actually sent the capture",
	);
	assert.equal(dispatch.mock.callCount(), 1, "the writer reuses the guard's native result");

	for (const event of ["session_start", "session_compact"]) {
		await handlerFor(handlers, event)({ type: event }, { sessionManager: journal });
		const before = dispatch.mock.callCount();
		assert.equal(await context(), undefined);
		assert.equal(dispatch.mock.callCount(), before + 1, `${event} invalidates the cache`);
	}
});
