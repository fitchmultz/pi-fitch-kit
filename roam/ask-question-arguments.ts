// Shared by Pi and Roam. Only repair JSON lists of the expected kind; each host validates the result.
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readList(value: string, isItem: (item: unknown) => boolean): unknown {
	let list: unknown;
	try {
		list = JSON.parse(value);
	} catch (error) {
		if (error instanceof SyntaxError) {
			return value;
		}
		throw error;
	}
	return Array.isArray(list) && list.every(isItem) ? list : value;
}

function omitNullOptionals(input: Record<string, unknown>, optional: readonly string[]) {
	return Object.fromEntries(
		Object.entries(input).filter(([key, value]) => value !== null || !optional.includes(key)),
	);
}

function repairOptions(input: Record<string, unknown>) {
	if (typeof input["options"] === "string") {
		input["options"] = readList(input["options"], (option) => typeof option === "string");
	}
	return input;
}

function repairQuestion(item: unknown): unknown {
	return isRecord(item)
		? repairOptions(omitNullOptionals(item, ["id", "options", "multiSelect"]))
		: item;
}

/** All top-level fields are optional. Roam alone accepts readId. */
export function repairAskQuestionArguments(args: unknown, fields: object): unknown {
	if (!isRecord(args)) {
		return args;
	}
	const input = omitNullOptionals(args, Object.keys(fields));
	if (typeof input["questions"] === "string") {
		input["questions"] = readList(input["questions"], isRecord);
	}
	if (!Array.isArray(input["questions"]) || input["questions"].length === 0) {
		return repairOptions(input);
	}
	const { question: _question, options: _options, multiSelect: _multiSelect, ...rest } = input;
	return { ...rest, questions: input["questions"].map(repairQuestion) };
}
