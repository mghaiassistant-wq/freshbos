import { api, createClient, createInvoice, expect, pickClient, test, uniq } from "./helpers";

test("two tabs editing the same client: the second save is refused (409)", async ({
  page,
  context,
}) => {
  const client = await createClient(page);
  const second = await context.newPage();
  await page.goto(`/clients/${client.sourceId}/edit`);
  await second.goto(`/clients/${client.sourceId}/edit`);
  await expect(page.getByLabel("Company / Organization Name")).toHaveValue(client.organization);
  await expect(second.getByLabel("Company / Organization Name")).toHaveValue(client.organization);

  const renamed = uniq("Renamed Co");
  await page.getByLabel("Company / Organization Name").fill(renamed);
  await page.getByRole("button", { name: "Save Client" }).click();
  await expect(page).toHaveURL(new RegExp(`/clients/${client.sourceId}$`));

  await second.getByLabel("City").fill("Shelbyville");
  const conflict = second.waitForResponse(
    (r) =>
      r.url().includes(`/api/resources/clients/${client.sourceId}`) &&
      r.request().method() === "PUT",
  );
  await second.getByRole("button", { name: "Save Client" }).click();
  expect((await conflict).status()).toBe(409);
  await expect(second.getByText(/This client was changed somewhere else/).first()).toBeVisible();

  const { data } = await api(page, "GET", `/api/resources/clients/${client.sourceId}`);
  expect(data.organization).toBe(renamed);
  expect(data.city ?? "").not.toBe("Shelbyville");
});

test("money fields refuse e-notation", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100);
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const amount = page
    .getByRole("dialog", { name: "Add a Payment" })
    .getByLabel("Payment Amount (USD)");
  await amount.fill("");
  // "1e5" stays as typed and is refused: never 1, 15 or 100000 (R5 payments bug 1, #827).
  await amount.pressSequentially("1e5");
  await expect(amount).toHaveValue("1e5");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  // Add Payment stops on it, with the field focused.
  const dialog = page.getByRole("dialog", { name: "Add a Payment" });
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(amount).toBeFocused();
  await expect(dialog).toBeVisible();
  // Corrected, it's fine.
  await amount.fill("15");
  await expect(amount).toHaveValue("15");
  await expect(amount).not.toHaveAttribute("aria-invalid", "true");

  // The API refuses it too.
  await api(
    page,
    "POST",
    "/api/resources/payments",
    { invoiceSourceId: invoice.sourceId, amount: "1e5", type: "Cash" },
    { expectStatus: 400 },
  );
});

/** Records window.confirm() messages and answers them with `accept` (replacing the auto-accept). */
function answerConfirms(page: import("@playwright/test").Page, accept: () => boolean) {
  const seen: string[] = [];
  page.removeAllListeners("dialog");
  page.on("dialog", (d) => {
    seen.push(d.message());
    void (accept() ? d.accept() : d.dismiss());
  });
  return seen;
}

test("forms ask before leaving with unsaved changes, but not after saving (#539)", async ({
  page,
}) => {
  let accept = false;
  const seen = answerConfirms(page, () => accept);
  await page.goto("/items/new");
  // Typing (not fill(), which sends no key presses) is the first interaction.
  await page.getByLabel("Name").pressSequentially(uniq("Widget"));
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => seen.at(-1)).toContain("haven't been saved");
  await expect(page).toHaveURL(/\/items\/new$/);

  // Saving leaves without asking.
  seen.length = 0;
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/items$/);
  // Leaving the page now doesn't ask either, even before the list replaces the form (#634):
  // the goto below used to meet a "beforeunload" prompt (dismissed, so ERR_ABORTED) on slow runs.
  expect(seen).toEqual([]);

  // A settings section that was changed asks too; leaving after Cancel is answered yes goes.
  await page.goto("/settings/business");
  expect(seen).toEqual([]);
  const name = page.getByLabel("Business Name");
  await name.click();
  await name.press("End");
  await name.pressSequentially(" Co");
  accept = true;
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => seen.at(-1)).toContain("haven't been saved");
  await expect(page).toHaveURL(/\/settings$/);
});

test("a failed invoice save keeps the unsaved-changes prompt (follow-up on #540)", async ({
  page,
}) => {
  const client = await createClient(page);
  await page.route("**/api/resources/invoices", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { ok: false, error: "Server error" } })
      : route.continue(),
  );
  const seen = answerConfirms(page, () => false);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).first().fill("Design work");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/Couldn't save the invoice/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => seen.at(-1)).toContain("haven't been saved");
  await expect(page).toHaveURL(/\/invoices\/new$/);
});

test("cancelling Send on Edit Invoice keeps the unsaved-changes prompt; sending leaves (#599)", async ({
  page,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 240, { status: "draft" });
  const seen = answerConfirms(page, () => false);
  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  const name = page.getByRole("combobox", { name: "Item name" }).first();
  await name.click();
  await name.press("End");
  await name.pressSequentially(" and design");

  await page.getByRole("button", { name: "Send To..." }).click();
  const send = page.getByRole("dialog", { name: /^Send Invoice/ });
  await expect(send).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(send).toBeHidden();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => seen.at(-1)).toContain("haven't been saved");
  await expect(page).toHaveURL(/\/edit$/);

  // Sending saves the invoice and goes back to it without asking.
  seen.length = 0;
  await page.getByRole("button", { name: "Send To..." }).click();
  await send.getByRole("button", { name: "Send Invoice" }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  await page.waitForLoadState("networkidle");
  expect(seen).toEqual([]);
  const { data: saved } = await api(page, "GET", `/api/resources/invoices/${invoice.sourceId}`);
  expect(saved.lines[0].name).toBe("Consulting and design");
});

test("a failed recurring template save keeps the unsaved-changes prompt", async ({ page }) => {
  const client = await createClient(page);
  await page.route("**/api/resources/recurringProfiles", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { ok: false, error: "Server error" } })
      : route.continue(),
  );
  const seen = answerConfirms(page, () => false);
  await page.goto("/recurring-templates/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).first().fill("Monthly retainer");
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  await expect(page.getByText(/Couldn't save the template/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => seen.at(-1)).toContain("haven't been saved");
  await expect(page).toHaveURL(/\/recurring-templates\/new$/);
});
