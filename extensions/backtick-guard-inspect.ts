import {
	type ArithmeticCommandExpansion,
	type Command,
	type CommandNode,
	type CommandExpansionPart,
	type SyntaxNode,
	forEachChild,
	parse,
} from "../roam/unbash.ts";
import { unwrapCommand } from "./tmux-guard-command.ts";
import { pathBasename } from "./tmux-guard-paths.ts";
import { parseShellRunnerArgs, SHELL_RUNNERS } from "./tmux-guard-runners.ts";
import {
	argText,
	commandStdout,
	commandWords,
	hasStdinRedirect,
	hasStdoutWriteRedirect,
	lastStdinRedirectBody,
} from "./tmux-guard-script.ts";

// Longest substitution text quoted in a refusal; a span between two stray backticks can be long.
const MAX_QUOTED_CHARS = 80;

const ADVICE =
	"Nothing ran. For a real substitution write $(...). To pass text that contains backticks, put the text in a file (a quoted heredoc, <<'EOF', keeps backticks literal) and pass the file, for example with --body-file.";

const isBacktickExpansion = (
	node: SyntaxNode,
): node is CommandExpansionPart | ArithmeticCommandExpansion =>
	(node.type === "CommandExpansion" || node.type === "ArithmeticCommandExpansion") &&
	node.text.startsWith("`");

const shellCommandScript = (command: Command, producer?: CommandNode): string | undefined => {
	const argv = unwrapCommand(commandWords(command).map(argText));
	const head = pathBasename(argv[0] ?? "");
	const args = argv.slice(1);
	if (head === "eval") {
		return args.join(" ");
	}
	if (!SHELL_RUNNERS.has(head)) {
		return undefined;
	}
	const { inline, scriptPath } = parseShellRunnerArgs(args);
	if (inline !== undefined || scriptPath !== undefined) {
		return inline;
	}
	if (hasStdinRedirect(command.redirects)) {
		return lastStdinRedirectBody(command.redirects);
	}
	return producer?.type === "Command" && !hasStdoutWriteRedirect(producer.redirects)
		? commandStdout(producer)
		: undefined;
};

type ParsedShell = {
	readonly found: string[];
	readonly parseError: string | undefined;
	readonly nested: string[];
};

const parseShell = (command: string): ParsedShell => {
	const ast = parse(command);
	const found: string[] = [];
	const nested: string[] = [];
	let parseError: string | undefined;
	const visit = (node: SyntaxNode, producer?: CommandNode): void => {
		if (node.type === "Script" && parseError === undefined) {
			parseError = node.errors?.[0]?.message;
		}
		if (isBacktickExpansion(node)) {
			found.push(node.text);
			return;
		}
		if (node.type === "Pipeline") {
			for (const [index, stage] of node.commands.entries()) {
				visit(stage, node.commands[index - 1]);
			}
			return;
		}
		if (node.type === "Command") {
			const script = shellCommandScript(node, producer);
			if (script !== undefined) {
				nested.push(script);
			}
		}
		forEachChild(node, visit);
	};
	visit(ast);
	return { found, parseError, nested };
};

const unreadableMessage = (message: string): string =>
	`Blocked: unreadable command with a backtick. The bash parser stopped (${message}), so a backtick command substitution cannot be ruled out. ${ADVICE}`;

const foundMessage = (text: string, more: number): string => {
	const quoted =
		text.length > MAX_QUOTED_CHARS ? `${text.slice(0, MAX_QUOTED_CHARS).toWellFormed()}…` : text;
	const suffix = more > 0 ? ` (and ${more} more)` : "";
	return `Blocked: backtick command substitution. The shell would run ${quoted}${suffix} as a command and paste its output into this one. ${ADVICE}`;
};

/** Why the shell must not run this command, or undefined when it may. */
export function inspectBacktickCommand(command: string): string | undefined {
	if (!command.includes("`")) {
		return undefined;
	}
	// Set iteration visits newly added nested scripts once, in discovery order.
	const scripts = new Set([command]);
	for (const script of scripts) {
		let parsed: ParsedShell;
		try {
			parsed = parseShell(script);
		} catch (error) {
			// Bash runs the lines before a syntax error, so an unread command is not a safe one.
			return unreadableMessage(error instanceof Error ? error.message : String(error));
		}
		const [first, ...others] = parsed.found;
		if (first !== undefined) {
			return foundMessage(first, others.length);
		}
		if (parsed.parseError !== undefined) {
			// Bash runs the lines before a syntax error, so an unread command is not a safe one.
			return unreadableMessage(parsed.parseError);
		}
		for (const nested of parsed.nested) {
			if (nested.includes("`")) {
				scripts.add(nested);
			}
		}
	}
	return undefined;
}
