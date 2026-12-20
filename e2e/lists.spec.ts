/**
 * Server-paged lists (QA round 6): "Select all N matching" never outlives the list it was chosen
 * on, unticking a row after it keeps the rest, and the list's search, sort, paging, filters and
 * view live in the URL so Back and a link bring them back.
 */
import { api, createClient, createInvoice, expect, test, uniq } from "./helpers";

async function books(page: import("@playwright/test").Page, count: number, drafts: number) {
  const client = await createClient(page);
  const tag = uniq("R6 list");
  for (let i = 0; i < count; i += 1)
    await createInvoice(page, client.sourceId, 100 + i, {
      description: `${tag} ${String(i + 1).padStart(2, "0")}`,
      status: i < drafts ? "draft" : "sent",
    });
  return { client, tag };
}

const searchBox = (page: import("@playwright/test").Page) => page.locator(".ui-search-pill input");

const bulkCount = (page: import("@playwright/test").Page) =>
  page.locator(".ui-bulk-bar .ui-bulk-count");

test("changing a filter clears Select all, and unticking one row keeps the others", async ({
  page,
}) => {
  const { client } = await books(page, 20, 4);
  await page.goto(`/invoices?client=${client.sourceId}&per=15`);
  await expect(page.locator(".pagination")).toContainText("of 20");

  await page.getByRole("checkbox", { name: "Select all rows on page" }).check();
  await page.getByRole("button", { name: "Select all 20 matching" }).click();
  await expect(bulkCount(page)).toContainText("Selected: 20");

  // Untick one row: all except that one stay selected, on every page.
  await page.getByRole("checkbox", { name: "Select row 1", exact: true }).uncheck();
  await expect(bulkCount(page)).toContainText("Selected: 19");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByRole("checkbox", { name: "Select row 1", exact: true })).toBeChecked();
  await expect(bulkCount(page)).toContainText("Selected: 19");

  // A filter change is a new list: nothing stays selected.
  await page.getByTitle("Advanced Search").click();
  await page.locator(".adv-panel select").first().selectOption("Draft");
  await expect(page).toHaveURL(/status=draft/);
  await expect(page.locator(".pagination")).toContainText("1–4 of 4");
  await expect(page.locator(".ui-bulk-bar")).toHaveCount(0);
  for (const box of await page.getByRole("checkbox", { name: /Select row/ }).all())
    await expect(box).not.toBeChecked();
});

test("search, sort, page, page size, currency filter and view survive Back and a link", async ({
  page,
}) => {
  const { client, tag } = await books(page, 20, 0);
  const url = `/invoices?client=${client.sourceId}&q=${encodeURIComponent(tag)}&sort=amount&dir=asc&page=2&per=15&cur=USD`;
  await page.goto(url);
  await expect(searchBox(page)).toHaveValue(tag);
  await expect(page.getByLabel("Items per page")).toHaveValue("15");
  await expect(page.getByLabel("Page range")).toHaveValue("2");
  // Amount ascending: page 2 starts at the 16th cheapest (115.00).
  const firstRow = page.getByRole("table").locator("tbody tr").first();
  await expect(firstRow).toContainText(`${tag} 16`);

  await firstRow.getByText(`${tag} 16`).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  await page.goBack();
  await expect(page).toHaveURL(/page=2/);
  await expect(page).toHaveURL(/per=15/);
  await expect(page).toHaveURL(/sort=amount/);
  await expect(page).toHaveURL(/cur=USD/);
  await expect(searchBox(page)).toHaveValue(tag);
  await expect(page.getByLabel("Page range")).toHaveValue("2");
  await expect(page.getByRole("table").locator("tbody tr").first()).toContainText(`${tag} 16`);

  // The deleted view is in the URL too.
  await page.goto(`/invoices?view=deleted&client=${client.sourceId}`);
  await expect(page.getByRole("heading", { name: "Deleted Invoices" })).toBeVisible();
});

test("Select all in the deleted view selects deleted invoices, and Restore restores them", async ({
  page,
}) => {
  const { client } = await books(page, 17, 0);
  const listed = await api<{ data: { rows: Array<{ sourceId: string }> } }>(
    page,
    "GET",
    `/api/invoices/list?client=${client.sourceId}&all=1`,
  );
  // 16 deleted, 1 still active.
  for (const row of listed.data.rows.slice(0, 16))
    await api(page, "DELETE", `/api/resources/invoices/${row.sourceId}`);

  await page.goto(`/invoices?client=${client.sourceId}&view=deleted&per=15`);
  await expect(page.locator(".pagination")).toContainText("of 16");
  await page.getByRole("checkbox", { name: "Select all rows on page" }).check();
  await page.getByRole("button", { name: "Select all 16 matching" }).click();
  await expect(bulkCount(page)).toContainText("Selected: 16");
  await page.locator(".ui-bulk-bar").getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Restored 16 invoices")).toBeVisible();
  const deleted = await api<{ data: { total: number } }>(
    page,
    "GET",
    `/api/invoices/list?client=${client.sourceId}&view=deleted&limit=1`,
  );
  expect(deleted.data.total).toBe(0);
});

test("Expenses keep their Advanced Search and search through Back", async ({ page }) => {
  await page.goto("/expenses?billable=billable&q=Acme&per=50");
  await expect(searchBox(page)).toHaveValue("Acme");
  await page.goto("/invoices");
  await page.goBack();
  await expect(page).toHaveURL(/billable=billable/);
  await expect(page).toHaveURL(/q=Acme/);
  await expect(searchBox(page)).toHaveValue("Acme");
  await page.getByTitle("Advanced Search").click();
  const billable = page.locator(".adv-panel select").filter({ hasText: "Non-Billable" });
  await expect(billable).toHaveValue("billable");
});
