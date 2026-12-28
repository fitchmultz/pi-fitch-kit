import {
	type ButtonHierarchy,
	Button,
	type ButtonSemantic,
	Stack,
} from "@earendil-works/elanor-react";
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
		const reset = (): void => {
			setActive((current) => (current === action ? undefined : current));
		};
		try {
			void run()
				.finally(reset)
				.catch(() => undefined);
		} catch (error) {
			reset();
			throw error;
		}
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

function ActionButton<Action extends string>({
	action,
	activeAction,
	anyPending,
	canAnswer,
	handoff,
	hierarchy,
	label,
	onClick,
	pendingLabel,
	refreshing,
	semantic,
	submit = false,
}: {
	readonly action: Action;
	readonly activeAction: Action | undefined;
	readonly anyPending: boolean;
	readonly canAnswer: boolean;
	readonly handoff?: "done" | "unable";
	readonly hierarchy: ButtonHierarchy;
	readonly label: string;
	readonly onClick?: () => void;
	readonly pendingLabel: string;
	readonly refreshing: boolean;
	readonly semantic?: ButtonSemantic;
	readonly submit?: boolean;
}): ReactElement {
	const pending = activeAction === action;
	const actionsDisabled = anyPending || refreshing || !canAnswer;
	return (
		<Button
			className={styles.actionButton}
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
			semantic={semantic}
			type={submit ? "submit" : "button"}
		>
			{pending ? pendingLabel : label}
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
	const { t } = useMessages(messages);
	return (
		<FormActionBar
			decline={
				<ActionButton
					action="decline"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="tertiary"
					label={t("decline")}
					onClick={onDecline}
					pendingLabel={t("sending")}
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
					label={t("send")}
					pendingLabel={t("sending")}
					refreshing={refreshing}
					submit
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
	const { t } = useMessages(messages);
	return (
		<FormActionBar
			decline={
				<ActionButton
					action="decline"
					activeAction={activeAction}
					anyPending={anyPending}
					canAnswer={canAnswer}
					hierarchy="tertiary"
					label={t("decline")}
					onClick={onDecline}
					pendingLabel={t("sending")}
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
					handoff="done"
					hierarchy="primary"
					label={t("done")}
					onClick={onDone}
					pendingLabel={t("sending")}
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
					handoff="unable"
					hierarchy="secondary"
					label={t("unable")}
					onClick={onUnable}
					pendingLabel={t("sending")}
					refreshing={refreshing}
				/>
			}
		/>
	);
}
