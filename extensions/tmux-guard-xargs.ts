const XARGS_VALUE_FLAGS = new Set(
	"-I -J -L -n -P -s -d -a -E -R -S --arg-file --delimiter --eof --max-args --max-lines --max-procs --max-chars --process-slot-var".split(
		" ",
	),
);

export interface XargsParsed {
	readonly targetArgv: readonly string[];
	readonly argFile: string | undefined;
	readonly replaceStr: string | undefined;
}

const parseInlineOptionValue = (
	arg: string,
	shortPrefix: string,
	longPrefix: string,
): string | undefined => {
	if (arg.startsWith(shortPrefix) && arg.length > shortPrefix.length) {
		return arg.slice(shortPrefix.length);
	}
	if (arg.startsWith(longPrefix)) {
		return arg.slice(longPrefix.length);
	}
	return undefined;
};

type XargsFlagStep = {
	readonly step: number;
	readonly argFile?: string;
	readonly replaceStr?: string;
};

const parseXargsReplaceFlag = (
	arg: string,
	next: string | undefined,
): XargsFlagStep | undefined => {
	if (arg === "-I") {
		return { step: 2, replaceStr: next ?? "{}" };
	}
	if (arg === "-i" || arg === "--replace") {
		return { step: 1, replaceStr: "{}" };
	}
	const inlineUpper = parseInlineOptionValue(arg, "-I", "--replace=");
	if (inlineUpper !== undefined) {
		return { step: 1, replaceStr: inlineUpper.length > 0 ? inlineUpper : "{}" };
	}
	if (arg.startsWith("-i") && arg.length > 2) {
		return { step: 1, replaceStr: arg.slice(2) };
	}
	return undefined;
};

const consumeXargsFlag = (arg: string, next: string | undefined): XargsFlagStep => {
	if (arg === "-a" || arg === "--arg-file") {
		return { step: 2, ...(next === undefined ? {} : { argFile: next }) };
	}
	const inlineArgFile = parseInlineOptionValue(arg, "-a", "--arg-file=");
	if (inlineArgFile !== undefined) {
		return { step: 1, argFile: inlineArgFile };
	}
	const replaceStep = parseXargsReplaceFlag(arg, next);
	if (replaceStep !== undefined) {
		return replaceStep;
	}
	if (/^-[0prt]+[IJLnPsdaERS]$/.test(arg)) {
		const tail = `-${arg.at(-1) ?? ""}`;
		return consumeXargsFlag(tail, next);
	}
	return { step: XARGS_VALUE_FLAGS.has(arg) ? 2 : 1 };
};

/** Parses `xargs` options and returns the target utility argv plus optional `-a` file and `-I` placeholder. */
export const parseXargsArgs = (args: readonly string[]): XargsParsed => {
	let argFile: string | undefined;
	let replaceStr: string | undefined;
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) {
			break;
		}
		if (arg === "--") {
			return { targetArgv: args.slice(index + 1), argFile, replaceStr };
		}
		if (!arg.startsWith("-") || arg === "-") {
			return { targetArgv: args.slice(index), argFile, replaceStr };
		}
		const parsed = consumeXargsFlag(arg, args[index + 1]);
		if (parsed.argFile !== undefined) {
			argFile = parsed.argFile;
		}
		if (parsed.replaceStr !== undefined) {
			replaceStr = parsed.replaceStr;
		}
		index += parsed.step;
	}
	return { targetArgv: [], argFile, replaceStr };
};
