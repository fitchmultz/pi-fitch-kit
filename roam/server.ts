import {
	allow,
	checkValue,
	constant,
	defineFacet,
	deny,
	forbidden,
	SessionRequests,
} from "@earendil-works/pi-roam/v1";
import {
	RequestOutcomeOf,
	serveRequestTypes,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	AskQuestionAnswer,
	DEFAULT_FITCH_KIT_SETTINGS,
	FitchAskQuestionOutcome,
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
	FitchKitSettingsKind,
	FitchKitSettingsValue,
} from "./own.ts";

function isAnswer(value: unknown): value is AskQuestionAnswer {
	return checkValue(AskQuestionAnswer, value) === undefined;
}

export default defineFacet((host, facet) => {
	serveRequestTypes(facet, [FitchAskQuestionWaitRequest, FitchAskQuestionSteerRequest]);
	host.serve(
		FitchAskQuestionOutcome,
		({ session }) => ({
			read: async ({ request }, ctx) => {
				// ctx.get keeps the worker principal. SessionRequests checks the asking
				// session against the stored row before we read its server-only outcome.
				const requests = await ctx.get(SessionRequests, { session });
				const { type } = await requests.read({ request }, ctx);
				if (
					type !== FitchAskQuestionSteerRequest.name &&
					type !== FitchAskQuestionWaitRequest.name
				) {
					throw forbidden("Not an ask_question request from this session.");
				}
				const outcome = (await ctx.get(RequestOutcomeOf, { request })).outcome.value;
				switch (outcome.kind) {
					case "resolved":
						if (!isAnswer(outcome.result)) {
							throw new Error("The saved answer does not match this question's format.");
						}
						return { status: outcome.kind, answer: outcome.result };
					case "closed":
						return { status: "withdrawn", why: outcome.why };
					case "declined":
						return {
							status: outcome.kind,
							...(outcome.why === undefined ? {} : { why: outcome.why }),
						};
					case "open":
					case "expired":
					case "gone":
						return { status: outcome.kind };
				}
			},
		}),
		{
			admit: ({ session }, principal) =>
				constant(
					principal.kind === "worker" && principal.session === session
						? allow({})
						: deny("Only this session's worker can read its answers."),
				),
		},
	);
	thingServer(host, FitchKitSettingsKind, {
		values: [FitchKitSettingsValue],
		implement: ({ thing, self }) => {
			const settings = FitchKitSettingsValue.at(self, thing);
			return {
				calculator: () => self.derive([settings.value], ([state]) => state.calculator),
				backtickGuard: () => self.derive([settings.value], ([state]) => state.backtickGuard),
				tmuxGuard: () => self.derive([settings.value], ([state]) => state.tmuxGuard),
				openaiTier: () => self.derive([settings.value], ([state]) => state.openaiTier),
				xaiFast: () => self.derive([settings.value], ([state]) => state.xaiFast),
				anthropicFast: () => self.derive([settings.value], ([state]) => state.anthropicFast),
				googleTier: () => self.derive([settings.value], ([state]) => state.googleTier),
				anthropicImageGuard: () =>
					self.derive([settings.value], ([state]) => state.anthropicImageGuard),
				localDate: () => self.derive([settings.value], ([state]) => state.localDate),
				geminiTelemetry: () => self.derive([settings.value], ([state]) => state.geminiTelemetry),
				configure: (patch, ctx) => settings.update((current) => ({ ...current, ...patch }), ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			await FitchKitSettingsValue.start(thing, { ...DEFAULT_FITCH_KIT_SETTINGS, ...input }, ctx);
		},
	});
});
