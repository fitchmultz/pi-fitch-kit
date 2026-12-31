import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	bool,
	constant,
	defineFacet,
	method,
	obj,
	oneOf,
	str,
	until,
	withTicks,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	person,
	type PagePerson,
	PolicySnapshots,
	TEST_MODEL_PROVIDER,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { HeldThings } from "@earendil-works/pi-roam/v1/worker/harness";
import { FitchKitSettingsKind, type FitchKitSettingsState } from "../own.ts";
import { fitchKitPlugin } from "../plugin.ts";
import {
	asOwner,
	restartServer,
	runTool,
	seededSettings,
	shellHarness,
	stageKit,
	startHarness,
	startServer,
	stubTmux,
} from "./worker-support.ts";

await it("upgrades a persisted v1 settings document without resetting existing choices", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const defaults = {
		calculator: true,
		backtickGuard: true,
		tmuxGuard: true,
		openaiTier: "off",
		xaiFast: false,
		anthropicFast: false,
		googleTier: "off",
		anthropicImageGuard: false,
		localDate: false,
		geminiTelemetry: false,
	} as const;
	// Chord only persists a change from the document's initial value.
	const legacy = { ...defaults, calculator: false, googleTier: "flex" } as const;
	const stored = fitchKitPlugin.document("configuration", {
		version: 1,
		schema: obj({
			value: obj({
				calculator: bool(),
				backtickGuard: bool(),
				tmuxGuard: bool(),
				openaiTier: oneOf("off", "priority", "ultrafast"),
				xaiFast: bool(),
				anthropicFast: bool(),
				googleTier: oneOf("off", "standard", "flex", "priority"),
				anthropicImageGuard: bool(),
				localDate: bool(),
				geminiTelemetry: bool(),
			}),
		}),
		keyed: true,
		persist: true,
		initial: () => ({ value: defaults }),
		checkpointWhen: () => true,
	});
	// Write through Chord under the production owner and document name.
	const store = fitchKitPlugin.local("configuration", {
		version: 2,
		params: {},
		members: { seed: method(obj({ thing: str() })) },
	});
	const facet = defineFacet((host) => {
		host.serve(store, (_params, self) => {
			const configurations = self.document(stored);
			return {
				seed: ({ thing }, ctx) =>
					self.tx(async (tx) => {
						const draft = await tx.draft(configurations, thing);
						draft.value = legacy;
						return null;
					}, ctx),
			};
		});
		thingServer(host, FitchKitSettingsKind, {
			implement: () => ({
				calculator: () => constant(legacy.calculator),
				backtickGuard: () => constant(legacy.backtickGuard),
				tmuxGuard: () => constant(legacy.tmuxGuard),
				searchGuard: () => constant(true),
				openaiTier: () => constant(legacy.openaiTier),
				xaiFast: () => constant(legacy.xaiFast),
				anthropicFast: () => constant(legacy.anthropicFast),
				googleTier: () => constant(legacy.googleTier),
				anthropicImageGuard: () => constant(legacy.anthropicImageGuard),
				localDate: () => constant(legacy.localDate),
				geminiTelemetry: () => constant(legacy.geminiTelemetry),
				configure: () => Promise.resolve(null),
			}),
			making: async ({ thing }, ctx) => {
				await (await ctx.get(store, {})).seed({ thing }, ctx);
			},
		});
	});
	const old = await startServer(cleanup, { facets: [{ name: fitchKitPlugin.name, facet }] });
	const seed = await seededSettings(old);
	await old.stop(context);
	const upgraded = await startServer(cleanup, { dataDir: old.dataDir, plugins: [kit] });
	assert.deepEqual(await seededSettings(upgraded), seed);
	await upgraded.host.root(
		async (ctx) => {
			const read = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "read");
			assert.ok(read);
			assert.equal(read.searchGuard.value, true);
			assert.equal(read.calculator.value, false);
			assert.equal(read.googleTier.value, "flex");
		},
		context,
		{ principal: await owner(upgraded, context) },
	);
	assert.deepEqual(upgraded.errors, []);
});

await it("seeds context and telemetry on, then applies and locks pi.json opt-outs", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const seed = await seededSettings(server);
	const principal = await owner(server, context);
	await server.host.root(
		async (ctx) => {
			const read = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "read");
			assert.ok(read);
			assert.equal(read.anthropicImageGuard.value, true);
			assert.equal(read.localDate.value, true);
			assert.equal(read.geminiTelemetry.value, true);
		},
		context,
		{ principal },
	);
	const value = {
		anthropicImageGuard: false,
		localDate: false,
		geminiTelemetry: false,
		googleTier: "flex",
	};
	const configure = async (lock: boolean) => {
		const kinds = { [FitchKitSettingsKind.name]: { value, lock } };
		await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), { mode: 0o600 });
	};
	await configure(false);
	await server.host.root(
		async (ctx) => {
			const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
			assert.ok(edit);
			await until(edit.googleTier, (tier) => tier === "flex", within("unlocked policy", ctx));
			await edit.configure({ calculator: false }, ctx);
		},
		context,
		{ principal },
	);
	await configure(true);
	await until(
		await server.host.registry(PolicySnapshots, context),
		(now) => now?.locked.has(FitchKitSettingsKind.name) === true,
		within("Fitch Kit policy", context),
	);
	await server.host.root(
		async (ctx) => {
			const settings = await ctx.get(FitchKitSettingsKind.contract, seed);
			assert.equal(withTicks(settings, "edit"), undefined);
			const read = withTicks(settings, "read");
			assert.ok(read);
			assert.equal(read.anthropicImageGuard.value, false);
			assert.equal(read.localDate.value, false);
			assert.equal(read.geminiTelemetry.value, false);
			assert.equal(read.googleTier.value, "flex");
			assert.equal(read.calculator.value, false);
		},
		context,
		{ principal },
	);
	await server.host.root(async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
		assert.ok(edit);
		await assert.rejects(edit.configure({ googleTier: "off" }, ctx), { code: "forbidden" });
	}, context);
	const worker = await startHarness(cleanup, server, { plugins: [kit] });
	worker.respond([fauxAssistantMessage([fauxText("Done.")])]);
	assert.equal((await worker.ask("First request", context)).status, "done");

	assert.equal(worker.sections().has("fitch_kit_local_date"), false);
	assert.doesNotMatch(worker.sections().get("codemode") ?? "", /fitchmultz__fitch_kit/);
	assert.deepEqual(server.errors, []);
});

await it("requires Admin to remove settings things", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const activeServer = await startServer(cleanup, { plugins: [kit] });
	const by = await owner(activeServer, context);
	const workspace = await activeServer.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: home,
				name: "Settings roles",
				by: { kind: "person", person: by.person },
				input: { model: null, location: null },
			},
			ctx,
		);
		const settings = await makeThing(
			things,
			FitchKitSettingsKind,
			{
				workspace: made.workspace,
				name: "Kit",
				input: {},
				by: { kind: "person", person: by.person },
			},
			ctx,
		);
		return { workspace: made.workspace, thing: settings.thing };
	}, context);
	const editor = await person(
		activeServer,
		{ name: "Settings editor", in: [workspace.workspace], role: "editor" },
		context,
	);
	const removeSettings = (principal: PagePerson) =>
		activeServer.host.root(
			async (ctx) => {
				const place = await ctx.get(Workspace, { workspace: workspace.workspace });
				const move = withTicks(place, "move");
				assert.ok(move);
				await move.removeThing({ thing: workspace.thing }, ctx);
			},
			context,
			{ principal },
		);
	await assert.rejects(removeSettings(editor), { code: "forbidden" });
	await removeSettings(by);
});

await it("persists independent settings patches and reapplies shell guards live", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const seed = await seededSettings(server);
	const guards = { backtickGuard: false, tmuxGuard: false, searchGuard: false };
	await asOwner(server, async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
		assert.ok(edit);
		await edit.configure(guards, ctx);
		await edit.configure({ googleTier: "flex" }, ctx);
	});
	const restarted = await restartServer(cleanup, server);
	await asOwner(restarted, async (ctx) => {
		const read = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "read");
		assert.ok(read);
		assert.equal(read.calculator.value, true);
		assert.equal(read.googleTier.value, "flex");
		for (const key of ["backtickGuard", "tmuxGuard", "searchGuard"] as const) {
			assert.equal(read[key].value, false, key);
		}
	});
	const tmuxMarker = await stubTmux(restarted);
	const harness = await shellHarness(cleanup, restarted, kit);
	await harness.held(
		seed.thing,
		(held) => held.granted.has("read"),
		within("inherited settings", context),
	);
	const run = (command: string) => runTool(harness, "bash", { command });
	const cases = [
		[
			'echo "`printf ok`" > backtick-ran',
			join(restarted.home, "backtick-ran"),
			/backtick command substitution/,
		],
		['PATH="$PWD" tmux kill-server', tmuxMarker, /unisolated tmux kill-server/],
		[
			"touch search-ran; find . -name search-ran",
			join(restarted.home, "search-ran"),
			/recursive find/,
		],
	] as const;
	for (const [command, marker] of cases) {
		const result = await run(command);
		assert.equal(result.isError, false, result.text);
		assert.ok(existsSync(marker), command);
		await rm(marker);
	}
	await asOwner(restarted, async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, seed), "edit");
		assert.ok(edit);
		await edit.configure({ backtickGuard: true, tmuxGuard: true, searchGuard: true }, ctx);
	});
	for (const [command, marker, reason] of cases) {
		const result = await run(command);
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, reason);
		assert.equal(existsSync(marker), false, command);
	}
	assert.equal((await run("find . -maxdepth 1 -name search-ran")).isError, false);
});

await it("uses the nearest readable settings and withdraws hidden or revoked settings before the next turn", async () => {
	await using cleanup = new AsyncDisposableStack();
	const kit = await stageKit(cleanup);
	const server = await startServer(cleanup, { plugins: [kit, TEST_MODEL_PROVIDER] });
	const harness = await shellHarness(cleanup, server, kit);
	const parent = await seededSettings(server);
	const { workspace, session } = harness;
	const by = await owner(server, context);
	const configure = (target: typeof parent, patch: Partial<FitchKitSettingsState>) =>
		asOwner(server, async (ctx) => {
			const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, target), "edit");
			assert.ok(edit);
			await edit.configure(patch, ctx);
		});
	const assertSettings = async (calculator: boolean, date: boolean, backtick: boolean) => {
		const result = await runTool(harness, "bash", { command: "echo `echo allowed`" });
		assert.equal(result.isError, backtick, result.text);
		assert.match(result.text, backtick ? /Blocked: backtick/ : /^allowed\s*$/);
		assert.equal(
			(harness.sections().get("codemode") ?? "").includes("fitchmultz__fitch_kit"),
			calculator,
		);
		assert.equal(harness.sections().has("fitch_kit_local_date"), date);
	};
	const holding = await harness.host.registry(HeldThings, context);
	const held = (thing: typeof parent.thing) =>
		harness.held(thing, (read) => read.granted.has("read"), within("readable settings", context));
	const noLongerHeld = (thing: typeof parent.thing) =>
		until(
			holding,
			(value) =>
				value?.things
					.get(FitchKitSettingsKind.name)
					?.some((candidate) => candidate.thing === thing) !== true,
			within("withdrawn settings", context),
		);
	const setAgentRole = (thing: typeof parent.thing, role: "none" | undefined) =>
		asOwner(server, async (ctx) => {
			const share = withTicks(await ctx.get(Workspace, { workspace }), "share");
			assert.ok(share);
			const party = { kind: "agent", session } as const;
			if (role === undefined) {
				await share.unsetRole({ thing, party }, ctx);
			} else {
				await share.setRole({ thing, party, role }, ctx);
			}
		});

	await configure(parent, { calculator: false });
	await held(parent.thing);
	await assertSettings(false, true, true);
	// Apply an edit but then hide its source before the worker's next turn.
	await asOwner(server, async (ctx) => {
		const edit = withTicks(await ctx.get(FitchKitSettingsKind.contract, parent), "edit");
		const hide = withTicks(await ctx.get(Workspace, { workspace }), "hide");
		assert.ok(edit && hide);
		await edit.configure({ localDate: false }, ctx);
		await hide.hideThing({ thing: parent.thing, shown: false }, ctx);
	});
	await noLongerHeld(parent.thing);
	await assertSettings(true, true, true);
	await asOwner(server, async (ctx) => {
		const hide = withTicks(await ctx.get(Workspace, { workspace }), "hide");
		assert.ok(hide);
		await hide.hideThing({ thing: parent.thing, shown: true }, ctx);
	});
	await held(parent.thing);
	await assertSettings(false, false, true);

	await setAgentRole(parent.thing, "none");
	await noLongerHeld(parent.thing);
	await assertSettings(true, true, true);
	await setAgentRole(parent.thing, undefined);
	await held(parent.thing);

	const makeSettings = (name: string) =>
		asOwner(server, async (ctx) =>
			makeThing(
				await ctx.get(Things, {}),
				FitchKitSettingsKind,
				{
					workspace,
					name,
					by: { kind: "person", person: by.person },
					input: { calculator: true, backtickGuard: false },
				},
				ctx,
			),
		);
	const { thing } = await makeSettings("Kit");
	await held(thing);
	await assertSettings(true, true, false);
	await setAgentRole(thing, "none");
	await noLongerHeld(thing);
	await assertSettings(false, false, true);
	await setAgentRole(thing, undefined);
	await held(thing);
	await assertSettings(true, true, false);
	await assert.rejects(makeSettings("Duplicate Kit"), { code: "invalid" });
});
