import { api, create, createClient, expect, test } from "./helpers";

test("a converted estimate links to its invoice and offers no acceptance (#759)", async ({
  page,
}) => {
  const client = await createClient(page);
  const estimate = await create(page, "estimates", {
    clientSourceId: client.sourceId,
    lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
  });
  const converted = await api<{ data: { sourceId: number | string } }>(
    page,
    "POST",
    `/api/resources/estimates/${estimate.sourceId}/actions/convert_to_invoice`,
  );
  const invoiceId = String(converted.data.sourceId);

  await page.goto(`/estimates/${estimate.sourceId}`);
  const note = page.getByTestId("estimate-converted-note");
  await expect(note).toContainText("converted to an invoice");
  await expect(page.getByText(/Waiting for the client to accept/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Mark as accepted/i })).toHaveCount(0);

  await note.getByRole("button", { name: "View Invoice" }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoiceId}$`));
});
