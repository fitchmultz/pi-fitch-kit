import {
	allow,
	checkValue,
	constant,
	defineFacet,
	deny,
	forbidden,
	type IdOf,
	keyed,
	method,
	obj,
	SessionRequests,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import {
	type Applied,
	checkLocks,
	policySnapshot,
	RequestOutcomeOf,
	serveRequestTypes,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	AskQuestionAnswer,
	changes,
	DEFAULT_FITCH_KIT_SETTINGS,
	fields,
	FitchAskQuestionOutcome,
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
	FitchKitSettingsKind,
	SETTINGS_READ,
	settings,
} from "./own.ts";
import { fitchKitPlugin } from "./plugin.ts";

// Chord doesn't persist no-op writes. Keep the old defaults for existing things
// with no document, including pi.json opt-outs Roam already marked as applied.
const LEGACY_FITCH_KIT_SETTINGS = {
	...DEFAULT_FITCH_KIT_SETTINGS,
	anthropicImageGuard: false,
	localDate: false,
	geminiTelemetry: false,
};

// Keep the existing thingValue owner and document name so stored settings can migrate.
const { searchGuard: _searchGuard, ...legacyFields } = fields;
const StoredV1 = obj({ value: obj(legacyFields) });
const Stored = obj({ value: settings });

function isStoredV1(value: unknown): value is Static<typeof StoredV1> {
	return checkValue(StoredV1, value) === undefined;
}

const Configurations = fitchKitPlugin.document("configuration", {
	version: 2,
	schema: Stored,
	keyed: true,
	persist: true,
	initial: () => ({ value: LEGACY_FITCH_KIT_SETTINGS }),
	migrate(old, from) {
		if (from !== 1 || !isStoredV1(old)) {
			throw new Error(`Cannot upgrade Fitch Kit settings from version ${from}.`);
		}
		return { value: { ...old.value, searchGuard: DEFAULT_FITCH_KIT_SETTINGS.searchGuard } };
	},
	checkpointWhen: () => true,
});
const thingId = str<IdOf<typeof FitchKitSettingsKind>>();
const SettingsStore = fitchKitPlugin.local("configuration", {
	version: 3,
	params: {},
	members: {
		configurations: keyed(Stored),
		set: method(obj({ thing: thingId, patch: changes })),
		clear: method(obj({ thing: thingId })),
	},
});
const WRITTEN: Applied = { kind: "written" };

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
	host.serve(SettingsStore, (_params, self) => {
		const configurations = self.document(Configurations);
		const policy = policySnapshot(self);
		return {
			configurations,
			set: ({ thing, patch }, ctx) =>
				self.tx(async (tx) => {
					const draft = await tx.draft(configurations, thing);
					const next = { ...draft.value, ...patch };
					const edits = SETTINGS_READ.map((field) => ({
						field,
						from: draft.value[field],
						to: next[field],
					}));
					tx.check(() => checkLocks(policy, FitchKitSettingsKind.name, thing, edits, ctx));
					draft.value = next;
					return null;
				}, ctx),
			clear: async ({ thing }, ctx) => {
				await configurations.retire(thing, ctx);
				return null;
			},
		};
	});
	thingServer(host, FitchKitSettingsKind, {
		implement: ({ thing, self }) => {
			const store = self.get(SettingsStore, {});
			const stored = store.configurations.at(thing);
			function field<K extends keyof typeof fields>(key: K) {
				return self.derive([stored], ([{ value }]) => value[key]);
			}
			return {
				calculator: () => field("calculator"),
				backtickGuard: () => field("backtickGuard"),
				tmuxGuard: () => field("tmuxGuard"),
				searchGuard: () => field("searchGuard"),
				openaiTier: () => field("openaiTier"),
				xaiFast: () => field("xaiFast"),
				anthropicFast: () => field("anthropicFast"),
				googleTier: () => field("googleTier"),
				anthropicImageGuard: () => field("anthropicImageGuard"),
				localDate: () => field("localDate"),
				geminiTelemetry: () => field("geminiTelemetry"),
				configure: (patch, ctx) => store.set({ thing, patch }, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			const store = await ctx.get(SettingsStore, {});
			await store.set({ thing, patch: { ...DEFAULT_FITCH_KIT_SETTINGS, ...input } }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(SettingsStore, {})).clear({ thing }, ctx);
		},
		policy: {
			value: {
				fields,
				read: async (thing, ctx) => {
					const store = await ctx.get(SettingsStore, {});
					return (await store.configurations.get(thing, ctx))?.value ?? LEGACY_FITCH_KIT_SETTINGS;
				},
				apply: async (thing, patch, ctx) => {
					await (await ctx.get(SettingsStore, {})).set({ thing, patch }, ctx);
					return Object.fromEntries(Object.keys(patch).map((field) => [field, WRITTEN]));
				},
			},
			lock: { withholds: ["edit"] },
		},
	});
});
