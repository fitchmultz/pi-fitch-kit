import { pathBasename } from "./tmux-guard-paths.ts";

const SIMPLE_WRAPPERS = new Set(["command", "builtin", "nohup"]);
const EXEC_VALUE_FLAGS = new Set(["-a"]);
const SUDO_VALUE_FLAGS = new Set(
	"-C --close-from -D --chdir -R --chroot -T --command-timeout -U --other-user -c --login-class -g --group -h --host -p --prompt -r --role -t --type -u --user".split(
		" ",
	),
);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const SANDBOX_VALUE_FLAGS = new Set(["-D", "-f", "-p"]);

export interface UnwrappedCommand {
	readonly argv: readonly string[];
	readonly chdirs: readonly string[];
	readonly splitStrings: readonly string[];
}

export const flagStep = (arg: string, valueFlags: ReadonlySet<string>): number => {
	if (valueFlags.has(arg)) {
		return 2;
	}
	if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
		for (let i = 1; i < arg.length; i += 1) {
			if (valueFlags.has(`-${arg[i] ?? ""}`)) {
				return i + 1 < arg.length ? 1 : 2;
			}
		}
	}
	return 1;
};

const isHelpOrVersion = (arg: string): boolean => arg === "--help" || arg === "--version";

/** Skips flags before a wrapped command, consuming option values for flags in `valueFlags`. */
const skipFlagsWithValues = (
	args: readonly string[],
	valueFlags: ReadonlySet<string>,
	stopOnReport = false,
): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		if (arg.startsWith("-") && arg !== "-") {
			if (stopOnReport && isHelpOrVersion(arg)) {
				return [];
			}
			index += flagStep(arg, valueFlags);
			continue;
		}
		break;
	}
	return args.slice(index);
};

const consumeEnvShortCluster = (
	arg: string,
	next: string | undefined,
	chdirs: string[],
	splitStrings: string[],
): number => {
	for (let index = 1; index < arg.length; index += 1) {
		const option = arg[index];
		const rest = arg.slice(index + 1);
		if (option === "C" || option === "S") {
			const value = rest.length > 0 ? rest : next;
			if (value !== undefined) {
				if (option === "C") {
					chdirs.push(value);
				} else {
					splitStrings.push(value);
				}
			}
			return rest.length > 0 ? 1 : 2;
		}
		if (option === "u" || option === "P") {
			return rest.length > 0 ? 1 : 2;
		}
	}
	return 1;
};

const consumeEnvFlag = (
	arg: string,
	next: string | undefined,
	chdirs: string[],
	splitStrings: string[],
): number | undefined => {
	if (arg.startsWith("--")) {
		if (arg === "--chdir") {
			if (next !== undefined) {
				chdirs.push(next);
			}
			return 2;
		}
		if (arg === "--split-string") {
			if (next !== undefined) {
				splitStrings.push(next);
			}
			return 2;
		}
		if (arg.startsWith("--chdir=")) {
			chdirs.push(arg.slice("--chdir=".length));
			return 1;
		}
		if (arg.startsWith("--split-string=")) {
			splitStrings.push(arg.slice("--split-string=".length));
			return 1;
		}
		if (arg === "--unset") {
			return 2;
		}
		return arg.startsWith("--unset=") ? 1 : undefined;
	}
	if (arg.startsWith("-") && arg !== "-") {
		return consumeEnvShortCluster(arg, next, chdirs, splitStrings);
	}
	return undefined;
};

const unwrapEnvLayer = (
	args: readonly string[],
	chdirs: string[],
	splitStrings: string[],
	stopOnReport: boolean,
): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		if (stopOnReport && isHelpOrVersion(arg)) {
			return [];
		}
		const consumed = consumeEnvFlag(arg, args[index + 1], chdirs, splitStrings);
		if (consumed !== undefined) {
			index += consumed;
			continue;
		}
		if ((arg.startsWith("-") && arg !== "-") || /^[A-Za-z_]\w*=/.test(arg)) {
			index += 1;
			continue;
		}
		break;
	}
	return args.slice(index);
};

const sudoFlagStep = (arg: string, next: string | undefined, chdirs: string[]): number => {
	if (arg === "--chdir") {
		if (next !== undefined) {
			chdirs.push(next);
		}
		return 2;
	}
	if (arg.startsWith("--chdir=")) {
		chdirs.push(arg.slice("--chdir=".length));
		return 1;
	}
	if (arg.startsWith("-") && !arg.startsWith("--") && arg !== "-") {
		for (let index = 1; index < arg.length; index += 1) {
			const option = arg.charAt(index);
			if (!SUDO_VALUE_FLAGS.has(`-${option}`)) {
				continue;
			}
			const rest = arg.slice(index + 1);
			const value = rest.length > 0 ? rest : next;
			if (option === "D" && value !== undefined) {
				chdirs.push(value);
			}
			return rest.length > 0 ? 1 : 2;
		}
		return 1;
	}
	return flagStep(arg, SUDO_VALUE_FLAGS);
};

const unwrapSudoLayer = (args: readonly string[], chdirs: string[]): readonly string[] => {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return args.slice(index + 1);
		}
		if (arg.startsWith("-") && arg !== "-") {
			index += sudoFlagStep(arg, args[index + 1], chdirs);
			continue;
		}
		if (/^[A-Za-z_]\w*=/.test(arg)) {
			index += 1;
			continue;
		}
		break;
	}
	return args.slice(index);
};

const unwrapOneLayer = (
	head: string,
	rest: readonly string[],
	chdirs: string[],
	splitStrings: string[],
	literalInvocation: boolean,
): readonly string[] | undefined => {
	if (SIMPLE_WRAPPERS.has(head)) {
		return skipFlagsWithValues(rest, new Set(), literalInvocation && head === "nohup");
	}
	if (head === "exec") {
		return skipFlagsWithValues(rest, EXEC_VALUE_FLAGS);
	}
	if (head === "env") {
		return unwrapEnvLayer(rest, chdirs, splitStrings, literalInvocation);
	}
	if (head === "sudo") {
		return unwrapSudoLayer(rest, chdirs);
	}
	if (head === "timeout") {
		return skipFlagsWithValues(rest, TIMEOUT_VALUE_FLAGS, literalInvocation).slice(1);
	}
	if (head === "nice") {
		return skipFlagsWithValues(rest, NICE_VALUE_FLAGS, literalInvocation);
	}
	if (head === "sandbox-exec") {
		return skipFlagsWithValues(rest, SANDBOX_VALUE_FLAGS);
	}
	return undefined;
};

/** Unwraps command wrappers while preserving `env`/`sudo` chdir and `env -S` split-string options. */
export const unwrapCommandDetail = (
	argv: readonly string[],
	{ literalInvocation = false }: { literalInvocation?: boolean } = {},
): UnwrappedCommand => {
	let current = argv;
	const chdirs: string[] = [];
	const splitStrings: string[] = [];
	while (current.length > 0) {
		const head = pathBasename(current[0] ?? "");
		const args = current.slice(1);
		if (literalInvocation && wrapperDoesNotRunCommand(head, args)) {
			return { argv: [], chdirs, splitStrings };
		}
		const next = unwrapOneLayer(head, args, chdirs, splitStrings, literalInvocation);
		if (next === undefined) {
			return { argv: current, chdirs, splitStrings };
		}
		current = next;
		if (literalInvocation && splitStrings.length > 0) {
			return { argv: [], chdirs, splitStrings };
		}
	}
	return { argv: current, chdirs, splitStrings };
};

const sudoHasNonExecutingMode = (args: readonly string[]): boolean => {
	for (let i = 0; i < args.length;) {
		const option = args[i] ?? "";
		if (option === "--" || !option.startsWith("-")) {
			return false;
		}
		if (option.startsWith("--")) {
			if (/^--(?:edit|help|list|validate|version)$/.test(option)) {
				return true;
			}
		} else {
			for (const flag of option.slice(1)) {
				if ("elvV".includes(flag)) {
					return true;
				}
				if (SUDO_VALUE_FLAGS.has(`-${flag}`)) {
					break;
				}
			}
		}
		i += sudoFlagStep(option, args[i + 1], []);
	}
	return false;
};

const wrapperDoesNotRunCommand = (head: string, args: readonly string[]): boolean => {
	if (head === "command") {
		for (const option of args) {
			if (option === "--" || !option.startsWith("-")) {
				break;
			}
			if (/[vV]/.test(option)) {
				return true;
			}
		}
	}
	return head === "sudo" && sudoHasNonExecutingMode(args);
};

/** Strips transparent command wrappers like `env`, `exec`, `command`, `timeout`, `nice`, `sudo`. */
export const unwrapCommand = (
	argv: readonly string[],
	options?: Parameters<typeof unwrapCommandDetail>[1],
): readonly string[] => unwrapCommandDetail(argv, options).argv;
