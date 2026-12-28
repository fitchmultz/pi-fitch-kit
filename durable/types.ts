import type { FastModel } from "../extensions/fast-mode-payload.ts";

/** Structural slices of Durable's public interfaces. The host owns the runtime and context. */
export type ToolFailure = {
	readonly isError: true;
	readonly output: { type: "text"; text: string }[];
	readonly diagnostics: readonly { severity: "error"; code: string; message: string }[];
};

export function toolFailure(code: string, message: string): ToolFailure {
	return {
		isError: true,
		output: [{ type: "text", text: message }],
		diagnostics: [{ severity: "error", code, message }],
	};
}

export type BeforeToolHook = {
	readonly task: "pi.tool";
	readonly handlers: {
		readonly beforeTool: (call: {
			readonly name: string;
			readonly arguments: unknown;
		}) => Promise<{ block: string } | undefined>;
	};
};

export type ProviderRequest = { readonly model: NonNullable<FastModel>; readonly payload: unknown };
export type { ImagePart as DurableImagePart } from "../extensions/anthropic-image-types.ts";
export type GenerationApi = { readonly conversationId: number; readonly taskId: number };
export type PayloadChange = { readonly payload: unknown } | undefined;
export type PayloadHook = {
	readonly task: "pi.generation";
	readonly handlers: {
		readonly beforeProviderRequest: (
			request: ProviderRequest,
			api: GenerationApi,
		) => PayloadChange | Promise<PayloadChange>;
	};
};

type Result<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: unknown };
type BinaryReader<C> = {
	readonly read: (offset: number, length: number, context: C) => Promise<Result<Uint8Array>>;
	readonly close: (context: C) => Promise<void>;
};
export type DurableEnv<C> = {
	readonly cwd: string;
	readonly absolutePath: (path: string, context: C) => Promise<Result<string>>;
	readonly joinPath: (parts: string[], context: C) => Promise<Result<string>>;
	readonly fileInfo: (path: string, context: C) => Promise<Result<{ kind: string; size: number }>>;
	readonly openBinaryReader: (
		path: string,
		options: undefined,
		context: C,
	) => Promise<Result<BinaryReader<C>>>;
};
export type DurableToolApi<C> = { readonly env: DurableEnv<C> | undefined };
export type BashExecution = {
	command: string;
	cwd: string;
	env: Record<string, string>;
	inheritEnv: boolean;
};
export type BashPrepare<C, Api extends DurableToolApi<C>> = (
	execution: BashExecution,
	api: Api,
	context: C,
) => void | Promise<void>;

type Executable<Args, Api, C, R> = {
	readonly execute: (args: Args, api: Api, context: C) => Promise<R>;
};
/** Preserve the host's exact argument, park, cancellation, and schema types. */
export type ToolWrap = {
	readonly kind: "tool";
	readonly tool: "bash" | "background_command";
	readonly wrap: <Args, C, Api extends DurableToolApi<C>, R, Base extends object>(
		base: Base & Executable<Args, Api, C, R>,
	) => Omit<Base, "execute"> & Executable<Args, Api, C, R | ToolFailure>;
};
