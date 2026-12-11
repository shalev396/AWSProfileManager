import path from "node:path";
import { fileURLToPath } from "node:url";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));

export const APP_URL = "http://127.0.0.1:4173/";
export const WEB_URL = "http://127.0.0.1:4174/";

export interface Scenario {
  accounts?: boolean;
  legacy?: boolean;
  notice?: boolean;
  launchPrompt?: boolean;
  storeRecommendation?: boolean;
  update?: boolean;
}

/** Opens the app UI in a plain browser with the Tauri IPC layer replaced by tauri-mock.js. */
export async function openApp(page: Page, scenario: Scenario): Promise<void> {
  await page.addInitScript((s) => {
    (window as unknown as { __APM_SCENARIO__: Scenario }).__APM_SCENARIO__ = s;
  }, scenario);
  await page.addInitScript({ path: path.join(here, "tauri-mock.js") });
  await page.goto(APP_URL);
  await expect(page.getByRole("heading", { name: "AWS Profile Manager" })).toBeVisible();
}

/** Fails on any WCAG 2.1 A/AA violation, listing each rule and the offending elements. */
export async function expectNoViolations(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const report = results.violations
    .map(
      (v) =>
        `${v.id} (${v.impact ?? "?"}): ${v.help}\n` +
        v.nodes.map((n) => `    ${n.target.join(" ")}: ${n.failureSummary ?? ""}`).join("\n"),
    )
    .join("\n");
  expect(results.violations.length, `${label}: accessibility violations\n${report}`).toBe(0);
}

/** Tab and Shift+Tab never leave the dialog. */
export async function expectFocusTrapped(page: Page, dialogSelector: string): Promise<void> {
  const dialog = page.locator(dialogSelector);
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press(key);
      const inside = await dialog.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `${key} #${i + 1} moved focus out of ${dialogSelector}`).toBe(true);
    }
  }
}
