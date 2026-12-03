import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import {
	type ExtensionAPI,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type * as shSyntax from "sh-syntax";
import { resolveAgainstDir, resolveExecutionCwd } from "./execution-cwd.ts";
import {
	ADVICE,
	inspectProcessKill,
	inspectTmuxArgs,
	parseRunnerArgs,
	parseShellRunnerArgs,
	parseTeeArgs,
	parseXargsArgs,
	unwrapCommand,
	unwrapCommandDetail,
	type XargsParsed,
} from "./tmux-guard-argv.ts";
import {
	buildXargsCommand,
	formatShellOutputCall,
	inspectScriptSourceWithShell,
	isLiteralWord,
	resolveStaticCdTarget,
	shellQuoteToken,
	wordText,
} from "./tmux-guard-script.ts";

type BinaryCmd = shSyntax.BinaryCmd;
type CallExpr = shSyntax.CallExpr;
type Node = shSyntax.Node;
type Stmt = shSyntax.Stmt;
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
type InspectContext = {
	cwds: readonly string[];
	depth: number;
	inlineFiles: ReadonlyMap<string, string>;
	onRelativeLookup?: () => void;
};

const statementArgv = (stmt: Stmt, reader: SourceReader): string[] =>
	stmt.cmd?.type === "CallExpr" ? stmt.cmd.args.map((word) => wordText(word, reader)) : [];

const applyChdirs = (baseDir: string, chdirs: readonly string[]): string => {
	let current = baseDir;
	for (const dir of chdirs) {
		if (dir.length > 0 && !dir.includes("\0")) {
			current = resolveAgainstDir(current, dir);
		}
	}
	return current;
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

/** Reads a script from inline redirects collected earlier in the same command, or from disk across candidate cwds. */
const loadScriptContent = (
	rawPath: string,
	ctx: InspectContext,
): { path: string; text: string } | undefined => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	if (!isAbsolute(rawPath) && !rawPath.startsWith("~")) {
		ctx.onRelativeLookup?.();
	}
	for (const baseCwd of ctx.cwds) {
		const fullPath = resolveAgainstDir(baseCwd, rawPath);
		const inlineText = ctx.inlineFiles.get(fullPath);
		if (inlineText !== undefined) {
			return { path: fullPath, text: inlineText };
		}
		const diskText = readDiskScript(fullPath);
		if (diskText !== undefined) {
			return { path: fullPath, text: diskText };
		}
	}
	return undefined;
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
		return await inspectShellWithCwds(inline, ctx.cwds, ctx.depth + 1, ctx.onRelativeLookup);
	}
	const loaded = scriptPath === undefined ? undefined : loadScriptContent(scriptPath, ctx);
	return loaded === undefined
		? undefined
		: await inspectShellWithCwds(loaded.text, ctx.cwds, ctx.depth + 1, ctx.onRelativeLookup);
};

const inspectScriptRunnerCall = async (
	cmd: string,
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	const { inlineCodes, scriptPaths } = parseRunnerArgs(cmd, args);
	for (const code of inlineCodes) {
		const hit = await inspectScriptWithCwds(
			code,
			`${cmd} inline script`,
			ctx.cwds,
			ctx.depth,
			ctx.onRelativeLookup,
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const scriptPath of scriptPaths) {
		const loaded = loadScriptContent(scriptPath, ctx);
		if (loaded === undefined) {
			continue;
		}
		const hit = await inspectScriptWithCwds(
			loaded.text,
			scriptPath,
			ctx.cwds,
			ctx.depth,
			ctx.onRelativeLookup,
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

const inspectXargsCall = async (
	args: readonly string[],
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	const parsed = parseXargsArgs(args);
	if (parsed.targetArgv.length > 0) {
		const directCmd = parsed.targetArgv.map(shellQuoteToken).join(" ");
		const directHit = await inspectShellWithCwds(
			directCmd,
			ctx.cwds,
			ctx.depth + 1,
			ctx.onRelativeLookup,
		);
		if (directHit !== undefined) {
			return directHit;
		}
	}
	if (parsed.argFile === undefined) {
		return undefined;
	}
	const loaded = loadScriptContent(parsed.argFile, ctx);
	const combined = loaded === undefined ? undefined : buildXargsCommand(parsed, loaded.text);
	return combined === undefined
		? undefined
		: await inspectShellWithCwds(combined, ctx.cwds, ctx.depth + 1, ctx.onRelativeLookup);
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
		return await inspectShellWithCwds(args[0], ctx.cwds, ctx.depth + 1, ctx.onRelativeLookup);
	}
	if (cmd === "eval" && args.length > 0) {
		return await inspectShellWithCwds(
			args.join(" "),
			ctx.cwds,
			ctx.depth + 1,
			ctx.onRelativeLookup,
		);
	}
	if (SHELL_RUNNERS.has(cmd)) {
		return await inspectShellRunner(args, ctx);
	}
	if (cmd === "xargs") {
		return await inspectXargsCall(args, ctx);
	}
	return undefined;
};

const resolveCallCwds = (
	baseCwds: readonly string[],
	chdirs: readonly string[],
	onRelativeLookup: (() => void) | undefined,
): readonly string[] => {
	if (chdirs.length === 0) {
		return baseCwds;
	}
	if (chdirs.some((dir) => !isAbsolute(dir) && !dir.startsWith("~"))) {
		onRelativeLookup?.();
	}
	return [...new Set(baseCwds.map((base) => applyChdirs(base, chdirs)))];
};

/** Inspects a single parsed shell CallExpr. */
const inspectCall = async (
	call: CallExpr,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	const detail = unwrapCommandDetail(call.args.map((word) => wordText(word, reader)));
	const callCtx: InspectContext = {
		...ctx,
		cwds: resolveCallCwds(ctx.cwds, detail.chdirs, ctx.onRelativeLookup),
	};
	if (detail.splitStrings.length > 0 && callCtx.depth < MAX_INSPECT_DEPTH) {
		const splitCmd = `env ${[...detail.splitStrings, ...detail.argv.map(shellQuoteToken)].join(" ")}`;
		const splitHit = await inspectShellWithCwds(
			splitCmd,
			callCtx.cwds,
			callCtx.depth + 1,
			callCtx.onRelativeLookup,
		);
		if (splitHit !== undefined) {
			return splitHit;
		}
	}
	const rawCmd = detail.argv[0];
	if (rawCmd === undefined) {
		return undefined;
	}
	const cmd = basename(rawCmd);
	const args = detail.argv.slice(1);
	const argsStart = call.args.length - args.length;
	const isLiteral = (index: number): boolean => {
		const word = call.args[argsStart + index];
		return word !== undefined && isLiteralWord(word);
	};
	if (cmd === "tmux") {
		return inspectTmuxArgs(args, isLiteral);
	}
	if (cmd === "pkill" || cmd === "killall") {
		return inspectProcessKill(cmd, args, isLiteral);
	}
	if (SCRIPT_RUNNERS.has(cmd)) {
		return await inspectScriptRunnerCall(cmd, args, callCtx);
	}
	return await inspectNestedShell(cmd, args, callCtx);
};

const extractXargsConsumer = (stmt: Stmt, reader: SourceReader): XargsParsed | undefined => {
	const unwrapped = unwrapCommand(statementArgv(stmt, reader));
	const head = unwrapped[0] === undefined ? "" : basename(unwrapped[0]);
	return head === "xargs" ? parseXargsArgs(unwrapped.slice(1)) : undefined;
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

type ScopedStmt = { readonly stmt: Stmt; readonly cwds: readonly string[] };
type ScopedCall = { readonly call: CallExpr; readonly cwds: readonly string[] };
type ScopedPipe = { readonly pipe: BinaryCmd; readonly cwds: readonly string[] };

/** Collects files created in-command via redirects or `tee` pipelines so later runners inspect them. */
const collectInlineFiles = (
	stmts: readonly ScopedStmt[],
	pipes: readonly ScopedPipe[],
	reader: SourceReader,
): Map<string, string> => {
	const files = new Map<string, string>();
	for (const { stmt, cwds } of stmts) {
		const redir = extractRedirectTarget(stmt, reader);
		const body = redir === undefined ? undefined : extractProducedBody(stmt, reader);
		if (redir !== undefined && body !== undefined) {
			for (const cwd of cwds) {
				recordInlineFile(files, resolveAgainstDir(cwd, redir.target), body, redir.append);
			}
		}
	}
	for (const { pipe, cwds } of pipes) {
		for (const cwd of cwds) {
			recordTeeInlineFiles(files, pipe, reader, cwd);
		}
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
		return await inspectScriptWithCwds(
			body,
			`${cmdName} ${label}`,
			ctx.cwds,
			ctx.depth,
			ctx.onRelativeLookup,
		);
	}
	if (SHELL_RUNNERS.has(cmdName) && ctx.depth < MAX_INSPECT_DEPTH) {
		return await inspectShellWithCwds(body, ctx.cwds, ctx.depth + 1, ctx.onRelativeLookup);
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

const inspectXargsBody = async (
	xargs: XargsParsed,
	body: string,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	const combined = buildXargsCommand(xargs, body);
	return combined === undefined
		? undefined
		: await inspectShellWithCwds(combined, ctx.cwds, ctx.depth + 1, ctx.onRelativeLookup);
};

const inspectConsumerBody = async (
	consumer: string | undefined,
	xargs: XargsParsed | undefined,
	body: string,
	label: string,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (consumer !== undefined) {
		return await inspectRunnerBody(consumer, body, label, ctx);
	}
	if (xargs !== undefined) {
		return await inspectXargsBody(xargs, body, ctx);
	}
	return undefined;
};

/** Inspects heredoc, here-string (`<<<`), and `< file` inputs fed directly to shell/script/xargs runners. */
const inspectStatementInputs = async (
	stmt: Stmt,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	const cmdName = resolveStdinRunner(stmt, reader);
	const xargs = cmdName === undefined ? extractXargsConsumer(stmt, reader) : undefined;
	if (cmdName === undefined && xargs === undefined) {
		return undefined;
	}
	for (const redir of stmt.redirs) {
		const input = resolveRedirInput(redir, reader, ctx);
		if (input === undefined) {
			continue;
		}
		const hit = await inspectConsumerBody(cmdName, xargs, input.body, input.label, ctx);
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

/** Inspects pipelines feeding a heredoc/`printf`/`echo` body into a shell, script, or `xargs` runner. */
const inspectPipeline = async (
	pipe: BinaryCmd,
	reader: SourceReader,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (pipe.x === null || pipe.y === null) {
		return undefined;
	}
	const consumer = resolveStdinRunner(pipe.y, reader);
	const xargs = consumer === undefined ? extractXargsConsumer(pipe.y, reader) : undefined;
	if (consumer === undefined && xargs === undefined) {
		return undefined;
	}
	for (const body of collectProducedBodies(pipe.x, reader)) {
		const hit = await inspectConsumerBody(consumer, xargs, body, "piped script", ctx);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

const isScopedSubshellNode = (node: Node): boolean =>
	node.type === "Subshell" || node.type === "CmdSubst" || node.type === "ProcSubst";

const nextCwdsForCall = (
	call: CallExpr,
	reader: SourceReader,
	cwds: readonly string[],
	keepFallback: boolean,
): readonly string[] | undefined => {
	const primary = cwds[0] ?? process.cwd();
	const nextCwd = resolveStaticCdTarget(call, reader, primary);
	if (nextCwd === undefined) {
		return undefined;
	}
	const dirExists = statSync(nextCwd, { throwIfNoEntry: false })?.isDirectory() === true;
	return keepFallback || !dirExists ? [...new Set([nextCwd, ...cwds])] : [nextCwd];
};

const collectAstTargets = (
	ast: Node,
	reader: SourceReader,
	initialCwds: readonly string[],
): { calls: ScopedCall[]; stmts: ScopedStmt[]; pipes: ScopedPipe[] } => {
	const { BinCmdOperator, walk } = reader.runtime.sh;
	const calls: ScopedCall[] = [];
	const stmts: ScopedStmt[] = [];
	const pipes: ScopedPipe[] = [];
	const cwdStack: Array<readonly string[]> = [initialCwds];
	const currentCwds = (): readonly string[] => cwdStack.at(-1) ?? initialCwds;
	let branchDepth = 0;
	const isBranchNode = (node: Node): boolean =>
		node.type === "IfClause" ||
		node.type === "CaseClause" ||
		(node.type === "BinaryCmd" && node.op === BinCmdOperator.OrStmt);

	walk(ast, {
		enter: (node) => {
			if (isScopedSubshellNode(node)) {
				cwdStack.push(currentCwds());
				return;
			}
			if (isBranchNode(node)) {
				branchDepth += 1;
			}
			const cwds = currentCwds();
			if (node.type === "CallExpr") {
				calls.push({ call: node, cwds });
				const nextCwds = nextCwdsForCall(node, reader, cwds, branchDepth > 0);
				if (nextCwds !== undefined) {
					cwdStack[cwdStack.length - 1] = nextCwds;
				}
			} else if (node.type === "Stmt" && node.redirs.length > 0) {
				stmts.push({ stmt: node, cwds });
			} else if (
				node.type === "BinaryCmd" &&
				(node.op === BinCmdOperator.Pipe || node.op === BinCmdOperator.PipeAll)
			) {
				pipes.push({ pipe: node, cwds });
			}
		},
		exit: (node) => {
			if (isBranchNode(node) && branchDepth > 0) {
				branchDepth -= 1;
			}
			if (isScopedSubshellNode(node) && cwdStack.length > 1) {
				cwdStack.pop();
			}
		},
	});
	return { calls, stmts, pipes };
};

const inspectParsedAst = async (
	ast: Node,
	reader: SourceReader,
	cwds: readonly string[],
	depth: number,
	onRelativeLookup?: () => void,
): Promise<string | undefined> => {
	const { calls, stmts, pipes } = collectAstTargets(ast, reader, cwds);
	const inlineFiles = collectInlineFiles(stmts, pipes, reader);
	const makeCtx = (scopedCwds: readonly string[]): InspectContext => ({
		cwds: scopedCwds,
		depth,
		inlineFiles,
		...(onRelativeLookup === undefined ? {} : { onRelativeLookup }),
	});
	for (const { call, cwds: callCwds } of calls) {
		const hit = await inspectCall(call, reader, makeCtx(callCwds));
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const { stmt, cwds: stmtCwds } of stmts) {
		const hit = await inspectStatementInputs(stmt, reader, makeCtx(stmtCwds));
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const { pipe, cwds: pipeCwds } of pipes) {
		const hit = await inspectPipeline(pipe, reader, makeCtx(pipeCwds));
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

const inspectScriptWithCwds = async (
	source: string,
	label: string,
	cwds: readonly string[],
	depth: number,
	onRelativeLookup?: () => void,
): Promise<string | undefined> =>
	await inspectScriptSourceWithShell(source, label, async (shellCmd) =>
		depth < MAX_INSPECT_DEPTH
			? await inspectShellWithCwds(shellCmd, cwds, depth + 1, onRelativeLookup)
			: undefined,
	);

const inspectShellWithCwds = async (
	command: string,
	cwds: readonly string[],
	depth: number,
	onRelativeLookup?: () => void,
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
	return await inspectParsedAst(ast, reader, cwds, depth, onRelativeLookup);
};

/** Parses a shell command with `sh-syntax` and returns a refusal reason if it kills an unisolated tmux server. */
export const inspectShellCommand = async (
	command: string,
	cwd: string,
	depth = 0,
): Promise<string | undefined> => {
	return await inspectShellWithCwds(command, [cwd], depth);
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

const resolveCallTargetDir = (
	resolved: ReturnType<typeof resolveExecutionCwd>,
	fallbackCwd: string,
	cwdOverride: string | undefined,
): { ok: true; cwd: string } | { ok: false; reason: string } => {
	if (cwdOverride !== undefined && (isAbsolute(cwdOverride) || cwdOverride.startsWith("~"))) {
		return { ok: true, cwd: resolveAgainstDir(fallbackCwd, cwdOverride) };
	}
	if (!resolved.ok) {
		return { ok: false, reason: `Blocked: ${resolved.error}` };
	}
	const target =
		cwdOverride === undefined ? resolved.cwd : resolveAgainstDir(resolved.cwd, cwdOverride);
	return { ok: true, cwd: target };
};

/**
 * Refuses shell tool calls that kill an unisolated tmux server (`tmux kill-server`,
 * `tmux kill-session -a`, `pkill tmux`, `killall tmux`), including inside `sh -c`, `eval`,
 * `trap`, `env -S`, `xargs`, inline scripts, heredocs, and local script files executed by
 * `bun`/`node`/`python` across `pi-change-working-dir`, `cd`, `env -C`, and `background_command(cwd)`.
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
		const resolved = resolveExecutionCwd(pi, ctx);
		const target = resolveCallTargetDir(resolved, ctx.cwd, call.cwdOverride);
		const tracker = { usedRelativeLookup: false };
		const directHit = await inspectShellWithCwds(
			call.command,
			[target.ok ? target.cwd : ctx.cwd],
			0,
			() => {
				tracker.usedRelativeLookup = true;
			},
		);
		if (directHit !== undefined) {
			return { block: true, reason: directHit };
		}
		if (!target.ok && tracker.usedRelativeLookup) {
			return { block: true, reason: target.reason };
		}
		return;
	});
}
