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
import { type ReactElement, startTransition, useMemo, useState } from "react";
import { messages } from "./messages.ts";
import {
	DEFAULT_FITCH_KIT_SETTINGS,
	FitchKitSettingsKind,
	type FitchKitSettingsState,
	GOOGLE_TIERS,
	OPENAI_TIERS,
	SETTINGS_READ,
} from "./own.ts";
import styles from "./settings-ui.module.css";

export { SETTINGS_READ };

type OpenAiTier = (typeof OPENAI_TIERS)[number];
type GoogleTier = (typeof GOOGLE_TIERS)[number];
type SettingsGroup = "tools-guards" | "fast-tiers" | "context-telemetry";
type SettingsMakeProps = MakeProps<InputOf<typeof FitchKitSettingsKind>>;

function SettingsFields({
	values,
	error,
	errorGroup,
	pending,
	onChange,
	row: Row = SwitchRow,
}: {
	readonly values: FitchKitSettingsState;
	readonly error?: string | undefined;
	readonly errorGroup?: SettingsGroup | undefined;
	readonly pending: boolean;
	readonly onChange:
		| ((patch: Partial<FitchKitSettingsState>, group: SettingsGroup) => void)
		| undefined;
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

	const changes =
		onChange === undefined
			? {}
			: {
					calculator: {
						onChange: (calculator: boolean) => {
							onChange({ calculator }, "tools-guards");
						},
					},
					backtickGuard: {
						onChange: (backtickGuard: boolean) => {
							onChange({ backtickGuard }, "tools-guards");
						},
					},
					tmuxGuard: {
						onChange: (tmuxGuard: boolean) => {
							onChange({ tmuxGuard }, "tools-guards");
						},
					},
					searchGuard: {
						onChange: (searchGuard: boolean) => {
							onChange({ searchGuard }, "tools-guards");
						},
					},
					openaiTier: {
						onPick: (openaiTier: OpenAiTier) => {
							onChange({ openaiTier }, "fast-tiers");
						},
					},
					googleTier: {
						onPick: (googleTier: GoogleTier) => {
							onChange({ googleTier }, "fast-tiers");
						},
					},
					xaiFast: {
						onChange: (xaiFast: boolean) => {
							onChange({ xaiFast }, "fast-tiers");
						},
					},
					anthropicFast: {
						onChange: (anthropicFast: boolean) => {
							onChange({ anthropicFast }, "fast-tiers");
						},
					},
					anthropicImageGuard: {
						onChange: (anthropicImageGuard: boolean) => {
							onChange({ anthropicImageGuard }, "context-telemetry");
						},
					},
					localDate: {
						onChange: (localDate: boolean) => {
							onChange({ localDate }, "context-telemetry");
						},
					},
					geminiTelemetry: {
						onChange: (geminiTelemetry: boolean) => {
							onChange({ geminiTelemetry }, "context-telemetry");
						},
					},
				};

	return (
		<Stack
			align="stretch"
			aria-busy={pending}
			className={styles["settings"]}
			data-fitchkit-settings=""
			gap="xxSmall"
		>
			<RowNote>{t("settingsHelp")}</RowNote>

			<RowHeading>{t("groupToolsGuards")}</RowHeading>
			<RowList data={{ "data-fitchkit-group": "tools-guards" }}>
				<Row
					checked={values.calculator}
					data={{ "data-fitchkit-setting": "calculator" }}
					description={t("calculatorDescription")}
					disabled={pending}
					label={t("calculator")}
					{...changes.calculator}
				/>
				<Row
					checked={values.backtickGuard}
					data={{ "data-fitchkit-setting": "backtickGuard" }}
					description={t("backtickGuardDescription")}
					disabled={pending}
					label={t("backtickGuard")}
					{...changes.backtickGuard}
				/>
				<Row
					checked={values.tmuxGuard}
					data={{ "data-fitchkit-setting": "tmuxGuard" }}
					description={t("tmuxGuardDescription")}
					disabled={pending}
					label={t("tmuxGuard")}
					{...changes.tmuxGuard}
				/>
				<Row
					checked={values.searchGuard}
					data={{ "data-fitchkit-setting": "searchGuard" }}
					description={t("searchGuardDescription")}
					disabled={pending}
					label={t("searchGuard")}
					{...changes.searchGuard}
				/>
			</RowList>
			{error !== undefined && errorGroup === "tools-guards" ? <ErrorLine text={error} /> : null}

			<RowHeading>{t("groupFastTiers")}</RowHeading>
			<RowList data={{ "data-fitchkit-group": "fast-tiers" }}>
				<PickRow<OpenAiTier>
					data={{ "data-fitchkit-setting": "openaiTier" }}
					description={t("openaiTierDescription")}
					label={t("openaiTier")}
					{...changes.openaiTier}
					options={openaiOptions}
					pending={pending}
					presentation="dropdown"
					value={values.openaiTier}
				/>
				<PickRow<GoogleTier>
					data={{ "data-fitchkit-setting": "googleTier" }}
					description={t("googleTierDescription")}
					label={t("googleTier")}
					{...changes.googleTier}
					options={googleOptions}
					pending={pending}
					presentation="dropdown"
					value={values.googleTier}
				/>
				<Row
					checked={values.xaiFast}
					data={{ "data-fitchkit-setting": "xaiFast" }}
					description={t("xaiFastDescription")}
					disabled={pending}
					label={t("xaiFast")}
					{...changes.xaiFast}
				/>
				<Row
					checked={values.anthropicFast}
					data={{ "data-fitchkit-setting": "anthropicFast" }}
					description={t("anthropicFastDescription")}
					disabled={pending}
					label={t("anthropicFast")}
					{...changes.anthropicFast}
				/>
			</RowList>
			{error !== undefined && errorGroup === "fast-tiers" ? <ErrorLine text={error} /> : null}

			<RowHeading>{t("groupContextTelemetry")}</RowHeading>
			<RowList data={{ "data-fitchkit-group": "context-telemetry" }}>
				<Row
					checked={values.anthropicImageGuard}
					data={{ "data-fitchkit-setting": "anthropicImageGuard" }}
					description={t("anthropicImageGuardDescription")}
					disabled={pending}
					label={t("anthropicImageGuard")}
					{...changes.anthropicImageGuard}
				/>
				<Row
					checked={values.localDate}
					data={{ "data-fitchkit-setting": "localDate" }}
					description={t("localDateDescription")}
					disabled={pending}
					label={t("localDate")}
					{...changes.localDate}
				/>
				<Row
					checked={values.geminiTelemetry}
					data={{ "data-fitchkit-setting": "geminiTelemetry" }}
					description={t("geminiTelemetryDescription")}
					disabled={pending}
					label={t("geminiTelemetry")}
					{...changes.geminiTelemetry}
				/>
			</RowList>
			{error !== undefined && errorGroup === "context-telemetry" ? (
				<ErrorLine text={error} />
			) : null}
		</Stack>
	);
}

export function FitchKitSettings({
	held,
	readOnly,
}: ThingSettingsProps<typeof FitchKitSettingsKind, typeof SETTINGS_READ>): ReactElement {
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	const [errorGroup, setErrorGroup] = useState<SettingsGroup | undefined>(undefined);

	const values: FitchKitSettingsState = {
		calculator: held.data.calculator,
		backtickGuard: held.data.backtickGuard,
		tmuxGuard: held.data.tmuxGuard,
		searchGuard: held.data.searchGuard,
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
			error={action.error}
			errorGroup={errorGroup}
			onChange={
				edit === undefined
					? undefined
					: (patch, group) => {
							setErrorGroup(group);
							const result = action.run((ctx) => edit.configure(patch, ctx));
							startTransition(async () => {
								await result;
							});
						}
			}
			pending={action.pending}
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
			searchGuard: data.searchGuard,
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
