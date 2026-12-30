import {
	type ButtonHierarchy,
	Button,
	type ButtonSemantic,
	Stack,
} from "@earendil-works/elanor-react";
import { reportError } from "@earendil-works/pi-roam/v1";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, type ReactNode, useState } from "react";
import styles from "./ask-question-form.module.css";
import { messages } from "./messages.ts";

export type QuestionsAction = "send" | "decline";
export type HandoffAction = "done" | "unable" | "decline";

type PendingActionState<Action extends string> = readonly [
	Action | undefined,
	(action: Action, run: () => Promise<unknown>) => void,
];

export function usePendingAction<Action extends string>(): PendingActionState<Action> {
	const [active, setActive] = useState<Action | undefined>(undefined);
	const track = (action: Action, run: () => Promise<unknown>): void => {
		setActive(action);
		const finish = async (): Promise<void> => {
			try {
				await run();
			} finally {
				setActive((current) => (current === action ? undefined : current));
			}
		};
		finish().catch((error: unknown) => {
			reportError("Fitch Kit could not submit a request response", error);
		});
	};
	return [active, track] as const;
}

function actionDisabled({
	canAnswer,
	refreshing,
	anyPending,
	pending,
}: {
	readonly canAnswer: boolean;
	readonly refreshing: boolean;
	readonly anyPending: boolean;
	readonly pending: boolean;
}): boolean {
	return refreshing || !canAnswer || (anyPending && !pending);
}

function ActionButton({
	action,
	activeAction,
	anyPending,
	canAnswer,
	hierarchy,
	onClick,
	refreshing,
	semantic,
}: {
	readonly action: QuestionsAction | HandoffAction;
	readonly activeAction: QuestionsAction | HandoffAction | undefined;
	readonly anyPending: boolean;
	readonly canAnswer: boolean;
	readonly hierarchy: ButtonHierarchy;
	readonly onClick?: () => void;
	readonly refreshing: boolean;
	readonly semantic?: ButtonSemantic;
}): ReactElement {
	const { t } = useMessages(messages);
	const pending = activeAction === action;
	const actionsDisabled = anyPending || refreshing || !canAnswer;
	const handoff = action === "done" || action === "unable" ? action : undefined;
	const className = styles["actionButton"];
	return (
		<Button
			{...(className === undefined ? {} : { className })}
			data-fitchkit-handoff={handoff}
			disabled={actionDisabled({ anyPending, canAnswer, pending, refreshing })}
			hierarchy={hierarchy}
			onClick={() => {
				if (actionsDisabled) {
					return;
				}
				onClick?.();
			}}
			pending={pending}
			{...(semantic === undefined ? {} : { semantic })}
			type={action === "send" ? "submit" : "button"}
		>
			{t(pending ? "sending" : action)}
		</Button>
	);
}

function FormActionBar({
	narrow,
	primary,
	secondary,
	decline,
}: {
	readonly narrow: boolean;
	readonly primary: ReactNode;
	readonly secondary?: ReactNode;
	readonly decline: ReactNode;
}): ReactElement {
	if (narrow) {
		return (
			<Stack align="stretch" data-fitchkit-actions="stacked" gap="small">
				{primary}
				{secondary}
				{decline}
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

export function QuestionsActionBar({
	activeAction,
	anyPending,
	canAnswer,
	narrow,
	onDecline,
	refreshing,
}: {
	readonly activeAction: QuestionsAction | undefined;
	readonly anyPending: boolean;
	readonly canAnswer: boolean;
	readonly narrow: boolean;
	readonly onDecline: () => void;
	readonly refreshing: boolean;
}): ReactElement {
	return (
		<FormActionBar
			decline={
				<ActionButton
					action="decline"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="tertiary"
					onClick={onDecline}
					refreshing={refreshing}
				/>
			}
			narrow={narrow}
			primary={
				<ActionButton
					action="send"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="primary"
					refreshing={refreshing}
				/>
			}
		/>
	);
}

export function HandoffActionBar({
	activeAction,
	anyPending,
	canAnswer,
	narrow,
	onDecline,
	onDone,
	onUnable,
	refreshing,
}: {
	readonly activeAction: HandoffAction | undefined;
	readonly anyPending: boolean;
	readonly canAnswer: boolean;
	readonly narrow: boolean;
	readonly onDecline: () => void;
	readonly onDone: () => void;
	readonly onUnable: () => void;
	readonly refreshing: boolean;
}): ReactElement {
	return (
		<FormActionBar
			decline={
				<ActionButton
					action="decline"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="tertiary"
					onClick={onDecline}
					refreshing={refreshing}
				/>
			}
			narrow={narrow}
			primary={
				<ActionButton
					action="done"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="primary"
					onClick={onDone}
					refreshing={refreshing}
					semantic="positive"
				/>
			}
			secondary={
				<ActionButton
					action="unable"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="secondary"
					onClick={onUnable}
					refreshing={refreshing}
				/>
			}
		/>
	);
}
