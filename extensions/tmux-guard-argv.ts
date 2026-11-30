import { basename } from "node:path";

export const ADVICE =
	"Nothing ran. Never kill the default tmux server or all sessions: TMUX_TMPDIR is ignored when TMUX is set or when Bun.spawnSync omits env, which wipes live sessions. Pass an explicit non-default socket (-L <unique-name> or -S <temp-socket-path>), or remove only your disposable session with tmux kill-session -t =<name>.";

const KILL_SERVER_RE = /^kill-ser(?:v(?:e(?:r)?)?)?$/;
const KILL_SESSION_RE = /^kill-ses(?:s(?:i(?:o(?:n)?)?)?)?$/;

const SIMPLE_WRAPPERS = new Set(["command", "exec", "builtin", "nohup"]);
const TMUX_VALUE_FLAGS = new Set(["c", "f", "L", "S", "T"]);
const SUDO_VALUE_FLAGS = new Set([
	"-C",
	"-D",
	"-R",
	"-T",
	"-U",
	"-c",
	"-g",
	"-h",
	"-p",
	"-r",
	"-t",
	"-u",
]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const ENV_VALUE_FLAGS = new Set(["-C", "-P", "-S", "-u"]);
const SANDBOX_VALUE_FLAGS = new Set(["-D", "-f", "-p"]);

/** Matches subprocess/shell calls in JS/TS/Python/Ruby/Perl source for token-based tmux inspection. */
const SCRIPT_SPAWN_RE =
	/(?:\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|run|Popen|check_call|check_output|call|system|popen)\s*\(([^()]*)\)|\$`([^`]*)`)/g;

/** True when a socket name or path explicitly targets an isolated, non-default tmux server. */
export const isIsolatedSocket = (flag: "L" | "S", value: string): boolean => {
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed === "default") {
		return false;
	}
	return flag === "L" || !trimmed.endsWith("/default");
};

const consumeTmuxFlagCluster = (
	cluster: string,
	nextArg: string | undefined,
): { isolated: boolean; advance: number } => {
	for (let pos = 0; pos < cluster.length; pos += 1) {
		const ch = cluster[pos];
		if (ch === undefined || !TMUX_VALUE_FLAGS.has(ch)) {
			continue;
		}
		const inlineValue = cluster.slice(pos + 1);
		const value = inlineValue.length > 0 ? inlineValue : (nextArg ?? "");
		const isolated = (ch === "L" || ch === "S") && isIsolatedSocket(ch, value);
		return { isolated, advance: inlineValue.length > 0 ? 1 : 2 };
	}
	return { isolated: false, advance: 1 };
};

/** Parses leading tmux client flags and returns isolation status plus command start index. */
const parseTmuxClientFlags = (args: readonly string[]): { isolated: boolean; cmdIndex: number } => {
	let isolated = false;
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-") || arg === "-") {
			break;
		}
		if (arg === "--") {
			return { isolated, cmdIndex: index + 1 };
		}
		const consumed = consumeTmuxFlagCluster(arg.slice(1), args[index + 1]);
		isolated = isolated || consumed.isolated;
		index += consumed.advance;
	}
	return { isolated, cmdIndex: index };
};

/** True when kill-session arguments include `-a` (kill all other sessions on the server). */
const hasKillSessionAllFlag = (args: readonly string[]): boolean => {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined || arg === "--") {
			return false;
		}
		if (arg === "-t" || arg === "-C") {
			index += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg.length <= 1) {
			continue;
		}
		const flags = arg.slice(1);
		const tIndex = flags.indexOf("t");
		const beforeTarget = tIndex >= 0 ? flags.slice(0, tIndex) : flags;
		if (beforeTarget.includes("a")) {
			return true;
		}
	}
	return false;
};

const splitTmuxCommands = (args: readonly string[]): string[][] => {
	const commands: string[][] = [[]];
	for (const arg of args) {
		if (arg === ";") {
			commands.push([]);
		} else {
			commands.at(-1)?.push(arg);
		}
	}
	return commands;
};

/** Splits chained tmux commands separated by `;` arguments and detects server-wide kills. */
export const inspectTmuxArgs = (args: readonly string[]): string | undefined => {
	const { isolated, cmdIndex } = parseTmuxClientFlags(args);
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

/** Blocks `pkill` or `killall` invocations that would terminate the live tmux server. */
export const inspectProcessKill = (cmd: string, args: readonly string[]): string | undefined => {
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

const unwrapOneLayer = (head: string, rest: readonly string[]): readonly string[] | undefined => {
	if (SIMPLE_WRAPPERS.has(head)) {
		return skipFlagsWithValues(rest, new Set());
	}
	if (head === "env") {
		return skipFlagsWithValues(rest, ENV_VALUE_FLAGS, true);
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

/** Strips transparent command wrappers like `env`, `exec`, `command`, `timeout`, `nice`, `sudo`. */
export const unwrapCommand = (argv: readonly string[]): readonly string[] => {
	let current = argv;
	while (current.length > 0) {
		const head = basename(current[0] ?? "");
		const next = unwrapOneLayer(head, current.slice(1));
		if (next === undefined) {
			return current;
		}
		current = next;
	}
	return current;
};

/** Tokenizes a spawn/exec argument list or shell string so `inspectTmuxArgs` is the single source of truth. */
const extractScriptCallTokens = (rawArgs: string): string[] => {
	const tokens: string[] = [];
	const tokenRe = /'([^']*)'|"([^"]*)"|`([^`]*)`|([^\s,[\]{}()]+)/g;
	for (const match of rawArgs.matchAll(tokenRe)) {
		const quoted = match[1] ?? match[2] ?? match[3];
		if (quoted !== undefined) {
			const trimmed = quoted.replace(/\\;/g, ";").trim();
			if (trimmed.includes(" ") || trimmed.includes("\t")) {
				tokens.push(...trimmed.split(/\s+/));
			} else if (trimmed.length > 0) {
				tokens.push(trimmed);
			}
		} else if (match[4] !== undefined) {
			tokens.push(match[4].replace(/\\;/g, ";"));
		}
	}
	return tokens;
};

const inspectScriptTokens = (tokens: readonly string[], label: string): string | undefined => {
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) {
			continue;
		}
		const name = basename(token.replace(/^\\+/, ""));
		if (name !== "tmux") {
			continue;
		}
		const hit = inspectTmuxArgs(tokens.slice(index + 1));
		if (hit !== undefined) {
			return hit.replace("Blocked: ", `Blocked in ${label}: `);
		}
	}
	return undefined;
};

/** Inspects JS/TS/Python/Ruby/Perl source for subprocess calls that kill an unisolated tmux server. */
export const inspectScriptSource = (source: string, label: string): string | undefined => {
	if (!source.includes("tmux") || (!source.includes("kill-ser") && !source.includes("kill-ses"))) {
		return undefined;
	}
	for (const match of source.matchAll(SCRIPT_SPAWN_RE)) {
		const inner = match[1] ?? match[2] ?? "";
		const hit = inspectScriptTokens(extractScriptCallTokens(inner), label);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};
