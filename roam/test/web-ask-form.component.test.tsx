import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RequestId } from "@earendil-works/pi-roam/v1";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { type ReactElement, useState } from "react";
import { FitchAskQuestionDescription, FitchAskQuestionForm } from "../ask-question-form.tsx";
import type { AskQuestionAnswer, AskQuestionInput } from "../own.ts";
import {
	AskFormHarness,
	queryElement,
	queryInput,
	queryTextArea,
	uniqueRequestId,
} from "./web-support.tsx";

describe("FitchAskQuestionForm", () => {
	it("handles single-select choices, Other custom input, and preserves custom text across switches", async () => {
		const page = await componentPage();
		const answers: AskQuestionAnswer[] = [];
		const input: AskQuestionInput = {
			mode: "questions",
			questions: [{ id: "color", question: "Favorite color?", options: ["Red", "Blue"] }],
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

		await page.user.click(await waitFor(() => queryElement('[data-fitchkit-other="color"]')));
		const customInput = await waitFor(() => queryInput('[data-fitchkit-custom-input="color"]'));
		await page.user.type(customInput, "Emerald");

		// Switching to an offered choice submits without inactive custom text.
		await page.user.click(queryElement('[data-fitchkit-option="Red"]'));
		await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
		await waitFor(() => assert.equal(answers.length, 1));
		assert.deepEqual(answers[0], {
			mode: "questions",
			answers: [{ id: "color", selectedOptions: ["Red"], wasCustom: false, display: "Red" }],
		});

		// Switching back to Other retains the unsent custom draft.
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
	});

	it("handles multi-select combinations with Other and preserves custom text when unchecked", async () => {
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

		await page.user.click(await waitFor(() => queryElement('[data-fitchkit-option="macOS"]')));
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

		// Unchecking Other omits inactive custom text on submit, but retains it if re-checked.
		await page.user.click(queryElement('[data-fitchkit-other="targets"]'));
		await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
		await waitFor(() => assert.equal(answers.length, 2));
		assert.deepEqual(answers[1], {
			mode: "questions",
			answers: [{ id: "targets", selectedOptions: ["macOS"], wasCustom: false, display: "macOS" }],
		});

		await page.user.click(queryElement('[data-fitchkit-other="targets"]'));
		const restoredInput = await waitFor(() => queryInput('[data-fitchkit-custom-input="targets"]'));
		assert.equal(restoredInput.value, "Termux");
	});

	it("disambiguates the write-in radio label when offered choices collide with default labels", async () => {
		const page = await componentPage();
		const answers: AskQuestionAnswer[] = [];
		const cases = [
			{
				key: "other",
				options: ["First", "Other"],
				expectedLabel: "Write your answer",
			},
			{
				key: "both",
				options: ["Other", "Write your answer"],
				expectedLabel: "Write your answer (2)",
			},
		];

		for (const testCase of cases) {
			page.render(
				<AskFormHarness
					input={{
						mode: "questions",
						questions: [{ id: "choice", question: "Pick one", options: testCase.options }],
					}}
					key={testCase.key}
					onAnswer={(value) => {
						answers.push(value);
					}}
					page={page}
				/>,
			);

			const writeIn = await waitFor(() => {
				const radio = queryElement('[data-fitchkit-other="choice"]');
				assert.ok(
					page.screen.getByRole("radio", { name: testCase.expectedLabel }) === radio,
					`Expected write-in radio labeled "${testCase.expectedLabel}"`,
				);
				return radio;
			});
			for (const offered of testCase.options) {
				assert.ok(
					page.screen.getByRole("radio", { name: offered }) !== writeIn,
					`Expected offered radio "${offered}" to stay distinct from write-in`,
				);
			}
		}

		await page.user.click(queryElement('[data-fitchkit-other="choice"]'));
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

	it("handles handoff mode with Done, Unable, and optional note", async () => {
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
		assert.equal(description.textContent, input.question);
		await page.screen.findByText("Manual step");
		assert.equal(
			queryElement('[data-fitchkit-ask-form="handoff"]').textContent.includes(input.question),
			false,
			"Handoff form body should not duplicate the description heading",
		);

		const noteField = queryTextArea("[data-fitchkit-handoff-note]");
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

	it("renders concise description headers without visually repeating single-question prompts", async () => {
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
	});

	it("renders read-only summaries for settled and already-answered requests", async () => {
		const page = await componentPage();
		page.render(
			<AskFormHarness
				canAnswer={false}
				input={{
					mode: "questions",
					questions: [{ id: "q1", question: "Continue?", options: ["Yes", "No"] }],
				}}
				key="single-settled"
				mine={{
					mode: "questions",
					answers: [{ id: "q1", selectedOptions: ["Yes"], wasCustom: false, display: "Yes" }],
				}}
				page={page}
				status="open"
			/>,
		);

		await page.screen.findByText("Yes");
		assert.ok(
			page.screen.queryByRole("button", { name: "Send answer" }) === null,
			"Expected Send answer button to be hidden when settled",
		);
		assert.equal(
			queryElement('[data-fitchkit-settled="questions"]').textContent.includes("Continue?"),
			false,
			"Single-question settled summary should not repeat the heading prompt",
		);

		page.render(
			<AskFormHarness
				canAnswer
				input={{
					mode: "questions",
					questions: [
						{ id: "q1", question: "Continue?", options: ["Yes", "No"] },
						{ id: "q2", question: "Target env?", options: ["Staging", "Prod"] },
					],
				}}
				key="batch-settled"
				mine={{
					mode: "questions",
					answers: [
						{ id: "q1", selectedOptions: ["Yes"], wasCustom: false, display: "Yes" },
						{ id: "q2", selectedOptions: ["Staging"], wasCustom: false, display: "Staging" },
					],
				}}
				page={page}
				status="resolved"
			/>,
		);
		const settledPrompt = await page.screen.findByText("Target env?");
		const settledAnswer = await page.screen.findByText("Staging");
		for (const element of [settledPrompt, settledAnswer]) {
			assert.equal(getComputedStyle(element).whiteSpace, "pre-wrap");
			assert.equal(getComputedStyle(element).overflowWrap, "anywhere");
		}

		page.render(
			<AskFormHarness
				canAnswer
				input={{ mode: "handoff", question: "Sign in" }}
				key="handoff-settled"
				mine={{ mode: "handoff", handoff: "done", note: "Completed manually" }}
				page={page}
				status="resolved"
			/>,
		);

		await page.screen.findByText("Done");
		const settledNote = await page.screen.findByText("Completed manually");
		assert.equal(getComputedStyle(settledNote).whiteSpace, "pre-wrap");
		assert.equal(getComputedStyle(settledNote).overflowWrap, "anywhere");
	});

	it("marks only the chosen handoff or question action as sending while keeping focus", async () => {
		const page = await componentPage();
		const answers: AskQuestionAnswer[] = [];
		const declines: number[] = [];
		const releases: Array<() => void> = [];

		function PendingHarness({
			input,
			reportParentPending = true,
		}: {
			readonly input: AskQuestionInput;
			readonly reportParentPending?: boolean;
		}): ReactElement {
			const [request] = useState<RequestId>(() => uniqueRequestId("req_pending"));
			const [pending, setPending] = useState(false);
			const [draft, setDraft] = useState<AskQuestionAnswer | undefined>(undefined);
			const hold = (): Promise<void> =>
				new Promise((resolve) => {
					if (reportParentPending) {
						setPending(true);
					}
					releases.push(() => {
						setPending(false);
						resolve();
					});
				});
			return (
				<FitchAskQuestionForm
					answer={async (value) => {
						await hold();
						answers.push(value);
					}}
					asker="Agent"
					canAnswer
					compact
					decline={async () => {
						await hold();
						declines.push(1);
					}}
					draft={draft}
					failed={false}
					input={input}
					mine={undefined}
					openSheet={() => undefined}
					pending={pending}
					place="Team"
					progress={{ answered: 0, declined: 0, of: 1 }}
					refreshing={false}
					request={request}
					setDraft={setDraft}
					status="open"
					why=""
					workspace={page.team}
				/>
			);
		}

		async function verifyPendingAction(
			activePage: ComponentPage,
			target: HTMLElement,
			idleLabel: string,
			siblings: readonly HTMLElement[],
			assertCompleted: () => void,
			disabledControl?: HTMLTextAreaElement,
		): Promise<void> {
			target.focus();
			await activePage.user.click(target);
			await waitFor(() => {
				assert.equal(target.textContent, "Sending…");
				assert.equal(target.getAttribute("aria-busy"), "true");
			});
			assert.ok(
				document.activeElement === target,
				`Expected focus to stay on "${idleLabel}" while sending`,
			);
			for (const sibling of siblings) {
				assert.equal(sibling.getAttribute("aria-busy"), null);
				assert.equal(sibling.hasAttribute("disabled"), true);
			}
			if (disabledControl !== undefined) {
				assert.equal(disabledControl.disabled, true);
			}
			releases.shift()?.();
			await waitFor(assertCompleted);
			await waitFor(() => assert.equal(target.textContent, idleLabel));
			if (disabledControl !== undefined) {
				assert.equal(disabledControl.disabled, false);
			}
		}

		page.render(
			<PendingHarness
				input={{ mode: "handoff", question: "Approve hardware key" }}
				key="handoff-pending"
				reportParentPending={false}
			/>,
		);
		const done = await waitFor(() => queryElement('[data-fitchkit-handoff="done"]'));
		const unable = queryElement('[data-fitchkit-handoff="unable"]');
		const handoffNote = queryTextArea("[data-fitchkit-handoff-note]");
		const handoffDecline = page.screen.getByRole("button", { name: "Decline" });

		await verifyPendingAction(
			page,
			unable,
			"Unable to complete",
			[done, handoffDecline],
			() => assert.equal(answers.length, 1),
			handoffNote,
		);
		await verifyPendingAction(page, done, "Done", [unable, handoffDecline], () =>
			assert.equal(answers.length, 2),
		);

		page.render(
			<PendingHarness
				input={{
					mode: "questions",
					questions: [{ id: "deploy", question: "Where?", options: ["Canary", "Staging"] }],
				}}
				key="question-pending"
			/>,
		);
		const send = await waitFor(() => page.screen.getByRole("button", { name: "Send answer" }));
		const questionDecline = page.screen.getByRole("button", { name: "Decline" });

		await verifyPendingAction(page, questionDecline, "Decline", [send], () =>
			assert.equal(declines.length, 1),
		);
		await page.user.click(queryElement('[data-fitchkit-option="Staging"]'));
		await verifyPendingAction(page, send, "Send answer", [questionDecline], () =>
			assert.equal(answers.length, 3),
		);
	});

	it("keeps draft mounted with focus and caret intact while refreshing, blocking actions until refresh completes", async () => {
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
						canAnswer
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
		assert.ok(document.activeElement === textInput, "Expected text input to be focused");
		assert.equal(textInput.selectionStart, 5);
		assert.equal(textInput.selectionEnd, 7);

		// Begin background refresh: input stays mounted and focused with caret intact, actions disable.
		await page.user.click(queryElement("[data-toggle-refresh]"));
		const sendButton = page.screen.getByRole("button", { name: "Send answer" });
		const declineButton = page.screen.getByRole("button", { name: "Decline" });
		await waitFor(() => assert.equal(sendButton.hasAttribute("disabled"), true));
		assert.equal(declineButton.hasAttribute("disabled"), true);

		assert.ok(
			queryTextArea('[data-fitchkit-text-input="notes"]') === textInput,
			"Expected text input to stay mounted across refresh",
		);
		assert.equal(textInput.disabled, false);
		assert.equal(textInput.value, "Ship to canary");
		assert.ok(
			document.activeElement === textInput,
			"Expected focus to stay on text input while refreshing",
		);
		assert.equal(textInput.selectionStart, 5);
		assert.equal(textInput.selectionEnd, 7);

		// Programmatic form submit stays blocked while refreshing.
		queryElement('[data-fitchkit-ask-form="questions"]').dispatchEvent(
			new Event("submit", { bubbles: true, cancelable: true }),
		);
		assert.equal(answers.length, 0);
		assert.equal(declined, 0);

		// End background refresh: focus and caret survive and submission works again.
		await page.user.click(queryElement("[data-toggle-refresh]"));
		await waitFor(() => assert.equal(sendButton.hasAttribute("disabled"), false));
		assert.equal(declineButton.hasAttribute("disabled"), false);
		assert.ok(document.activeElement === textInput, "Expected focus to survive refresh completion");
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
	});
});
