import {
	bool,
	checkValue,
	type Context,
	contribute,
	defineFacet,
	described,
	forbidden,
	invalid,
	isChordError,
	type JsonValue,
	lit,
	NAME_MAX,
	obj,
	opt,
	type RequestId,
	type SessionId,
	type SessionRequestReceipt,
	SessionRequests,
	SessionRequestWrites,
	type Static,
	str,
	until,
	withTicks,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import {
	chord,
	type Extension,
	GenerationTask,
	hook,
	type PromptInput,
	raiseAsAgents,
	RequestSettled,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	againWhen,
	answered,
	defineTool,
	HarnessPlugins,
	type InterfaceHeld,
	SessionHarness,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	createFitchKitDurableExtension,
	type GenerationApi,
	type ProviderRequest,
} from "../durable/index.ts";
import { normalize } from "../extensions/ask-question/normalize.ts";
import { formatLocalDate } from "../extensions/local-date-metadata.ts";
import { readMessageOrigin } from "../extensions/message-origin.ts";
import { NamingQueue } from "../extensions/session-name-policy.ts";
import {
	type AskQuestionAnswer,
	AskQuestionArgs,
	AskQuestionResult,
	DEFAULT_FITCH_KIT_SETTINGS,
	FitchAskQuestionOutcome,
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
	FitchKitSettingsKind,
	type FitchKitSettingsState,
	normalizeAskQuestionArgs,
	prepareAskQuestionArgs,
	SETTINGS_READ,
	validateSessionName,
} from "./own.ts";
import { fitchKitPlugin } from "./plugin.ts";

function readAnswer(session: SessionId, request: RequestId, context: Context) {
	return chord(async (ctx) => {
		const questions = await ctx.get(FitchAskQuestionOutcome, { session });
		return questions.read({ request }, ctx);
	}, context);
}

const NOTICE = "Request status update (JSON): ";
const MAX_CACHED_ANSWERS = 256;
const Resolved = obj({ request: str<RequestId>({ min: 1 }), status: lit("resolved") });

function isResolved(data: unknown): data is Static<typeof Resolved> {
	return checkValue(Resolved, data) === undefined;
}

function resolvedRequest(content: string): RequestId | undefined {
	if (!content.startsWith(NOTICE)) {
		return undefined;
	}
	let data: unknown;
	try {
		data = JSON.parse(content.slice(NOTICE.length));
	} catch (error) {
		// A person may also write a message starting with the notice text.
		if (error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
	return isResolved(data) ? data.request : undefined;
}

function isAllowedNoticeOrigin(message: object): boolean {
	if (!("origin" in message) || message.origin === undefined) {
		return true;
	}
	const origin = readMessageOrigin(message);
	return origin !== undefined && origin.kind === "pi" && origin.name === "things";
}

/** Roam steers with a status-only message. Restore the answer in the model's
 * copy on each preparation, including after a restart, without editing history. */
function answerNotices(session: SessionId) {
	const cache = new Map<RequestId, AskQuestionAnswer>();

	async function fetchAnswer(request: RequestId, context: Context) {
		try {
			const { status, answer } = await readAnswer(session, request, context);
			if (status !== "resolved" || answer === undefined) {
				return;
			}
			cache.set(request, answer);
			if (cache.size > MAX_CACHED_ANSWERS) {
				const oldest = cache.keys().next().value;
				if (oldest !== undefined) {
					cache.delete(oldest);
				}
			}
			return answer;
		} catch (error) {
			// Leave malformed or unowned notices in the conversation as written.
			if (isChordError(error) && (error.code === "forbidden" || error.code === "invalid")) {
				return;
			}
			throw error;
		}
	}

	return hook(GenerationTask, {
		beforeRequest: async ({ messages }, _api, context) => {
			const notices = [];
			// Keep this turn's answers even if filling the cache evicts some of them.
			const answers = new Map<RequestId, AskQuestionAnswer | undefined>();
			for (const [index, message] of messages.entries()) {
				if (
					message.role !== "user" ||
					typeof message.content !== "string" ||
					!isAllowedNoticeOrigin(message)
				) {
					continue;
				}
				const request = resolvedRequest(message.content);
				if (request === undefined) {
					continue;
				}
				notices.push({ index, message, request, content: message.content });
				answers.set(request, cache.get(request));
			}
			if (notices.length === 0) {
				return;
			}
			const misses = [...answers.keys()].filter((request) => answers.get(request) === undefined);
			await Promise.all(
				misses.map(async (request) => {
					answers.set(request, await fetchAnswer(request, context));
				}),
			);
			let hydrated: (typeof messages)[number][] | undefined;
			for (const { index, message, request, content } of notices) {
				const answer = answers.get(request);
				if (answer !== undefined) {
					hydrated ??= [...messages];
					hydrated[index] = {
						...message,
						content: `${content}\nAnswer (JSON): ${JSON.stringify(answer)}`,
					};
				}
			}
			return hydrated === undefined ? undefined : { messages: hydrated };
		},
	});
}

function receiptStatus(status: SessionRequestReceipt["status"]) {
	if (status === "open") {
		return "pending";
	}
	return status === "closed" ? "withdrawn" : status;
}

function withdraw(session: SessionId, request: RequestId, context: Context) {
	return chord(async (ctx) => {
		const requests = await ctx.get(SessionRequests, { session });
		const row = await requests.read({ request }, ctx);
		if (
			row.type !== FitchAskQuestionWaitRequest.name &&
			row.type !== FitchAskQuestionSteerRequest.name
		) {
			throw invalid("args", "Send the ID of an ask_question request.");
		}
		const writes = await ctx.get(SessionRequestWrites, { session });
		const { status } = await writes.withdraw({ request }, ctx);
		return answered({ status: receiptStatus(status), requestId: request });
	}, context);
}

function askQuestion(session: SessionId) {
	return defineTool<typeof AskQuestionArgs, JsonValue, RequestId>({
		name: "ask_question",
		direct: true,
		scope: "main",
		description:
			"Ask one or more questions with optional choices and written replies, or wait for a manual step. For each question, list options from most to least recommended. The first is recommended; don't label it as such. Set multiSelect: true only when the user may select multiple options (default false). A typed custom-answer option is added automatically; never include your own. Steer delivers the answer separately. Use readId alone to look up a reply.",
		parameters: AskQuestionArgs,
		prepareArguments: prepareAskQuestionArgs,
		structuredOutputSchema: AskQuestionResult,
		replay: "safe",
		execute: async (args, api, context) => {
			const ask = normalizeAskQuestionArgs(args, normalize);
			if ("dismissId" in ask) {
				return withdraw(session, ask.dismissId, context);
			}
			if ("readId" in ask) {
				return answered({
					requestId: ask.readId,
					...(await readAnswer(session, ask.readId, context)),
				});
			}
			const payload = { input: ask.input, why: "" };
			if (ask.delivery === "steer") {
				const { request, status } = await raiseAsAgents(
					FitchAskQuestionSteerRequest,
					payload,
					context,
				);
				return answered({
					status: receiptStatus(status),
					requestId: request,
					delivery: "steer",
					note: "The answer will arrive in this conversation. To look it up later, call ask_question with readId set to requestId.",
				});
			}
			// Park immediately after raising. Durable keeps early signals and hands even an
			// uncommitted park to cancel on Stop. On close, Roam replays the same raise.
			let request = api.checkpoint;
			if (request === undefined) {
				const receipt = await raiseAsAgents(FitchAskQuestionWaitRequest, payload, context);
				request = receipt.request;
				if (receipt.status !== "open" && receipt.status !== "resolved") {
					return answered({ status: receiptStatus(receipt.status), requestId: request });
				}
			} else {
				const settled = await api.readSignal(RequestSettled, request, context);
				if (settled?.kind === "value") {
					const { status, result } = settled.value;
					return answered(result ?? { status: receiptStatus(status), requestId: request });
				}
			}
			return { kind: "sleep", checkpoint: request, signals: [RequestSettled.key(request)] };
		},
		cancel: async (_args, api, context) => {
			if (api.checkpoint !== undefined) {
				await withdraw(session, api.checkpoint, context);
			}
		},
	});
}

function nameSession(session: SessionId) {
	const queue = new NamingQueue();
	return defineTool({
		name: "name_session",
		structuredOutputSchema: obj({ name: str() }),
		direct: true,
		scope: "main",
		description:
			"Name this session for its broad goal in lowercase kebab-case. Preserve coordinator and each exact subagent-<n> identifier.",
		parameters: obj({
			name: str({ min: 1, max: NAME_MAX }),
			confirmDropReserved: opt(
				described(
					bool(),
					"Only after the user explicitly confirms removing the protected identifiers.",
				),
			),
		}),
		replay: "safe",
		execute: async ({ name, confirmDropReserved }, _api, context) =>
			queue.run(() =>
				chord(async (ctx) => {
					const place = await ctx.get(Workspace, { workspace: session });
					const rename = withTicks(place, "rename");
					if (rename === undefined) {
						throw forbidden("Your role cannot rename this session.");
					}
					validateSessionName(place.info.value.name, name, confirmDropReserved);
					await rename.setName({ name }, ctx);
					return answered({ name });
				}, context),
			),
	});
}

function kit(
	settings: FitchKitSettingsState,
	runtime: WorkerRuntime,
	providerType: (id: string) => string,
): Extension {
	const {
		calculator,
		backtickGuard,
		tmuxGuard,
		searchGuard,
		openaiTier,
		xaiFast,
		googleTier,
		anthropicFast,
	} = settings;
	const extension = createFitchKitDurableExtension<PromptInput, Context>({
		name: fitchKitPlugin.id("agent"),
		calculator,
		backtickGuard,
		tmuxGuard,
		searchGuard,
		fastMode: {
			anthropicFast,
			...(openaiTier === "off" ? {} : { openaiTier }),
			...(googleTier === "off" ? {} : { googleTier }),
			...(xaiFast ? { xaiTier: "priority" } : {}),
		},
		...(settings.anthropicImageGuard ? { anthropicImageGuard: { processor: runtime.images } } : {}),
		...(settings.localDate
			? {
					// Roam has no separate host-committed turn date, so the worker reads the local date for each prompt.
					localDate: { getDate: () => formatLocalDate() },
				}
			: {}),
		...(settings.geminiTelemetry
			? {
					geminiCacheTelemetry: {
						onSample: (sample) =>
							console.info("Gemini cache", { ...sample, provider: providerType(sample.provider) }),
					},
				}
			: {}),
	});
	// Official Roam replaces model.provider with a Thing ID before Durable sees
	// the model. Its held provider still exposes the pi-ai id on its public info.
	const hooks = extension.hooks?.map((registration) => {
		if (registration.task !== "pi.generation") {
			return registration;
		}
		const { beforeProviderRequest } = registration.handlers;
		return {
			task: registration.task,
			handlers: {
				...registration.handlers,
				beforeProviderRequest(request: ProviderRequest, api: GenerationApi) {
					const { model } = request;
					if (model.underlyingProvider !== undefined || model.provider === undefined) {
						return beforeProviderRequest(request, api);
					}
					return beforeProviderRequest(
						{ ...request, model: { ...model, provider: providerType(model.provider) } },
						api,
					);
				},
			},
		};
	});
	return {
		...extension,
		...(calculator
			? { namespace: { name: "fitchmultz__fitch_kit", description: "Fitch Kit calculator." } }
			: {}),
		...(hooks === undefined ? {} : { hooks }),
	};
}

export default defineFacet((host) => {
	contribute(host, fitchKitPlugin.id("worker"), (self) => {
		const runtime = self.registry(WorkerRuntime).value;
		let providers: readonly InterfaceHeld<typeof ModelProvider>[] = [];
		thingHarness(self, ModelProvider, (held) => {
			providers = held;
			return {};
		});
		const providerType = (id: string) =>
			providers.find(({ thing }) => thing === id)?.ref.info.value.providerType ?? id;
		const tools = {
			name: fitchKitPlugin.id("interaction"),
			tools: [askQuestion(runtime.session), nameSession(runtime.session)],
			hooks: [answerNotices(runtime.session)],
		};
		// An always-installed extension can wrap bash as well as provide the default kit
		// when the session holds no settings. The harness watches the nearest readable thing.
		const defaults = kit(DEFAULT_FITCH_KIT_SETTINGS, runtime, providerType);
		const initial = [tools, defaults];
		const wanted = self.writable<readonly Extension[]>(initial);
		const installed = self.writable<readonly Extension[]>(initial);
		self.contribute(HarnessPlugins, installed);
		const plugins = self.registry(HarnessPlugins);
		const harness = self.registry(SessionHarness);
		// Publish from a Chord routine once the harness is open. Changing the
		// registry inside the first part callback races the harness's own opening.
		self.on(wanted, async ({ value }, ctx) => {
			await until(harness, (session) => session !== undefined, ctx);
			installed.set(value);
		});
		thingHarness(self, FitchKitSettingsKind, (held) => {
			const thing = held.findLast(({ granted }) => granted.has("read"));
			const read = thing && withTicks(thing.ref, "read");
			const configured =
				read === undefined
					? defaults
					: kit(
							{
								calculator: read.calculator.value,
								backtickGuard: read.backtickGuard.value,
								tmuxGuard: read.tmuxGuard.value,
								searchGuard: read.searchGuard.value,
								openaiTier: read.openaiTier.value,
								xaiFast: read.xaiFast.value,
								anthropicFast: read.anthropicFast.value,
								googleTier: read.googleTier.value,
								anthropicImageGuard: read.anthropicImageGuard.value,
								localDate: read.localDate.value,
								geminiTelemetry: read.geminiTelemetry.value,
							},
							runtime,
							providerType,
						);
			wanted.set(configured === defaults ? initial : [tools, configured]);
			return {
				ready: async (ctx) => {
					await until(plugins, (value) => value.get(configured.name)?.value === configured, ctx);
				},
				again: againWhen<string | boolean, string | boolean>(
					read === undefined ? [] : SETTINGS_READ.map((key) => read[key]),
					(value) => value,
				),
			};
		});
	});
});
