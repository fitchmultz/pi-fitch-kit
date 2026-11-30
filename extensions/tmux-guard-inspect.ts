import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
	BinCmdOperator,
	createSourceIndex,
	parse,
	RedirOperator,
	walk,
	type BinaryCmd,
	type CallExpr,
	type Node,
	type Stmt,
	type Word,
	type WordPart,
} from "sh-syntax";
import {
	ADVICE,
	formatShellOutputCall,
	inspectProcessKill,
	inspectScriptSourceWithShell,
	inspectTmuxArgs,
	unwrapCommand,
} from "./tmux-guard-argv.ts";

export { inspectTmuxArgs } from "./tmux-guard-argv.ts";

/** Bounds cyclic shell invocations (e.g. `sh a.sh` invoking `sh a.sh`). */
const MAX_INSPECT_DEPTH = 3;
/** Avoids reading large binary files passed to interpreters (e.g. archives or dumps). */
const MAX_SCRIPT_BYTES = 256 * 1024;

const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SCRIPT_RUNNERS = new Set(["bun", "node", "deno", "tsx", "python", "python3", "ruby", "perl"]);
const WRITE_REDIR_OPS = new Set<number>([
	RedirOperator.RdrOut,
	RedirOperator.AppOut,
	RedirOperator.ClbOut,
	RedirOperator.AppClob,
	RedirOperator.RdrAll,
	RedirOperator.AppAll,
	RedirOperator.RdrAllClob,
	RedirOperator.AppAllClob,
]);
const READ_REDIR_OPS = new Set<number>([RedirOperator.RdrIn, RedirOperator.RdrInOut]);

const FAST_TRIGGER_RE =
	/(?:tmux|pkill|killall|kill-ser|kill-ses|\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs)\b)/;
const FALLBACK_DANGER_RE =
	/(?:tmux[\s\S]*?(?:kill-ser|kill-ses[\s\S]*?-a)|(?:pkill|killall)[\s\S]*?tmux)/;

type SourceReader = { source: string; charIndex: (n: number) => number };
type InspectContext = { cwd: string; depth: number; inlineFiles: ReadonlyMap<string, string> };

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

const statementArgv = (stmt: Stmt, reader: SourceReader): string[] =>
	stmt.cmd?.type === "CallExpr" ? stmt.cmd.args.map((word) => wordText(word, reader)) : [];

const statementCommandName = (stmt: Stmt, reader: SourceReader): string => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	return unwrapped[0] === undefined ? "" : basename(unwrapped[0]);
};

/** Inspects script source using `sh-syntax` for shell-string subprocess calls and shared tmux argv checks. */
export const inspectScriptSource = async (
	source: string,
	label: string,
	cwd = process.cwd(),
	depth = 0,
): Promise<string | undefined> =>
	await inspectScriptSourceWithShell(source, label, async (shellCmd) =>
		depth < MAX_INSPECT_DEPTH ? await inspectShellCommand(shellCmd, cwd, depth + 1) : undefined,
	);

/** Reads a script from inline redirects collected earlier in the same command, or from disk. */
const loadScriptContent = (
	rawPath: string,
	ctx: InspectContext,
): { path: string; text: string } | undefined => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	const fullPath = resolve(ctx.cwd, rawPath);
	const inlineText = ctx.inlineFiles.get(fullPath);
	if (inlineText !== undefined) {
		return { path: fullPath, text: inlineText };
	}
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
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) {
			continue;
		}
		if (isShellInlineFlag(arg)) {
			const inline = args[index + 1];
			return inline === undefined
				? undefined
				: await inspectShellCommand(inline, ctx.cwd, ctx.depth + 1);
		}
		if (hasShellOptionArg(arg)) {
			index += 1;
			continue;
		}
		if (arg.startsWith("-") || arg.startsWith("+")) {
			continue;
		}
		const loaded = loadScriptContent(arg, ctx);
		return loaded === undefined
			? undefined
			: await inspectShellCommand(loaded.text, dirname(loaded.path), ctx.depth + 1);
	}
	return undefined;
};

const inspectScriptRunnerCall = async (
	cmd: string,
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	const { inlineCodes, scriptPath } = parseRunnerArgs(cmd, args);
	for (const code of inlineCodes) {
		const hit = await inspectScriptSource(code, `${cmd} inline script`, ctx.cwd, ctx.depth);
		if (hit !== undefined) {
			return hit;
		}
	}
	const loaded = scriptPath === undefined ? undefined : loadScriptContent(scriptPath, ctx);
	if (loaded === undefined) {
		return undefined;
	}
	return await inspectScriptSource(loaded.text, scriptPath ?? "", dirname(loaded.path), ctx.depth);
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
	argv: readonly string[],
	ctx: InspectContext,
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
		return await inspectScriptRunnerCall(cmd, args, ctx);
	}
	return await inspectNestedShell(cmd, args, ctx);
};

const extractRedirectTarget = (stmt: Stmt, reader: SourceReader): string | undefined => {
	for (const redir of stmt.redirs) {
		if (redir.hdoc === null && redir.word !== null && WRITE_REDIR_OPS.has(redir.op)) {
			return wordText(redir.word, reader);
		}
	}
	return undefined;
};

/** Extracts body text produced by a statement via heredoc, here-string, `printf`, or `echo`. */
const extractProducedBody = (stmt: Stmt, reader: SourceReader): string | undefined => {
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

const extractTeeTargets = (stmt: Stmt, reader: SourceReader): string[] => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	if (unwrapped[0] === undefined || basename(unwrapped[0]) !== "tee") {
		return [];
	}
	const targets: string[] = [];
	let afterDoubleDash = false;
	for (const arg of unwrapped.slice(1)) {
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-")) {
			continue;
		}
		targets.push(arg);
	}
	return targets;
};

const recordInlineFile = (files: Map<string, string>, filePath: string, body: string): void => {
	const existing = files.get(filePath);
	files.set(filePath, existing === undefined ? body : `${existing}\n${body}`);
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
	const targets = extractTeeTargets(pipe.y, reader);
	if (targets.length === 0) {
		return;
	}
	const bodies = collectProducedBodies(pipe.x, reader);
	if (bodies.length === 0) {
		return;
	}
	const combined = bodies.join("\n");
	for (const target of targets) {
		recordInlineFile(files, resolve(cwd, target), combined);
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
		const target = extractRedirectTarget(stmt, reader);
		const body = target === undefined ? undefined : extractProducedBody(stmt, reader);
		if (target !== undefined && body !== undefined) {
			recordInlineFile(files, resolve(cwd, target), body);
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
	if (redir.hdoc !== null) {
		return { body: wordText(redir.hdoc, reader), label: "heredoc" };
	}
	if (redir.op === RedirOperator.WordHdoc && redir.word !== null) {
		return { body: wordText(redir.word, reader), label: "here-string" };
	}
	if (READ_REDIR_OPS.has(redir.op) && redir.word !== null) {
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
	const cmdName = statementCommandName(stmt, reader);
	if (!SCRIPT_RUNNERS.has(cmdName) && !SHELL_RUNNERS.has(cmdName)) {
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
	walk(root, (node) => {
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
	const consumer = statementCommandName(pipe.y, reader);
	if (!SCRIPT_RUNNERS.has(consumer) && !SHELL_RUNNERS.has(consumer)) {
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

const collectAstTargets = (ast: Node): { calls: CallExpr[]; stmts: Stmt[]; pipes: BinaryCmd[] } => {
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
	command: string,
	cwd: string,
	depth: number,
): Promise<string | undefined> => {
	const reader: SourceReader = { source: command, charIndex: createSourceIndex(command) };
	const { calls, stmts, pipes } = collectAstTargets(ast);
	const ctx: InspectContext = {
		cwd,
		depth,
		inlineFiles: collectInlineFiles(stmts, pipes, reader, cwd),
	};
	for (const call of calls) {
		const hit = await inspectCall(
			call.args.map((word) => wordText(word, reader)),
			ctx,
		);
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
	return await inspectParsedAst(ast, command, cwd, depth);
};
