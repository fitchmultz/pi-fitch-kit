import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { AddThing, ThingPart } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { messages } from "../messages.ts";
import { FitchKitSettingsKind, SETTINGS_READ } from "../own.ts";
import { queryElement } from "./web-support.tsx";

describe("FitchKitSettings UI", () => {
	it("renders all settings groups and controls, persists edits, scopes errors, and enforces viewer read-only mode", async () => {
		const page = await componentPage({ as: "admin" });
		const settings = await page.make(FitchKitSettingsKind, { name: "Fitch Kit settings" });

		page.render(
			<ThingPart part="Settings" readOnly={false} thing={settings} workspace={page.team} />,
		);

		await page.screen.findByText("Tools & safeguards");
		const fastHeading = await page.screen.findByText("Response speed");
		await page.screen.findByText("Context & diagnostics");

		const toolsGroup = queryElement('[data-fitchkit-group="tools-guards"]');
		const fastGroup = queryElement('[data-fitchkit-group="fast-tiers"]');
		const contextGroup = queryElement('[data-fitchkit-group="context-telemetry"]');

		for (const setting of SETTINGS_READ) {
			const control = queryElement(`[data-fitchkit-setting="${setting}"]`);
			assert.ok(
				toolsGroup.contains(control) ||
					fastGroup.contains(control) ||
					contextGroup.contains(control),
				`Expected ${setting} to render inside one of the settings groups`,
			);
		}

		const calcSwitch = queryElement('[data-fitchkit-setting="calculator"]');
		assert.equal(calcSwitch.hasAttribute("data-checked"), true);
		await page.user.click(calcSwitch);
		await waitFor(() => assert.equal(calcSwitch.hasAttribute("data-checked"), false));

		const xaiSwitch = queryElement('[data-fitchkit-setting="xaiFast"]');
		assert.equal(xaiSwitch.hasAttribute("data-checked"), false);
		await page.user.click(xaiSwitch);
		await waitFor(() => assert.equal(xaiSwitch.hasAttribute("data-checked"), true));

		const openaiCombo = queryElement('[data-fitchkit-setting="openaiTier"] [role="combobox"]');
		await page.user.click(openaiCombo);
		await page.user.click(
			await waitFor(() => queryElement('[data-open] [data-pick-option="ultrafast"]')),
		);
		await waitFor(() => assert.equal(openaiCombo.textContent, "Ultrafast"));

		// A refused write renders the error line directly after the changed group.
		page.calls.refuse(FitchKitSettingsKind, "configure", new Error("Policy blocked"));
		await page.user.click(calcSwitch);
		const errorLine = await waitFor(() => {
			const line = queryElement("[data-error-line]");
			assert.match(line.textContent, /Policy blocked/);
			return line;
		});
		assert.ok(
			(toolsGroup.compareDocumentPosition(errorLine) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
			"Expected the error line after its changed group",
		);
		assert.ok(
			(errorLine.compareDocumentPosition(fastHeading) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
			"Expected the tools-guards error before the next group",
		);

		// Switching role to viewer disables switches, hides tier comboboxes, and ignores clicks.
		const configureCalls = page.calls.log.filter((call) => call.method === "configure").length;
		await page.setRole("viewer");
		const viewerCalc = await waitFor(() => {
			assert.ok(
				document.querySelector('[data-fitchkit-setting="openaiTier"] [role="combobox"]') === null,
				"Expected viewer role to hide tier comboboxes",
			);
			const row = queryElement('[data-fitchkit-setting="calculator"]');
			assert.equal(row.hasAttribute("data-disabled"), true);
			return row;
		});
		const viewerChecked = viewerCalc.hasAttribute("data-checked");
		await page.user.click(viewerCalc);
		assert.equal(viewerCalc.hasAttribute("data-checked"), viewerChecked);
		assert.equal(
			page.calls.log.filter((call) => call.method === "configure").length,
			configureCalls,
		);
	});

	it("keeps readOnly switches disabled for admins and ignores clicks", async () => {
		const page = await componentPage({ as: "admin" });
		const settings = await page.make(FitchKitSettingsKind, { name: "Read only kit" });
		page.render(<ThingPart part="Settings" readOnly thing={settings} workspace={page.team} />);

		const calcSwitch = await waitFor(() => queryElement('[data-fitchkit-setting="calculator"]'));
		assert.equal(calcSwitch.hasAttribute("data-checked"), true);
		assert.equal(calcSwitch.hasAttribute("data-disabled"), true);
		await page.user.click(calcSwitch);
		assert.equal(calcSwitch.hasAttribute("data-checked"), true);
		assert.equal(page.calls.log.filter((call) => call.method === "configure").length, 0);
	});

	it("stages a fast tier and a default-on opt-out in the Make form", async () => {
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

		const dateSwitch = queryElement('[data-fitchkit-setting="localDate"]');
		assert.equal(dateSwitch.hasAttribute("data-checked"), true);
		await page.user.click(dateSwitch);
		await waitFor(() => assert.equal(dateSwitch.hasAttribute("data-checked"), false));

		await page.user.click(queryElement("[data-things-make-go]"));
		await waitFor(() => {
			const makeCalls = page.calls.log.filter((call) => call.method === "makeThing");
			assert.equal(makeCalls.length, 1);
			assert.partialDeepStrictEqual(makeCalls[0]?.args[0], {
				kind: FitchKitSettingsKind.name,
				input: { anthropicFast: true, localDate: false },
			});
		});
	});

	it("reflects real pending state on switches and tier pickers while configure is in flight", async () => {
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

		// Rapid interaction while pending must not issue an overlapping configure call.
		await page.user.click(backtickSwitch);
		await page.user.click(openaiCombo);
		const inFlightConfigures = page.calls.log.filter(
			(call) => call.contract === FitchKitSettingsKind.name && call.method === "configure",
		);
		assert.equal(inFlightConfigures.length, 1);
		assert.ok(
			document.querySelector('[data-open] [data-pick-option="ultrafast"]') === null,
			"Expected tier dropdown to stay closed while configure is in flight",
		);

		held.release();

		await waitFor(() => assert.equal(settingsRoot.getAttribute("aria-busy"), "false"));
		await waitFor(() => assert.equal(calcSwitch.hasAttribute("data-checked"), false));
		assert.equal(calcSwitch.hasAttribute("data-disabled"), false);
		assert.equal(backtickSwitch.hasAttribute("data-disabled"), false);
		assert.equal(openaiCombo.hasAttribute("data-readonly"), false);
		assert.equal(googleCombo.hasAttribute("data-readonly"), false);

		// Controls recover once settled.
		await page.user.click(openaiCombo);
		await page.user.click(
			await waitFor(() => queryElement('[data-open] [data-pick-option="ultrafast"]')),
		);
		await waitFor(() => assert.equal(openaiCombo.textContent, "Ultrafast"));
	});

	it("keeps the selected tier readable on phone viewports", async () => {
		const page = await componentPage({ as: "admin", viewport: PHONE });
		const settings = await page.make(FitchKitSettingsKind, { name: "Phone settings" });
		page.render(
			<ThingPart part="Settings" readOnly={false} thing={settings} workspace={page.team} />,
		);

		const combo = await waitFor(() =>
			queryElement('[data-fitchkit-setting="openaiTier"] [role="combobox"]'),
		);
		await page.user.click(combo);
		await page.user.click(
			await waitFor(() => queryElement('[data-open] [data-pick-option="ultrafast"]')),
		);
		await waitFor(() => assert.equal(combo.textContent, "Ultrafast"));

		const value = combo.querySelector("span:not([aria-hidden])");
		assert.ok(value instanceof HTMLElement);
		assert.ok(
			value.scrollWidth <= value.clientWidth,
			`Expected Ultrafast to fit without ellipsis (${value.scrollWidth} > ${value.clientWidth})`,
		);
	});

	it("keeps EN and DE message catalogs at key and type parity and formats pluralized card summaries", () => {
		const enCatalog = messages.translations.find((entry) => entry.locale === "en")?.messages;
		const deCatalog = messages.translations.find((entry) => entry.locale === "de")?.messages;
		assert.ok(enCatalog !== undefined, "Expected English message catalog");
		assert.ok(deCatalog !== undefined, "Expected German message catalog");

		const enEntries = new Map<string, unknown>(Object.entries(enCatalog));
		const deEntries = new Map<string, unknown>(Object.entries(deCatalog));
		const enKeys = [...enEntries.keys()].toSorted((a, b) => a.localeCompare(b));
		const deKeys = [...deEntries.keys()].toSorted((a, b) => a.localeCompare(b));
		assert.deepEqual(deKeys, enKeys);

		for (const key of enKeys) {
			const enValue = enEntries.get(key);
			const deValue = deEntries.get(key);
			assert.equal(typeof deValue, typeof enValue, `Expected matching value type for ${key}`);
			if (typeof enValue === "string") {
				assert.ok(enValue.trim().length > 0, `Expected non-empty EN copy for ${key}`);
			}
			if (typeof deValue === "string") {
				assert.ok(deValue.trim().length > 0, `Expected non-empty DE copy for ${key}`);
			}
		}

		for (const [actual, expected] of [
			[messages("cardAskedSummary", 1, "first"), "Asked 1 question"],
			[messages("cardAskedSummary", 2, "later"), "asked 2 questions"],
			[messages("cardNamedSessionTimes", 1, "first"), "Named session once"],
			[messages("cardNamedSessionTimes", 1, "later"), "named session once"],
			[messages("cardNamedSessionTimes", 3, "later"), "named session 3 times"],
		] as const) {
			assert.equal(actual, expected);
		}
	});
});
