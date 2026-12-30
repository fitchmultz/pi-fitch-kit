import {
	type Command,
	type CommandArgument,
	type CommandNode,
	type ParsedScript,
	type Pipeline,
	type RedirectOperator,
	type Redirected,
	type Redirection,
	type SyntaxNode,
	forEachChild,
	parse,
} from "../roam/unbash.ts";
import { unwrapCommand, unwrapCommandDetail } from "./tmux-guard-command.ts";
import {
	ADVICE,
	inspectProcessLookup,
	inspectProcessKill,
	inspectTmuxArgs,
	isSignalZeroProbe,
} from "./tmux-guard-kill.ts";
import { isAbsolutePath, pathBasename } from "./tmux-guard-paths.ts";
import {
	parseRunnerArgs,
	parseShellRunnerArgs,
	parseTeeArgs,
	SCRIPT_RUNNERS,
	SHELL_RUNNERS,
} from "./tmux-guard-runners.ts";
import {
	argText,
	buildXargsCommand,
	commandWords,
	commandStdout,
	inspectScriptSourceWithShell,
	isHomePath,
	isLiteralWord,
	lastStdinRedirectBody,
	resolveStaticCdTarget,
	resolveTargetPath,
	scriptScannerFor,
	shellQuoteToken,
} from "./tmux-guard-script.ts";
import { FAST_TRIGGER_RE } from "./tmux-guard-trigger.ts";
import { parseXargsArgs, type XargsParsed } from "./tmux-guard-xargs.ts";

/** Bounds cyclic shell invocations (e.g. `sh a.sh` invoking `sh a.sh`). */
const MAX_INSPECT_DEPTH = 3;
/** Avoids reading large binary files passed to interpreters (e.g. archives or dumps). */
const MAX_SCRIPT_BYTES = 256 * 1024;

const WRITE_REDIR_OPS = new Set<RedirectOperator>([">", ">>", ">|", "&>", "&>>"]);
const APPEND_REDIR_OPS = new Set<RedirectOperator>([">>", "&>>"]);
const READ_REDIR_OPS = new Set<RedirectOperator>(["<", "<>"]);

const FALLBACK_DANGER_RE =
	/(?:tmux[\s\S]*?(?:kill-ser|kill-ses[\s\S]*?-a)|(?:pkill|killall)[\s\S]*?tmux)/;

export interface TmuxGuardEnv {
	readonly cwd: string;
	readonly homeDir?: string | undefined;
	readonly resolvePath?: ((baseDir: string, target: string) => string) | undefined;
	readonly isDirectory: (path: string) => boolean | Promise<boolean>;
	readonly readScript: (
		path: string,
		maxBytes: number,
	) => string | undefined | Promise<string | undefined>;
}

export interface InspectTriggeredShellOptions {
	readonly env?: TmuxGuardEnv | undefined;
	readonly cwds?: readonly string[] | undefined;
	readonly depth?: number | undefined;
	readonly onRelativeLookup?: (() => void) | undefined;
}

const NO_FS_ENV: TmuxGuardEnv = {
	cwd: "/",
	isDirectory: () => false,
	readScript: () => undefined,
};

type InspectContext = {
	cwds: readonly string[];
	depth: number;
	inlineFiles: ReadonlyMap<string, string>;
	env: TmuxGuardEnv;
	onRelativeLookup?: () => void;
};

const nodeArgv = (node: CommandNode): string[] =>
	node.type === "Command" ? commandWords(node).map(argText) : [];

const applyChdirs = (baseDir: string, chdirs: readonly string[], env: TmuxGuardEnv): string => {
	let current = baseDir;
	for (const dir of chdirs) {
		if (
			dir.length > 0 &&
			!dir.includes("\0") &&
			(!isHomePath(dir, env.homeDir ?? env.cwd) || env.homeDir !== undefined)
		) {
			current = resolveTargetPath(current, dir, env);
		}
	}
	return current;
};

/** Reads a script from inline redirects collected earlier in the same command, or from `ctx.env` across candidate cwds. */
const loadScriptContent = async (
	rawPath: string,
	ctx: InspectContext,
): Promise<{ path: string; text: string } | undefined> => {
	if (rawPath.length === 0 || rawPath.startsWith("-") || rawPath.includes("\0")) {
		return undefined;
	}
	if (isHomePath(rawPath, ctx.env.homeDir ?? ctx.env.cwd) && ctx.env.homeDir === undefined) {
		return undefined;
	}
	const bases = ctx.cwds.length > 0 ? ctx.cwds : [ctx.env.cwd];
	if (!rawPath.startsWith("~") && bases.some((base) => !isAbsolutePath(rawPath, base))) {
		ctx.onRelativeLookup?.();
	}
	for (const baseCwd of ctx.cwds) {
		const fullPath = resolveTargetPath(baseCwd, rawPath, ctx.env);
		const inlineText = ctx.inlineFiles.get(fullPath);
		if (inlineText !== undefined) {
			return { path: fullPath, text: inlineText };
		}
		const scriptText = await ctx.env.readScript(fullPath, MAX_SCRIPT_BYTES);
		if (scriptText !== undefined) {
			return { path: fullPath, text: scriptText };
		}
	}
	return undefined;
};

/** Dispatches a loaded local script to the shell or program scanner based on its extension or shebang. */
const inspectLoadedScript = async (
	loaded: { path: string; text: string },
	ctx: InspectContext,
): Promise<string | undefined> => {
	if (scriptScannerFor(loaded.path, loaded.text) === "shell") {
		return ctx.depth >= MAX_INSPECT_DEPTH
			? undefined
			: await inspectShellWithCwds(
					loaded.text,
					ctx.cwds,
					ctx.depth + 1,
					ctx.env,
					ctx.onRelativeLookup,
				);
	}
	return await inspectScriptWithCwds(
		loaded.text,
		loaded.path,
		ctx.cwds,
		ctx.depth,
		ctx.env,
		ctx.onRelativeLookup,
	);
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
		return await inspectShellWithCwds(
			inline,
			ctx.cwds,
			ctx.depth + 1,
			ctx.env,
			ctx.onRelativeLookup,
		);
	}
	const loaded = scriptPath === undefined ? undefined : await loadScriptContent(scriptPath, ctx);
	return loaded === undefined
		? undefined
		: await inspectShellWithCwds(
				loaded.text,
				ctx.cwds,
				ctx.depth + 1,
				ctx.env,
				ctx.onRelativeLookup,
			);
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
			ctx.env,
			ctx.onRelativeLookup,
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	for (const scriptPath of scriptPaths) {
		const loaded = await loadScriptContent(scriptPath, ctx);
		if (loaded === undefined) {
			continue;
		}
		const hit = await inspectScriptWithCwds(
			loaded.text,
			scriptPath,
			ctx.cwds,
			ctx.depth,
			ctx.env,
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
			ctx.env,
			ctx.onRelativeLookup,
		);
		if (directHit !== undefined) {
			return directHit;
		}
	}
	if (parsed.argFile === undefined) {
		return undefined;
	}
	const loaded = await loadScriptContent(parsed.argFile, ctx);
	const combined = loaded === undefined ? undefined : buildXargsCommand(parsed, loaded.text);
	return combined === undefined
		? undefined
		: await inspectShellWithCwds(combined, ctx.cwds, ctx.depth + 1, ctx.env, ctx.onRelativeLookup);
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
		return await inspectShellWithCwds(
			args[0],
			ctx.cwds,
			ctx.depth + 1,
			ctx.env,
			ctx.onRelativeLookup,
		);
	}
	if (cmd === "eval" && args.length > 0) {
		return await inspectShellWithCwds(
			args.join(" "),
			ctx.cwds,
			ctx.depth + 1,
			ctx.env,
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
	env: TmuxGuardEnv,
	onRelativeLookup: (() => void) | undefined,
): readonly string[] => {
	if (chdirs.length === 0) {
		return baseCwds;
	}
	const bases = baseCwds.length > 0 ? baseCwds : [env.cwd];
	if (
		chdirs.some((dir) => !dir.startsWith("~") && bases.some((base) => !isAbsolutePath(dir, base)))
	) {
		onRelativeLookup?.();
	}
	return [...new Set(baseCwds.map((base) => applyChdirs(base, chdirs, env)))];
};

const inspectKillLookupCommand = (command: Command): string | undefined => {
	const rawItems = commandWords(command);
	const detail = unwrapCommandDetail(rawItems.map(argText));
	const rawCmd = detail.argv[0];
	if (rawCmd === undefined) {
		return undefined;
	}
	const head = pathBasename(rawCmd);
	if (head !== "pgrep" && head !== "pidof") {
		return undefined;
	}
	return inspectProcessLookup(head, detail.argv.slice(1));
};

/** Inspects command substitutions in `kill` arguments for pgrep/pidof targeting tmux. */
const inspectKillLookupExpansions = (args: readonly CommandArgument[]): string | undefined => {
	for (const item of args) {
		if (item.type !== "Word") {
			continue;
		}
		let hit: string | undefined;
		const visit = (node: SyntaxNode): void => {
			if (hit !== undefined) {
				return;
			}
			if (node.type === "Command") {
				hit = inspectKillLookupCommand(node);
				if (hit !== undefined) {
					return;
				}
			}
			forEachChild(node, visit);
		};
		forEachChild(item, visit);
		if (hit !== undefined) {
			return hit;
		}
	}
	return undefined;
};

/** Inspects a single parsed shell Command. */
const inspectSourceOperand = async (
	args: readonly string[],
	isLiteral: (index: number) => boolean,
	ctx: InspectContext,
): Promise<string | undefined> => {
	const operandIndex = args.findIndex((arg) => arg !== "--" && !arg.startsWith("-"));
	if (operandIndex < 0 || !isLiteral(operandIndex)) {
		return undefined;
	}
	const loaded = await loadScriptContent(args[operandIndex] ?? "", ctx);
	if (loaded === undefined || ctx.depth >= MAX_INSPECT_DEPTH) {
		return undefined;
	}
	return await inspectShellWithCwds(
		loaded.text,
		ctx.cwds,
		ctx.depth + 1,
		ctx.env,
		ctx.onRelativeLookup,
	);
};

const inspectResolvedCall = async (
	cmd: string,
	rawCmd: string,
	args: readonly string[],
	rawArgs: readonly CommandArgument[],
	ctx: InspectContext,
	isLiteral: (index: number) => boolean,
): Promise<string | undefined> => {
	if (cmd === "tmux") {
		return inspectTmuxArgs(args, isLiteral);
	}
	if (cmd === "pkill" || cmd === "killall") {
		return inspectProcessKill(cmd, args, isLiteral);
	}
	if (cmd === "kill") {
		return isSignalZeroProbe(cmd, args, isLiteral)
			? undefined
			: inspectKillLookupExpansions(rawArgs);
	}
	if (cmd === "source" || cmd === ".") {
		return await inspectSourceOperand(args, isLiteral, ctx);
	}
	if (SCRIPT_RUNNERS.has(cmd)) {
		return await inspectScriptRunnerCall(cmd, args, ctx);
	}
	const nestedHit = await inspectNestedShell(cmd, args, ctx);
	if (nestedHit !== undefined) {
		return nestedHit;
	}
	if (!rawCmd.includes("/") && !rawCmd.includes("\\")) {
		return undefined;
	}
	const loaded = await loadScriptContent(rawCmd, ctx);
	return loaded === undefined ? undefined : await inspectLoadedScript(loaded, ctx);
};

const inspectCall = async (command: Command, ctx: InspectContext): Promise<string | undefined> => {
	const rawItems = commandWords(command);
	const detail = unwrapCommandDetail(rawItems.map(argText));
	const callCtx: InspectContext = {
		...ctx,
		cwds: resolveCallCwds(ctx.cwds, detail.chdirs, ctx.env, ctx.onRelativeLookup),
	};
	if (detail.splitStrings.length > 0 && callCtx.depth < MAX_INSPECT_DEPTH) {
		const splitCmd = `env ${[...detail.splitStrings, ...detail.argv.map(shellQuoteToken)].join(" ")}`;
		const splitHit = await inspectShellWithCwds(
			splitCmd,
			callCtx.cwds,
			callCtx.depth + 1,
			callCtx.env,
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
	const cmd = pathBasename(rawCmd);
	const args = detail.argv.slice(1);
	const argsStart = rawItems.length - args.length;
	const isLiteral = (index: number): boolean => {
		const item = rawItems[argsStart + index];
		return item !== undefined && item.type === "Word" && isLiteralWord(item);
	};
	return await inspectResolvedCall(
		cmd,
		rawCmd,
		args,
		rawItems.slice(argsStart),
		callCtx,
		isLiteral,
	);
};

const extractXargsConsumer = (node: CommandNode): XargsParsed | undefined => {
	const unwrapped = unwrapCommand(nodeArgv(node));
	const head = unwrapped[0] === undefined ? "" : pathBasename(unwrapped[0]);
	return head === "xargs" ? parseXargsArgs(unwrapped.slice(1)) : undefined;
};

/** Resolves the unwrapped runner command only when it reads its program from stdin (no `-c`/`-e`/file operand). */
const resolveStdinRunner = (node: CommandNode): string | undefined => {
	const unwrapped = unwrapCommand(nodeArgv(node));
	const head = unwrapped[0] === undefined ? "" : pathBasename(unwrapped[0]);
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

const extractTeeTargets = (node: CommandNode): { targets: string[]; append: boolean } => {
	const unwrapped = unwrapCommand(nodeArgv(node));
	if (unwrapped[0] === undefined || pathBasename(unwrapped[0]) !== "tee") {
		return { targets: [], append: false };
	}
	return parseTeeArgs(unwrapped.slice(1));
};

const recordInlineFile = async (
	files: Map<string, string>,
	filePath: string,
	body: string,
	append: boolean,
	env: TmuxGuardEnv,
): Promise<void> => {
	if (!append) {
		files.set(filePath, body);
		return;
	}
	const base = files.get(filePath) ?? (await env.readScript(filePath, MAX_SCRIPT_BYTES));
	files.set(filePath, base === undefined ? body : `${base}\n${body}`);
};

/** Collects all heredoc/`printf`/`echo` bodies anywhere inside a pipeline's upstream producer subtree. */
const collectProducedBodies = (roots: readonly SyntaxNode[]): string[] => {
	const bodies: string[] = [];
	const visit = (node: SyntaxNode): void => {
		if (node.type === "Command") {
			const body = commandStdout(node) ?? lastStdinRedirectBody(node.redirects);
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

const recordTeeInlineFiles = async (
	files: Map<string, string>,
	pipeline: Pipeline,
	cwds: readonly string[],
	env: TmuxGuardEnv,
): Promise<void> => {
	for (let stageIndex = 1; stageIndex < pipeline.commands.length; stageIndex += 1) {
		const stage = pipeline.commands[stageIndex];
		if (stage === undefined) {
			continue;
		}
		const { targets, append } = extractTeeTargets(stage);
		if (targets.length === 0) {
			continue;
		}
		const bodies = collectProducedBodies(pipeline.commands.slice(0, stageIndex));
		if (bodies.length === 0) {
			continue;
		}
		const combined = bodies.join("\n");
		for (const cwd of cwds) {
			for (const target of targets) {
				await recordInlineFile(files, resolveTargetPath(cwd, target, env), combined, append, env);
			}
		}
	}
};

type RedirectOwner = Command | Redirected;
type ScopedRedirected = { readonly owner: RedirectOwner; readonly cwds: readonly string[] };
type ScopedCall = { readonly command: Command; readonly cwds: readonly string[] };
type ScopedPipeline = { readonly pipeline: Pipeline; readonly cwds: readonly string[] };

const producedBodyForOwner = (owner: RedirectOwner): string | undefined => {
	if (owner.type === "Command") {
		return commandStdout(owner) ?? lastStdinRedirectBody(owner.redirects);
	}
	const bodies = collectProducedBodies([owner.command]);
	return bodies.length > 0 ? bodies.join("\n") : lastStdinRedirectBody(owner.redirects);
};

/** Collects files created in-command via redirects or `tee` pipelines so later runners inspect them. */
const collectInlineFiles = async (
	redirected: readonly ScopedRedirected[],
	pipelines: readonly ScopedPipeline[],
	env: TmuxGuardEnv,
): Promise<Map<string, string>> => {
	const files = new Map<string, string>();
	for (const { owner, cwds } of redirected) {
		const redir = extractRedirectTarget(owner.redirects);
		const body = redir === undefined ? undefined : producedBodyForOwner(owner);
		if (redir !== undefined && body !== undefined) {
			for (const cwd of cwds) {
				await recordInlineFile(
					files,
					resolveTargetPath(cwd, redir.target, env),
					body,
					redir.append,
					env,
				);
			}
		}
	}
	for (const { pipeline, cwds } of pipelines) {
		await recordTeeInlineFiles(files, pipeline, cwds, env);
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
			ctx.env,
			ctx.onRelativeLookup,
		);
	}
	if (SHELL_RUNNERS.has(cmdName) && ctx.depth < MAX_INSPECT_DEPTH) {
		return await inspectShellWithCwds(body, ctx.cwds, ctx.depth + 1, ctx.env, ctx.onRelativeLookup);
	}
	return undefined;
};

const resolveRedirInput = async (
	redir: Redirection,
	ctx: InspectContext,
): Promise<{ body: string; label: string } | undefined> => {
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
		const loaded = await loadScriptContent(redir.target.value, ctx);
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
		: await inspectShellWithCwds(combined, ctx.cwds, ctx.depth + 1, ctx.env, ctx.onRelativeLookup);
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
		const input = await resolveRedirInput(redir, ctx);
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
		for (const body of collectProducedBodies(pipeline.commands.slice(0, stageIndex))) {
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

const nextCwdsForCommand = async (
	command: Command,
	cwds: readonly string[],
	keepFallback: boolean,
	env: TmuxGuardEnv,
): Promise<readonly string[] | undefined> => {
	const primary = cwds[0] ?? env.cwd;
	const nextCwd = resolveStaticCdTarget(command, primary, env);
	if (nextCwd === undefined) {
		return undefined;
	}
	const dirExists = await env.isDirectory(nextCwd);
	return keepFallback || !dirExists ? [...new Set([nextCwd, ...cwds])] : [nextCwd];
};

type AstEvent =
	| { readonly kind: "enterScope" }
	| { readonly kind: "exitScope" }
	| { readonly kind: "enterBranch" }
	| { readonly kind: "exitBranch" }
	| { readonly kind: "command"; readonly node: Command }
	| { readonly kind: "redirected"; readonly node: Redirected }
	| { readonly kind: "pipeline"; readonly node: Pipeline };

const flattenAstEvents = (
	ast: ParsedScript,
): { events: AstEvent[]; parseError: string | undefined } => {
	const events: AstEvent[] = [];
	let parseError: string | undefined;

	const recordNode = (node: SyntaxNode): void => {
		if (node.type === "Script" && parseError === undefined) {
			parseError = node.errors?.[0]?.message;
			return;
		}
		if (node.type === "Command") {
			events.push({ kind: "command", node });
		} else if (node.type === "Redirected" && node.redirects.length > 0) {
			events.push({ kind: "redirected", node });
		} else if (node.type === "Pipeline") {
			events.push({ kind: "pipeline", node });
		}
	};

	const visit = (node: SyntaxNode): void => {
		const scoped = isScopedSubshellNode(node);
		const branched = isBranchNode(node);
		if (scoped) {
			events.push({ kind: "enterScope" });
		}
		if (branched) {
			events.push({ kind: "enterBranch" });
		}
		recordNode(node);
		forEachChild(node, visit);
		if (branched) {
			events.push({ kind: "exitBranch" });
		}
		if (scoped) {
			events.push({ kind: "exitScope" });
		}
	};

	visit(ast);
	return { events, parseError };
};

type CollectedAst = {
	calls: ScopedCall[];
	redirected: ScopedRedirected[];
	pipelines: ScopedPipeline[];
	parseError: string | undefined;
};

const collectAstTargets = async (
	ast: ParsedScript,
	initialCwds: readonly string[],
	env: TmuxGuardEnv,
): Promise<CollectedAst> => {
	const { events, parseError } = flattenAstEvents(ast);
	const calls: ScopedCall[] = [];
	const redirected: ScopedRedirected[] = [];
	const pipelines: ScopedPipeline[] = [];
	const cwdStack: Array<readonly string[]> = [initialCwds];
	let branchDepth = 0;

	for (const event of events) {
		const cwds = cwdStack.at(-1) ?? initialCwds;
		if (event.kind === "enterScope") {
			cwdStack.push(cwds);
		} else if (event.kind === "exitScope") {
			cwdStack.pop();
		} else if (event.kind === "enterBranch") {
			branchDepth += 1;
		} else if (event.kind === "exitBranch") {
			branchDepth -= 1;
		} else if (event.kind === "redirected") {
			redirected.push({ owner: event.node, cwds });
		} else if (event.kind === "pipeline") {
			pipelines.push({ pipeline: event.node, cwds });
		} else {
			calls.push({ command: event.node, cwds });
			if (event.node.redirects.length > 0) {
				redirected.push({ owner: event.node, cwds });
			}
			const nextCwds = await nextCwdsForCommand(event.node, cwds, branchDepth > 0, env);
			if (nextCwds !== undefined) {
				cwdStack[cwdStack.length - 1] = nextCwds;
			}
		}
	}

	return { calls, redirected, pipelines, parseError };
};

const inspectParsedAst = async (
	ast: ParsedScript,
	cwds: readonly string[],
	depth: number,
	env: TmuxGuardEnv,
	onRelativeLookup?: () => void,
): Promise<{ hit: string | undefined; parseError: string | undefined }> => {
	const { calls, redirected, pipelines, parseError } = await collectAstTargets(ast, cwds, env);
	const inlineFiles = await collectInlineFiles(redirected, pipelines, env);
	const makeCtx = (scopedCwds: readonly string[]): InspectContext => ({
		cwds: scopedCwds,
		depth,
		inlineFiles,
		env,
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
		const hit = await inspectPipeline(pipeline, makeCtx(pipeCwds));
		if (hit !== undefined) {
			return { hit, parseError };
		}
	}
	return { hit: undefined, parseError };
};

export const inspectScriptWithCwds = async (
	source: string,
	label: string,
	cwds: readonly string[],
	depth: number,
	env: TmuxGuardEnv,
	onRelativeLookup?: () => void,
): Promise<string | undefined> =>
	await inspectScriptSourceWithShell(source, label, async (shellCmd) =>
		depth < MAX_INSPECT_DEPTH
			? await inspectShellWithCwds(shellCmd, cwds, depth + 1, env, onRelativeLookup)
			: undefined,
	);

const inspectShellWithCwds = async (
	command: string,
	cwds: readonly string[],
	depth: number,
	env: TmuxGuardEnv,
	onRelativeLookup?: () => void,
): Promise<string | undefined> =>
	FAST_TRIGGER_RE.test(command)
		? inspectTriggeredShell(command, cwds, depth, env, onRelativeLookup)
		: undefined;

const inspectTriggeredShell = async (
	command: string,
	cwds: readonly string[],
	depth: number,
	env: TmuxGuardEnv,
	onRelativeLookup?: () => void,
): Promise<string | undefined> => {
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
	const { hit, parseError } = await inspectParsedAst(ast, cwds, depth, env, onRelativeLookup);
	if (hit !== undefined) {
		return hit;
	}
	if (parseError !== undefined && FALLBACK_DANGER_RE.test(command)) {
		return `Blocked: unreadable command referencing tmux server termination (${parseError}). ${ADVICE}`;
	}
	return undefined;
};

/** Async portable entrypoint for Durable/Roam and custom execution environments. */
export async function inspectTriggeredShellAsync(
	command: string,
	options: InspectTriggeredShellOptions = {},
): Promise<string | undefined> {
	if (!FAST_TRIGGER_RE.test(command)) {
		return undefined;
	}
	const env = options.env ?? NO_FS_ENV;
	return await inspectTriggeredShell(
		command,
		options.cwds ?? [env.cwd],
		options.depth ?? 0,
		env,
		options.onRelativeLookup,
	);
}
