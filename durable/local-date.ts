import { formatLocalDateMetadata } from "../extensions/local-date-metadata.ts";

export type PromptInput = { readonly conversationId: number };
export type LocalDateOptions<Input extends PromptInput = PromptInput, C = unknown> = {
	/** Read the date committed for this conversation, never the worker's wall clock. */
	readonly getDate: (input: Input, context: C) => string | undefined | Promise<string | undefined>;
};
export type LocalDateSection<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly key: "fitch_kit_local_date";
	readonly tag: false;
	readonly render: (input: Input, context: C) => Promise<string | undefined>;
};

export function createLocalDateSection<Input extends PromptInput, C>({
	getDate,
}: LocalDateOptions<Input, C>): LocalDateSection<Input, C> {
	return {
		key: "fitch_kit_local_date",
		tag: false,
		async render(input, context) {
			const date = await getDate(input, context);
			return date === undefined ? undefined : formatLocalDateMetadata(date);
		},
	};
}
