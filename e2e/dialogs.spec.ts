import { expect, test } from "./helpers";
import type { Locator, Page } from "@playwright/test";

/**
 * Selecting text in a dialog by dragging past its edge must not close it: the browser fires
 * `click` on the backdrop when a press inside the dialog ends out there (#644). A plain click on
 * the backdrop still closes it.
 */
async function dragSelectOntoBackdrop(page: Page, dialog: Locator, field: Locator) {
  const box = await field.boundingBox();
  const dialogBox = await dialog.boundingBox();
  if (!box || !dialogBox) throw new Error("dialog not laid out");
  // Press near the field's right end, then drag left past the dialog's left edge and let go.
  await page.mouse.move(box.x + box.width - 8, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 4, box.y + box.height / 2, { steps: 5 });
  await page.mouse.move(dialogBox.x - 20, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
}

async function clickBackdrop(page: Page, dialog: Locator) {
  const dialogBox = await dialog.boundingBox();
  if (!dialogBox) throw new Error("dialog not laid out");
  await page.mouse.click(Math.max(4, dialogBox.x / 2), dialogBox.y + dialogBox.height / 2);
}

test("a text-selection drag out of New Retainer keeps it open; a backdrop click closes it (#644)", async ({
  page,
}) => {
  await page.goto("/retainers?new=retainer");
  const dialog = page.getByRole("dialog", { name: "New Retainer" });
  await expect(dialog).toBeVisible();
  const field = dialog.getByLabel("Description / Terms");
  await field.fill("Monthly design retainer for Acme Inc.");

  await dragSelectOntoBackdrop(page, dialog, field);
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue("Monthly design retainer for Acme Inc.");

  await clickBackdrop(page, dialog);
  await expect(dialog).toBeHidden();
});

test("a text-selection drag out of an expenses dialog keeps it open; a backdrop click closes it (#644)", async ({
  page,
}) => {
  await page.goto("/expenses");
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menu").getByText("Import Expenses", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import Expenses from CSV" });
  await expect(dialog).toBeVisible();
  const field = dialog.locator("textarea");
  const rows = "date,vendor,category,amount\n2026-01-05,Acme Inc.,Office Expenses,25.00";
  await field.fill(rows);

  await dragSelectOntoBackdrop(page, dialog, field);
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue(rows);

  await clickBackdrop(page, dialog);
  await expect(dialog).toBeHidden();
});
