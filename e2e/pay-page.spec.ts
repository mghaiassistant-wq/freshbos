import { api, createClient, createInvoice, expect, test } from "./helpers";
import { clientBrowser, enableStripe, MOCK_STRIPE, NO_MOCK_STRIPE } from "./stripe-helpers";

/** The client's pay page: amounts it won't charge as typed, and coming back from Checkout (#701). */
test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);

test("a pasted amount with too many decimals stays and turns Pay off; Back from Checkout leaves Pay usable", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 200, { allowPartialPayments: true });
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const buyer = await clientBrowser(browser);
  await buyer.page.goto(url);

  const amount = buyer.page.getByLabel("Amount to pay");
  const pay = buyer.page.locator(".btn.primary").first();
  await expect(pay).toHaveText("Pay $200.00");

  // Pasted 75.555: it stays in the field, refused, and Pay never offers the full $200 instead.
  await amount.fill("75.555");
  await expect(amount).toHaveValue("75.555");
  await expect(pay).toHaveText("Pay");
  await expect(pay).toBeDisabled();

  // Corrected: Pay charges what was typed.
  await amount.fill("75.55");
  await expect(pay).toHaveText("Pay $75.55");
  await expect(pay).toBeEnabled();
  await pay.click();
  await expect(buyer.page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
  await expect(buyer.page.getByRole("main")).toContainText("USD 75.55");

  // Back from Checkout without paying: Pay works again, not stuck on "Opening secure checkout…".
  await buyer.page.goBack();
  const again = buyer.page.locator(".btn.primary").first();
  await expect(again).toBeEnabled();
  await expect(again).not.toHaveText(/Opening secure checkout/);

  // Playwright's browser has no back/forward cache, so the page is reloaded above. A browser that
  // keeps it shows the page as it was left ("Opening secure checkout…"), then fires a persisted
  // pageshow: Checkout is held on this page here, and that pageshow restores Pay.
  await buyer.page.route(/\/api\/public\/invoices\/[^/]+\/checkout$/, (route) =>
    route.fulfill({ json: { url: "#checkout-held" } }),
  );
  await again.click();
  await expect(again).toHaveText("Opening secure checkout…");
  await expect(again).toBeDisabled();
  await buyer.page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect(again).toHaveText("Pay $200.00");
  await expect(again).toBeEnabled();
  await buyer.context.close();
});

/** The share page of an invoice shown as a pre-#459 ¥798.50 balance (it can't be made any more). */
async function yenFractionPage(
  page: import("@playwright/test").Page,
  browser: import("@playwright/test").Browser,
  allowPartialPayments: boolean,
) {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 799);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const buyer = await clientBrowser(browser);
  await buyer.page.route(/\/api\/public\/invoices\/[^/]+$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.data.invoice.currencyCode = "JPY";
    body.data.invoice.amount = "798.50";
    body.data.invoice.outstanding = "798.50";
    body.data.paymentOptions = {
      ...body.data.paymentOptions,
      allowPartialPayments,
      outstanding: "798.50",
      minimum: "1",
      cardChargeNote: YEN_NOTE,
    };
    await route.fulfill({ response: res, json: body });
  });
  await buyer.page.goto(url);
  return buyer;
}

const YEN_NOTE =
  "The 798.50 JPY left on this invoice includes a fraction of a unit, which a card can't be charged in JPY, so it can't be paid online. Please contact the business to settle it.";

test("a balance with a fraction of a yen shows how to pay, not a Pay button that fails", async ({
  page,
  browser,
}) => {
  const buyer = await yenFractionPage(page, browser, false);
  await expect(buyer.page.getByRole("main")).toContainText(YEN_NOTE);
  await expect(buyer.page.getByRole("main")).toContainText("How to pay");
  await expect(buyer.page.getByRole("button", { name: /^Pay/ })).toHaveCount(0);
  await buyer.context.close();
});

test("with partial payments on, the whole yen of a ¥798.50 balance is paid online, the rest left to the business", async ({
  page,
  browser,
}) => {
  const buyer = await yenFractionPage(page, browser, true);
  const main = buyer.page.getByRole("main");
  await expect(main).toContainText(
    "You can pay ¥798 online. The remaining 0.50 JPY can't be paid online: the business will settle it with you.",
  );
  await expect(main).not.toContainText(YEN_NOTE);
  await expect(buyer.page.getByLabel("Amount to pay")).toHaveAttribute("placeholder", "798");
  let sent: unknown;
  await buyer.page.route(/\/api\/public\/invoices\/[^/]+\/checkout$/, async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ json: { url: "#checkout-held" } });
  });
  const pay = buyer.page.locator(".btn.primary").first();
  await expect(pay).toHaveText("Pay ¥798");
  await pay.click();
  await expect.poll(() => sent).toEqual({ amount: "798" });
  await buyer.context.close();
});
