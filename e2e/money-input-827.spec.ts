import { api, createClient, expect, pickClient, test, uniq } from "./helpers";

/**
 * #827: an entry that isn't a number the field takes is kept as entered, marked invalid, and stops
 * the save. It is never saved as some other number.
 */

test("New Invoice: a pasted 'abc' rate stays, is refused, and stops Save", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).first().fill(uniq("Audit work"));
  const rate = page.getByRole("textbox", { name: "Rate" }).first();
  await page.evaluate(() => navigator.clipboard.writeText("abc"));
  await rate.focus();
  await rate.press("ControlOrMeta+a");
  await rate.press("ControlOrMeta+v");
  await rate.press("Tab");
  await expect(rate).toHaveValue("abc");
  await expect(rate).toHaveAttribute("aria-invalid", "true");
  await expect(rate).toHaveAccessibleDescription(/Enter a number/);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(rate).toBeFocused();
  await expect(page).toHaveURL(/\/invoices\/new$/);
  // Corrected, it saves the number typed.
  await rate.fill("12");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  const id = page.url().split("/").pop();
  const { data } = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(Number(data.amount)).toBe(12);
});

test("an amount typed as 1.234,56 key by key is 1234.56, and never saved as 1.23", async ({
  page,
}) => {
  const vendor = uniq("Grouped Digits Stationery");
  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  const amount = page.getByRole("textbox", { name: /Total \(tax included\)|Subtotal \/ Amount/ });
  await amount.click();
  await amount.press("ControlOrMeta+a");
  await amount.press("Backspace");
  // Halfway, "1.234" has three decimals: kept, refused, and Save stops.
  await amount.pressSequentially("1.234");
  await expect(amount).toHaveValue("1.234");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Save Expense" }).click();
  await expect(amount).toBeFocused();
  await expect(page).toHaveURL(/\/expenses\/new$/);
  // The rest of the keys make it the European way of writing 1,234.56.
  await amount.press("End");
  await amount.pressSequentially(",56");
  await expect(amount).toHaveValue("1.234,56");
  await expect(amount).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Save Expense" }).click();
  // Another run's expense on the same day can look like a duplicate: save this one anyway.
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await Promise.race([
    page.waitForURL((u) => !u.pathname.endsWith("/expenses/new")),
    duplicate.waitFor().then(() => duplicate.getByRole("button", { name: "Save anyway" }).click()),
  ]);
  await expect(page).not.toHaveURL(/\/expenses\/new$/);
  const { data } = await api(page, "GET", "/api/resources/expenses");
  const saved = data
    .filter((e: any) => e.vendor === vendor || e.title === vendor)
    .sort((a: any, b: any) => Number(b.sourceId) - Number(a.sourceId))[0];
  expect(saved, vendor).toBeTruthy();
  expect(Number(saved.amount)).toBe(1234.56);
});

test("an emptied optional rate clears it (Settings → Time Tracking)", async ({ page }) => {
  await page.goto("/settings/time-tracking");
  const rate = page.getByRole("textbox", { name: "Default hourly rate" });
  const save = page.getByRole("button", { name: /^Save/ }).first();
  const defaultRate = async () => {
    const res = await api(page, "GET", "/api/settings/time-tracking");
    return (res?.data ?? res)?.defaultHourlyRate as number | null | undefined;
  };
  await rate.fill("50");
  await save.click();
  await expect.poll(async () => (await defaultRate()) ?? null).toBe(50);
  await page.reload();
  await expect(rate).toHaveValue("50.00");
  // Emptied with the keyboard, then saved: no default rate.
  await rate.click();
  await rate.press("ControlOrMeta+a");
  await rate.press("Backspace");
  await rate.press("Tab");
  await expect(rate).toHaveValue("");
  await save.click();
  await expect.poll(async () => (await defaultRate()) ?? null).toBe(null);
  await page.reload();
  await expect(rate).toHaveValue("");
});
