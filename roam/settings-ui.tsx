import { Stack } from "@earendil-works/elanor-react";
import type { InputOf, ThingId } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ErrorLine,
	type MakeProps,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useMemo, useState } from "react";
import { messages } from "./messages.ts";
import {
	DEFAULT_FITCH_KIT_SETTINGS,
	FitchKitSettingsKind,
	type FitchKitSettingsState,
	GOOGLE_TIERS,
	OPENAI_TIERS,
	SETTINGS_READ,
} from "./own.ts";

export { SETTINGS_READ };

type OpenAiTier = (typeof OPENAI_TIERS)[number];
type GoogleTier = (typeof GOOGLE_TIERS)[number];
type SettingsMakeProps = MakeProps<InputOf<typeof FitchKitSettingsKind>>;

function settle(promise: Promise<unknown>): void {
	void promise.catch(() => undefined);
}

function SettingsFields({
	values,
	error,
	pending,
	busy = false,
	onChange,
	row: Row = SwitchRow,
}: {
	readonly values: FitchKitSettingsState;
	readonly error?: string | undefined;
	readonly pending: boolean;
	readonly busy?: boolean;
	readonly onChange: ((patch: Partial<FitchKitSettingsState>) => void) | undefined;
	readonly row?: typeof CheckRow | typeof SwitchRow;
}): ReactElement {
	const { t } = useMessages(messages);

	const openaiOptions = useMemo(
		() => OPENAI_TIERS.map((value) => ({ value, label: t(value) })),
		[t],
	);
	const googleOptions = useMemo(
		() => GOOGLE_TIERS.map((value) => ({ value, label: t(value) })),
		[t],
	);

	return (
		<Stack align="stretch" aria-busy={busy} data-fitchkit-settings="" gap="xxSmall">
			<RowNote>{t("settingsHelp")}</RowNote>

			<RowHeading>{t("groupToolsGuards")}</RowHeading>
			<RowList data={{ "data-fitchkit-group": "tools-guards" }}>
				<Row
					checked={values.calculator}
					data={{ "data-fitchkit-setting": "calculator" }}
					disabled={pending}
					label={t("calculator")}
					onChange={
						onChange === undefined
							? undefined
							: (calculator) => {
									onChange({ calculator });
								}
					}
				/>
				<Row
					checked={values.backtickGuard}
					data={{ "data-fitchkit-setting": "backtickGuard" }}
					disabled={pending}
					label={t("backtickGuard")}
					onChange={
						onChange === undefined
							? undefined
							: (backtickGuard) => {
									onChange({ backtickGuard });
								}
					}
				/>
				<Row
					checked={values.tmuxGuard}
					data={{ "data-fitchkit-setting": "tmuxGuard" }}
					disabled={pending}
					label={t("tmuxGuard")}
					onChange={
						onChange === undefined
							? undefined
							: (tmuxGuard) => {
									onChange({ tmuxGuard });
								}
					}
				/>
			</RowList>

			<RowHeading>{t("groupFastTiers")}</RowHeading>
			<RowList data={{ "data-fitchkit-group": "fast-tiers" }}>
				<PickRow<OpenAiTier>
					data={{ "data-fitchkit-setting": "openaiTier" }}
					label={t("openaiTier")}
					onPick={
						onChange === undefined
							? undefined
							: (openaiTier) => {
									onChange({ openaiTier });
								}
					}
					options={openaiOptions}
					pending={pending}
					presentation="dropdown"
					value={values.openaiTier}
				/>
				<PickRow<GoogleTier>
					data={{ "data-fitchkit-setting": "googleTier" }}
					label={t("googleTier")}
					onPick={
						onChange === undefined
							? undefined
							: (googleTier) => {
									onChange({ googleTier });
								}
					}
					options={googleOptions}
					pending={pending}
					presentation="dropdown"
					value={values.googleTier}
				/>
				<Row
					checked={values.xaiFast}
					data={{ "data-fitchkit-setting": "xaiFast" }}
					disabled={pending}
					label={t("xaiFast")}
					onChange={
						onChange === undefined
							? undefined
							: (xaiFast) => {
									onChange({ xaiFast });
								}
					}
				/>
				<Row
					checked={values.anthropicFast}
					data={{ "data-fitchkit-setting": "anthropicFast" }}
					disabled={pending}
					label={t("anthropicFast")}
					onChange={
						onChange === undefined
							? undefined
							: (anthropicFast) => {
									onChange({ anthropicFast });
								}
					}
				/>
			</RowList>

			<RowHeading>{t("groupContextTelemetry")}</RowHeading>
			<RowList data={{ "data-fitchkit-group": "context-telemetry" }}>
				<Row
					checked={values.anthropicImageGuard}
					data={{ "data-fitchkit-setting": "anthropicImageGuard" }}
					disabled={pending}
					label={t("anthropicImageGuard")}
					onChange={
						onChange === undefined
							? undefined
							: (anthropicImageGuard) => {
									onChange({ anthropicImageGuard });
								}
					}
				/>
				<Row
					checked={values.localDate}
					data={{ "data-fitchkit-setting": "localDate" }}
					disabled={pending}
					label={t("localDate")}
					onChange={
						onChange === undefined
							? undefined
							: (localDate) => {
									onChange({ localDate });
								}
					}
				/>
				<Row
					checked={values.geminiTelemetry}
					data={{ "data-fitchkit-setting": "geminiTelemetry" }}
					disabled={pending}
					label={t("geminiTelemetry")}
					onChange={
						onChange === undefined
							? undefined
							: (geminiTelemetry) => {
									onChange({ geminiTelemetry });
								}
					}
				/>
			</RowList>

			<ErrorLine text={error} />
		</Stack>
	);
}

export function FitchKitSettings({
	held,
	readOnly,
}: ThingSettingsProps<typeof FitchKitSettingsKind, typeof SETTINGS_READ>): ReactElement {
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);

	const values: FitchKitSettingsState = {
		calculator: held.data.calculator,
		backtickGuard: held.data.backtickGuard,
		tmuxGuard: held.data.tmuxGuard,
		openaiTier: held.data.openaiTier,
		xaiFast: held.data.xaiFast,
		anthropicFast: held.data.anthropicFast,
		googleTier: held.data.googleTier,
		anthropicImageGuard: held.data.anthropicImageGuard,
		localDate: held.data.localDate,
		geminiTelemetry: held.data.geminiTelemetry,
	};

	return (
		<SettingsFields
			busy={action.pending}
			error={action.error}
			onChange={
				edit === undefined
					? undefined
					: (patch) => {
							settle(action.run((ctx) => edit.configure(patch, ctx)));
						}
			}
			pending={action.pending}
			row={SwitchRow}
			values={values}
		/>
	);
}

function MakeForm({
	blocked,
	onState,
	prefill,
	start,
}: SettingsMakeProps & { readonly start: FitchKitSettingsState }): ReactElement {
	const [values, setValues] = useState<FitchKitSettingsState>(() => ({
		...start,
		...prefill,
	}));

	useMakeState(onState, () => ({ kind: "ready", input: values }), [values]);

	return (
		<SettingsFields
			onChange={
				blocked
					? undefined
					: (patch) => {
							setValues((current) => ({ ...current, ...patch }));
						}
			}
			pending={blocked}
			row={CheckRow}
			values={values}
		/>
	);
}

function FromOverridden({
	thing,
	...props
}: SettingsMakeProps & { readonly thing: ThingId }): ReactElement | null {
	const { start } = useOverriddenStart(
		FitchKitSettingsKind,
		props.workspace,
		thing,
		SETTINGS_READ,
		(data): FitchKitSettingsState => ({
			calculator: data.calculator,
			backtickGuard: data.backtickGuard,
			tmuxGuard: data.tmuxGuard,
			openaiTier: data.openaiTier,
			xaiFast: data.xaiFast,
			anthropicFast: data.anthropicFast,
			googleTier: data.googleTier,
			anthropicImageGuard: data.anthropicImageGuard,
			localDate: data.localDate,
			geminiTelemetry: data.geminiTelemetry,
		}),
		DEFAULT_FITCH_KIT_SETTINGS,
	);
	if (start === undefined) {
		return null;
	}
	return <MakeForm {...props} start={start} />;
}

export function FitchKitSettingsMake({
	overrides,
	...props
}: SettingsMakeProps): ReactElement | null {
	if (overrides === undefined) {
		return <MakeForm {...props} start={DEFAULT_FITCH_KIT_SETTINGS} />;
	}
	return <FromOverridden {...props} thing={overrides} />;
}
