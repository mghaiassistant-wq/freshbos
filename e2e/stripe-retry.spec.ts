import type { Browser, Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test, today } from "./helpers";
import {
  enableStripe,
  fakeStripeJs,
  invoiceRow,
  MOCK_STRIPE,
  mockControl,
  mockState,
  NO_MOCK_STRIPE,
  onlyPayment,
  payOnline,
} from "./stripe-helpers";

/**
 * AutoPay after a declined card (the client's email, Retry payment, the automatic retry 24 hours
 * later) and Charge Card's card field, against the mock Stripe (e2e/stripe-helpers.ts).
 */
test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);

test("AutoPay after a decline: the client is emailed, and Retry payment charges the card once it works", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const template = await create(page, "recurringProfiles", {
    clientSourceId: client.sourceId,
    frequency: "m",
    nextDate: today(30),
    autoBill: true,
    // Emailed: a draft's failed charge emails no one (it would send the client a pay link for it).
    sendEmail: true,
    lines: [{ name: "Monthly retainer", qty: 1, unitCost: 140 }],
  });

  // The client is on AutoPay: paying through Checkout saves the card.
  const first = await createInvoice(page, client.sourceId, 30);
  await payOnline(page, browser, first.sourceId, "$30.00");
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ last4: "4242" });
  const card = (await mockState(page)).paymentIntents.find(
    (pi) => pi.metadata.invoice_source_id === first.sourceId,
  )!.payment_method;

  // The card is declined: the invoice is left to pay, and the client hears about it.
  await mockControl(page, "decline", { payment_method: card });
  const issued = await api(
    page,
    "POST",
    `/api/resources/recurringProfiles/${template.sourceId}/actions/generate_now`,
    {},
  );
  expect(issued.autoBill?.status).toMatch(/failed|retrying/);
  const invoiceId = issued.invoiceSourceId as string;
  expect((await invoiceRow(page, invoiceId)).outstanding).toBe("140.00");
  await expect
    .poll(
      async () => {
        const { data } = await api(
          page,
          "GET",
          `/api/emails?entityType=invoice&entitySourceId=${invoiceId}`,
        );
        return (data as Array<{ subject?: string; body?: string }>).some((m) =>
          /declined/i.test(`${m.subject} ${m.body}`),
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);

  // The client sorts out their card; the owner retries from the invoice.
  await mockControl(page, "decline", { payment_method: card, decline: false });
  await page.goto(`/invoices/${invoiceId}`);
  const banner = page.getByRole("status").filter({ hasText: /declined|retry/i });
  await expect(banner).toBeVisible();
  await page.getByRole("button", { name: "Retry payment" }).click();
  await expect.poll(async () => (await invoiceRow(page, invoiceId)).paymentStatus).toBe("paid");
  expect((await onlyPayment(page, invoiceId)).amount).toBe("140.00");
  const charges = (await mockState(page)).paymentIntents.filter(
    (pi) => pi.metadata.invoice_source_id === invoiceId && pi.status === "succeeded",
  );
  expect(charges).toHaveLength(1);
});

async function openChargeCard(page: Page, invoiceSourceId: string) {
  await page.goto(`/invoices/${invoiceSourceId}`);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menuitem", { name: "Charge Card" }).click();
  return page.getByRole("dialog", { name: "Charge Card" });
}

test("Charge Card with a card typed into Stripe's field, saved to the client for AutoPay", async ({
  page,
}) => {
  await enableStripe(page);
  await fakeStripeJs(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 55);

  const dialog = await openChargeCard(page, invoice.sourceId);
  await expect(dialog).toContainText("Test card field (mock Stripe)");
  await dialog.getByRole("checkbox", { name: /Save this card to the client for AutoPay/ }).check();
  await dialog.getByRole("button", { name: "Charge $55.00" }).click();
  await expect(dialog).toBeHidden();

  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("55.00");
  // The card is now the client's card on file.
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ kind: "card", last4: "4242" });

  // The next Charge Card offers it.
  const next = await createInvoice(page, client.sourceId, 20);
  const again = await openChargeCard(page, next.sourceId);
  await expect(again).toContainText(/on file/);
  await again.getByRole("button", { name: "Charge $20.00" }).click();
  await expect.poll(async () => (await invoiceRow(page, next.sourceId)).paymentStatus).toBe("paid");
});

type SentEmail = { subject?: string; body?: string; rawJson?: { type?: string } };

async function emailsAbout(page: Page, entityType: string, id: string): Promise<SentEmail[]> {
  const { data } = await api(
    page,
    "GET",
    `/api/emails?entityType=${entityType}&entitySourceId=${id}`,
  );
  return data as SentEmail[];
}

/** The invoice's AutoPay state (invoice rawJson.autobill, payments/saved-cards.ts). */
async function autoBillState(page: Page, id: string) {
  return (await invoiceRow(page, id)).rawJson?.autobill as
    | { status: string; attempt?: number; retryAt?: string | null }
    | undefined;
}

/**
 * A client on AutoPay whose card is then declined: a recurring invoice is issued and its charge
 * fails, leaving the 24-hour retry scheduled. Returns the invoice and the card.
 */
async function declinedAutoPayInvoice(page: Page, browser: Browser, amount: number) {
  await enableStripe(page);
  const client = await createClient(page);
  const template = await create(page, "recurringProfiles", {
    clientSourceId: client.sourceId,
    frequency: "m",
    nextDate: today(30),
    autoBill: true,
    sendEmail: true,
    lines: [{ name: "Monthly retainer", qty: 1, unitCost: amount }],
  });
  const first = await createInvoice(page, client.sourceId, 30);
  await payOnline(page, browser, first.sourceId, "$30.00");
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ last4: "4242" });
  const card = (await mockState(page)).paymentIntents.find(
    (pi) => pi.metadata.invoice_source_id === first.sourceId,
  )!.payment_method;

  await mockControl(page, "decline", { payment_method: card });
  const issued = await api(
    page,
    "POST",
    `/api/resources/recurringProfiles/${template.sourceId}/actions/generate_now`,
    {},
  );
  const invoiceId = issued.invoiceSourceId as string;
  // FreshBooks retries a declined recurring payment once, within 24 hours.
  await expect.poll(async () => (await autoBillState(page, invoiceId))?.status).toBe("retrying");
  const state = (await autoBillState(page, invoiceId))!;
  expect(Date.parse(state.retryAt!)).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
  // The client is told the card was declined and will be tried again.
  await expect
    .poll(
      async () =>
        (await emailsAbout(page, "invoice", invoiceId)).some(
          (m) =>
            m.rawJson?.type === "payment_failed_client" &&
            /declined/i.test(`${m.body}`) &&
            /We'll try .+ again on/.test(`${m.body}`),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  return { invoiceId, card };
}

/** Development only (#471): makes the invoice's scheduled retry due and runs the alarm now. */
async function runRetryNow(page: Page, invoiceId: string) {
  const res = await api(page, "POST", `/api/system/run-alarm?invoiceSourceId=${invoiceId}`);
  expect(res.retriesDue).toBe(1);
}

test("AutoPay's automatic retry, 24 hours after a decline, charges the card once it works", async ({
  page,
  browser,
}) => {
  const { invoiceId, card } = await declinedAutoPayInvoice(page, browser, 160);
  expect((await invoiceRow(page, invoiceId)).outstanding).toBe("160.00");

  // The client sorts out their card before the retry.
  await mockControl(page, "decline", { payment_method: card, decline: false });
  await runRetryNow(page, invoiceId);

  await expect
    .poll(async () => (await invoiceRow(page, invoiceId)).paymentStatus, { timeout: 30_000 })
    .toBe("paid");
  expect((await onlyPayment(page, invoiceId)).amount).toBe("160.00");
  expect((await autoBillState(page, invoiceId))?.status).toBe("paid");
  const charges = (await mockState(page)).paymentIntents.filter(
    (pi) => pi.metadata.invoice_source_id === invoiceId && pi.status === "succeeded",
  );
  expect(charges).toHaveLength(1);
  // The client gets a receipt for the automatic payment.
  await expect
    .poll(
      async () =>
        (await emailsAbout(page, "invoice", invoiceId)).some(
          (m) =>
            m.rawJson?.type === "payment_receipt" &&
            /charged your credit card/.test(`${m.subject}`),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
});

test("AutoPay's automatic retry declined again: the invoice is declined and the owner is told", async ({
  page,
  browser,
}) => {
  const { invoiceId } = await declinedAutoPayInvoice(page, browser, 170);

  // The card is still declined at the retry: no more automatic tries.
  await runRetryNow(page, invoiceId);
  await expect
    .poll(async () => (await autoBillState(page, invoiceId))?.status, { timeout: 30_000 })
    .toBe("failed");
  expect((await invoiceRow(page, invoiceId)).outstanding).toBe("170.00");
  expect(
    (await mockState(page)).paymentIntents.filter(
      (pi) => pi.metadata.invoice_source_id === invoiceId && pi.status === "succeeded",
    ),
  ).toHaveLength(0);
  await expect
    .poll(
      async () =>
        (await emailsAbout(page, "notification", invoiceId)).some(
          (m) =>
            m.rawJson?.type === "payment_failed" &&
            /won't be tried again automatically/.test(`${m.body}`),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  // The owner can still retry by hand from the invoice.
  await page.goto(`/invoices/${invoiceId}`);
  await expect(page.getByRole("button", { name: "Retry payment" })).toBeVisible();
});
