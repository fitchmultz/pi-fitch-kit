import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Agent from "@earendil-works/pi-coding-agent";
import { evaluateExpression } from "../extensions/calculator-eval.ts";
import { errnoCode, isAbortError } from "../extensions/errno.ts";
import { resolveExecutionCwd } from "../extensions/execution-cwd.ts";
import {
	loadFactory,
	offlineToolContext,
	requireRecord,
	soleExtension,
} from "./support/test-harness.test-support.ts";

const root = join(import.meta.dirname, "..");

await test("state files and visible text do not resolve the Pi host or any peers", async (t) => {
	const requests: string[] = [];
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier.endsWith("/host.ts") || specifier.startsWith("@earendil-works/")) {
				requests.push(specifier);
			}
			return nextResolve(specifier, context);
		},
	});
	t.after(() => hooks.deregister());
	const { stateFileStamp } = await import("../extensions/state-file.ts");
	assert.equal(stateFileStamp(join(root, "missing-state-file")), null);
	await import("../extensions/visible-text.ts");
	assert.deepEqual(requests, []);
});

await test("DCS, APC, PM, and SOS payloads never count as visible text", async () => {
	const { hasVisibleText, stripAnsi } = await import("../extensions/visible-text.ts");
	for (const introducer of ["P", "_", "^", "X"]) {
		for (const terminator of ["\x1b\\", "\x07"]) {
			const control = `\x1b${introducer}hidden\npayload${terminator}`;
			assert.equal(hasVisibleText(` \x1b[31m${control}\x1b[0m`), false);
			assert.equal(stripAnsi(`${control}visible${control}`), "visible");
		}
	}
});

await test("calculator enforces the serialized output limit without Node Buffer", () => {
	const buffer = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
	assert.ok(buffer);
	try {
		assert.ok(Reflect.deleteProperty(globalThis, "Buffer"));
		assert.equal(evaluateExpression("0.1 + 0.2").value, "0.3");
		assert.throws(() => evaluateExpression(`[${"PI,".repeat(1299)}PI]`), /50 KiB/);
	} finally {
		Object.defineProperty(globalThis, "Buffer", buffer);
	}
});

type SetupHost = Pick<
	typeof Agent,
	"discoverAndLoadExtensions" | "SettingsManager" | "getAgentDir"
>;
function isSetupHost(value: unknown): value is SetupHost {
	return (
		typeof value === "object" &&
		value !== null &&
		"discoverAndLoadExtensions" in value &&
		typeof value.discoverAndLoadExtensions === "function" &&
		"SettingsManager" in value &&
		typeof value.SettingsManager === "function" &&
		"getAgentDir" in value &&
		typeof value.getAgentDir === "function"
	);
}

await test("virtual-fallback uses the host aliases even with physical development peers", async (t) => {
	const virtualAgentUrl = `pi-virtual:${encodeURIComponent("@mariozechner/pi-coding-agent")}`;
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (
				specifier.endsWith("/host.ts") ||
				specifier.endsWith("/host-ai.ts") ||
				specifier === "../extensions/setup-models.ts"
			) {
				return nextResolve(`${specifier}?virtual-fallback`, context);
			}
			if (specifier.startsWith("@mariozechner/")) {
				return { url: `pi-virtual:${encodeURIComponent(specifier)}`, shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
		load(url, context, nextLoad) {
			if (url.startsWith("pi-virtual:")) {
				return {
					format: "module",
					source:
						url === virtualAgentUrl
							? `
								export function createChangeWorkingDirExtension() {}
								export class SettingsManager {
									getToolExposure() {}
								}
								SettingsManager.prototype.getCompactView = true;
							`
							: "export const id = import.meta.url;",
					shortCircuit: true,
				};
			}
			return nextLoad(url, context);
		},
	});
	t.after(() => hooks.deregister());
	const host = await import("../extensions/host.ts");
	const hostAi = await import("../extensions/host-ai.ts");
	const load = createRequire(import.meta.url);
	assert.equal(host.codingAgent(), load("@mariozechner/pi-coding-agent"));
	assert.equal(host.tui(), load("@mariozechner/pi-tui"));
	assert.equal(hostAi.ai(), load("@mariozechner/pi-ai"));
	assert.equal(host.hasNativeImageBudgetHost(), false);

	const { default: setupModels } = await import("../extensions/setup-models.ts");
	const loaded = await loadFactory(root, setupModels);
	const tool = soleExtension(loaded).tools.get("fitch_setup_models")?.definition;
	assert.ok(tool);
	const ctx = {
		...(await offlineToolContext(root, "setup")),
		agentDir: "fixture-agent",
		isProjectTrusted: () => true,
	};
	const result = await tool.execute("setup", { routes: [] }, undefined, undefined, ctx);
	const expected = {
		projectTrusted: true,
		agentDir: "fixture-agent",
		supportsBuiltinChangeWorkingDir: true,
		supportsToolExposure: true,
		supportsCompactView: false,
		routes: [],
	};
	assert.deepEqual(result.details, expected);
	assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
});

await test("setup and the synchronous host helpers use the loading SDK over local peers", async () => {
	// An optional host root exercises the unbundled SDK against a different kit devDependency.
	const sdkUrl =
		process.argv[2] === undefined
			? import.meta.resolve("@earendil-works/pi-coding-agent")
			: pathToFileURL(join(process.argv[2], "dist/index.js")).href;
	const sdk: unknown = await import(sdkUrl);
	assert.ok(isSetupHost(sdk));
	const tui = requireRecord(createRequire(sdkUrl)("@earendil-works/pi-tui"), "host TUI");
	const loaded = await sdk.discoverAndLoadExtensions(
		[join(root, "extensions/setup-models.ts")],
		root,
		import.meta.dirname,
	);
	assert.deepEqual(loaded.errors, []);
	const host = await import("../extensions/host.ts");
	const hostAi = await import("../extensions/host-ai.ts");
	assert.equal(host.codingAgent().SettingsManager, sdk.SettingsManager);
	assert.equal(host.tui().visibleWidth, tui["visibleWidth"]);
	assert.equal(typeof hostAi.ai().contentText, "function");
	assert.equal(host.resolveAgentDir({ agentDir: " custom " }), " custom ");
	assert.equal(host.resolveAgentDir({ agentDir: " \t" }), sdk.getAgentDir());
	assert.equal(host.resolveAgentDir(), sdk.getAgentDir());
	const sdkRecord: object = sdk;
	const settingsProto: object = sdk.SettingsManager.prototype;
	assert.equal(
		host.hasNativeImageBudgetHost(),
		("supportsNativeImageBudget" in sdkRecord && sdkRecord.supportsNativeImageBudget === true) ||
			("applyRequestImageBudget" in sdkRecord &&
				typeof sdkRecord.applyRequestImageBudget === "function"),
	);
	const tool = soleExtension(loaded).tools.get("fitch_setup_models")?.definition;
	assert.ok(tool);
	const ctx = await offlineToolContext(root, "setup");
	const result = await tool.execute("setup", { routes: [] }, undefined, undefined, ctx);
	const expected = {
		projectTrusted: ctx.isProjectTrusted(),
		agentDir: sdk.getAgentDir(),
		supportsBuiltinChangeWorkingDir:
			"createChangeWorkingDirExtension" in sdkRecord &&
			typeof sdkRecord.createChangeWorkingDirExtension === "function",
		supportsToolExposure:
			"getToolExposure" in settingsProto && typeof settingsProto.getToolExposure === "function",
		supportsCompactView:
			"getCompactView" in settingsProto && typeof settingsProto.getCompactView === "function",
		routes: [],
	};
	assert.deepEqual(result.details, expected);
	assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
});

await test("the native image budget is advertised explicitly or provided by a callable API", async () => {
	const { hasNativeImageBudgetHost } = await import("../extensions/host.ts");
	assert.equal(hasNativeImageBudgetHost({ buildSystemPrompt() {} }), false);
	assert.equal(
		hasNativeImageBudgetHost({ supportsNativeImageBudget: false, applyRequestImageBudget: true }),
		false,
	);
	assert.equal(hasNativeImageBudgetHost({ supportsNativeImageBudget: true }), true);
	assert.equal(hasNativeImageBudgetHost({ applyRequestImageBudget() {} }), true);
});

await test("errno helpers read error codes and abort errors", () => {
	assert.equal(errnoCode(Object.assign(new Error(), { code: "ENOENT" })), "ENOENT");
	assert.equal(errnoCode({ code: "ENOENT" }), undefined);
	assert.equal(isAbortError(Object.assign(new Error(), { name: "AbortError" })), true);
	assert.equal(isAbortError({ code: "ABORT_ERR" }), true);
	assert.equal(isAbortError(new Error("stopped")), false);
	assert.equal(isAbortError(null), false);
});

await test("ssh-env treats MOSH and OSC 52 remote clients as remote sessions", async () => {
	const { isSshSession } = await import("../extensions/ssh-env.ts");
	assert.equal(isSshSession({}), false);
	assert.equal(isSshSession({ SSH_TTY: "/dev/pts/1" }), true);
	assert.equal(isSshSession({ MOSH_CONNECTION: "10.0.0.1 60000 10.0.0.2 60001" }), true);
	assert.equal(isSshSession({ PI_CLIPBOARD_OSC52: "1" }), true);
	assert.equal(isSshSession({ PI_CLIPBOARD_OSC52: "0" }), false);
	assert.equal(isSshSession({ PI_CLIPBOARD_OSC52: " 1 " }), false);
	assert.equal(isSshSession({ SSH_CONNECTION: "   " }), false);
});

await test("execution cwd works both before built-in attach and without a listener", async () => {
	const ctx = await offlineToolContext(root, "cwd");
	const restored = join(root, "extensions");
	await loadFactory(root, (pi) => {
		assert.deepEqual(resolveExecutionCwd(pi, ctx), { ok: true, cwd: ctx.cwd });
		pi.events.on("pi-change-working-dir:resolve-execution-cwd", (payload) => {
			const request = requireRecord(payload, "cwd request");
			if (
				request["sessionManager"] === ctx.sessionManager &&
				request["cwd"] === ctx.cwd &&
				request["allowUnavailable"] === true
			) {
				request["result"] = { cwd: restored };
			}
		});
		assert.deepEqual(resolveExecutionCwd(pi, ctx), { ok: true, cwd: restored });
	});
});
