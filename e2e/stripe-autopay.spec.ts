import type { Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test, today } from "./helpers";
import {
  clientBrowser,
  enableStripe,
  invoiceRow,
  MOCK_STRIPE,
  mockControl,
  mockState,
  NO_MOCK_STRIPE,
  onlyPayment,
  openCheckout,
  payOnline,
  signInToPortal,
} from "./stripe-helpers";

/**
 * AutoPay, saved cards, Charge Card, refunds made in the Stripe dashboard and a missed webhook,
 * against the mock Stripe (e2e/stripe-helpers.ts).
 */
test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);

type GenerateNow = {
  invoiceSourceId: string;
  autoBill: { status: string; message?: string } | null;
};

/** A monthly template with AutoPay on, next due in a month (so only "Generate Invoice Now" issues it). */
async function autoPayTemplate(page: Page, clientSourceId: string, amount: number) {
  return create(page, "recurringProfiles", {
    clientSourceId,
    frequency: "m",
    nextDate: today(30),
    autoBill: true,
    sendEmail: false,
    lines: [{ name: "Monthly retainer", qty: 1, unitCost: amount }],
  });
}

async function generateNow(page: Page, templateSourceId: string): Promise<GenerateNow> {
  return api(
    page,
    "POST",
    `/api/resources/recurringProfiles/${templateSourceId}/actions/generate_now`,
    {},
  );
}

test("AutoPay: the card saved with a Checkout payment pays the next recurring invoice; a declined card is reported; a dashboard refund syncs back", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const template = await autoPayTemplate(page, client.sourceId, 90);

  // The client is on AutoPay, so paying an invoice through Checkout saves the card in Stripe.
  const first = await createInvoice(page, client.sourceId, 120);
  await payOnline(page, browser, first.sourceId, "$120.00");
  await expect
    .poll(async () => (await invoiceRow(page, first.sourceId)).paymentStatus)
    .toBe("paid");
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ kind: "card", last4: "4242" });
  const saved = await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`);
  expect(saved.autoBill.enabled).toBe(true);
  const firstIntent = (await mockState(page)).paymentIntents.find(
    (pi) => pi.metadata.invoice_source_id === first.sourceId,
  )!;
  expect(firstIntent.customer).toBeTruthy();

  // The next invoice from the template is charged to the saved card, off-session, and recorded
  // from Stripe's payment_intent.succeeded webhook.
  const charged = await generateNow(page, template.sourceId);
  expect(charged.autoBill?.status).toBe("charging");
  await expect
    .poll(async () => (await invoiceRow(page, charged.invoiceSourceId)).paymentStatus)
    .toBe("paid");
  const autoPayment = await onlyPayment(page, charged.invoiceSourceId);
  expect(autoPayment.amount).toBe("90.00");
  const offSession = (await mockState(page)).paymentIntents.find(
    (pi) => pi.metadata.invoice_source_id === charged.invoiceSourceId,
  )!;
  expect(offSession).toMatchObject({
    amount: 9000,
    status: "succeeded",
    customer: firstIntent.customer,
    payment_method: firstIntent.payment_method,
  });

  // The bank declines the card from now on: the next charge fails, nothing is recorded, and the
  // invoice says so (FreshBooks: the payment is retried, and the owner can retry it).
  await mockControl(page, "decline", { payment_method: firstIntent.payment_method });
  // (A second template: one invoice a day comes from each.)
  const second = await autoPayTemplate(page, client.sourceId, 90);
  const declined = await generateNow(page, second.sourceId);
  expect(declined.autoBill?.status).toMatch(/failed|retrying/);
  const autopay = await api(page, "GET", `/api/invoices/${declined.invoiceSourceId}/autopay`);
  expect(autopay.data.status).toMatch(/failed|retrying/);
  const unpaid = await invoiceRow(page, declined.invoiceSourceId);
  expect(unpaid.outstanding).toBe("90.00");
  expect(unpaid.paymentStatus).not.toBe("paid");

  // A refund made in the Stripe dashboard reaches Freshbos through charge.refunded.
  await mockControl(page, "refunds", { payment_intent: firstIntent.id, amount: 2000 });
  await expect.poll(async () => (await invoiceRow(page, first.sourceId)).outstanding).toBe("20.00");
  expect((await onlyPayment(page, first.sourceId)).amount).toBe("100.00");
  expect((await invoiceRow(page, first.sourceId)).paymentStatus).toBe("partial");
});

test("a client saves a card in the client portal without paying; Charge Card uses it; removing it detaches it in Stripe", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);

  // Client portal → Add a payment method: Stripe Checkout in setup mode, nothing charged.
  const portal = await clientBrowser(browser);
  await signInToPortal(portal.page, client.email);
  const main = portal.page.getByRole("main");
  await expect(main).toContainText(client.organization);
  await main.getByRole("button", { name: "Add a payment method" }).click();
  await expect(portal.page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
  await expect(portal.page.getByRole("main")).toContainText("Save a card for later payments");
  await portal.page.getByRole("button", { name: "Save card" }).click();
  await expect(portal.page).toHaveURL(/\/portal/);
  await expect(main).toContainText(/ending 4242/i);
  await expect(main.getByRole("button", { name: "Update payment method" })).toBeVisible();
  await portal.context.close();

  const saved = await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`);
  expect(saved.data).toMatchObject({ kind: "card", last4: "4242" });
  // Saved in setup mode: nothing was charged.
  const state = await mockState(page);
  expect(state.checkoutSessions.some((s) => s.mode === "setup" && s.status === "complete")).toBe(
    true,
  );

  // Charge Card (More Actions) with the card on file: charged off-session and recorded at once.
  const invoice = await createInvoice(page, client.sourceId, 60);
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menuitem", { name: "Charge Card" }).click();
  const dialog = page.getByRole("dialog", { name: "Charge Card" });
  await expect(dialog).toContainText(/on file/);
  await expect(dialog).toContainText("4242");
  await dialog.getByRole("button", { name: "Charge $60.00" }).click();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("60.00");

  // Removing the saved card detaches it from the Stripe customer.
  const { paymentMethods: before } = await mockState(page);
  const attached = before.filter((pm) => pm.customer);
  await api(page, "DELETE", `/api/clients/${client.sourceId}/saved-card`);
  expect((await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data).toBeNull();
  const { paymentMethods: after } = await mockState(page);
  const detached = attached.filter((pm) => !after.find((a) => a.id === pm.id)?.customer);
  expect(detached).toHaveLength(1);
});

test("Charge Card with a new card: the PaymentIntent confirmed in the browser is recorded once", async ({
  page,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 45);

  const info = await api(page, "GET", `/api/invoices/${invoice.sourceId}/charge`);
  expect(info.data.available).toBe(true);
  // Stripe Elements confirms the card in the browser; the mock stands in for that step.
  const started = await api(page, "POST", `/api/invoices/${invoice.sourceId}/charge`, {
    requestId: `e2e${Date.now().toString(36)}`,
  });
  const paymentIntentId = started.data.paymentIntentId as string;
  expect(started.data.clientSecret).toContain(paymentIntentId);
  expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("45.00");

  // Stripe's webhook and the browser's confirm both record it: whichever comes first, once.
  await mockControl(page, `payment_intents/${paymentIntentId}/succeed`);
  await api(page, "POST", `/api/invoices/${invoice.sourceId}/charge/confirm`, { paymentIntentId });
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("45.00");
});

test("a Checkout paid while the webhook was down is recorded when the client comes back to the invoice", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 75);

  // The client pays, but Stripe's webhook never arrives.
  const checkout = await openCheckout(page, browser, invoice.sourceId, "$75.00");
  const sessionId = new URL(checkout.page.url()).pathname.split("/").pop()!;
  await mockControl(page, `checkout/${sessionId}/pay`, { webhook: false });
  await page.waitForTimeout(500);
  expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("75.00");

  // Back on the invoice (Checkout's success page, or opening it again): Freshbos reads the session
  // from Stripe, finds it paid and records it, once (#830), so there's nothing left to pay.
  await checkout.page.goto(checkout.shareUrl);
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  await expect(checkout.page.getByRole("button", { name: "Pay $75.00" })).toHaveCount(0);
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("75.00");
  const sessions = (await mockState(page)).checkoutSessions.filter(
    (s) => s.metadata.invoice_source_id === invoice.sourceId,
  );
  expect(sessions).toHaveLength(1);
  await checkout.context.close();
});
