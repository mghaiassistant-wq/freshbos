import { expect, test as setup } from "@playwright/test";
import { OWNER, OWNER_STATE, api } from "./helpers";

/**
 * First-run setup through the UI on the empty database, then sign out, a wrong password, and sign
 * in again. Saves the owner's session for every other spec.
 */
setup("first-run setup, sign out and sign in", async ({ page }) => {
  await page.goto("/");
  const status = await api<{ needsSetup: boolean }>(page, "GET", "/api/setup/status");
  if (status.needsSetup) {
    await expect(page.getByRole("heading", { name: "Welcome to Freshbos" })).toBeVisible();
    await page.getByLabel("Business name *").fill(OWNER.business);
    await page.getByLabel("Country *").selectOption({ label: "United States" });
    await page.getByLabel("Base currency *").selectOption("USD");
    await page.getByLabel("Timezone *").selectOption("UTC");
    await page.getByLabel("Business email").fill("billing@example.com");
    await page.getByRole("button", { name: "Continue" }).click();

    await page.getByLabel("First name *").fill(OWNER.firstName);
    await page.getByLabel("Last name").fill(OWNER.lastName);
    await page.getByLabel("Email *").fill(OWNER.email);
    await page.getByLabel("Password *", { exact: true }).fill(OWNER.password);
    await page.getByLabel("Confirm password *").fill(OWNER.password);
    await page.getByRole("button", { name: "Create account" }).click();

    await page.getByRole("button", { name: "Skip, start fresh" }).click();
    await expect(page.getByRole("heading", { name: "You're all set" })).toBeVisible();
    await page.getByRole("button", { name: "Go to dashboard" }).click();
    await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
    expect((await api(page, "GET", "/api/setup/status")).needsSetup).toBe(false);

    // Sign out.
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  } else {
    // A retry after setup already ran: just sign in.
    await page.goto("/login");
  }

  // A wrong password is refused.
  await page.getByLabel("Email or username").fill(OWNER.email);
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
  // Settled defaults the specs rely on: the business is in UTC and US dollars.
  const profile = await api(page, "GET", "/api/business-profile");
  expect(JSON.stringify(profile)).toContain("USD");

  // Email goes through Cloudflare Email Service, which the local runtime simulates (it logs each
  // message instead of delivering it), so sending works without any email account.
  await api(page, "PUT", "/api/settings/emails", { provider: "cloudflare" });

  await page.context().storageState({ path: OWNER_STATE });
});
