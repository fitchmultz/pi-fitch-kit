import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import localDate from "../extensions/local-date.ts";
import sessionName from "../extensions/session-name.ts";
import {
	assertPrefix,
	inputText,
	lastRequest,
	nameTool,
	namingHarness,
	type Request,
	requestNames,
	unwrapOrigin,
} from "./support/session-name-harness.test-support.ts";

const datePattern = /Local date: (\d{4}-\d\d-\d\d)/;
const dates = (request: Request) =>
	inputText(request.input).flatMap((text) => datePattern.exec(text)?.[1] ?? []);

const probe: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "route_probe",
		label: "Probe",
		description: "A result hidden by one model route",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [{ type: "text", text: "ROUTE_RESULT" }],
			details: undefined,
		}),
	});
	pi.on("context", ({ messages }, ctx) => {
		if (ctx.model?.id !== "filtered") {
			return;
		}
		return {
			messages: messages.filter((message) => {
				if (message.role === "toolResult") {
					return message.toolName !== "route_probe";
				}
				return (
					message.role !== "assistant" ||
					!message.content.some((part) => part.type === "toolCall" && part.name === "route_probe")
				);
			}),
		};
	});
};

const overlay: ExtensionFactory = (pi) => {
	pi.on("context_with_system", ({ messages }) => {
		const first = messages[0];
		if (first === undefined) {
			return;
		}
		const count = messages.filter((message) => message.role === "user").length >= 3 ? 3 : 1;
		const notes = Array.from({ length: count }, () => ({
			role: "custom" as const,
			customType: "fixture-overlay",
			content: "FIXTURE_NOTE",
			display: false,
			timestamp: 0,
		}));
		return { messages: [first, ...notes, ...messages.slice(1)] };
	});
};

await test("a delegated tool loop dates the first new-day request without redating the historical prefix", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date(2031, 11, 31, 23, 59, 59) });
	const f = await namingHarness(t, true);
	const child = await f.open({ factories: [overlay, probe, localDate, sessionName] });
	const unsubscribe = child.subscribe((event) => {
		if (event.type === "tool_execution_end") {
			t.mock.timers.tick(1_000);
		}
	});
	const requests = await f
		.prompt(child, "Cross local midnight", [["route_probe", {}]])
		.finally(unsubscribe);
	const [before, after] = requests;
	assert.ok(before && after);
	assert.ok(!child.getActiveToolNames().includes(nameTool));
	assert.deepEqual(requestNames(after), []);
	assertPrefix(before, after);
	assert.deepEqual(dates(before), ["2031-12-31"]);
	assert.deepEqual(dates(after), ["2031-12-31", "2032-01-01"]);

	const firstReply = child.messages.findIndex((message) => message.role === "assistant");
	assert.ok(firstReply >= 0);
	const historical = await child.extensionRunner.emitContext(child.messages.slice(0, firstReply));
	assert.deepEqual(
		historical.flatMap((message) =>
			message.role === "custom" && typeof message.content === "string"
				? (datePattern.exec(message.content)?.[1] ?? [])
				: [],
		),
		["2031-12-31"],
	);
	const steady = lastRequest(await f.prompt(child, "Continue on the same day"));
	assertPrefix(after, steady);
	assert.deepEqual(dates(steady), dates(after));
	const expanded = lastRequest(await f.prompt(child, "Expand another extension's context overlay"));
	assert.equal(
		inputText(expanded.input)
			.map(unwrapOrigin)
			.filter((text) => text === "FIXTURE_NOTE").length,
		3,
	);
	await child.reload();
	const reloaded = lastRequest(await f.prompt(child, "Continue after reloading extensions"));
	assertPrefix(expanded, reloaded);
	t.mock.timers.tick(86_400_000);
	const tomorrow = lastRequest(await f.prompt(child, "Continue on the next day"));
	assertPrefix(reloaded, tomorrow);
	assert.deepEqual(dates(tomorrow), ["2031-12-31", "2032-01-01", "2032-01-02"]);
});

await test("date replay stays stable when a provider route omits the tool reply that anchors a date", async (t) => {
	for (const startFiltered of [true, false]) {
		await t.test(
			startFiltered ? "reply was always hidden" : "switch hides then restores the reply",
			async (subtest) => {
				subtest.mock.timers.enable({ apis: ["Date"], now: new Date(2031, 11, 31, 23, 59, 59) });
				const f = await namingHarness(subtest);
				const session = await f.open({ factories: [localDate, sessionName, probe] });
				const unfiltered = session.model;
				assert.ok(unfiltered);
				if (startFiltered) {
					await session.setModel(f.filtered);
					await f.prompt(session, "Create an earlier reply with the same timestamp");
				}
				const unsubscribe = session.subscribe((event) => {
					if (event.type === "tool_execution_end") {
						subtest.mock.timers.tick(1_000);
					}
				});
				const requests = await f
					.prompt(session, "Call the tool across midnight", [["route_probe", {}]])
					.finally(unsubscribe);
				const first = requests[0];
				assert.ok(first);
				const completion = lastRequest(requests);
				assertPrefix(first, completion);
				const hidden = startFiltered
					? completion
					: await (async () => {
							assert.match(JSON.stringify(completion.input), /ROUTE_RESULT/);
							await session.setModel(f.filtered);
							return lastRequest(
								await f.prompt(session, "Switch to the route without the tool result"),
							);
						})();
				assert.doesNotMatch(JSON.stringify(hidden.input), /ROUTE_RESULT|route_probe/);
				assert.deepEqual(dates(hidden), ["2031-12-31", "2032-01-01"]);
				await session.reload();
				const replay = lastRequest(
					await f.prompt(session, "Continue without the tool result after reload"),
				);
				assertPrefix(hidden, replay);
				assert.deepEqual(dates(replay), dates(hidden));

				if (startFiltered) {
					const later = lastRequest(
						await f.prompt(session, "Omit another reply on the same day", [["route_probe", {}]]),
					);
					assertPrefix(replay, later);
					assert.deepEqual(dates(later), dates(hidden));
				} else {
					await session.setModel(unfiltered);
					const restored = lastRequest(
						await f.prompt(session, "Return to the route with the tool result"),
					);
					assertPrefix(completion, restored);
					assert.deepEqual(dates(restored), dates(hidden));
				}
			},
		);
	}
});
