const collapsePathSegments = (parts: readonly string[], absolute: boolean): string[] => {
	const stack: string[] = [];
	for (const part of parts) {
		if (part.length === 0 || part === ".") {
			continue;
		}
		if (part === "..") {
			const prev = stack.at(-1);
			if (prev !== undefined && prev !== "..") {
				stack.pop();
			} else if (!absolute) {
				stack.push("..");
			}
			continue;
		}
		stack.push(part);
	}
	return stack;
};

/** True when `value` uses a Windows drive-letter or UNC root (where `\` is a path separator). */
export const isWindowsPath = (value: string): boolean =>
	/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");

/** Returns the final path segment, treating `\` as a separator only for Windows paths. */
export const pathBasename = (value: string): string => {
	const win = isWindowsPath(value);
	const trimmed = value.replace(win ? /[\\/]+$/ : /\/+$/, "");
	if (trimmed.length === 0 || (win && /^[A-Za-z]:$/.test(trimmed))) {
		return "";
	}
	const sep = win
		? Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
		: trimmed.lastIndexOf("/");
	return sep === -1 ? trimmed : trimmed.slice(sep + 1);
};

/** Normalizes a POSIX-style path without Node builtins. */
const normalizePosixPath = (value: string): string => {
	if (value.length === 0) {
		return ".";
	}
	const absolute = value.startsWith("/");
	const stack = collapsePathSegments(value.split("/"), absolute);
	if (absolute) {
		return `/${stack.join("/")}`;
	}
	return stack.length === 0 ? "." : stack.join("/");
};

type PathRoot = { readonly root: string; readonly rest: string; readonly sep: "/" | "\\" };

const splitPathRoot = (value: string, allowWindows = true): PathRoot | undefined => {
	if (allowWindows) {
		const drive = /^([A-Za-z]:)([\\/].*)$/.exec(value);
		if (drive !== null) {
			const letter = drive[1] ?? "";
			const tail = drive[2] ?? "";
			return { root: `${letter}\\`, rest: tail.slice(1), sep: "\\" };
		}
		if (value.startsWith("\\\\") || value.startsWith("//")) {
			const normalized = value.slice(2).replaceAll("/", "\\");
			const parts = normalized.split("\\");
			const server = parts[0] ?? "";
			const share = parts[1] ?? "";
			if (server.length > 0 && share.length > 0) {
				return { root: `\\\\${server}\\${share}\\`, rest: parts.slice(2).join("\\"), sep: "\\" };
			}
			return { root: "\\\\", rest: normalized, sep: "\\" };
		}
	}
	if (value.startsWith("/")) {
		return { root: "/", rest: value.slice(1), sep: "/" };
	}
	return undefined;
};

/** True when `value` is absolute under POSIX or (when `baseDir` is absent or Windows) drive/UNC semantics. */
export const isAbsolutePath = (value: string, baseDir?: string): boolean =>
	splitPathRoot(value, baseDir === undefined ? true : isWindowsPath(baseDir)) !== undefined;

const formatRootedPath = (root: PathRoot, tail: string): string => {
	const parts = root.sep === "\\" ? tail.split(/[\\/]/) : tail.split("/");
	return `${root.root}${collapsePathSegments(parts, true).join(root.sep)}`;
};

const isWindowsRootRelative = (rawPath: string): boolean =>
	(rawPath.startsWith("/") && !rawPath.startsWith("//")) ||
	(rawPath.startsWith("\\") && !rawPath.startsWith("\\\\"));

const resolveRootedPath = (baseDir: string, rawPath: string): string => {
	const baseIsWin = isWindowsPath(baseDir);
	const baseRoot = splitPathRoot(baseDir, baseIsWin);
	if (baseIsWin && baseRoot !== undefined && isWindowsRootRelative(rawPath)) {
		return formatRootedPath(baseRoot, rawPath.slice(1));
	}
	const targetRoot = splitPathRoot(rawPath, baseIsWin);
	if (targetRoot !== undefined) {
		return formatRootedPath(targetRoot, targetRoot.rest);
	}
	if (baseRoot !== undefined) {
		const joined =
			baseRoot.sep === "\\" ? `${baseRoot.rest}\\${rawPath}` : `${baseRoot.rest}/${rawPath}`;
		return formatRootedPath(baseRoot, joined);
	}
	return normalizePosixPath(`${baseDir}/${rawPath}`);
};

/** Resolves `rawPath` against `baseDir` (and optional `homeDir` for `~` prefixes) without Node builtins. */
export const resolvePathAgainstDir = (
	baseDir: string,
	rawPath: string,
	homeDir?: string,
): string => {
	if (rawPath === "~") {
		return homeDir ?? rawPath;
	}
	const homeIsWin = isWindowsPath(homeDir ?? baseDir);
	if (rawPath.startsWith("~/") || (homeIsWin && rawPath.startsWith("~\\"))) {
		if (homeDir === undefined) {
			return rawPath;
		}
		const rest = rawPath.slice(2).replace(homeIsWin ? /^[\\/]+/ : /^\/+/, "");
		return resolvePathAgainstDir(homeDir, rest, homeDir);
	}
	return resolveRootedPath(baseDir, rawPath);
};

export const ADVICE =
	"Nothing ran. Never kill the default tmux server or all sessions: TMUX_TMPDIR is ignored when TMUX is set or when Bun.spawnSync omits env, which wipes live sessions. Pass an explicit non-default socket (-L <unique-name> or -S <temp-socket-path>), or remove only your disposable session with tmux kill-session -t =<name>.";

const KILL_SERVER_RE = /^kill-ser(?:v(?:e(?:r)?)?)?$/;
const KILL_SESSION_RE = /^kill-ses(?:s(?:i(?:o(?:n)?)?)?)?$/;

const SIMPLE_WRAPPERS = new Set(["command", "builtin", "nohup"]);
const EXEC_VALUE_FLAGS = new Set(["-a"]);
const TMUX_VALUE_FLAG_RE = /[cfLST]/;
const SUDO_VALUE_FLAGS = new Set(
	"-C --close-from -D --chdir -R --chroot -T --command-timeout -U --other-user -c --login-class -g --group -h --host -p --prompt -r --role -t --type -u --user".split(
		" ",
	),
);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const SANDBOX_VALUE_FLAGS = new Set(["-D", "-f", "-p"]);
const XARGS_VALUE_FLAGS = new Set(
	"-I -J -L -n -P -s -d -a -E -R -S --arg-file --delimiter --eof --max-args --max-lines --max-procs --max-chars --process-slot-var".split(
		" ",
	),
);

const INVALID_SOCKET_NAMES = new Set(["", ".", "..", "default"]);

export const SHELL_RUNNERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
export const SCRIPT_RUNNERS: ReadonlySet<string> = new Set([
	"bun",
	"node",
	"deno",
	"tsx",
	"python",
	"python3",
	"ruby",
	"perl",
]);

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
	const isolated = isLiteral(index) && isLiteral(valueIndex) && isIsolatedSocket(flag, value);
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

const flagStep = (arg: string, valueFlags: ReadonlySet<string>): number => {
	if (valueFlags.has(arg)) {
		return 2;
	}
	if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
		for (let i = 1; i < arg.length; i += 1) {
			if (valueFlags.has(`-${arg[i] ?? ""}`)) {
				return i + 1 < arg.length ? 1 : 2;
			}
		}
	}
	return 1;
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
		if (arg.startsWith("-") && arg !== "-") {
			index += flagStep(arg, valueFlags);
			continue;
		}
		if (allowAssignments && /^[A-Za-z_]\w*=/.test(arg)) {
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

const consumeEnvShortCluster = (
	arg: string,
	next: string | undefined,
	chdirs: string[],
	splitStrings: string[],
): number => {
	for (let index = 1; index < arg.length; index += 1) {
		const option = arg[index];
		const rest = arg.slice(index + 1);
		if (option === "C" || option === "S") {
			const value = rest.length > 0 ? rest : next;
			if (value !== undefined) {
				if (option === "C") {
					chdirs.push(value);
				} else {
					splitStrings.push(value);
				}
			}
			return rest.length > 0 ? 1 : 2;
		}
		if (option === "u" || option === "P") {
			return rest.length > 0 ? 1 : 2;
		}
	}
	return 1;
};

const consumeEnvFlag = (
	arg: string,
	next: string | undefined,
	chdirs: string[],
	splitStrings: string[],
): number | undefined => {
	if (arg.startsWith("--")) {
		if (arg === "--chdir") {
			if (next !== undefined) {
				chdirs.push(next);
			}
			return 2;
		}
		if (arg === "--split-string") {
			if (next !== undefined) {
				splitStrings.push(next);
			}
			return 2;
		}
		if (arg.startsWith("--chdir=")) {
			chdirs.push(arg.slice("--chdir=".length));
			return 1;
		}
		if (arg.startsWith("--split-string=")) {
			splitStrings.push(arg.slice("--split-string=".length));
			return 1;
		}
		if (arg === "--unset") {
			return 2;
		}
		return arg.startsWith("--unset=") ? 1 : undefined;
	}
	if (arg.startsWith("-") && arg !== "-") {
		return consumeEnvShortCluster(arg, next, chdirs, splitStrings);
	}
	return undefined;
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

const sudoFlagStep = (arg: string, next: string | undefined, chdirs: string[]): number => {
	if (arg === "--chdir") {
		if (next !== undefined) {
			chdirs.push(next);
		}
		return 2;
	}
	if (arg.startsWith("--chdir=")) {
		chdirs.push(arg.slice("--chdir=".length));
		return 1;
	}
	if (arg.startsWith("-") && !arg.startsWith("--") && arg !== "-") {
		for (let index = 1; index < arg.length; index += 1) {
			const option = arg.charAt(index);
			if (!SUDO_VALUE_FLAGS.has(`-${option}`)) {
				continue;
			}
			const rest = arg.slice(index + 1);
			const value = rest.length > 0 ? rest : next;
			if (option === "D" && value !== undefined) {
				chdirs.push(value);
			}
			return rest.length > 0 ? 1 : 2;
		}
		return 1;
	}
	return flagStep(arg, SUDO_VALUE_FLAGS);
};

const unwrapSudoLayer = (args: readonly string[], chdirs: string[]): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		if (arg.startsWith("-") && arg !== "-") {
			index += sudoFlagStep(arg, args[index + 1], chdirs);
			continue;
		}
		if (/^[A-Za-z_]\w*=/.test(arg)) {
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
	if (head === "exec") {
		return skipFlagsWithValues(rest, EXEC_VALUE_FLAGS);
	}
	if (head === "env") {
		return unwrapEnvLayer(rest, chdirs, splitStrings);
	}
	if (head === "sudo") {
		return unwrapSudoLayer(rest, chdirs);
	}
	if (head === "timeout") {
		return skipFlagsWithValues(rest, TIMEOUT_VALUE_FLAGS).slice(1);
	}
	if (head === "nice") {
		return skipFlagsWithValues(rest, NICE_VALUE_FLAGS);
	}
	if (head === "sandbox-exec") {
		return skipFlagsWithValues(rest, SANDBOX_VALUE_FLAGS);
	}
	return undefined;
};

/** Unwraps command wrappers while preserving `env`/`sudo` chdir and `env -S` split-string options. */
export const unwrapCommandDetail = (argv: readonly string[]): UnwrappedCommand => {
	let current = argv;
	const chdirs: string[] = [];
	const splitStrings: string[] = [];
	while (current.length > 0) {
		const head = pathBasename(current[0] ?? "");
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
const DENO_VALUE_FLAGS = new Set([
	"-c",
	"--config",
	"--import-map",
	"--cert",
	"--location",
	"--ext",
	"-L",
	"--log-level",
]);
const RUNNER_VALUE_FLAG_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
	python: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	python3: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	perl: new Set(["-I"]),
	ruby: new Set(["-I", "-C", "-E", "--encoding"]),
	deno: DENO_VALUE_FLAGS,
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

const denoOperandIndex = (args: readonly string[], start: number): number => {
	let index = start;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-") || arg === "-" || arg === "--") {
			break;
		}
		index += DENO_VALUE_FLAGS.has(arg) ? 2 : 1;
	}
	return index;
};

const runnerStartIndex = (runner: string, args: readonly string[], command: number): number =>
	(runner === "bun" || runner === "deno") && (args[command] === "run" || args[command] === "test")
		? command + 1
		: 0;

const parseDenoEvalArgs = (
	args: readonly string[],
	start: number,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	const index = denoOperandIndex(args, start);
	const code = args[index] === "--" ? args[index + 1] : args[index];
	return code !== undefined && code !== "-"
		? { inlineCodes: [code], scriptPaths: [], mayReadStdin: false }
		: { inlineCodes: [], scriptPaths: [], mayReadStdin: true };
};

const splitRunnerFlag = (arg: string, flags: RunnerFlagSets): [flag: string, attached?: string] => {
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		return eq < 0 ? [arg] : [arg.slice(0, eq), arg.slice(eq + 1)];
	}
	for (let index = 1; index < arg.length; index += 1) {
		const flag = `-${arg.charAt(index)}`;
		// -p can precede -e. Stop at the first option whose value owns the rest.
		if (
			((flag === "-c" || flag === "-e") && flags.inlineFlags.has(flag)) ||
			flags.scriptFlags.has(flag) ||
			flags.valueFlags.has(flag)
		) {
			return index + 1 === arg.length ? [flag] : [flag, arg.slice(index + 1)];
		}
	}
	return [arg];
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
	const command = runner === "deno" ? denoOperandIndex(args, 0) : 0;
	if (runner === "deno" && args[command] === "eval") {
		return parseDenoEvalArgs(args, command + 1);
	}
	const state: RunnerParseState = { inlineCodes: [], extraScripts: [], scriptPaths: [] };
	const flags: RunnerFlagSets = {
		inlineFlags: runnerInlineFlags(runner),
		scriptFlags: scriptFlagsForRunner(runner),
		valueFlags: RUNNER_VALUE_FLAG_MAP[runner] ?? JS_RUNNER_VALUE_FLAGS,
	};
	let afterUnknownFlag = false;
	let hadScriptCandidate = false;
	for (let index = runnerStartIndex(runner, args, command); index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") {
			return finalizeDoubleDash(state, args[index + 1]);
		}
		if (arg === "-") {
			return runnerArgResult(state, true);
		}
		if (!arg.startsWith("-")) {
			if (!afterUnknownFlag) {
				return finishOperand(state, arg, hadScriptCandidate);
			}
			state.scriptPaths.push(arg);
			hadScriptCandidate = SCRIPT_EXT_RE.test(arg);
			afterUnknownFlag = false;
		} else {
			const [flag, attached] = splitRunnerFlag(arg, flags);
			const known = consumeKnownFlag(flag, attached ?? args[index + 1], flags, state);
			if (known && attached === undefined) {
				index += 1;
			}
			afterUnknownFlag = !known && isUnknownFlag(arg);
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
