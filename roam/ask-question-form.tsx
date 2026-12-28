import {
	Button,
	Checkbox,
	Chip,
	Field,
	Fieldset,
	Form,
	Heading,
	Input,
	Notice,
	Radio,
	SelectionControlAndLabel,
	Separator,
	Stack,
	Text,
	TextArea,
} from "@earendil-works/elanor-react";
import {
	OpenInFullIcon,
	type RequestFormProps,
	useMessages,
	useNarrowViewport,
} from "@earendil-works/pi-roam/v1/web";
import { type CSSProperties, type ReactElement, type ReactNode, useId, useState } from "react";
import styles from "./ask-question-form.module.css";
import { messages } from "./messages.ts";
import type { AskQuestionAnswer, AskQuestionInput, AskQuestionItem } from "./own.ts";

type Props = RequestFormProps<AskQuestionInput, AskQuestionAnswer>;
type QuestionsInput = Extract<AskQuestionInput, { readonly mode: "questions" }>;
type HandoffInput = Extract<AskQuestionInput, { readonly mode: "handoff" }>;
type QuestionsAnswer = Extract<AskQuestionAnswer, { readonly mode: "questions" }>;
type HandoffAnswer = Extract<AskQuestionAnswer, { readonly mode: "handoff" }>;
type AnswerEntry = QuestionsAnswer["answers"][number];

type DraftEntry = {
	readonly selectedOptions: readonly string[];
	readonly otherSelected: boolean;
	readonly customText: string;
};

const EMPTY_DRAFT: DraftEntry = {
	selectedOptions: [],
	otherSelected: false,
	customText: "",
};

// NUL prefix prevents collision with any real trimmed option string.
const OTHER_VALUE = "\u0000other";

const SECONDARY_LABEL_STYLE: CSSProperties = {
	color: "var(--semantic-color-text-secondary)",
	font: "var(--semantic-typography-ui-secondary)",
	margin: 0,
};

const FIELD_ERROR_STYLE: CSSProperties = {
	color: "var(--semantic-color-text-negative)",
	font: "var(--semantic-typography-ui-secondary)",
	margin: 0,
};

const RELATIVE_CONTAINER_STYLE: CSSProperties = {
	position: "relative",
};

const SR_ONLY_STYLE: CSSProperties = {
	position: "absolute",
	inlineSize: "1px",
	blockSize: "1px",
	padding: 0,
	margin: "-1px",
	overflow: "hidden",
	clipPath: "inset(50%)",
	whiteSpace: "nowrap",
	border: 0,
};

function settle(promise: Promise<unknown>): void {
	void promise.catch(() => undefined);
}

function dedupeOptions(options: readonly string[] | undefined): readonly string[] {
	if (options === undefined || options.length === 0) {
		return [];
	}
	return [...new Set(options)];
}

function otherOptionLabel(
	choices: readonly string[],
	otherLabel: string,
	customLabel: string,
): string {
	const taken = new Set(choices.map((choice) => choice.trim().toLowerCase()));
	if (!taken.has(otherLabel.trim().toLowerCase())) {
		return otherLabel;
	}
	let label = customLabel;
	for (let suffix = 2; taken.has(label.trim().toLowerCase()); suffix += 1) {
		label = `${customLabel} (${suffix})`;
	}
	return label;
}

function entryFromDraft(
	question: AskQuestionItem,
	draft: AskQuestionAnswer | undefined,
): DraftEntry {
	if (draft?.mode !== "questions") {
		return EMPTY_DRAFT;
	}
	const found = draft.answers.find((item) => item.id === question.id);
	if (found === undefined) {
		return EMPTY_DRAFT;
	}
	return {
		selectedOptions: found.selectedOptions,
		otherSelected: found.wasCustom,
		customText: found.customText ?? "",
	};
}

function formatDisplay(selectedOptions: readonly string[], customText: string): string {
	const trimmed = customText.trim();
	const parts = trimmed.length > 0 ? [...selectedOptions, trimmed] : [...selectedOptions];
	return parts.join(", ");
}

function toDraftAnswer(
	questions: readonly AskQuestionItem[],
	entries: ReadonlyMap<string, DraftEntry>,
): QuestionsAnswer {
	return {
		mode: "questions",
		answers: questions.map((question): AnswerEntry => {
			const entry = entries.get(question.id) ?? EMPTY_DRAFT;
			const display = formatDisplay(
				entry.selectedOptions,
				entry.otherSelected ? entry.customText : "",
			);
			if (entry.customText.length > 0) {
				return {
					id: question.id,
					selectedOptions: [...entry.selectedOptions],
					customText: entry.customText,
					wasCustom: entry.otherSelected,
					display,
				};
			}
			return {
				id: question.id,
				selectedOptions: [...entry.selectedOptions],
				wasCustom: entry.otherSelected,
				display,
			};
		}),
	};
}

function buildQuestionAnswerItem(
	question: AskQuestionItem,
	entry: DraftEntry,
): AnswerEntry | undefined {
	const choices = dedupeOptions(question.options);
	const trimmed = entry.customText.trim();

	if (choices.length === 0) {
		if (trimmed.length === 0) {
			return undefined;
		}
		return {
			id: question.id,
			selectedOptions: [],
			customText: trimmed,
			wasCustom: true,
			display: trimmed,
		};
	}

	if (question.multiSelect !== true) {
		if (entry.otherSelected) {
			if (trimmed.length === 0) {
				return undefined;
			}
			return {
				id: question.id,
				selectedOptions: [],
				customText: trimmed,
				wasCustom: true,
				display: trimmed,
			};
		}
		if (entry.selectedOptions.length !== 1) {
			return undefined;
		}
		const chosen = entry.selectedOptions[0];
		if (!choices.includes(chosen)) {
			return undefined;
		}
		return {
			id: question.id,
			selectedOptions: [chosen],
			wasCustom: false,
			display: chosen,
		};
	}

	const validChoices = choices.filter((choice) => entry.selectedOptions.includes(choice));
	if (entry.otherSelected) {
		if (trimmed.length === 0) {
			return undefined;
		}
		return {
			id: question.id,
			selectedOptions: validChoices,
			customText: trimmed,
			wasCustom: true,
			display: [...validChoices, trimmed].join(", "),
		};
	}
	if (validChoices.length === 0) {
		return undefined;
	}
	return {
		id: question.id,
		selectedOptions: validChoices,
		wasCustom: false,
		display: validChoices.join(", "),
	};
}

function buildQuestionsAnswer(
	questions: readonly AskQuestionItem[],
	entries: ReadonlyMap<string, DraftEntry>,
): QuestionsAnswer | undefined {
	const answers: AnswerEntry[] = [];
	for (const question of questions) {
		const item = buildQuestionAnswerItem(question, entries.get(question.id) ?? EMPTY_DRAFT);
		if (item === undefined) {
			return undefined;
		}
		answers.push(item);
	}
	return { mode: "questions", answers };
}

function buildHandoffAnswer(handoff: "done" | "unable", note: string): HandoffAnswer {
	const trimmed = note.trim();
	return trimmed.length > 0
		? { mode: "handoff", handoff, note: trimmed }
		: { mode: "handoff", handoff };
}

function shouldOfferExpand(input: QuestionsInput, compact: boolean): boolean {
	if (!compact) {
		return false;
	}
	if (input.questions.length > 1) {
		return true;
	}
	return input.questions.some(
		(question) => (question.options?.length ?? 0) > 4 || question.question.length > 140,
	);
}

export function FitchAskQuestionDescription({
	input,
}: {
	readonly input: AskQuestionInput;
}): ReactNode {
	const { t } = useMessages(messages);

	if (input.mode === "handoff") {
		return input.question;
	}
	if (input.questions.length === 1) {
		return input.questions[0].question;
	}
	return t("questionCount", input.questions.length);
}

function SettledSummary({
	input,
	mine,
}: {
	readonly input: AskQuestionInput;
	readonly mine: AskQuestionAnswer;
}): ReactElement {
	const { t } = useMessages(messages);

	if (mine.mode === "handoff") {
		const note = mine.note?.trim() ?? "";
		return (
			<Stack align="stretch" data-fitchkit-settled="handoff" gap="xSmall">
				<Separator />
				<Stack align="center" direction="row" gap="small" wrap="wrap">
					<Text render={<span />} style={SECONDARY_LABEL_STYLE}>
						{t("answer")}
					</Text>
					<Chip.Root
						density="compact"
						semantic={mine.handoff === "done" ? "positive" : "neutral"}
						variant="soft"
					>
						<Chip.Label>{t(mine.handoff === "done" ? "done" : "unable")}</Chip.Label>
					</Chip.Root>
				</Stack>
				{note.length > 0 ? <Text data-fitchkit-settled-note="">{note}</Text> : null}
			</Stack>
		);
	}

	const questionById = new Map<string, AskQuestionItem>(
		input.mode === "questions" ? input.questions.map((item) => [item.id, item]) : [],
	);
	const multiple =
		input.mode === "questions" ? input.questions.length > 1 : mine.answers.length > 1;

	return (
		<Stack align="stretch" data-fitchkit-settled="questions" gap="xSmall">
			<Separator />
			<Text style={SECONDARY_LABEL_STYLE}>{t("answer")}</Text>
			{mine.answers.map((item) => {
				const prompt = questionById.get(item.id)?.question;
				return (
					<Stack align="stretch" data-fitchkit-settled-answer={item.id} gap="xxSmall" key={item.id}>
						{multiple && prompt !== undefined ? (
							<Heading level={4} size={6}>
								{prompt}
							</Heading>
						) : null}
						<Text>{item.display}</Text>
					</Stack>
				);
			})}
		</Stack>
	);
}

function SingleSelectQuestion({
	question,
	choices,
	entry,
	compact,
	hidePrompt,
	disabled,
	invalid,
	errorId,
	onChange,
}: {
	readonly question: AskQuestionItem;
	readonly choices: readonly string[];
	readonly entry: DraftEntry;
	readonly compact: boolean;
	readonly hidePrompt: boolean;
	readonly disabled: boolean;
	readonly invalid: boolean;
	readonly errorId: string | undefined;
	readonly onChange: (next: DraftEntry) => void;
}): ReactElement {
	const { t } = useMessages(messages);
	const fieldErrorId = useId();
	const otherLabel = otherOptionLabel(choices, t("other"), t("customAnswer"));
	const selectedValue = entry.otherSelected ? OTHER_VALUE : (entry.selectedOptions[0] ?? "");

	const handleRadioChange = (value: unknown): void => {
		if (typeof value !== "string") {
			return;
		}
		if (value === OTHER_VALUE) {
			onChange({
				selectedOptions: [],
				otherSelected: true,
				customText: entry.customText,
			});
			return;
		}
		onChange({
			selectedOptions: [value],
			otherSelected: false,
			customText: entry.customText,
		});
	};

	return (
		<Stack align="stretch" gap={compact ? "xSmall" : "small"}>
			<Fieldset.Root
				disabled={disabled}
				render={
					<Radio.Group
						aria-describedby={invalid ? fieldErrorId : errorId}
						aria-invalid={invalid}
						aria-label={question.question}
						onValueChange={handleRadioChange}
						value={selectedValue}
					/>
				}
				style={hidePrompt ? RELATIVE_CONTAINER_STYLE : undefined}
			>
				<Fieldset.Legend
					data-fitchkit-prompt={question.id}
					style={hidePrompt ? SR_ONLY_STYLE : undefined}
				>
					{question.question}
				</Fieldset.Legend>
				<Stack align="stretch" gap={compact ? "xxSmall" : "xSmall"}>
					{choices.map((choice) => (
						<SelectionControlAndLabel
							className={styles.optionRow}
							key={choice}
							control={
								<Radio.Root data-fitchkit-option={choice} value={choice}>
									<Radio.Indicator />
								</Radio.Root>
							}
						>
							{choice}
						</SelectionControlAndLabel>
					))}
					<SelectionControlAndLabel
						className={styles.optionRow}
						control={
							<Radio.Root data-fitchkit-other={question.id} value={OTHER_VALUE}>
								<Radio.Indicator />
							</Radio.Root>
						}
					>
						{otherLabel}
					</SelectionControlAndLabel>
					{invalid ? (
						<Text
							data-fitchkit-field-error={question.id}
							id={fieldErrorId}
							style={FIELD_ERROR_STYLE}
						>
							{t("choiceAnswerRequired")}
						</Text>
					) : null}
				</Stack>
			</Fieldset.Root>
			{entry.otherSelected ? (
				<Field.Root invalid={invalid && entry.customText.trim().length === 0}>
					<Input
						aria-describedby={invalid ? fieldErrorId : errorId}
						aria-label={t("customAnswer")}
						data-fitchkit-custom-input={question.id}
						disabled={disabled}
						onChange={(event) => {
							onChange({
								selectedOptions: [],
								otherSelected: true,
								customText: event.currentTarget.value,
							});
						}}
						placeholder={t("customAnswer")}
						value={entry.customText}
					/>
				</Field.Root>
			) : null}
		</Stack>
	);
}

function MultiSelectQuestion({
	question,
	choices,
	entry,
	compact,
	hidePrompt,
	disabled,
	invalid,
	errorId,
	onChange,
}: {
	readonly question: AskQuestionItem;
	readonly choices: readonly string[];
	readonly entry: DraftEntry;
	readonly compact: boolean;
	readonly hidePrompt: boolean;
	readonly disabled: boolean;
	readonly invalid: boolean;
	readonly errorId: string | undefined;
	readonly onChange: (next: DraftEntry) => void;
}): ReactElement {
	const { t } = useMessages(messages);
	const fieldErrorId = useId();
	const otherLabel = otherOptionLabel(choices, t("other"), t("customAnswer"));

	const toggleOption = (choice: string, checked: boolean): void => {
		const nextSelected = choices.filter((item) => {
			if (item === choice) {
				return checked;
			}
			return entry.selectedOptions.includes(item);
		});
		onChange({
			selectedOptions: nextSelected,
			otherSelected: entry.otherSelected,
			customText: entry.customText,
		});
	};

	return (
		<Stack align="stretch" gap={compact ? "xSmall" : "small"}>
			<Fieldset.Root
				aria-describedby={invalid ? fieldErrorId : errorId}
				aria-invalid={invalid || undefined}
				disabled={disabled}
				style={hidePrompt ? RELATIVE_CONTAINER_STYLE : undefined}
			>
				<Fieldset.Legend
					data-fitchkit-prompt={question.id}
					style={hidePrompt ? SR_ONLY_STYLE : undefined}
				>
					{question.question}
				</Fieldset.Legend>
				<Stack align="stretch" gap={compact ? "xxSmall" : "xSmall"}>
					<Text data-fitchkit-select-many="" style={SECONDARY_LABEL_STYLE}>
						{t("selectMany")}
					</Text>
					{choices.map((choice) => (
						<SelectionControlAndLabel
							className={styles.optionRow}
							key={choice}
							control={
								<Checkbox.Root
									checked={entry.selectedOptions.includes(choice)}
									data-fitchkit-option={choice}
									disabled={disabled}
									onCheckedChange={(checked: boolean) => {
										toggleOption(choice, checked);
									}}
								>
									<Checkbox.Indicator />
								</Checkbox.Root>
							}
						>
							{choice}
						</SelectionControlAndLabel>
					))}
					<SelectionControlAndLabel
						className={styles.optionRow}
						control={
							<Checkbox.Root
								checked={entry.otherSelected}
								data-fitchkit-other={question.id}
								disabled={disabled}
								onCheckedChange={(checked: boolean) => {
									onChange({
										selectedOptions: entry.selectedOptions,
										otherSelected: checked,
										customText: entry.customText,
									});
								}}
							>
								<Checkbox.Indicator />
							</Checkbox.Root>
						}
					>
						{otherLabel}
					</SelectionControlAndLabel>
					{invalid ? (
						<Text
							data-fitchkit-field-error={question.id}
							id={fieldErrorId}
							style={FIELD_ERROR_STYLE}
						>
							{t("choiceAnswerRequired")}
						</Text>
					) : null}
				</Stack>
			</Fieldset.Root>
			{entry.otherSelected ? (
				<Field.Root invalid={invalid && entry.customText.trim().length === 0}>
					<Input
						aria-describedby={invalid ? fieldErrorId : errorId}
						aria-label={t("customAnswer")}
						data-fitchkit-custom-input={question.id}
						disabled={disabled}
						onChange={(event) => {
							onChange({
								selectedOptions: entry.selectedOptions,
								otherSelected: true,
								customText: event.currentTarget.value,
							});
						}}
						placeholder={t("customAnswer")}
						value={entry.customText}
					/>
				</Field.Root>
			) : null}
		</Stack>
	);
}

function QuestionSection({
	question,
	index,
	total,
	entry,
	compact,
	disabled,
	invalid,
	errorId,
	headerAction,
	onChange,
}: {
	readonly question: AskQuestionItem;
	readonly index: number;
	readonly total: number;
	readonly entry: DraftEntry;
	readonly compact: boolean;
	readonly disabled: boolean;
	readonly invalid: boolean;
	readonly errorId: string | undefined;
	readonly headerAction?: ReactNode;
	readonly onChange: (next: DraftEntry) => void;
}): ReactElement {
	const { t } = useMessages(messages);
	const fieldErrorId = useId();
	const choices = dedupeOptions(question.options);
	const hidePrompt = total === 1;

	const renderControl = (): ReactElement => {
		if (choices.length === 0) {
			return (
				<Field.Root invalid={invalid} style={hidePrompt ? RELATIVE_CONTAINER_STYLE : undefined}>
					<Field.Label
						data-fitchkit-prompt={question.id}
						style={hidePrompt ? SR_ONLY_STYLE : undefined}
					>
						{question.question}
					</Field.Label>
					<TextArea
						aria-describedby={invalid ? fieldErrorId : errorId}
						data-fitchkit-text-input={question.id}
						disabled={disabled}
						onValueChange={(value) => {
							onChange({
								selectedOptions: [],
								otherSelected: value.trim().length > 0,
								customText: value,
							});
						}}
						placeholder={t("customAnswer")}
						rows={compact ? 2 : 4}
						value={entry.customText}
					/>
					{invalid ? (
						<Field.Error data-fitchkit-field-error={question.id} id={fieldErrorId} match>
							{t("textAnswerRequired")}
						</Field.Error>
					) : null}
				</Field.Root>
			);
		}
		if (question.multiSelect === true) {
			return (
				<MultiSelectQuestion
					choices={choices}
					compact={compact}
					disabled={disabled}
					entry={entry}
					errorId={errorId}
					hidePrompt={hidePrompt}
					invalid={invalid}
					onChange={onChange}
					question={question}
				/>
			);
		}
		return (
			<SingleSelectQuestion
				choices={choices}
				compact={compact}
				disabled={disabled}
				entry={entry}
				errorId={errorId}
				hidePrompt={hidePrompt}
				invalid={invalid}
				onChange={onChange}
				question={question}
			/>
		);
	};

	return (
		<Stack align="stretch" data-fitchkit-question={question.id} gap="xSmall">
			{total > 1 ? (
				<Stack
					align="center"
					data-fitchkit-question-header={question.id}
					direction="row"
					gap="auto"
					wrap="wrap"
				>
					<Text data-fitchkit-progress="" style={SECONDARY_LABEL_STYLE}>
						{t("questionProgress", index + 1, total)}
					</Text>
					{headerAction}
				</Stack>
			) : null}
			{renderControl()}
		</Stack>
	);
}

function FormActionBar({
	narrow,
	leading,
	primary,
	secondary,
	decline,
}: {
	readonly narrow: boolean;
	readonly leading?: ReactNode;
	readonly primary: ReactNode;
	readonly secondary?: ReactNode;
	readonly decline: ReactNode;
}): ReactElement {
	if (narrow) {
		return (
			<Stack align="stretch" data-fitchkit-actions="stacked" gap="xSmall">
				{leading}
				{primary}
				{secondary}
				{decline}
			</Stack>
		);
	}
	if (leading !== undefined) {
		return (
			<Stack align="center" data-fitchkit-actions="row" direction="row" gap="auto" wrap="wrap">
				{leading}
				<Stack align="center" direction="row" gap="small" wrap="wrap">
					{decline}
					{secondary}
					{primary}
				</Stack>
			</Stack>
		);
	}
	return (
		<Stack align="end" data-fitchkit-actions="row">
			<Stack align="center" direction="row" gap="small" wrap="wrap">
				{decline}
				{secondary}
				{primary}
			</Stack>
		</Stack>
	);
}

function QuestionsFormBody({
	input,
	compact,
	openSheet,
	draft,
	setDraft,
	canAnswer,
	refreshing,
	answer,
	decline,
	pending,
	failed,
}: Omit<Props, "input"> & { readonly input: QuestionsInput }): ReactElement {
	const { t } = useMessages(messages);
	const narrow = useNarrowViewport();
	const [showInvalid, setShowInvalid] = useState(false);
	const errorId = useId();

	const entries = new Map<string, DraftEntry>(
		input.questions.map((question) => [question.id, entryFromDraft(question, draft)]),
	);

	const updateQuestion = (id: string, next: DraftEntry): void => {
		const updated = new Map(entries);
		updated.set(id, next);
		setDraft(toDraftAnswer(input.questions, updated));
	};

	const payload = buildQuestionsAnswer(input.questions, entries);
	const actionsDisabled = pending || refreshing || !canAnswer;
	const showValidationNotice = showInvalid && payload === undefined;
	const hasError = showValidationNotice || (canAnswer && failed);
	const expand = shouldOfferExpand(input, compact);
	const expandButton = expand ? (
		<Button
			className={styles.expandButton}
			data-fitchkit-expand=""
			density="compact"
			hierarchy="secondary"
			iconStart={<OpenInFullIcon />}
			onClick={openSheet}
			type="button"
		>
			{t("expand")}
		</Button>
	) : undefined;
	const multiple = input.questions.length > 1;

	return (
		<Form
			data-fitchkit-ask-form="questions"
			data-fitchkit-narrow={narrow ? "" : undefined}
			onFormSubmit={() => {
				if (actionsDisabled) {
					return;
				}
				if (payload === undefined) {
					setShowInvalid(true);
					return;
				}
				settle(answer(payload));
			}}
		>
			<Stack align="stretch" gap={compact ? "small" : "medium"}>
				{input.questions.map((question, index) => {
					const entry = entries.get(question.id) ?? EMPTY_DRAFT;
					const itemInvalid = showInvalid && buildQuestionAnswerItem(question, entry) === undefined;
					return (
						<Stack align="stretch" gap={compact ? "small" : "medium"} key={question.id}>
							{index > 0 ? <Separator /> : null}
							<QuestionSection
								compact={compact}
								disabled={pending}
								entry={entry}
								errorId={hasError ? errorId : undefined}
								headerAction={multiple && index === 0 ? expandButton : undefined}
								index={index}
								invalid={itemInvalid}
								onChange={(next) => {
									updateQuestion(question.id, next);
								}}
								question={question}
								total={input.questions.length}
							/>
						</Stack>
					);
				})}
				{hasError ? (
					<Notice.Root live={false} semantic="negative">
						<Notice.Icon />
						<Notice.Title id={errorId} role="alert">
							{t(showValidationNotice ? "answerRequired" : "sendFailed")}
						</Notice.Title>
					</Notice.Root>
				) : null}
				<FormActionBar
					decline={
						<Button
							disabled={actionsDisabled}
							hierarchy="tertiary"
							onClick={() => {
								if (actionsDisabled) {
									return;
								}
								settle(decline());
							}}
							type="button"
						>
							{t("decline")}
						</Button>
					}
					leading={!multiple ? expandButton : undefined}
					narrow={narrow}
					primary={
						<Button disabled={refreshing || !canAnswer} pending={pending} type="submit">
							{t(pending ? "sending" : "send")}
						</Button>
					}
				/>
			</Stack>
		</Form>
	);
}

function HandoffFormBody({
	compact,
	openSheet,
	draft,
	setDraft,
	canAnswer,
	refreshing,
	answer,
	decline,
	pending,
	failed,
}: Omit<Props, "input"> & { readonly input: HandoffInput }): ReactElement {
	const { t } = useMessages(messages);
	const narrow = useNarrowViewport();
	const note = draft?.mode === "handoff" ? (draft.note ?? "") : "";
	const actionsDisabled = pending || refreshing || !canAnswer;

	return (
		<Stack
			align="stretch"
			data-fitchkit-ask-form="handoff"
			data-fitchkit-narrow={narrow ? "" : undefined}
			gap={compact ? "small" : "medium"}
		>
			<Stack align="center" direction="row" gap="auto" wrap="wrap">
				<Chip.Root density="compact" variant="soft">
					<Chip.Label>{t("handoffLabel")}</Chip.Label>
				</Chip.Root>
				{compact ? (
					<Button
						className={styles.expandButton}
						data-fitchkit-expand=""
						density="compact"
						hierarchy="secondary"
						iconStart={<OpenInFullIcon />}
						onClick={openSheet}
						type="button"
					>
						{t("expand")}
					</Button>
				) : null}
			</Stack>
			<Field.Root>
				<Field.Label>{t("note")}</Field.Label>
				<TextArea
					data-fitchkit-handoff-note=""
					disabled={pending}
					onValueChange={(value) => {
						setDraft({ mode: "handoff", handoff: "done", note: value });
					}}
					placeholder={t("notePlaceholder")}
					rows={compact ? 2 : 3}
					value={note}
				/>
			</Field.Root>
			{canAnswer && failed ? (
				<Notice.Root live={false} semantic="negative">
					<Notice.Icon />
					<Notice.Title role="alert">{t("sendFailed")}</Notice.Title>
				</Notice.Root>
			) : null}
			<FormActionBar
				decline={
					<Button
						disabled={actionsDisabled}
						hierarchy="tertiary"
						onClick={() => {
							if (actionsDisabled) {
								return;
							}
							settle(decline());
						}}
						type="button"
					>
						{t("decline")}
					</Button>
				}
				narrow={narrow}
				primary={
					<Button
						data-fitchkit-handoff="done"
						disabled={refreshing || !canAnswer}
						hierarchy="primary"
						onClick={() => {
							if (actionsDisabled) {
								return;
							}
							settle(answer(buildHandoffAnswer("done", note)));
						}}
						pending={pending}
						semantic="positive"
						type="button"
					>
						{t("done")}
					</Button>
				}
				secondary={
					<Button
						data-fitchkit-handoff="unable"
						disabled={actionsDisabled}
						hierarchy="secondary"
						onClick={() => {
							if (actionsDisabled) {
								return;
							}
							settle(answer(buildHandoffAnswer("unable", note)));
						}}
						type="button"
					>
						{t("unable")}
					</Button>
				}
			/>
		</Stack>
	);
}

export function FitchAskQuestionForm(props: Props): ReactElement | null {
	const { input, status, mine, canAnswer, refreshing } = props;
	const hasSettledAnswer = mine !== undefined && mine !== null;

	if (status !== "open") {
		return hasSettledAnswer ? <SettledSummary input={input} mine={mine} /> : null;
	}

	if (!canAnswer && (!refreshing || hasSettledAnswer)) {
		return hasSettledAnswer ? <SettledSummary input={input} mine={mine} /> : null;
	}

	if (input.mode === "handoff") {
		return <HandoffFormBody {...props} input={input} />;
	}
	return <QuestionsFormBody {...props} input={input} />;
}
