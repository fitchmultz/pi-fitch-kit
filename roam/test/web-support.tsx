import assert from "node:assert/strict";
import type { RequestId } from "@earendil-works/pi-roam/v1";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import type { RequestFormProps } from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useState } from "react";
import { FitchAskQuestionForm } from "../ask-question-form.tsx";
import { type AskQuestionAnswer, type AskQuestionInput, isRequestId } from "../own.ts";

export function toRequestId(raw: string): RequestId {
	assert.ok(isRequestId(raw), `Expected a valid Roam request ID: ${raw}`);
	return raw;
}

export function uniqueRequestId(prefix = "req_test"): RequestId {
	return toRequestId(`${prefix}_${crypto.randomUUID()}`);
}

export type HarnessProps = {
	readonly page: ComponentPage;
	readonly input: AskQuestionInput;
	readonly request?: RequestId;
	readonly compact?: boolean;
	readonly status?: RequestFormProps<AskQuestionInput, AskQuestionAnswer>["status"];
	readonly canAnswer?: boolean;
	readonly refreshing?: boolean;
	readonly failed?: boolean;
	readonly mine?: AskQuestionAnswer | null | undefined;
	readonly onAnswer?: (value: AskQuestionAnswer) => void;
	readonly onDecline?: () => void;
	readonly onExpand?: () => void;
};

export function AskFormHarness({
	page,
	input,
	request,
	compact = false,
	status = "open",
	canAnswer = true,
	refreshing = false,
	failed = false,
	mine,
	onAnswer,
	onDecline,
	onExpand,
}: HarnessProps): ReactElement {
	const [defaultRequest] = useState<RequestId>(() => uniqueRequestId());
	const [draft, setDraft] = useState<AskQuestionAnswer | undefined>(undefined);

	return (
		<FitchAskQuestionForm
			answer={async (value) => {
				onAnswer?.(value);
			}}
			asker="Agent"
			canAnswer={canAnswer}
			compact={compact}
			decline={async () => {
				onDecline?.();
			}}
			draft={draft}
			failed={failed}
			input={input}
			mine={mine}
			openSheet={() => {
				onExpand?.();
			}}
			pending={false}
			place="Team"
			progress={{ answered: 0, declined: 0, of: 1 }}
			refreshing={refreshing}
			request={request ?? defaultRequest}
			setDraft={setDraft}
			status={status}
			why=""
			workspace={page.team}
		/>
	);
}

export function queryElement(selector: string): HTMLElement {
	const element = document.querySelector(selector);
	assert.ok(element instanceof HTMLElement, `Expected HTMLElement matching ${selector}`);
	return element;
}

export function queryInput(selector: string): HTMLInputElement {
	const element = document.querySelector(selector);
	assert.ok(element instanceof HTMLInputElement, `Expected HTMLInputElement matching ${selector}`);
	return element;
}

export function queryTextArea(selector: string): HTMLTextAreaElement {
	const element = document.querySelector(selector);
	assert.ok(
		element instanceof HTMLTextAreaElement,
		`Expected HTMLTextAreaElement matching ${selector}`,
	);
	return element;
}
