import { basename, posix } from "node:path";

export const ADVICE =
	"Nothing ran. Never kill the default tmux server or all sessions: TMUX_TMPDIR is ignored when TMUX is set or when Bun.spawnSync omits env, which wipes live sessions. Pass an explicit non-default socket (-L <unique-name> or -S <temp-socket-path>), or remove only your disposable session with tmux kill-session -t =<name>.";

const KILL_SERVER_RE = /^kill-ser(?:v(?:e(?:r)?)?)?$/;
const KILL_SESSION_RE = /^kill-ses(?:s(?:i(?:o(?:n)?)?)?)?$/;

const SIMPLE_WRAPPERS = new Set(["command", "exec", "builtin", "nohup"]);
const TMUX_VALUE_FLAG_RE = /[cfLST]/;
const SUDO_VALUE_FLAGS = new Set("-C -D -R -T -U -c -g -h -p -r -t -u".split(" "));
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const ENV_OTHER_VALUE_FLAGS = new Set(["-P", "-u", "--unset"]);
const SANDBOX_VALUE_FLAGS = new Set(["-D", "-f", "-p"]);
const XARGS_VALUE_FLAGS = new Set(
	"-I -J -L -n -P -s -d -a -E -R -S --arg-file --delimiter --eof --max-args --max-lines --max-procs --max-chars --process-slot-var".split(
		" ",
	),
);

const INVALID_SOCKET_NAMES = new Set(["", ".", "..", "default"]);

export interface UnwrappedCommand {
	readonly argv: readonly string[];
	readonly chdirs: readonly string[];
	readonly splitStrings: readonly string[];
}

export interface XargsParsed {
	readonly targetArgv: readonly string[];
	readonly argFile: string | undefined;
	readonly replaceStr: string | undefined;
}

/** True when a socket name or path explicitly targets an isolated, non-default tmux server. */
export const isIsolatedSocket = (_flag: "L" | "S", value: string): boolean => {
	const normalized = posix.normalize(value.trim()).replace(/\/+$/, "");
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
	const isolated = isLiteral(index) && isLiteral(valueIndex) && isIsolatedSocket(flag, value);
	return { next, socket: { flag, isolated } };
};

/** Parses leading tmux client flags and returns isolation status plus command start index. */
const parseTmuxClientFlags = (
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): { isolated: boolean; cmdIndex: number } => {
	const socketIsolation: { L: boolean; S?: boolean } = { L: false };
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
		if (socket !== undefined) {
			socketIsolation[socket.flag] = socket.isolated;
		}
		index = next;
	}
	// tmux takes the last value for each option; any -S overrides -L.
	return { isolated: socketIsolation.S ?? socketIsolation.L, cmdIndex: index };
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

const signalZeroOptionLength = (
	cmd: string,
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): number | undefined => {
	const [first, second] = args;
	if (!isLiteral(0)) {
		return undefined;
	}
	if (first === "-0" || first === "--signal=0") {
		return 1;
	}
	// Linux pkill uses -s to select a session, not a signal.
	const takesSignal = first === "--signal" || (cmd === "killall" && first === "-s");
	return takesSignal && second === "0" && isLiteral(1) ? 2 : undefined;
};

const isSignalZeroProbe = (
	cmd: string,
	args: readonly string[],
	isLiteral: (index: number) => boolean,
): boolean => {
	const optionLength = signalZeroOptionLength(cmd, args, isLiteral);
	if (optionLength === undefined) {
		return false;
	}
	// A later option can override signal zero, including one supplied by a shell expansion.
	for (let index = optionLength; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (!isLiteral(index)) {
			return false;
		}
		if (arg === "--") {
			break;
		}
		if (arg.startsWith("-")) {
			return false;
		}
	}
	return true;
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
		const trimmed = target.trim();
		const bareTmux = /(?:^|\/|\\b|\^)tmux(?:\$|\\b)?$/i.test(trimmed);
		const genericFull = matchFull && /^[\s^]*tmux(?:\s|$)/i.test(trimmed);
		if (bareTmux || genericFull) {
			return `Blocked: ${cmd} targeting tmux server (${target}). ${ADVICE}`;
		}
	}
	return undefined;
};

/** Skips flags before a wrapped command, consuming option values for flags in `valueFlags`. */
const skipFlagsWithValues = (
	args: readonly string[],
	valueFlags: ReadonlySet<string>,
	allowAssignments = false,
): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		if (valueFlags.has(arg)) {
			index += 2;
			continue;
		}
		if ((arg.startsWith("-") && arg !== "-") || (allowAssignments && /^[A-Za-z_]\w*=/.test(arg))) {
			index += 1;
			continue;
		}
		break;
	}
	return args.slice(index);
};

const parseInlineOptionValue = (
	arg: string,
	shortPrefix: string,
	longPrefix: string,
): string | undefined => {
	if (arg.startsWith(shortPrefix) && arg.length > shortPrefix.length) {
		return arg.slice(shortPrefix.length);
	}
	if (arg.startsWith(longPrefix)) {
		return arg.slice(longPrefix.length);
	}
	return undefined;
};

const consumeEnvFlag = (
	arg: string,
	next: string | undefined,
	chdirs: string[],
	splitStrings: string[],
): number | undefined => {
	if (arg === "-C" || arg === "--chdir") {
		if (next !== undefined) {
			chdirs.push(next);
		}
		return 2;
	}
	if (arg === "-S" || arg === "--split-string") {
		if (next !== undefined) {
			splitStrings.push(next);
		}
		return 2;
	}
	const inlineChdir = parseInlineOptionValue(arg, "-C", "--chdir=");
	if (inlineChdir !== undefined) {
		chdirs.push(inlineChdir);
		return 1;
	}
	const inlineSplit = parseInlineOptionValue(arg, "-S", "--split-string=");
	if (inlineSplit !== undefined) {
		splitStrings.push(inlineSplit);
		return 1;
	}
	return ENV_OTHER_VALUE_FLAGS.has(arg) ? 2 : undefined;
};

const unwrapEnvLayer = (
	args: readonly string[],
	chdirs: string[],
	splitStrings: string[],
): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		const consumed = consumeEnvFlag(arg, args[index + 1], chdirs, splitStrings);
		if (consumed !== undefined) {
			index += consumed;
			continue;
		}
		if ((arg.startsWith("-") && arg !== "-") || /^[A-Za-z_]\w*=/.test(arg)) {
			index += 1;
			continue;
		}
		break;
	}
	return args.slice(index);
};

const unwrapOneLayer = (
	head: string,
	rest: readonly string[],
	chdirs: string[],
	splitStrings: string[],
): readonly string[] | undefined => {
	if (SIMPLE_WRAPPERS.has(head)) {
		return skipFlagsWithValues(rest, new Set());
	}
	if (head === "env") {
		return unwrapEnvLayer(rest, chdirs, splitStrings);
	}
	if (head === "sudo") {
		return skipFlagsWithValues(rest, SUDO_VALUE_FLAGS, true);
	}
	if (head === "timeout") {
		return skipFlagsWithValues(rest, TIMEOUT_VALUE_FLAGS).slice(1);
	}
	if (head === "nice") {
		return skipFlagsWithValues(rest, new Set(["-n"]));
	}
	if (head === "sandbox-exec") {
		return skipFlagsWithValues(rest, SANDBOX_VALUE_FLAGS);
	}
	return undefined;
};

/** Unwraps command wrappers while preserving `env -C`/`--chdir` and `env -S`/`--split-string`. */
export const unwrapCommandDetail = (argv: readonly string[]): UnwrappedCommand => {
	let current = argv;
	const chdirs: string[] = [];
	const splitStrings: string[] = [];
	while (current.length > 0) {
		const head = basename(current[0] ?? "");
		const next = unwrapOneLayer(head, current.slice(1), chdirs, splitStrings);
		if (next === undefined) {
			return { argv: current, chdirs, splitStrings };
		}
		current = next;
	}
	return { argv: current, chdirs, splitStrings };
};

/** Strips transparent command wrappers like `env`, `exec`, `command`, `timeout`, `nice`, `sudo`. */
export const unwrapCommand = (argv: readonly string[]): readonly string[] =>
	unwrapCommandDetail(argv).argv;

type XargsFlagStep = {
	readonly step: number;
	readonly argFile?: string;
	readonly replaceStr?: string;
};

const parseXargsReplaceFlag = (
	arg: string,
	next: string | undefined,
): XargsFlagStep | undefined => {
	if (arg === "-I") {
		return { step: 2, replaceStr: next ?? "{}" };
	}
	if (arg === "-i" || arg === "--replace") {
		return { step: 1, replaceStr: "{}" };
	}
	const inlineUpper = parseInlineOptionValue(arg, "-I", "--replace=");
	if (inlineUpper !== undefined) {
		return { step: 1, replaceStr: inlineUpper.length > 0 ? inlineUpper : "{}" };
	}
	if (arg.startsWith("-i") && arg.length > 2) {
		return { step: 1, replaceStr: arg.slice(2) };
	}
	return undefined;
};

const consumeXargsFlag = (arg: string, next: string | undefined): XargsFlagStep => {
	if (arg === "-a" || arg === "--arg-file") {
		return { step: 2, ...(next === undefined ? {} : { argFile: next }) };
	}
	const inlineArgFile = parseInlineOptionValue(arg, "-a", "--arg-file=");
	if (inlineArgFile !== undefined) {
		return { step: 1, argFile: inlineArgFile };
	}
	const replaceStep = parseXargsReplaceFlag(arg, next);
	if (replaceStep !== undefined) {
		return replaceStep;
	}
	if (/^-[0prt]+[IJLnPsdaERS]$/.test(arg)) {
		const tail = `-${arg.at(-1) ?? ""}`;
		return consumeXargsFlag(tail, next);
	}
	return { step: XARGS_VALUE_FLAGS.has(arg) ? 2 : 1 };
};

/** Parses `xargs` options and returns the target utility argv plus optional `-a` file and `-I` placeholder. */
export const parseXargsArgs = (args: readonly string[]): XargsParsed => {
	let argFile: string | undefined;
	let replaceStr: string | undefined;
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return { targetArgv: args.slice(index + 1), argFile, replaceStr };
		}
		if (!arg.startsWith("-") || arg === "-") {
			return { targetArgv: args.slice(index), argFile, replaceStr };
		}
		const parsed = consumeXargsFlag(arg, args[index + 1]);
		if (parsed.argFile !== undefined) {
			argFile = parsed.argFile;
		}
		if (parsed.replaceStr !== undefined) {
			replaceStr = parsed.replaceStr;
		}
		index += parsed.step;
	}
	return { targetArgv: [], argFile, replaceStr };
};

const runnerInlineFlags = (runner: string): Set<string> =>
	new Set(runner.startsWith("python") ? ["-c"] : ["-e", "--eval", "-p", "--print"]);

const runnerStartIndex = (runner: string, args: readonly string[]): number =>
	(runner === "bun" || runner === "deno") && (args[0] === "run" || args[0] === "test") ? 1 : 0;

const JS_RUNNER_SCRIPT_FLAGS = new Set(
	"-r --require --import --loader --experimental-loader --preload --test-reporter".split(" "),
);
const JS_RUNNER_VALUE_FLAGS = new Set(
	"--input-type --conditions -C --env-file --env-file-if-exists --config --tsconfig --icu-data-dir --disable-warning --inspect-port --openssl-config --redirect-warnings --test-reporter-destination --title --max-old-space-size".split(
		" ",
	),
);
const EMPTY_FLAGS = new Set<string>();
const RUNNER_SCRIPT_FLAG_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
	ruby: new Set(["-r"]),
};
const RUNNER_VALUE_FLAG_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
	python: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	python3: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	perl: new Set(["-I"]),
	ruby: new Set(["-I", "-C", "-E", "--encoding"]),
	deno: new Set(["-c", "--config", "--import-map", "--env-file", "--cert", "--location"]),
};
const scriptFlagsForRunner = (runner: string): ReadonlySet<string> =>
	RUNNER_SCRIPT_FLAG_MAP[runner] ??
	(RUNNER_VALUE_FLAG_MAP[runner] === undefined ? JS_RUNNER_SCRIPT_FLAGS : EMPTY_FLAGS);

interface RunnerParseState {
	inlineCodes: string[];
	extraScripts: string[];
	scriptPaths: string[];
}

interface RunnerFlagSets {
	inlineFlags: ReadonlySet<string>;
	scriptFlags: ReadonlySet<string>;
	valueFlags: ReadonlySet<string>;
}

const runnerArgResult = (
	state: RunnerParseState,
	mayReadStdin: boolean,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => ({
	inlineCodes: state.inlineCodes,
	scriptPaths: [...state.extraScripts, ...state.scriptPaths],
	mayReadStdin: state.inlineCodes.length === 0 && mayReadStdin,
});

const isUnknownFlag = (arg: string): boolean => arg !== "-" && !arg.includes("=");
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb|pl)$/i;

const finalizeDoubleDash = (
	state: RunnerParseState,
	next: string | undefined,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	if (next !== undefined && next !== "-") {
		state.scriptPaths.push(next);
		return runnerArgResult(state, false);
	}
	return runnerArgResult(state, true);
};

const consumeKnownFlag = (
	arg: string,
	next: string | undefined,
	flags: RunnerFlagSets,
	state: RunnerParseState,
): boolean => {
	if (flags.inlineFlags.has(arg)) {
		state.inlineCodes.push(next ?? "");
		return true;
	}
	if (flags.scriptFlags.has(arg)) {
		if (next !== undefined) {
			state.extraScripts.push(next);
		}
		return true;
	}
	return flags.valueFlags.has(arg);
};

const collectInlineFlagValue = (
	arg: string,
	flags: RunnerFlagSets,
	state: RunnerParseState,
): void => {
	const eq = arg.indexOf("=");
	if (eq <= 0) {
		return;
	}
	const flag = arg.slice(0, eq);
	const value = arg.slice(eq + 1);
	if (flags.scriptFlags.has(flag)) {
		state.extraScripts.push(value);
	} else if (flags.inlineFlags.has(flag)) {
		state.inlineCodes.push(value);
	}
};

const finishOperand = (
	state: RunnerParseState,
	arg: string,
	hadScriptCandidate: boolean,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	if (!hadScriptCandidate || SCRIPT_EXT_RE.test(arg)) {
		state.scriptPaths.push(arg);
	}
	return runnerArgResult(state, false);
};

/** Extracts inline script code (`-e`, `--eval`, `-c`), candidate local script paths, and stdin mode from runner args. */
export const parseRunnerArgs = (
	runner: string,
	args: readonly string[],
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	const state: RunnerParseState = { inlineCodes: [], extraScripts: [], scriptPaths: [] };
	const flags: RunnerFlagSets = {
		inlineFlags: runnerInlineFlags(runner),
		scriptFlags: scriptFlagsForRunner(runner),
		valueFlags: RUNNER_VALUE_FLAG_MAP[runner] ?? JS_RUNNER_VALUE_FLAGS,
	};
	let afterUnknownFlag = false;
	let hadScriptCandidate = false;
	for (let index = runnerStartIndex(runner, args); index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") {
			return finalizeDoubleDash(state, args[index + 1]);
		}
		if (arg === "-") {
			return runnerArgResult(state, true);
		}
		if (consumeKnownFlag(arg, args[index + 1], flags, state)) {
			index += 1;
			afterUnknownFlag = false;
		} else if (!arg.startsWith("-")) {
			if (!afterUnknownFlag) {
				return finishOperand(state, arg, hadScriptCandidate);
			}
			state.scriptPaths.push(arg);
			hadScriptCandidate = SCRIPT_EXT_RE.test(arg);
			afterUnknownFlag = false;
		} else {
			collectInlineFlagValue(arg, flags, state);
			afterUnknownFlag = isUnknownFlag(arg);
		}
	}
	return runnerArgResult(state, state.scriptPaths.length === 0);
};

const isShortFlagWith = (arg: string, letter: string): boolean =>
	arg.startsWith("-") && !arg.startsWith("--") && arg.includes(letter);

const SHELL_VALUE_FLAGS = new Set(["--rcfile", "--init-file"]);

const hasShellOptionArg = (arg: string): boolean =>
	SHELL_VALUE_FLAGS.has(arg) ||
	((arg.startsWith("-") || arg.startsWith("+")) &&
		!arg.startsWith("--") &&
		(arg.endsWith("o") || arg.endsWith("O")));

const isShellFlag = (arg: string): boolean => arg.startsWith("-") || arg.startsWith("+");

const resolveShellOperand = (
	arg: string | undefined,
	forceStdin: boolean,
): { inline: undefined; scriptPath: string | undefined } => ({
	inline: undefined,
	scriptPath: !forceStdin && arg !== "-" ? arg : undefined,
});

/** Extracts `-c` inline command or positional script file from shell runner arguments. */
export const parseShellRunnerArgs = (
	args: readonly string[],
): { inline: string | undefined; scriptPath: string | undefined } => {
	let forceStdin = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") {
			return resolveShellOperand(args[index + 1], forceStdin);
		}
		if (isShortFlagWith(arg, "c")) {
			return { inline: args[index + 1], scriptPath: undefined };
		}
		if (isShortFlagWith(arg, "s")) {
			forceStdin = true;
		} else if (hasShellOptionArg(arg)) {
			index += 1;
		} else if (!isShellFlag(arg)) {
			return resolveShellOperand(arg, forceStdin);
		}
	}
	return { inline: undefined, scriptPath: undefined };
};

/** Extracts output paths and append mode (`-a` / `--append`) from `tee` arguments. */
export const parseTeeArgs = (args: readonly string[]): { targets: string[]; append: boolean } => {
	const targets: string[] = [];
	let append = false;
	let afterDoubleDash = false;
	for (const arg of args) {
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-")) {
			if (arg === "--append" || isShortFlagWith(arg, "a")) {
				append = true;
			}
			continue;
		}
		targets.push(arg);
	}
	return { targets, append };
};
