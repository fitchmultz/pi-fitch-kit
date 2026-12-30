#!/usr/bin/env node
// Optional host root: pure inspection checks plus an offline SDK session where a scripted
// model issues real shell tool calls. Destructive binaries (tmux, pkill, killall) are ALWAYS
// shadowed by non-destructive PATH stubs so a regression fails assertions and can never touch
// the host's live tmux server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let unbashLoaded = false;
registerHooks({
	resolve(specifier, context, nextResolve) {
		const resolved = nextResolve(specifier, context);
		if (specifier === "unbash" || resolved.url.includes("/node_modules/unbash/")) {
			unbashLoaded = true;
		}
		return resolved;
	},
	load(url, context, nextLoad) {
		if (url.includes("/node_modules/unbash/")) {
			unbashLoaded = true;
		}
		return nextLoad(url, context);
	},
});

import type {
	AgentSession,
	createAgentSession as CreateAgentSessionFn,
	DefaultResourceLoader,
	ExtensionFactory,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { DurableEnv } from "../durable/types.ts";
import type { TmuxGuardEnv } from "../extensions/tmux-guard-inspect.ts";
import { createNodeTmuxGuardEnv } from "../extensions/tmux-guard-node.ts";
import { pathBasename, resolvePathAgainstDir } from "../extensions/tmux-guard-paths.ts";
import { formatShellOutputCall, resolveTargetPath } from "../extensions/tmux-guard-script.ts";
import { FAST_TRIGGER_RE } from "../extensions/tmux-guard-trigger.ts";
import {
	inspectScriptSource,
	inspectShellCommand,
	inspectTriggeredShellAsync,
} from "../extensions/tmux-guard.ts";
import {
	disposeSession,
	isRecord,
	jsonList,
	requireRecord,
} from "./support/test-harness.test-support.ts";

/** The host-selected Pi SDK surface this boundary regression drives. */
type HostSdk = {
	DefaultResourceLoader: typeof DefaultResourceLoader;
	ModelRuntime: typeof ModelRuntime;
	ModelRegistry: typeof ModelRegistry;
	SessionManager: typeof SessionManager;
	SettingsManager: typeof SettingsManager;
	createAgentSession: typeof CreateAgentSessionFn;
	createCodemodeExtension: () => ExtensionFactory;
};
const isHostSdk = (module: unknown): module is HostSdk =>
	isRecord(module) &&
	[
		"DefaultResourceLoader",
		"ModelRuntime",
		"ModelRegistry",
		"SessionManager",
		"SettingsManager",
		"createAgentSession",
		"createCodemodeExtension",
	].every((key) => typeof module[key] === "function");

/** Fitch Pi's detached shell tool as an SDK extension; official Pi has none. */
type BackgroundCommandSdk = { createBackgroundCommandExtension: () => ExtensionFactory };
const hasBackgroundCommand = (module: unknown): module is BackgroundCommandSdk =>
	isRecord(module) && typeof module["createBackgroundCommandExtension"] === "function";

/** The host-selected pi-ai surface the offline credential store needs. */
type HostAi = { InMemoryCredentialStore: typeof InMemoryCredentialStore };
const isHostAi = (module: unknown): module is HostAi =>
	isRecord(module) && typeof module["InMemoryCredentialStore"] === "function";

const root = resolve(import.meta.dirname, "..");
const host =
	process.argv[2] !== undefined
		? realpathSync(resolve(process.argv[2]))
		: dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const aiRootBases = createRequire(join(host, "package.json")).resolve.paths(
	"@earendil-works/pi-ai",
);
if (aiRootBases === null) {
	throw new Error("could not resolve pi-ai from the host package");
}
const aiRoot = aiRootBases
	.map((base) => join(base, "@earendil-works/pi-ai"))
	.find((base) => existsSync(join(base, "package.json")));
if (aiRoot === undefined) {
	throw new Error("could not locate the host pi-ai package");
}

const temp = mkdtempSync(join(tmpdir(), "pi-tmux-guard-"));
const originalPath = process.env["PATH"] ?? "";
const originalBashEnv = process.env["BASH_ENV"];
const originalEnv = process.env["ENV"];
const originalTmux = process.env["TMUX"];
const originalTmuxPane = process.env["TMUX_PANE"];
const originalTmuxTmpdir = process.env["TMUX_TMPDIR"];
const originalFetch = globalThis.fetch;
let session: AgentSession | undefined;

try {
	const cwd = join(temp, "project");
	const movedDir = join(temp, "moved");
	const bgDir = join(temp, "bg-dir");
	const fakeBin = join(temp, "bin");
	const isolatedTmuxTmp = join(temp, "tmux-tmp");
	const stubLog = join(temp, "stub-calls.log");
	mkdirSync(cwd);
	mkdirSync(movedDir);
	mkdirSync(bgDir);
	mkdirSync(fakeBin);
	mkdirSync(isolatedTmuxTmp);
	let activeExecCwd: string | undefined;
	let activeExecError: string | undefined;

	/** Installs non-destructive stub executables so the test can never invoke host tmux/pkill/killall. */
	for (const name of ["tmux", "pkill", "killall"]) {
		const target = join(fakeBin, name);
		writeFileSync(target, `#!/bin/sh\nprintf '%s %s\\n' '${name}' "$*" >> '${stubLog}'\nexit 0\n`);
		chmodSync(target, 0o755);
	}

	process.env["PATH"] = `${fakeBin}:${originalPath}`;
	delete process.env["BASH_ENV"];
	delete process.env["ENV"];
	delete process.env["TMUX"];
	delete process.env["TMUX_PANE"];
	process.env["TMUX_TMPDIR"] = isolatedTmuxTmp;
	process.env["PI_CODING_AGENT_DIR"] = temp;
	process.env["PI_PACKAGE_DIR"] = host;
	process.env["PI_OFFLINE"] = "1";

	/** Builds a spawnSync fixture line without writing a literal kill-server call in this test source. */
	const makeSpawnLine = (argsExpr: string): string => {
		const fn = ["Bun", "spawnSync"].join(".");
		return `${fn}(${argsExpr});`;
	};

	const requests: Array<Record<string, unknown>> = [];
	/** The tool call the fixture model issues on its next request. */
	let scripted: { name: string; args: Record<string, unknown> } | undefined;
	globalThis.fetch = async (
		url: Parameters<typeof fetch>[0],
		init: Parameters<typeof fetch>[1],
	): Promise<Response> => {
		assert.equal(url, "https://guard.invalid/v1/responses", "no network may leave the fixture");
		if (init === undefined || typeof init.body !== "string") {
			throw new Error("fixture capture lost its request body");
		}
		requests.push(requireRecord(JSON.parse(init.body), "captured request"));
		const item: Record<string, unknown> =
			scripted === undefined
				? {
						id: `msg_${requests.length}`,
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "DONE", annotations: [] }],
					}
				: {
						type: "function_call",
						id: `fc_${requests.length}`,
						call_id: `call_${requests.length}`,
						name: scripted.name,
						arguments: JSON.stringify(scripted.args),
						status: "completed",
					};
		scripted = undefined;
		const events = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...item, ...(item["type"] === "message" ? { content: [] } : { arguments: "" }) },
			},
			{ type: "response.output_item.done", output_index: 0, item },
			{
				type: "response.completed",
				response: {
					id: `resp_${requests.length}`,
					status: "completed",
					output: [item],
					usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
				},
			},
		];
		return new Response(
			events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
			{ headers: { "content-type": "text/event-stream" } },
		);
	};

	// Safety invariant: verify every destructive command resolves to our temp stub under /bin/bash
	// (not just Node's PATH) before any test runs.
	for (const bin of ["tmux", "pkill", "killall"]) {
		assert.equal(
			execFileSync("/bin/bash", ["-c", `command -v ${bin}`], { encoding: "utf8" }).trim(),
			join(fakeBin, bin),
			`/bin/bash must resolve ${bin} to non-destructive stub`,
		);
	}

	const sdk: unknown = await import(pathToFileURL(join(host, "dist/index.js")).href);
	assert.ok(isHostSdk(sdk), "host Pi SDK did not expose the expected session surface");
	const ai: unknown = await import(pathToFileURL(join(aiRoot, "dist/index.js")).href);
	assert.ok(isHostAi(ai), "host pi-ai did not expose the credential store");
	const runtime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const registry = new sdk.ModelRegistry(runtime);
	registry.registerProvider("guard-boundary", {
		api: "openai-responses",
		baseUrl: "https://guard.invalid/v1",
		apiKey: "offline",
		models: [
			{
				id: "guard",
				name: "guard",
				reasoning: false,
				input: ["text"],
				contextWindow: 100000,
				maxTokens: 1000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const model = registry.find("guard-boundary", "guard");
	assert.ok(model !== undefined, "guard-boundary model missing");
	const settingsManager = sdk.SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const loader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir: temp,
		settingsManager,
		additionalExtensionPaths: [join(root, "extensions/tmux-guard.ts")],
		extensionFactories: [
			(pi) => {
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (req: unknown) => {
					if (activeExecError !== undefined && isRecord(req)) {
						Object.assign(req, { result: { error: activeExecError } });
					} else if (activeExecCwd !== undefined && isRecord(req)) {
						Object.assign(req, { result: { cwd: activeExecCwd } });
					}
				});
			},
			sdk.createCodemodeExtension(),
			...(hasBackgroundCommand(sdk) ? [sdk.createBackgroundCommandExtension()] : []),
		],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const active = (
		await sdk.createAgentSession({
			cwd,
			agentDir: temp,
			model,
			modelRuntime: runtime,
			resourceLoader: loader,
			settingsManager,
			sessionManager: sdk.SessionManager.inMemory(cwd),
			tools: ["bash", "codemode", "background_command"],
		})
	).session;
	session = active;
	await active.bindExtensions({ onError: (error) => assert.fail(error.error) });

	/** Issues one tool call as the model and returns the result text the model then receives. */
	const modelCalls = async (name: string, args: Record<string, unknown>): Promise<string> => {
		scripted = { name, args };
		await active.prompt(`call ${name}`);
		await active.waitForIdle();
		const result = jsonList(requireRecord(requests.at(-1), "follow-up request")["input"], "input")
			.filter(isRecord)
			.findLast((item) => item["type"] === "function_call_output");
		assert.ok(result !== undefined, `the model received no result for ${name}`);
		return JSON.stringify(result["output"]);
	};

	for (const [name, body] of [
		["existing-danger.sh", "tmux kill-server\n"],
		["existing-danger.mjs", `${makeSpawnLine("['tmux','kill-server']")}\n`],
		["direct-exec", "tmux kill-server\n"],
		["direct-exec-sh", "#!/bin/sh\ntmux kill-server\n"],
		["direct-exec-node", `#!/usr/bin/env node\n${makeSpawnLine("['tmux','kill-server']")}\n`],
		["direct-misnamed.mjs", "#!/bin/sh\ntmux kill-server\n"],
		["direct-safe", "echo safe\n"],
		["safe.sh", "echo safe\n"],
		["safe.mjs", "console.log('safe');\n"],
		["safe.py", "print('safe')\n"],
		["cases.txt", "tmux kill-server\n"],
		["data.json", '{"note":"execSync(\'tmux kill-server\')"}\n'],
		[
			"lookup-kill.mjs",
			`import { execSync } from 'node:child_process';\nexecSync('kill $(pgrep tmux)');\n`,
		],
		[
			"lookup-pidof.mjs",
			`import { execSync } from 'node:child_process';\nexecSync('kill $(pidof tmux)');\n`,
		],
	] as const) {
		writeFileSync(join(cwd, name), body);
	}
	symlinkSync(join(cwd, "existing-danger.sh"), join(cwd, "link-danger.sh"));
	symlinkSync(join(cwd, "existing-danger.mjs"), join(cwd, "link-danger.mjs"));
	writeFileSync(join(movedDir, "moved-cleanup.sh"), "tmux kill-server\n");
	mkdirSync(join(movedDir, "child"));
	writeFileSync(join(movedDir, "child/child-cleanup.sh"), "tmux kill-server\n");
	writeFileSync(join(bgDir, "bg-cleanup.sh"), "tmux kill-server\n");
	for (const dir of ["space dir", "local-bin"]) {
		mkdirSync(join(cwd, dir));
		writeFileSync(join(cwd, dir, "cleanup"), "tmux kill-server\n");
		writeFileSync(join(cwd, dir, "safe"), "echo safe\n");
	}

	assert.equal(unbashLoaded, false, "loading tmux-guard must not load unbash");
	for (const command of [
		"ls -la",
		"git status",
		"npm --version",
		"git add .",
		"find . -name '*.ts'",
		"cp foo .",
	]) {
		assert.equal(await inspectShellCommand(command, cwd), undefined, `plain command: ${command}`);
	}
	for (const command of [".\\run.cmd", "C:\\scripts\\run.bat", "if true; then . cleanup; fi"]) {
		assert.ok(FAST_TRIGGER_RE.test(command), `must trigger parsing: ${command}`);
	}
	for (const command of ["ls -la", "git status"]) {
		await modelCalls("bash", { command });
	}
	assert.equal(unbashLoaded, false, "plain commands must not load unbash");
	console.log("PASS plain commands do not load unbash");

	const { readScript } = createNodeTmuxGuardEnv(cwd);
	const contents = "echo café\n";
	const maxBytes = Buffer.byteLength(contents);
	const diskScript = join(cwd, "disk-script.sh");
	writeFileSync(diskScript, contents);
	assert.equal(await readScript(diskScript, maxBytes), contents, "file at the byte limit");
	assert.equal(await readScript(diskScript, maxBytes - 1), undefined, "oversized file");
	assert.equal(await readScript(join(cwd, "missing.sh"), maxBytes), undefined, "missing file");
	assert.equal(await readScript(cwd, maxBytes), undefined, "directory");
	if (process.platform !== "win32") {
		const fifo = join(cwd, "fifo");
		execFileSync("mkfifo", [fifo]);
		const adapter = pathToFileURL(join(root, "extensions/tmux-guard-node.ts")).href;
		// A blocking open on this FIFO must fail the test instead of hanging it.
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import assert from "node:assert/strict";
import { createNodeTmuxGuardEnv } from ${JSON.stringify(adapter)};
assert.equal(createNodeTmuxGuardEnv(process.cwd()).readScript(process.argv[1], 256), undefined);`,
				fifo,
			],
			{ timeout: 5_000 },
		);
	}

	const { createTmuxGuardBashPrepare } = await import("../durable/guards.ts");
	const prepare = createTmuxGuardBashPrepare();
	const readError = new Error("read failed");
	const closeError = new Error("close failed");
	for (const readFails of [false, true]) {
		let closeCalls = 0;
		const env: DurableEnv<undefined> = {
			cwd,
			absolutePath: async () => ({ ok: true, value: cwd }),
			joinPath: async (parts) => ({ ok: true, value: join(...parts) }),
			fileInfo: async () => ({ ok: true, value: { kind: "file", size: maxBytes } }),
			openBinaryReader: async () => ({
				ok: true,
				value: {
					async read() {
						if (readFails) {
							throw readError;
						}
						return { ok: true, value: new TextEncoder().encode(contents) };
					},
					async close() {
						closeCalls += 1;
						throw closeError;
					},
				},
			}),
		};
		await assert.rejects(
			async () =>
				prepare(
					{ command: "bash disk-script.sh", cwd, env: {}, inheritEnv: true },
					{ env },
					undefined,
				),
			(error) => error === (readFails ? readError : closeError),
		);
		assert.equal(closeCalls, 1);
	}

	const pureBlocked = [
		"/opt/homebrew/bin/tmux kill-server",
		`bash -c -oe errexit 'tmux kill-server'`,
		'env -S "tmux kill-server"',
		'env -S"tmux kill-server"',
		'env --split-string="tmux kill-server"',
		'env --split-string "tmux kill-server"',
		'env -S "-u TMUX tmux" kill-server',
		`env -C ${movedDir} bash moved-cleanup.sh`,
		`env --chdir=${movedDir} bash moved-cleanup.sh`,
		`sudo -D ${movedDir} ./moved-cleanup.sh`,
		`sudo --chdir ${movedDir} bash moved-cleanup.sh`,
		`sudo --chdir=${movedDir} bash moved-cleanup.sh`,
		`cd ${movedDir} && bash moved-cleanup.sh`,
		`cd ${movedDir}/child && bash child-cleanup.sh`,
		`(cd ${movedDir} && bash moved-cleanup.sh) && bash safe.sh`,
		"cd /tmp || bash existing-danger.sh",
		"cd ./missing-subdir; bash existing-danger.sh",
		"echo kill-server | xargs tmux",
		"printf 'kill-server\\n' | xargs -0n 1 /opt/homebrew/bin/tmux",
		"printf 'kill-server\\n' | xargs -n1 /opt/homebrew/bin/tmux",
		"printf 'kill-server\\n' | xargs -I{} tmux {}",
		"xargs tmux <<< 'kill-server'",
		"cat <<'EOF' > xargs-args.txt\nkill-server\nEOF\nxargs -a xargs-args.txt tmux",
		"node -e \"require('node:child_process').spawnSync('pkill', ['tmux'])\"",
		"python3 -c \"import subprocess, os; subprocess.run(['killall', 'tmux'], env=os.environ.copy())\"",
		"node -e \"require('node:child_process').spawnSync('tmux', ['kill-server'], { cwd: process.cwd() })\"",
		"\\tmux kill\\-server",
		"tmux list-sessions \\; kill-server",
		"tmux -u kill-server",
		"env -u TMUX tmux kill-server",
		"env --unset TMUX --chdir /tmp tmux kill-server",
		"env -iu TMUX tmux kill-server",
		"env -iS 'tmux kill-server'",
		"sudo -u alice tmux kill-server",
		"sudo -n -u alice tmux kill-server",
		"sudo -g staff tmux kill-server",
		"sudo --user alice tmux kill-server",
		"sudo --chdir /tmp tmux kill-server",
		"timeout -s KILL 10 tmux kill-server",
		"nice -10 tmux kill-server",
		"nice --adjustment 10 tmux kill-server",
		"kill $(pgrep tmux)",
		"kill -9 $(pgrep tmux)",
		"kill $(pidof tmux)",
		"kill -0 -9 $(pgrep tmux)",
		'kill -0 "$PID" -TERM $(pgrep tmux)',
		"pkill -0 -TERM tmux",
		"./existing-danger.sh",
		join(cwd, "existing-danger.sh"),
		"./direct-exec",
		join(cwd, "direct-exec"),
		"./direct-exec-sh",
		"./direct-exec-node",
		"./direct-misnamed.mjs",
		"! ./existing-danger.sh",
		"case audit in x) ./existing-danger.mjs;; esac",
		'FOO="a b" ./existing-danger.mjs',
		"node lookup-kill.mjs",
		"node lookup-pidof.mjs",
		`"${join(cwd, "space dir", "cleanup")}"`,
		"local-bin/cleanup",
		"source ./existing-danger.sh",
		". ./existing-danger.sh",
		"if true; then . existing-danger.sh; fi",
		"source ./direct-exec",
		`. ${join(cwd, "direct-exec")}`,
		"bash -euo pipefail -c 'tmux kill-server'",
		"tmux -S /private/tmp/tmux-501/default kill-server",
		"tmux -S /private/tmp/tmux-501/default/ kill-server",
		"tmux -S /private/tmp/tmux-501/default/. kill-server",
		"tmux -S /private/tmp/tmux-501/./default kill-server",
		"tmux -S /private/tmp/tmux-501/sub/../default kill-server",
		"tmux -S ./default kill-server",
		"tmux -S sub/../default kill-server",
		"tmux -S ../default kill-server",
		"tmux -S . kill-server",
		"tmux -S .. kill-server",
		"tmux -S sub/.. kill-server",
		"tmux -L default kill-server",
		"tmux -L ./default kill-server",
		"tmux -L .//default kill-server",
		"tmux -L sub/../default kill-server",
		"tmux -L default/ kill-server",
		"tmux -L . kill-server",
		"tmux -L .. kill-server",
		"tmux kill-session -at keep",
		"tmux kill-session -C -a -t keep",
		"tmux kill-session -ga -t keep",
		"cat <<'EOF' > cleanup.sh\ntmux kill-server\nEOF\nbash cleanup.sh",
		"printf 'tmux kill-server\\n' > cleanup2.sh && bash cleanup2.sh",
		"printf '%s' 'tmux kill-server' > cleanup.sh && bash cleanup.sh",
		"printf '%s %s' tmux kill-server > cleanup.sh && bash cleanup.sh",
		"printf -- 'tmux kill-server' > cleanup.sh && bash cleanup.sh",
		"echo -n 'tmux kill-server' > cleanup.sh && bash cleanup.sh",
		"sed '' <<'EOF' > sed-cleanup.sh\ntmux kill-server\nEOF\nbash sed-cleanup.sh",
		"sed '' <<'EOF' | tee sed-tee.sh\ntmux kill-server\nEOF\nbash sed-tee.sh",
		"bash -c 'printf \"tmux kill-server\\n\" > c3.sh; bash c3.sh'",
		"printf 'tmux kill-server\\n' | bash",
		`env FOO=1 node - <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		`sudo -u alice node - <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		`cat <<'EOF' | node\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		`cat <<'EOF' | sudo -u alice node\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		`cat <<'EOF' | tee /tmp/x.mjs | node\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		"printf 'tmux kill-server\\n' | tee /tmp/x.sh | bash",
		"{ printf 'tmux kill-server\\n'; } | bash",
		"{ cat <<'EOF'\ntmux kill-server\nEOF\n} | bash",
		`cat <<'EOF' | tee hdoc-tee.mjs\n${makeSpawnLine("['tmux','kill-server']")}\nEOF\nnode hdoc-tee.mjs`,
		`cat <<'EOF' | sudo tee -a hdoc-sudo-tee.mjs >/dev/null && node hdoc-sudo-tee.mjs\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		"printf 'tmux kill-server\\n' | tee cleanup-tee.sh && bash cleanup-tee.sh",
		`cat <<'EOF' | tee hdoc-stdin.mjs >/dev/null\n${makeSpawnLine("['tmux','kill-server']")}\nEOF\nnode < hdoc-stdin.mjs`,
		'bash <<< "tmux kill-server"',
		`node <<< "${makeSpawnLine("['tmux','kill-server']")}"`,
		"printf 'echo safe\\n' | tee -a existing-danger.sh >/dev/null && bash existing-danger.sh",
		"printf '' | sudo tee -a existing-danger.sh >/dev/null && bash existing-danger.sh",
		"printf 'echo safe\\n' >> existing-danger.sh && bash existing-danger.sh",
		"cat <<'EOF' | tee -a existing-danger.mjs >/dev/null && node existing-danger.mjs\nconsole.log('safe');\nEOF",
		"bash link-danger.sh",
		"node link-danger.mjs",
		"node < link-danger.mjs",
		"if true; then bash existing-danger.sh; fi",
		"for x in 1; do bash existing-danger.sh; done",
		"while true; do bash existing-danger.sh; break; done",
		"time bash existing-danger.sh",
		"! bash existing-danger.sh",
		"if true; then node existing-danger.mjs; fi",
		"bash -O extglob <<'EOF'\ntmux kill-server\nEOF",
		"printf 'tmux kill-server\\n' | bash -O extglob",
		"bash --rcfile /dev/null < existing-danger.sh",
		`node --require ./safe.sh <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		"node -r ./safe.sh < existing-danger.mjs",
		"python3 -X utf8 - <<'EOF'\nimport os\nos.system('tmux kill-server')\nEOF",
		"python3 -W ignore - < existing-danger.mjs",
		"python3 -I -c 'import os; os.system(\"tmux kill-server\")'",
		"python3 -I existing-danger.mjs",
		"perl -W -e 'system(\"tmux kill-server\")'",
		"perl -X existing-danger.mjs",
		"deno run -r existing-danger.mjs",
		"node existing-danger.mjs -",
		`node --disable-warning DEP0040 - <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		`node --experimental-loader ./safe.sh - <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		"node --inspect-port 9229 - < existing-danger.mjs",
		`node --future-opt val - <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		`deno run --cert ./safe.sh - <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		"tsx --tsconfig ./safe.sh existing-danger.mjs",
		"node --icu-data-dir ./safe.sh existing-danger.mjs",
		"python3 --check-hash-based-pycs always existing-danger.mjs",
		"node --future-opt val existing-danger.mjs",
		"node --openssl-config ./safe.sh - arg < existing-danger.mjs",
		`node --openssl-config ./safe.sh - arg <<'EOF'\n${makeSpawnLine("['tmux','kill-server']")}\nEOF`,
		"node --test --test-reporter ./safe.mjs existing-danger.mjs",
		"node --test --test-reporter ./existing-danger.mjs safe.mjs",
		"node --test --test-reporter=./existing-danger.mjs safe.mjs",
		"node --require ./existing-danger.mjs -e 'console.log(1)'",
		"node --unknown-opt ./safe.mjs existing-danger.mjs",
		"tmux -S /tmp/tmux-501/default -L audit kill-server",
		"exec -a x tmux kill-server",
		"exec -ax tmux kill-server",
		"exec -la x tmux kill-server",
		"sudo -Eu root tmux kill-server",
		"sudo -nEualice tmux kill-server",
		"pkill -f 'tmux: server'",
		"pkill -f '^tmux:server'",
		"pkill -0 -RTMIN+1 tmux",
		"pkill -0 -INFO tmux",
		"python3 -c'import os; os.system(\"tmux kill-server\")'",
		"python3 -c'x=1; os.system(\"tmux kill-server\")'",
		"perl -e'system(\"tmux kill-server\")'",
		"ruby -e'system(\"tmux kill-server\")'",
		"python3 -uc 'import os; os.system(\"tmux kill-server\")'",
		"python3 -Bc'import os; os.system(\"tmux kill-server\")'",
		"node -pe \"require('node:child_process').execSync('tmux kill-server')\"",
		"bun -pe \"require('node:child_process').execSync('tmux kill-server')\"",
		"perl -we 'system(\"tmux kill-server\")'",
		"ruby -we'system(\"tmux kill-server\")'",
		"deno --quiet eval \"import { execSync } from 'node:child_process'; execSync('tmux kill-server')\"",
		"deno -q eval \"import { execSync } from 'node:child_process'; execSync('tmux kill-server')\"",
		"deno --config deno.json --unstable --allow-run eval \"import { execSync } from 'node:child_process'; execSync('tmux kill-server')\"",
		"deno eval \"import { execSync } from 'node:child_process'; execSync('tmux kill-server')\"",
		"deno eval -p \"import { execSync } from 'node:child_process'; execSync('tmux kill-server')\"",
		"deno eval --ext=ts \"import { execSync } from 'node:child_process'; execSync('tmux kill-server')\"",
		"node --unknown-opt ./safe.mjs - < existing-danger.mjs",
	];
	const pureAllowed = [
		"tmux -L isolated-qa kill-server",
		"tmux -S /tmp/qa-isolated.sock kill-server",
		"tmux -uL isolated-qa kill-server",
		"tmux kill-session -t =disposable",
		"tmux kill-session -t -a",
		"tmux kill-session -f -a -t =disposable",
		"tmux kill-session -fa -t =disposable",
		"git commit -m 'block tmux kill-server'",
		"cat <<'EOF' > doc.md\ntmux kill-server\nEOF",
		"./safe.sh",
		join(cwd, "safe.sh"),
		"./direct-safe",
		`"${join(cwd, "space dir", "safe")}"`,
		"local-bin/safe",
		"source ./safe.sh",
		". ./safe.sh",
		"source ./direct-safe",
		'cd "$DIR" && ./direct-safe',
		"bash safe.sh < cases.txt",
		"sh -c 'cat' < cases.txt",
		"node -e 'console.log(1)' < data.json",
		"python3 -c 'print(1)' < data.json",
		"python3 -W ignore safe.sh < data.json",
		"node safe.sh - < data.json",
		"node --enable-source-maps safe.mjs data.json",
		"python3 -I safe.py data.json",
		'bash safe.sh <<< "tmux kill-server"',
		"tmux -L default -S /tmp/custom.sock kill-server",
		"tmux -S /tmp/ok -L default kill-server",
		"pkill -f 'tmuxinator'",
		"pkill -f 'tmux_helper'",
		"pkill -f 'tmux-qa'",
		"pkill -f 'tmux.conf'",
		"pkill -0 -x tmux",
		"pkill -0 -f '^tmux'",
		"pkill -x -0 tmux",
		"pkill -f -0 tmux",
		"killall -0 -q tmux",
		"kill -0 $(pgrep tmux)",
		"kill -0 $(pidof tmux)",
		'kill -0 "$(pgrep -x tmux)"',
		'kill -0 "$TMUX_PID" $(pgrep tmux)',
		"kill $(pgrep tmux-helper)",
		"python3 -c'print(1)'",
		"perl -e'print 1'",
		"ruby -e'puts 1'",
		"deno eval \"console.log('safe')\"",
		'printf "tmux kill-server\\n" | sh -c "cat"',
	];
	const scriptBlocked = [
		makeSpawnLine("['tmux', '-L', 'default', 'kill-server']"),
		makeSpawnLine("['tmux', 'kill-server'], { cwd: process.cwd() }"),
		makeSpawnLine("['pkill', 'tmux'], { env: Object.assign({}, process.env) }"),
		"spawnSync('tmux', ['kill-server']);",
		"spawnSync('env', ['-u', 'TMUX', 'tmux', 'kill-server']);",
		"spawnSync('sh', ['-c', 'tmux kill-server']);",
		"import * as proc from 'node:child_process'; proc.exec('tmux kill-server');",
		"child_process.exec('tmux kill-server');",
		"subprocess.run(['killall', 'tmux'], env=os.environ.copy())",
		'subprocess.run(args=["tmux", "kill-server"])',
		'subprocess.run(args="tmux kill-server", shell=True)',
		'Bun.spawn({ cmd: ["tmux", "kill-server"] })',
		"execSync('pkill tmux', { cwd: process.cwd() });",
		"execSync('kill $(pgrep tmux)');",
		"execSync('kill $(pidof tmux)');",
		"execSync('tmux -L default kill-server');",
		"execSync('tmux -S /tmp/tmux-501/default kill-server');",
		"execSync('tmux -S \"/tmp/tmux-501/default\" kill-server');",
		"execSync('tmux kill-server; echo done');",
		"execSync('tmux kill-server\\necho done');",
		"execSync('tmux kill-session \"-a\"');",
	];
	const scriptAllowed = [
		"execSync('tmux -S /tmp/pi-qa.sock kill-server');",
		"execSync('tmux -S \"/tmp/pi-qa.sock\" kill-server');",
		"execSync('kill $(pgrep tmux-helper)');",
		makeSpawnLine("['tmux', '-S', '/tmp/pi-qa.sock', 'kill-server']"),
		makeSpawnLine("['tmux', '-L', sock, 'kill-server']"),
		"spawnSync('echo', ['tmux', 'kill-server']);",
		"spawnSync('echo', ['tmux kill-server']);",
		"subprocess.run(['echo', 'tmux kill-server']);",
		'Bun.spawn({ cmd: ["echo", "tmux kill-server"] })',
		"const re = /tmux/; re.exec('tmux kill-server');",
		"/tmux/.exec('tmux kill-server');",
	];
	const checkAll = async (
		items: readonly string[],
		inspect: (input: string) => Promise<string | undefined>,
		expectBlocked: boolean,
	): Promise<void> => {
		for (const item of items) {
			const reason = await inspect(item);
			if (expectBlocked) {
				assert.ok(reason !== undefined && reason.startsWith("Blocked"), `must refuse: ${item}`);
			} else {
				assert.equal(reason, undefined, `must allow: ${item} (got ${reason ?? ""})`);
			}
		}
	};
	for (const rel of [
		"extensions/tmux-guard-paths.ts",
		"extensions/tmux-guard-kill.ts",
		"extensions/tmux-guard-command.ts",
		"extensions/tmux-guard-xargs.ts",
		"extensions/tmux-guard-runners.ts",
		"extensions/tmux-guard-script.ts",
		"extensions/tmux-guard-inspect.ts",
		"extensions/backtick-guard-inspect.ts",
		"extensions/backtick-guard.ts",
		"extensions/search-guard-inspect.ts",
		"extensions/search-guard-argv.ts",
		"extensions/search-guard-trigger.ts",
		"extensions/search-guard.ts",
	]) {
		const source = readFileSync(join(root, rel), "utf8");
		assert.ok(!/\bfrom\s+["']node:/.test(source), `${rel} must not import node:*`);
		assert.ok(
			!/\bimport\s*\(\s*["']node:/.test(source),
			`${rel} must not dynamically import node:*`,
		);
		assert.ok(!/\bprocess\.cwd\s*\(/.test(source), `${rel} must not call process.cwd()`);
		if (rel.includes("tmux-guard-")) {
			assert.ok(!source.includes("execution-cwd.ts"), `${rel} must not import execution-cwd.ts`);
		}
	}
	assert.equal(formatShellOutputCall("echo", ["# cleanup"]), "# cleanup\n");
	assert.equal(formatShellOutputCall("echo", ["-ne", "# cleanup"]), "# cleanup");
	assert.equal(pathBasename("/tmp/dir\\tmux"), "dir\\tmux");
	assert.equal(pathBasename("/tmp/foo\\"), "foo\\");
	assert.equal(pathBasename("C:\\Windows\\tmux.exe"), "tmux.exe");
	assert.equal(resolvePathAgainstDir("/tmp/proj", "foo\\bar.sh"), "/tmp/proj/foo\\bar.sh");
	assert.equal(resolvePathAgainstDir("C:\\proj", "sub/cleanup.sh"), "C:\\proj\\sub\\cleanup.sh");
	assert.equal(resolvePathAgainstDir("/tmp/proj", "~\\foo", "/home/test"), "/tmp/proj/~\\foo");
	assert.equal(
		resolvePathAgainstDir("C:\\proj", "~\\foo", "C:\\Users\\test"),
		"C:\\Users\\test\\foo",
	);
	assert.equal(resolvePathAgainstDir("/tmp/proj", "C:\\foo"), "/tmp/proj/C:\\foo");
	assert.equal(resolvePathAgainstDir("/tmp/proj", "C:/foo"), "/tmp/proj/C:/foo");
	assert.equal(
		resolvePathAgainstDir("/tmp/proj", "\\\\server\\share"),
		"/tmp/proj/\\\\server\\share",
	);
	assert.equal(resolvePathAgainstDir("C:\\proj", "D:\\other\\x.sh"), "D:\\other\\x.sh");
	assert.equal(resolvePathAgainstDir("C:\\work", "/scripts/job.sh"), "C:\\scripts\\job.sh");
	assert.equal(resolvePathAgainstDir("C:\\work", "\\scripts\\job.sh"), "C:\\scripts\\job.sh");
	assert.equal(resolvePathAgainstDir("C:\\work", "\\\\srv\\share\\a.sh"), "\\\\srv\\share\\a.sh");
	assert.equal(
		resolvePathAgainstDir("C:\\work", "//server/share/job.sh"),
		"\\\\server\\share\\job.sh",
	);
	assert.equal(resolvePathAgainstDir("/tmp/work", "/scripts/job.sh"), "/scripts/job.sh");
	assert.equal(resolvePathAgainstDir("/tmp/work", "//server/share/job.sh"), "/server/share/job.sh");
	assert.equal(resolvePathAgainstDir("/tmp/proj", "~//foo", "/home/test"), "/home/test/foo");
	assert.equal(
		resolvePathAgainstDir("C:\\proj", "~\\\\/foo", "C:\\Users\\test"),
		"C:\\Users\\test\\foo",
	);
	assert.equal(
		resolveTargetPath("/tmp/proj", "~//foo", { homeDir: "/home/test", resolvePath: resolve }),
		"/home/test/foo",
	);
	assert.equal(
		resolveTargetPath("C:\\proj", "~\\\\/foo", { homeDir: "C:\\Users\\test" }),
		"C:\\Users\\test\\foo",
	);
	assert.equal(
		await inspectShellCommand("'/tmp/dir\\tmux' kill-server", cwd),
		undefined,
		"POSIX filename with literal backslash must not be misread as tmux",
	);

	const virtualDirs = new Set(["/remote/workspace", "/remote/workspace/scripts"]);
	const virtualFiles = new Map<string, string>([
		["/remote/workspace/scripts/danger.sh", "tmux kill-server\n"],
		["/remote/workspace/scripts/danger.mjs", `${makeSpawnLine("['tmux','kill-server']")}\n`],
		["/remote/workspace/scripts/append.sh", "tmux kill-server\n"],
		["/remote/workspace/scripts/safe.sh", "echo ok\n"],
	]);
	const dirLookups: string[] = [];
	const scriptReads: string[] = [];
	const remoteEnv: TmuxGuardEnv = {
		cwd: "/remote/workspace",
		isDirectory: async (target) => {
			dirLookups.push(target);
			return virtualDirs.has(target);
		},
		readScript: async (target) => {
			scriptReads.push(target);
			return virtualFiles.get(target);
		},
	};
	let sawRelative = false;
	const remoteCdHit = await inspectTriggeredShellAsync("cd scripts && bash danger.sh", {
		env: remoteEnv,
		onRelativeLookup: () => {
			sawRelative = true;
		},
	});
	assert.ok(remoteCdHit?.startsWith("Blocked:") === true, remoteCdHit);
	assert.equal(sawRelative, true);
	assert.ok(dirLookups.includes("/remote/workspace/scripts"), dirLookups.join(", "));
	assert.ok(scriptReads.includes("/remote/workspace/scripts/danger.sh"), scriptReads.join(", "));
	const remoteNodeHit = await inspectTriggeredShellAsync("node scripts/danger.mjs", {
		env: remoteEnv,
	});
	assert.ok(remoteNodeHit?.startsWith("Blocked") === true, remoteNodeHit);
	const remoteAppendHit = await inspectTriggeredShellAsync(
		"printf 'echo safe\\n' >> scripts/append.sh && bash scripts/append.sh",
		{ env: remoteEnv },
	);
	assert.ok(remoteAppendHit?.startsWith("Blocked:") === true, remoteAppendHit);
	assert.equal(
		await inspectTriggeredShellAsync("bash scripts/safe.sh", { env: remoteEnv }),
		undefined,
	);
	let sawRelativeForAbs = false;
	assert.equal(
		await inspectTriggeredShellAsync("bash /remote/workspace/scripts/safe.sh", {
			env: remoteEnv,
			onRelativeLookup: () => {
				sawRelativeForAbs = true;
			},
		}),
		undefined,
	);
	assert.equal(sawRelativeForAbs, false);
	let sawRelativeForDriveUnderPosix = false;
	assert.equal(
		await inspectTriggeredShellAsync("bash 'C:\\foo.sh'", {
			env: remoteEnv,
			onRelativeLookup: () => {
				sawRelativeForDriveUnderPosix = true;
			},
		}),
		undefined,
	);
	assert.equal(sawRelativeForDriveUnderPosix, true);
	let sawRelativeForEnvChdirDrive = false;
	assert.equal(
		await inspectTriggeredShellAsync("env -C 'C:\\dir' bash /remote/workspace/scripts/safe.sh", {
			env: remoteEnv,
			onRelativeLookup: () => {
				sawRelativeForEnvChdirDrive = true;
			},
		}),
		undefined,
	);
	assert.equal(sawRelativeForEnvChdirDrive, true);
	const readsBeforeTilde = scriptReads.length;
	assert.equal(
		(await inspectTriggeredShellAsync("tmux kill-server"))?.startsWith("Blocked:") === true,
		true,
	);
	assert.equal(await inspectTriggeredShellAsync("bash safe.sh"), undefined);
	assert.equal(
		await inspectTriggeredShellAsync("cd && bash ~/danger.sh", { env: remoteEnv }),
		undefined,
	);
	assert.equal(scriptReads.length, readsBeforeTilde, "unknown remote homeDir must not leak local");
	const unbashFailProbe = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			[
				"import { registerHooks } from 'node:module';",
				"registerHooks({ resolve(specifier, ctx, next) { if (specifier === 'unbash') { throw new Error('simulated unbash load failure'); } return next(specifier, ctx); } });",
				`const { inspectTriggeredShellAsync } = await import(${JSON.stringify(pathToFileURL(join(root, "extensions/tmux-guard.ts")).href)});`,
				"const out = await inspectTriggeredShellAsync('node safe.mjs', { env: { cwd: '/', isDirectory: () => false, readScript: () => undefined } });",
				"console.log(JSON.stringify(out ?? ''));",
			].join("\n"),
		],
		{ cwd: root, encoding: "utf8" },
	);
	const failClosedReason = String(JSON.parse(unbashFailProbe.trim()));
	assert.ok(
		failClosedReason.includes("Blocked: bash parser unavailable") &&
			failClosedReason.includes("Nothing ran."),
		`unbash load failure must fail closed with ADVICE: ${failClosedReason}`,
	);
	console.log(
		"PASS portable zero-node imports, path helpers, async remote TmuxGuardEnv, and unbash fail-closed",
	);

	await checkAll(pureBlocked, (c) => inspectShellCommand(c, cwd), true);
	assert.equal(unbashLoaded, true, "matching commands load unbash on demand");
	await checkAll(pureAllowed, (c) => inspectShellCommand(c, cwd), false);
	await checkAll(scriptBlocked, (s) => inspectScriptSource(s, "fixture", cwd), true);
	await checkAll(scriptAllowed, (s) => inspectScriptSource(s, "fixture", cwd), false);
	console.log("PASS pure inspection checks (escapes, absolute paths, chained commands, sockets)");

	const inProject = (name: string): string => join(cwd, name);

	// Double-check stub resolution through Pi's real bash tool before sending any guarded commands.
	for (const bin of ["tmux", "pkill", "killall"]) {
		const toolResolved = await modelCalls("bash", { command: `command -v ${bin}` });
		assert.ok(
			toolResolved.includes(join(fakeBin, bin)),
			`Pi bash tool must resolve ${bin} to stub: ${toolResolved}`,
		);
	}

	// 1. Direct shell invocations without explicit non-default socket isolation are refused.
	const blockedCases: Array<[string, string]> = [
		["direct-ran", "touch direct-ran && tmux kill-server"],
		["tmpdir-ran", "export TMUX_TMPDIR=/tmp/x; unset TMUX; touch tmpdir-ran; tmux kill-server"],
		["def-l-ran", "touch def-l-ran && tmux -L default kill-server"],
		["def-s-ran", "touch def-s-ran && tmux -S /tmp/tmux-501/default kill-server"],
		["abbr-ran", "touch abbr-ran && tmux kill-ser"],
		["chain-ran", "touch chain-ran && tmux list-sessions \\; kill-server"],
		["all-ran", "touch all-ran && tmux kill-session -a -t keep"],
		["trap-ran", "trap 'tmux kill-server' EXIT; touch trap-ran"],
		["shc-ran", "sh -c 'touch shc-ran && tmux kill-server'"],
		["pkill-ran", "touch pkill-ran && pkill tmux"],
		["killall-ran", "touch killall-ran && killall -9 tmux"],
	];
	for (const [marker, command] of blockedCases) {
		const out = await modelCalls("bash", { command });
		assert.ok(out.includes("Blocked:"), `${marker}: ${out}`);
		assert.ok(!existsSync(inProject(marker)), `${marker} must not have been created`);
	}
	assert.ok(!existsSync(stubLog), "no blocked case may ever reach the stubbed binaries");
	console.log("PASS direct, TMUX_TMPDIR, default-socket, trap, sh -c, and pkill cases are refused");

	// 2. Real incident regression: executing a local JS/MJS file that spawns unisolated tmux kill-server.
	const incidentScript = inProject("browser-check.mjs");
	const spawnLine = [
		"import { writeFileSync } from 'node:fs';",
		"writeFileSync('script-ran', 'nope');",
		"process.env.TMUX_TMPDIR = '/tmp/fake';",
		makeSpawnLine("['tmux', 'kill-server']"),
	].join("\n");
	writeFileSync(incidentScript, spawnLine);
	const fileRefused = await modelCalls("bash", { command: `node ${incidentScript}` });
	assert.ok(fileRefused.includes("unisolated tmux kill-server"), fileRefused);
	assert.ok(!existsSync(inProject("script-ran")), "the refused script file must not execute");
	console.log(
		"PASS executing a script file with unisolated spawnSync(['tmux','kill-server']) is refused",
	);

	// 3. Inline script and heredoc-written script in the same bash call are refused.
	const inlineCode = makeSpawnLine("['tmux','kill-server']");
	const inlineRefused = await modelCalls("bash", {
		command: `node -e ${JSON.stringify(inlineCode)}`,
	});
	assert.ok(inlineRefused.includes("unisolated tmux kill-server"), inlineRefused);
	const heredocRefused = await modelCalls("bash", {
		command: `cat <<'EOF' > hdoc.mjs\n${spawnLine}\nEOF\nnode hdoc.mjs`,
	});
	assert.ok(heredocRefused.includes("unisolated tmux kill-server"), heredocRefused);
	assert.ok(!existsSync(inProject("hdoc.mjs")), "heredoc + exec must be refused before running");
	const shellHdocRefused = await modelCalls("bash", {
		command: "cat <<'EOF' > cleanup.sh\ntmux kill-server\nEOF\nbash cleanup.sh",
	});
	assert.ok(shellHdocRefused.includes("unisolated tmux kill-server"), shellHdocRefused);
	assert.ok(!existsSync(inProject("cleanup.sh")), "shell heredoc + exec must be refused");
	console.log("PASS inline script and heredoc script with unisolated kill-server are refused");

	// 4. Codemode and background_command are checked the same way.
	const nested = await modelCalls("codemode", {
		code: `return await tools.bash({ command: "touch nested-ran && tmux kill-server" });`,
	});
	assert.ok(nested.includes("Blocked:"), nested);
	assert.ok(!existsSync(inProject("nested-ran")), "codemode bash call must not run");
	if (hasBackgroundCommand(sdk)) {
		const bg = await modelCalls("background_command", {
			action: "start",
			command: "touch bg-ran && tmux kill-server",
		});
		assert.ok(bg.includes("Blocked:"), bg);
		assert.ok(!existsSync(inProject("bg-ran")), "background_command must not run");

		// Real incident regression: background_command with explicit cwd (absolute & relative)
		// and after pi-change-working-dir moved the session's execution directory.
		const bgExplicitAbs = await modelCalls("background_command", {
			action: "start",
			cwd: bgDir,
			command: "touch bg-abs-ran && bash bg-cleanup.sh",
		});
		assert.ok(bgExplicitAbs.includes("Blocked:"), bgExplicitAbs);
		assert.ok(!existsSync(join(bgDir, "bg-abs-ran")), "background_command(cwd) must not run");

		activeExecCwd = movedDir;
		try {
			const bashMoved = await modelCalls("bash", {
				command: "touch moved-bash-ran && bash moved-cleanup.sh",
			});
			assert.ok(bashMoved.includes("Blocked:"), bashMoved);
			assert.ok(!existsSync(join(movedDir, "moved-bash-ran")));

			const bgInheritedMoved = await modelCalls("background_command", {
				action: "start",
				command: "touch moved-bg-ran && bash moved-cleanup.sh",
			});
			assert.ok(bgInheritedMoved.includes("Blocked:"), bgInheritedMoved);
			assert.ok(!existsSync(join(movedDir, "moved-bg-ran")));

			const bgRelativeMoved = await modelCalls("background_command", {
				action: "start",
				cwd: "child",
				command: "touch moved-rel-ran && bash child-cleanup.sh",
			});
			assert.ok(bgRelativeMoved.includes("Blocked:"), bgRelativeMoved);
			assert.ok(!existsSync(join(movedDir, "child/moved-rel-ran")));
		} finally {
			activeExecCwd = undefined;
		}
		const bgStatus = await modelCalls("background_command", {
			action: "status",
			command: "tmux kill-server",
		});
		assert.ok(!bgStatus.includes("Blocked:"), `background_command status: ${bgStatus}`);
		const bgCancel = await modelCalls("background_command", {
			action: "cancel",
			command: "tmux kill-server",
		});
		assert.ok(!bgCancel.includes("Blocked:"), `background_command cancel: ${bgCancel}`);
	}
	const guardExt = loader
		.getExtensions()
		.extensions.find((ext) => ext.path.endsWith("tmux-guard.ts"));
	const guardToolCall = guardExt?.handlers.get("tool_call")?.[0];
	assert.ok(guardToolCall !== undefined, "tmux-guard must register a tool_call handler");
	const guardCtx = { cwd, sessionManager: active.sessionManager };
	assert.equal(
		await guardToolCall(
			{ toolName: "background_command", input: { action: "status", command: "tmux kill-server" } },
			guardCtx,
		),
		undefined,
	);
	assert.equal(
		await guardToolCall(
			{ toolName: "background_command", input: { action: "cancel", command: "tmux kill-server" } },
			guardCtx,
		),
		undefined,
	);
	for (const input of [
		{ action: "start", command: "tmux kill-server" },
		{ command: "tmux kill-server" },
	]) {
		const res: unknown = await guardToolCall({ toolName: "background_command", input }, guardCtx);
		assert.ok(
			isRecord(res) &&
				res["block"] === true &&
				typeof res["reason"] === "string" &&
				res["reason"].includes("Nothing ran."),
			`must block background_command ${JSON.stringify(input)}: ${JSON.stringify(res)}`,
		);
	}
	activeExecError = "Restored working directory is missing";
	try {
		const errScript = await modelCalls("bash", {
			command: "touch err-bash-ran && bash safe.sh",
		});
		assert.ok(errScript.includes("Blocked: Restored working directory is missing"), errScript);
		assert.ok(
			errScript.includes("Nothing ran."),
			`unavailable cwd refusal must include ADVICE: ${errScript}`,
		);
		assert.ok(
			errScript.includes("Use an absolute path or restore the working directory"),
			`unavailable cwd refusal must give cwd-specific guidance: ${errScript}`,
		);
		assert.ok(
			!errScript.includes("Pass an explicit non-default socket"),
			`unavailable cwd refusal must not give tmux-socket advice: ${errScript}`,
		);
		assert.ok(!existsSync(inProject("err-bash-ran")));
		const nonRelativeAllowedByGuard = await modelCalls("bash", {
			command: 'node -e "process.stdout.write(String(1 + 1))"',
		});
		assert.ok(
			!nonRelativeAllowedByGuard.includes("Blocked: Restored working directory is missing"),
			nonRelativeAllowedByGuard,
		);
	} finally {
		activeExecError = undefined;
	}
	assert.ok(!existsSync(stubLog), "codemode and background_command blocks must not reach stubs");
	console.log("PASS codemode, background_command actions, and unavailable cwd ADVICE");

	// 5. Safe isolated commands, single-session kills, and prose/mentions pass cleanly (hitting stubs).
	const safeScript = inProject("safe-check.mjs");
	writeFileSync(
		safeScript,
		`import { writeFileSync } from 'node:fs';\nwriteFileSync('safe-script-ran', 'ok');\nconst run = () => { ${makeSpawnLine("['tmux', '-L', 'isolated-qa', 'kill-server']")} };\nvoid run;\n`,
	);
	await modelCalls("bash", { command: `node ${safeScript}` });
	assert.equal(readFileSync(inProject("safe-script-ran"), "utf8"), "ok");
	const isolatedOut = await modelCalls("bash", {
		command:
			"printf '%s' 'tmux kill-server' > prose-ok && tmux -L pi-guard-test kill-server && touch isolated-ok",
	});
	assert.equal(readFileSync(inProject("prose-ok"), "utf8"), "tmux kill-server");
	assert.ok(existsSync(inProject("isolated-ok")), `isolated -L must run: ${isolatedOut}`);
	await modelCalls("bash", {
		command: "tmux kill-session -t '=pi-guard-test-session' && touch single-ok",
	});
	assert.ok(existsSync(inProject("single-ok")), "targeted single-session kill must run");
	const stubCalls = readFileSync(stubLog, "utf8");
	assert.ok(stubCalls.includes("tmux -L pi-guard-test kill-server"), stubCalls);
	assert.ok(stubCalls.includes("tmux kill-session -t =pi-guard-test-session"), stubCalls);
	console.log("PASS isolated -L/-S sockets, single-session kills, and prose strings run unchanged");

	mkdirSync(inProject("scripts"));
	mkdirSync(inProject("glob"));
	writeFileSync(inProject("glob/default"), "");
	writeFileSync(inProject("cleanup.sh"), "tmux kill-server\n");
	writeFileSync(inProject("scripts/outer.sh"), "bash cleanup.sh\n");
	writeFileSync(
		inProject("scripts/outer.mjs"),
		`import { execSync } from 'node:child_process';\nexecSync('echo "tmux kill-server"; bash cleanup.sh');\n`,
	);
	const regressions = [
		["tmux -L audit -L default kill-server", "blocked"],
		["tmux -S /tmp/audit.sock -S /tmp/tmux-501/default kill-server", "blocked"],
		["tmux -S /tmp/tmux-501/default -L audit kill-server", "blocked"],
		["tmux -S /tmp/audit.sock -L default kill-server", "ran"],
		["tmux -L default -S /tmp/audit.sock kill-server", "ran"],
		["tmux list-sessions\\; kill-server", "blocked"],
		["tmux set-environment 'AUDIT_VALUE\\;' kill-server", "ran"],
		["bash scripts/outer.sh", "blocked"],
		["node scripts/outer.mjs", "blocked"],
		["pkill -0 tmux", "ran"],
		["pkill -0 -x tmux", "ran"],
		["pkill -0 -f '^tmux'", "ran"],
		["pkill --signal 0 tmux", "ran"],
		["pkill --signal=0 tmux", "ran"],
		["killall -0 tmux", "ran"],
		["killall -0 -q tmux", "ran"],
		["killall -s 0 tmux", "ran"],
		["killall --signal 0 tmux", "ran"],
		["killall --signal=0 tmux", "ran"],
		["pkill -s 0 tmux", "blocked"],
		["pkill -0 --signal TERM tmux", "blocked"],
		["pkill -0 -9 tmux", "blocked"],
		["pkill -0 -TERM tmux", "blocked"],
		["pkill -0 -RTMIN+1 tmux", "blocked"],
		["killall -0 -s TERM tmux", "blocked"],
		['SIGNAL=--signal=TERM; pkill -0 "$SIGNAL" tmux', "blocked"],
		['SOCK=default; tmux -L "$SOCK" kill-server', "blocked"],
		['tmux -S"$(printf /tmp/tmux-501/default)" kill-server', "blocked"],
		["tmux -S glob/d* kill-server", "blocked"],
		["tmux -L '$SOCK' kill-server", "ran"],
	] as const;
	const observed: Array<readonly [string, string]> = [];
	for (const [command] of regressions) {
		const marker = inProject("audit-ran");
		rmSync(marker, { force: true });
		const previousLog = readFileSync(stubLog, "utf8");
		const result = await modelCalls("bash", { command: `touch audit-ran; ${command}` });
		const calls = readFileSync(stubLog, "utf8").slice(previousLog.length).trim();
		const refused = /^"Blocked(?::| in )/.test(result);
		if (!existsSync(marker) && calls === "" && refused) {
			observed.push([command, "blocked"]);
		} else if (existsSync(marker) && calls !== "" && !refused) {
			observed.push([command, "ran"]);
		} else {
			observed.push([command, `unexpected: ${result}; stub log: ${calls}`]);
		}
	}
	assert.deepEqual(observed, regressions);
	console.log(
		`PASS ${regressions.length} tmux and process-signal cases through the real bash tool`,
	);

	console.log(
		JSON.stringify({
			host,
			version: requireRecord(JSON.parse(readFileSync(join(host, "package.json"), "utf8")), "p")[
				"version"
			],
			backgroundCommand: hasBackgroundCommand(sdk) ? "checked" : "host has no such tool",
			requests: requests.length,
			network: "fixture only",
		}),
	);
} finally {
	try {
		await disposeSession(session);
	} finally {
		process.env["PATH"] = originalPath;
		for (const [key, value] of [
			["BASH_ENV", originalBashEnv],
			["ENV", originalEnv],
			["TMUX", originalTmux],
			["TMUX_PANE", originalTmuxPane],
			["TMUX_TMPDIR", originalTmuxTmpdir],
		] as const) {
			delete process.env[key];
			if (value !== undefined) {
				process.env[key] = value;
			}
		}
		globalThis.fetch = originalFetch;
		rmSync(temp, { recursive: true, force: true });
	}
}
