import {
  api,
  create,
  createClient,
  createInvoice,
  uniq,
  expect,
  pickClient,
  test,
} from "./helpers";

test("create a client", async ({ page }) => {
  const name = uniq("Acme Widgets");
  await page.goto("/clients/new");
  await page.getByLabel("First Name").fill("Jane");
  await page.getByLabel("Last Name").fill("Client");
  await page.getByLabel("Company / Organization Name").fill(name);
  await page.getByLabel("Email Address").fill("jane.client@example.com");
  await page.getByLabel("City").fill("Springfield");
  await page.getByRole("button", { name: "Save Client" }).click();
  await expect(page).toHaveURL(/\/clients\/\d+$/);
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();

  await page.goto("/clients");
  await expect(page.getByRole("table").getByText(name)).toBeVisible();
});

/**
 * Two lines, a 10% discount, a primary 5% tax and a compound 10% tax, worked out by hand
 * (src/shared/document-math.ts rules: discount spread over lines, tax per line, half away from zero):
 *   A: 2 × 125.50 = 251.00, both taxes      B: 3 × 33.33 = 99.99, primary tax only
 *   subtotal 350.99; discount 10% = 35.10, spread A 25.10 / B 10.00 → bases 225.90 / 89.99
 *   A primary 5% of 225.90 = 11.295 → 11.30; A compound 10% of (225.90 + 11.30) = 23.72
 *   B primary 5% of 89.99 = 4.4995 → 4.50
 *   tax 39.52; total 350.99 − 35.10 + 39.52 = 355.41
 */
test("invoice with lines, discount and a compound tax totals to the cent", async ({ page }) => {
  const client = await createClient(page);
  const gst = uniq("GST");
  const pst = uniq("PST");
  await create(page, "taxes", { name: gst, amount: "5" });
  await create(page, "taxes", { name: pst, amount: "10", compound: true });

  await page.goto("/invoices/new");
  await pickClient(page, client.organization);

  const names = page.getByRole("combobox", { name: "Item name" });
  const rates = page.getByRole("textbox", { name: "Rate" });
  const qtys = page.getByRole("textbox", { name: "Qty" });
  await names.nth(0).fill("Design work");
  await rates.nth(0).fill("125.50");
  await qtys.nth(0).fill("2");
  await page
    .getByRole("combobox", { name: "Tax", exact: true })
    .nth(0)
    .selectOption({ label: `${gst} (5%)` });
  await page
    .getByRole("combobox", { name: "Second tax" })
    .nth(0)
    .selectOption({ label: `${pst} (10%)` });

  await page.getByRole("button", { name: "+ Add a Line" }).click();
  await names.nth(1).fill("Hosting");
  await rates.nth(1).fill("33.33");
  await qtys.nth(1).fill("3");
  await page
    .getByRole("combobox", { name: "Tax", exact: true })
    .nth(1)
    .selectOption({ label: `${gst} (5%)` });

  await page.getByRole("button", { name: "Add a Discount" }).click();
  await page.getByLabel("Discount percent").fill("10");

  const main = page.getByRole("main");
  await expect(main).toContainText("$350.99");
  await expect(main).toContainText("$355.41");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  const id = page.url().split("/").pop();
  const { data: invoice } = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(Number(invoice.amount)).toBe(355.41);
  const view = page.getByRole("main");
  await expect(view).toContainText("$355.41");
  await expect(view).toContainText(/Subtotal\s*\$350\.99/);
  await expect(view).toContainText(/Discount \(10%\)\s*-\$35\.10/);
  await expect(view).toContainText(new RegExp(`${gst} \\(5%\\)\\s*\\$15\\.80`));
  await expect(view).toContainText(new RegExp(`${pst} \\(10%\\)\\s*\\$23\\.72`));
});

/** #663 a money field shows the formatted amount when it's left, and a plain number to edit. */
test("rate shows $10.00 when left, a plain number when edited, and takes a typed $", async ({
  page,
}) => {
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  const rate = page.getByRole("textbox", { name: "Rate" }).first();
  const qty = page.getByRole("textbox", { name: "Qty" }).first();

  await rate.fill("10");
  await qty.focus();
  await expect(rate).toHaveValue("$10.00");
  // Back in the field: the plain number, ready to edit.
  await rate.focus();
  await expect(rate).toHaveValue("10.00");

  // A typed "$" is dropped, never refused.
  await rate.press("ControlOrMeta+a");
  await rate.pressSequentially("$25");
  await expect(rate).toHaveValue("25");
  await expect(rate).not.toHaveAttribute("aria-invalid", "true");
  await qty.focus();
  await expect(rate).toHaveValue("$25.00");

  // Typing over the formatted amount, symbol and all.
  await rate.fill("$12.50");
  await qty.focus();
  await expect(rate).toHaveValue("$12.50");

  // Extra decimals that were typed are kept.
  await rate.fill("10.1234");
  await qty.focus();
  await expect(rate).toHaveValue("$10.1234");
  // Quantity stays a plain number.
  await qty.fill("2");
  await rate.focus();
  await expect(qty).toHaveValue("2");
  await expect(page.getByRole("main")).toContainText("$20.25");
});

/** #717 Save and Send stop while a rate is refused: the field gets focus, and nothing is saved. */
test("Save stops on a refused rate and focuses it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).first().fill(uniq("Audit work"));
  const rate = page.getByRole("textbox", { name: "Rate" }).first();
  await page.evaluate(() => navigator.clipboard.writeText("10.12345"));
  await rate.focus();
  await rate.press("ControlOrMeta+v");
  await expect(rate).toHaveValue("10.12345");
  await expect(rate).toHaveAttribute("aria-invalid", "true");
  await page.getByRole("textbox", { name: "Qty" }).first().focus();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(rate).toBeFocused();
  await expect(page).toHaveURL(/\/invoices\/new$/);
  await expect(page.getByText(/Up to 4 decimals/).first()).toBeVisible();
  // Corrected, it saves.
  await rate.press("End");
  await rate.press("Backspace");
  await expect(rate).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
});

/** #518 lines reorder by keyboard (and drag), #517 typed lines are added to Items. */
test("reorder lines with the keyboard; typed lines become items", async ({ page }) => {
  const client = await createClient(page);
  const first = uniq("Strategy session");
  const second = uniq("Brand workshop");
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  const names = page.getByRole("combobox", { name: "Item name" });
  const rates = page.getByRole("textbox", { name: "Rate" });
  await names.nth(0).fill(first);
  await rates.nth(0).fill("100");
  await page.getByRole("button", { name: "+ Add a Line" }).click();
  await names.nth(1).fill(second);
  await rates.nth(1).fill("250");

  const handle = page.getByRole("button", { name: `Reorder line 2 (${second})` });
  await handle.focus();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("status").filter({ hasText: "Moved" })).toHaveText(
    `Moved ${second} to line 1 of 2.`,
  );
  await expect(names.nth(0)).toHaveValue(second);
  // Focus stays on the moved line's handle.
  await expect(page.getByRole("button", { name: `Reorder line 1 (${second})` })).toBeFocused();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  const id = page.url().split("/").pop();
  const { data: invoice } = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(invoice.lines.map((l: { name: string }) => l.name)).toEqual([second, first]);

  const { data: allItems } = await api(page, "GET", "/api/resources/items");
  const itemNames = (allItems as Array<{ name: string }>).map((i) => i.name);
  expect(itemNames).toContain(first);
  expect(itemNames).toContain(second);
});

/** #519: Edit Client, Remove Client, Create Tax and the business details link in the editor. */
test("edit or remove the client and create a tax from the invoice editor", async ({ page }) => {
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  const main = page.getByRole("main");

  // Edit Client saves the client and shows the new address on the document.
  await page.getByRole("button", { name: "Edit Client" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Client" });
  await dialog.getByLabel("City").fill("Shelbyville");
  await dialog.getByRole("button", { name: "Save Client" }).click();
  await expect(dialog).toBeHidden();
  await expect(main).toContainText("Shelbyville");
  const { data: saved } = await api(page, "GET", `/api/resources/clients/${client.sourceId}`);
  expect(saved.pCity ?? saved.rawJson?.p_city).toBe("Shelbyville");

  // Create Tax adds the tax and picks it on the line.
  const taxName = uniq("VAT");
  await page.getByRole("textbox", { name: "Rate" }).first().fill("100");
  await page
    .getByRole("combobox", { name: "Tax", exact: true })
    .first()
    .selectOption({ label: "+ Create Tax" });
  const taxDialog = page.getByRole("dialog", { name: "Create Tax" });
  await taxDialog.getByLabel("Tax Name").fill(taxName);
  await taxDialog.getByLabel("Rate (%)").fill("20");
  await taxDialog.getByRole("button", { name: "Create Tax" }).click();
  await expect(taxDialog).toBeHidden();
  await expect(page.getByRole("combobox", { name: "Tax", exact: true }).first()).toHaveValue(
    `${taxName}:20`,
  );
  await expect(main).toContainText("$120.00");

  // The business details link goes to Settings → Business.
  await expect(page.getByRole("link", { name: "Edit business details" })).toHaveAttribute(
    "href",
    "/settings/business",
  );

  // Remove Client clears it.
  await page.getByRole("button", { name: "Remove Client" }).click();
  await expect(page.getByRole("button", { name: "Add a Client", exact: true })).toBeFocused();
});

test("send an invoice by email: it is marked sent and the email is logged", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 240, { status: "draft" });

  await page.goto(`/invoices/${invoice.sourceId}`);
  await expect(page.getByRole("main")).toContainText("This invoice is currently in draft.");
  await page.getByRole("button", { name: "Send..." }).click();
  const send = page.getByRole("dialog", { name: /^Send Invoice/ });
  await expect(send.getByPlaceholder("client@example.com")).toHaveValue(client.email);
  await send.getByRole("button", { name: "Send Invoice" }).click();
  await expect(page.getByRole("main")).toContainText("This invoice has been sent.");

  const { data: emails } = await api(
    page,
    "GET",
    `/api/emails?entityType=invoice&entitySourceId=${invoice.sourceId}`,
  );
  expect(emails).toHaveLength(1);
  expect(emails[0]).toMatchObject({ toEmail: client.email, status: "sent" });
  expect(emails[0].subject).toContain(invoice.invoiceNumber);
  expect(emails[0].body).toMatch(/\/view\/invoice\//);
  await expect(page.getByRole("main")).toContainText(`Invoice sent by email to ${client.email}`);
});
