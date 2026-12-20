/**
 * Saving a client's card or bank account without charging it: the client account's "Add a payment
 * method", the owner's "Request card details" email, the setup webhooks, the missed-webhook path,
 * and AutoPay charging the saved method off-session afterwards. Stripe is faked at `fetch`.
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, resetDurableRateLimit, SESSION_COOKIE_NAME } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { cardSetupPendingAt, runCardSetupReconcileStep } from "./card-setup";
import { autoBillInvoice, getSavedCard, storeSavedCard } from "./saved-cards";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

let ipCounter = 0;
const nextIp = () => `10.61.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
const WEBHOOK_SECRET = "whsec_setup";
const STRIPE = { secretKey: "sk_test_setup", webhookSecret: WEBHOOK_SECRET };

type FakeIntent = {
  id: string;
  status: string;
  customer: string;
  payment_method: Record<string, unknown> | null;
  mandate: string | null;
  metadata: Record<string, string>;
};

/** Stripe's Customers, setup-mode Checkout Sessions, SetupIntents and off-session PaymentIntents. */
function fakeStripe() {
  const sessions = new Map<
    string,
    { params: URLSearchParams; status: string; setupIntent: string | null; expires_at: number }
  >();
  const intents = new Map<string, FakeIntent>();
  const calls: Array<{ method: string; path: string; params: URLSearchParams; headers: Headers }> =
    [];
  const detached: string[] = [];
  let down = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const path = u.pathname;
      const method = init?.method ?? "GET";
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      calls.push({ method, path, params, headers: new Headers(init?.headers) });
      if (down) throw new TypeError("fetch failed");
      if (method === "POST" && path === "/v1/customers")
        return Response.json({ id: `cus_${calls.filter((c) => c.path === path).length}` });
      if (method === "POST" && path === "/v1/checkout/sessions") {
        const id = `cs_setup_${sessions.size + 1}`;
        sessions.set(id, {
          params,
          status: "open",
          setupIntent: null,
          expires_at: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
        });
        return Response.json({
          id,
          url: `https://checkout.stripe.com/c/${id}`,
          expires_at: sessions.get(id)!.expires_at,
        });
      }
      const detach = path.match(/^\/v1\/payment_methods\/([^/]+)\/detach$/);
      if (detach) {
        detached.push(detach[1]);
        return Response.json({ id: detach[1] });
      }
      if (method === "POST" && path === "/v1/payment_intents") {
        const type = params.get("payment_method_types[]");
        return Response.json({
          id: `pi_${calls.length}`,
          status: type === "card" ? "succeeded" : "processing",
        });
      }
      const si = path.match(/^\/v1\/setup_intents\/([^/]+)$/);
      if (si) {
        const intent = intents.get(si[1]);
        if (!intent) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json({ object: "setup_intent", ...intent });
      }
      const cs = path.match(/^\/v1\/checkout\/sessions\/([^/]+)$/);
      const s = cs ? sessions.get(cs[1]) : undefined;
      if (cs && s) {
        const metadata: Record<string, string> = {};
        for (const [k, v] of s.params) {
          const m = k.match(/^metadata\[(.+)\]$/);
          if (m) metadata[m[1]] = v;
        }
        return Response.json({
          id: cs[1],
          object: "checkout.session",
          mode: "setup",
          url: s.status === "open" ? `https://checkout.stripe.com/c/${cs[1]}` : null,
          status: s.status,
          expires_at: s.expires_at,
          metadata,
          setup_intent: s.setupIntent
            ? { object: "setup_intent", ...intents.get(s.setupIntent) }
            : null,
        });
      }
      return Response.json({ error: { message: "Not found" } }, { status: 404 });
    }),
  );

  /** The client finishes Checkout: a SetupIntent with this payment method. */
  const complete = (
    sessionId: string,
    pm: Record<string, unknown>,
    opts: { status?: string; mandate?: string | null; intentId?: string } = {},
  ) => {
    const s = sessions.get(sessionId)!;
    const id = opts.intentId ?? `seti_${sessionId}`;
    const metadata: Record<string, string> = {};
    for (const [k, v] of s.params) {
      const m = k.match(/^setup_intent_data\[metadata\]\[(.+)\]$/);
      if (m) metadata[m[1]] = v;
    }
    intents.set(id, {
      id,
      status: opts.status ?? "succeeded",
      customer: String(s.params.get("customer")),
      payment_method: pm,
      mandate: opts.mandate ?? null,
      metadata,
    });
    s.status = "complete";
    s.setupIntent = id;
    return id;
  };
  return {
    sessions,
    intents,
    calls,
    detached,
    complete,
    setDown: (v: boolean) => {
      down = v;
    },
  };
}

const VISA = {
  id: "pm_visa",
  type: "card",
  card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2031 },
};
const ACH = {
  id: "pm_ach",
  type: "us_bank_account",
  us_bank_account: { bank_name: "Example Bank", last4: "6789" },
};

async function setup(opts: { stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe === false
      ? {}
      : { stripeSecretKey: STRIPE.secretKey, stripeWebhookSecret: WEBHOOK_SECRET },
  );
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  if (opts.stripe !== false) writeSettingsSection(t.db, "payments", { stripe: true });
  const staffCookie = t.getCookie();
  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  addClient("c-acme", {
    organization: "Acme Inc.",
    email: "ap@acme.example.com",
    firstName: "Ada",
  });
  addClient("c-globex", { organization: "Globex", email: "billing@globex.example.com" });
  t.db
    .insert(schema.clientPortalMembers)
    .values({
      sourceId: "pm-1",
      clientSourceId: "c-acme",
      email: "helper@acme.example.com",
      createdAt: new Date().toISOString(),
    })
    .run();
  const portalCookie = (clientSourceId: string, email: string) =>
    `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(t.sqlite, clientSourceId, email).token)}`;
  const acme = portalCookie("c-acme", "ap@acme.example.com");
  const helper = portalCookie("c-acme", "helper@acme.example.com");
  const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  const webhook = async (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
    const res = await t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
      body: raw,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  const roleCookie = (role: string) => {
    const member = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
    return t.sessionCookie(member.userSourceId);
  };
  const events = () => t.db.select().from(schema.appEvents).all();
  const deps = { db: t.db, sqlite: t.sqlite, recordEvent: () => undefined, stripe: STRIPE };
  return { t, staffCookie, acme, helper, call, webhook, roleCookie, events, deps };
}

const sessionCompleted = (sessionId: string, intentId: string, eventId = `evt_${sessionId}`) => ({
  id: eventId,
  type: "checkout.session.completed",
  data: {
    object: {
      id: sessionId,
      object: "checkout.session",
      mode: "setup",
      status: "complete",
      payment_status: "no_payment_required",
      setup_intent: intentId,
      metadata: { freshbos_kind: "card_setup", client_source_id: "c-acme" },
    },
  },
});

const setupSucceeded = (intent: Record<string, any>, eventId = `evt_${intent.id}`) => ({
  id: eventId,
  type: "setup_intent.succeeded",
  // A webhook carries the payment method as an id.
  data: { object: { ...intent, payment_method: intent.payment_method?.id ?? null } },
});

describe("Add a payment method in the client account", () => {
  it("opens a setup-mode Checkout on a new Stripe customer, and nothing is charged", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const before = await s.call("GET", "/api/portal/saved-card", undefined, s.acme);
    expect(before.json).toMatchObject({ data: null, canAdd: true, verifying: false });

    const res = await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.url).toBe("https://checkout.stripe.com/c/cs_setup_1");

    const customer = stripe.calls.find((c) => c.path === "/v1/customers")!;
    expect(customer.params.get("email")).toBe("ap@acme.example.com");
    expect(customer.params.get("metadata[freshbos_client_source_id]")).toBe("c-acme");
    expect(customer.headers.get("Idempotency-Key")).toBe("freshbos-customer-c-acme");
    const p = stripe.sessions.get("cs_setup_1")!.params;
    expect(p.get("mode")).toBe("setup");
    expect(p.get("currency")).toBe("usd");
    expect(p.get("customer")).toBe("cus_1");
    expect(p.get("success_url")).toBe("https://books.example.com/portal?card=saved");
    expect(p.get("cancel_url")).toBe("https://books.example.com/portal?card=cancelled");
    expect(p.get("setup_intent_data[metadata][freshbos_kind]")).toBe("card_setup");
    expect(p.get("setup_intent_data[metadata][client_source_id]")).toBe("c-acme");
    // PAD needs its mandate options and currency in setup mode; Acme is a business.
    expect(p.get("payment_method_options[acss_debit][currency]")).toBe("usd");
    expect(p.get("payment_method_options[acss_debit][mandate_options][transaction_type]")).toBe(
      "business",
    );
    // Setup mode: no amount, no line items, no PaymentIntent.
    expect([...p.keys()].some((k) => k.startsWith("line_items"))).toBe(false);
    expect(stripe.calls.some((c) => c.path === "/v1/payment_intents")).toBe(false);

    // Clicking again while that page is still open goes back to the same page.
    const again = await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    expect(again.json.url).toBe("https://checkout.stripe.com/c/cs_setup_1");
    expect(stripe.sessions.size).toBe(1);
    // Once Stripe has closed it, a new setup reuses the customer.
    stripe.sessions.get("cs_setup_1")!.status = "expired";
    expect((await s.call("POST", "/api/portal/card-setup", {}, s.acme)).json.url).toBe(
      "https://checkout.stripe.com/c/cs_setup_2",
    );
    expect(stripe.calls.filter((c) => c.path === "/v1/customers")).toHaveLength(1);
    expect(stripe.sessions.get("cs_setup_2")!.params.get("customer")).toBe("cus_1");
  });

  it("answers several clicks at once with one Checkout and one Stripe customer", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const results = await Promise.all(
      [1, 2, 3].map(() => s.call("POST", "/api/portal/card-setup", {}, s.acme)),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(results.map((r) => r.json.url))).toEqual(
      new Set(["https://checkout.stripe.com/c/cs_setup_1"]),
    );
    expect(stripe.calls.filter((c) => c.path === "/v1/customers")).toHaveLength(1);
    expect(stripe.sessions.size).toBe(1);
    expect(s.t.db.select().from(schema.stripeCardSetups).all()).toHaveLength(1);
  });

  it("sends the browser's request id to Stripe, so a retried click gets the same page", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.call(
      "POST",
      "/api/portal/card-setup",
      { requestId: "0b7c3c1e-4a2f-4d8e-9a51-2f1f0c6d7e80" },
      s.acme,
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const create = stripe.calls.find(
      (c) => c.method === "POST" && c.path === "/v1/checkout/sessions",
    )!;
    expect(create.headers.get("Idempotency-Key")).toBe(
      "freshbos-card-setup-c-acme-0b7c3c1e-4a2f-4d8e-9a51-2f1f0c6d7e80",
    );
    const bad = await s.call("POST", "/api/portal/card-setup", { requestId: "x y" }, s.acme);
    expect(bad.status).toBe(400);
  });

  it("says Stripe couldn't be reached with a 503 the client sees, not a 502 Cloudflare replaces", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.setDown(true);
    const res = await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({
      code: "payment_unavailable",
      error: "The secure payment page couldn't be opened. Please try again later.",
    });
  });

  it("is for the account holder only, signed in, with Stripe set up", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect((await s.call("POST", "/api/portal/card-setup", {})).status).toBe(401);
    expect((await s.call("POST", "/api/portal/card-setup", {}, s.staffCookie)).status).toBe(401);
    const member = await s.call("POST", "/api/portal/card-setup", {}, s.helper);
    expect(member.status).toBe(403);
    expect(member.json.code).toBe("not_account_holder");
    expect((await s.call("GET", "/api/portal/saved-card", undefined, s.helper)).json.canAdd).toBe(
      false,
    );
    expect(stripe.calls).toHaveLength(0);

    const off = await setup({ stripe: false });
    expect((await off.call("POST", "/api/portal/card-setup", {}, off.acme)).status).toBe(501);
    expect((await off.call("GET", "/api/portal/saved-card", undefined, off.acme)).json.canAdd).toBe(
      false,
    );
  });

  it("records the card from checkout.session.completed once, as the client's AutoPay method", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", VISA);

    const first = await s.webhook(sessionCompleted("cs_setup_1", intentId));
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.setup).toBe("saved");
    expect(getSavedCard(s.t.db, "c-acme")).toMatchObject({
      customerId: "cus_1",
      paymentMethodId: "pm_visa",
      methodType: "card",
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2031,
    });
    // Replayed, and the setup_intent.succeeded for the same setup: nothing new.
    expect((await s.webhook(sessionCompleted("cs_setup_1", intentId))).json.duplicate).toBe(true);
    expect((await s.webhook(setupSucceeded(stripe.intents.get(intentId)!))).json.duplicate).toBe(
      true,
    );
    expect(s.events().filter((e) => e.type === "clients.card_saved")).toHaveLength(1);
    const row = s.t.db.select().from(schema.stripeCardSetups).get()!;
    expect(row).toMatchObject({ status: "saved", setupIntentId: intentId, checkAt: null });

    const mine = await s.call("GET", "/api/portal/saved-card", undefined, s.acme);
    expect(mine.json.data).toMatchObject({ brand: "visa", last4: "4242" });
    // The staff view shows it too.
    s.t.setCookie(s.staffCookie);
    const staff = await s.t.request("GET", "/api/clients/c-acme/saved-card");
    expect(staff.json.data).toMatchObject({ label: "Visa ending 4242", expMonth: 4 });
  });

  it("names the client in the owner's notifications", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", VISA);
    await s.webhook(sessionCompleted("cs_setup_1", intentId));
    s.t.setCookie(s.staffCookie);
    const notes = (await s.t.request("GET", "/api/notifications")).json.data as Array<{
      type: string;
      title: string;
      message: string;
      linkUrl: string;
    }>;
    const started = notes.find((n) => n.type === "clients.card_setup_started");
    expect(started).toMatchObject({
      title: "Acme Inc. started adding a payment method",
      linkUrl: "/clients/c-acme",
    });
    expect(notes.find((n) => n.type === "clients.card_saved")).toMatchObject({
      message: "Acme Inc.: Visa ending 4242",
      linkUrl: "/clients/c-acme",
    });
  });

  it("replaces the method on file and removes the old one from Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", {
      customerId: "cus_old",
      paymentMethodId: "pm_old",
      brand: "mastercard",
      last4: "4444",
      expMonth: 1,
      expYear: 2027,
    });
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    // The customer the saved card is on is used: no new one.
    expect(stripe.calls.some((c) => c.path === "/v1/customers")).toBe(false);
    expect(stripe.sessions.get("cs_setup_1")!.params.get("customer")).toBe("cus_old");
    const intentId = stripe.complete("cs_setup_1", VISA);
    expect((await s.webhook(sessionCompleted("cs_setup_1", intentId))).status).toBe(200);
    expect(getSavedCard(s.t.db, "c-acme")?.paymentMethodId).toBe("pm_visa");
    expect(stripe.detached).toEqual(["pm_old"]);
  });

  it("saves a bank account under its mandate, verified later by micro-deposits", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", ACH, {
      status: "requires_action",
      mandate: "mandate_ach",
    });
    const done = await s.webhook(sessionCompleted("cs_setup_1", intentId));
    expect(done.json.setup).toBe("verifying");
    expect(getSavedCard(s.t.db, "c-acme")).toBeNull();
    expect((await s.call("GET", "/api/portal/saved-card", undefined, s.acme)).json.verifying).toBe(
      true,
    );
    s.t.setCookie(s.staffCookie);
    expect(
      (await s.t.request("GET", "/api/clients/c-acme/saved-card")).json.cardRequest.verifying,
    ).toBe(true);

    // Days later the bank confirms the micro-deposits.
    stripe.intents.get(intentId)!.status = "succeeded";
    const ok = await s.webhook(setupSucceeded(stripe.intents.get(intentId)!));
    expect(ok.json.setup).toBe("saved");
    expect(getSavedCard(s.t.db, "c-acme")).toMatchObject({
      methodType: "us_bank_account",
      last4: "6789",
      bankName: "Example Bank",
      mandateId: "mandate_ach",
    });
    expect((await s.call("GET", "/api/portal/saved-card", undefined, s.acme)).json.verifying).toBe(
      false,
    );
  });

  it("marks a bank account that couldn't be verified as failed", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", ACH, { status: "requires_action" });
    await s.webhook(sessionCompleted("cs_setup_1", intentId));
    const failed = await s.webhook({
      id: "evt_fail",
      type: "setup_intent.setup_failed",
      data: {
        object: {
          id: intentId,
          metadata: { freshbos_kind: "card_setup", client_source_id: "c-acme" },
          last_setup_error: { message: "Micro-deposits failed" },
        },
      },
    });
    expect(failed.status).toBe(200);
    expect(s.t.db.select().from(schema.stripeCardSetups).get()?.status).toBe("failed");
    expect(getSavedCard(s.t.db, "c-acme")).toBeNull();
    expect(s.events().some((e) => e.type === "clients.card_setup_failed")).toBe(true);
  });

  it("ignores setups Freshbos didn't start", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.webhook({
      id: "evt_other",
      type: "setup_intent.succeeded",
      data: { object: { id: "seti_other", metadata: {}, status: "succeeded" } },
    });
    expect(res.json.ignored).toBe(true);
    const session = await s.webhook({
      id: "evt_other_cs",
      type: "checkout.session.completed",
      data: { object: { id: "cs_other", mode: "setup", setup_intent: "seti_other", metadata: {} } },
    });
    expect(session.json.ignored).toBe(true);
    expect(stripe.calls).toHaveLength(0);
  });

  it("lets Stripe retry when the SetupIntent can't be read", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", VISA);
    stripe.setDown(true);
    expect((await s.webhook(sessionCompleted("cs_setup_1", intentId))).status).toBe(502);
    stripe.setDown(false);
    expect((await s.webhook(sessionCompleted("cs_setup_1", intentId))).json.setup).toBe("saved");
  });
});

describe("Missed setup webhooks", () => {
  it("records the method when the client comes back from Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    stripe.complete("cs_setup_1", VISA);
    const back = await s.call("GET", "/api/portal/card-setup", undefined, s.acme);
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ status: "saved", data: { last4: "4242" } });
    expect(getSavedCard(s.t.db, "c-acme")?.paymentMethodId).toBe("pm_visa");
    // The late webhook is a duplicate.
    expect(
      (await s.webhook(sessionCompleted("cs_setup_1", "seti_cs_setup_1"))).json.duplicate,
    ).toBe(true);
  });

  it("is read from Stripe by the alarm an hour later, and expired ones are forgotten", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    // The client left Stripe's page until it expired, then started again.
    stripe.sessions.get("cs_setup_1")!.status = "expired";
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const now = Date.now();
    const due = cardSetupPendingAt(s.t.db, now)!;
    expect(due).toBeGreaterThan(now + 59 * 60 * 1000);
    // Nothing is due yet.
    const before = stripe.calls.length;
    await runCardSetupReconcileStep(s.deps, { now });
    expect(stripe.calls).toHaveLength(before);

    stripe.complete("cs_setup_2", VISA);
    stripe.sessions.get("cs_setup_1")!.status = "expired";
    const next = await runCardSetupReconcileStep(s.deps, { now: due + 5_000 });
    expect(getSavedCard(s.t.db, "c-acme")?.paymentMethodId).toBe("pm_visa");
    const rows = s.t.db.select().from(schema.stripeCardSetups).all();
    expect(Object.fromEntries(rows.map((r) => [r.sessionId, r.status]))).toEqual({
      cs_setup_1: "expired",
      cs_setup_2: "saved",
    });
    expect(next).toBeNull();
    expect(cardSetupPendingAt(s.t.db)).toBeNull();
  });

  it("looks again after Stripe expires a session that's still open, and after an outage", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const due = cardSetupPendingAt(s.t.db)!;
    const expires = stripe.sessions.get("cs_setup_1")!.expires_at * 1000;
    expect(await runCardSetupReconcileStep(s.deps, { now: due })).toBe(expires + 60_000);
    stripe.setDown(true);
    const retry = await runCardSetupReconcileStep(s.deps, { now: expires + 60_000 });
    expect(retry).toBe(expires + 60_000 + 60 * 60 * 1000);
  });
});

describe("Request card details", () => {
  function captureEmail(t: ReturnType<typeof createTestApp>) {
    const sent: Array<{ to: string[]; subject: string; text: string }> = [];
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sent.push({ to: m.to, subject: m.subject, text: m.text });
        return { messageId: `<m${sent.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    return sent;
  }

  it("emails the client a one-time link to add a payment method, kept out of the email log", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const sent = captureEmail(s.t);
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:ap@acme.example.com");
    s.t.setCookie(s.staffCookie);
    const res = await s.t.request("POST", "/api/clients/c-acme/card-request");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.email).toBe("ap@acme.example.com");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["ap@acme.example.com"]);
    expect(sent[0].subject).toBe(`${TEST_BUSINESS.name} asks for your payment details`);
    expect(sent[0].text).toMatch(/^Hi Ada,/);
    expect(sent[0].text).toContain("nothing is charged now");
    const link = sent[0].text.match(/https:\/\/books\.example\.com\/portal\?card=add#token=(\S+)/);
    expect(link).not.toBeNull();
    const token = decodeURIComponent(link![1]);

    const logged = s.t.db
      .select()
      .from(schema.sentEmails)
      .where(eq(schema.sentEmails.clientSourceId, "c-acme"))
      .all();
    expect(logged).toHaveLength(1);
    expect(logged[0].entityType).toBe("client_card_request");
    expect(logged[0].body).not.toContain(token);

    const staff = await s.t.request("GET", "/api/clients/c-acme/saved-card");
    expect(staff.json.cardRequest).toMatchObject({ hasEmail: true, verifying: false });
    expect(staff.json.cardRequest.requestedAt).toBe(logged[0].sentAt);

    // The link signs the client in; they add a card.
    const verify = await s.t.app.request("https://books.example.com/api/portal/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
      body: JSON.stringify({ token }),
    });
    expect(verify.status).toBe(200);
    const cookie = (verify.headers.get("set-cookie") ?? "").split(";")[0];
    expect(cookie).toMatch(new RegExp(`^${CLIENT_PORTAL_COOKIE_NAME}=`));
    expect((await s.call("POST", "/api/portal/card-setup", {}, cookie)).status).toBe(200);
    expect(stripe.sessions.size).toBe(1);
  });

  it("sends one email for a double-click, and at most one a minute", async () => {
    const s = await setup();
    fakeStripe();
    const sent = captureEmail(s.t);
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:ap@acme.example.com");
    s.t.setCookie(s.staffCookie);
    const clicks = await Promise.all(
      [1, 2, 3].map(() => s.t.request("POST", "/api/clients/c-acme/card-request")),
    );
    expect(clicks.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(sent).toHaveLength(1);
    expect(clicks.filter((r) => r.json.alreadySent === false)).toHaveLength(1);
    // Every answer names the one request that went out.
    expect(new Set(clicks.map((r) => r.json.requestedAt)).size).toBe(1);

    const soon = await s.t.request("POST", "/api/clients/c-acme/card-request");
    expect(soon.json).toMatchObject({ ok: true, alreadySent: true, email: "ap@acme.example.com" });
    expect(sent).toHaveLength(1);
    // Its link still works: no newer request replaced it.
    const token = decodeURIComponent(sent[0].text.match(/#token=(\S+)/)![1]);
    const verify = await s.t.app.request("https://books.example.com/api/portal/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
      body: JSON.stringify({ token }),
    });
    expect(verify.status).toBe(200);

    // A minute later, asking again sends a new email.
    s.t.db
      .update(schema.sentEmails)
      .set({ sentAt: new Date(Date.now() - 61_000).toISOString() })
      .where(eq(schema.sentEmails.clientSourceId, "c-acme"))
      .run();
    const later = await s.t.request("POST", "/api/clients/c-acme/card-request");
    expect(later.json.alreadySent).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("asks to update the payment details when a card is already on file (#377)", async () => {
    const s = await setup();
    fakeStripe();
    const sent = captureEmail(s.t);
    storeSavedCard(s.t.db, "c-acme", {
      customerId: "cus_acme",
      paymentMethodId: "pm_acme",
      brand: "visa",
      last4: "4242",
      expMonth: 1,
      expYear: 2027,
    });
    storeSavedCard(s.t.db, "c-globex", {
      customerId: "cus_globex",
      paymentMethodId: "pm_globex",
      brand: "visa",
      last4: "1881",
      expMonth: 1,
      expYear: 2027,
    });
    s.t.db
      .update(schema.clients)
      .set({ language: "fr" })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:ap@acme.example.com");
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:billing@globex.example.com");
    s.t.setCookie(s.staffCookie);
    expect((await s.t.request("POST", "/api/clients/c-acme/card-request")).status).toBe(200);
    expect(sent[0].subject).toBe(`${TEST_BUSINESS.name} asks you to update your payment details`);
    expect(sent[0].text).toContain("update the card or bank account on file");
    expect(sent[0].text).toContain("Update your payment details with this link.");
    expect(sent[0].text).not.toContain("add a card");
    expect(sent[0].text).toMatch(/\/portal\?card=add#token=/);

    // In the client's language too.
    expect((await s.t.request("POST", "/api/clients/c-globex/card-request")).status).toBe(200);
    expect(sent[1].subject).toBe(
      `${TEST_BUSINESS.name} vous demande de mettre à jour vos informations de paiement`,
    );
  });

  it("gives a custom template the method on file as {{saved_method}}, or leaves its line out", async () => {
    const s = await setup();
    fakeStripe();
    const sent = captureEmail(s.t);
    writeSettingsSection(s.t.db, "emails", {
      templates: {
        card_request: {
          subject: "Payment details for {{company_name}}",
          body: "Hi {{client_first_name}},\n\nOn file: {{saved_method}}\n\n{{sign_in_link}}",
        },
      },
    });
    storeSavedCard(s.t.db, "c-acme", {
      customerId: "cus_acme",
      paymentMethodId: "pm_acme",
      brand: "visa",
      last4: "4242",
      expMonth: 1,
      expYear: 2027,
    });
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:ap@acme.example.com");
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:billing@globex.example.com");
    s.t.setCookie(s.staffCookie);
    expect((await s.t.request("POST", "/api/clients/c-acme/card-request")).status).toBe(200);
    expect(sent[0].text).toContain("On file: Visa ending 4242");
    expect((await s.t.request("POST", "/api/clients/c-globex/card-request")).status).toBe(200);
    expect(sent[1].text).not.toContain("On file");
    expect(sent[1].text).toMatch(/\/portal\?card=add#token=/);
  });

  it("is in the client's language", async () => {
    const s = await setup();
    fakeStripe();
    const sent = captureEmail(s.t);
    s.t.db
      .update(schema.clients)
      .set({ language: "fr" })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:billing@globex.example.com");
    s.t.setCookie(s.staffCookie);
    const res = await s.t.request("POST", "/api/clients/c-globex/card-request");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe(`${TEST_BUSINESS.name} vous demande vos informations de paiement`);
  });

  it("is for owners and admins, needs Stripe, and the client's email", async () => {
    const s = await setup();
    fakeStripe();
    captureEmail(s.t);
    s.t.setCookie(s.roleCookie("employee"));
    expect((await s.t.request("POST", "/api/clients/c-acme/card-request")).status).toBe(403);
    s.t.setCookie(s.roleCookie("admin"));
    expect((await s.t.request("POST", "/api/clients/c-acme/card-request")).status).toBe(200);

    s.t.db
      .update(schema.clients)
      .set({ email: "" })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    s.t.setCookie(s.staffCookie);
    expect((await s.t.request("POST", "/api/clients/c-globex/card-request")).status).toBe(400);
    expect((await s.t.request("POST", "/api/clients/c-missing/card-request")).status).toBe(404);

    const off = await setup({ stripe: false });
    captureEmail(off.t);
    off.t.setCookie(off.staffCookie);
    expect((await off.t.request("POST", "/api/clients/c-acme/card-request")).status).toBe(409);
  });
});

describe("AutoPay with a method saved without a payment", () => {
  it("charges the saved card off-session, and the webhook records the payment", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", VISA);
    await s.webhook(sessionCompleted("cs_setup_1", intentId));
    s.t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-1",
        clientSourceId: "c-acme",
        invoiceNumber: "A-100",
        status: "sent",
        currencyCode: "USD",
        createDate: "2026-12-01",
        amount: "120.00",
        paidAmount: "0",
        outstanding: "120.00",
        rawJson: {},
      })
      .run();

    const result = await autoBillInvoice(s.t.db, STRIPE, "inv-1");
    expect(result).toMatchObject({ status: "charging", card: "Visa ending 4242" });
    const charge = stripe.calls.find(
      (c) => c.method === "POST" && c.path === "/v1/payment_intents",
    )!;
    expect(charge.params.get("customer")).toBe("cus_1");
    expect(charge.params.get("payment_method")).toBe("pm_visa");
    expect(charge.params.get("off_session")).toBe("true");
    expect(charge.params.get("amount")).toBe("12000");

    const paid = await s.webhook({
      id: "evt_paid",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: (result as { paymentIntentId: string }).paymentIntentId,
          amount: 12000,
          amount_received: 12000,
          currency: "usd",
          status: "succeeded",
          metadata: {
            freshbos_kind: "autobill",
            invoice_source_id: "inv-1",
            autobill_attempt: "1",
            payment_method_type: "card",
          },
        },
      },
    });
    expect(paid.status).toBe(200);
    const payment = s.t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, "inv-1"))
      .get();
    expect(payment).toMatchObject({ gateway: "Stripe", type: "Credit Card" });
    expect(Number(payment?.amount)).toBe(120);
  });

  it("debits a saved bank account under its mandate", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    const intentId = stripe.complete("cs_setup_1", ACH, { mandate: "mandate_ach" });
    expect((await s.webhook(sessionCompleted("cs_setup_1", intentId))).json.setup).toBe("saved");
    s.t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-2",
        clientSourceId: "c-acme",
        invoiceNumber: "A-101",
        status: "sent",
        currencyCode: "USD",
        createDate: "2026-12-01",
        amount: "50.00",
        paidAmount: "0",
        outstanding: "50.00",
        rawJson: {},
      })
      .run();
    const result = await autoBillInvoice(s.t.db, STRIPE, "inv-2");
    expect(result.status).toBe("charging");
    const charge = stripe.calls.find(
      (c) => c.method === "POST" && c.path === "/v1/payment_intents",
    )!;
    expect(charge.params.get("payment_method_types[]")).toBe("us_bank_account");
    expect(charge.params.get("mandate")).toBe("mandate_ach");
  });
});

describe("Merging clients", () => {
  it("moves a setup in progress to the client that's kept", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.call("POST", "/api/portal/card-setup", {}, s.acme);
    s.t.setCookie(s.staffCookie);
    const merged = await s.t.request("POST", "/api/clients/c-globex/merge", {
      duplicateSourceId: "c-acme",
    });
    expect(merged.status, JSON.stringify(merged.json)).toBe(200);
    const intentId = stripe.complete("cs_setup_1", VISA);
    expect((await s.webhook(sessionCompleted("cs_setup_1", intentId))).json.setup).toBe("saved");
    expect(getSavedCard(s.t.db, "c-globex")?.paymentMethodId).toBe("pm_visa");
    expect(getSavedCard(s.t.db, "c-acme")).toBeNull();
  });
});
