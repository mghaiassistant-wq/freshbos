import type { Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

/**
 * Reports are business-wide, so these post in their own past year, where no other spec writes, and
 * run one after the other: the lock date test locks the books up to a date after the report year.
 */
test.describe.configure({ mode: "serial" });

const LOCK_YEAR = 2020;
const clearLock = (page: Page) =>
  api(page, "PUT", "/api/settings/accounting", { financialLockDate: "" });

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await clearLock(page);
  await page.close();
});
test.afterAll(async ({ browser }) => {
  const page = await browser.newPage();
  await clearLock(page);
  await page.close();
});

/**
 * Hand-computed fixture, all in one year Y (accrual basis):
 *   invoice Y-03-10: 1,000.00 + 8% sales tax 80.00 = 1,080.00; payment Y-04-01: 600.00
 *   expense Y-05-05: Office Supplies 250.00, paid
 * Profit and Loss for Y: income 1,000.00 (tax excluded), expenses 250.00, net profit 750.00
 * Balance Sheet at Y-12-31: cash 600 − 250 = 350.00, receivable 1,080 − 600 = 480.00,
 *   assets 830.00; sales tax owed 80.00; equity (earnings) 750.00; liabilities + equity 830.00
 * Trial Balance at Y-12-31: debits 350 + 480 + 250 = 1,080.00 = credits 1,000 + 80
 */
test("Profit and Loss, Balance Sheet and Trial Balance match a hand-computed fixture", async ({
  page,
}, testInfo) => {
  // A retry (or --repeat-each) posts in an earlier year, so earlier attempts stay out of its reports.
  const Y = 2019 - testInfo.retry - 3 * testInfo.repeatEachIndex;
  const client = await createClient(page);
  const tax = uniq("Report Tax");
  await create(page, "taxes", { name: tax, amount: "8" });
  const invoice = await createInvoice(page, client.sourceId, 0, {
    createDate: `${Y}-03-10`,
    dueDate: `${Y}-04-09`,
    lines: [{ name: "Consulting", qty: 1, unitCost: 1000, taxName1: tax, taxPercent1: 8 }],
  });
  expect(invoice.amount).toBe("1080.00");
  await create(page, "payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 600,
    date: `${Y}-04-01`,
    type: "Bank Transfer",
  });
  const { data: categories } = await api(page, "GET", "/api/resources/expenseCategories");
  const office = categories.find((c: any) => c.category === "Office Supplies");
  await create(page, "expenses", {
    categorySourceId: office.sourceId,
    vendor: uniq("Paper Co"),
    amount: 250,
    date: `${Y}-05-05`,
  });

  const rowOf = (name: string | RegExp) =>
    page
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name, exact: typeof name === "string" }) })
      .first();
  /** The row's last cell (the period total, or the balance) is exactly `amount`. */
  const expectTotal = (name: string | RegExp, amount: string) =>
    expect(rowOf(name).getByRole("cell").last()).toHaveText(amount);

  await page.goto(`/reports/profit-loss?start=${Y}-01-01&end=${Y}-12-31`);
  await expect(page.getByRole("main")).toContainText("Profit and Loss");
  await expectTotal("Total Income", "$1,000.00");
  await expectTotal("Total Expenses", "$250.00");
  await expectTotal(/^Net Profit/, "$750.00");

  await page.goto(`/reports/balance-sheet?asOf=${Y}-12-31`);
  await expect(page.getByRole("main")).toContainText(`12/31/${Y}`);
  await expectTotal(/^Cash/, "$350.00");
  await expectTotal(/^Accounts Receivable/, "$480.00");
  await expectTotal("Total Assets", "$830.00");
  await expectTotal("Total Liabilities", "$80.00");
  await expectTotal("Total Equity", "$750.00");
  await expectTotal(/^Total Liabilities & Equity/, "$830.00");

  await page.goto(`/reports/trial-balance?asOf=${Y}-12-31`);
  await expect(page.getByRole("main")).toContainText(`12/31/${Y}`);
  const totals = rowOf(/^Total/).getByRole("cell");
  await expect(totals.nth(-2)).toHaveText("$1,080.00");
  await expect(totals.last()).toHaveText("$1,080.00");
});

test("the lock date blocks a backdated edit", async ({ page }) => {
  const vendor = uniq("Locked Vendor");
  const expense = await create(page, "expenses", {
    vendor,
    amount: 40,
    date: `${LOCK_YEAR}-03-10`,
  });
  await api(page, "PUT", "/api/settings/accounting", { financialLockDate: `${LOCK_YEAR}-06-30` });

  await page.goto("/settings/accounting");
  await expect(page.getByRole("main")).toContainText("Lock Your Books");
  await expect(page.getByRole("textbox", { name: "Lock date" })).toHaveValue(
    `06/30/${LOCK_YEAR}`, // the business's date format (en-US), #544
  );

  await page.goto(`/expenses/${expense.sourceId}/edit`);
  await page.getByRole("textbox", { name: /Amount \(USD\)/ }).fill("45");
  await page.getByRole("button", { name: "Save Expense" }).click();
  await expect(
    page.getByText(`Your books are locked through 06/30/${LOCK_YEAR}`).first(), // #761
  ).toBeVisible();
  const { data: after } = await api(page, "GET", `/api/resources/expenses/${expense.sourceId}`);
  expect(after.amount).toBe("40.00");

  // A record after the lock date can still be added.
  await create(page, "expenses", { vendor, amount: 40, date: `${LOCK_YEAR}-07-01` });
  await clearLock(page);
});

test("a payout is matched to its payments less the fee", async ({ page }) => {
  const bank = await create(page, "bankConnections", {
    institutionName: "Example Bank",
    accountName: uniq("Payout Checking"),
  });
  const payer = uniq("Example Buyer");
  for (const amount of ["150.00", "100.00"])
    await create(page, "otherIncome", { source: payer, category: "Other", date: today(), amount });
  await create(page, "expenses", { vendor: payer, date: today(), amount: "10.00" });
  await create(page, "bankTransactions", {
    bankConnectionSourceId: bank.sourceId,
    date: today(),
    amount: -240,
    merchant: "Example Payout",
  });
  const { reconciliation } = await api(page, "POST", "/api/banking/reconciliations", {
    bankConnectionSourceId: bank.sourceId,
    statementStartDate: today(-1),
    statementEndDate: today(),
    openingBalance: "0",
    endingBalance: "240.00",
  });

  await page.goto(`/banking/reconcile/${reconciliation.sourceId}`);
  await page
    .getByRole("row", { name: /Example Payout/ })
    .getByRole("button", { name: /Match/ })
    .click();
  await page.getByRole("button", { name: "Match several records…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("searchbox", { name: "Search records" }).fill(payer);
  const boxes = dialog.getByRole("checkbox");
  await expect(boxes).toHaveCount(3);
  const match = dialog.getByRole("button", { name: "Match", exact: true });
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await expect(match).toBeDisabled();
  await boxes.nth(2).check();
  await expect(dialog).toContainText("3 chosen: $240.00 of $240.00");
  await match.click();
  await expect(page.getByRole("row", { name: /Example Payout/ })).toContainText("3 records");
});

test("a new bank account gets an account of its own in the chart of accounts", async ({ page }) => {
  const name = uniq("Own Checking");
  const bank = await create(page, "bankConnections", {
    institutionName: "Example Bank",
    accountName: name,
  });
  const expense = await create(page, "expenses", {
    vendor: uniq("Vendor"),
    date: today(),
    amount: 40,
  });
  const line = await create(page, "bankTransactions", {
    bankConnectionSourceId: bank.sourceId,
    date: today(),
    amount: 40,
    merchant: "Example Vendor",
  });
  await api(page, "POST", `/api/banking/transactions/${line.sourceId}/match`, {
    type: "expense",
    sourceId: expense.sourceId,
  });

  await page.goto("/accounting");
  // As in FreshBooks, it has one from the start (#832).
  const postsTo = page.getByRole("row", { name: new RegExp(name) }).getByRole("combobox");
  await expect(postsTo.locator("option:checked")).toContainText(name);

  await page.goto(`/reports/trial-balance?asOf=${today()}`);
  await expect(page.getByRole("row", { name: new RegExp(name) })).toContainText("$40.00");
});

test("a bank account's type can be changed to a credit card", async ({ page }) => {
  const institutionName = uniq("Acme Card Bank");
  const account = await create(page, "bankConnections", {
    institutionName,
    accountName: "Platinum",
    accountType: "checking",
  });
  await page.goto("/banking");
  await page.getByRole("button", { name: `Change type of ${institutionName} Platinum` }).click();
  const dialog = page.getByRole("dialog", { name: "Change account type" });
  await dialog.getByRole("combobox", { name: /Account type of/ }).selectOption("Credit Card");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("main")).toContainText("Platinum · credit card");
  const { data: after } = await api(
    page,
    "GET",
    `/api/resources/bankConnections/${account.sourceId}`,
  );
  expect(after.accountType).toBe("credit_card");
});
