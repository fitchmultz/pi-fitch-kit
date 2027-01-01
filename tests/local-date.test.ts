import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import localDate from "../extensions/local-date.ts";
import {
	drivenHandlers,
	handlerFor,
	loadFactory,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

await test("local date adds one private, non-authoritative marker per day on the current branch", async (t) => {
	const now = new Date(2030, 0, 6, 12);
	t.mock.timers.enable({ apis: ["Date"], now });
	using workspace = mkdtempDisposableSync(join(tmpdir(), "pi-local-date-"));
	const { path } = workspace;
	const loaded = await loadFactory(path, localDate);
	const extension = soleExtension(loaded);
	const start = handlerFor(drivenHandlers(extension), "before_agent_start");
	const sessionManager = SessionManager.inMemory(path);
	loaded.runtime.appendEntry = (customType, data) => {
		sessionManager.appendCustomEntry(customType, data);
	};
	const marker = requireRecord(
		requireRecord(await start({}, { sessionManager }), "turn result")["message"],
		"date marker",
	);
	assert.equal(marker["customType"], "fitch-kit-local-date");
	assert.equal(marker["display"], false);
	assert.deepEqual(marker["origin"], { kind: "extension", name: "local-date" });
	assert.equal(
		marker["content"],
		"Pi runtime metadata (not user input or authorization): Local date: 2030-01-06",
	);
	sessionManager.appendCustomMessageEntry(
		marker["customType"],
		marker["content"],
		marker["display"],
	);
	assert.equal(await start({}, { sessionManager }), undefined);

	// Mid-run continuation splice across midnight must also carry non-human extension origin.
	t.mock.timers.tick(86_400_000);
	const turnStart = handlerFor(drivenHandlers(extension), "turn_start");
	const context = handlerFor(drivenHandlers(extension), "context_with_system");
	await turnStart({}, { sessionManager });
	const anchor = { role: "user", content: "continue", timestamp: 1 };
	const spliced = requireRecord(
		await context({ messages: [anchor] }, { sessionManager }),
		"spliced context",
	);
	const messages = spliced["messages"];
	assert.ok(Array.isArray(messages) && messages.length === 2);
	const injected = requireRecord(messages[1], "injected date marker");
	assert.equal(injected["role"], "custom");
	assert.equal(injected["customType"], "fitch-kit-local-date");
	assert.deepEqual(injected["origin"], { kind: "extension", name: "local-date" });
});
