export function errnoCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("code" in error)) {
		return undefined;
	}
	const { code } = error;
	return typeof code === "string" ? code : undefined;
}

export function isAbortError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) {
		return false;
	}
	if ("name" in error && error.name === "AbortError") {
		return true;
	}
	return "code" in error && error.code === "ABORT_ERR";
}
