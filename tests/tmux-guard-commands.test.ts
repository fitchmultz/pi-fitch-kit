import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { inspectTriggeredShellAsync } from "../extensions/tmux-guard.ts";

async function checkCommands(cases: readonly (readonly [string, boolean])[]): Promise<void> {
	for (const [command, blocked] of cases) {
		const reason = await inspectTriggeredShellAsync(command);
		if (blocked) {
			assert.match(reason ?? "", /^Blocked:/, command);
		} else {
			assert.equal(reason, undefined, command);
		}
	}
}

await test("only an explicit, literal non-default socket isolates a server-wide kill", async () => {
	await checkCommands([
		["tmux kill-server", true],
		["TMUX_TMPDIR=/tmp/isolated env -u TMUX tmux kill-server", true],
		["tmux -L sub/../default kill-server", true],
		["tmux -S /private/tmp/tmux-501/sub/../default/ kill-server", true],
		["tmux -S ../default kill-server", true],
		["tmux -S . kill-server", true],
		["tmux -L audit -L default kill-server", true],
		["tmux -S /tmp/custom.sock -S /tmp/tmux-501/default kill-server", true],
		["tmux -S /tmp/tmux-501/default -L audit kill-server", true],
		["tmux -S /tmp/custom.sock -L default kill-server", false],
		["tmux -L default -S /tmp/custom.sock kill-server", false],
		['SOCK=default; tmux -L "$SOCK" kill-server', true],
		['tmux -S"$(printf /tmp/tmux-501/default)" kill-server', true],
		["tmux -S glob/d* kill-server", true],
		["tmux -L '$SOCK' kill-server", false],
		["tmux -uL isolated-qa kill-server", false],
	]);
});

await test("distinguishes server-wide commands and command separators from single-session or literal arguments", async () => {
	await checkCommands([
		["/opt/homebrew/bin/tmux kill-ser", true],
		["\\tmux kill\\-server", true],
		["tmux list-sessions \\; kill-server", true],
		["tmux list-sessions\\; kill-server", true],
		["tmux set-environment 'AUDIT_VALUE\\;' kill-server", false],
		["tmux kill-session -C -a -t keep", true],
		["tmux kill-session -gat keep", true],
		["tmux kill-session -t =disposable", false],
		["tmux kill-session -t -a", false],
		["tmux kill-session -fa -t =disposable", false],
		["git commit -m 'block tmux kill-server'", false],
		["'/tmp/dir\\tmux' kill-server", false],
	]);
});

await test("allows signal-zero probes and unrelated processes without allowing tmux termination", async () => {
	await checkCommands([
		["pkill tmux", true],
		["pkill -f 'tmux: server'", true],
		["pkill -f '^tmux:server'", true],
		["pkill -f 'tmuxinator'", false],
		["pkill -f 'tmux-qa'", false],
		["pkill --signal=0 -f '^tmux'", false],
		["pkill -x -0 tmux", false],
		["pkill -s 0 tmux", true],
		["pkill -0 --signal TERM tmux", true],
		["pkill -0 -RTMIN+1 tmux", true],
		["pkill -0 -INFO tmux", true],
		['SIGNAL=--signal=TERM; pkill -0 "$SIGNAL" tmux', true],
		["killall -9 tmux", true],
		["killall -s 0 tmux", false],
		["killall -0 -s TERM tmux", true],
		["kill $(pgrep tmux)", true],
		["kill $(pidof tmux)", true],
		['kill -0 "$PID" -TERM $(pgrep tmux)', true],
		['kill -0 "$(pgrep -x tmux)"', false],
		["kill $(pgrep tmux-helper)", false],
	]);
});

await test("follows shell code, process wrappers, and literal arguments dispatched by xargs", async () => {
	await checkCommands([
		["trap 'tmux kill-server' EXIT", true],
		["eval 'tmux kill-server'", true],
		["bash -c -oe errexit 'tmux kill-server'", true],
		["env -iS 'tmux kill-server'", true],
		["env --split-string='-u TMUX tmux' kill-server", true],
		["sudo -nEualice tmux kill-server", true],
		["timeout -s KILL 10 tmux kill-server", true],
		["nice -10 tmux kill-server", true],
		["exec -lax tmux kill-server", true],
		["printf 'kill-server\\n' | xargs -0n 1 /opt/homebrew/bin/tmux", true],
		["printf 'kill-server\\n' | xargs -I{} tmux {}", true],
		["xargs tmux <<< 'kill-server'", true],
		["cat <<'EOF' > args.txt\nkill-server\nEOF\nxargs -a args.txt tmux", true],
		["printf 'kill-server\\n' | xargs tmux -L audit", false],
	]);
});

await test("parser load failure refuses a command whose script cannot be inspected", () => {
	const guard = new URL("../extensions/tmux-guard.ts", import.meta.url).href;
	const refusal = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
		import { registerHooks } from 'node:module';
		registerHooks({ resolve(specifier, context, next) {
			if (specifier === 'unbash') throw new Error('simulated parser load failure');
			return next(specifier, context);
		} });
		const { inspectTriggeredShellAsync } = await import(${JSON.stringify(guard)});
		console.log(await inspectTriggeredShellAsync('node local-script.mjs'));
	`,
		],
		{ encoding: "utf8", timeout: 5_000 },
	);
	assert.match(refusal, /Blocked: bash parser unavailable.*Nothing ran/);
});
