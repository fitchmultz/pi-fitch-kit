import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RequestId } from "@earendil-works/pi-roam/v1";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { AddThing, type RequestFormProps, ThingPart } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { type ReactElement, useState } from "react";
import { FitchAskQuestionDescription, FitchAskQuestionForm } from "../ask-question-form.tsx";
import { type AskQuestionAnswer, type AskQuestionInput, FitchKitSettingsKind } from "../own.ts";

function toRequestId(raw: string): RequestId {
	const check = (value: string): value is RequestId => value.length > 0;
	assert.ok(check(raw));
	return raw;
}

const REQUEST_ID = toRequestId("req_test_1");

type HarnessProps = {
	readonly page: ComponentPage;
	readonly input: AskQuestionInput;
	readonly compact?: boolean;
	readonly status?: RequestFormProps<AskQuestionInput, AskQuestionAnswer>["status"];
	readonly canAnswer?: boolean;
	readonly refreshing?: boolean;
	readonly failed?: boolean;

	readonly mine?: AskQuestionAnswer | null | undefined;
	readonly initialDraft?: AskQuestionAnswer | undefined;
	readonly onAnswer?: (value: AskQuestionAnswer) => void;
	readonly onDecline?: () => void;
	readonly onExpand?: () => void;
};

function AskFormHarness({
	page,
	input,
	compact = false,
	status = "open",
	canAnswer = true,
	refreshing = false,
	failed = false,

	mine,
	initialDraft,
	onAnswer,
	onDecline,
	onExpand,
}: HarnessProps): ReactElement {
	const [draft, setDraft] = useState<AskQuestionAnswer | undefined>(initialDraft);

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
			request={REQUEST_ID}
			setDraft={setDraft}
			status={status}
			why=""
			workspace={page.team}
		/>
	);
}

function queryElement(selector: string): HTMLElement {
	const element = document.querySelector(selector);
	assert.ok(element instanceof HTMLElement, `Expected HTMLElement matching ${selector}`);
	return element;
}

function queryInput(selector: string): HTMLInputElement {
	const element = document.querySelector(selector);
	assert.ok(element instanceof HTMLInputElement, `Expected HTMLInputElement matching ${selector}`);
	return element;
}

function queryTextArea(selector: string): HTMLTextAreaElement {
	const element = document.querySelector(selector);
	assert.ok(
		element instanceof HTMLTextAreaElement,
		`Expected HTMLTextAreaElement matching ${selector}`,
	);
	return element;
}

function suite(name: string, body: () => void): void {
	Promise.resolve(describe(name, body)).catch(() => undefined);
}

function testCase(name: string, body: () => Promise<void>): void {
	Promise.resolve(it(name, body)).catch(() => undefined);
}

suite("FitchAskQuestionForm", () => {
	testCase(
		"handles single-select choices, Other custom input, and preserves custom text across switches",
		async () => {
			const page = await componentPage();
			const answers: AskQuestionAnswer[] = [];
			const input: AskQuestionInput = {
				mode: "questions",
				questions: [
					{
						id: "color",
						question: "Favorite color?",
						options: ["Red", "Blue"],
					},
				],
			};

			page.render(
				<AskFormHarness
					input={input}
					onAnswer={(value) => {
						answers.push(value);
					}}
					page={page}
				/>,
			);

			const otherRadio = await waitFor(() => queryElement('[data-fitchkit-other="color"]'));
			await page.user.click(otherRadio);
			const customInput = await waitFor(() => queryInput('[data-fitchkit-custom-input="color"]'));
			await page.user.type(customInput, "Emerald");

			// Switch to an offered choice and submit: offered choice submits without inactive custom text.
			await page.user.click(queryElement('[data-fitchkit-option="Red"]'));
			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => assert.equal(answers.length, 1));
			assert.deepEqual(answers[0], {
				mode: "questions",
				answers: [
					{
						id: "color",
						selectedOptions: ["Red"],
						wasCustom: false,
						display: "Red",
					},
				],
			});

			// Switch back to Other: draft custom text is still preserved.
			await page.user.click(queryElement('[data-fitchkit-other="color"]'));
			const restoredInput = await waitFor(() => queryInput('[data-fitchkit-custom-input="color"]'));
			assert.equal(restoredInput.value, "Emerald");

			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => assert.equal(answers.length, 2));
			assert.deepEqual(answers[1], {
				mode: "questions",
				answers: [
					{
						id: "color",
						selectedOptions: [],
						customText: "Emerald",
						wasCustom: true,
						display: "Emerald",
					},
				],
			});
		},
	);

	testCase(
		"handles multi-select combinations with Other and preserves custom text when unchecked",
		async () => {
			const page = await componentPage();
			const answers: AskQuestionAnswer[] = [];
			const input: AskQuestionInput = {
				mode: "questions",
				questions: [
					{
						id: "targets",
						question: "Which platforms?",
						options: ["macOS", "Linux"],
						multiSelect: true,
					},
				],
			};

			page.render(
				<AskFormHarness
					input={input}
					onAnswer={(value) => {
						answers.push(value);
					}}
					page={page}
				/>,
			);

			const macOption = await waitFor(() => queryElement('[data-fitchkit-option="macOS"]'));
			await page.user.click(macOption);
			await page.user.click(queryElement('[data-fitchkit-other="targets"]'));
			const customInput = await waitFor(() => queryInput('[data-fitchkit-custom-input="targets"]'));
			await page.user.type(customInput, "Termux");

			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => assert.equal(answers.length, 1));
			assert.deepEqual(answers[0], {
				mode: "questions",
				answers: [
					{
						id: "targets",
						selectedOptions: ["macOS"],
						customText: "Termux",
						wasCustom: true,
						display: "macOS, Termux",
					},
				],
			});

			// Uncheck Other: inactive custom text is excluded from submission, but retained if re-checked.
			await page.user.click(queryElement('[data-fitchkit-other="targets"]'));
			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => assert.equal(answers.length, 2));
			assert.deepEqual(answers[1], {
				mode: "questions",
				answers: [
					{
						id: "targets",
						selectedOptions: ["macOS"],
						wasCustom: false,
						display: "macOS",
					},
				],
			});

			await page.user.click(queryElement('[data-fitchkit-other="targets"]'));
			const restoredInput = await waitFor(() =>
				queryInput('[data-fitchkit-custom-input="targets"]'),
			);
			assert.equal(restoredInput.value, "Termux");
		},
	);

	testCase(
		"handles multi-question batches, validation, Expand in compact mode, and Decline",
		async () => {
			const page = await componentPage();
			const answers: AskQuestionAnswer[] = [];
			let expanded = 0;
			let declined = 0;
			const input: AskQuestionInput = {
				mode: "questions",
				questions: [
					{ id: "q1", question: "Pick a branch", options: ["main", "next"] },
					{ id: "q2", question: "Release notes" },
				],
			};

			page.render(
				<AskFormHarness
					compact
					input={input}
					onAnswer={(value) => {
						answers.push(value);
					}}
					onDecline={() => {
						declined += 1;
					}}
					onExpand={() => {
						expanded += 1;
					}}
					page={page}
				/>,
			);

			await page.screen.findByText("Question 1 of 2");
			await page.screen.findByText("Question 2 of 2");

			const expandButton = queryElement("[data-fitchkit-expand]");
			const firstHeader = queryElement('[data-fitchkit-question-header="q1"]');
			const firstProgress = queryElement('[data-fitchkit-question="q1"] [data-fitchkit-progress]');
			assert.equal(
				expandButton.closest('[data-fitchkit-question-header="q1"]'),
				firstHeader,
				"Expand button should pair on the first question header row",
			);
			assert.ok(
				Math.abs(
					expandButton.getBoundingClientRect().top - firstProgress.getBoundingClientRect().top,
				) < 16,
				"Expand button should align horizontally with Question 1 of 2",
			);

			await page.user.click(expandButton);
			assert.equal(expanded, 1);

			// Clicking Send before answering surfaces distinct field-scoped inline errors without submitting.
			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			const q1Error = await waitFor(() => queryElement('[data-fitchkit-field-error="q1"]'));
			const q2Error = queryElement('[data-fitchkit-field-error="q2"]');
			assert.equal(q1Error.textContent, "Choose an option or write an answer.");
			assert.equal(q2Error.textContent, "Write an answer.");
			assert.equal(
				page.screen.getByRole("alert").textContent,
				"Answer every question before sending.",
			);
			assert.equal(answers.length, 0);

			await page.user.click(queryElement('[data-fitchkit-option="next"]'));
			const textInput = queryTextArea('[data-fitchkit-text-input="q2"]');
			await page.user.type(textInput, "Ship it");

			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => assert.equal(answers.length, 1));
			assert.deepEqual(answers[0], {
				mode: "questions",
				answers: [
					{ id: "q1", selectedOptions: ["next"], wasCustom: false, display: "next" },
					{
						id: "q2",
						selectedOptions: [],
						customText: "Ship it",
						wasCustom: true,
						display: "Ship it",
					},
				],
			});

			await page.user.click(page.screen.getByRole("button", { name: "Decline" }));
			assert.equal(declined, 1);
		},
	);

	testCase("handles handoff mode with Done, Unable, and optional note", async () => {
		const page = await componentPage();
		const answers: AskQuestionAnswer[] = [];
		const input: AskQuestionInput = {
			mode: "handoff",
			question: "Tap Touch ID to approve the hardware key.",
		};

		page.render(
			<div>
				<h3 data-test-description="">
					<FitchAskQuestionDescription input={input} />
				</h3>
				<AskFormHarness
					input={input}
					onAnswer={(value) => {
						answers.push(value);
					}}
					page={page}
				/>
			</div>,
		);

		const description = await waitFor(() => queryElement("[data-test-description]"));
		assert.equal(description.textContent, "Tap Touch ID to approve the hardware key.");
		await page.screen.findByText("Manual step");
		assert.equal(
			queryElement('[data-fitchkit-ask-form="handoff"]').textContent.includes(input.question),
			false,
			"Handoff form body should not duplicate the description heading",
		);
		const noteField = queryTextArea("[data-fitchkit-handoff-note]");
		assert.equal(noteField.placeholder, "Add details for the agent");
		await page.user.type(noteField, "Approved on MacBook");

		await page.user.click(queryElement('[data-fitchkit-handoff="done"]'));
		await waitFor(() => assert.equal(answers.length, 1));
		assert.deepEqual(answers[0], {
			mode: "handoff",
			handoff: "done",
			note: "Approved on MacBook",
		});

		await page.user.clear(noteField);
		await page.user.click(queryElement('[data-fitchkit-handoff="unable"]'));
		await waitFor(() => assert.equal(answers.length, 2));
		assert.deepEqual(answers[1], {
			mode: "handoff",
			handoff: "unable",
		});
	});

	testCase("renders read-only summaries for settled and already-answered requests", async () => {
		const page = await componentPage();
		const input: AskQuestionInput = {
			mode: "questions",
			questions: [{ id: "q1", question: "Continue?", options: ["Yes", "No"] }],
		};
		const mine: AskQuestionAnswer = {
			mode: "questions",
			answers: [{ id: "q1", selectedOptions: ["Yes"], wasCustom: false, display: "Yes" }],
		};

		page.render(
			<AskFormHarness canAnswer={false} input={input} mine={mine} page={page} status="open" />,
		);

		await page.screen.findByText("Yes");
		assert.equal(page.screen.queryByRole("button", { name: "Send answer" }), null);
		assert.equal(
			queryElement('[data-fitchkit-settled="questions"]').textContent.includes("Continue?"),
			false,
			"Single-question settled summary should not repeat the heading prompt",
		);

		const batchInput: AskQuestionInput = {
			mode: "questions",
			questions: [
				{ id: "q1", question: "Continue?", options: ["Yes", "No"] },
				{ id: "q2", question: "Target env?", options: ["Staging", "Prod"] },
			],
		};
		const batchMine: AskQuestionAnswer = {
			mode: "questions",
			answers: [
				{ id: "q1", selectedOptions: ["Yes"], wasCustom: false, display: "Yes" },
				{ id: "q2", selectedOptions: ["Staging"], wasCustom: false, display: "Staging" },
			],
		};
		page.render(
			<AskFormHarness
				canAnswer={false}
				input={batchInput}
				mine={batchMine}
				page={page}
				status="resolved"
			/>,
		);
		await page.screen.findByText("Target env?");
		await page.screen.findByText("Staging");

		const handoffMine: AskQuestionAnswer = {
			mode: "handoff",
			handoff: "done",
			note: "Completed manually",
		};
		page.render(
			<AskFormHarness
				canAnswer={false}
				input={{ mode: "handoff", question: "Sign in" }}
				mine={handoffMine}
				page={page}
				status="resolved"
			/>,
		);

		await page.screen.findByText("Done");
		await page.screen.findByText("Completed manually");
	});

	testCase("adapts action bar layout to stacked touch targets on mobile viewports", async () => {
		const page = await componentPage({ viewport: PHONE });
		page.render(
			<AskFormHarness
				compact
				input={{
					mode: "questions",
					questions: [
						{ id: "q1", question: "First?", options: ["A", "B"] },
						{ id: "q2", question: "Second?", options: ["C", "D"] },
					],
				}}
				page={page}
			/>,
		);

		const actions = await waitFor(() => queryElement('[data-fitchkit-actions="stacked"]'));
		assert.ok(actions.closest("[data-fitchkit-narrow]") !== null);
	});
	testCase(
		"enforces coarse-pointer touch targets and places Expand before Send and Decline on narrow phones",
		async () => {
			const page = await componentPage({ viewport: PHONE });
			assert.equal(window.matchMedia("(pointer: coarse)").matches, true);

			page.render(
				<AskFormHarness
					compact
					input={{
						mode: "questions",
						questions: [
							{
								id: "deploy",
								question: "Pick a deployment target",
								options: ["Canary", "Staging", "US-East", "US-West", "EU-Central"],
							},
						],
					}}
					page={page}
				/>,
			);

			await waitFor(() => queryElement('[data-fitchkit-actions="stacked"]'));

			const radioControls = [
				queryElement('[data-fitchkit-option="Canary"]'),
				queryElement('[data-fitchkit-option="EU-Central"]'),
				queryElement('[data-fitchkit-other="deploy"]'),
			];
			for (const control of radioControls) {
				const row = control.closest("label");
				assert.ok(row instanceof HTMLLabelElement);
				assert.ok(
					row.getBoundingClientRect().height >= 44,
					`Expected radio row >= 44px, got ${row.getBoundingClientRect().height}`,
				);
			}

			const expandButton = queryElement("[data-fitchkit-expand]");
			const sendButton = page.screen.getByRole("button", { name: "Send answer" });
			const declineButton = page.screen.getByRole("button", { name: "Decline" });

			const expandRect = expandButton.getBoundingClientRect();
			const sendRect = sendButton.getBoundingClientRect();
			const declineRect = declineButton.getBoundingClientRect();

			assert.ok(
				expandRect.height >= 44,
				`Expected Expand button >= 44px, got ${expandRect.height}`,
			);
			assert.ok(
				expandRect.top < sendRect.top,
				`Expected Expand (${expandRect.top}) above Send answer (${sendRect.top})`,
			);
			assert.ok(
				sendRect.top < declineRect.top,
				`Expected Send answer (${sendRect.top}) above Decline (${declineRect.top})`,
			);

			page.render(
				<AskFormHarness
					compact
					input={{
						mode: "questions",
						questions: [
							{
								id: "targets",
								question: "Which platforms?",
								options: ["macOS", "Linux", "Termux"],
								multiSelect: true,
							},
						],
					}}
					page={page}
				/>,
			);

			const checkboxControls = await waitFor(() => [
				queryElement('[data-fitchkit-option="macOS"]'),
				queryElement('[data-fitchkit-option="Linux"]'),
				queryElement('[data-fitchkit-other="targets"]'),
			]);
			for (const control of checkboxControls) {
				const row = control.closest("label");
				assert.ok(row instanceof HTMLLabelElement);
				assert.ok(
					row.getBoundingClientRect().height >= 44,
					`Expected checkbox row >= 44px, got ${row.getBoundingClientRect().height}`,
				);
			}

			page.render(
				<AskFormHarness
					compact
					input={{ mode: "handoff", question: "Approve hardware key" }}
					page={page}
				/>,
			);
			const handoffExpand = await waitFor(() => queryElement("[data-fitchkit-expand]"));
			assert.ok(
				handoffExpand.getBoundingClientRect().height >= 44,
				`Expected handoff Expand button >= 44px, got ${handoffExpand.getBoundingClientRect().height}`,
			);
		},
	);

	testCase(
		"links multi-select fieldsets to the form-level failure alert when submission fails",
		async () => {
			const page = await componentPage();
			page.render(
				<AskFormHarness
					failed
					input={{
						mode: "questions",
						questions: [
							{
								id: "multi",
								question: "Which regions?",
								options: ["US", "EU"],
								multiSelect: true,
							},
						],
					}}
					page={page}
				/>,
			);

			const multiFieldset = await waitFor(() =>
				queryElement('[data-fitchkit-question="multi"] fieldset'),
			);
			const alert = await page.screen.findByRole("alert");
			assert.ok(alert.id.length > 0);
			assert.equal(multiFieldset.getAttribute("aria-describedby"), alert.id);
		},
	);

	testCase(
		"labels the write-in option distinctly when an offered choice already says Other",
		async () => {
			const page = await componentPage();
			page.render(
				<AskFormHarness
					input={{
						mode: "questions",
						questions: [{ id: "choice", question: "Pick one", options: ["First", "Other"] }],
					}}
					page={page}
				/>,
			);

			const writeIn = await waitFor(() => queryElement('[data-fitchkit-other="choice"]'));
			assert.match(writeIn.closest("label")?.textContent ?? "", /Write your answer/);
		},
	);

	testCase("keeps the write-in distinct when both default labels are offered", async () => {
		const page = await componentPage();
		const answers: AskQuestionAnswer[] = [];
		const options = ["Other", "Write your answer"];
		page.render(
			<AskFormHarness
				input={{
					mode: "questions",
					questions: [{ id: "choice", question: "Pick one", options }],
				}}
				onAnswer={(value) => {
					answers.push(value);
				}}
				page={page}
			/>,
		);

		const writeIn = await waitFor(() => queryElement('[data-fitchkit-other="choice"]'));
		assert.ok(page.screen.getByRole("radio", { name: "Write your answer (2)" }) === writeIn);
		for (const name of options) {
			assert.notEqual(page.screen.getByRole("radio", { name }), writeIn);
		}
		await page.user.click(writeIn);
		await page.user.type(await page.screen.findByRole("textbox"), "Plum");
		await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
		await waitFor(() => assert.equal(answers.length, 1));
		assert.deepEqual(answers[0], {
			mode: "questions",
			answers: [
				{
					id: "choice",
					selectedOptions: [],
					customText: "Plum",
					wasCustom: true,
					display: "Plum",
				},
			],
		});
	});

	testCase(
		"marks unanswered multi-select fieldsets invalid and keeps remaining errors visible while editing",
		async () => {
			const page = await componentPage();
			page.render(
				<AskFormHarness
					input={{
						mode: "questions",
						questions: [
							{ id: "single", question: "Single?", options: ["One", "Two"] },
							{
								id: "multi",
								question: "Multi?",
								options: ["Alpha", "Beta"],
								multiSelect: true,
							},
						],
					}}
					page={page}
				/>,
			);

			const sendButton = await page.screen.findByRole("button", { name: "Send answer" });
			await page.user.click(sendButton);

			const singleError = await waitFor(() => queryElement('[data-fitchkit-field-error="single"]'));
			assert.match(singleError.textContent, /Choose an option or write an answer\./);

			const multiFieldset = await waitFor(() =>
				queryElement('[data-fitchkit-question="multi"] fieldset'),
			);
			assert.equal(multiFieldset.getAttribute("aria-invalid"), "true");
			const describedBy = multiFieldset.getAttribute("aria-describedby");
			assert.ok(describedBy !== null && describedBy.length > 0);
			const inlineError = document.getElementById(describedBy);
			assert.ok(inlineError !== null);
			assert.match(inlineError.textContent, /Choose an option or write an answer\./);
			assert.equal(
				page.screen.getByRole("alert").textContent,
				"Answer every question before sending.",
			);

			// Answering the first question clears its inline error while keeping multi-select highlighted.
			await page.user.click(queryElement('[data-fitchkit-option="One"]'));
			await waitFor(() =>
				assert.equal(document.querySelector('[data-fitchkit-field-error="single"]'), null),
			);
			assert.equal(multiFieldset.getAttribute("aria-invalid"), "true");

			// Answering the multi-select clears its invalid state and inline error automatically.
			await page.user.click(queryElement('[data-fitchkit-option="Alpha"]'));
			await waitFor(() => assert.equal(multiFieldset.getAttribute("aria-invalid"), null));
			assert.equal(document.querySelector('[data-fitchkit-field-error="multi"]'), null);
		},
	);

	testCase(
		"keeps draft mounted with focus and caret intact while refreshing, blocking actions until refresh completes",
		async () => {
			const page = await componentPage();
			const answers: AskQuestionAnswer[] = [];
			let declined = 0;
			const input: AskQuestionInput = {
				mode: "questions",
				questions: [{ id: "notes", question: "Deployment notes" }],
			};

			function RefreshableHarness(): ReactElement {
				const [refreshing, setRefreshing] = useState(false);
				return (
					<div>
						<button
							data-toggle-refresh=""
							onMouseDown={(event) => {
								event.preventDefault();
							}}
							onClick={() => {
								setRefreshing((current) => !current);
							}}
							type="button"
						>
							Toggle refresh
						</button>
						<AskFormHarness
							canAnswer={!refreshing}
							input={input}
							onAnswer={(value) => {
								answers.push(value);
							}}
							onDecline={() => {
								declined += 1;
							}}
							page={page}
							refreshing={refreshing}
						/>
					</div>
				);
			}

			page.render(<RefreshableHarness />);

			const textInput = await waitFor(() => queryTextArea('[data-fitchkit-text-input="notes"]'));
			await page.user.click(textInput);
			await page.user.type(textInput, "Ship to canary");
			textInput.setSelectionRange(5, 7);
			assert.ok(document.activeElement === textInput);
			assert.equal(textInput.selectionStart, 5);
			assert.equal(textInput.selectionEnd, 7);

			// Begin background refresh: form stays mounted, input stays editable and focused with caret intact, actions disable.
			await page.user.click(queryElement("[data-toggle-refresh]"));

			const sendButton = page.screen.getByRole("button", { name: "Send answer" });
			const declineButton = page.screen.getByRole("button", { name: "Decline" });
			await waitFor(() => assert.equal(sendButton.hasAttribute("disabled"), true));
			assert.equal(declineButton.hasAttribute("disabled"), true);

			assert.ok(queryTextArea('[data-fitchkit-text-input="notes"]') === textInput);
			assert.equal(textInput.disabled, false);
			assert.equal(textInput.value, "Ship to canary");
			assert.ok(document.activeElement === textInput);
			assert.equal(textInput.selectionStart, 5);
			assert.equal(textInput.selectionEnd, 7);

			// Programmatic form submit stays blocked while refreshing.
			const form = queryElement('[data-fitchkit-ask-form="questions"]');
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			assert.equal(answers.length, 0);
			assert.equal(declined, 0);

			// End background refresh: focus and caret survive and submission works again.
			await page.user.click(queryElement("[data-toggle-refresh]"));
			await waitFor(() => assert.equal(sendButton.hasAttribute("disabled"), false));
			assert.equal(declineButton.hasAttribute("disabled"), false);
			assert.ok(document.activeElement === textInput);
			assert.equal(textInput.selectionStart, 5);
			assert.equal(textInput.selectionEnd, 7);

			await page.user.click(sendButton);
			await waitFor(() => assert.equal(answers.length, 1));
			assert.deepEqual(answers[0], {
				mode: "questions",
				answers: [
					{
						id: "notes",
						selectedOptions: [],
						customText: "Ship to canary",
						wasCustom: true,
						display: "Ship to canary",
					},
				],
			});
		},
	);

	testCase(
		"renders concise description headers without repeating single-question prompts",
		async () => {
			const page = await componentPage();
			const singleInput: AskQuestionInput = {
				mode: "questions",
				questions: [{ id: "only", question: "Continue deployment?", options: ["Yes", "No"] }],
			};
			const batchInput: AskQuestionInput = {
				mode: "questions",
				questions: [
					{ id: "q1", question: "First question?", options: ["A", "B"] },
					{ id: "q2", question: "Second question?" },
				],
			};

			page.render(
				<div>
					<h3 data-desc-single="">
						<FitchAskQuestionDescription input={singleInput} />
					</h3>
					<h3 data-desc-batch="">
						<FitchAskQuestionDescription input={batchInput} />
					</h3>
					<AskFormHarness input={singleInput} page={page} />
				</div>,
			);

			const singleDesc = await waitFor(() => queryElement("[data-desc-single]"));
			assert.equal(singleDesc.textContent, "Continue deployment?");
			assert.equal(queryElement("[data-desc-batch]").textContent, "2 questions");

			const legend = await waitFor(() => queryElement('[data-fitchkit-prompt="only"]'));
			assert.equal(legend.textContent, "Continue deployment?");
			assert.equal(getComputedStyle(legend).clipPath, "inset(50%)");
			assert.ok(legend.getBoundingClientRect().width <= 1);
		},
	);
});

suite("FitchKitSettings UI", () => {
	testCase(
		"renders all settings groups, toggles switches, updates tiers, and respects read-only roles",
		async () => {
			const page = await componentPage({ as: "admin" });
			const settings = await page.make(FitchKitSettingsKind, { name: "Fitch Kit settings" });

			page.render(
				<ThingPart part="Settings" readOnly={false} thing={settings} workspace={page.team} />,
			);

			await page.screen.findByText("Tools & guards");
			await page.screen.findByText("Fast & priority tiers");
			await page.screen.findByText("Context & telemetry");

			const calcSwitch = await waitFor(() => queryElement('[data-fitchkit-setting="calculator"]'));
			assert.equal(calcSwitch.hasAttribute("data-checked"), true);

			await page.user.click(calcSwitch);
			await waitFor(() => assert.equal(calcSwitch.hasAttribute("data-checked"), false));

			const xaiSwitch = queryElement('[data-fitchkit-setting="xaiFast"]');
			assert.equal(xaiSwitch.hasAttribute("data-checked"), false);
			await page.user.click(xaiSwitch);
			await waitFor(() => assert.equal(xaiSwitch.hasAttribute("data-checked"), true));

			const openaiCombo = queryElement('[data-fitchkit-setting="openaiTier"] [role="combobox"]');
			await page.user.click(openaiCombo);
			const ultrafastItem = await waitFor(() =>
				queryElement('[data-open] [data-pick-option="ultrafast"]'),
			);
			await page.user.click(ultrafastItem);
			await waitFor(() => assert.equal(openaiCombo.textContent, "Ultrafast"));

			// Refused write shows the kit's error line.
			page.calls.refuse(FitchKitSettingsKind, "configure", new Error("Policy blocked"));
			await page.user.click(queryElement('[data-fitchkit-setting="localDate"]'));
			await waitFor(() =>
				assert.match(
					document.querySelector("[data-error-line]")?.textContent ?? "",
					/Policy blocked/,
				),
			);

			// Switching role to viewer makes switches disabled and removes tier comboboxes.
			await page.setRole("viewer");
			await waitFor(() =>
				assert.equal(
					document.querySelector('[data-fitchkit-setting="openaiTier"] [role="combobox"]'),
					null,
				),
			);
		},
	);

	testCase("stages choices in FitchKitSettingsMake and submits them via Make", async () => {
		const page = await componentPage({ as: "admin" });

		page.render(
			<AddThing
				onAdded={() => undefined}
				onClose={() => undefined}
				start={{ kind: FitchKitSettingsKind.name }}
				workspace={page.team}
			/>,
		);

		const anthropicSwitch = await waitFor(() =>
			queryElement('[data-fitchkit-setting="anthropicFast"]'),
		);
		await page.user.click(anthropicSwitch);
		await waitFor(() => assert.equal(anthropicSwitch.hasAttribute("data-checked"), true));

		await page.user.click(queryElement("[data-things-make-go]"));
		await waitFor(() => {
			const makeCalls = page.calls.log.filter((call) => call.method === "makeThing");
			assert.equal(makeCalls.length, 1);
		});
	});
	testCase(
		"reflects real pending state on switches and tier pickers while configure is in flight",
		async () => {
			const page = await componentPage({ as: "admin" });
			const settings = await page.make(FitchKitSettingsKind, { name: "Fitch Kit settings" });

			page.render(
				<ThingPart part="Settings" readOnly={false} thing={settings} workspace={page.team} />,
			);

			const settingsRoot = await waitFor(() => queryElement("[data-fitchkit-settings]"));
			const calcSwitch = queryElement('[data-fitchkit-setting="calculator"]');
			const backtickSwitch = queryElement('[data-fitchkit-setting="backtickGuard"]');
			const openaiCombo = queryElement('[data-fitchkit-setting="openaiTier"] [role="combobox"]');
			const googleCombo = queryElement('[data-fitchkit-setting="googleTier"] [role="combobox"]');

			assert.equal(settingsRoot.getAttribute("aria-busy"), "false");
			assert.equal(calcSwitch.hasAttribute("data-disabled"), false);
			assert.equal(openaiCombo.hasAttribute("data-readonly"), false);

			const held = page.calls.hold(FitchKitSettingsKind, "configure");
			await page.user.click(calcSwitch);
			await held.made;

			await waitFor(() => assert.equal(settingsRoot.getAttribute("aria-busy"), "true"));
			assert.equal(calcSwitch.hasAttribute("data-disabled"), true);
			assert.equal(backtickSwitch.hasAttribute("data-disabled"), true);
			assert.equal(openaiCombo.hasAttribute("data-readonly"), true);
			assert.equal(googleCombo.hasAttribute("data-readonly"), true);

			// Rapid interaction while pending does not fire an overlapping configure call.
			await page.user.click(backtickSwitch);
			await page.user.click(openaiCombo);
			const inFlightConfigures = page.calls.log.filter(
				(call) => call.contract === FitchKitSettingsKind.name && call.method === "configure",
			);
			assert.equal(inFlightConfigures.length, 1);
			assert.equal(document.querySelector('[data-open] [data-pick-option="ultrafast"]'), null);

			held.release();

			await waitFor(() => assert.equal(settingsRoot.getAttribute("aria-busy"), "false"));
			await waitFor(() => assert.equal(calcSwitch.hasAttribute("data-checked"), false));
			assert.equal(calcSwitch.hasAttribute("data-disabled"), false);
			assert.equal(backtickSwitch.hasAttribute("data-disabled"), false);
			assert.equal(openaiCombo.hasAttribute("data-readonly"), false);
			assert.equal(googleCombo.hasAttribute("data-readonly"), false);

			// Controls work normally again once settled.
			await page.user.click(openaiCombo);
			const ultrafastItem = await waitFor(() =>
				queryElement('[data-open] [data-pick-option="ultrafast"]'),
			);
			await page.user.click(ultrafastItem);
			await waitFor(() => assert.equal(openaiCombo.textContent, "Ultrafast"));
		},
	);
});
