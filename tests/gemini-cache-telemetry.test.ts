import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import {
	generateContent,
	mockGoogle,
	openSession,
	override,
	rowsAt,
	secretAnswer,
	secretPrompt,
	secretSystem,
	setEnv,
	sse,
} from "./support/gemini-telemetry.test-support.ts";
import { requireRecord } from "./support/test-harness.test-support.ts";

await test("GenerateContent records SDK prefix fingerprints, usage, and one private row per turn", async (t) => {
	let changed = false;
	const { cwd, journal, session, close } = await openSession(
		t,
		"google-generative-ai",
		"gemini-4-carbon",
		(pi) => {
			pi.on("before_agent_start", (event) => ({
				systemPrompt: changed ? `${secretSystem} changed` : secretSystem,
				systemPromptOptions: event.systemPromptOptions,
			}));
		},
	);
	setEnv(t, override);
	setEnv(t, "PI_CODING_AGENT_DIR", cwd);
	const bodies = mockGoogle(t, () => generateContent(120));
	session.setActiveToolsByName([]);
	await session.prompt(secretPrompt);
	changed = true;
	session.setActiveToolsByName(["read", "grep"]);
	await session.prompt("Follow up.");
	await close();

	const rows = await rowsAt(join(cwd, "telemetry", "gemini-cache-telemetry.jsonl"));
	assert.equal(rows.length, 2);
	const [first, second] = rows;
	assert.ok(first && second);
	assert.equal(first["sessionId"], journal.getSessionId());
	assert.equal(first["inputShape"], "full");
	assert.equal(first["inputItemCount"], 1);
	assert.ok(
		typeof first["systemHash"] === "string" && first["systemHash"] !== second["systemHash"],
	);
	assert.equal(first["toolCount"], 0);
	assert.equal(first["rawCachedKeyPresent"], true);
	assert.equal(first["rawTotalCachedTokens"], 120);
	assert.equal(first["rawTotalInputTokens"], 150);
	assert.equal(first["promptTokens"], 150);
	assert.equal(first["gapMs"], null);
	assert.equal(second["toolCount"], 2);
	assert.equal(second["toolsHashChanged"], true);
	assert.equal(second["genConfigHashChanged"], true);
	assert.equal(second["systemHashChanged"], true);
	assert.equal(second["prevPromptTokens"], 150);
	assert.equal(second["estMissedTokens"], 0);
	assert.equal(bodies.length, 2);
	assert.ok(JSON.stringify(bodies[0]).includes(secretPrompt));
	assert.ok(JSON.stringify(bodies[0]).includes(secretSystem));
	assert.equal(Object.hasOwn(bodies[0] ?? {}, "systemHash"), false);
	const journalPath = journal.getSessionFile();
	assert.ok(journalPath !== undefined);
	const entries = (await readFile(journalPath, "utf8"))
		.trimEnd()
		.split("\n")
		.map((line) => requireRecord(JSON.parse(line), "journal entry"));
	// Fitch Pi writes its own runtime metadata at startup.
	assert.deepEqual(
		entries.filter((entry) => entry["type"] === "custom" && entry["customType"] !== "pi.runtime"),
		[],
	);
});

const interactionId = (n: number): string => `interaction-000${n}-not-for-log`;

function interaction(n: number, cached?: number): Response {
	return sse([
		{ event_type: "step.start", index: 0, step: { type: "model_output" } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: secretAnswer } },
		{ event_type: "step.stop", index: 0 },
		{
			event_type: "interaction.completed",
			interaction: {
				id: interactionId(n),
				status: "completed",
				usage: {
					total_input_tokens: 100 + n * 10,
					total_output_tokens: 10,
					...(cached === undefined ? {} : { total_cached_tokens: cached }),
				},
			},
		},
	]);
}

await test(
	"Interactions distinguishes chained hits, omitted and zero counts, and native 400 replay",
	{
		skip:
			(getApiProvider("google-interactions") === undefined ||
				!googleProvider()
					.getModels()
					.some((entry: { api: string }) => entry.api === "google-interactions")) &&
			"host has no stateful Gemini Developer API Interactions route",
	},
	async (t) => {
		const { cwd, session, close } = await openSession(t, "google-interactions", "gemini-4-neon");
		const path = join(cwd, "telemetry.jsonl");
		setEnv(t, override, path);
		const replies = [
			interaction(1, 0),
			interaction(2, 100),
			interaction(3),
			interaction(4, 0),
			Response.json(
				{
					error: {
						code: 400,
						message: "previous_interaction_id must point to a stored interaction",
					},
				},
				{ status: 400 },
			),
			interaction(5, 5),
		];
		const bodies = mockGoogle(t, () => {
			const reply = replies.shift();
			assert.ok(reply, "unexpected provider request");
			return reply;
		});
		for (const text of [secretPrompt, "Hit", "Omitted", "Zero", "Replay"]) {
			await session.prompt(text);
		}
		await close();
		assert.equal(replies.length, 0);
		assert.deepEqual(
			bodies.map((body) => body["previous_interaction_id"] ?? null),
			[null, interactionId(1), interactionId(2), interactionId(3), interactionId(4), null],
		);
		const rows = await rowsAt(path);
		for (const [field, expected] of [
			["attemptCount", [1, 1, 1, 1, 2]],
			["httpStatuses", [[200], [200], [200], [200], [400, 200]]],
			["inputShape", ["full", "delta", "delta", "delta", "full"]],
			["hasPreviousInteractionId", [false, true, true, true, false]],
			["rawCachedKeyPresent", [true, true, false, true, true]],
			["rawTotalCachedTokens", [0, 100, null, 0, 5]],
			["rawTotalInputTokens", [110, 120, 130, 140, 150]],
			["estMissedTokens", [0, 0, 120, 130, 0]],
		] as const) {
			assert.deepEqual(
				rows.map((row) => row[field]),
				expected,
				field,
			);
		}
		assert.equal(rows[1]?.["prevInteractionPrefix"], "interaction-0001");
		assert.ok(rows.every((row) => row["stopReason"] === "stop"));
		assert.ok(
			rows.every((row) =>
				["systemHashChanged", "toolsHashChanged", "genConfigHashChanged"].every(
					(key) => row[key] === false,
				),
			),
		);
	},
);

for (const [model, supported] of [
	["models/gemini-helium", true],
	["gemini-4-helium", true],
	["gemini-2.5-flash", false],
] as const) {
	await test(`GenerateContent ${supported ? "records" : "ignores"} cache usage for ${model}`, async (t) => {
		const { cwd, session, close } = await openSession(t, "google-generative-ai", model);
		const path = join(cwd, "rows.jsonl");
		setEnv(t, override, path);
		const bodies = mockGoogle(t, () => generateContent(120));
		await session.prompt(secretPrompt);
		await close();
		assert.equal(bodies.length, 1);
		const message = session.messages.at(-1);
		assert.ok(message?.role === "assistant" && message.stopReason === "stop");
		if (supported) {
			const rows = await rowsAt(path);
			assert.equal(rows.length, 1);
			assert.equal(rows[0]?.["model"], model);
			assert.equal(rows[0]["rawTotalCachedTokens"], 120);
			assert.equal(rows[0]["cacheRead"], 120);
		} else {
			await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
		}
	});
}
