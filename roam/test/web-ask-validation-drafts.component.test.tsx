import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { deleteDraft, recalledDraft, rememberDraft } from "../ask-question-drafts.ts";
import type { AskQuestionAnswer, AskQuestionInput } from "../own.ts";
import {
	AskFormHarness,
	type HarnessProps,
	queryElement,
	queryInput,
	queryTextArea,
	toRequestId,
	uniqueRequestId,
} from "./web-support.tsx";

describe("FitchAskQuestionForm validation and drafts", () => {
	it("shows one inline error for an unanswered single question and places a blank write-in error below the input", async () => {
		const page = await componentPage();
		page.render(
			<AskFormHarness
				input={{
					mode: "questions",
					questions: [{ id: "color", question: "Favorite color?", options: ["Red", "Blue"] }],
				}}
				page={page}
			/>,
		);

		const sendButton = await page.screen.findByRole("button", { name: "Send answer" });
		await page.user.click(sendButton);

		const error = await waitFor(() => queryElement('[data-fitchkit-field-error="color"]'));
		assert.equal(error.textContent, "Choose an option or write an answer.");
		assert.ok(
			page.screen.queryByRole("alert") === null,
			"Single-question validation should not repeat the inline error as a form-level alert",
		);
		const group = queryElement('[data-fitchkit-question="color"] [role="radiogroup"]');
		assert.equal(group.getAttribute("aria-invalid"), "true");
		assert.equal(group.getAttribute("aria-describedby"), error.id);

		await page.user.click(queryElement('[data-fitchkit-other="color"]'));
		const writeIn = await waitFor(() => queryInput('[data-fitchkit-custom-input="color"]'));
		await page.user.click(sendButton);
		await waitFor(() =>
			assert.ok(document.activeElement === writeIn, "Expected focus on blank write-in input"),
		);

		const writeInError = queryElement('[data-fitchkit-field-error="color"]');
		assert.equal(writeInError.textContent, "Write an answer.");
		assert.ok(
			writeInError.getBoundingClientRect().top >= writeIn.getBoundingClientRect().bottom,
			"Write-in error should render below the input",
		);
		assert.equal(writeIn.getAttribute("aria-invalid"), "true");
		assert.equal(writeIn.getAttribute("aria-describedby"), writeInError.id);

		await page.user.click(queryElement('[data-fitchkit-option="Red"]'));
		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-fitchkit-field-error="color"]') === null,
				"Expected field error to clear after selecting an option",
			),
		);
	});

	it("handles multi-question batches, compact Expand alignment, validation focus precedence, and Decline", async () => {
		const page = await componentPage();
		const answers: AskQuestionAnswer[] = [];
		let expanded = 0;
		let declined = 0;

		page.render(
			<AskFormHarness
				compact
				input={{
					mode: "questions",
					questions: [
						{ id: "q1", question: "Pick a branch", options: ["main", "next"] },
						{ id: "q2", question: "Release notes" },
					],
				}}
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
		assert.ok(
			expandButton.closest('[data-fitchkit-question-header="q1"]') === firstHeader,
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

		await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
		const q1Error = await waitFor(() => queryElement('[data-fitchkit-field-error="q1"]'));
		assert.equal(q1Error.textContent, "Choose an option or write an answer.");
		assert.equal(queryElement('[data-fitchkit-field-error="q2"]').textContent, "Write an answer.");
		assert.equal(
			page.screen.getByRole("alert").textContent,
			"Answer every question before sending.",
		);
		assert.equal(answers.length, 0);

		// Blank Other on q1 must focus q1's write-in rather than skipping ahead to q2's textarea.
		await page.user.click(queryElement('[data-fitchkit-other="q1"]'));
		const q1WriteIn = await waitFor(() => queryInput('[data-fitchkit-custom-input="q1"]'));
		await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
		await waitFor(() =>
			assert.ok(
				document.activeElement === q1WriteIn,
				"Expected focus on first unanswered question's blank write-in input",
			),
		);

		await page.user.click(queryElement('[data-fitchkit-option="next"]'));
		await page.user.type(queryTextArea('[data-fitchkit-text-input="q2"]'), "Ship it");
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
	});

	it("wires multi-select fieldsets and labeled write-in inputs to validation and failure alerts", async () => {
		const page = await componentPage();
		page.render(
			<AskFormHarness
				input={{
					mode: "questions",
					questions: [
						{ id: "single", question: "Pick one", options: ["One", "Two"] },
						{ id: "multi", question: "Pick many", options: ["Alpha", "Beta"], multiSelect: true },
					],
				}}
				key="validation"
				page={page}
			/>,
		);

		const sendButton = await page.screen.findByRole("button", { name: "Send answer" });
		await page.user.click(sendButton);

		const singleError = await waitFor(() => queryElement('[data-fitchkit-field-error="single"]'));
		assert.equal(singleError.textContent, "Choose an option or write an answer.");
		const multiFieldset = queryElement('[data-fitchkit-question="multi"] fieldset');
		assert.equal(multiFieldset.getAttribute("aria-invalid"), "true");
		const describedBy = multiFieldset.getAttribute("aria-describedby");
		assert.ok(describedBy !== null && describedBy.length > 0);
		assert.equal(
			document.getElementById(describedBy)?.textContent,
			"Choose an option or write an answer.",
		);
		assert.equal(
			page.screen.getByRole("alert").textContent,
			"Answer every question before sending.",
		);

		// Blank Other write-in inputs carry question-scoped accessible names and prompt for text.
		await page.user.click(queryElement('[data-fitchkit-other="single"]'));
		await page.user.click(queryElement('[data-fitchkit-other="multi"]'));
		const singleInput = await waitFor(() =>
			page.screen.getByRole("textbox", { name: "Write your answer: Pick one" }),
		);
		const multiInput = page.screen.getByRole("textbox", { name: "Write your answer: Pick many" });
		assert.ok(
			singleInput !== multiInput,
			"Expected distinct write-in inputs for single and multi questions",
		);

		await page.user.click(sendButton);
		await waitFor(() => {
			assert.equal(
				queryElement('[data-fitchkit-field-error="single"]').textContent,
				"Write an answer.",
			);
			assert.equal(
				queryElement('[data-fitchkit-field-error="multi"]').textContent,
				"Write an answer.",
			);
		});

		// Answering one question clears only its error until remaining questions are answered.
		await page.user.click(queryElement('[data-fitchkit-option="One"]'));
		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-fitchkit-field-error="single"]') === null,
				"Expected single-question error to clear once answered",
			),
		);
		assert.equal(multiFieldset.getAttribute("aria-invalid"), "true");

		await page.user.click(queryElement('[data-fitchkit-other="multi"]'));
		await page.user.click(queryElement('[data-fitchkit-option="Alpha"]'));
		await waitFor(() => assert.equal(multiFieldset.getAttribute("aria-invalid"), null));
		assert.ok(
			document.querySelector('[data-fitchkit-field-error="multi"]') === null,
			"Expected multi-select error to clear once answered",
		);

		// A send failure links the multi-select fieldset to the form-level failure alert.
		page.render(
			<AskFormHarness
				failed
				input={{
					mode: "questions",
					questions: [
						{ id: "regions", question: "Which regions?", options: ["US", "EU"], multiSelect: true },
					],
				}}
				key="send-failed"
				page={page}
			/>,
		);
		const failedFieldset = await waitFor(() =>
			queryElement('[data-fitchkit-question="regions"] fieldset'),
		);
		const alert = await page.screen.findByRole("alert");
		assert.ok(alert.id.length > 0);
		assert.equal(failedFieldset.getAttribute("aria-describedby"), alert.id);
	});

	it("scrolls to and focuses the first invalid question control on failed Send", async () => {
		const page = await componentPage();
		page.render(
			<AskFormHarness
				input={{
					mode: "questions",
					questions: [
						{ id: "first", question: "First?", options: ["A"] },
						{ id: "second", question: "Second?", options: ["B"] },
					],
				}}
				page={page}
			/>,
		);
		await page.screen.findByText("Question 2 of 2");
		await page.user.click(queryElement('[data-fitchkit-option="A"]'));

		const scrolls: Array<{ target: Element; options: ScrollIntoViewOptions | undefined }> = [];
		const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
		assert.ok(original);
		Element.prototype.scrollIntoView = function (
			this: Element,
			options?: boolean | ScrollIntoViewOptions,
		) {
			scrolls.push({ target: this, options: typeof options === "object" ? options : undefined });
		};
		try {
			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => {
				const second = queryElement('[data-fitchkit-question="second"]');
				assert.ok(
					document.activeElement instanceof HTMLElement,
					"Expected an HTMLElement to receive focus on invalid submit",
				);
				assert.ok(
					second.contains(document.activeElement),
					"Expected focus to move inside the first invalid question",
				);
			});
			const focused = document.activeElement;
			assert.ok(focused instanceof HTMLElement);
			assert.ok(
				scrolls.some(({ target, options }) => target === focused && options?.block === "nearest"),
			);
		} finally {
			Object.defineProperty(Element.prototype, "scrollIntoView", original);
		}
	});

	it("restores a partial draft on reload and keeps it through failed sends and lost access until settlement", async () => {
		const page = await componentPage();
		const request = uniqueRequestId("req_draft_storage");
		const otherRequest = uniqueRequestId("req_draft_other");
		const storageKey = `fitchkit.ask-question-draft:${request}`;
		const input: AskQuestionInput = {
			mode: "questions",
			questions: [
				{ id: "notes", question: "Deployment notes" },
				{ id: "owner", question: "Who will deploy?" },
			],
		};
		const notes = () => queryTextArea('[data-fitchkit-text-input="notes"]');
		const owner = () => queryTextArea('[data-fitchkit-text-input="owner"]');
		let visit = 0;
		let attempts = 0;
		const renderForm = (
			state: Pick<HarnessProps, "request" | "status" | "canAnswer" | "failed"> = {},
		) => {
			visit += 1;
			page.render(
				<AskFormHarness
					input={input}
					key={visit}
					onAnswer={() => {
						attempts += 1;
					}}
					page={page}
					request={request}
					{...state}
				/>,
			);
		};

		try {
			renderForm();
			await page.user.type(await waitFor(notes), "After lunch");
			const partial = sessionStorage.getItem(storageKey);
			assert.ok(partial !== null);

			// A fresh mount reads only tab storage, not stale module state.
			sessionStorage.removeItem(storageKey);
			renderForm();
			await waitFor(() => assert.equal(notes().value, ""));

			sessionStorage.setItem(storageKey, partial);
			renderForm();
			await waitFor(() => assert.equal(notes().value, "After lunch"));
			assert.equal(owner().value, "");

			await page.user.type(owner(), "Alex");
			const complete = sessionStorage.getItem(storageKey);
			assert.ok(complete !== null);

			// Roam resolves the callback even when reporting send failure through props.
			await page.user.click(page.screen.getByRole("button", { name: "Send answer" }));
			await waitFor(() => assert.equal(attempts, 1));
			renderForm({ failed: true });
			await page.screen.findByRole("alert");
			assert.equal(sessionStorage.getItem(storageKey), complete);

			renderForm({ canAnswer: false });
			await waitFor(() =>
				assert.ok(
					document.querySelector("[data-fitchkit-ask-form]") === null,
					"Expected form to unmount when canAnswer becomes false",
				),
			);
			assert.equal(sessionStorage.getItem(storageKey), complete);

			renderForm();
			await waitFor(() => assert.equal(owner().value, "Alex"));
			assert.equal(notes().value, "After lunch");

			renderForm({ request: otherRequest });
			await waitFor(() => assert.equal(notes().value, ""));
			assert.equal(owner().value, "");

			renderForm({ status: "declined" });
			await waitFor(() => assert.equal(sessionStorage.getItem(storageKey), null));
			renderForm();
			await waitFor(() => assert.equal(notes().value, ""));
			assert.equal(owner().value, "");
		} finally {
			deleteDraft(request);
			deleteDraft(otherRequest);
		}
	});

	it("keeps all unsaved drafts in memory when tab storage is full and ignores malformed stored JSON", () => {
		const requests = Array.from({ length: 80 }, (_, index) => toRequestId(`req_quota_${index}`));
		const [first, next] = requests;
		const latest = requests.at(-1);
		assert.ok(first !== undefined && next !== undefined && latest !== undefined);

		const key = `fitchkit.ask-question-draft:${first}`;
		const earlier = { mode: "handoff", handoff: "done", note: "Before editing" } as const;
		const updated = { ...earlier, note: "Latest edit" };
		const setItem = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem");
		assert.ok(setItem !== undefined);
		sessionStorage.setItem(key, "{");
		try {
			assert.equal(recalledDraft(first), undefined);
			Object.defineProperty(Storage.prototype, "setItem", {
				...setItem,
				value: () => {
					throw new DOMException("Tab storage is full", "QuotaExceededError");
				},
			});
			for (const request of requests) {
				rememberDraft(request, earlier);
			}
			rememberDraft(first, updated);
			assert.deepEqual(recalledDraft(first), updated);
			assert.deepEqual(recalledDraft(next), earlier);
			assert.deepEqual(recalledDraft(latest), earlier);
			deleteDraft(next);
			assert.equal(recalledDraft(next), undefined);
		} finally {
			Object.defineProperty(Storage.prototype, "setItem", setItem);
			for (const request of requests) {
				deleteDraft(request);
			}
		}
	});
});
