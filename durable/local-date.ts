import { formatLocalDateMetadata } from "../extensions/local-date-metadata.ts";

export type PromptInput = { readonly conversationId: number };
export type LocalDateOptions<Input extends PromptInput = PromptInput, C = unknown> = {
	/** Pi supplies the host-committed turn date; Roam intentionally supplies formatLocalDate() because it has no separate host-committed turn date. */
	readonly getDate: (input: Input, context: C) => string | undefined | Promise<string | undefined>;
};
export type LocalDateSection<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly key: "fitch_kit_local_date";
	readonly tag: false;
	readonly render: (input: Input, context: C) => Promise<string | undefined>;
};

export function createLocalDateSection<Input extends PromptInput = PromptInput, C = unknown>({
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
