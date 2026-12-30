import {
	type Command,
	type CommandNode,
	type SyntaxNode,
	forEachChild,
	parse,
} from "../roam/unbash.ts";
import {
	type DynamicSearchArg,
	literalArgvPrefix,
	projectSearchArg,
	type SearchArg,
	searchArgv,
	unwrapSearchArgv,
} from "./search-guard-argv.ts";
import { pathBasename } from "./tmux-guard-paths.ts";
import { parseShellRunnerArgs, SHELL_RUNNERS } from "./tmux-guard-runners.ts";
import {
	buildXargsCommand,
	commandStdout,
	commandWords,
	isLiteralWord,
	isStdinRedirect,
	lastStdinRedirectBody,
	shellQuoteToken,
} from "./tmux-guard-script.ts";
import { parseXargsArgs } from "./tmux-guard-xargs.ts";

const GREPS = new Set(["grep", "egrep", "fgrep", "rgrep"]);
const GREP_SHORT_VALUES = "ABCDefdm";
const GREP_SHORT_SWITCHES = "0123456789abchilnopqsuvwxyzEFGHIJLMOPSTUXZ";
const GREP_LONG_VALUES = new Set(
	"after-context before-context binary-files context devices directories exclude exclude-dir exclude-from file group-separator include include-dir label max-count regexp".split(
		" ",
	),
);
const GREP_LONG_SWITCHES = new Set(
	"basic-regexp binary byte-offset bz2decompress count decompress dereference-recursive extended-regexp files-with-matches files-without-match fixed-strings ignore-case initial-tab invert-match line-buffered line-number line-regexp lzma mmap no-filename no-group-separator no-ignore-case no-messages null null-data only-matching perl-regexp quiet recursive silent text with-filename word-regexp xz".split(
		" ",
	),
);
const GREP_ADVICE =
	"Blocked: recursive grep. Nothing ran. Use the native grep tool, or rg in a shell pipeline.";
const FIND_ADVICE =
	"Blocked: recursive find. Nothing ran. Use the native find tool, or fd in a shell pipeline.";

type GrepOptions = { recursive: boolean; hasPatternOption: boolean };

const grepOptionValue = (arg: SearchArg | undefined): string | undefined =>
	arg !== undefined &&
	(typeof arg === "string" || arg.arity === "one" || (arg.arity === "repeated" && arg.nonOption))
		? projectSearchArg(arg)
		: undefined;

function grepLongOption(
	arg: string,
	options: GrepOptions,
	next: SearchArg | undefined,
): number | undefined {
	const equals = arg.indexOf("=");
	const name = arg.slice(2, equals < 0 ? undefined : equals);
	if (name === "color" || name === "colour") {
		return 1;
	}
	if (GREP_LONG_VALUES.has(name)) {
		const value = equals < 0 ? grepOptionValue(next) : arg.slice(equals + 1);
		if (value === undefined) {
			return undefined;
		}
		if (name === "directories") {
			options.recursive = value === "recurse";
		}
		options.hasPatternOption ||= name === "regexp" || name === "file";
		return equals < 0 ? 2 : 1;
	}
	// Unknown or abbreviated options may consume the next word. Don't mistake it for a flag.
	if (equals >= 0 || !GREP_LONG_SWITCHES.has(name)) {
		return undefined;
	}
	options.recursive ||= name === "recursive" || name === "dereference-recursive";
	return 1;
}

/** A value-taking short option owns the rest of its cluster, or the next argv word. */
function grepShortOptions(
	arg: string,
	options: GrepOptions,
	next: SearchArg | undefined,
): number | undefined {
	for (let j = 1; j < arg.length; j += 1) {
		const option = arg.charAt(j);
		if (GREP_SHORT_VALUES.includes(option)) {
			const attached = j + 1 < arg.length;
			const value = attached ? arg.slice(j + 1) : grepOptionValue(next);
			if (value === undefined) {
				return undefined;
			}
			if (option === "d") {
				options.recursive = value === "recurse";
			}
			options.hasPatternOption ||= option === "e" || option === "f";
			return attached ? 1 : 2;
		}
		if (option === "r" || option === "R") {
			options.recursive = true;
		} else if (!GREP_SHORT_SWITCHES.includes(option)) {
			return undefined;
		}
	}
	return 1;
}

const isGrepOperand = (word: SearchArg): boolean =>
	typeof word === "string" || word.nonOption || word.suffix.includes("/");

function recursiveGrep(args: readonly SearchArg[], recursiveByDefault: boolean): boolean {
	const options: GrepOptions = { recursive: recursiveByDefault, hasPatternOption: false };
	const operands: SearchArg[] = [];
	for (let i = 0; i < args.length;) {
		const word = args[i] ?? "";
		if (typeof word !== "string" && word.arity === "unknown") {
			return false;
		}
		const arg = projectSearchArg(word);
		if (arg === "--") {
			operands.push(...args.slice(i + 1));
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			if (!isGrepOperand(word)) {
				return false;
			}
			operands.push(word);
			i += 1;
			continue;
		}
		const step = arg.startsWith("--")
			? grepLongOption(arg, options, args[i + 1])
			: grepShortOptions(arg, options, args[i + 1]);
		if (step === undefined) {
			return false;
		}
		i += step;
	}
	const { recursive, hasPatternOption } = options;
	const firstFile = hasPatternOption ? 0 : 1;
	return (
		recursive &&
		operands.length >= firstFile &&
		(operands.length === firstFile || operands.slice(firstFile).some((file) => file !== "-"))
	);
}

const FIND_ACTIONS = new Set([
	"-delete",
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-fls",
	"-fprint",
	"-fprint0",
	"-fprintf",
]);
const FIND_VALUES = new Set(
	"-D -f -Bmin -Bnewer -Btime -amin -anewer -atime -cmin -cnewer -context -ctime -files0-from -flags -fstype -gid -group -ilname -iname -inum -ipath -iregex -iwholename -links -lname -mmin -mnewer -mtime -name -newer -path -perm -printf -regex -regextype -samefile -size -type -uid -used -user -wholename -xattrname -xtype".split(
		" ",
	),
);

const FIND_EXEMPT = new Set([...FIND_ACTIONS, "--help", "--version"]);
const FIND_CONTROL = [...FIND_EXEMPT, "-maxdepth", "-prune"];
const FIND_PRE_PATH_FLAGS = new Set(["-H", "-L", "-P", "-E", "-X", "-s", "-x", "-d"]);
const FIND_PRE_PATH_VALUES = new Set(["-D", "-f"]);

function canAlterFindWalk(arg: DynamicSearchArg): boolean {
	return (
		arg.arity === "unknown" ||
		(!arg.nonOption &&
			FIND_CONTROL.some((flag) => flag.startsWith(arg.prefix) && flag.endsWith(arg.suffix)))
	);
}

const isFindValue = (arg: SearchArg | undefined): boolean =>
	typeof arg === "string" || (arg !== undefined && (arg.arity === "one" || !canAlterFindWalk(arg)));

const isFindStartingPath = (arg: SearchArg | undefined): boolean =>
	typeof arg === "string"
		? arg !== "!" && arg !== "(" && arg !== "," && (arg === "-" || !arg.startsWith("-"))
		: arg !== undefined && arg.nonOption;

function findExpressionStart(args: readonly SearchArg[]): {
	readonly index: number;
	readonly depthFirst: boolean;
} {
	let i = 0;
	let depthFirst = false;
	while (i < args.length) {
		const arg = args[i];
		if (typeof arg !== "string") {
			break;
		}
		if (arg === "--") {
			i += 1;
			break;
		}
		if (FIND_PRE_PATH_FLAGS.has(arg) || /^-O[0-3]$/.test(arg)) {
			depthFirst ||= arg === "-d";
			i += 1;
		} else if (FIND_PRE_PATH_VALUES.has(arg)) {
			i += 2;
		} else {
			break;
		}
	}
	while (i < args.length && isFindStartingPath(args[i])) {
		i += 1;
	}
	return { index: i, depthFirst };
}

const parseFindDepth = (arg: SearchArg | undefined): number | undefined =>
	typeof arg === "string" && /^\+?\d+$/.test(arg) ? Number(arg) : undefined;

const findTakesValue = (arg: string): boolean =>
	FIND_VALUES.has(arg) || /^-newer[Bacmt]{2}$/.test(arg);

function parseFindDepthOption(
	flag: "-maxdepth" | "-mindepth",
	depth: SearchArg | undefined,
	state: { minDepth: number; maxDepth: number },
): boolean {
	const parsed = parseFindDepth(depth);
	if (flag === "-maxdepth") {
		if (parsed === undefined) {
			return false;
		}
		state.maxDepth = parsed;
		return true;
	}
	if (!isFindValue(depth)) {
		return false;
	}
	state.minDepth = parsed ?? Infinity;
	return true;
}

function recursiveFind(args: readonly SearchArg[]): boolean {
	const start = findExpressionStart(args);
	const leadingPrune = args[start.index] === "-prune";
	let depthFirst = start.depthFirst;
	const state = { minDepth: 0, maxDepth: Infinity };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (typeof arg !== "string") {
			if (canAlterFindWalk(arg)) {
				return false;
			}
			continue;
		}
		if (FIND_EXEMPT.has(arg)) {
			return false;
		}
		if (arg === "-depth") {
			depthFirst = true;
		} else if (arg === "-maxdepth" || arg === "-mindepth") {
			if (!parseFindDepthOption(arg, args[++i], state)) {
				return false;
			}
		} else if (findTakesValue(arg) && !isFindValue(args[++i])) {
			return false;
		}
	}
	return state.maxDepth > 1 && !(leadingPrune && !depthFirst && state.minDepth <= 1);
}

function staticStdin(command: Command): string | undefined {
	const redirect = command.redirects.findLast(isStdinRedirect);
	if (redirect?.type === "HereString" && redirect.target && isLiteralWord(redirect.target)) {
		return lastStdinRedirectBody(command.redirects);
	}
	if (redirect?.type === "HereDoc") {
		const { parts } = redirect.body;
		if (parts?.every((part) => part.type === "Literal") === true) {
			return parts.map((part) => part.value).join("");
		}
		if (parts === undefined) {
			return lastStdinRedirectBody(command.redirects);
		}
	}
	return undefined;
}

/** Only follow pipes whose producer has known, literal stdout. */
function staticProducerOutput(producer: CommandNode | undefined): string | undefined {
	if (
		producer?.type !== "Command" ||
		producer.redirects.some((redirect) => !isStdinRedirect(redirect)) ||
		!commandWords(producer).every((word) => word.type === "Word" && isLiteralWord(word))
	) {
		return undefined;
	}
	const [head, ...args] = literalArgvPrefix(searchArgv(producer));
	switch (pathBasename(head ?? "")) {
		case "cat":
			return args.every((arg) => arg === "-" || arg === "--" || arg === "-u")
				? staticStdin(producer)
				: undefined;
		case "echo":
			return args.every((arg) => !arg.includes("\\")) ? commandStdout(producer) : undefined;
		case "printf": {
			const format = args[args[0] === "--" ? 1 : 0];
			return format !== undefined &&
				(!format.startsWith("-") || args[0] === "--") &&
				!/%(?![sb%])/.test(format.replaceAll("%%", "")) &&
				args.every((arg) => !/\\(?:[^nrt'"\\]|$)/.test(arg))
				? commandStdout(producer)
				: undefined;
		}
		default:
			return undefined;
	}
}

const staticInput = (command: Command, producer: CommandNode | undefined): string | undefined =>
	command.redirects.some(isStdinRedirect) ? staticStdin(command) : staticProducerOutput(producer);

const XARGS_NON_PLAIN_FLAG = /^--(?:help|version|null|delimiter|eof)(?:=|$)|^-[oprtx]*[0dEeJ]/;
const XARGS_BATCH_FLAG = /^--(?:max-args|max-lines)(?:=|$)|^-[oprtx]*[Lln]/;

function xargsScript(
	args: readonly SearchArg[],
	command: Command,
	producer: CommandNode | undefined,
): string | undefined {
	const literal = literalArgvPrefix(args);
	if (literal.length !== args.length) {
		return undefined;
	}
	const parsed = parseXargsArgs(literal);
	const flags = literal.slice(0, literal.length - parsed.targetArgv.length);
	if (
		parsed.targetArgv.length === 0 ||
		parsed.argFile !== undefined ||
		flags.some((arg) => XARGS_NON_PLAIN_FLAG.test(arg))
	) {
		return undefined;
	}
	const input = staticInput(command, producer);
	if (input !== undefined) {
		const mayBatch =
			parsed.replaceStr !== undefined || flags.some((arg) => XARGS_BATCH_FLAG.test(arg));
		// The shared builder makes one argv from plain words, not multiple xargs invocations.
		return /['"\\\0]/.test(input) || (mayBatch && /\S\s+\S/.test(input))
			? undefined
			: buildXargsCommand(parsed, input);
	}
	return producer === undefined && !command.redirects.some(isStdinRedirect)
		? xargsTemplateScript(parsed.targetArgv, parsed.replaceStr)
		: undefined;
}

function xargsTemplateScript(
	target: readonly string[],
	replacement: string | undefined,
): string | undefined {
	// With -I and no literal input, inspect a fixed search template with a whole-argument slot.
	const [executable] = unwrapSearchArgv(target);
	if (
		replacement === undefined ||
		typeof executable !== "string" ||
		executable.includes(replacement)
	) {
		return undefined;
	}
	const head = pathBasename(executable);
	return (head === "find" || GREPS.has(head)) &&
		target.every((arg) => !arg.includes(replacement) || arg === replacement)
		? target.map(shellQuoteToken).join(" ")
		: undefined;
}

function nestedScript(
	command: Command,
	head: string,
	args: readonly SearchArg[],
	producer: CommandNode | undefined,
): string | undefined {
	if (head === "xargs") {
		return xargsScript(args, command, producer);
	}
	const literal = literalArgvPrefix(args);
	if (head === "eval") {
		return literal.length === args.length
			? (literal[0] === "--" ? literal.slice(1) : literal).join(" ")
			: undefined;
	}
	if (!SHELL_RUNNERS.has(head)) {
		return undefined;
	}
	const { inline, scriptPath, runsCode } = parseShellRunnerArgs(literal, { executionOnly: true });
	if (runsCode === false) {
		return undefined;
	}
	if (inline !== undefined || scriptPath !== undefined) {
		return inline;
	}
	return literal.length === args.length ? staticInput(command, producer) : undefined;
}

/** Inspect only commands represented in the AST, including literal scripts passed to shells. */
export function inspectTriggeredSearchCommand(command: string): string | undefined {
	const scripts = new Set([command]);
	let reason: string | undefined;
	const visit = (node: SyntaxNode, producer?: CommandNode): void => {
		if (reason !== undefined) {
			return;
		}
		if (node.type === "Pipeline") {
			for (const [index, stage] of node.commands.entries()) {
				visit(stage, node.commands[index - 1]);
			}
			return;
		}
		if (node.type === "Command") {
			const [executable, ...args] = searchArgv(node);
			const head = typeof executable === "string" ? pathBasename(executable) : "";
			if (GREPS.has(head) && recursiveGrep(args, head === "rgrep")) {
				reason = GREP_ADVICE;
			} else if (head === "find" && recursiveFind(args)) {
				reason = FIND_ADVICE;
			} else {
				const script = nestedScript(node, head, args, producer);
				if (script !== undefined) {
					scripts.add(script);
				}
			}
		}
		forEachChild(node, visit);
	};
	for (const script of scripts) {
		try {
			const ast = parse(script);
			if ((ast.errors?.length ?? 0) === 0) {
				visit(ast);
			}
		} catch {
			// Unreadable source is not evidence of a recursive search.
		}
		if (reason !== undefined) {
			return reason;
		}
	}
	return undefined;
}
