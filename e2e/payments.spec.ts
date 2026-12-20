import type { Page } from "@playwright/test";
import { api, createClient, createInvoice, expect, test } from "./helpers";

async function invoiceRow(page: Page, id: string) {
  return (await api(page, "GET", `/api/resources/invoices/${id}`)).data;
}

test("record a partial payment, then the rest", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 500);

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add a Payment" });
  await expect(dialog.getByLabel("Payment Amount (USD)")).toHaveValue("500.00");
  await dialog.getByLabel("Payment Amount (USD)").fill("200");
  await dialog.getByLabel("Notes / Reference").fill("Check 1001");
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("300.00");
  expect((await invoiceRow(page, invoice.sourceId)).paymentStatus).toBe("partial");
  await expect(page.getByRole("main")).toContainText("Check 1001");

  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  await expect(dialog.getByLabel("Payment Amount (USD)")).toHaveValue("300.00");
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("0.00");
  const paid = await invoiceRow(page, invoice.sourceId);
  expect(paid.paymentStatus).toBe("paid");
  await expect(page.getByRole("main")).toContainText(/paid/i);
});

test("an overpayment becomes credit, and the credit is refunded", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100);

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add a Payment" });
  await dialog.getByLabel("Payment Amount (USD)").fill("130");
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("0.00");

  // The extra 30.00 is the client's credit; refund 12.50 of it.
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByText("Credits", { exact: true }).first().click();
  const credits = page.getByRole("main");
  await expect(credits).toContainText("$30.00");
  await credits.getByRole("button", { name: "Refund", exact: true }).first().click();
  const refund = page.getByRole("dialog", { name: /^Refund Overpayment/ });
  await expect(refund.getByLabel("Refund Amount (USD)")).toHaveValue("30.00");
  await refund.getByLabel("Refund Amount (USD)").fill("12.50");
  await refund.getByLabel("Note").fill("Cheque 42");
  await refund.getByRole("button", { name: "Record Refund" }).click();
  await expect(refund).toBeHidden();
  const row = credits.getByRole("row").filter({ hasText: "Overpayment" });
  await expect(row).toContainText("$12.50");
  await expect(row).toContainText("$17.50");
});

test("credit note applied to an invoice", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 80);

  await page.goto(`/clients/${client.sourceId}`);
  await page.getByText("Credits", { exact: true }).first().click();
  await page.getByRole("button", { name: "+ New Credit" }).click();
  const newCredit = page.getByRole("dialog", { name: /^New Credit for / });
  await newCredit.getByLabel("Amount", { exact: true }).fill("50");
  await newCredit.getByRole("button", { name: "Save Credit" }).click();
  await expect(newCredit).toBeHidden();
  await expect(page.getByRole("main")).toContainText("$50.00");

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Apply Credit" }).click();
  const apply = page.getByRole("dialog", { name: /^Apply Credit to Invoice / });
  await apply
    .getByRole("button", { name: /^Apply/ })
    .last()
    .click();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("30.00");
});

test("processing fees as expenses: the date can be cleared and typed again", async ({ page }) => {
  await page.goto("/settings/payment-options");
  const toggle = page.getByRole("switch", { name: /processing fee of each online payment/ });
  await toggle.click();
  const from = page.getByRole("textbox", { name: "For payments from" });
  await from.fill("");
  await page.getByRole("button", { name: "Save", exact: false }).first().click();
  await expect(page.getByText("Choose the first payment date").first()).toBeVisible();
  await from.fill("01/01/2020");
  await from.blur();
  await page.getByRole("button", { name: "Save", exact: false }).first().click();
  await expect(page.getByText(/Payment Options saved/).first()).toBeVisible();
  await page.reload();
  await expect(from).toHaveValue("01/01/2020");

  await toggle.click();
  await page.getByRole("button", { name: "Save", exact: false }).first().click();
  await expect(from).toBeHidden();
});
