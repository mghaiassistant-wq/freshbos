import { api, createClient, expect, pickClient, test } from "./helpers";

test("recurring template: create, pause and resume", async ({ page }) => {
  const client = await createClient(page);

  await page.goto("/recurring-templates/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).fill("Monthly retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("750");
  await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
  await expect(page.getByRole("main")).toContainText("$750.00");
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  // Its issue date is today, so the first invoice is made right away, as a draft.
  await expect(page.getByText("Generated a draft invoice from the template.")).toBeVisible();
  await expect(page.getByRole("main")).toContainText("This invoice is currently in draft.");
  await expect(page.getByRole("main")).toContainText(client.organization);

  await page.goto("/recurring-templates");
  const row = page.getByRole("row").filter({ hasText: client.organization });
  await expect(row).toContainText(/Monthly/);
  await expect(row).toContainText(/\$750\.00 USD\s*Active/);

  const templateStatus = async () => {
    const { data } = await api(page, "GET", "/api/resources/recurringProfiles");
    return data.find((t: any) => t.clientSourceId === client.sourceId)?.status;
  };

  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Pause" }).click();
  await expect(row).toContainText(/Paused/);
  await expect.poll(templateStatus).toMatch(/paused|disabled/i);

  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Resume" }).click();
  await expect(row).toContainText(/Active/);
  await expect.poll(templateStatus).toMatch(/active/i);
});
