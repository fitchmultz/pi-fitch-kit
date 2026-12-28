/** Structural slices of Durable's public interfaces. The host owns the runtime and context. */
export type ToolFailure = {
	readonly isError: true;
	readonly output: {
		type: "text";
		text: string;
	}[];
	readonly diagnostics: readonly {
		severity: "error";
		code: string;
		message: string;
	}[];
};
export type BeforeToolHook = {
	readonly task: "pi.tool";
	readonly handlers: {
		readonly beforeTool: (call: { readonly name: string; readonly arguments: unknown }) => Promise<
			| {
					block: string;
			  }
			| undefined
		>;
	};
};
export type ProviderRequest = {
	readonly model: NonNullable<FastModel>;
	readonly payload: unknown;
};
export type DurableImagePart = {
	type: "image";
	data: string;
	mimeType: string;
};
export type GenerationApi = {
	readonly conversationId: number;
	readonly taskId: number;
};
export type PayloadChange =
	| {
			readonly payload: unknown;
	  }
	| undefined;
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
	| {
			readonly ok: true;
			readonly value: T;
	  }
	| {
			readonly ok: false;
			readonly error: unknown;
	  };
type BinaryReader<C> = {
	readonly read: (offset: number, length: number, context: C) => Promise<Result<Uint8Array>>;
	readonly close: (context: C) => Promise<void>;
};
export type DurableEnv<C> = {
	readonly cwd: string;
	readonly absolutePath: (path: string, context: C) => Promise<Result<string>>;
	readonly joinPath: (parts: string[], context: C) => Promise<Result<string>>;
	readonly fileInfo: (
		path: string,
		context: C,
	) => Promise<
		Result<{
			kind: string;
			size: number;
		}>
	>;
	readonly openBinaryReader: (
		path: string,
		options: undefined,
		context: C,
	) => Promise<Result<BinaryReader<C>>>;
};
export type DurableToolApi<C> = {
	readonly env: DurableEnv<C> | undefined;
};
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
	readonly tool: "bash";
	readonly wrap: <Args, C, Api extends DurableToolApi<C>, R, Base extends object>(
		base: Base & Executable<Args, Api, C, R>,
	) => Omit<Base, "execute"> & Executable<Args, Api, C, R | ToolFailure>;
};

export type CalculatorOptions = {
	readonly deferred?: boolean;
	readonly callers?: readonly ("model" | "tools")[];
};
type Evaluation = { expression: string; value: string | string[] };
export type CalculatorTool = {
	readonly name: "calculator";
	readonly description: string;
	readonly parameters: object;
	readonly structuredOutputSchema: object;
	readonly replay: "safe";
	readonly deferred?: true;
	readonly callers?: NonNullable<CalculatorOptions["callers"]>;
	readonly execute: (args: unknown) => Promise<
		| ToolFailure
		| {
				output: {
					type: "text";
					text: string;
				}[];
				structuredOutput: Evaluation;
				details: Evaluation;
		  }
	>;
};
export declare function createCalculatorTool(options?: CalculatorOptions): CalculatorTool;

export declare function createBacktickGuardHook(): BeforeToolHook;
/** No environment access before Durable records execution intent. */
export declare function createTmuxGuardBeforeToolHook(): BeforeToolHook;
/** Inspect actual arguments after other hooks, including scripts on the execution host. */
export declare function createTmuxGuardToolWrap(backticks?: boolean): ToolWrap;
type PortablePrepare = <C>(
	execution: BashExecution,
	api: DurableToolApi<C>,
	context: C,
) => void | Promise<void>;
/** Install as createBashTool({ prepare }) to check commandPrefix and final host edits too. */
export declare function createTmuxGuardBashPrepare(basePrepare?: PortablePrepare): PortablePrepare;
export declare function createTmuxGuardBashPrepare<C, Api extends DurableToolApi<C>>(
	basePrepare: BashPrepare<C, Api>,
): BashPrepare<C, Api>;

/** Compatible with Durable's ImageProcessor. maxBytes is the base64 budget. */
export type ImageProcessor = {
	readonly prepare: (
		bytes: Uint8Array,
		mimeType: string,
		limits: {
			maxBytes: number;
			maxWidth: number;
			maxHeight: number;
		},
	) => Promise<
		| {
				data: string;
				mimeType: string;
		  }
		| undefined
	>;
};
export type AnthropicImageGuardOptions = {
	readonly processor?: ImageProcessor;
	/** Alternatively, adapt a host's existing base64 resize operation. */
	readonly fitImage?: (
		image: DurableImagePart,
		maxBytes: number,
	) => Promise<DurableImagePart | undefined>;
};
/** Only change the outgoing request, never a committed message or its image blocks.
 * Durable cannot reject a request here. When text alone exceeds 32 MB, skip
 * processing and let the provider report its limit without changing session state. */
export declare function createAnthropicImageGuardHook(
	options?: AnthropicImageGuardOptions,
): PayloadHook;

export type PromptInput = {
	readonly conversationId: number;
};
export type LocalDateOptions<Input extends PromptInput = PromptInput, C = unknown> = {
	/** Read the date committed for this conversation, never the worker's wall clock. */
	readonly getDate: (input: Input, context: C) => string | undefined | Promise<string | undefined>;
};
export type LocalDateSection<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly key: "fitch_kit_local_date";
	readonly tag: false;
	readonly render: (input: Input, context: C) => Promise<string | undefined>;
};
export declare function createLocalDateSection<Input extends PromptInput, C>(
	options: LocalDateOptions<Input, C>,
): LocalDateSection<Input, C>;

export type FastModel =
	| { id?: string; provider?: string; api?: string; baseUrl?: string }
	| undefined;
export type GoogleTier = "standard" | "flex" | "priority";
export type FastModeTiers = {
	readonly openaiTier?: "priority" | "ultrafast";
	readonly xaiTier?: "priority";
	readonly googleTier?: GoogleTier;
};
export type FastModeOptions =
	| FastModeTiers
	| ((info: {
			readonly conversationId: string;
			readonly model: FastModel;
	  }) => FastModeTiers | undefined);
/** Payload-only tiers are opt-in. Never set Anthropic speed: Durable cannot atomically
 * attach the matching anthropic-beta header from beforeProviderRequest. */
export declare function createFastModePayloadHook(options: FastModeOptions): PayloadHook;

type GoogleApi = "google-interactions" | "google-generative-ai";
type Usage = {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
};
type AssistantResponse = {
	readonly model: string;
	readonly api: string;
	readonly provider: string;
	readonly usage: Usage;
};
export type GeminiCacheSample = GenerationApi & {
	readonly model: string;
	readonly api: GoogleApi;
	readonly provider: string;
} & (
		| {
				readonly phase: "request";
		  }
		| {
				readonly phase: "response";
				readonly usage: Usage;
		  }
	);
export type GeminiCacheTelemetryOptions = {
	readonly onSample: (sample: GeminiCacheSample) => void | Promise<void>;
};
export type GeminiCacheTelemetryHook = {
	readonly task: "pi.generation";
	readonly handlers: {
		readonly beforeProviderRequest: (
			request: ProviderRequest,
			api: GenerationApi,
		) => Promise<undefined>;
		readonly afterResponse: (message: AssistantResponse, api: GenerationApi) => Promise<void>;
	};
};
/** Emit independent, content-free events keyed by conversation and generation task.
 * A retry or interrupted stream need not have a matching response. */
export declare function createGeminiCacheTelemetryHooks(
	options: GeminiCacheTelemetryOptions,
): GeminiCacheTelemetryHook;

export type FitchKitDurableOptions<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly name?: string;
	readonly calculator?: boolean | CalculatorOptions;
	readonly backtickGuard?: boolean;
	readonly tmuxGuard?: boolean;
	readonly fastMode?: FastModeOptions;
	readonly anthropicImageGuard?: true | AnthropicImageGuardOptions;
	readonly localDate?: LocalDateOptions<Input, C>;
	readonly geminiCacheTelemetry?: GeminiCacheTelemetryOptions;
};
type KitHook = BeforeToolHook | PayloadHook | GeminiCacheTelemetryHook;
export type FitchKitDurableExtension<Input extends PromptInput = PromptInput, C = unknown> = {
	readonly name: string;
	readonly tools?: readonly CalculatorTool[];
	readonly sections?: readonly LocalDateSection<Input, C>[];
	readonly hooks?: readonly KitHook[];
	readonly wraps?: readonly ToolWrap[];
};
export declare function createFitchKitDurableExtension<
	Input extends PromptInput = PromptInput,
	C = unknown,
>(options?: FitchKitDurableOptions<Input, C>): FitchKitDurableExtension<Input, C>;
