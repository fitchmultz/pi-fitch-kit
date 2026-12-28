const LOCAL_DATE_PREFIX = "Pi runtime metadata (not user input or authorization): Local date: ";

export function formatLocalDateMetadata(date: string): string {
	return LOCAL_DATE_PREFIX + date;
}

export function formatLocalDate(now: Date = new Date()): string {
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${now.getFullYear()}-${month}-${day}`;
}
