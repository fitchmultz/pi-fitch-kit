import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { AskFormHarness, queryElement, queryInput } from "./web-support.tsx";

function assertMinHeight(element: Element, minHeight: number, label: string): void {
	const { height } = element.getBoundingClientRect();
	assert.ok(height >= minHeight, `Expected ${label} >= ${minHeight}px, got ${height}`);
}

function assertOptionRowsMinHeight(controls: readonly HTMLElement[], kind: string): void {
	for (const control of controls) {
		const row = control.closest("label");
		assert.ok(row instanceof HTMLLabelElement);
		assertMinHeight(row, 44, `${kind} row`);
	}
}

describe("FitchAskQuestionForm mobile layout", () => {
	it("enforces coarse-pointer touch targets, stacked narrow actions, and Expand placement on phones", async () => {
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
				key="single-mobile"
				page={page}
			/>,
		);

		const actions = await waitFor(() => queryElement('[data-fitchkit-actions="stacked"]'));
		assert.ok(
			actions.closest("[data-fitchkit-narrow]") !== null,
			"Expected stacked actions inside narrow layout container",
		);

		assertOptionRowsMinHeight(
			[
				queryElement('[data-fitchkit-option="Canary"]'),
				queryElement('[data-fitchkit-option="EU-Central"]'),
				queryElement('[data-fitchkit-other="deploy"]'),
			],
			"radio",
		);

		const expandButton = queryElement("[data-fitchkit-expand]");
		const sendButton = page.screen.getByRole("button", { name: "Send answer" });
		const declineButton = page.screen.getByRole("button", { name: "Decline" });

		assertMinHeight(sendButton, 48, "Send answer button");
		assertMinHeight(declineButton, 48, "Decline button");
		assertMinHeight(expandButton, 44, "Expand button");

		const expandRect = expandButton.getBoundingClientRect();
		const sendRect = sendButton.getBoundingClientRect();
		const declineRect = declineButton.getBoundingClientRect();
		assert.ok(
			expandRect.top < sendRect.top,
			`Expected Expand (${expandRect.top}) above Send answer (${sendRect.top})`,
		);
		assert.ok(
			expandButton.closest('[data-fitchkit-question-header="deploy"]') ===
				queryElement('[data-fitchkit-question-header="deploy"]'),
			"Single-question Expand should sit in the question header",
		);
		assert.ok(
			expandButton.closest("[data-fitchkit-actions]") === null,
			"Single-question Expand should not sit in the bottom action bar",
		);
		const firstOption = queryElement('[data-fitchkit-option="Canary"]').closest("label");
		assert.ok(firstOption instanceof HTMLLabelElement);
		assert.ok(
			expandRect.bottom <= firstOption.getBoundingClientRect().top,
			"Expected single-question Expand above the option list",
		);
		assert.ok(
			sendRect.top < declineRect.top,
			`Expected Send answer (${sendRect.top}) above Decline (${declineRect.top})`,
		);

		await page.user.click(queryElement('[data-fitchkit-other="deploy"]'));
		assertMinHeight(
			await waitFor(() => queryInput('[data-fitchkit-custom-input="deploy"]')),
			48,
			"single-select write-in input",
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
				key="multi-mobile"
				page={page}
			/>,
		);
		assertOptionRowsMinHeight(
			await waitFor(() => [
				queryElement('[data-fitchkit-option="macOS"]'),
				queryElement('[data-fitchkit-option="Linux"]'),
				queryElement('[data-fitchkit-other="targets"]'),
			]),
			"checkbox",
		);
		await page.user.click(queryElement('[data-fitchkit-other="targets"]'));
		assertMinHeight(
			await waitFor(() => queryInput('[data-fitchkit-custom-input="targets"]')),
			48,
			"multi-select write-in input",
		);

		page.render(
			<AskFormHarness
				compact
				input={{ mode: "handoff", question: "Approve hardware key" }}
				key="handoff-mobile"
				page={page}
			/>,
		);
		await waitFor(() => queryElement('[data-fitchkit-ask-form="handoff"]'));
		assertMinHeight(queryElement("[data-fitchkit-expand]"), 44, "handoff Expand button");
		for (const button of [
			queryElement('[data-fitchkit-handoff="done"]'),
			queryElement('[data-fitchkit-handoff="unable"]'),
			page.screen.getByRole("button", { name: "Decline" }),
		]) {
			assertMinHeight(button, 48, "handoff action button");
		}
	});

	it("wraps long options and prompts within the phone viewport and aligns multiline controls with the first line", async () => {
		const page = await componentPage({ viewport: PHONE });
		const longUrl =
			"https://staging.example.internal/deployments/very-long-identifier-without-any-spaces-1234567890/artifacts/latest";
		const wrappedOption = "Staging on the shared verification cluster in EU-Central";
		page.render(
			<AskFormHarness
				compact
				input={{
					mode: "questions",
					questions: [
						{
							id: "path",
							question: `Which artifact path should I deploy from? ${longUrl}`,
							options: ["release-candidate", longUrl, wrappedOption],
							multiSelect: true,
						},
						{ id: "notes", question: "Release notes" },
					],
				}}
				page={page}
			/>,
		);

		await waitFor(() => queryElement(`[data-fitchkit-option="${longUrl}"]`));
		const prompt = queryElement('[data-fitchkit-prompt="path"]');
		assert.equal(getComputedStyle(prompt).overflowWrap, "anywhere");
		const urlRow = queryElement(`[data-fitchkit-option="${longUrl}"]`).closest("label");
		assert.ok(urlRow instanceof HTMLLabelElement);
		assert.ok(
			urlRow.getBoundingClientRect().right <= window.innerWidth,
			"Unbroken option should stay inside the phone viewport",
		);
		assert.ok(
			urlRow.scrollWidth <= urlRow.clientWidth,
			`Unbroken option should wrap instead of scrolling (${urlRow.scrollWidth} > ${urlRow.clientWidth})`,
		);
		assert.ok(
			document.documentElement.scrollWidth <= window.innerWidth,
			`Page should not overflow horizontally (${document.documentElement.scrollWidth} > ${window.innerWidth})`,
		);

		const control = queryElement(`[data-fitchkit-option="${wrappedOption}"]`);
		const row = control.closest("label");
		assert.ok(row instanceof HTMLLabelElement);
		assert.equal(getComputedStyle(row).alignItems, "start");

		const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
		let textNode: Text | null = null;
		for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
			if ((node.textContent ?? "").includes(wrappedOption)) {
				assert.ok(node instanceof Text);
				textNode = node;
				break;
			}
		}
		assert.ok(textNode !== null, "Expected the wrapped option label text node");
		const range = document.createRange();
		range.selectNodeContents(textNode);
		const lines = [...range.getClientRects()].filter((rect) => rect.width > 0);
		assert.ok(
			lines.length >= 2,
			`Expected wrapped option to use multiple lines, got ${lines.length}`,
		);
		const firstLine = lines[0];
		assert.ok(firstLine);
		const controlRect = control.getBoundingClientRect();
		const controlCenter = (controlRect.top + controlRect.bottom) / 2;
		const firstLineCenter = (firstLine.top + firstLine.bottom) / 2;
		assert.ok(
			Math.abs(controlCenter - firstLineCenter) <= 4,
			`Expected control center (${controlCenter}) to align with first line center (${firstLineCenter})`,
		);
		assertMinHeight(row, 44, "wrapped option row");
	});
});
