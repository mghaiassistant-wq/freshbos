import { api, create, expect, test, uniq } from "./helpers";

/** A 1×1 PNG receipt, unique per call (Freshbos flags the same receipt file twice as a duplicate). */
function receiptPng(): Buffer {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  return Buffer.concat([png, Buffer.from(crypto.randomUUID())]);
}

test("expense with a receipt and tax included in the total", async ({ page }) => {
  const tax = uniq("VAT");
  await create(page, "taxes", { name: tax, amount: "5" });
  const vendor = uniq("Paper Supply Co");

  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  await page.getByRole("textbox", { name: /^Total \(tax included\)/ }).fill("105");
  await expect(page.getByRole("checkbox", { name: "Amount includes tax" })).toBeChecked();
  await page.getByRole("button", { name: `+ ${tax} (5%)` }).click();
  // 105.00 including 5% tax is 100.00 + 5.00.
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*\$100\.00\s*\+\s*\$5\.00 tax/);
  await page.getByLabel("Description / Notes").fill("Printer paper");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: receiptPng(),
  });
  await expect(page.getByRole("complementary").getByText("receipt.png")).toBeVisible();
  await page.getByRole("button", { name: "Save Expense" }).click();
  // A rerun against the same database can match an earlier run's expense: keep both.
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await expect(async () => {
    if (await duplicate.isVisible())
      await duplicate.getByRole("button", { name: "Save anyway" }).click();
    await expect(page).toHaveURL(/\/expenses(\/\d+)?$/, { timeout: 1000 });
  }).toPass();

  const { data: expenses } = await api(page, "GET", "/api/resources/expenses");
  const expense = expenses.find((e: any) => e.vendor === vendor);
  expect(expense).toBeTruthy();
  // The amount is the total paid; the tax in it is split out.
  expect(expense.amount).toBe("105.00");
  expect(expense.rawJson.subtotalAmount).toBe("100.00");
  expect(expense.rawJson.taxAmount1.amount).toBe("5.00");
  expect(expense.hasReceipt).toBe(true);
  await page.goto(`/expenses/${expense.sourceId}`);
  await expect(page.getByRole("main")).toContainText("$105.00");
  await expect(page.getByRole("main")).toContainText("receipt.png");
});

test("bill with lines and tax, then paid", async ({ page }) => {
  const tax = uniq("Bill Tax");
  await create(page, "taxes", { name: tax, amount: "10" });
  const vendor = uniq("Bolt Supply");

  await page.goto("/bills/new");
  await page.getByRole("combobox", { name: /^Vendor/ }).fill(vendor);
  const lines = page.getByRole("group", { name: "Bill lines" });
  // Line 1: 2 × 40.00 = 80.00 with 10% tax (8.00). Line 2: 20.00, no tax.
  await lines.getByRole("textbox", { name: "Description" }).nth(0).fill("Shelving");
  await lines.getByRole("textbox", { name: "Rate" }).nth(0).fill("40");
  await lines.getByRole("textbox", { name: "Qty" }).nth(0).fill("2");
  await lines
    .getByRole("combobox", { name: "Tax", exact: true })
    .nth(0)
    .selectOption({ label: `${tax} (10%)` });
  await lines.getByRole("button", { name: "Add a Line" }).click();
  await lines.getByRole("textbox", { name: "Description" }).nth(1).fill("Delivery");
  await lines.getByRole("textbox", { name: "Rate" }).nth(1).fill("20");
  await expect(lines).toContainText(/Subtotal\s*\$100\.00/);
  await expect(lines).toContainText(/Tax\s*\$8\.00/);
  await expect(lines).toContainText(/Total\s*\$108\.00/);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).not.toHaveURL(/\/bills\/new$/);

  // Bills are listed by vendor; open it and pay it in full.
  const row = page.getByRole("row").filter({ hasText: vendor });
  await expect(row).toContainText("$108.00");
  await row.click();
  await expect(page.getByRole("main")).toContainText(/Still owed\s*\$108\.00/);
  await expect(page.getByRole("textbox", { name: "Payment Amount" })).toHaveValue("$108.00");
  await page.getByLabel("Payment Method").selectOption("Check");
  await page.getByRole("button", { name: "Record Payment" }).click();
  await expect(page.getByText("Recorded $108.00 payment on bill")).toBeVisible();
  await expect(row).toContainText(/paid/i);
  await expect(row).not.toContainText(/unpaid/i);

  const { data: vendors } = await api(page, "GET", "/api/resources/billVendors");
  const vendorRow = vendors.find((v: any) => JSON.stringify(v).includes(vendor));
  const { data: bills } = await api(page, "GET", "/api/resources/bills");
  const bill = bills.find((b: any) => b.vendorSourceId === vendorRow.sourceId);
  expect(bill).toMatchObject({ amount: "108.00", paidAmount: "108.00", status: "paid" });
  expect(bill.rawJson.tax_amount.amount).toBe("8.00");
});

/** #717 a pasted amount with too many decimals stays in the field, refused, and the total still shows. */
test("a pasted 77.777 stays visible and refused, and the expense total doesn't go blank", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/expenses/new");
  const amount = page.getByRole("textbox", { name: /Total \(tax included\)|Subtotal \/ Amount/ });
  await amount.fill("50");
  await page.evaluate(() => navigator.clipboard.writeText("77.777"));
  await amount.press("ControlOrMeta+a");
  await amount.press("ControlOrMeta+v");
  await expect(amount).toHaveValue("77.777");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await expect(amount).toHaveAccessibleDescription(/Up to 2 decimals/);
  const main = page.getByRole("main");
  await expect(main).toContainText(/Expense Total[^$]*\$77\.78/);
  // Leaving and coming back keeps it refused until it is corrected.
  await page.getByLabel("Description / Notes").focus();
  await expect(amount).toHaveValue("77.777");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.focus();
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.press("End");
  await amount.press("Backspace");
  await expect(amount).toHaveValue("77.77");
  await expect(amount).not.toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Description / Notes").focus();
  await expect(amount).toHaveValue("77.77");
  await expect(main).toContainText(/Expense Total[^$]*\$77\.77/);
});

/** #717 Save stops while an amount is refused: the field gets focus, and nothing is saved. */
test("Save Expense stops on a refused amount and focuses it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const vendor = uniq("Refused Amount Stationery");
  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  const amount = page.getByRole("textbox", { name: /Total \(tax included\)|Subtotal \/ Amount/ });
  await page.evaluate(() => navigator.clipboard.writeText("12.345"));
  await amount.focus();
  await amount.press("ControlOrMeta+v");
  await expect(amount).toHaveValue("12.345");
  await page.getByRole("button", { name: "Save Expense" }).click();
  await expect(amount).toBeFocused();
  await expect(page).toHaveURL(/\/expenses\/new$/);
  const { data } = await api(page, "GET", "/api/resources/expenses");
  expect(data.some((e: any) => JSON.stringify(e).includes(vendor))).toBe(false);
  // Corrected, it saves.
  await amount.press("End");
  await amount.press("Backspace");
  await page.getByRole("button", { name: "Save Expense" }).click();
  // A retry's first expense can look like a duplicate: save this one anyway.
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await Promise.race([
    page.waitForURL((u) => !u.pathname.endsWith("/expenses/new")),
    duplicate.waitFor().then(() => duplicate.getByRole("button", { name: "Save anyway" }).click()),
  ]);
  await expect(page).not.toHaveURL(/\/expenses\/new$/);
});
