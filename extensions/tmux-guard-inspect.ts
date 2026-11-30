import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
	createSourceIndex,
	parse,
	walk,
	type CallExpr,
	type Node,
	type Stmt,
	type Word,
	type WordPart,
} from "sh-syntax";

const MAX_INSPECT_DEPTH = 3;
const MAX_SCRIPT_BYTES = 256 * 1024;

const ADVICE =
	"Nothing ran. Never kill the default tmux server or all sessions: TMUX_TMPDIR is ignored when TMUX is set or when Bun.spawnSync omits env, which wipes live sessions. Pass an explicit non-default socket (-L <unique-name> or -S <temp-socket-path>), or remove only your disposable session with tmux kill-session -t =<name>.";

const KILL_SERVER_RE = /^kill-ser(?:v(?:e(?:r)?)?)?$/;
const KILL_SESSION_RE = /^kill-ses(?:s(?:i(?:o(?:n)?)?)?)?$/;

const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SCRIPT_RUNNERS = new Set(["bun", "node", "deno", "tsx", "python", "python3", "ruby", "perl"]);
const SIMPLE_WRAPPERS = new Set(["command", "exec", "builtin", "nohup", "sudo"]);
const TMUX_VALUE_FLAGS = new Set(["c", "f", "L", "S", "T"]);
const FAST_TRIGGER_RE =
	/(?:tmux|pkill|killall|kill-ser|kill-ses|\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs)\b)/;
const FALLBACK_DANGER_RE =
	/(?:tmux[\s\S]{0,80}(?:kill-ser|kill-ses[\s\S]{0,40}-a)|(?:pkill|killall)[\s\S]{0,40}tmux)/;

/** Subprocess or shell-execution calls in JS/TS/Python/Ruby/Perl scripts. */
const SCRIPT_SPAWN_RE =
	/(?:\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|run|Popen|check_call|check_output|call|system|popen)\s*\([^()]{0,300}\)|\$`[^`]{0,300}`)/g;
const SCRIPT_TMUX_RE = /(?:['"`/\s]|^)tmux\b/;
const SCRIPT_KILL_SERVER_RE = /\bkill-ser(?:v(?:e(?:r)?)?)?\b/;
const SCRIPT_KILL_SESSION_ALL_RE = /\bkill-ses(?:s(?:i(?:o(?:n)?)?)?)?\b[\s\S]{0,80}(?:['"\s])-a\b/;
const SCRIPT_NON_DEFAULT_SOCKET_RE =
	/(?:['"\s])-(?:L|S)(?:['"\s,]+(?:['"](?!default['"])(?!.*\/default['"])[^'"\s]+['"]|[A-Za-z_$][\w$.]*)|(?!(?:default\b|[^\s'"]*\/default\b))[^\s'",)]+)/;

type SourceReader = { source: string; charIndex: (n: number) => number };

/** True when a socket name or path explicitly targets an isolated, non-default tmux server. */
const isIsolatedSocket = (flag: "L" | "S", value: string): boolean => {
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed === "default") {
		return false;
	}
	return flag === "L" || !trimmed.endsWith("/default");
};

/** Unescapes bash backslash sequences inside an unquoted or double-quoted literal token. */
const unescapeLit = (value: string, inDoubleQuotes: boolean): string =>
	inDoubleQuotes
		? value.replace(/\\(["$`\\\n])/g, (_, ch: string) => (ch === "\n" ? "" : ch))
		: value.replace(/\\([\s\S])/g, (_, ch: string) => (ch === "\n" ? "" : ch));

/** Best-effort static string for a shell AST word, preserving dynamic source spans. */
const wordPartText = (part: WordPart, reader: SourceReader, inDoubleQuotes: boolean): string => {
	if (part.type === "Lit") {
		return unescapeLit(part.value, inDoubleQuotes);
	}
	if (part.type === "SglQuoted") {
		return part.value;
	}
	if (part.type === "DblQuoted") {
		return part.parts.map((inner) => wordPartText(inner, reader, true)).join("");
	}
	return reader.source.slice(reader.charIndex(part.start), reader.charIndex(part.end));
};

const wordText = (word: Word, reader: SourceReader): string =>
	word.parts.map((part) => wordPartText(part, reader, false)).join("");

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
const inspectProcessKill = (cmd: string, args: readonly string[]): string | undefined => {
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

const skipLeadingFlags = (args: readonly string[]): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-") || arg === "-") {
			break;
		}
		index += 1;
		if (arg === "--") {
			break;
		}
	}
	return args.slice(index);
};

const skipEnvPrefix = (args: readonly string[]): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		if (arg === "-u" || arg === "-C") {
			index += 2;
			continue;
		}
		if (arg.startsWith("-") || /^[A-Za-z_]\w*=/.test(arg)) {
			index += 1;
			continue;
		}
		break;
	}
	return args.slice(index);
};

const skipSandboxPrefix = (args: readonly string[]): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-")) {
			break;
		}
		index += arg === "-p" || arg === "-f" || arg === "-D" ? 2 : 1;
	}
	return args.slice(index);
};

const unwrapOneLayer = (head: string, rest: readonly string[]): readonly string[] | undefined => {
	if (SIMPLE_WRAPPERS.has(head)) {
		return skipLeadingFlags(rest);
	}
	if (head === "env") {
		return skipEnvPrefix(rest);
	}
	if (head === "timeout" || head === "nice") {
		return skipLeadingFlags(rest).slice(1);
	}
	if (head === "sandbox-exec") {
		return skipSandboxPrefix(rest);
	}
	return undefined;
};

/** Strips transparent command wrappers like `env`, `exec`, `command`, `timeout`, `sudo`. */
const unwrapCommand = (argv: readonly string[]): readonly string[] => {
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

/** Inspects JS/TS/Python/Ruby/Perl source for subprocess calls that kill an unisolated tmux server. */
export const inspectScriptSource = (source: string, label: string): string | undefined => {
	if (!source.includes("tmux") || (!source.includes("kill-ser") && !source.includes("kill-ses"))) {
		return undefined;
	}
	for (const match of source.matchAll(SCRIPT_SPAWN_RE)) {
		const snippet = match[0];
		if (!SCRIPT_TMUX_RE.test(snippet)) {
			continue;
		}
		const killsServer = SCRIPT_KILL_SERVER_RE.test(snippet);
		const killsAllSessions = SCRIPT_KILL_SESSION_ALL_RE.test(snippet);
		if ((!killsServer && !killsAllSessions) || SCRIPT_NON_DEFAULT_SOCKET_RE.test(snippet)) {
			continue;
		}
		const action = killsServer ? "tmux kill-server" : "tmux kill-session -a";
		return `Blocked: unisolated ${action} in ${label}. ${ADVICE}`;
	}
	return undefined;
};

/** Reads a small local script file if it exists and is a regular file within MAX_SCRIPT_BYTES. */
const readSmallLocalFile = (
	rawPath: string,
	cwd: string,
): { path: string; text: string } | undefined => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	const fullPath = resolve(cwd, rawPath);
	const stat = lstatSync(fullPath, { throwIfNoEntry: false });
	if (stat === undefined || !stat.isFile() || stat.size > MAX_SCRIPT_BYTES) {
		return undefined;
	}
	try {
		return { path: fullPath, text: readFileSync(fullPath, "utf8") };
	} catch {
		return undefined;
	}
};

const runnerInlineFlags = (runner: string): Set<string> =>
	new Set(runner.startsWith("python") ? ["-c"] : ["-e", "--eval", "-p", "--print"]);

const runnerStartIndex = (runner: string, args: readonly string[]): number =>
	(runner === "bun" || runner === "deno") && (args[0] === "run" || args[0] === "test") ? 1 : 0;

/** Extracts inline script code (`-e`, `--eval`, `-c`) and first local script path from runner args. */
const parseRunnerArgs = (
	runner: string,
	args: readonly string[],
): { inlineCodes: string[]; scriptPath: string | undefined } => {
	const inlineCodes: string[] = [];
	const inlineFlags = runnerInlineFlags(runner);
	for (let index = runnerStartIndex(runner, args); index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (inlineFlags.has(arg)) {
			inlineCodes.push(args[index + 1] ?? "");
			index += 1;
			continue;
		}
		if (arg === "--") {
			return { inlineCodes, scriptPath: args[index + 1] };
		}
		if (!arg.startsWith("-")) {
			return { inlineCodes, scriptPath: arg };
		}
	}
	return { inlineCodes, scriptPath: undefined };
};

const isShellInlineFlag = (arg: string): boolean =>
	arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c"));

const hasShellOptionArg = (arg: string): boolean =>
	(arg.startsWith("-") || arg.startsWith("+")) && !arg.startsWith("--") && arg.endsWith("o");

/** Inspects a shell runner call (`sh`, `bash`, `zsh`, etc.) including `-c` strings and script files. */
const inspectShellRunner = async (
	args: readonly string[],
	cwd: string,
	depth: number,
): Promise<string | undefined> => {
	if (depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		if (isShellInlineFlag(arg)) {
			const inline = args[index + 1];
			return inline === undefined ? undefined : await inspectShellCommand(inline, cwd, depth + 1);
		}
		if (hasShellOptionArg(arg)) {
			index += 1;
			continue;
		}
		if (arg.startsWith("-") || arg.startsWith("+")) {
			continue;
		}
		const loaded = readSmallLocalFile(arg, cwd);
		return loaded === undefined
			? undefined
			: await inspectShellCommand(loaded.text, dirname(loaded.path), depth + 1);
	}
	return undefined;
};

const inspectScriptRunnerCall = (
	cmd: string,
	args: readonly string[],
	cwd: string,
): string | undefined => {
	const { inlineCodes, scriptPath } = parseRunnerArgs(cmd, args);
	for (const code of inlineCodes) {
		const hit = inspectScriptSource(code, `${cmd} inline script`);
		if (hit !== undefined) {
			return hit;
		}
	}
	const loaded = scriptPath === undefined ? undefined : readSmallLocalFile(scriptPath, cwd);
	return loaded === undefined ? undefined : inspectScriptSource(loaded.text, scriptPath ?? "");
};

/** Inspects a single parsed shell CallExpr. */
const inspectCall = async (
	argv: readonly string[],
	cwd: string,
	depth: number,
): Promise<string | undefined> => {
	const unwrapped = unwrapCommand(argv);
	const rawCmd = unwrapped[0];
	if (rawCmd === undefined) {
		return undefined;
	}
	const cmd = basename(rawCmd);
	const args = unwrapped.slice(1);
	if (cmd === "tmux") {
		return inspectTmuxArgs(args);
	}
	if (cmd === "pkill" || cmd === "killall") {
		return inspectProcessKill(cmd, args);
	}
	if (SCRIPT_RUNNERS.has(cmd)) {
		return inspectScriptRunnerCall(cmd, args, cwd);
	}
	return await inspectNestedShell(cmd, args, cwd, depth);
};

const inspectNestedShell = async (
	cmd: string,
	args: readonly string[],
	cwd: string,
	depth: number,
): Promise<string | undefined> => {
	if (depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	if (cmd === "trap" && args[0] !== undefined) {
		return await inspectShellCommand(args[0], cwd, depth + 1);
	}
	if (cmd === "eval" && args.length > 0) {
		return await inspectShellCommand(args.join(" "), cwd, depth + 1);
	}
	if (SHELL_RUNNERS.has(cmd)) {
		return await inspectShellRunner(args, cwd, depth);
	}
	return undefined;
};

/** Inspects heredoc bodies attached to a statement (cat > script.mjs, bun -, sh <<EOF). */
const inspectStatementHeredocs = async (
	stmt: Stmt,
	reader: SourceReader,
	cwd: string,
	depth: number,
): Promise<string | undefined> => {
	const cmdName =
		stmt.cmd?.type === "CallExpr" && stmt.cmd.args[0] !== undefined
			? basename(wordText(stmt.cmd.args[0], reader))
			: "";
	for (const redir of stmt.redirs) {
		if (redir.hdoc === null) {
			continue;
		}
		const body = wordText(redir.hdoc, reader);
		const scriptHit = inspectScriptSource(body, "heredoc script");
		if (scriptHit !== undefined) {
			return scriptHit;
		}
		if (SHELL_RUNNERS.has(cmdName) && depth < MAX_INSPECT_DEPTH) {
			const shellHit = await inspectShellCommand(body, cwd, depth + 1);
			if (shellHit !== undefined) {
				return shellHit;
			}
		}
	}
	return undefined;
};

const collectAstTargets = (ast: Node): { calls: CallExpr[]; stmts: Stmt[] } => {
	const calls: CallExpr[] = [];
	const stmts: Stmt[] = [];
	walk(ast, (node) => {
		if (node.type === "CallExpr") {
			calls.push(node);
		} else if (node.type === "Stmt" && node.redirs.length > 0) {
			stmts.push(node);
		}
	});
	return { calls, stmts };
};

/** Parses a shell command with `sh-syntax` and returns a refusal reason if it kills an unisolated tmux server. */
export const inspectShellCommand = async (
	command: string,
	cwd: string,
	depth = 0,
): Promise<string | undefined> => {
	if (!FAST_TRIGGER_RE.test(command)) {
		return undefined;
	}
	let ast: Node;
	try {
		ast = await parse(command);
	} catch (error) {
		if (!FALLBACK_DANGER_RE.test(command)) {
			return undefined;
		}
		const message = error instanceof Error ? error.message : String(error);
		return `Blocked: unreadable command referencing tmux server termination (${message}). ${ADVICE}`;
	}

	const reader: SourceReader = { source: command, charIndex: createSourceIndex(command) };
	const { calls, stmts } = collectAstTargets(ast);
	for (const call of calls) {
		const argv = call.args.map((word) => wordText(word, reader));
		const hit = await inspectCall(argv, cwd, depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const stmt of stmts) {
		const hit = await inspectStatementHeredocs(stmt, reader, cwd, depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};
