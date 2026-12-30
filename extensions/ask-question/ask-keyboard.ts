/** Keyboard-mode ask flow: full-screen form plus cooperative-bus wiring. */

import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { isAbortError } from "../errno.ts";
import type { FormTheme, FormWidgetUi } from "./form-page.ts";
// This module is already lazy. A nested native import bypasses official Pi's host aliases.
import { QuestionForm, type FormKeys } from "./question-form.ts";
import type { QuestionObserver, QuestionPi } from "./question-observer.ts";
import type { Presentation } from "./form-answers.ts";
import type { NormalizedQuestion, QuestionResult, QuestionTimeout } from "./types.ts";

type DisposableComponent = Component & { dispose?: () => void };

/** Host UI subset needed to run the full-screen keyboard question form. */
export type QuestionUi = FormWidgetUi & {
	custom: (
		factory: (
			tui: TUI,
			theme: FormTheme,
			keybindings: FormKeys,
			done: (result: QuestionResult) => void,
		) => DisposableComponent | Promise<DisposableComponent>,
		options?: Parameters<ExtensionContext["ui"]["custom"]>[1],
	) => Promise<QuestionResult>;
};

const isSignalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/** Ask through the full-screen keyboard UI with cooperative-bus support. */
export async function askWithKeyboard(params: {
	questions: NormalizedQuestion[];
	ui: QuestionUi;
	pi: QuestionPi;
	observer: QuestionObserver;
	presentation: Presentation;
	timeout: QuestionTimeout;
	signal: AbortSignal | undefined;
}): Promise<QuestionResult> {
	const { presentation, signal } = params;
	if (isSignalAborted(signal)) {
		return { answers: [], cancelled: true };
	}
	const promptId = presentation.mode === "steer" ? randomUUID() : presentation.promptId;
	let form: QuestionForm | undefined;
	try {
		return await params.ui.custom(
			(tui, theme, keys, done) => {
				form = new QuestionForm(
					{
						questions: params.questions,
						promptId,
						ui: params.ui,
						pi: params.pi,
						observer: params.observer,
						presentation,
						timeout: params.timeout,
						signal,
						onDone: done,
					},
					tui,
					theme,
					keys,
				);
				return form;
			},
			{
				overlay: true,
				...(presentation.mode === "steer"
					? {}
					: { blocked: { kind: "question" as const, message: presentation.summary } }),
				overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" },
				onHandle: (handle) => {
					form?.attachOverlay(handle);
				},
			},
		);
	} catch (error: unknown) {
		if (isSignalAborted(signal) || isAbortError(error)) {
			return { answers: [], cancelled: true };
		}
		throw error;
	} finally {
		form?.release();
	}
}
