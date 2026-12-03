import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type * as shSyntax from "sh-syntax";
import {
	ADVICE,
	formatShellOutputCall,
	inspectProcessKill,
	inspectScriptSourceWithShell,
	inspectTmuxArgs,
	parseRunnerArgs,
	parseShellRunnerArgs,
	parseTeeArgs,
	unwrapCommand,
} from "./tmux-guard-argv.ts";

type BinaryCmd = shSyntax.BinaryCmd;
type CallExpr = shSyntax.CallExpr;
type Node = shSyntax.Node;
type Stmt = shSyntax.Stmt;
type Word = shSyntax.Word;
type WordPart = shSyntax.WordPart;
type ShRuntime = {
	sh: typeof shSyntax;
	writeRedirOps: ReadonlySet<number>;
	appendRedirOps: ReadonlySet<number>;
	readRedirOps: ReadonlySet<number>;
};

/** Bounds cyclic shell invocations (e.g. `sh a.sh` invoking `sh a.sh`). */
const MAX_INSPECT_DEPTH = 3;
/** Avoids reading large binary files passed to interpreters (e.g. archives or dumps). */
const MAX_SCRIPT_BYTES = 256 * 1024;
/** Event emitted to resolve the active directory from `pi-change-working-dir`. */
const RESOLVE_CWD_EVENT = "pi-change-working-dir:resolve-execution-cwd";

const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SCRIPT_RUNNERS = new Set(["bun", "node", "deno", "tsx", "python", "python3", "ruby", "perl"]);

let shRuntime: ShRuntime | undefined;

const loadShRuntime = async (): Promise<ShRuntime> => {
	if (shRuntime !== undefined) {
		return shRuntime;
	}
	const sh = await import("sh-syntax");
	const { RedirOperator } = sh;
	shRuntime = {
		sh,
		writeRedirOps: new Set<number>([
			RedirOperator.RdrOut,
			RedirOperator.AppOut,
			RedirOperator.ClbOut,
			RedirOperator.AppClob,
			RedirOperator.RdrAll,
			RedirOperator.AppAll,
			RedirOperator.RdrAllClob,
			RedirOperator.AppAllClob,
		]),
		appendRedirOps: new Set<number>([
			RedirOperator.AppOut,
			RedirOperator.AppClob,
			RedirOperator.AppAll,
			RedirOperator.AppAllClob,
		]),
		readRedirOps: new Set<number>([RedirOperator.RdrIn, RedirOperator.RdrInOut]),
	};
	return shRuntime;
};

const FAST_TRIGGER_RE =
	/(?:tmux|pkill|killall|kill-ser|kill-ses|\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs)\b)/;
const FALLBACK_DANGER_RE =
	/(?:tmux[\s\S]*?(?:kill-ser|kill-ses[\s\S]*?-a)|(?:pkill|killall)[\s\S]*?tmux)/;

type SourceReader = { source: string; charIndex: (n: number) => number; runtime: ShRuntime };
type InspectContext = { cwd: string; depth: number; inlineFiles: ReadonlyMap<string, string> };

/** Expands `~` or `~/...` and resolves relative paths against `baseDir`. */
const resolveAgainstDir = (baseDir: string, rawPath: string): string => {
	if (rawPath === "~") {
		return homedir();
	}
	if (rawPath.startsWith("~/")) {
		return resolve(homedir(), rawPath.slice(2));
	}
	return resolve(baseDir, rawPath);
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

const isLiteralWordPart = (part: WordPart, quoted = false): boolean => {
	switch (part.type) {
		case "Lit":
			// Globs and brace patterns can be represented as unquoted Lit nodes.
			return quoted || !/[*?[{]/.test(part.value.replaceAll(/\\[\s\S]/g, ""));
		case "SglQuoted":
			return !part.dollar || !part.value.includes("\\");
		case "DblQuoted":
			return !part.dollar && part.parts.every((inner) => isLiteralWordPart(inner, true));
		case "ArithmExp":
		case "BraceExp":
		case "CmdSubst":
		case "ExtGlob":
		case "ParamExp":
		case "ProcSubst":
			return false;
	}
};

const isLiteralWord = (word: Word): boolean => {
	const first = word.parts[0];
	return (
		!(first?.type === "Lit" && first.value.startsWith("~")) &&
		word.parts.every((part) => isLiteralWordPart(part))
	);
};

const statementArgv = (stmt: Stmt, reader: SourceReader): string[] =>
	stmt.cmd?.type === "CallExpr" ? stmt.cmd.args.map((word) => wordText(word, reader)) : [];

/** Inspects script source using `sh-syntax` for shell-string subprocess calls and shared tmux argv checks. */
export const inspectScriptSource = async (
	source: string,
	label: string,
	cwd = process.cwd(),
	depth = 0,
): Promise<string | undefined> =>
	await inspectScriptSourceWithShell(
		source,
		label,
		async (shellCmd) =>
			depth < MAX_INSPECT_DEPTH ? await inspectShellCommand(shellCmd, cwd, depth + 1) : undefined,
		cwd,
	);

/** Reads a regular file (following symlinks) from disk up to MAX_SCRIPT_BYTES. */
const readDiskScript = (fullPath: string): string | undefined => {
	const stat = statSync(fullPath, { throwIfNoEntry: false });
	if (stat === undefined || !stat.isFile() || stat.size > MAX_SCRIPT_BYTES) {
		return undefined;
	}
	try {
		return readFileSync(fullPath, "utf8");
	} catch {
		return undefined;
	}
};

/** Reads a script from inline redirects collected earlier in the same command, or from disk. */
const loadScriptContent = (
	rawPath: string,
	ctx: InspectContext,
): { path: string; text: string } | undefined => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	const fullPath = resolveAgainstDir(ctx.cwd, rawPath);
	const inlineText = ctx.inlineFiles.get(fullPath);
	if (inlineText !== undefined) {
		return { path: fullPath, text: inlineText };
	}
	const diskText = readDiskScript(fullPath);
	return diskText === undefined ? undefined : { path: fullPath, text: diskText };
};

/** Inspects a shell runner call (`sh`, `bash`, `zsh`, etc.) including `-c` strings and script files. */
const inspectShellRunner = async (
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	const { inline, scriptPath } = parseShellRunnerArgs(args);
	if (inline !== undefined) {
		return await inspectShellCommand(inline, ctx.cwd, ctx.depth + 1);
	}
	const loaded = scriptPath === undefined ? undefined : loadScriptContent(scriptPath, ctx);
	return loaded === undefined
		? undefined
		: await inspectShellCommand(loaded.text, ctx.cwd, ctx.depth + 1);
};

const inspectScriptRunnerCall = async (
	cmd: string,
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	const { inlineCodes, scriptPaths } = parseRunnerArgs(cmd, args);
	for (const code of inlineCodes) {
		const hit = await inspectScriptSource(code, `${cmd} inline script`, ctx.cwd, ctx.depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const scriptPath of scriptPaths) {
		const loaded = loadScriptContent(scriptPath, ctx);
		if (loaded === undefined) {
			continue;
		}
		const hit = await inspectScriptSource(loaded.text, scriptPath, ctx.cwd, ctx.depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

const inspectNestedShell = async (
	cmd: string,
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	if (cmd === "trap" && args[0] !== undefined) {
		return await inspectShellCommand(args[0], ctx.cwd, ctx.depth + 1);
	}
	if (cmd === "eval" && args.length > 0) {
		return await inspectShellCommand(args.join(" "), ctx.cwd, ctx.depth + 1);
	}
	if (SHELL_RUNNERS.has(cmd)) {
		return await inspectShellRunner(args, ctx);
	}
	return undefined;
};

/** Inspects a single parsed shell CallExpr. */
const inspectCall = async (
	call: CallExpr,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	const unwrapped = unwrapCommand(call.args.map((word) => wordText(word, reader)));
	const rawCmd = unwrapped[0];
	if (rawCmd === undefined) {
		return undefined;
	}
	const cmd = basename(rawCmd);
	const args = unwrapped.slice(1);
	const argsStart = call.args.length - args.length;
	const isLiteral = (index: number): boolean => {
		const word = call.args[argsStart + index];
		return word !== undefined && isLiteralWord(word);
	};
	if (cmd === "tmux") {
		return inspectTmuxArgs(args, isLiteral, ctx.cwd);
	}
	if (cmd === "pkill" || cmd === "killall") {
		return inspectProcessKill(cmd, args, isLiteral);
	}
	if (SCRIPT_RUNNERS.has(cmd)) {
		return await inspectScriptRunnerCall(cmd, args, ctx);
	}
	return await inspectNestedShell(cmd, args, ctx);
};

/** Resolves the unwrapped runner command only when it reads its program from stdin (no `-c`/`-e`/file operand). */
const resolveStdinRunner = (stmt: Stmt, reader: SourceReader): string | undefined => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	const head = unwrapped[0] === undefined ? "" : basename(unwrapped[0]);
	const args = unwrapped.slice(1);
	if (SCRIPT_RUNNERS.has(head)) {
		return parseRunnerArgs(head, args).mayReadStdin ? head : undefined;
	}
	if (SHELL_RUNNERS.has(head)) {
		const { inline, scriptPath } = parseShellRunnerArgs(args);
		return inline === undefined && scriptPath === undefined ? head : undefined;
	}
	return undefined;
};

const extractRedirectTarget = (
	stmt: Stmt,
	reader: SourceReader,
): { target: string; append: boolean } | undefined => {
	const { writeRedirOps, appendRedirOps } = reader.runtime;
	for (const redir of stmt.redirs) {
		if (redir.hdoc === null && redir.word !== null && writeRedirOps.has(redir.op)) {
			return { target: wordText(redir.word, reader), append: appendRedirOps.has(redir.op) };
		}
	}
	return undefined;
};

/** Extracts body text produced by a statement via heredoc, here-string, `printf`, or `echo`. */
const extractProducedBody = (stmt: Stmt, reader: SourceReader): string | undefined => {
	const { RedirOperator } = reader.runtime.sh;
	for (const redir of stmt.redirs) {
		if (redir.hdoc !== null) {
			return wordText(redir.hdoc, reader);
		}
		if (redir.op === RedirOperator.WordHdoc && redir.word !== null) {
			return wordText(redir.word, reader);
		}
	}
	const argv = statementArgv(stmt, reader);
	const head = argv[0] === undefined ? "" : basename(argv[0]);
	if ((head === "printf" || head === "echo") && argv.length >= 2) {
		return formatShellOutputCall(head, argv.slice(1));
	}
	return undefined;
};

const extractTeeTargets = (
	stmt: Stmt,
	reader: SourceReader,
): { targets: string[]; append: boolean } => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	if (unwrapped[0] === undefined || basename(unwrapped[0]) !== "tee") {
		return { targets: [], append: false };
	}
	return parseTeeArgs(unwrapped.slice(1));
};

const recordInlineFile = (
	files: Map<string, string>,
	filePath: string,
	body: string,
	append: boolean,
): void => {
	if (!append) {
		files.set(filePath, body);
		return;
	}
	const base = files.get(filePath) ?? readDiskScript(filePath);
	files.set(filePath, base === undefined ? body : `${base}\n${body}`);
};

const recordTeeInlineFiles = (
	files: Map<string, string>,
	pipe: BinaryCmd,
	reader: SourceReader,
	cwd: string,
): void => {
	if (pipe.x === null || pipe.y === null) {
		return;
	}
	const { targets, append } = extractTeeTargets(pipe.y, reader);
	if (targets.length === 0) {
		return;
	}
	const bodies = collectProducedBodies(pipe.x, reader);
	if (bodies.length === 0) {
		return;
	}
	const combined = bodies.join("\n");
	for (const target of targets) {
		recordInlineFile(files, resolveAgainstDir(cwd, target), combined, append);
	}
};

/** Collects files created in-command via redirects or `tee` pipelines so later runners inspect them. */
const collectInlineFiles = (
	stmts: readonly Stmt[],
	pipes: readonly BinaryCmd[],
	reader: SourceReader,
	cwd: string,
): Map<string, string> => {
	const files = new Map<string, string>();
	for (const stmt of stmts) {
		const redir = extractRedirectTarget(stmt, reader);
		const body = redir === undefined ? undefined : extractProducedBody(stmt, reader);
		if (redir !== undefined && body !== undefined) {
			recordInlineFile(files, resolveAgainstDir(cwd, redir.target), body, redir.append);
		}
	}
	for (const pipe of pipes) {
		recordTeeInlineFiles(files, pipe, reader, cwd);
	}
	return files;
};

const inspectRunnerBody = async (
	cmdName: string,
	body: string,
	label: string,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (SCRIPT_RUNNERS.has(cmdName)) {
		return await inspectScriptSource(body, `${cmdName} ${label}`, ctx.cwd, ctx.depth);
	}
	if (SHELL_RUNNERS.has(cmdName) && ctx.depth < MAX_INSPECT_DEPTH) {
		return await inspectShellCommand(body, ctx.cwd, ctx.depth + 1);
	}
	return undefined;
};

const resolveRedirInput = (
	redir: Stmt["redirs"][number],
	reader: SourceReader,
	ctx: InspectContext,
): { body: string; label: string } | undefined => {
	const {
		sh: { RedirOperator },
		readRedirOps,
	} = reader.runtime;
	if (redir.hdoc !== null) {
		return { body: wordText(redir.hdoc, reader), label: "heredoc" };
	}
	if (redir.op === RedirOperator.WordHdoc && redir.word !== null) {
		return { body: wordText(redir.word, reader), label: "here-string" };
	}
	if (readRedirOps.has(redir.op) && redir.word !== null) {
		const target = wordText(redir.word, reader);
		const loaded = loadScriptContent(target, ctx);
		return loaded === undefined ? undefined : { body: loaded.text, label: `script ${loaded.path}` };
	}
	return undefined;
};

/** Inspects heredoc, here-string (`<<<`), and `< file` inputs fed directly to shell/script runners. */
const inspectStatementInputs = async (
	stmt: Stmt,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	const cmdName = resolveStdinRunner(stmt, reader);
	if (cmdName === undefined) {
		return undefined;
	}
	for (const redir of stmt.redirs) {
		const input = resolveRedirInput(redir, reader, ctx);
		if (input === undefined) {
			continue;
		}
		const hit = await inspectRunnerBody(cmdName, input.body, input.label, ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

/** Collects all heredoc/`printf`/`echo` bodies anywhere inside a pipeline's upstream producer subtree. */
const collectProducedBodies = (root: Node, reader: SourceReader): string[] => {
	const bodies: string[] = [];
	reader.runtime.sh.walk(root, (node) => {
		if (node.type !== "Stmt") {
			return;
		}
		const body = extractProducedBody(node, reader);
		if (body !== undefined) {
			bodies.push(body);
		}
	});
	return bodies;
};

/** Inspects pipelines feeding a heredoc/`printf`/`echo` body into a shell or script runner (`cat <<EOF | node`). */
const inspectPipeline = async (
	pipe: BinaryCmd,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (pipe.x === null || pipe.y === null) {
		return undefined;
	}
	const consumer = resolveStdinRunner(pipe.y, reader);
	if (consumer === undefined) {
		return undefined;
	}
	for (const body of collectProducedBodies(pipe.x, reader)) {
		const hit = await inspectRunnerBody(consumer, body, "piped script", ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

const collectAstTargets = (
	ast: Node,
	runtime: ShRuntime,
): { calls: CallExpr[]; stmts: Stmt[]; pipes: BinaryCmd[] } => {
	const { BinCmdOperator, walk } = runtime.sh;
	const calls: CallExpr[] = [];
	const stmts: Stmt[] = [];
	const pipes: BinaryCmd[] = [];
	walk(ast, (node) => {
		if (node.type === "CallExpr") {
			calls.push(node);
		} else if (node.type === "Stmt" && node.redirs.length > 0) {
			stmts.push(node);
		} else if (
			node.type === "BinaryCmd" &&
			(node.op === BinCmdOperator.Pipe || node.op === BinCmdOperator.PipeAll)
		) {
			pipes.push(node);
		}
	});
	return { calls, stmts, pipes };
};

const inspectParsedAst = async (
	ast: Node,
	reader: SourceReader,
	cwd: string,
	depth: number,
): Promise<string | undefined> => {
	const { calls, stmts, pipes } = collectAstTargets(ast, reader.runtime);
	const ctx: InspectContext = {
		cwd,
		depth,
		inlineFiles: collectInlineFiles(stmts, pipes, reader, cwd),
	};
	for (const call of calls) {
		const hit = await inspectCall(call, reader, ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const stmt of stmts) {
		const hit = await inspectStatementInputs(stmt, reader, ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const pipe of pipes) {
		const hit = await inspectPipeline(pipe, reader, ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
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
	const runtime = await loadShRuntime();
	let ast: Node;
	try {
		ast = await runtime.sh.parse(command);
	} catch (error) {
		if (!FALLBACK_DANGER_RE.test(command)) {
			return undefined;
		}
		const message = error instanceof Error ? error.message : String(error);
		return `Blocked: unreadable command referencing tmux server termination (${message}). ${ADVICE}`;
	}
	const reader: SourceReader = {
		source: command,
		charIndex: runtime.sh.createSourceIndex(command),
		runtime,
	};
	return await inspectParsedAst(ast, reader, cwd, depth);
};

/** Resolves the active shell execution directory, honoring `pi-change-working-dir` when loaded. */
const resolveExecutionDir = (pi: ExtensionAPI, ctx: ExtensionContext): string => {
	const request: { sessionManager: unknown; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit(RESOLVE_CWD_EVENT, request);
	const { result } = request;
	if (typeof result === "object" && result !== null && "cwd" in result) {
		const { cwd } = result;
		if (typeof cwd === "string" && isAbsolute(cwd) && !cwd.includes("\0")) {
			return cwd;
		}
	}
	return ctx.cwd;
};

/** Extracts the shell command and optional `cwd` override from `bash` or `background_command`. */
const shellCall = (
	event: ToolCallEvent,
): { command: string; cwdOverride: string | undefined } | undefined => {
	if (isToolCallEventType("bash", event)) {
		return { command: event.input.command, cwdOverride: undefined };
	}
	// Fitch Pi's detached shell tool. Its status and cancel calls carry no command.
	if (
		isToolCallEventType<"background_command", { command?: unknown; cwd?: unknown }>(
			"background_command",
			event,
		) &&
		typeof event.input.command === "string"
	) {
		const { cwd } = event.input;
		return {
			command: event.input.command,
			cwdOverride: typeof cwd === "string" && cwd.length > 0 ? cwd : undefined,
		};
	}
	return undefined;
};

/**
 * Refuses shell tool calls that kill an unisolated tmux server (`tmux kill-server`,
 * `tmux kill-session -a`, `pkill tmux`, `killall tmux`), including inside `sh -c`, `eval`,
 * `trap`, inline scripts, heredocs, and local script files executed by `bun`/`node`/`python`
 * across `pi-change-working-dir` and `background_command(cwd)`.
 *
 * Explicit non-default socket isolation (`-L <unique-name>` or `-S <temp-socket-path>`) passes.
 * `TMUX_TMPDIR` alone is intentionally NOT treated as safe because `TMUX` overrides it and
 * runtimes such as `Bun.spawnSync` ignore `process.env` mutations unless `env` is passed.
 */
export default function tmuxGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		const call = shellCall(event);
		if (call === undefined) {
			return;
		}
		const baseDir = resolveExecutionDir(pi, ctx);
		const targetDir =
			call.cwdOverride === undefined ? baseDir : resolveAgainstDir(baseDir, call.cwdOverride);
		const reason = await inspectShellCommand(call.command, targetDir);
		if (reason === undefined) {
			return;
		}
		return { block: true, reason };
	});
}
