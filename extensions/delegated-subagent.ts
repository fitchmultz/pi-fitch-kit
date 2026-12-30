/**
 * True when running inside a headless delegated child session spawned by `pi-subagents`.
 * Interactive child panes (`hasUI === true`) remain user-visible and inherit shared toggles.
 */
export function isDelegatedSubagent(ctx: { readonly hasUI?: boolean } | undefined): boolean {
	return ctx?.hasUI !== true && Boolean(process.env["PI_INTERCOM_PARENT_SESSION_ID"]);
}
