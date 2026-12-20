import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { isInvoicePayable } from "../ops/public-shared";
import { createTypedResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { getSavedCard, storeSavedCard } from "./saved-cards";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

type Call = { method: string; path: string; params: URLSearchParams; key: string | null };

/** Stripe for Charge card: customers, PaymentIntents (made here, confirmed in the browser), reads. */
function fakeStripe(
  opts: {
    /** How an off-session charge of a saved method answers. */
    offSession?: "succeeded" | "processing" | "sca" | "decline";
    /** A Checkout Session the client opened for the invoice (read and expired). */
    session?: { status: string; payment_status?: string };
  } = {},
) {
  const calls: Call[] = [];
  const intents = new Map<string, Record<string, any>>();
  const byKey = new Map<string, string>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      calls.push({ method, path: u.pathname, params, key: headers.get("Idempotency-Key") });
      if (method === "POST" && u.pathname === "/v1/customers")
        return Response.json({ id: "cus_new" });
      if (method === "POST" && u.pathname === "/v1/payment_intents") {
        const key = headers.get("Idempotency-Key");
        // Stripe's idempotency: the same key gets the first answer back.
        const known = key ? byKey.get(key) : undefined;
        if (known && params.get("off_session") === "true") return Response.json(intents.get(known));
        const id = `pi_vt${intents.size + 1}`;
        if (key) byKey.set(key, id);
        const metadata: Record<string, string> = {};
        for (const [k, v] of params) {
          const m = /^metadata\[(.+)\]$/.exec(k);
          if (m) metadata[m[1]] = v;
        }
        intents.set(id, {
          id,
          object: "payment_intent",
          amount: Number(params.get("amount")),
          currency: params.get("currency"),
          customer: params.get("customer"),
          status: "requires_payment_method",
          metadata,
        });
        if (params.get("off_session") === "true") {
          const mode = opts.offSession ?? "succeeded";
          const pi = intents.get(id)!;
          if (mode === "sca" || mode === "decline") {
            const error =
              mode === "sca"
                ? {
                    code: "authentication_required",
                    message: "This payment requires authentication.",
                    payment_intent: { id },
                  }
                : {
                    code: "card_declined",
                    decline_code: "insufficient_funds",
                    message: "Your card has insufficient funds.",
                    payment_intent: { id },
                  };
            return Response.json({ error }, { status: 402 });
          }
          pi.status = mode;
          return Response.json(pi);
        }
        return Response.json({ ...intents.get(id), client_secret: `${id}_secret_x` });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/checkout/sessions/")) {
        const sess = opts.session ?? { status: "expired" };
        return Response.json({
          id: u.pathname.split("/").pop(),
          status: sess.status,
          url: "https://checkout.stripe.com/c/x",
          amount_total: 10000,
          currency: "usd",
          payment_status: sess.payment_status ?? "unpaid",
          payment_intent: null,
        });
      }
      if (method === "POST" && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(u.pathname)) {
        if (opts.session) opts.session.status = "expired";
        return Response.json({ id: u.pathname.split("/")[4], status: "expired" });
      }
      const detach = /^\/v1\/payment_methods\/([^/]+)\/detach$/.exec(u.pathname);
      if (method === "POST" && detach) return Response.json({ id: detach[1], customer: null });
      const get = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && get) {
        const pi = intents.get(get[1]);
        if (!pi) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json({
          ...pi,
          amount_received: pi.status === "succeeded" ? pi.amount : 0,
          payment_method: {
            id: "pm_vt",
            type: "card",
            card: { brand: "mastercard", last4: "4444", exp_month: 9, exp_year: 2031 },
          },
          latest_charge: { id: "ch_vt", payment_method_details: { type: "card", card: {} } },
        });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    calls,
    intents,
    /** What Stripe.js does in the browser when staff press Charge. */
    confirmInBrowser: (id: string) => {
      intents.get(id)!.status = "succeeded";
    },
    posts: (path: string) => calls.filter((c) => c.method === "POST" && c.path === path),
  };
}

async function setup(
  opts: { publishableKey?: boolean; envPublishableKey?: string; secretKey?: string } = {},
) {
  const t = createTestApp({
    stripeSecretKey: opts.secretKey ?? "sk_test_x",
    stripeWebhookSecret: WEBHOOK_SECRET,
    stripePublishableKey: opts.envPublishableKey ?? null,
  });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", {
    stripe: true,
    ...(opts.publishableKey === false ? {} : { stripePublishableKey: "pk_test_abc123" }),
  });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const inv = String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2027-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
      }) as Record<string, unknown>
    ).sourceId,
  );
  const payments = () =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === inv && p.visibilityState !== 1);
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const path = `/api/invoices/${inv}/charge`;
  return { t, client, inv, payments, webhook, path };
}

describe("STRIPE_PUBLISHABLE_KEY", () => {
  it("is used over the key saved in Settings", async () => {
    const s = await setup({ envPublishableKey: "pk_test_fromenv1" });
    const info = await s.t.request("GET", s.path);
    expect(info.json.data).toMatchObject({ available: true, publishableKey: "pk_test_fromenv1" });
  });

  it("turns Charge card on with no key saved in Settings", async () => {
    const s = await setup({ publishableKey: false, envPublishableKey: "pk_test_fromenv1" });
    const info = await s.t.request("GET", s.path);
    expect(info.json.data).toMatchObject({ available: true, publishableKey: "pk_test_fromenv1" });
  });

  it("falls back to the saved key when unset", async () => {
    const s = await setup();
    const info = await s.t.request("GET", s.path);
    expect(info.json.data.publishableKey).toBe("pk_test_abc123");
  });

  it("is shown in Settings → Payments, with a warning when its mode differs from the secret key's", async () => {
    const same = await setup({ envPublishableKey: "pk_test_fromenv1" });
    const ok = (await same.t.request("GET", "/api/settings")).json.payments;
    expect(ok).toMatchObject({
      stripePublishableKey: "pk_test_abc123",
      stripePublishableKeyFromEnv: "pk_test_fromenv1",
      stripeKeyModeMismatch: false,
    });

    const mixed = await setup({ envPublishableKey: "pk_live_fromenv1" });
    const warn = (await mixed.t.request("GET", "/api/settings")).json.payments;
    expect(warn.stripeKeyModeMismatch).toBe(true);

    const savedOnly = await setup({ secretKey: "sk_live_x" });
    const saved = (await savedOnly.t.request("GET", "/api/settings")).json.payments;
    expect(saved).toMatchObject({ stripePublishableKeyFromEnv: null, stripeKeyModeMismatch: true });
  });
});

describe("Charge card (virtual terminal)", () => {
  it("makes a card PaymentIntent for the browser to confirm, then records the payment once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const info = await s.t.request("GET", s.path);
    expect(info.json.data).toMatchObject({
      available: true,
      publishableKey: "pk_test_abc123",
      outstanding: "100.00",
      currencyCode: "USD",
    });

    const started = await s.t.request("POST", s.path, {
      amount: "60.00",
      requestId: "req-abcdefgh",
    });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    expect(started.json.data).toMatchObject({
      paymentIntentId: "pi_vt1",
      clientSecret: "pi_vt1_secret_x",
      publishableKey: "pk_test_abc123",
    });
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("amount")).toBe("6000");
    expect(create.params.get("payment_method_types[]")).toBe("card");
    expect(create.params.get("setup_future_usage")).toBeNull();
    expect(create.params.get("metadata[freshbos_kind]")).toBe("virtual_terminal");
    // No card details ever pass through Freshbos.
    for (const c of stripe.calls) expect([...c.params.keys()].join()).not.toMatch(/card\[|number/);
    expect(create.key).toBe(`freshbos-vt-${s.inv}-req-abcdefgh-6000-0`);
    // The same form submitted again gets the same PaymentIntent (the idempotency key).
    await s.t.request("POST", s.path, { amount: "60.00", requestId: "req-abcdefgh" });
    expect(stripe.posts("/v1/payment_intents")[1].key).toBe(create.key);

    // Not confirmed yet: nothing is recorded.
    const early = await s.t.request("POST", `${s.path}/confirm`, { paymentIntentId: "pi_vt1" });
    expect(early.json, JSON.stringify(early.json)).toMatchObject({ recorded: false });
    expect(s.payments()).toHaveLength(0);

    stripe.confirmInBrowser("pi_vt1");
    const confirmed = await s.t.request("POST", `${s.path}/confirm`, { paymentIntentId: "pi_vt1" });
    expect(confirmed.json).toMatchObject({ status: "succeeded", recorded: true });
    expect(s.payments()).toEqual([
      expect.objectContaining({ amount: "60.00", type: "Credit Card", gateway: "Stripe" }),
    ]);

    // Stripe's webhook for the same charge records nothing new.
    const hook = await s.webhook({
      id: "evt_vt1",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get("pi_vt1"), amount_received: 6000 } },
    });
    expect(hook.status).toBe(200);
    expect(s.payments()).toHaveLength(1);
  });

  it("saves the card for AutoPay when asked, on a new Stripe customer", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const started = await s.t.request("POST", s.path, {
      saveCard: true,
      requestId: "req-savecard",
    });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    const [customer] = stripe.posts("/v1/customers");
    expect(customer.key).toBe(`freshbos-customer-${s.client.sourceId}`);
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("customer")).toBe("cus_new");
    expect(create.params.get("setup_future_usage")).toBe("off_session");
    expect(create.params.get("amount")).toBe("10000");

    stripe.confirmInBrowser("pi_vt1");
    // Recorded from the webhook this time.
    const hook = await s.webhook({
      id: "evt_vt2",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get("pi_vt1"), amount_received: 10000 } },
    });
    expect(hook.status).toBe(200);
    expect(s.payments()).toHaveLength(1);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toMatchObject({
      customerId: "cus_new",
      paymentMethodId: "pm_vt",
      methodType: "card",
      last4: "4444",
    });
  });

  it("replaces the client's saved card and detaches the old one in Stripe, like the client's own update", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, s.client.sourceId, {
      customerId: "cus_saved",
      paymentMethodId: "pm_old",
      methodType: "card",
      brand: "visa",
      last4: "0341",
      expMonth: 12,
      expYear: 2099,
    });
    const started = await s.t.request("POST", s.path, {
      saveCard: true,
      requestId: "req-replace",
    });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    stripe.confirmInBrowser(started.json.data.paymentIntentId);
    const confirmed = await s.t.request("POST", `${s.path}/confirm`, {
      paymentIntentId: started.json.data.paymentIntentId,
    });
    expect(confirmed.json).toMatchObject({ recorded: true });
    expect(getSavedCard(s.t.db, s.client.sourceId)).toMatchObject({
      paymentMethodId: "pm_vt",
      last4: "4444",
    });
    // The old card no longer sits on the Stripe customer.
    expect(stripe.posts("/v1/payment_methods/pm_old/detach")).toHaveLength(1);
    const saved = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "clients.card_saved");
    expect(saved.at(-1)?.payloadJson).toMatchObject({ replaced: "Visa ending 0341" });

    // The webhook for the same payment detaches nothing more.
    await s.webhook({
      id: "evt_vt_replace",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get(started.json.data.paymentIntentId) } },
    });
    expect(stripe.calls.filter((c) => c.path.endsWith("/detach"))).toHaveLength(1);
  });

  it("refuses more than is due, and needs the publishable key", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.t.request("POST", s.path, { amount: "150.00", requestId: "req-toomuch" });
    expect(res.status).toBe(400);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);

    const s2 = await setup({ publishableKey: false });
    const info = await s2.t.request("GET", s2.path);
    expect(info.json.data).toMatchObject({ available: false });
    expect(info.json.data.reason).toContain("publishable key");
    expect((await s2.t.request("POST", s2.path, { requestId: "req-nokey12" })).status).toBe(409);
  });

  it("is for owners and admins only", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invited = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Manager",
      email: "manager@example.com",
      role: "manager",
    });
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    await s.t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect((await s.t.request("POST", s.path, { requestId: "req-manager1" })).status).toBe(403);
    expect((await s.t.request("GET", s.path)).status).toBe(403);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);
  });
});

describe("Charge card with the client's saved method", () => {
  const visa = {
    customerId: "cus_saved",
    paymentMethodId: "pm_saved",
    methodType: "card" as const,
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: 2099,
  };
  const bank = {
    customerId: "cus_saved",
    paymentMethodId: "pm_bank",
    methodType: "us_bank_account" as const,
    brand: null,
    last4: "6789",
    expMonth: null,
    expYear: null,
    bankName: "Acme Bank",
    mandateId: "mandate_1",
  };
  const invoiceRow = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.db
      .select()
      .from(schema.invoices)
      .all()
      .find((i) => i.sourceId === s.inv)!;

  it("shows the saved method as a choice, and works without the publishable key", async () => {
    const s = await setup({ publishableKey: false });
    fakeStripe();
    const none = (await s.t.request("GET", s.path)).json.data;
    expect(none).toMatchObject({ available: false, savedMethod: null });

    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const info = (await s.t.request("GET", s.path)).json.data;
    expect(info).toMatchObject({
      available: true,
      canEnterCard: false,
      savedMethod: {
        kind: "card",
        brand: "visa",
        last4: "4242",
        expMonth: 12,
        expYear: 2099,
        label: "Visa ending 4242",
        expired: false,
      },
    });
  });

  it("charges the saved card off-session and records the payment once", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const stripe = fakeStripe();
    const res = await s.t.request("POST", s.path, {
      amount: "40.00",
      useSavedMethod: true,
      requestId: "req-saved001",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toMatchObject({
      status: "succeeded",
      recorded: true,
      card: "Visa ending 4242",
      amount: "40.00",
    });
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("off_session")).toBe("true");
    expect(create.params.get("confirm")).toBe("true");
    expect(create.params.get("customer")).toBe("cus_saved");
    expect(create.params.get("payment_method")).toBe("pm_saved");
    expect(create.params.get("amount")).toBe("4000");
    expect(create.params.get("metadata[freshbos_kind]")).toBe("virtual_terminal");
    expect(create.params.get("metadata[saved_method]")).toBe("1");
    expect(create.key).toBe(`freshbos-vt-saved-${s.inv}-req-saved001-4000`);
    expect(s.payments()).toEqual([
      expect.objectContaining({ amount: "40.00", type: "Credit Card", gateway: "Stripe" }),
    ]);
    expect(String(s.payments()[0].note)).toMatch(/^Saved card charged by /);
    // Nothing pending: the client can pay the rest by link.
    expect(isInvoicePayable(invoiceRow(s))).toBe(true);

    // The same form sent again (a double click) is the same charge: Stripe's idempotency key.
    const again = await s.t.request("POST", s.path, {
      amount: "40.00",
      useSavedMethod: true,
      requestId: "req-saved001",
    });
    expect(again.status).toBe(200);
    expect(stripe.posts("/v1/payment_intents")[1].key).toBe(create.key);
    expect(new Set(stripe.posts("/v1/payment_intents").map((c) => c.key)).size).toBe(1);
    // The webhook for it records nothing new.
    await s.webhook({
      id: "evt_saved1",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get("pi_vt1"), amount_received: 4000 } },
    });
    expect(s.payments()).toHaveLength(1);
  });

  it("debits a saved bank account under its mandate: processing until the webhook", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, bank);
    const stripe = fakeStripe({ offSession: "processing" });
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-bank0001",
    });
    expect(res.json.data).toMatchObject({
      status: "processing",
      card: "Bank account ending 6789 (Acme Bank)",
    });
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("payment_method_types[]")).toBe("us_bank_account");
    expect(create.params.get("mandate")).toBe("mandate_1");
    expect(s.payments()).toHaveLength(0);
    // While it clears: no pay link for the client, and no second charge.
    expect(isInvoicePayable(invoiceRow(s))).toBe(false);
    expect((await s.t.request("GET", s.path)).json.data.pendingCharge).toEqual({
      card: "Bank account ending 6789 (Acme Bank)",
      method: "bank",
    });
    const second = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-bank0002",
    });
    expect(second.status).toBe(409);
    const typed = await s.t.request("POST", s.path, { requestId: "req-typed001" });
    expect(typed.status).toBe(409);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(1);

    stripe.intents.get("pi_vt1")!.status = "succeeded";
    const hook = await s.webhook({
      id: "evt_bank1",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get("pi_vt1"), amount_received: 10000 } },
    });
    expect(hook.status).toBe(200);
    expect(s.payments()).toEqual([expect.objectContaining({ amount: "100.00", type: "ACH" })]);
    expect((await s.t.request("GET", s.path)).json.data.pendingCharge).toBeNull();
  });

  it("reports a bank debit that fails later, and lets the invoice be paid again", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, bank);
    const stripe = fakeStripe({ offSession: "processing" });
    await s.t.request("POST", s.path, { useSavedMethod: true, requestId: "req-bank0003" });
    const failed = {
      ...stripe.intents.get("pi_vt1"),
      status: "requires_payment_method",
      last_payment_error: { message: "The account has insufficient funds." },
    };
    await s.webhook({
      id: "evt_bankfail",
      type: "payment_intent.payment_failed",
      data: { object: failed },
    });
    expect(s.payments()).toHaveLength(0);
    expect(isInvoicePayable(invoiceRow(s))).toBe(true);
    const info = (await s.t.request("GET", s.path)).json.data;
    expect(info.pendingCharge).toBeNull();
    expect(info.lastFailure).toMatchObject({
      card: "Bank account ending 6789 (Acme Bank)",
      message: "The account has insufficient funds.",
    });
  });

  it("emails the owner and the client once when a bank debit fails later", async () => {
    const s = await setup();
    const sends: Array<{ to: string; subject: string; text: string }> = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sends.push({ to: m.to.join(","), subject: m.subject, text: String(m.text ?? "") });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    });
    writeSettingsSection(s.t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    storeSavedCard(s.t.db, s.client.sourceId, bank);
    const stripe = fakeStripe({ offSession: "processing" });
    await s.t.request("POST", s.path, { useSavedMethod: true, requestId: "req-bank0004" });
    const deliver = () => deliverNotificationEmails({ db: s.t.db, sqlite: s.t.sqlite });
    await deliver();
    expect(sends).toHaveLength(0);
    const event = {
      id: "evt_bankfail2",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          ...stripe.intents.get("pi_vt1"),
          status: "requires_payment_method",
          last_payment_error: { message: "The account has insufficient funds." },
        },
      },
    };
    expect((await s.webhook(event)).status).toBe(200);
    // Stripe sends it again, and again under a new event id: nothing more is emailed.
    expect((await s.webhook(event)).status).toBe(200);
    expect((await s.webhook({ ...event, id: "evt_bankfail3" })).status).toBe(200);
    await deliver();
    expect(sends).toHaveLength(2);
    const number = invoiceRow(s).invoiceNumber;
    const owner = sends.find((m) => m.to !== "ap@example.com")!;
    expect(owner.subject).toBe(`Globex has had an unsuccessful payment on invoice ${number}`);
    expect(owner.text).toContain("Bank account ending 6789 (Acme Bank)");
    expect(owner.text).toContain("The account has insufficient funds.");
    expect(owner.text).toContain("$100.00");
    const client = sends.find((m) => m.to === "ap@example.com")!;
    expect(client.subject).toBe("Failed Payment to Acme Inc.");
    expect(client.text).toContain("Reason: The account has insufficient funds.");
    expect(client.text).toContain("Bank account ending 6789");
    expect(client.text).toContain(
      "View and pay the invoice: https://books.example.com/view/invoice/",
    );

    const notes = (await s.t.request("GET", "/api/notifications")).json.data as Array<{
      title: string;
      linkUrl: string;
    }>;
    expect(notes).toContainEqual(
      expect.objectContaining({
        title: `Bank debit didn't go through for invoice ${number}`,
        linkUrl: `/invoices/${s.inv}`,
      }),
    );
  });

  it("doesn't email anyone about a decline staff saw in the modal", async () => {
    const s = await setup();
    const send = vi.fn(async () => ({ messageId: "<m@example.com>" }));
    configureEmailBinding({ send });
    writeSettingsSection(s.t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    fakeStripe({ offSession: "decline" });
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-decl0009",
    });
    expect(res.json.data.status).toBe("declined");
    await deliverNotificationEmails({ db: s.t.db, sqlite: s.t.sqlite });
    expect(send).not.toHaveBeenCalled();
  });

  it("tells staff when the client's bank wants them to confirm (SCA)", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    fakeStripe({ offSession: "sca" });
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-sca00001",
    });
    expect(res.status).toBe(200);
    expect(res.json.data.status).toBe("requires_authentication");
    expect(res.json.data.message).toMatch(/confirm/);
    expect(s.payments()).toHaveLength(0);
    // The client can pay it from the invoice's link.
    expect(isInvoicePayable(invoiceRow(s))).toBe(true);
  });

  it("shows a decline, and refuses an expired card or a client with none", async () => {
    const s = await setup();
    const noCard = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-nocard01",
    });
    expect(noCard.status).toBe(409);

    storeSavedCard(s.t.db, s.client.sourceId, { ...visa, expYear: 2020 });
    const stripe = fakeStripe({ offSession: "decline" });
    const expired = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-expired1",
    });
    expect(expired.status).toBe(409);
    expect(expired.json.error ?? expired.json.message).toMatch(/expired/);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);

    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const declined = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-decline1",
    });
    expect(declined.json.data).toMatchObject({ status: "declined", code: "insufficient_funds" });
    expect(declined.json.data.message).toMatch(/insufficient funds/);
    expect(s.payments()).toHaveLength(0);
    expect(isInvoicePayable(invoiceRow(s))).toBe(true);
    // More than is due is refused before Stripe is asked.
    const tooMuch = await s.t.request("POST", s.path, {
      amount: "500.00",
      useSavedMethod: true,
      requestId: "req-toomuch2",
    });
    expect(tooMuch.status).toBe(400);
  });
});

// #523, #535, #543 for Charge Card: Stripe charges KWD in steps of 0.010 and JPY in whole yen, so
// the PaymentIntent must be for an amount Stripe charges exactly, the payment recorded must match
// what the webhook says was charged (the few fils above the balance as Card Rounding income), and an
// amount that can't be charged exactly is refused before Stripe is asked.
describe("Charge card and the client's own payment page (#344, #342)", () => {
  const visa = {
    customerId: "cus_saved",
    paymentMethodId: "pm_saved",
    methodType: "card" as const,
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: 2099,
  };
  const rememberCheckout = (s: Awaited<ReturnType<typeof setup>>, id: string) => {
    const row = s.t.db
      .select()
      .from(schema.invoices)
      .all()
      .find((i) => i.sourceId === s.inv)!;
    const raw = (row.rawJson ?? {}) as Record<string, unknown>;
    s.t.sqlite
      .prepare("UPDATE invoices SET raw_json = ? WHERE source_id = ?")
      .run(JSON.stringify({ ...raw, stripe_checkout: { id } }), s.inv);
  };

  it("closes a Checkout the client has open before charging the saved card", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    rememberCheckout(s, "cs_open");
    const stripe = fakeStripe({ session: { status: "open" } });
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-open001",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts("/v1/checkout/sessions/cs_open/expire")).toHaveLength(1);
    const expireAt = stripe.calls.findIndex((c) => c.path.endsWith("/expire"));
    const chargeAt = stripe.calls.findIndex((c) => c.path === "/v1/payment_intents");
    expect(expireAt).toBeLessThan(chargeAt);
    expect(s.payments()).toHaveLength(1);
  });

  it("closes it before a typed card's PaymentIntent too", async () => {
    const s = await setup();
    rememberCheckout(s, "cs_open2");
    const stripe = fakeStripe({ session: { status: "open" } });
    const res = await s.t.request("POST", s.path, { requestId: "req-open002" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts("/v1/checkout/sessions/cs_open2/expire")).toHaveLength(1);
  });

  it("refuses the charge when the client already paid in Checkout", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    rememberCheckout(s, "cs_paid");
    const stripe = fakeStripe({ session: { status: "complete", payment_status: "paid" } });
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-paid001",
    });
    expect(res.status).toBe(409);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);
  });

  it("charges an archived invoice (still owed), never a deleted one", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    fakeStripe();
    s.t.sqlite.prepare("UPDATE invoices SET visibility_state = 2 WHERE source_id = ?").run(s.inv);
    expect((await s.t.request("GET", s.path)).json.data).toMatchObject({ available: true });
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-arch001",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.payments()).toHaveLength(1);

    const d = await setup();
    fakeStripe();
    d.t.sqlite.prepare("UPDATE invoices SET visibility_state = 1 WHERE source_id = ?").run(d.inv);
    expect((await d.t.request("GET", d.path)).status).toBe(404);
  });
});

describe("Charge Card in currencies Stripe charges in steps", () => {
  const visa = {
    customerId: "cus_saved",
    paymentMethodId: "pm_saved",
    methodType: "card" as const,
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: 2099,
  };

  async function stepSetup(currencyCode: string, amount: string) {
    const s = await setup();
    const sourceId = `inv-${currencyCode.toLowerCase()}`;
    s.t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: `${currencyCode}-1`,
        clientSourceId: s.client.sourceId,
        organization: "Globex",
        status: "sent",
        currencyCode,
        createDate: "2027-01-01",
        amount,
        outstanding: amount,
        paidAmount: "0",
        rawJson: {},
      })
      .run();
    const invoice = () =>
      s.t.db
        .select()
        .from(schema.invoices)
        .all()
        .find((i) => i.sourceId === sourceId)!;
    const paymentsOf = () =>
      s.t.db
        .select()
        .from(schema.payments)
        .all()
        .filter((p) => p.invoiceSourceId === sourceId && p.visibilityState !== 1)
        .map((p) => p.amount);
    const income = () =>
      s.t.db
        .select()
        .from(schema.otherIncomes)
        .all()
        .map((o) => [o.categoryName, o.amount]);
    const credits = () => s.t.db.select().from(schema.creditNotes).all();
    return {
      ...s,
      sourceId,
      path: `/api/invoices/${sourceId}/charge`,
      invoice,
      paymentsOf,
      income,
      credits,
    };
  }

  /** Stripe's signed `payment_intent.succeeded`: received what the PaymentIntent was for. */
  const succeeded = (
    s: Awaited<ReturnType<typeof stepSetup>>,
    stripe: ReturnType<typeof fakeStripe>,
    id: string,
  ) => {
    const pi = stripe.intents.get(id)!;
    return s.webhook({
      id: `evt_${id}`,
      type: "payment_intent.succeeded",
      data: { object: { ...pi, status: "succeeded", amount_received: pi.amount } },
    });
  };

  it("charges a full KWD 24.696 balance 24.700 and records 24.696 plus 0.004 Card Rounding", async () => {
    const s = await stepSetup("KWD", "24.696");
    const stripe = fakeStripe();
    const info = (await s.t.request("GET", s.path)).json.data;
    expect(info).toMatchObject({ outstanding: "24.696", currencyCode: "KWD" });

    const started = await s.t.request("POST", s.path, { requestId: "req-kwdfull1" });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    // What Stripe is asked for, and what the modal says it charged, is the rounded-up amount.
    expect(started.json.data.amount).toBe("24.700");
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("amount")).toBe("24700");
    expect(create.params.get("currency")).toBe("kwd");

    stripe.confirmInBrowser("pi_vt1");
    const hook = await succeeded(s, stripe, "pi_vt1");
    expect(hook.status, JSON.stringify(hook.json)).toBe(200);
    expect(s.paymentsOf()).toEqual(["24.696"]);
    expect(s.income()).toEqual([["Card Rounding", "0.004"]]);
    expect(s.credits()).toHaveLength(0);
    expect(s.invoice()).toMatchObject({ outstanding: "0.000", status: "paid" });

    // The browser's confirm call afterwards records nothing new.
    const confirmed = await s.t.request("POST", `${s.path}/confirm`, { paymentIntentId: "pi_vt1" });
    expect(confirmed.json).toMatchObject({ recorded: false });
    expect(s.paymentsOf()).toHaveLength(1);
    expect(s.income()).toHaveLength(1);
  });

  it("charges a saved card 24.700 for a KWD 24.696 balance and records it the same way", async () => {
    const s = await stepSetup("KWD", "24.696");
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const stripe = fakeStripe();
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-kwdsave1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toMatchObject({ status: "succeeded", recorded: true, amount: "24.700" });
    expect(stripe.posts("/v1/payment_intents")[0].params.get("amount")).toBe("24700");
    expect(s.paymentsOf()).toEqual(["24.696"]);
    expect(s.income()).toEqual([["Card Rounding", "0.004"]]);
    expect(s.credits()).toHaveLength(0);

    // Stripe's webhook for the same charge records nothing new.
    const hook = await succeeded(s, stripe, "pi_vt1");
    expect(hook.status).toBe(200);
    expect(s.paymentsOf()).toHaveLength(1);
    expect(s.income()).toHaveLength(1);
  });

  it("refuses a partial KWD amount between steps, and charges one in steps exactly", async () => {
    const s = await stepSetup("KWD", "24.696");
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const stripe = fakeStripe();
    for (const useSavedMethod of [false, true]) {
      const res = await s.t.request("POST", s.path, {
        amount: "10.005",
        useSavedMethod,
        requestId: `req-kwdpart${useSavedMethod ? 1 : 0}`,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(400);
      expect(res.json.details?.code ?? res.json.code).toBe("invalid_amount");
      expect(JSON.stringify(res.json)).toMatch(/steps of 0\.010/);
    }
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);

    const ok = await s.t.request("POST", s.path, {
      amount: "10.010",
      requestId: "req-kwdpart2",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(stripe.posts("/v1/payment_intents")[0].params.get("amount")).toBe("10010");
    stripe.confirmInBrowser("pi_vt1");
    expect((await succeeded(s, stripe, "pi_vt1")).status).toBe(200);
    expect(s.paymentsOf()).toEqual(["10.010"]);
    expect(s.income()).toEqual([]);
    expect(s.invoice().outstanding).toBe("14.686");
  });

  it("tells staff to record a KWD 0.005 balance as a payment (#545)", async () => {
    const s = await stepSetup("KWD", "0.005");
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const stripe = fakeStripe();
    const res = await s.t.request("POST", s.path, {
      useSavedMethod: true,
      requestId: "req-kwdtiny",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(409);
    expect(res.json.details?.code ?? res.json.code).toBe("below_card_minimum");
    expect(JSON.stringify(res.json)).toMatch(/Record it as a payment to settle the invoice/);
    expect(JSON.stringify(res.json)).not.toMatch(/contact the business/);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);
  });

  it("refuses a JPY 8,765.50 balance (a fraction of a yen) without asking Stripe", async () => {
    const s = await stepSetup("JPY", "8765.50");
    storeSavedCard(s.t.db, s.client.sourceId, visa);
    const stripe = fakeStripe();
    for (const useSavedMethod of [false, true]) {
      const res = await s.t.request("POST", s.path, {
        useSavedMethod,
        requestId: `req-jpyfull${useSavedMethod ? 1 : 0}`,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(409);
      expect(res.json.details?.code ?? res.json.code).toBe("below_card_minimum");
      expect(JSON.stringify(res.json)).toMatch(/fraction of a unit/);
      // Staff get the next step, not the client's "contact the business" (#545).
      expect(JSON.stringify(res.json)).toMatch(
        /Charge the whole 8765 JPY first, then record the 0\.50 JPY left as a payment/,
      );
      expect(JSON.stringify(res.json)).not.toMatch(/contact the business/);
    }
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);
    expect(s.paymentsOf()).toEqual([]);
    expect(isInvoicePayable(s.invoice())).toBe(true);

    // A whole-yen part of it can be charged, and is recorded as charged.
    const part = await s.t.request("POST", s.path, {
      amount: "8000",
      useSavedMethod: true,
      requestId: "req-jpypart1",
    });
    expect(part.status, JSON.stringify(part.json)).toBe(200);
    expect(stripe.posts("/v1/payment_intents")[0].params.get("amount")).toBe("8000");
    expect(s.paymentsOf()).toEqual(["8000.00"]);
    expect(s.income()).toEqual([]);
    expect(s.credits()).toHaveLength(0);
  });

  it("records a charge whose invoice was deleted before Stripe's webhook as the client's credit", async () => {
    const s = await stepSetup("KWD", "24.696");
    const stripe = fakeStripe();
    expect(
      (await s.t.request("POST", s.path, { amount: "10.010", requestId: "req-kwddel01" })).status,
    ).toBe(200);
    stripe.confirmInBrowser("pi_vt1");
    expect((await s.t.request("DELETE", `/api/resources/invoices/${s.sourceId}`)).status).toBe(200);
    const hook = await succeeded(s, stripe, "pi_vt1");
    expect(hook.status, JSON.stringify(hook.json)).toBe(200);
    expect(s.paymentsOf()).toEqual([]);
    const credits = s.credits();
    expect(credits).toHaveLength(1);
    expect(credits[0]).toMatchObject({ currencyCode: "KWD" });
    // A retried webhook adds nothing.
    expect((await succeeded(s, stripe, "pi_vt1")).status).toBe(200);
    expect(s.credits()).toHaveLength(1);
  });
});
