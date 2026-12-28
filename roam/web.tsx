import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { BuildIcon, ChatBubbleIcon, requestForm, thingPage } from "@earendil-works/pi-roam/v1/web";
import { type CardCall, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { FitchAskQuestionDescription, FitchAskQuestionForm } from "./ask-question-form.tsx";
import { messages } from "./messages.ts";
import {
	FitchAskQuestionSteerRequest,
	FitchAskQuestionWaitRequest,
	FitchKitSettingsKind,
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

function askQuestionPrompt(call: CardCall): string | undefined {
	if (call.args.kind !== "object") {
		return undefined;
	}
	const direct = nonBlankString(call.args.value.question);
	if (direct !== undefined) {
		return direct;
	}
	const batch = call.args.value.questions;
	if (!Array.isArray(batch)) {
		return undefined;
	}
	for (const entry of batch) {
		if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
			const text = nonBlankString(entry.question);
			if (text !== undefined) {
				return text;
			}
		}
	}
	return undefined;
}

function sessionNameTarget(call: CardCall): string | undefined {
	if (call.args.kind !== "object") {
		return undefined;
	}
	return nonBlankString(call.args.value.name);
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
		describe: (call) => {
			const prompt = askQuestionPrompt(call);
			if (prompt === undefined) {
				return { kind: "agent", verb: messages.message("cardAsked") };
			}
			return { kind: "agent", verb: messages.message("cardAskedWith", prompt), object: prompt };
		},
		running: (call) => {
			const prompt = askQuestionPrompt(call);
			if (prompt === undefined) {
				return { kind: "agent", verb: messages.message("cardAsking") };
			}
			return { kind: "agent", verb: messages.message("cardAskingWith", prompt), object: prompt };
		},
		summary: (count) => ({ message: messages.message("cardAskedTimes", count), count }),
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
		summary: (count) => ({ message: messages.message("cardNamedSessionTimes", count), count }),
	});
});
