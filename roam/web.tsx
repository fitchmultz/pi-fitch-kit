import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { BuildIcon, ChatBubbleIcon, requestForm, thingPage } from "@earendil-works/pi-roam/v1/web";
import { type CardCall, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { isRecord } from "./ask-question-arguments.ts";
import { FitchAskQuestionDescription, FitchAskQuestionForm } from "./ask-question-form.tsx";
import { messages } from "./messages.ts";
import {
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
	FitchKitSettingsKind,
	prepareAskQuestionArgs,
	SETTINGS_READ,
} from "./own.ts";
import { FitchKitSettings, FitchKitSettingsMake } from "./settings-ui.tsx";

function nonBlankString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

type AskQuestionCard =
	| { readonly kind: "read" }
	| { readonly kind: "dismiss" }
	| { readonly kind: "ask" }
	| { readonly kind: "prompt"; readonly prompt: string }
	| { readonly kind: "count"; readonly count: number };

function askQuestionCard(call: CardCall): AskQuestionCard {
	if (call.args.kind !== "object") {
		return { kind: "ask" };
	}
	const args = prepareAskQuestionArgs(call.args.value);
	if (nonBlankString(args["readId"]) !== undefined) {
		return { kind: "read" };
	}
	if (nonBlankString(args["dismissId"]) !== undefined) {
		return { kind: "dismiss" };
	}
	const batch = args["questions"];
	if (Array.isArray(batch) && batch.length > 0) {
		const prompts: string[] = [];
		for (const entry of batch) {
			if (isRecord(entry)) {
				const text = nonBlankString(entry["question"]);
				if (text !== undefined) {
					prompts.push(text);
				}
			}
		}
		if (prompts.length > 1) {
			return { kind: "count", count: prompts.length };
		}
		const only = prompts.at(0);
		return only === undefined ? { kind: "ask" } : { kind: "prompt", prompt: only };
	}
	const direct = nonBlankString(args["question"]);
	return direct === undefined ? { kind: "ask" } : { kind: "prompt", prompt: direct };
}

function askQuestionLabel(call: CardCall, running: boolean) {
	const target = askQuestionCard(call);
	if (target.kind === "read") {
		return {
			kind: "agent" as const,
			verb: messages.message(running ? "cardReadingQuestion" : "cardReadQuestion"),
		};
	}
	if (target.kind === "dismiss") {
		return {
			kind: "agent" as const,
			verb: messages.message(running ? "cardDismissingQuestion" : "cardDismissedQuestion"),
		};
	}
	if (target.kind === "count") {
		return {
			kind: "agent" as const,
			verb: messages.message(running ? "cardAskingTimes" : "cardAskedTimes", target.count),
		};
	}
	if (target.kind === "prompt") {
		return {
			kind: "agent" as const,
			verb: messages.message(running ? "cardAskingWith" : "cardAskedWith", target.prompt),
			object: target.prompt,
		};
	}
	return {
		kind: "agent" as const,
		verb: messages.message(running ? "cardAsking" : "cardAsked"),
	};
}

function sessionNameTarget(call: CardCall): string | undefined {
	if (call.args.kind !== "object") {
		return undefined;
	}
	return nonBlankString(call.args.value["name"]);
}

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);

	requestForm(self, FitchAskQuestionWaitRequest, FitchAskQuestionForm, {
		title: messages.message("requestTitle"),
		description: FitchAskQuestionDescription,
		icon: ChatBubbleIcon,
		keepDraft: true,
	});
	requestForm(self, FitchAskQuestionSteerRequest, FitchAskQuestionForm, {
		title: messages.message("requestTitle"),
		description: FitchAskQuestionDescription,
		icon: ChatBubbleIcon,
		keepDraft: true,
	});

	thingPage(self, FitchKitSettingsKind, {
		title: messages.message("kindTitle"),
		icon: BuildIcon,
		views: [],
		configuration: true,
		make: { component: FitchKitSettingsMake },
		settings: { component: FitchKitSettings, read: SETTINGS_READ },
	});

	toolCard(self, "ask_question", {
		describe: (call) => askQuestionLabel(call, false),
		running: (call) => askQuestionLabel(call, true),
		summary: (count, place) => ({
			message: messages.message("cardAskedSummary", count, place),
			count,
		}),
	});

	toolCard(self, "name_session", {
		describe: (call) => {
			const name = sessionNameTarget(call);
			if (name === undefined) {
				return { kind: "edit", verb: messages.message("cardNamedSessionNameless") };
			}
			return { kind: "edit", verb: messages.message("cardNamedSession", name), object: name };
		},
		running: (call) => {
			const name = sessionNameTarget(call);
			if (name === undefined) {
				return { kind: "edit", verb: messages.message("cardNamingSessionNameless") };
			}
			return { kind: "edit", verb: messages.message("cardNamingSession", name), object: name };
		},
		summary: (count, place) => ({
			message: messages.message("cardNamedSessionTimes", count, place),
			count,
		}),
	});
});
