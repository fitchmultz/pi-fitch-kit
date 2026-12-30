export const SHELL_RUNNERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
export const SCRIPT_RUNNERS: ReadonlySet<string> = new Set([
	"bun",
	"node",
	"deno",
	"tsx",
	"python",
	"python3",
	"ruby",
	"perl",
]);

const runnerInlineFlags = (runner: string): Set<string> =>
	new Set(runner.startsWith("python") ? ["-c"] : ["-e", "--eval", "-p", "--print"]);

const JS_RUNNER_SCRIPT_FLAGS = new Set(
	"-r --require --import --loader --experimental-loader --preload --test-reporter".split(" "),
);
const JS_RUNNER_VALUE_FLAGS = new Set(
	"--input-type --conditions -C --env-file --env-file-if-exists --config --tsconfig --icu-data-dir --disable-warning --inspect-port --openssl-config --redirect-warnings --test-reporter-destination --title --max-old-space-size".split(
		" ",
	),
);
const EMPTY_FLAGS = new Set<string>();
const RUNNER_SCRIPT_FLAG_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
	ruby: new Set(["-r"]),
};
const DENO_VALUE_FLAGS = new Set([
	"-c",
	"--config",
	"--import-map",
	"--cert",
	"--location",
	"--ext",
	"-L",
	"--log-level",
]);
const RUNNER_VALUE_FLAG_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
	python: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	python3: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	perl: new Set(["-I"]),
	ruby: new Set(["-I", "-C", "-E", "--encoding"]),
	deno: DENO_VALUE_FLAGS,
};
const scriptFlagsForRunner = (runner: string): ReadonlySet<string> =>
	RUNNER_SCRIPT_FLAG_MAP[runner] ??
	(RUNNER_VALUE_FLAG_MAP[runner] === undefined ? JS_RUNNER_SCRIPT_FLAGS : EMPTY_FLAGS);

interface RunnerParseState {
	inlineCodes: string[];
	extraScripts: string[];
	scriptPaths: string[];
}

interface RunnerFlagSets {
	inlineFlags: ReadonlySet<string>;
	scriptFlags: ReadonlySet<string>;
	valueFlags: ReadonlySet<string>;
}

const runnerArgResult = (
	state: RunnerParseState,
	mayReadStdin: boolean,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => ({
	inlineCodes: state.inlineCodes,
	scriptPaths: [...state.extraScripts, ...state.scriptPaths],
	mayReadStdin: state.inlineCodes.length === 0 && mayReadStdin,
});

const isUnknownFlag = (arg: string): boolean => arg !== "-" && !arg.includes("=");
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb|pl)$/i;

const finalizeDoubleDash = (
	state: RunnerParseState,
	next: string | undefined,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	if (next !== undefined && next !== "-") {
		state.scriptPaths.push(next);
		return runnerArgResult(state, false);
	}
	return runnerArgResult(state, true);
};

const consumeKnownFlag = (
	arg: string,
	next: string | undefined,
	flags: RunnerFlagSets,
	state: RunnerParseState,
): boolean => {
	if (flags.inlineFlags.has(arg)) {
		state.inlineCodes.push(next ?? "");
		return true;
	}
	if (flags.scriptFlags.has(arg)) {
		if (next !== undefined) {
			state.extraScripts.push(next);
		}
		return true;
	}
	return flags.valueFlags.has(arg);
};

const denoOperandIndex = (args: readonly string[], start: number): number => {
	let index = start;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined || !arg.startsWith("-") || arg === "-" || arg === "--") {
			break;
		}
		index += DENO_VALUE_FLAGS.has(arg) ? 2 : 1;
	}
	return index;
};

const runnerStartIndex = (runner: string, args: readonly string[], command: number): number =>
	(runner === "bun" || runner === "deno") && (args[command] === "run" || args[command] === "test")
		? command + 1
		: 0;

const parseDenoEvalArgs = (
	args: readonly string[],
	start: number,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	const index = denoOperandIndex(args, start);
	const code = args[index] === "--" ? args[index + 1] : args[index];
	return code !== undefined && code !== "-"
		? { inlineCodes: [code], scriptPaths: [], mayReadStdin: false }
		: { inlineCodes: [], scriptPaths: [], mayReadStdin: true };
};

const splitRunnerFlag = (arg: string, flags: RunnerFlagSets): [flag: string, attached?: string] => {
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		return eq < 0 ? [arg] : [arg.slice(0, eq), arg.slice(eq + 1)];
	}
	for (let index = 1; index < arg.length; index += 1) {
		const flag = `-${arg.charAt(index)}`;
		// -p can precede -e. Stop at the first option whose value owns the rest.
		if (
			((flag === "-c" || flag === "-e") && flags.inlineFlags.has(flag)) ||
			flags.scriptFlags.has(flag) ||
			flags.valueFlags.has(flag)
		) {
			return index + 1 === arg.length ? [flag] : [flag, arg.slice(index + 1)];
		}
	}
	return [arg];
};

const finishOperand = (
	state: RunnerParseState,
	arg: string,
	hadScriptCandidate: boolean,
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	if (!hadScriptCandidate || SCRIPT_EXT_RE.test(arg)) {
		state.scriptPaths.push(arg);
	}
	return runnerArgResult(state, false);
};

/** Extracts inline script code (`-e`, `--eval`, `-c`), candidate local script paths, and stdin mode from runner args. */
export const parseRunnerArgs = (
	runner: string,
	args: readonly string[],
): { inlineCodes: string[]; scriptPaths: string[]; mayReadStdin: boolean } => {
	const command = runner === "deno" ? denoOperandIndex(args, 0) : 0;
	if (runner === "deno" && args[command] === "eval") {
		return parseDenoEvalArgs(args, command + 1);
	}
	const state: RunnerParseState = { inlineCodes: [], extraScripts: [], scriptPaths: [] };
	const flags: RunnerFlagSets = {
		inlineFlags: runnerInlineFlags(runner),
		scriptFlags: scriptFlagsForRunner(runner),
		valueFlags: RUNNER_VALUE_FLAG_MAP[runner] ?? JS_RUNNER_VALUE_FLAGS,
	};
	let afterUnknownFlag = false;
	let hadScriptCandidate = false;
	for (let index = runnerStartIndex(runner, args, command); index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") {
			return finalizeDoubleDash(state, args[index + 1]);
		}
		if (arg === "-") {
			return runnerArgResult(state, true);
		}
		if (!arg.startsWith("-")) {
			if (!afterUnknownFlag) {
				return finishOperand(state, arg, hadScriptCandidate);
			}
			state.scriptPaths.push(arg);
			hadScriptCandidate = SCRIPT_EXT_RE.test(arg);
			afterUnknownFlag = false;
		} else {
			const [flag, attached] = splitRunnerFlag(arg, flags);
			const known = consumeKnownFlag(flag, attached ?? args[index + 1], flags, state);
			if (known && attached === undefined) {
				index += 1;
			}
			afterUnknownFlag = !known && isUnknownFlag(arg);
		}
	}
	return runnerArgResult(state, state.scriptPaths.length === 0);
};

const isShortFlagWith = (arg: string, letter: string): boolean =>
	arg.startsWith("-") && !arg.startsWith("--") && arg.includes(letter);

const SHELL_VALUE_FLAGS = new Set(["--rcfile", "--init-file"]);
const NAMED_SHELL_OPTION = /^[+-][a-zA-Z]*[oO][a-zA-Z]*$/;

const hasShellOptionArg = (arg: string): boolean =>
	SHELL_VALUE_FLAGS.has(arg) || NAMED_SHELL_OPTION.test(arg);

const isShellFlag = (arg: string): boolean => arg.startsWith("-") || arg.startsWith("+");

const resolveShellOperand = (
	arg: string | undefined,
	forceStdin: boolean,
): { inline: undefined; scriptPath: string | undefined } => ({
	inline: undefined,
	scriptPath: !forceStdin && arg !== "-" ? arg : undefined,
});

const shellNoexec = (arg: string, next: string | undefined, noexec: boolean): boolean =>
	/^[+-][a-zA-Z]*n/.test(arg) ||
	(NAMED_SHELL_OPTION.test(arg) && arg.includes("o") && next === "noexec")
		? arg.startsWith("-")
		: noexec;

/** Extracts `-c` inline command or positional script file from shell runner arguments. */
export const parseShellRunnerArgs = (
	args: readonly string[],
	{ executionOnly = false }: { executionOnly?: boolean } = {},
): { inline: string | undefined; scriptPath: string | undefined; runsCode?: false } => {
	let forceStdin = false;
	let commandString = false;
	let noexec = false;
	const report = { inline: undefined, scriptPath: undefined, runsCode: false } as const;
	const operand = (arg: string | undefined) => {
		if (noexec || (executionOnly && commandString && arg === undefined)) {
			return report;
		}
		return commandString
			? { inline: arg, scriptPath: undefined }
			: resolveShellOperand(arg, forceStdin);
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (executionOnly) {
			if (arg === "--help" || arg === "--version") {
				return report;
			}
			noexec = shellNoexec(arg, args[index + 1], noexec);
		}
		if (arg === "--" || arg === "-") {
			return operand(args[index + 1]);
		}
		commandString ||= isShortFlagWith(arg, "c");
		if (isShortFlagWith(arg, "s")) {
			forceStdin = true;
		}
		if (hasShellOptionArg(arg)) {
			index += 1;
		} else if (!isShellFlag(arg)) {
			return operand(arg);
		}
	}
	return operand(undefined);
};

/** Extracts output paths and append mode (`-a` / `--append`) from `tee` arguments. */
export const parseTeeArgs = (args: readonly string[]): { targets: string[]; append: boolean } => {
	const targets: string[] = [];
	let append = false;
	let afterDoubleDash = false;
	for (const arg of args) {
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-")) {
			if (arg === "--append" || isShortFlagWith(arg, "a")) {
				append = true;
			}
			continue;
		}
		targets.push(arg);
	}
	return { targets, append };
};
