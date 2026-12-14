import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import {
	type ExtensionAPI,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type {
	Command,
	CommandNode,
	forEachChild as ForEachChildFn,
	ParsedScript,
	Pipeline,
	RedirectOperator,
	Redirected,
	Redirection,
	SyntaxNode,
} from "unbash";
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
	argText,
	buildXargsCommand,
	commandWords,
	formatShellOutputCall,
	inspectScriptSourceWithShell,
	isLiteralWord,
	resolveStaticCdTarget,
	shellQuoteToken,
} from "./tmux-guard-script.ts";

/** Bounds cyclic shell invocations (e.g. `sh a.sh` invoking `sh a.sh`). */
const MAX_INSPECT_DEPTH = 3;
/** Avoids reading large binary files passed to interpreters (e.g. archives or dumps). */
const MAX_SCRIPT_BYTES = 256 * 1024;

const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SCRIPT_RUNNERS = new Set(["bun", "node", "deno", "tsx", "python", "python3", "ruby", "perl"]);

const WRITE_REDIR_OPS = new Set<RedirectOperator>([">", ">>", ">|", "&>", "&>>"]);
const APPEND_REDIR_OPS = new Set<RedirectOperator>([">>", "&>>"]);
const READ_REDIR_OPS = new Set<RedirectOperator>(["<", "<>"]);

const FAST_TRIGGER_RE =
	/(?:tmux|pkill|killall|kill-ser|kill-ses|\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs)\b)/;
const FALLBACK_DANGER_RE =
	/(?:tmux[\s\S]*?(?:kill-ser|kill-ses[\s\S]*?-a)|(?:pkill|killall)[\s\S]*?tmux)/;

type InspectContext = {
	cwds: readonly string[];
	depth: number;
	inlineFiles: ReadonlyMap<string, string>;
	onRelativeLookup?: () => void;
};

const nodeArgv = (node: CommandNode): string[] =>
	node.type === "Command" ? commandWords(node).map(argText) : [];

const applyChdirs = (baseDir: string, chdirs: readonly string[]): string => {
	let current = baseDir;
	for (const dir of chdirs) {
		if (dir.length > 0 && !dir.includes("\0")) {
			current = resolveAgainstDir(current, dir);
		}
	}
	return current;
};

/** Inspects script source using `unbash` for shell-string subprocess calls and shared tmux argv checks. */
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
	try {
		const stat = statSync(fullPath, { throwIfNoEntry: false });
		if (stat === undefined || !stat.isFile() || stat.size > MAX_SCRIPT_BYTES) {
			return undefined;
		}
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

/** Inspects a single parsed shell Command. */
const inspectCall = async (command: Command, ctx: InspectContext): Promise<string | undefined> => {
	const rawItems = commandWords(command);
	const detail = unwrapCommandDetail(rawItems.map(argText));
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
	const argsStart = rawItems.length - args.length;
	const isLiteral = (index: number): boolean => {
		const item = rawItems[argsStart + index];
		return item !== undefined && item.type === "Word" && isLiteralWord(item);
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

const extractXargsConsumer = (node: CommandNode): XargsParsed | undefined => {
	const unwrapped = unwrapCommand(nodeArgv(node));
	const head = unwrapped[0] === undefined ? "" : basename(unwrapped[0]);
	return head === "xargs" ? parseXargsArgs(unwrapped.slice(1)) : undefined;
};

/** Resolves the unwrapped runner command only when it reads its program from stdin (no `-c`/`-e`/file operand). */
const resolveStdinRunner = (node: CommandNode): string | undefined => {
	const unwrapped = unwrapCommand(nodeArgv(node));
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
	redirects: readonly Redirection[],
): { target: string; append: boolean } | undefined => {
	for (const redir of redirects) {
		if (
			redir.type === "Redirect" &&
			redir.target !== undefined &&
			WRITE_REDIR_OPS.has(redir.operator)
		) {
			return { target: redir.target.value, append: APPEND_REDIR_OPS.has(redir.operator) };
		}
	}
	return undefined;
};

const extractRedirBody = (redirects: readonly Redirection[]): string | undefined => {
	for (const redir of redirects) {
		if (redir.type === "HereDoc") {
			return redir.body.text;
		}
		if (redir.type === "HereString" && redir.target !== undefined) {
			return redir.target.value;
		}
	}
	return undefined;
};

/** Extracts body text produced by a command via heredoc, here-string, `printf`, or `echo`. */
const extractProducedBody = (command: Command): string | undefined => {
	const fromRedir = extractRedirBody(command.redirects);
	if (fromRedir !== undefined) {
		return fromRedir;
	}
	const argv = nodeArgv(command);
	const head = argv[0] === undefined ? "" : basename(argv[0]);
	if ((head === "printf" || head === "echo") && argv.length >= 2) {
		return formatShellOutputCall(head, argv.slice(1));
	}
	return undefined;
};

const extractTeeTargets = (node: CommandNode): { targets: string[]; append: boolean } => {
	const unwrapped = unwrapCommand(nodeArgv(node));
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

/** Collects all heredoc/`printf`/`echo` bodies anywhere inside a pipeline's upstream producer subtree. */
const collectProducedBodies = (
	roots: readonly SyntaxNode[],
	forEachChild: typeof ForEachChildFn,
): string[] => {
	const bodies: string[] = [];
	const visit = (node: SyntaxNode): void => {
		if (node.type === "Command") {
			const body = extractProducedBody(node);
			if (body !== undefined) {
				bodies.push(body);
			}
		} else if (node.type === "Redirected") {
			const body = extractRedirBody(node.redirects);
			if (body !== undefined) {
				bodies.push(body);
			}
		}
		forEachChild(node, visit);
	};
	for (const root of roots) {
		visit(root);
	}
	return bodies;
};

const recordTeeInlineFiles = (
	files: Map<string, string>,
	pipeline: Pipeline,
	cwds: readonly string[],
	forEachChild: typeof ForEachChildFn,
): void => {
	for (let stageIndex = 1; stageIndex < pipeline.commands.length; stageIndex += 1) {
		const stage = pipeline.commands[stageIndex];
		if (stage === undefined) {
			continue;
		}
		const { targets, append } = extractTeeTargets(stage);
		if (targets.length === 0) {
			continue;
		}
		const bodies = collectProducedBodies(pipeline.commands.slice(0, stageIndex), forEachChild);
		if (bodies.length === 0) {
			continue;
		}
		const combined = bodies.join("\n");
		for (const cwd of cwds) {
			for (const target of targets) {
				recordInlineFile(files, resolveAgainstDir(cwd, target), combined, append);
			}
		}
	}
};

type RedirectOwner = Command | Redirected;
type ScopedRedirected = { readonly owner: RedirectOwner; readonly cwds: readonly string[] };
type ScopedCall = { readonly command: Command; readonly cwds: readonly string[] };
type ScopedPipeline = { readonly pipeline: Pipeline; readonly cwds: readonly string[] };

const producedBodyForOwner = (
	owner: RedirectOwner,
	forEachChild: typeof ForEachChildFn,
): string | undefined => {
	if (owner.type === "Command") {
		return extractProducedBody(owner);
	}
	const bodies = collectProducedBodies([owner.command], forEachChild);
	return bodies.length > 0 ? bodies.join("\n") : undefined;
};

/** Collects files created in-command via redirects or `tee` pipelines so later runners inspect them. */
const collectInlineFiles = (
	redirected: readonly ScopedRedirected[],
	pipelines: readonly ScopedPipeline[],
	forEachChild: typeof ForEachChildFn,
): Map<string, string> => {
	const files = new Map<string, string>();
	for (const { owner, cwds } of redirected) {
		const redir = extractRedirectTarget(owner.redirects);
		const body = redir === undefined ? undefined : producedBodyForOwner(owner, forEachChild);
		if (redir !== undefined && body !== undefined) {
			for (const cwd of cwds) {
				recordInlineFile(files, resolveAgainstDir(cwd, redir.target), body, redir.append);
			}
		}
	}
	for (const { pipeline, cwds } of pipelines) {
		recordTeeInlineFiles(files, pipeline, cwds, forEachChild);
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
	redir: Redirection,
	ctx: InspectContext,
): { body: string; label: string } | undefined => {
	if (redir.type === "HereDoc") {
		return { body: redir.body.text, label: "heredoc" };
	}
	if (redir.type === "HereString" && redir.target !== undefined) {
		return { body: redir.target.value, label: "here-string" };
	}
	if (
		redir.type === "Redirect" &&
		READ_REDIR_OPS.has(redir.operator) &&
		redir.target !== undefined
	) {
		const loaded = loadScriptContent(redir.target.value, ctx);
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
const inspectOwnerInputs = async (
	owner: RedirectOwner,
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (owner.type !== "Command") {
		return undefined;
	}
	const cmdName = resolveStdinRunner(owner);
	const xargs = cmdName === undefined ? extractXargsConsumer(owner) : undefined;
	if (cmdName === undefined && xargs === undefined) {
		return undefined;
	}
	for (const redir of owner.redirects) {
		const input = resolveRedirInput(redir, ctx);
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

/** Inspects pipelines feeding a heredoc/`printf`/`echo` body into a shell, script, or `xargs` runner. */
const inspectPipeline = async (
	pipeline: Pipeline,
	ctx: InspectContext,
	forEachChild: typeof ForEachChildFn,
): Promise<string | undefined> => {
	for (let stageIndex = 1; stageIndex < pipeline.commands.length; stageIndex += 1) {
		const stage = pipeline.commands[stageIndex];
		if (stage === undefined) {
			continue;
		}
		const consumer = resolveStdinRunner(stage);
		const xargs = consumer === undefined ? extractXargsConsumer(stage) : undefined;
		if (consumer === undefined && xargs === undefined) {
			continue;
		}
		for (const body of collectProducedBodies(
			pipeline.commands.slice(0, stageIndex),
			forEachChild,
		)) {
			const hit = await inspectConsumerBody(consumer, xargs, body, "piped script", ctx);
			if (hit !== undefined) {
				return hit;
			}
		}
	}
	return undefined;
};

const isScopedSubshellNode = (node: SyntaxNode): boolean =>
	node.type === "Subshell" ||
	node.type === "CommandExpansion" ||
	node.type === "ArithmeticCommandExpansion" ||
	node.type === "ProcessSubstitution";

const isBranchNode = (node: SyntaxNode): boolean =>
	node.type === "If" ||
	node.type === "Case" ||
	(node.type === "AndOr" && node.operators.includes("||"));

const nextCwdsForCommand = (
	command: Command,
	cwds: readonly string[],
	keepFallback: boolean,
): readonly string[] | undefined => {
	const primary = cwds[0] ?? process.cwd();
	const nextCwd = resolveStaticCdTarget(command, primary);
	if (nextCwd === undefined) {
		return undefined;
	}
	let dirExists = false;
	try {
		dirExists = statSync(nextCwd, { throwIfNoEntry: false })?.isDirectory() === true;
	} catch {
		dirExists = false;
	}
	return keepFallback || !dirExists ? [...new Set([nextCwd, ...cwds])] : [nextCwd];
};

type CollectedAst = {
	calls: ScopedCall[];
	redirected: ScopedRedirected[];
	pipelines: ScopedPipeline[];
	parseError: string | undefined;
};

const collectAstTargets = (
	ast: ParsedScript,
	initialCwds: readonly string[],
	forEachChild: typeof ForEachChildFn,
): CollectedAst => {
	const calls: ScopedCall[] = [];
	const redirected: ScopedRedirected[] = [];
	const pipelines: ScopedPipeline[] = [];
	const cwdStack: Array<readonly string[]> = [initialCwds];
	const currentCwds = (): readonly string[] => cwdStack.at(-1) ?? initialCwds;
	let branchDepth = 0;
	let parseError: string | undefined;

	const recordCommand = (node: Command, cwds: readonly string[]): void => {
		calls.push({ command: node, cwds });
		if (node.redirects.length > 0) {
			redirected.push({ owner: node, cwds });
		}
		const nextCwds = nextCwdsForCommand(node, cwds, branchDepth > 0);
		if (nextCwds !== undefined) {
			cwdStack[cwdStack.length - 1] = nextCwds;
		}
	};

	const recordNode = (node: SyntaxNode): void => {
		if (node.type === "Script" && parseError === undefined) {
			parseError = node.errors?.[0]?.message;
			return;
		}
		const cwds = currentCwds();
		if (node.type === "Command") {
			recordCommand(node, cwds);
		} else if (node.type === "Redirected" && node.redirects.length > 0) {
			redirected.push({ owner: node, cwds });
		} else if (node.type === "Pipeline") {
			pipelines.push({ pipeline: node, cwds });
		}
	};

	const visit = (node: SyntaxNode): void => {
		const scoped = isScopedSubshellNode(node);
		const branched = isBranchNode(node);
		if (scoped) {
			cwdStack.push(currentCwds());
		}
		if (branched) {
			branchDepth += 1;
		}
		recordNode(node);
		forEachChild(node, visit);
		if (branched) {
			branchDepth -= 1;
		}
		if (scoped) {
			cwdStack.pop();
		}
	};

	visit(ast);
	return { calls, redirected, pipelines, parseError };
};

const inspectParsedAst = async (
	ast: ParsedScript,
	forEachChild: typeof ForEachChildFn,
	cwds: readonly string[],
	depth: number,
	onRelativeLookup?: () => void,
): Promise<{ hit: string | undefined; parseError: string | undefined }> => {
	const { calls, redirected, pipelines, parseError } = collectAstTargets(ast, cwds, forEachChild);
	const inlineFiles = collectInlineFiles(redirected, pipelines, forEachChild);
	const makeCtx = (scopedCwds: readonly string[]): InspectContext => ({
		cwds: scopedCwds,
		depth,
		inlineFiles,
		...(onRelativeLookup === undefined ? {} : { onRelativeLookup }),
	});
	for (const { command, cwds: callCwds } of calls) {
		const hit = await inspectCall(command, makeCtx(callCwds));
		if (hit !== undefined) {
			return { hit, parseError };
		}
	}
	for (const { owner, cwds: ownerCwds } of redirected) {
		const hit = await inspectOwnerInputs(owner, makeCtx(ownerCwds));
		if (hit !== undefined) {
			return { hit, parseError };
		}
	}
	for (const { pipeline, cwds: pipeCwds } of pipelines) {
		const hit = await inspectPipeline(pipeline, makeCtx(pipeCwds), forEachChild);
		if (hit !== undefined) {
			return { hit, parseError };
		}
	}
	return { hit: undefined, parseError };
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
	const { forEachChild, parse } = await import("unbash");
	let ast: ParsedScript;
	try {
		ast = parse(command);
	} catch (error) {
		if (!FALLBACK_DANGER_RE.test(command)) {
			return undefined;
		}
		const message = error instanceof Error ? error.message : String(error);
		return `Blocked: unreadable command referencing tmux server termination (${message}). ${ADVICE}`;
	}
	const { hit, parseError } = await inspectParsedAst(
		ast,
		forEachChild,
		cwds,
		depth,
		onRelativeLookup,
	);
	if (hit !== undefined) {
		return hit;
	}
	if (parseError !== undefined && FALLBACK_DANGER_RE.test(command)) {
		return `Blocked: unreadable command referencing tmux server termination (${parseError}). ${ADVICE}`;
	}
	return undefined;
};

/** Parses a shell command with `unbash` and returns a refusal reason if it kills an unisolated tmux server. */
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
