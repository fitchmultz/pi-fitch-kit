import assert from "node:assert/strict";
import { test } from "node:test";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import localDate from "../extensions/local-date.ts";
import sessionName from "../extensions/session-name.ts";
import {
	assertPrefix,
	inputText,
	lastRequest,
	metadataType,
	nameTool,
	namingHarness,
	projectedNames,
	requestNames,
	unwrapOrigin,
} from "./support/session-name-harness.test-support.ts";

await test("enabling naming and changing the name preserve the submitted prefix", async (t) => {
	const f = await namingHarness(t);
	const session = await f.open({ manager: SessionManager.create(f.cwd, f.agentDir) });
	session.setActiveToolsByName([]);
	const inactive = lastRequest(await f.prompt(session, "Before naming is enabled"));
	assert.deepEqual(requestNames(inactive), []);
	session.setActiveToolsByName([nameTool]);
	const unnamed = lastRequest(await f.prompt(session, "Enable naming"));
	assertPrefix(inactive, unnamed);
	assert.deepEqual(requestNames(unnamed), [null]);

	const [beforeName, named] = await f.prompt(session, "Name this session", [
		[nameTool, { name: "auth-refresh" }],
	]);
	assert.ok(beforeName && named);
	assert.equal(session.sessionManager.getSessionName(), "auth-refresh");
	assertPrefix(unnamed, beforeName);
	assertPrefix(beforeName, named);
	assert.deepEqual(requestNames(named), [null, "auth-refresh"]);
	const steady = lastRequest(await f.prompt(session, "Continue without renaming"));
	assertPrefix(named, steady);
	assert.equal(projectedNames(session).length, 2);

	const branch = session.sessionManager.getLeafId();
	assert.ok(branch !== null);
	session.setSessionName("manual-name");
	const renamed = lastRequest(await f.prompt(session, "Continue after a manual rename"));
	assertPrefix(steady, renamed);
	assert.deepEqual(requestNames(renamed), [null, "auth-refresh", "manual-name"]);
	await session.reload();
	const reloaded = lastRequest(await f.prompt(session, "Continue after reloading extensions"));
	assertPrefix(renamed, reloaded);
	assert.equal(projectedNames(session).length, 3);

	await session.navigateTree(branch, { summarize: false });
	const branched = lastRequest(
		await f.prompt(session, "Continue from the branch before the rename"),
	);
	assertPrefix(steady, branched);
	assert.equal(requestNames(branched).at(-1), "manual-name");
	const marker = session.sessionManager
		.getBranch()
		.findLast((entry) => entry.type === "custom_message" && entry.customType === metadataType);
	assert.ok(marker);
	session.sessionManager.appendContextEdit(marker.id, null);
	session.refreshContext();
	const repaired = lastRequest(
		await f.prompt(session, "Continue after omitting the last name marker"),
	);
	assert.equal(requestNames(repaired).at(-1), "manual-name");
	assert.equal(projectedNames(session).length, 3);

	const journal = session.sessionManager.getSessionFile();
	assert.ok(journal !== undefined);
	await f.close(session);
	const reopened = await f.open({ manager: SessionManager.open(journal, f.agentDir) });
	const resumed = lastRequest(await f.prompt(reopened, "Resume the saved session"));
	assertPrefix(repaired, resumed);
	assert.equal(projectedNames(reopened).length, 3);
	await f.close(reopened);
	const fork = await f.open({ manager: SessionManager.forkFrom(journal, f.cwd, f.agentDir) });
	const forked = lastRequest(await f.prompt(fork, "Continue from a fresh fork"));
	assert.equal(requestNames(forked).at(-1), fork.sessionManager.getSessionName() ?? null);
});

const boundaryProducer =
	(summary: string | undefined): ExtensionFactory =>
	(pi) => {
		pi.registerTool({
			name: "boundary_case",
			label: "Boundary",
			description: "Rename before a continuation",
			parameters: Type.Object({ name: Type.String() }),
			execute: async (_id, { name }) => {
				pi.setSessionName(name);
				return { content: [{ type: "text", text: "RENAME_TOOL_RESULT" }], details: undefined };
			},
		});
		pi.registerTool({
			name: "late_tool",
			label: "Late tool",
			description: "Tool activated after rollover",
			promptSnippet: "LATE_TOOL_PROMPT_UPDATE",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		});
		pi.on("turn_end", (event, ctx) => {
			if (!event.toolResults.some((result) => result.toolName === "boundary_case")) {
				return;
			}
			const target = ctx.sessionManager
				.getBranch()
				.findLast(
					(entry) => entry.type === "custom_message" && entry.customType === "fixture-target",
				);
			assert.ok(target);
			return {
				continue: true,
				entries: [
					...event.entries,
					{ type: "context_edit", targetId: target.id, replacement: null },
					{ type: "custom", customType: "fixture-receipt", data: { edited: target.id } },
					...(summary === undefined
						? []
						: [{ type: "compaction" as const, summary, firstKeptEntryId: null }]),
					{
						type: "custom_message",
						customType: "fixture-survivor",
						content: "BOUNDARY_SURVIVOR",
						display: false,
					},
				],
			};
		});
	};

await test("a continuation sees the current name and keeps another extension's boundary drafts", async (t) => {
	const cases = [
		{
			label: "sibling edits without a cut",
			producerFirst: true,
			summary: undefined,
			renameAgain: false,
		},
		{
			label: "summary-free cut after naming",
			producerFirst: false,
			summary: "",
			renameAgain: false,
		},
		{
			label: "cut before naming and then a tool rename",
			producerFirst: true,
			summary: "HANDOFF_SUMMARY",
			renameAgain: true,
		},
		{
			label: "cut after naming and then a tool rename",
			producerFirst: false,
			summary: "HANDOFF_SUMMARY",
			renameAgain: true,
		},
	];
	for (const { label, producerFirst, summary, renameAgain } of cases) {
		await t.test(label, async (subtest) => {
			const f = await namingHarness(subtest);
			const producer = boundaryProducer(summary);
			const factories = producerFirst
				? [producer, localDate, sessionName]
				: [localDate, sessionName, producer];
			const session = await f.open({ factories });
			session.setActiveToolsByName([nameTool, "boundary_case"]);
			session.setSessionName("initial-name");
			await f.prompt(session, "OLD_BOUNDARY_HISTORY");
			await session.sendCustomMessage({
				customType: "fixture-target",
				content: "EDIT_TARGET",
				display: false,
			});
			const calls = [["boundary_case", { name: "boundary-name" }]] as const;
			const requests = renameAgain
				? await f.prompt(session, "Execute boundary", calls, [[nameTool, { name: "tool-renamed" }]])
				: await f.prompt(session, "Execute boundary", calls);
			assert.equal(requests.length, renameAgain ? 3 : 2);
			const continued = requests[1];
			assert.ok(continued);
			assert.equal(requestNames(continued).at(-1), "boundary-name");
			const text = inputText(continued.input).map(unwrapOrigin);
			assert.ok(text.includes("BOUNDARY_SURVIVOR"));
			assert.equal(text.filter((item) => item.includes("Local date:")).length, 1);
			assert.ok(!text.includes("EDIT_TARGET"));
			const branch = session.sessionManager.getBranch();
			assert.equal(branch.filter((entry) => entry.type === "context_edit").length, 1);
			assert.ok(
				branch.some((entry) => entry.type === "custom" && entry.customType === "fixture-receipt"),
			);
			const compaction = branch.find((entry) => entry.type === "compaction");
			if (summary === undefined) {
				assert.equal(compaction, undefined);
			} else {
				assert.ok(compaction);
				assert.equal(compaction.summary, summary);
				assert.ok(!text.includes("OLD_BOUNDARY_HISTORY"));
				assert.doesNotMatch(JSON.stringify(continued.input), /RENAME_TOOL_RESULT/);
				assert.deepEqual(requestNames(continued), ["boundary-name"]);
				assert.equal(projectedNames(session).length, renameAgain ? 2 : 1);
			}
			const last = lastRequest(requests);
			if (renameAgain) {
				assertPrefix(continued, last);
			}
			const steady = lastRequest(await f.prompt(session, "Continue after the boundary"));
			assertPrefix(last, steady);
			assert.equal(requestNames(steady).at(-1), renameAgain ? "tool-renamed" : "boundary-name");
			if (summary === "") {
				session.setActiveToolsByName([nameTool, "boundary_case", "late_tool"]);
				const updated = lastRequest(await f.prompt(session, "Activate a tool after rollover"));
				assertPrefix(steady, updated);
				assert.match(
					inputText(updated.input.slice(steady.input.length)).join("\n"),
					/LATE_TOOL_PROMPT_UPDATE/,
				);
			}
		});
	}
});
