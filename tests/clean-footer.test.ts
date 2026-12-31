import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { cacheReply, footerSession } from "./support/clean-footer.test-support.ts";

await test("the footer keeps whole statuses readable when a narrow pane moves and shortens the session name", async (t) => {
	const name = "動画レビュー-long-session-name";
	const footer = await footerSession(t, {
		journal(cwd) {
			const journal = SessionManager.inMemory(cwd);
			journal.appendSessionInfo(name);
			journal.appendMessage(cacheReply(20, 80));
			return journal;
		},
	});
	await footer.start();
	footer.location.providers = 2;
	footer.statuses.set("background", "BG: 2");
	footer.statuses.set("mcp", "MCP 0/15");
	const wide = footer.render();
	assert.ok(wide.includes(name));
	assert.ok(wide.includes(`(${footer.model.provider}) ${footer.model.id}`));
	assert.match(wide, /project@main/);
	const [header, status, ...extra] = footer.render(36).split("\n");
	assert.ok(header !== undefined);
	assert.ok(header.includes(footer.model.id));
	assert.doesNotMatch(header, /project@main|\(/);
	assert.match(status ?? "", /動画.*….*CH80\.0%.*BG: 2.*MCP 0\/15/);
	assert.deepEqual(extra, []);
	for (const width of [12, 36, 120]) {
		assert.ok(
			footer
				.component()
				.render(width)
				.every((line) => visibleWidth(line) <= width),
			String(width),
		);
		assert.match(footer.render(width), /動画/);
	}
	assert.equal(footer.render(), wide);

	footer.statuses.clear();
	footer.statuses.set("fast", "session ultrafast requested");
	assert.match(footer.render(24), /session ultrafast\nrequested/);
});

await test("the footer distinguishes measured zero from unknown context usage", async (t) => {
	const footer = await footerSession(t);
	await footer.start();
	for (const { tokens, percent, expected } of [
		{ tokens: 90_400, percent: 45.2, expected: "45.2%/200k" },
		{ tokens: 0, percent: 0, expected: "0.0%/200k" },
		{ tokens: null, percent: null, expected: "?/200k" },
	]) {
		const usage = t.mock.method(footer.session, "getContextUsage", () => ({
			tokens,
			percent,
			contextWindow: 200_000,
		}));
		try {
			await footer.session.extensionRunner.emit({
				type: "model_select",
				model: footer.model,
				previousModel: footer.model,
				source: "set",
			});
			assert.ok(footer.render().includes(expected), expected);
		} finally {
			usage.mock.restore();
		}
	}
});

await test("the footer refreshes context usage for messages that do not start a turn", async (t) => {
	const footer = await footerSession(t, {
		journal(cwd) {
			const journal = SessionManager.inMemory(cwd);
			journal.appendMessage(cacheReply(20, 80));
			return journal;
		},
	});
	await footer.start();
	const before = footer.session.getContextUsage()?.percent;
	assert.ok(typeof before === "number");
	footer.render();
	await footer.session.sendCustomMessage(
		{ customType: "footer-note", content: "x".repeat(40_000), display: false },
		{ triggerTurn: false },
	);
	const percent = footer.session.getContextUsage()?.percent;
	assert.ok(typeof percent === "number");
	assert.ok(percent > before);
	assert.ok(footer.render().includes(`${percent.toFixed(1)}%/200k`));
});

await test("reasoning models show thinking or persistent mode, and non-reasoning models omit the label", async (t) => {
	const footer = await footerSession(t);
	await footer.start();
	const { session, model } = footer;
	session.agent.state.thinkingLevel = "high";
	const astra = { ...model, id: "gpt-6.3-astra", api: "openai-responses" };
	// Only Fitch Pi declares this model capability.
	Object.assign(astra, { compat: { supportsPersistentMode: true } });
	session.agent.state.model = astra;
	assert.match(footer.render(), /gpt-6\.3-astra • high/);
	const setPersistent = "setPersistent" in session ? session.setPersistent : undefined;
	if (process.env["PI_COMPAT_HOST"] === "fork") {
		assert.equal(typeof setPersistent, "function");
	}
	if (typeof setPersistent === "function") {
		Reflect.apply(setPersistent, session, [true]);
		assert.match(footer.render(30), /gpt-6\.3-astra • persistent/);
		Reflect.apply(setPersistent, session, [false]);
		assert.match(footer.render(), /gpt-6\.3-astra • high/);
	}
	session.agent.state.model = { ...model, id: "plain-model", reasoning: false };
	assert.match(footer.render(), /plain-model(?! •)/);
});

await test("the footer sanitizes session names and multiline statuses without stripping status colors", async (t) => {
	const footer = await footerSession(t);
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, trueColor: true });
	t.after(() => {
		setCapabilities(capabilities);
		initTheme("dark", false);
	});
	await footer.start();
	const styledStatus = "\x1b[36mfast\x1b[39m";
	footer.statuses.set("styled", styledStatus);
	footer.statuses.set("multiline", "Working\nnow");
	await footer.session.extensionRunner.emit({
		type: "session_info_changed",
		name: "Evil\x1b[31m\x07Name",
	});
	const plain = footer.render();
	assert.match(plain, /Evil.*Name/);
	assert.match(plain, /Working now/);
	const dark = footer.component().render(120).join("\n");
	assert.doesNotMatch(dark, /\x1b\[31m|\x07/);
	assert.ok(dark.includes(styledStatus));

	initTheme("light", false);
	footer.component().invalidate();
	assert.notEqual(footer.component().render(120).join("\n"), dark);
	assert.equal(footer.render(), plain);
});

await test("changing the execution directory redraws the footer without borrowing the launch branch", async (t) => {
	let virtualCwd: string | undefined;
	let emitCwdChanged: (() => void) | undefined;
	const footer = await footerSession(t, {
		extensions: [
			(pi) => {
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
					if (virtualCwd !== undefined && typeof request === "object" && request !== null) {
						Object.assign(request, { result: { cwd: virtualCwd } });
					}
				});
				emitCwdChanged = () =>
					pi.events.emit("pi-change-working-dir:execution-cwd-changed", { cwd: virtualCwd });
			},
		],
	});
	await footer.start();
	assert.match(footer.render(), /project@main/);
	footer.location.branch = null;
	assert.match(footer.render(), /\bproject\b(?!@)/);
	assert.doesNotMatch(footer.render(), /project@/);
	footer.location.branch = "launch-only";

	const workspace = dirname(footer.cwd);
	const other = join(workspace, "other-checkout", "project");
	mkdirSync(other, { recursive: true });
	footer.statuses.set("cwd", `cwd: ${other}`);
	assert.match(footer.render(), /other-checkout[/\\]project/);
	footer.statuses.set("cwd", `cwd: ${footer.cwd}`);
	assert.doesNotMatch(footer.render(), /cwd:/);

	const switched = join(workspace, "switched-worktree");
	mkdirSync(switched);
	const { extensionRunner: runner } = footer.session;
	const changeDir = runner.getToolDefinition("change_dir");
	footer.redraws.mock.resetCalls();
	if (changeDir) {
		await changeDir.execute(
			"switch-footer-cwd",
			{ path: switched },
			undefined,
			undefined,
			runner.createToolContext("switch-footer-cwd", undefined),
		);
	} else {
		virtualCwd = switched;
		assert.ok(emitCwdChanged);
		emitCwdChanged();
	}
	assert.ok(footer.redraws.mock.callCount() > 0);
	footer.statuses.set("cwd", `cwd: ${switched}`);
	const screen = footer.render();
	assert.match(screen, /switched-worktree/);
	assert.doesNotMatch(screen, /launch-only|cwd:/);
});
