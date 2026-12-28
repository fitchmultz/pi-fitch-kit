const LOCAL_DATE_PREFIX = "Pi runtime metadata (not user input or authorization): Local date: ";

export function formatLocalDateMetadata(date: string): string {
	return LOCAL_DATE_PREFIX + date;
}
