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
	const extension = soleExtension(await loadFactory(path, localDate));
	const start = handlerFor(drivenHandlers(extension), "before_agent_start");
	const sessionManager = SessionManager.inMemory(path);
	const marker = requireRecord(
		requireRecord(await start({}, { sessionManager }), "turn result")["message"],
		"date marker",
	);
	assert.equal(marker["customType"], "fitch-kit-local-date");
	assert.equal(marker["display"], false);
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
});
