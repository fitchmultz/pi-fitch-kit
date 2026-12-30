import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import * as piAi from "@earendil-works/pi-ai";
import {
	claudeWriter,
	createWritePromptHarness,
	googleWriter,
	withWritePromptConfig,
	writerUsage,
	xaiRegistry,
} from "./support/write-prompt-harness.test-support.ts";

type FixtureProvider = "google" | "anthropic" | "xai";

type RouteCase = {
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
};

const routeCases: RouteCase[] = [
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

await describe("write-prompt routing, fallbacks, stop reasons, and accounting", async () => {
	const harness = await createWritePromptHarness();
	after(() => {
		harness.dispose();
	});
	await test("handles all writer route fallback and cancellation cases", async () => {
		for (const item of routeCases) {
			await withWritePromptConfig(harness.agentDir, item.config, async () => {
				const controller = new AbortController();
				const outcomes = new Map<string, string | undefined>([
					["google", item.google],
					["anthropic", item.claude],
					["xai", item.xai],
				]);
				const usageStart = harness.usageRecords.length;
				const calls: Array<[string, string | undefined]> = [];
				harness.resetState();
				let reviewed: string | undefined;
				await harness.writerCommand("draft").handler(
					item.label,
					harness.ctx({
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
									...piAi.fauxAssistantMessage(text ?? `draft from ${model.provider}`, {
										stopReason,
									}),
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
							...harness.baseUi,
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
					harness.usageRecords.slice(usageStart).map((entry) => entry.provider),
					item.want.filter((provider) => outcomes.get(provider) !== "throw"),
					item.label,
				);
				assert.equal(
					harness.notices.filter((note) => note.includes("; trying ")).length,
					item.want.length - 1,
					item.label,
				);
				assert.equal(
					harness.notices.some((note) => note.includes("this draft may be incomplete")),
					item.truncated === true,
					item.label,
				);
				if (item.explicit === true) {
					assert.equal(harness.notices.at(-1), "Rate limited", item.label);
				}
			});
		}
	});

	await test("preserves length-truncated partial drafts and gives stop-reason-specific recovery guidance", async () => {
		harness.resetState();
		let reviewed: string | undefined;
		await harness.writerCommand("draft").handler(
			"length partial",
			harness.ctx({
				modelRegistry: xaiRegistry(() => ({
					text: "partial usable draft",
					stopReason: "length",
				})),
				ui: {
					...harness.baseUi,
					select: async (text: string) => {
						reviewed = text;
						return "Deny";
					},
				},
			}),
		);
		assert.equal(
			reviewed,
			"partial usable draft",
			"length stop preserves partial draft for review",
		);
		assert.ok(
			harness.notices.some((note) =>
				/hit the output limit.*incomplete.*shorten the text/i.test(note),
			),
			"length stop reports a clear truncation warning",
		);

		harness.resetState();
		await harness.writerCommand("draft").handler(
			"length empty",
			harness.ctx({
				modelRegistry: xaiRegistry(() => ({ text: "", stopReason: "length" })),
			}),
		);
		assert.match(
			harness.notices.join("\n"),
			/hit the output limit before returning text; shorten the text or choose a writer model/i,
		);

		for (const [stopReason, pattern] of [
			["error", /Writer failed before returning text/i],
			["toolUse", /tried to call a tool/i],
			["pending", /still pending/i],
			["deferred", /deferred its response/i],
		] as const) {
			harness.resetState();
			await harness.writerCommand("draft").handler(
				`stop reason ${stopReason}`,
				harness.ctx({
					modelRegistry: xaiRegistry(() => ({ text: "", stopReason })),
				}),
			);
			assert.match(harness.notices.at(-1) ?? "", pattern, stopReason);
			assert.doesNotMatch(harness.notices.at(-1) ?? "", /output limit/i, stopReason);
		}

		// /xqc does not expose the internal brief or hide a failed composition pass.
		harness.resetState();
		let xqcCalls = 0;
		let xqcReviewed: string | undefined;
		await harness.writerCommand("xqc").handler(
			"length partial brief",
			harness.ctx({
				modelRegistry: xaiRegistry(async () => {
					xqcCalls += 1;
					if (xqcCalls === 1) {
						return { text: "partial brief cues", stopReason: "length" };
					}
					throw new Error("composition unavailable");
				}),
				ui: {
					...harness.baseUi,
					select: async (text: string) => {
						xqcReviewed = text;
						return "Deny";
					},
				},
			}),
		);
		assert.equal(xqcCalls, 2);
		assert.equal(xqcReviewed, undefined, "xqc does not return the internal brief");
		assert.ok(harness.notices.includes("composition unavailable"));
	});

	await test("skips zero-usage errors and never retries after accounting failures", async () => {
		for (const scenario of ["zero-error", "accounting-error", "accounting-success"] as const) {
			const failAccounting = scenario !== "zero-error";
			const start = harness.usageRecords.length;
			const calls: string[] = [];
			harness.resetState();
			harness.setUsageFailure(failAccounting ? new Error("Journal full") : undefined);
			try {
				await harness.writerCommand("draft").handler(
					"accounting",
					harness.ctx({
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
											model.provider === "google" && scenario !== "accounting-success"
												? "error"
												: "stop",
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
			} finally {
				harness.setUsageFailure(undefined);
			}
			assert.deepEqual(calls, failAccounting ? ["google"] : ["google", "anthropic"]);
			assert.deepEqual(
				harness.usageRecords.slice(start).map((entry) => entry.provider),
				failAccounting ? [] : ["anthropic"],
			);
			if (failAccounting) {
				assert.equal(harness.notices.at(-1), "Could not record writer usage: Journal full");
			}
		}
	});

	await test("reports provider errorMessage without sending partial text", async () => {
		harness.resetState();
		await harness.writerCommand("draft").handler(
			"fail please",
			harness.ctx({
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
		assert.equal(harness.getSent(), undefined);
		assert.equal(harness.notices.at(-1), "boom");
	});
});
