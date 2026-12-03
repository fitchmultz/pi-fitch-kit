import { basename } from "node:path";

export const ADVICE =
	"Nothing ran. Never kill the default tmux server or all sessions: TMUX_TMPDIR is ignored when TMUX is set or when Bun.spawnSync omits env, which wipes live sessions. Pass an explicit non-default socket (-L <unique-name> or -S <temp-socket-path>), or remove only your disposable session with tmux kill-session -t =<name>.";

const KILL_SERVER_RE = /^kill-ser(?:v(?:e(?:r)?)?)?$/;
const KILL_SESSION_RE = /^kill-ses(?:s(?:i(?:o(?:n)?)?)?)?$/;

const SIMPLE_WRAPPERS = new Set(["command", "exec", "builtin", "nohup"]);
const TMUX_VALUE_FLAG_RE = /[cfLST]/;
const SUDO_VALUE_FLAGS = new Set("-C -D -R -T -U -c -g -h -p -r -t -u".split(" "));
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const ENV_VALUE_FLAGS = new Set(["-C", "-P", "-S", "-u"]);
const SANDBOX_VALUE_FLAGS = new Set(["-D", "-f", "-p"]);

/** Matches subprocess/shell calls in JS/TS/Python/Ruby/Perl source. */
const SCRIPT_SPAWN_RE =
	/(?:\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|run|Popen|check_call|check_output|call|system|popen)\s*\(([^()]*)\)|\$`([^`]*)`)/g;
const SHELL_STRING_FNS = new Set(["exec", "execSync", "system", "popen"]);

/** Strips trailing slashes and `/.` segments before comparing socket paths. */
const trimSocketSuffix = (raw: string): string => {
	let current = raw.trim();
	while (current.length > 1) {
		if (current.endsWith("/")) {
			current = current.slice(0, -1);
		} else if (current.endsWith("/.")) {
			current = current.slice(0, -2);
		} else {
			break;
		}
	}
	return current;
};

/** True when a socket name or path explicitly targets an isolated, non-default tmux server. */
export const isIsolatedSocket = (flag: "L" | "S", value: string): boolean => {
	const trimmed = flag === "S" ? trimSocketSuffix(value) : value.trim();
	if (trimmed.length === 0 || trimmed === "default") {
		return false;
	}
	return flag === "L" || !trimmed.endsWith("/default");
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

/** Matches inline `--chdir=<dir>` or attached `-C<dir>` wrapper flags. */
const extractInlineChdir = (arg: string, chdirFlags: ReadonlySet<string>): string | undefined => {
	const eq = arg.indexOf("=");
	if (eq > 0 && chdirFlags.has(arg.slice(0, eq))) {
		return arg.slice(eq + 1);
	}
	if (arg.startsWith("-C") && arg.length > 2 && chdirFlags.has("-C")) {
		return arg.slice(2);
	}
	return undefined;
};

const isStandaloneWrapperOption = (arg: string, allowAssignments: boolean): boolean =>
	(arg.startsWith("-") && arg !== "-") || (allowAssignments && /^[A-Za-z_]\w*=/.test(arg));

const stepWrapperOption = (
	args: readonly string[],
	index: number,
	valueFlags: ReadonlySet<string>,
	allowAssignments: boolean,
	chdirFlags: ReadonlySet<string> | undefined,
): { advance: number; chdir?: string | undefined } => {
	const arg = args[index] ?? "";
	if (valueFlags.has(arg)) {
		const chdir = chdirFlags !== undefined && chdirFlags.has(arg) ? args[index + 1] : undefined;
		return chdir === undefined ? { advance: 2 } : { advance: 2, chdir };
	}
	const inlineChdir = chdirFlags === undefined ? undefined : extractInlineChdir(arg, chdirFlags);
	if (inlineChdir !== undefined) {
		return { advance: 1, chdir: inlineChdir };
	}
	return isStandaloneWrapperOption(arg, allowAssignments) ? { advance: 1 } : { advance: 0 };
};

/** Skips flags before a wrapped command, recording `-C` / `--chdir` when `chdirFlags` is supplied. */
const skipFlagsWithChdir = (
	args: readonly string[],
	valueFlags: ReadonlySet<string>,
	allowAssignments = false,
	chdirFlags?: ReadonlySet<string>,
): { rest: readonly string[]; chdir: string | undefined } => {
	let index = 0;
	let chdir: string | undefined;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || arg === "--") {
			return { rest: args.slice(arg === "--" ? index + 1 : index), chdir };
		}
		const step = stepWrapperOption(args, index, valueFlags, allowAssignments, chdirFlags);
		if (step.advance === 0) {
			break;
		}
		if (step.chdir !== undefined) {
			chdir = step.chdir;
		}
		index += step.advance;
	}
	return { rest: args.slice(index), chdir };
};

const ENV_CHDIR_FLAGS = new Set(["-C", "--chdir"]);
const SUDO_CHDIR_FLAGS = new Set(["-D", "--chdir"]);

const unwrapOneLayer = (
	head: string,
	rest: readonly string[],
): { rest: readonly string[]; chdir: string | undefined } | undefined => {
	if (SIMPLE_WRAPPERS.has(head)) {
		return skipFlagsWithChdir(rest, new Set());
	}
	if (head === "env") {
		return skipFlagsWithChdir(rest, ENV_VALUE_FLAGS, true, ENV_CHDIR_FLAGS);
	}
	if (head === "sudo") {
		return skipFlagsWithChdir(rest, SUDO_VALUE_FLAGS, true, SUDO_CHDIR_FLAGS);
	}
	if (head === "timeout") {
		return { rest: skipFlagsWithChdir(rest, TIMEOUT_VALUE_FLAGS).rest.slice(1), chdir: undefined };
	}
	if (head === "nice") {
		return skipFlagsWithChdir(rest, new Set(["-n"]));
	}
	if (head === "sandbox-exec") {
		return skipFlagsWithChdir(rest, SANDBOX_VALUE_FLAGS);
	}
	return undefined;
};

/** Strips transparent command wrappers and collects any directory changes (`env -C`, `sudo -D`). */
export const unwrapCommandWithChdir = (
	argv: readonly string[],
): { argv: readonly string[]; chdirs: readonly string[] } => {
	let current = argv;
	const chdirs: string[] = [];
	while (current.length > 0) {
		const head = basename(current[0] ?? "");
		const next = unwrapOneLayer(head, current.slice(1));
		if (next === undefined) {
			return { argv: current, chdirs };
		}
		if (next.chdir !== undefined && next.chdir.length > 0) {
			chdirs.push(next.chdir);
		}
		current = next.rest;
	}
	return { argv: current, chdirs };
};

/** Strips transparent command wrappers like `env`, `exec`, `command`, `timeout`, `nice`, `sudo`. */
export const unwrapCommand = (argv: readonly string[]): readonly string[] =>
	unwrapCommandWithChdir(argv).argv;

/** Decodes common JS/Python string literal escape sequences for shell parsing. */
const STRING_ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };

const decodeStringEscapes = (raw: string): string =>
	raw.replace(/\\([nrt'"\\])/g, (_, ch: string) => STRING_ESCAPES[ch] ?? ch);

/** Extracts quoted string literals (with escapes decoded) and bare identifier tokens. */
const parseCallTokens = (rawArgs: string): { strings: string[]; argv: string[] } => {
	const strings: string[] = [];
	const argv: string[] = [];
	const tokenRe = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`|([^\s,[\]{}()]+)/g;
	for (const match of rawArgs.matchAll(tokenRe)) {
		const rawQuoted = match[1] ?? match[2] ?? match[3];
		if (rawQuoted !== undefined) {
			const decoded = decodeStringEscapes(rawQuoted);
			strings.push(decoded);
			argv.push(decoded.trim());
		} else if (match[4] !== undefined) {
			argv.push(match[4]);
		}
	}
	return { strings, argv };
};

const inspectArgvTokens = (tokens: readonly string[], label: string): string | undefined => {
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined || basename(token.replace(/^\\+/, "")) !== "tmux") {
			continue;
		}
		const hit = inspectTmuxArgs(tokens.slice(index + 1));
		if (hit !== undefined) {
			return hit.replace("Blocked: ", `Blocked in ${label}: `);
		}
	}
	return undefined;
};

const inspectSpawnMatch = async (
	match: RegExpExecArray,
	label: string,
	inspectShell: (cmd: string) => Promise<string | undefined>,
): Promise<string | undefined> => {
	const templateShell = match[3];
	if (templateShell !== undefined) {
		const hit = await inspectShell(decodeStringEscapes(templateShell));
		return hit?.replace("Blocked: ", `Blocked in ${label}: `);
	}
	const { strings, argv } = parseCallTokens(match[2] ?? "");
	const isShellCall = match[1] !== undefined && SHELL_STRING_FNS.has(match[1]);
	for (const candidate of strings) {
		if (!isShellCall && !/\s/.test(candidate)) {
			continue;
		}
		const hit = await inspectShell(candidate);
		if (hit !== undefined) {
			return hit.replace("Blocked: ", `Blocked in ${label}: `);
		}
	}
	return inspectArgvTokens(argv, label);
};

/**
 * Inspects JS/TS/Python/Ruby/Perl source for subprocess calls killing an unisolated tmux server.
 * Shell-string calls (`execSync('...')`, `` $`...` ``, or strings containing spaces) are parsed
 * with `inspectShell` (`sh-syntax`), while argv-array calls share `inspectTmuxArgs`.
 */
export const inspectScriptSourceWithShell = async (
	source: string,
	label: string,
	inspectShell: (cmd: string) => Promise<string | undefined>,
): Promise<string | undefined> => {
	if (!source.includes("tmux") || (!source.includes("kill-ser") && !source.includes("kill-ses"))) {
		return undefined;
	}
	for (const match of source.matchAll(SCRIPT_SPAWN_RE)) {
		const hit = await inspectSpawnMatch(match, label, inspectShell);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

const formatEchoCall = (args: readonly string[]): string => {
	let index = 0;
	while (index < args.length && /^-[neE]+$/.test(args[index] ?? "")) {
		index += 1;
	}
	return decodeStringEscapes(args.slice(index).join(" "));
};

const formatPrintfCall = (args: readonly string[]): string => {
	const start = args[0] === "--" ? 1 : 0;
	const fmt = args[start];
	if (fmt === undefined) {
		return "";
	}
	const params = args.slice(start + 1);
	const decodedFmt = decodeStringEscapes(fmt);
	if (!/%[sb%]/.test(decodedFmt)) {
		return decodedFmt;
	}
	const chunks: string[] = [];
	let consumed = 0;
	for (let pass = 0; pass <= params.length; pass += 1) {
		let usedInPass = 0;
		chunks.push(
			decodedFmt.replace(/%([sb%])/g, (_, spec: string) => {
				if (spec === "%") {
					return "%";
				}
				const value = params[consumed + usedInPass] ?? "";
				usedInPass += 1;
				return spec === "b" ? decodeStringEscapes(value) : value;
			}),
		);
		consumed += usedInPass;
		if (usedInPass === 0 || consumed >= params.length) {
			break;
		}
	}
	return chunks.join("");
};

/** Evaluates `printf` format/arguments and `echo` flags into the text written to a redirect or pipe. */
export const formatShellOutputCall = (head: string, args: readonly string[]): string => {
	return head === "echo" ? formatEchoCall(args) : formatPrintfCall(args);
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
const scriptFlagsForRunner = (runner: string): ReadonlySet<string> =>
	RUNNER_SCRIPT_FLAG_MAP[runner] ??
	(RUNNER_VALUE_FLAG_MAP[runner] === undefined ? JS_RUNNER_SCRIPT_FLAGS : EMPTY_FLAGS);
const RUNNER_VALUE_FLAG_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
	python: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	python3: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	perl: new Set(["-I"]),
	ruby: new Set(["-I", "-C", "-E", "--encoding"]),
	deno: new Set(["-c", "--config", "--import-map", "--env-file", "--cert", "--location"]),
};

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

const collectInlineFlagValue = (arg: string, flags: RunnerFlagSets, state: RunnerParseState) => {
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

const finishOperand = (state: RunnerParseState, arg: string, hadScriptCandidate: boolean) => {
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
