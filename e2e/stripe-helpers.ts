import type { Browser, Page } from "@playwright/test";
import { api, expect } from "./helpers";

/**
 * Helpers for the online payment specs (stripe*.spec.ts), which run against the fake Stripe in
 * scripts/mock-stripe.mjs. The built Worker talks to it through STRIPE_API_BASE_URL, and
 * playwright.config.ts starts it. Its hosted Checkout page pays the session and sends the signed
 * `checkout.session.completed` webhook, the only way Freshbos records a Checkout payment.
 */
export const MOCK_STRIPE = process.env.E2E_MOCK_STRIPE_URL;
export const NO_MOCK_STRIPE = "needs the mock Stripe (set E2E_MOCK_STRIPE_URL with E2E_BASE_URL)";

export type MockState = {
  checkoutSessions: Array<{
    id: string;
    mode: string;
    status: string;
    metadata: Record<string, string>;
  }>;
  paymentIntents: Array<{
    id: string;
    amount: number;
    status: string;
    customer: string | null;
    payment_method: string | null;
    metadata: Record<string, string>;
  }>;
  paymentMethods: Array<{ id: string; customer: string | null; card?: { last4: string } }>;
  refunds: Array<{ id: string; amount: number; payment_intent: string; status: string }>;
};

/** Everything the mock Stripe holds. */
export async function mockState(page: Page): Promise<MockState> {
  return (await page.request.get(`${MOCK_STRIPE}/__mock/state`)).json();
}

/** One of the mock's test controls (/__mock/...), see scripts/mock-stripe.mjs. */
export async function mockControl<T = any>(
  page: Page,
  path: string,
  body: unknown = {},
): Promise<T> {
  const res = await page.request.post(`${MOCK_STRIPE}/__mock/${path}`, { data: body });
  expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
  return res.json();
}

export async function invoiceRow(page: Page, id: string) {
  return (await api(page, "GET", `/api/resources/invoices/${id}`)).data;
}

/** The invoice's one payment, as the API returns it. */
export async function onlyPayment(page: Page, invoiceSourceId: string) {
  const { data } = await api(page, "GET", "/api/resources/payments");
  const rows = (data as Array<Record<string, any>>).filter(
    (p) => p.invoiceSourceId === invoiceSourceId,
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/**
 * Stripe switched on (Settings → Payments). Its keys are built into the test server, so the toggle
 * is all that's left; other specs don't take online payments, so leaving it on changes nothing.
 */
export async function enableStripe(page: Page) {
  await api(page, "PUT", "/api/settings/payments", { stripe: true });
}

/** A signed-out browser for the client. */
export async function clientBrowser(browser: Browser) {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  return { context, page: await context.newPage() };
}

/**
 * The client, signed out, opens the invoice's share link and starts paying the whole of it, up to
 * Stripe's hosted Checkout (the mock's page). Returns the client's page, on that Checkout page.
 */
export async function openCheckout(
  page: Page,
  browser: Browser,
  invoiceSourceId: string,
  total: string,
) {
  const { url } = await api(page, "GET", `/api/invoices/${invoiceSourceId}/share-link`);
  const client = await clientBrowser(browser);
  await client.page.goto(url);
  await client.page.getByRole("button", { name: `Pay ${total}` }).click();
  await expect(client.page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
  await expect(client.page.getByRole("main")).toContainText(total.replaceAll("$", "USD "));
  return { ...client, shareUrl: url as string };
}

/** The client pays the whole invoice on its share link through Stripe Checkout. */
export async function payOnline(
  page: Page,
  browser: Browser,
  invoiceSourceId: string,
  total: string,
) {
  const client = await openCheckout(page, browser, invoiceSourceId, total);
  await client.page.getByRole("button", { name: "Pay", exact: true }).click();
  await expect(client.page).toHaveURL(/\/view\/invoice\/.+checkout=success/);
  await expect(client.page.getByRole("main")).toContainText(/payment received|paid/i);
  await client.context.close();
}

/** Signs the client in to the client portal with the emailed one-time link (helpers.ts). */
export { signInToPortal } from "./helpers";

/**
 * Serves a stand-in for Stripe.js (https://js.stripe.com/v3/) to the page: its card field is a
 * placeholder, and confirmPayment confirms the PaymentIntent in the mock Stripe, as a card typed into
 * Stripe's real field would be. Only the parts Charge Card uses (charge-card-modal.tsx).
 */
export async function fakeStripeJs(page: Page) {
  const script = `
    window.Stripe = function () {
      return {
        elements: function () {
          return {
            create: function () {
              var handlers = {};
              return {
                on: function (event, handler) { handlers[event] = handler; },
                mount: function (el) {
                  el.textContent = "Test card field (mock Stripe)";
                  setTimeout(function () { if (handlers.ready) handlers.ready({}); }, 0);
                },
                destroy: function () {},
              };
            },
            update: function () {},
            submit: function () { return Promise.resolve({}); },
          };
        },
        confirmPayment: function (options) {
          var id = String(options.clientSecret).split("_secret_")[0];
          return fetch(${JSON.stringify(MOCK_STRIPE)} + "/__mock/payment_intents/" + id + "/succeed", {
            method: "POST",
          })
            .then(function (r) { return r.json(); })
            .then(function (j) { return { paymentIntent: { id: id, status: j.payment_intent.status } }; });
        },
      };
    };`;
  await page.route(/^https:\/\/js\.stripe\.com\/v3\//, (route) =>
    route.fulfill({ contentType: "application/javascript", body: script }),
  );
}
