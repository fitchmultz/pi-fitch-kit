import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
	ExtensionFactory,
	ExtensionToolContext,
	ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import sessionName from "../extensions/session-name.ts";
import { nameTool, namingHarness } from "./support/session-name-harness.test-support.ts";
import {
	gate,
	loadFactory,
	offlineToolContext,
	soleExtension,
} from "./support/test-harness.test-support.ts";

async function nameFixture(initialName?: string) {
	const cwd = process.cwd();
	const { runtime, extensions } = await loadFactory(cwd, sessionName);
	const tool = soleExtension({ extensions }).tools.get(nameTool)?.definition;
	assert.ok(tool);
	const context = await offlineToolContext(cwd, nameTool);
	let currentName = initialName;
	const writes: string[] = [];
	runtime.getSessionName = () => currentName;
	runtime.setSessionName = (name) => {
		currentName = name;
		writes.push(name);
	};
	return {
		tool,
		writes,
		currentName: () => currentName,
		setNativeName: (name: string) => {
			currentName = name;
		},
		rename: (
			name: string,
			mode: ExtensionToolContext["mode"] = "print",
			confirm?: ExtensionUIContext["confirm"],
			signal?: AbortSignal,
		) =>
			tool.execute(nameTool, { name }, signal, undefined, {
				...context,
				mode,
				hasUI: confirm !== undefined,
				ui: confirm === undefined ? context.ui : { ...context.ui, confirm },
			}),
	};
}

await test("naming trims surrounding whitespace and reapplying the name leaves the journal alone", async () => {
	const f = await nameFixture();
	const first = await f.rename("  Fix auth refresh  ");
	assert.deepEqual(first.details, { name: "Fix auth refresh", previousName: undefined });
	await f.rename("Fix auth refresh");
	assert.deepEqual(f.writes, ["Fix auth refresh"]);
});

await test("invalid names never change the display name", async (t) => {
	const cases = [
		{ label: "blank", name: "   ", error: /blank/ },
		{ label: "control character", name: "auth\nrefresh", error: /control or formatting/ },
		{
			label: "invisible formatting character",
			name: "auth-\u200Brefresh",
			error: /control or formatting/,
		},
	];
	for (const { label, name, error } of cases) {
		await t.test(label, async () => {
			const f = await nameFixture("auth-refresh");
			await assert.rejects(f.rename(name), error);
			assert.equal(f.currentName(), "auth-refresh");
			assert.deepEqual(f.writes, []);
		});
	}
});

await test("the naming tool rejects undeclared arguments", async () => {
	const f = await nameFixture();
	assert.throws(
		() =>
			validateToolArguments(f.tool, {
				type: "toolCall",
				id: "extra-argument",
				name: nameTool,
				arguments: { name: "valid-name", extra: true },
			}),
		/Validation failed/,
	);
});

await test("protected coordinator and numbered subagent identifiers survive headless renames", async () => {
	const f = await nameFixture("release-Coordinator-Subagent-1-subagent-2");
	await f.rename("planning-coordinator-subagent-1-subagent-2");
	await assert.rejects(
		f.rename("planning-coordinator-subagent-10-subagent-2", "rpc"),
		/subagent-1\b.*set_session_name/,
	);
	await assert.rejects(
		f.rename("planning-subagent-1-subagent-2"),
		/coordinator.*interactive user confirmation/,
	);
	assert.deepEqual(f.writes, ["planning-coordinator-subagent-1-subagent-2"]);
});

await test("an aborted confirmation cannot authorize a rename even if the dialog returns yes", async () => {
	const f = await nameFixture("release-subagent-1");
	const abort = new AbortController();
	const pending = f.rename(
		"release-planning",
		"tui",
		async (_title, _message, options) => {
			assert.equal(options?.signal, abort.signal);
			abort.abort();
			return true;
		},
		abort.signal,
	);
	await assert.rejects(pending, /cancelled/);
	assert.deepEqual(f.writes, []);
});

await test("protected confirmation follows new identifiers added by a concurrent native rename", async (t) => {
	const cases = [
		{
			label: "new token declined",
			duringDialog: "ops-coordinator-subagent-7",
			answers: [true, false],
			expected: "ops-coordinator-subagent-7",
			writes: [],
		},
		{
			label: "new token accepted",
			duringDialog: "ops-subagent-7",
			answers: [true, true],
			expected: "planning",
			writes: ["planning"],
		},
		{
			label: "same token needs no second dialog",
			duringDialog: "ops-coordinator",
			answers: [true],
			expected: "planning",
			writes: ["planning"],
		},
		{
			label: "native rename already reached the target",
			duringDialog: "planning",
			answers: [true],
			expected: "planning",
			writes: [],
		},
	];
	for (const { label, duringDialog, answers, expected, writes } of cases) {
		await t.test(label, async () => {
			const f = await nameFixture("release-coordinator");
			const prompts: string[] = [];
			const result = f.rename("planning", "tui", async (_title, message) => {
				if (prompts.length === 0) {
					f.setNativeName(duringDialog);
				}
				prompts.push(message);
				return answers[prompts.length - 1] ?? false;
			});
			if (answers.includes(false)) {
				await assert.rejects(result, /not confirmed/);
			} else {
				assert.deepEqual((await result).details, { name: "planning", previousName: duringDialog });
			}
			assert.equal(prompts.length, answers.length);
			if (answers.length > 1) {
				assert.match(prompts[1] ?? "", /subagent-7/);
			}
			assert.equal(f.currentName(), expected);
			assert.deepEqual(f.writes, writes);
		});
	}
});

const siblingTool: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "sibling_probe",
		label: "Probe",
		description: "Independent sibling tool",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [{ type: "text", text: "Sibling finished" }],
			details: undefined,
		}),
	});
};

await test("a protected rename queues only other naming calls, with native confirmation and cancellation", async (t) => {
	const cases = [
		{
			answer: "accept",
			firstError: false,
			queuedError: false,
			previous: "release-planning",
			name: "planning-coordinator",
		},
		{
			answer: "deny",
			firstError: true,
			queuedError: false,
			previous: "release-coordinator",
			name: "planning-coordinator",
		},
		{
			answer: "cancel",
			firstError: true,
			queuedError: true,
			previous: undefined,
			name: "release-coordinator",
		},
	] as const;
	for (const { answer, firstError, queuedError, previous, name } of cases) {
		await t.test(answer, async (subtest) => {
			const f = await namingHarness(subtest);
			const siblingEnded = gate();
			const dialogs: string[] = [];
			const { promise: sessionReady, resolve: ready } =
				Promise.withResolvers<Awaited<ReturnType<typeof f.open>>>();
			let abort: Promise<void> | undefined;
			const session = await f.open({
				factories: [sessionName, siblingTool],
				async confirm(_title, message, options) {
					const active = await sessionReady;
					const timeout = new AbortController();
					try {
						assert.equal(
							await Promise.race([
								siblingEnded.promise.then(() => true),
								delay(1000, false, { signal: timeout.signal }),
							]),
							true,
							"the sibling finishes while confirmation is open",
						);
					} finally {
						timeout.abort();
					}
					dialogs.push(message);
					assert.equal(
						active.sessionManager.getSessionName(),
						"release-coordinator",
						"queued rename has not run",
					);
					if (answer !== "cancel") {
						return answer === "accept";
					}
					const signal = options?.signal;
					assert.ok(signal);
					const closed = new Promise<boolean>((resolve) => {
						signal.addEventListener("abort", () => resolve(false), { once: true });
					});
					abort = active.abort();
					return closed;
				},
			});
			ready(session);
			subtest.after(
				session.subscribe((event) => {
					if (event.type === "tool_execution_end" && event.toolName === "sibling_probe") {
						siblingEnded.open();
					}
				}),
			);
			session.setSessionName("release-coordinator");
			try {
				await f.prompt(session, "Rename while a sibling runs", [
					[nameTool, { name: "release-planning" }],
					["sibling_probe", {}],
					[nameTool, { name: "planning-coordinator" }],
				]);
			} finally {
				await abort;
			}
			assert.equal(dialogs.length, 1);
			assert.match(dialogs[0] ?? "", /release-planning.*coordinator/);
			assert.doesNotMatch(dialogs[0] ?? "", /release-coordinator/);
			const results = session.messages.filter((message) => message.role === "toolResult");
			assert.deepEqual(
				results.map(({ toolName, isError }) => [toolName, isError]),
				[
					[nameTool, firstError],
					["sibling_probe", false],
					[nameTool, queuedError],
				],
			);
			if (!queuedError) {
				assert.deepEqual(results.at(-1)?.details, { name, previousName: previous });
			}
			assert.equal(session.sessionManager.getSessionName(), name);
		});
	}
});
