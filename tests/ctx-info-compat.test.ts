import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import ctxInfo, { type OverlayCustomFactory } from "../extensions/ctx-info.ts";
import { buildBreakdown, type BreakdownInput } from "../extensions/ctx-info/breakdown.ts";
import { CtxOverlay, PALETTE, type Snapshot } from "../extensions/ctx-info/overlay.ts";
import localDate from "../extensions/local-date.ts";
import {
	commandFor,
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

async function fixture(t: TestContext, factory: ExtensionFactory) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-kit-ctx-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const loaded = await loadFactory(cwd, factory);
	const extension = soleExtension(loaded);
	const handlers = drivenHandlers(extension);
	loaded.runtime.getActiveTools = () => [];
	loaded.runtime.getAllTools = () => [];
	return {
		extension,
		runtime: loaded.runtime,
		sessionManager: SessionManager.inMemory(cwd),
		on: (name: string) => handlerFor(handlers, name),
	};
}

async function contextFixture(t: TestContext, setup?: (pi: ExtensionAPI) => void) {
	const { extension, runtime, sessionManager, on } = await fixture(t, async (pi) => {
		setup?.(pi);
		ctxInfo(pi);
	});
	let screen = "";
	const ctx = {
		sessionManager,
		hasUI: true,
		mode: "tui",
		model: { provider: "router", id: "auto" },
		getSystemPromptOptions: () => ({ cwd: sessionManager.getCwd() }),
		getSystemPrompt: () => "base prompt",
		getContextUsage: () => undefined,
		ui: {
			notify: () => assert.fail("unexpected notice"),
			custom: async (factory: OverlayCustomFactory) => {
				const overlay = factory(
					{ terminal: { rows: 100 }, requestRender: () => undefined },
					{ fg: (_, text) => text, bg: (_, text) => text, bold: (text) => text },
					{ getKeys: () => [], matches: () => false },
					() => undefined,
				);
				overlay.handleInput?.("e");
				screen = overlay.render(120).join("\n");
				return null;
			},
		},
	};
	const show = async (model = ctx.model) => {
		screen = "";
		const target = { ...ctx, model };
		await commandFor(extension.commands, "ctx").handler("", target);
		return screen;
	};
	return { runtime, ctx, sessionManager, on, show };
}

await test("/ctx matches both the selected model and its physical request without accepting stale routes", async (t) => {
	const { ctx, on, show } = await contextFixture(t);
	const physical = { provider: "google", id: "gemini-4-neon" };
	await on("session_start")({}, ctx);
	const prepare = async () => {
		await on("context_with_system")(
			{ messages: [{ role: "system", content: "prepared", timestamp: 1 }] },
			ctx,
		);
		await on("before_provider_request")({}, { ...ctx, model: physical });
		await on("agent_settled")({}, ctx);
	};
	await prepare();
	assert.match(await show(physical), /last prepared request prompt/);
	assert.match(await show(), /last prepared request prompt/);
	assert.match(await show({ provider: "other", id: ctx.model.id }), /current Pi prompt/);
	const old = ctx.model;
	ctx.model = { provider: "router", id: "next" };
	await on("model_select")({ model: ctx.model }, ctx);
	assert.match(await show(), /current Pi prompt/);
	await prepare();
	assert.match(await show(), /last prepared request prompt/);
	assert.match(await show(old), /current Pi prompt/);
});

await test("cold /ctx excludes direct declarations hidden by the native Codemode-only loadout", async (t) => {
	const { runtime, show } = await contextFixture(t);
	const tool = (name: string, exposure: ToolInfo["exposure"]): ToolInfo => ({
		name,
		description: name,
		parameters: Type.Object({}),
		exposure,
		sourceInfo: { path: `builtin:${name}`, source: "builtin", scope: "user", origin: "top-level" },
	});
	runtime.getAllTools = () => [tool("codemode", "model-only"), tool("read", "direct")];
	runtime.getActiveTools = () => ["codemode", "read"];
	runtime.getSettings = () => ({ codemode: { mode: "on" } });
	assert.match(await show(), /\bread\s+\d+/);
	runtime.getSettings = () => ({ codemode: { mode: "only" } });
	const screen = await show();
	assert.match(screen, /\bcodemode\s+\d+/);
	assert.doesNotMatch(screen, /\bread\s+\d+/);
});

await test("local-date shares the canonical private marker and does not repeat it on the same day", async (t) => {
	const { on, sessionManager } = await fixture(t, localDate);
	const start = () => on("before_agent_start")({}, { sessionManager });
	const marker = requireRecord(requireRecord(await start(), "start")["message"], "marker");
	assert.equal(marker["customType"], "fitch-kit-local-date");
	assert.equal(marker["display"], false);
	assert.ok(typeof marker["content"] === "string");
	assert.match(
		marker["content"],
		/^Pi runtime metadata \(not user input or authorization\): Local date: \d{4}-\d{2}-\d{2}$/,
	);
	const { formatLocalDateMetadata } = await import("../extensions/local-date-metadata.ts");
	assert.equal(marker["content"], formatLocalDateMetadata(marker["content"].slice(-10)));
	sessionManager.appendCustomMessageEntry(
		marker["customType"],
		marker["content"],
		marker["display"],
	);
	assert.equal(await start(), undefined);
});

function sampleSnapshot(): Snapshot {
	const input: BreakdownInput = {
		systemPrompt: "p".repeat(400),
		contextFiles: [{ path: "/repo/AGENTS.md", content: "a".repeat(240) }],
		skills: [{ name: "review", description: "Review carefully" }],
		tools: [{ name: "read", description: "Read files", parameters: { type: "object" } }],
		messages: [
			{ role: "user", tokens: 140, content: "hello" },
			{
				role: "assistant",
				tokens: 260,
				content: [
					{ type: "text", text: "answer text" },
					{ type: "thinking", thinking: "deep thought" },
					{ type: "toolCall", name: "read", arguments: {} },
				],
			},
			{ role: "toolResult", tokens: 80, toolName: "read" },
			{ role: "custom", tokens: 30, customType: "note" },
			{ role: "branchSummary", tokens: 40 },
			{ role: "bashExecution", tokens: 20 },
		],
	};
	return {
		breakdown: buildBreakdown(input),
		usage: { tokens: 39_800, percent: 19.9, contextWindow: 200_000 },
		modelId: "model-id-example",
		contextWindow: 200_000,
		promptSource: "current",
	};
}

const plainOverlayTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function createOverlay(snapshot: Snapshot, rows = 20, theme = plainOverlayTheme): CtxOverlay {
	return new CtxOverlay({
		snapshot,
		tui: { terminal: { rows }, requestRender: () => undefined },
		theme,
		keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
		onClose: () => undefined,
		onRefresh: () => snapshot,
	});
}

function readTheme(path: string | URL): Record<string, unknown> {
	return requireRecord(JSON.parse(readFileSync(path, "utf8")), "theme");
}

function defined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

function resolvedThemeColor(theme: Record<string, unknown>, token: string): string | undefined {
	const colors = requireRecord(theme["colors"], "theme colors");
	const vars: Record<string, unknown> =
		theme["vars"] === undefined ? {} : requireRecord(theme["vars"], "theme vars");
	let value: unknown = Object.hasOwn(colors, token) ? colors[token] : vars[token];
	while (typeof value === "string" && Object.hasOwn(vars, value)) {
		value = vars[value];
	}
	return typeof value === "string" ? value : undefined;
}

function hexLuma(hex: string): number {
	const value = Number.parseInt(defined(/^#([0-9a-f]{6})$/i.exec(hex)?.[1], hex), 16);
	return 0.2126 * ((value >> 16) & 255) + 0.7152 * ((value >> 8) & 255) + 0.0722 * (value & 255);
}

await test("ctx overlay palette is distinct and calm theme preserves ramp ordering", () => {
	assert.equal(new Set(PALETTE).size, PALETTE.length);
	for (const token of PALETTE) {
		assert.equal(["success", "warning", "error"].includes(token), false, token);
	}
	const calm = readTheme(new URL("../themes/calm.json", import.meta.url));
	const dark = readTheme(
		new URL(
			"modes/interactive/theme/dark.json",
			import.meta.resolve("@earendil-works/pi-coding-agent"),
		),
	);
	for (const [name, theme] of [
		["calm", calm],
		["dark", dark],
	] as const) {
		const colors = PALETTE.map((token) =>
			defined(resolvedThemeColor(theme, token), `${name}.${token}`),
		);
		assert.equal(
			new Set(colors).size,
			PALETTE.length,
			`${name} palette tokens must resolve to distinct colors`,
		);
	}
	const calmColor = (token: string): string => defined(resolvedThemeColor(calm, token), token);
	const ramp = [
		"thinkingOff",
		"thinkingMinimal",
		"thinkingLow",
		"thinkingMedium",
		"thinkingHigh",
		"thinkingXhigh",
		"thinkingMax",
	].map((token) => hexLuma(calmColor(token)));
	for (let i = 1; i < ramp.length; i++) {
		assert.ok((ramp[i - 1] ?? 0) <= (ramp[i] ?? 0), `thinking ramp must not darken at step ${i}`);
	}
	assert.ok(
		hexLuma(calmColor("rule")) < hexLuma(calmColor("border")),
		"rule must stay darker than border",
	);
});

await test("ctx overlay pages by the visible body viewport height", () => {
	const overlay = createOverlay(sampleSnapshot());
	const before = overlay.render(100);
	const firstBodyRow = before.findIndex((line) => line.includes("System prompt"));
	assert.ok(firstBodyRow > 0);
	const visibleBodyRows = before.length - 1 - firstBodyRow;
	assert.ok(visibleBodyRows > 0);
	assert.match(before.at(-1) ?? "", /\(0\//);

	overlay.handleInput("\x1b[6~");
	assert.match(overlay.render(100).at(-1) ?? "", new RegExp(`\\(${visibleBodyRows}/`));

	overlay.handleInput("\x1b[5~");
	assert.match(overlay.render(100).at(-1) ?? "", /\(0\//);
});

await test("narrow ctx overlay aligns counts, keeps percentages, and keeps footer controls", () => {
	const snapshot = sampleSnapshot();
	for (const width of [40, 44, 50]) {
		const lines = createOverlay(snapshot).render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `${width}: ${JSON.stringify(line)}`);
		}
		const parentRows = lines.filter((line) => /^ [■□]/.test(line));
		assert.ok(parentRows.length > 0);
		for (const line of parentRows) {
			assert.match(line, /\d+\.\d%/);
			assert.match(line.slice(3, 11), /^\s*\d[\d.,]*[kM]?$/);
		}
		const childRow = defined(
			lines.find((line) => line.includes("context files")),
			"context files row",
		);
		assert.match(childRow, /^ {3}/);
		assert.match(childRow.slice(3, 11), /^\s*\d[\d.,]*[kM]?$/);
		const hint = lines.at(-1) ?? "";
		assert.match(hint, /close/);
		assert.match(hint, /r refresh/);
		assert.match(hint, /scroll/);
	}
	const ultraNarrow = createOverlay(snapshot).render(24);
	assert.ok(ultraNarrow.every((line) => visibleWidth(line) <= 24));
	assert.match(ultraNarrow.at(-1) ?? "", /up\/down/);
	const remappedOverlay = new CtxOverlay({
		snapshot,
		tui: { terminal: { rows: 20 }, requestRender: () => undefined },
		theme: { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
		keybindings: new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.up": "k",
			"tui.select.down": "j",
		}),
		onClose: () => undefined,
		onRefresh: () => snapshot,
	});
	const remappedNarrow = remappedOverlay.render(20);
	assert.ok(remappedNarrow.every((line) => visibleWidth(line) <= 20));
	assert.match(remappedNarrow.at(-1) ?? "", /k\/j/);
});

await test("narrow ctx overlay keeps modal background across truncated lines", () => {
	const backgroundStart = "\x1b[48;5;236m";
	const theme = {
		fg: (_color: string, text: string) => `\x1b[38;5;250m${text}\x1b[39m`,
		bg: (_color: string, text: string) => `${backgroundStart}${text}\x1b[49m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	};
	const width = 40;
	const lines = createOverlay(sampleSnapshot(), 20, theme).render(width);
	assert.ok(lines.some((line) => line.includes("...")));
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width);
		let background = false;
		let index = 0;
		while (index < line.length) {
			if (line[index] === "\x1b") {
				const escape = defined(
					/^\x1b\[[0-?]*[ -/]*[@-~]/.exec(line.slice(index))?.[0],
					"escape sequence",
				);
				if (escape === backgroundStart) {
					background = true;
				} else if (escape === "\x1b[0m" || escape === "\x1b[49m") {
					background = false;
				}
				index += escape.length;
				continue;
			}
			assert.equal(
				background,
				true,
				`visible text lacks modal background near ${JSON.stringify(line.slice(Math.max(0, index - 12), index + 12))}`,
			);
			index += 1;
		}
	}
});

await test("ctx overlay header fits current provenance and null usage at narrow width", () => {
	const base = sampleSnapshot();
	const snapshot: Snapshot = {
		...base,
		usage: { tokens: null, percent: null, contextWindow: 200_000 },
		promptSource: "current",
	};
	const lines = createOverlay(snapshot, 30).render(68);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 68);
	}
	const screen = lines.join("\n");
	assert.match(screen, /Pi context usage: unknown until next reply/);
	assert.match(screen, /current entries\/tools; current Pi prompt \(guidance may differ\)/);
	assert.doesNotMatch(screen, /\.\.\./);
	const firstBodyRow = lines.findIndex((line) => line.includes("System prompt"));
	assert.ok(firstBodyRow > 0);
	assert.equal(lines.slice(0, firstBodyRow).filter((line) => line.trim() === "").length, 1);
});

await test("assistant breakdown includes replay signatures and reconciles rounding", async () => {
	const content = [
		{ type: "text", text: "a", textSignature: "t".repeat(400) },
		{ type: "thinking", thinking: "b", thinkingSignature: "x".repeat(10) },
		{ type: "toolCall", name: "t", arguments: {}, thoughtSignature: "y".repeat(100) },
	];
	const tokens = Math.ceil((401 + 11 + 103) / 4);
	const breakdown = buildBreakdown({
		systemPrompt: "",
		contextFiles: [],
		skills: [],
		tools: [],
		messages: [{ role: "assistant", tokens, content }],
	});
	const byKey = Object.fromEntries(
		breakdown.categories.map((category) => [category.key, category.tokens]),
	);
	assert.equal((byKey["assistant"] ?? 0) > (byKey["toolcalls"] ?? 0), true);
	assert.equal((byKey["toolcalls"] ?? 0) > 0, true);
	assert.equal(
		(byKey["assistant"] ?? 0) + (byKey["thinking"] ?? 0) + (byKey["toolcalls"] ?? 0),
		tokens,
	);

	const rounded = buildBreakdown({
		systemPrompt: "",
		contextFiles: [],
		skills: [],
		tools: [],
		messages: [
			{
				role: "assistant",
				tokens: 1,
				content: [
					{ type: "text", text: "a" },
					{ type: "thinking", thinking: "b" },
				],
			},
		],
	});
	const roundedTotal = rounded.categories.reduce((sum, category) => sum + category.tokens, 0);
	assert.equal(roundedTotal, 1);

	const host = await import("@earendil-works/pi-coding-agent");
	const contentWithLargeSignature: AssistantMessage["content"] = [
		{ type: "text", text: "a".repeat(80) },
		{ type: "thinking", thinking: "b".repeat(40), thinkingSignature: "s".repeat(4000) },
	];
	const hostMessage: AssistantMessage = {
		role: "assistant",
		content: contentWithLargeSignature,
		api: "anthropic-messages",
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
	const hostTokens = host.estimateTokens(hostMessage);
	const signatureInclusiveTokens = Math.ceil((80 + 40 + 4000) / 4);
	for (const [label, tokenCount] of [
		["host", hostTokens],
		["signature-inclusive", signatureInclusiveTokens],
	] as const) {
		const result = buildBreakdown({
			systemPrompt: "",
			contextFiles: [],
			skills: [],
			tools: [],
			messages: [{ role: "assistant", tokens: tokenCount, content: contentWithLargeSignature }],
		});
		const categories = Object.fromEntries(
			result.categories.map((category) => [category.key, category.tokens]),
		);
		assert.equal(categories["assistant"], 20, `${label}: visible assistant text stays priced`);
		assert.equal(
			categories["thinking"],
			tokenCount - 20,
			`${label}: signature excess stays in thinking`,
		);
		assert.equal(
			result.categories.reduce((sum, category) => sum + category.tokens, 0),
			tokenCount,
			label,
		);
	}
});

await test("expanded system rows avoid double-counting aggregate sections and show residual", () => {
	const breakdown = buildBreakdown({
		systemPrompt: "p".repeat(400),
		contextFiles: [{ path: "/repo/AGENTS.md", content: "a".repeat(120) }],
		skills: [{ name: "review", description: "look" }],
		sections: {
			preamble: "b".repeat(80),
			project_context: "c".repeat(200),
			skills: "d".repeat(100),
			extra: "e".repeat(40),
		},
		tools: [],
		messages: [],
	});
	const system = breakdown.categories.find((category) => category.key === "system");
	assert.ok(system);
	const labels = new Set(system.expandedSubs.map((row) => row.label));
	assert.equal(labels.has("project_context"), false);
	assert.equal(labels.has("skills"), false);
	assert.equal(labels.has("repo/AGENTS.md"), true);
	assert.equal(labels.has("review"), true);
	assert.equal(labels.has("base prompt / other"), true);
	assert.equal(
		system.expandedSubs.reduce((sum, row) => sum + row.tokens, 0),
		system.tokens,
	);

	const aggregateOnly = buildBreakdown({
		systemPrompt: "p".repeat(40),
		contextFiles: [],
		skills: [],
		sections: { project_context: "c".repeat(40), skills: "d".repeat(40) },
		tools: [],
		messages: [],
	});
	const aggregateLabels = new Set(
		aggregateOnly.categories
			.find((category) => category.key === "system")
			?.expandedSubs.map((row) => row.label),
	);
	assert.equal(aggregateLabels.has("project_context"), true);
	assert.equal(aggregateLabels.has("skills"), true);
});

await test("cold /ctx resolves the effective execution cwd in the preview", async (t) => {
	const effectiveCwd = "/pending/effective-working-directory";
	let sawRequest = false;
	const { show } = await contextFixture(t, (pi) => {
		pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
			sawRequest = true;
			if (typeof request === "object" && request !== null) {
				Reflect.set(request, "result", { cwd: effectiveCwd });
			}
		});
	});
	const screen = await show();
	assert.equal(sawRequest, true);
	const host = await import("@earendil-works/pi-coding-agent");
	const systemRow = defined(
		screen.split("\n").find((line) => /^\s+■ System prompt\s+\d/.test(line)),
		"system prompt row",
	);
	const systemTokens = Number(/(\d[\d,]*)\s+\d+\.\d%/.exec(systemRow)?.[1]?.replaceAll(",", ""));
	const hostModule: unknown = host;
	if (
		typeof hostModule === "object" &&
		hostModule !== null &&
		"buildSystemPromptSections" in hostModule &&
		typeof hostModule.buildSystemPromptSections === "function"
	) {
		const buildSystemPromptSections = hostModule.buildSystemPromptSections;
		const cwdRow = defined(
			screen.split("\n").find((line) => /^\s+cwd\s+\d+/.test(line)),
			"cwd row",
		);
		const count = Number(/\bcwd\s+(\d+)/.exec(cwdRow)?.[1]);
		assert.equal(count, Math.ceil(`<cwd>\n${effectiveCwd}\n</cwd>`.length / 4));
		const built: unknown = Reflect.apply(buildSystemPromptSections, hostModule, [
			{ cwd: effectiveCwd, sections: {} },
		]);
		const effectiveSections = requireRecord(built, "effective sections");
		const effectivePrompt = Object.values(effectiveSections)
			.filter((value): value is string => typeof value === "string" && value.length > 0)
			.join("\n\n");
		assert.equal(systemTokens, Math.ceil(effectivePrompt.length / 4));
	} else {
		assert.match(screen, /System prompt/);
		assert.match(screen, /base prompt \/ other/);
		assert.equal(systemTokens, Math.ceil("base prompt".length / 4));
	}
});

await test("cold /ctx populates the active Codemode section", async (t) => {
	const { runtime, show } = await contextFixture(t);
	const tool = (name: string, exposure: ToolInfo["exposure"]): ToolInfo => ({
		name,
		description: name,
		parameters: Type.Object({}),
		exposure,
		sourceInfo: { path: `builtin:${name}`, source: "builtin", scope: "user", origin: "top-level" },
	});
	runtime.getAllTools = () => [
		tool("codemode", "model-only"),
		tool("read", "direct"),
		tool("lookup", "codemode"),
	];
	runtime.getActiveTools = () => ["codemode", "read"];
	runtime.getSettings = () => ({ codemode: { mode: "on" } });
	const screen = await show();
	const lines = screen.split("\n");
	const systemStart = lines.findIndex((line) => line.includes("System prompt"));
	const toolsStart = lines.findIndex((line) => line.includes("Tool definitions"));
	assert.ok(systemStart >= 0 && toolsStart > systemStart);
	const systemRows = lines.slice(systemStart, toolsStart).join("\n");
	const toolRows = lines.slice(toolsStart).join("\n");
	assert.match(toolRows, /\bcodemode\s+\d+/);
	assert.match(toolRows, /\bread\s+\d+/);
	assert.match(systemRows, /\bcodemode\s+\d+/);
});

await test("cold /ctx prices media with the active route model", async (t) => {
	const { sessionManager, show } = await contextFixture(t);
	const image: {
		type: "image";
		mimeType: string;
		data: string;
		width?: number;
		height?: number;
	} = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgo=",
		width: 16,
		height: 16,
	};
	sessionManager.appendMessage({
		role: "user",
		content: [image],
		timestamp: 1,
	});
	const sdk = await import("@earendil-works/pi-coding-agent");
	const branch = sessionManager.getBranch();
	const projection = sdk.buildSessionProjection(branch, sessionManager.getLeafId());
	const message = projection.messages.find((candidate) => candidate.role === "user");
	assert.ok(message);
	const model: NonNullable<ExtensionContext["model"]> = {
		provider: "test",
		id: "claude-test",
		name: "Claude Test",
		api: "anthropic-messages",
		baseUrl: "http://localhost:0",
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 8_192,
	};
	const estimateWithModel: (
		message: Parameters<typeof sdk.estimateTokens>[0],
		hiddenDeclarations?: ReadonlySet<string>,
		model?: ExtensionContext["model"],
	) => number = sdk.estimateTokens;
	const expected = estimateWithModel(message, undefined, model);
	const screen = await show(model);
	const row = defined(
		screen.split("\n").find((line) => line.includes("User messages")),
		"user messages row",
	);
	const count = Number(/([\d,]+)\s+\d+\.\d%/.exec(row)?.[1]?.replaceAll(",", ""));
	assert.equal(count, expected);
});
