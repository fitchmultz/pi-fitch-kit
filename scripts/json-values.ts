/** True when the value is a plain string-keyed record. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The value as a string-keyed record, failing loudly with the label when not. */
export const requireRecord = (value: unknown, label: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		throw new Error(`expected ${label} to be an object`);
	}
	return value;
};

/** A JSON array, failing loudly with its label when the value is not one. */
export const jsonList = (value: unknown, label: string): unknown[] => {
	if (!Array.isArray(value)) {
		throw new Error(`expected ${label} to be an array`);
	}
	return value;
};

/** A JSON string, failing loudly with its label when the value is not one. */
export const jsonString = (value: unknown, label: string): string => {
	if (typeof value !== "string") {
		throw new Error(`expected ${label} to be a string`);
	}
	return value;
};

/** A JSON number, failing loudly with its label when the value is not one. */
export const jsonNumber = (value: unknown, label: string): number => {
	if (typeof value !== "number") {
		throw new Error(`expected ${label} to be a number`);
	}
	return value;
};

/** A JSON array of strings, failing loudly with its label on any non-string item. */
export const jsonStrings = (value: unknown, label: string): string[] =>
	jsonList(value, label).map((item, index) => jsonString(item, `${label}[${index}]`));

/** A JSON object field, failing loudly when the field is not an object. */
export const jsonField = (
	record: Record<string, unknown>,
	key: string,
	label: string,
): Record<string, unknown> => requireRecord(record[key], label);
