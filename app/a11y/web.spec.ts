import { expect, test } from "@playwright/test";

import { WEB_URL, expectNoViolations } from "./helpers";

test("website home page", async ({ page }) => {
  await page.goto(WEB_URL);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectNoViolations(page, "website home");
});

test("website privacy policy", async ({ page }) => {
  await page.goto(`${WEB_URL}legal/privacy`);
  await expect(page.getByRole("heading", { name: "Privacy Policy" })).toBeVisible();
  await expectNoViolations(page, "website /legal/privacy");
});

for (const old of ["privacy", "#privacy"]) {
  test(`old privacy address /${old} leads to /legal/privacy`, async ({ page }) => {
    await page.goto(`${WEB_URL}${old}`);
    await expect(page.getByRole("heading", { name: "Privacy Policy" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/legal/privacy");
  });
}
