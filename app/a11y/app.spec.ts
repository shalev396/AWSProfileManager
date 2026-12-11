import { expect, test } from "@playwright/test";

import { expectFocusTrapped, expectNoViolations, openApp } from "./helpers";

test("profiles: empty list", async ({ page }) => {
  await openApp(page, {});
  await expect(page.getByText("No accounts here")).toBeVisible();
  await expectNoViolations(page, "empty profiles");
});

test("profiles: accounts, banners and Store recommendation", async ({ page }) => {
  await openApp(page, { accounts: true, launchPrompt: true, storeRecommendation: true, update: true });
  await expect(page.getByText("Production").first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Microsoft Store recommendation" })).toBeVisible();
  await expect(page.getByText("2.0.1")).toBeVisible();
  await expectNoViolations(page, "profiles with accounts");
  await page.getByRole("button", { name: "Why?" }).click();
  await expectNoViolations(page, "Store recommendation tooltip");
});

test("settings", async ({ page }) => {
  await openApp(page, { accounts: true });
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(page.getByText("Local app data")).toBeVisible();
  await expectNoViolations(page, "settings");
});

test("add account form (both sign-in types) and keyboard", async ({ page }) => {
  await openApp(page, {});
  const opener = page.getByRole("button", { name: "+ Add account" });
  await opener.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add Account" })).toBeVisible();
  await expectNoViolations(page, "add account (AWS sign-in)");
  await dialog.getByRole("button", { name: /IAM Identity Center/ }).click();
  await page.waitForTimeout(400); // let the toggle colour transition finish
  await expectNoViolations(page, "add account (IAM Identity Center)");
  await expectFocusTrapped(page, '[role="dialog"]');
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("edit account form", async ({ page }) => {
  await openApp(page, { accounts: true });
  await page.getByRole("button", { name: "Edit" }).first().click();
  await expect(page.getByRole("heading", { name: "Edit Account" })).toBeVisible();
  await expectNoViolations(page, "edit account");
});

test("security notice with a legacy key account, confirm dialog and keyboard", async ({ page }) => {
  await openApp(page, { accounts: true, legacy: true, notice: true });
  const notice = page.getByRole("dialog", { name: "Same app, safer sign-in" });
  await expect(notice).toBeVisible();
  await expectNoViolations(page, "security notice");
  await expectFocusTrapped(page, '[role="dialog"]');

  await notice.getByRole("button", { name: /remove/i }).first().click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await expectNoViolations(page, "confirm dialog");
  await expectFocusTrapped(page, '[role="alertdialog"]');
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(notice).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(notice).toHaveCount(0);
});

test("delete confirmation from the account list", async ({ page }) => {
  await openApp(page, { accounts: true });
  await page.getByRole("button", { name: "Delete" }).first().click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await expectNoViolations(page, "delete confirmation");
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
});

test("AWS sign-in prompt", async ({ page }) => {
  await openApp(page, { accounts: true });
  await page.getByRole("button", { name: "Sign in", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Sign in to AWS" });
  await expect(dialog).toBeVisible();
  await expectNoViolations(page, "AWS sign-in prompt");
  await expectFocusTrapped(page, '[role="dialog"]');
});

test("IAM Identity Center sign-in prompt", async ({ page }) => {
  await openApp(page, { accounts: true });
  await page.getByRole("button", { name: /^(SSO login|Re-login)$/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Sign in with AWS" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("ABCD-EFGH")).toBeVisible();
  await expectNoViolations(page, "IAM Identity Center prompt");
});
