import type { Command, CommandArgument, WordPart } from "../roam/unbash.ts";
import { unwrapCommand } from "./tmux-guard-command.ts";
import { argText, commandWords, isStaticPathWord } from "./tmux-guard-script.ts";

type Arity = "one" | "repeated" | "unknown";

export type DynamicSearchArg = {
	readonly prefix: string;
	readonly suffix: string;
	readonly arity: Arity;
	readonly nonOption: boolean;
};

export type SearchArg = string | DynamicSearchArg;

const literalPart = (part: WordPart): string | undefined =>
	part.type === "Literal" || part.type === "SingleQuoted" || part.type === "AnsiCQuoted"
		? part.value
		: undefined;

function expansionArity(part: WordPart, quoted: boolean): Arity {
	switch (part.type) {
		case "Literal":
		case "SingleQuoted":
		case "AnsiCQuoted":
		case "ProcessSubstitution":
		case "ArithmeticExpansion":
			return "one";
		case "Glob":
			return "repeated";
		case "BraceExpansion":
		case "ExtendedGlob":
			return part.parts?.some((child) => expansionArity(child, quoted) === "unknown") === true
				? "unknown"
				: "repeated";
		case "CommandExpansion":
			return quoted ? "one" : "unknown";
		case "ParameterExpansion":
		case "SimpleExpansion":
			return quoted && !part.text.includes("@") ? "one" : "unknown";
		case "DoubleQuoted":
			return mergeArity(part.parts, true);
		case "LocaleString":
			return "unknown";
	}
}

function mergeArity(parts: readonly WordPart[], quoted: boolean): Arity {
	let arity: Arity = "one";
	for (const part of parts) {
		const next = expansionArity(part, quoted);
		if (next === "unknown") {
			return next;
		}
		if (next === "repeated") {
			arity = next;
		}
	}
	return arity;
}

function literalEdge(parts: readonly WordPart[], fromEnd = false): string {
	let edge = "";
	for (const part of fromEnd ? parts.toReversed() : parts) {
		const literal = literalPart(part);
		if (literal === undefined) {
			break;
		}
		edge = fromEnd ? literal + edge : edge + literal;
	}
	return edge;
}

function searchArg(word: CommandArgument): SearchArg {
	if (word.type !== "Word" || isStaticPathWord(word)) {
		return argText(word);
	}
	const parts = word.parts ?? [];
	const flat = parts.flatMap<WordPart>((part) =>
		part.type === "DoubleQuoted" ? part.parts : [part],
	);
	const prefix = literalEdge(flat);
	const first = flat[0];
	return {
		prefix,
		suffix: literalEdge(flat, true),
		arity: mergeArity(parts, false),
		nonOption:
			(prefix !== "" && !prefix.startsWith("-")) ||
			first?.type === "ProcessSubstitution" ||
			(first?.type === "BraceExpansion" &&
				/^\{[a-zA-Z0-9_./]+(?:,[a-zA-Z0-9_./]+)+\}$/.test(first.text)),
	};
}

// NUL cannot occur in executable argv. It keeps static option/assignment prefixes intact
// without turning the unknown remainder into a flag, value, or executable name.
export const projectSearchArg = (arg: SearchArg): string =>
	typeof arg === "string" ? arg : `${arg.prefix}\0`;

export function unwrapSearchArgv(argv: readonly SearchArg[]): readonly SearchArg[] {
	const unwrapped = unwrapCommand(argv.map(projectSearchArg), { literalInvocation: true });
	const start = argv.length - unwrapped.length;
	if (
		argv
			.slice(0, start)
			.some((arg) => typeof arg !== "string" && !/^[a-zA-Z_]\w*=/.test(arg.prefix))
	) {
		return [];
	}
	return argv.slice(start);
}

export const searchArgv = (command: Command): readonly SearchArg[] =>
	unwrapSearchArgv(commandWords(command).map(searchArg));

/** Return the arguments that are known without evaluating shell expansion. */
export function literalArgvPrefix(args: readonly SearchArg[]): string[] {
	const literal: string[] = [];
	for (const arg of args) {
		if (typeof arg !== "string") {
			break;
		}
		literal.push(arg);
	}
	return literal;
}
