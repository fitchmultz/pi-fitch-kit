import { flagStep } from "./tmux-guard-command.ts";
import { normalizePosixPath } from "./tmux-guard-paths.ts";

export const ADVICE =
	"Nothing ran. Never kill the default tmux server or all sessions: TMUX_TMPDIR is ignored when TMUX is set or when Bun.spawnSync omits env, which wipes live sessions. Pass an explicit non-default socket (-L <unique-name> or -S <temp-socket-path>), or remove only your disposable session with tmux kill-session -t =<name>.";

const KILL_SERVER_RE = /^kill-ser(?:v(?:e(?:r)?)?)?$/;
const KILL_SESSION_RE = /^kill-ses(?:s(?:i(?:o(?:n)?)?)?)?$/;

const TMUX_VALUE_FLAG_RE = /[cfLST]/;
const INVALID_SOCKET_NAMES = new Set(["", ".", "..", "default"]);

/** True when a socket name or path explicitly targets an isolated, non-default tmux server. */
const isIsolatedSocket = (value: string): boolean => {
	const normalized = normalizePosixPath(value.trim()).replace(/\/+$/, "");
	return (
		!INVALID_SOCKET_NAMES.has(normalized) &&
		!normalized.endsWith("/..") &&
		!normalized.endsWith("/default")
	);
};

const consumeTmuxClientOption = (
	arg: string,
	args: readonly string[],
	index: number,
	isLiteral: (index: number) => boolean,
): { next: number; socket?: { flag: "L" | "S"; isolated: boolean } } => {
	const flagIndex = arg.slice(1).search(TMUX_VALUE_FLAG_RE) + 1;
	if (flagIndex === 0) {
		return { next: index + 1 };
	}
	const flag = arg[flagIndex];
	const inlineValue = arg.slice(flagIndex + 1);
	const attached = inlineValue.length > 0;
	const valueIndex = attached ? index : index + 1;
	const next = valueIndex + 1;
	if (flag !== "L" && flag !== "S") {
		return { next };
	}
	const value = attached ? inlineValue : (args[valueIndex] ?? "");
	const isolated = isLiteral(index) && isLiteral(valueIndex) && isIsolatedSocket(value);
	return { next, socket: { flag, isolated } };
};

/** Parses leading tmux client flags and returns isolation status plus command start index. */
const parseTmuxClientFlags = (
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): { isolated: boolean; cmdIndex: number } => {
	let isolatedName = false;
	let isolatedPath: boolean | undefined;
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-") || arg === "-") {
			break;
		}
		if (arg === "--") {
			index += 1;
			break;
		}
		const { next, socket } = consumeTmuxClientOption(arg, args, index, isLiteral);
		if (socket?.flag === "S") {
			isolatedPath = socket.isolated;
		} else if (socket?.flag === "L") {
			isolatedName = socket.isolated;
		}
		index = next;
	}
	// tmux ignores -L whenever -S is given, regardless of order.
	return { isolated: isolatedPath ?? isolatedName, cmdIndex: index };
};

/** True when a flag cluster contains `-a` before any attached `-t` or `-f` option value. */
const clusterHasKillAllFlag = (flags: string): boolean => {
	for (const ch of flags) {
		if (ch === "t" || ch === "f") {
			return false;
		}
		if (ch === "a") {
			return true;
		}
	}
	return false;
};

/** True when kill-session arguments include `-a` (kill all other sessions on the server). */
const hasKillSessionAllFlag = (args: readonly string[]): boolean => {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined || arg === "--") {
			return false;
		}
		if (arg === "-t" || arg === "-f") {
			index += 1;
			continue;
		}
		if (arg.startsWith("-") && arg.length > 1 && clusterHasKillAllFlag(arg.slice(1))) {
			return true;
		}
	}
	return false;
};

const splitTmuxCommands = (args: readonly string[]): string[][] => {
	const commands: string[][] = [[]];
	for (const arg of args) {
		if (arg.endsWith("\\;")) {
			commands.at(-1)?.push(`${arg.slice(0, -2)};`);
		} else if (arg.endsWith(";")) {
			if (arg.length > 1) {
				commands.at(-1)?.push(arg.slice(0, -1));
			}
			commands.push([]);
		} else {
			commands.at(-1)?.push(arg);
		}
	}
	return commands;
};

/** Detects server-wide kills, including in command chains. Shell callers supply literal-word checks. */
export const inspectTmuxArgs = (
	args: readonly string[],
	isLiteral: (index: number) => boolean = () => true,
): string | undefined => {
	const { isolated, cmdIndex } = parseTmuxClientFlags(args, isLiteral);
	if (isolated) {
		return undefined;
	}
	for (const sub of splitTmuxCommands(args.slice(cmdIndex))) {
		const name = sub[0];
		if (name === undefined) {
			continue;
		}
		if (KILL_SERVER_RE.test(name)) {
			return `Blocked: unisolated tmux ${name}. ${ADVICE}`;
		}
		if (KILL_SESSION_RE.test(name) && hasKillSessionAllFlag(sub.slice(1))) {
			return `Blocked: unisolated tmux ${name} -a (kills all other sessions). ${ADVICE}`;
		}
	}
	return undefined;
};

const collectProcessKillTargets = (
	args: readonly string[],
): { matchFull: boolean; targets: string[] } => {
	let matchFull = false;
	const targets: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		if (arg === "--") {
			targets.push(...args.slice(index + 1));
			break;
		}
		if (arg.startsWith("-")) {
			matchFull = matchFull || arg.includes("f");
			continue;
		}
		targets.push(arg);
	}
	return { matchFull, targets };
};

const PROCESS_KILL_VALUE_FLAGS = new Set(
	"-d -g -G -P -s -t -u -U --delimiter --pgroup --group --parent --session --terminal --euid --uid --user".split(
		" ",
	),
);
const KILLALL_VALUE_FLAGS = new Set(
	"-u -y -o -n -Z --user --younger-than --older-than --ns --context".split(" "),
);

const takesSignalValue = (cmd: string, arg: string): boolean =>
	arg === "--signal" ||
	((cmd === "killall" || cmd === "kill") && arg === "-s") ||
	(cmd === "kill" && arg === "-n");

const isAttachedSignalOption = (cmd: string, arg: string): boolean =>
	arg.startsWith("--signal=") ||
	(cmd === "killall" && arg.startsWith("-s")) ||
	(cmd === "kill" && (arg.startsWith("-s") || arg.startsWith("-n")));

const signalZeroAt = (
	cmd: string,
	args: readonly string[],
	index: number,
	isLiteral: (index: number) => boolean,
): number | null | undefined => {
	const arg = args[index] ?? "";
	if (arg === "-0" || arg === "--signal=0") {
		return index + 1;
	}
	if (takesSignalValue(cmd, arg)) {
		return args[index + 1] === "0" && isLiteral(index + 1) ? index + 2 : null;
	}
	return isAttachedSignalOption(cmd, arg) ? null : undefined;
};

const signalZeroEndIndex = (
	cmd: string,
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): number | undefined => {
	const valueFlags = cmd === "killall" ? KILLALL_VALUE_FLAGS : PROCESS_KILL_VALUE_FLAGS;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined || !isLiteral(index)) {
			return undefined;
		}
		if (!arg.startsWith("-") || arg === "-" || arg === "--") {
			return undefined;
		}
		const zeroEnd = signalZeroAt(cmd, args, index, isLiteral);
		if (zeroEnd === null) {
			return undefined;
		}
		if (zeroEnd !== undefined) {
			return zeroEnd;
		}
		index += flagStep(arg, valueFlags) - 1;
	}
	return undefined;
};

export const isSignalZeroProbe = (
	cmd: string,
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): boolean => {
	const endIndex = signalZeroEndIndex(cmd, args, isLiteral);
	if (endIndex === undefined) {
		return false;
	}
	// Dynamic PID operands are normal for kill. Still check for explicit signal overrides.
	for (let index = endIndex; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (cmd !== "kill" && !isLiteral(index)) {
			return false;
		}
		if (arg === "--") {
			break;
		}
		if (isSignalOverride(cmd, arg)) {
			return false;
		}
	}
	return true;
};

// POSIX/BSD/Linux signal names; numeric and SIG-prefixed selectors set a signal too.
const SIGNAL_NAMES = new Set(
	"HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM STKFLT CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH IO PWR SYS INFO".split(
		" ",
	),
);

const isSignalSelector = (value: string): boolean => {
	const name = value.toUpperCase().replace(/^SIG/, "");
	return /^\d+$/.test(name) || SIGNAL_NAMES.has(name) || /^RT(?:MIN|MAX)(?:[+-]\d+)?$/.test(name);
};

const isSignalOverride = (cmd: string, arg: string): boolean => {
	if (arg === "--signal" || arg.startsWith("--signal=")) {
		return true;
	}
	if (cmd === "killall" && arg.startsWith("-s")) {
		return true;
	}
	if (cmd === "kill" && (arg.startsWith("-s") || arg.startsWith("-n"))) {
		return true;
	}
	return arg.startsWith("-") && !arg.startsWith("--") && isSignalSelector(arg.slice(1));
};

const isTmuxTarget = (target: string, matchFull: boolean): boolean => {
	const trimmed = target.trim();
	const bareTmux = /(?:^|\/|\\b|\^)tmux(?:\$|\\b)?$/i.test(trimmed);
	const genericFull = matchFull && /^[\s^]*tmux(?:$|[\s:;,!?)]|\\b)/i.test(trimmed);
	return bareTmux || genericFull;
};

/** Blocks `pkill` or `killall` invocations that would terminate the live tmux server. */
export const inspectProcessKill = (
	cmd: string,
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): string | undefined => {
	if (isSignalZeroProbe(cmd, args, isLiteral)) {
		return undefined;
	}
	const { matchFull, targets } = collectProcessKillTargets(args);
	for (const target of targets) {
		if (isTmuxTarget(target, matchFull)) {
			return `Blocked: ${cmd} targeting tmux server (${target}). ${ADVICE}`;
		}
	}
	return undefined;
};

/** Blocks `kill` command substitutions that resolve tmux server PIDs through `pgrep` or `pidof`. */
export const inspectProcessLookup = (cmd: string, args: readonly string[]): string | undefined => {
	const { matchFull, targets } = collectProcessKillTargets(args);
	for (const target of targets) {
		if (isTmuxTarget(target, matchFull)) {
			return `Blocked: kill via ${cmd} targeting tmux server (${target}). ${ADVICE}`;
		}
	}
	return undefined;
};
