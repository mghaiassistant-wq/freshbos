import type { Browser, Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test } from "./helpers";

/** Invites a team member (as the owner), accepts the invite in a fresh browser and signs them in. */
async function signInAs(owner: Page, browser: Browser, role: "employee" | "accountant") {
  const email = `${role}-${Math.random().toString(36).slice(2, 10)}@example.com`;
  const password = `e2e-${role}-password-1`;
  const invite = await api(owner, "POST", "/api/team-members", {
    firstName: role === "employee" ? "Emma" : "Alex",
    lastName: "Member",
    email,
    role,
  });
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  page.on("dialog", (d) => void d.accept());
  await page.goto(invite.inviteUrl);
  await expect(page.getByRole("heading", { name: "Set your password" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  // Signed in straight away, or sent to the sign-in form.
  const signIn = page.getByRole("heading", { name: "Sign in" });
  const menu = page.getByRole("button", { name: "Account menu" });
  await expect(signIn.or(menu)).toBeVisible();
  if (await signIn.isVisible()) {
    await page.getByLabel("Email or username").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(menu).toBeVisible();
  return { page, context };
}

test("an employee can't see or use invoices, reports or settings", async ({ page, browser }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 90);
  const { page: employee, context } = await signInAs(page, browser, "employee");

  const nav = employee.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Time Tracking" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Expenses" })).toBeVisible();
  for (const hidden of ["Invoices", "Reports", "Accounting", "Team Members", "Settings"])
    await expect(nav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);

  await employee.goto(`/invoices/${invoice.sourceId}`);
  await expect(employee.getByRole("main")).toContainText(/don.t have access/i);
  await expect(employee.getByRole("main")).not.toContainText("$90.00");

  await api(employee, "GET", "/api/resources/invoices", undefined, { expectStatus: 403 });
  await api(employee, "GET", "/api/reports/profit-loss", undefined, { expectStatus: 403 });
  await api(
    employee,
    "PUT",
    "/api/settings/accounting",
    { financialLockDate: "" },
    { expectStatus: 403 },
  );
  await api(
    employee,
    "POST",
    "/api/resources/invoices",
    { clientSourceId: client.sourceId, lines: [{ name: "x", qty: 1, unitCost: 1 }] },
    { expectStatus: 403 },
  );
  await context.close();
});

test("an accountant sees the books but can't manage clients, the team or settings", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  const payment = await create(page, "payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 50,
    type: "Check",
  });
  const { page: accountant, context } = await signInAs(page, browser, "accountant");

  const nav = accountant.getByRole("navigation", { name: "Main" });
  for (const shown of ["Invoices", "Reports", "Accounting"])
    await expect(nav.getByRole("link", { name: shown, exact: true })).toBeVisible();
  for (const hidden of ["Clients", "Team Members", "Settings"])
    await expect(nav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);

  // The invoice and its payment are visible, but the payment can't be removed.
  await accountant.goto(`/invoices/${invoice.sourceId}`);
  await expect(accountant.getByRole("main")).toContainText("$120.00");
  await expect(accountant.getByRole("main")).toContainText("$50.00");
  await expect(accountant.getByTitle("Remove Payment")).toHaveCount(0);

  await accountant.goto("/reports/profit-loss");
  await expect(accountant.getByRole("main")).toContainText("Net Profit");

  await api(accountant, "DELETE", `/api/resources/payments/${payment.sourceId}`, undefined, {
    expectStatus: 403,
  });
  await api(
    accountant,
    "POST",
    "/api/team-members",
    { firstName: "Sam", lastName: "Sneaky", email: "sneaky@example.com", role: "admin" },
    { expectStatus: 403 },
  );
  await api(
    accountant,
    "PUT",
    "/api/settings/accounting",
    { financialLockDate: "" },
    { expectStatus: 403 },
  );
  await context.close();
});
