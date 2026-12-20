/**
 * Never charging an invoice twice when two payment paths meet (tommyent's reviews of #558, #597 and
 * #619). Each test runs two paths against one invoice through the real routes, with a stubbed Stripe
 * whose answers can be held, so one path waits on Stripe exactly where the other one used to slip in.
 * Every path holds the invoice while it charges (charge-lock.ts) and claims it before any await.
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { isInvoicePayable } from "../ops/public-shared";
import { GATEWAY_TIMEOUT_MS, GatewayTimeoutError, gatewayFetch } from "../gateway-fetch";
import { clearPayPalTokens } from "../paypal";
import { CHARGE_RETRY_BACKOFF_MS } from "../stripe";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  autoBillInvoice,
  autoBillStateOf,
  setCardChargeState,
  storeSavedCard,
} from "./saved-cards";
import { runSavedChargeReconcileStep, SAVED_CHARGE_GIVE_UP_MS } from "./saved-charge-reconcile";
import { runPayPalReconcileStep } from "../ops/paypal";
import { getPayPalConfig } from "../ops/public-shared";

const WEBHOOK_SECRET = "whsec_races";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
  configureEmailBinding(null);
  clearPayPalTokens();
  GATEWAY_TIMEOUT_MS.stripe = 25_000;
  GATEWAY_TIMEOUT_MS.paypal = 25_000;
});

let ipCounter = 0;
const nextIp = () => `10.61.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
const tick = () => new Promise((r) => setTimeout(r, 30));

type Intent = Record<string, any>;
type Session = Record<string, any>;

/**
 * Stripe for every path that takes money: off-session charges (AutoPay, Charge Card and the portal
 * with a saved method), typed-card PaymentIntents confirmed in the browser, Checkout Sessions. A
 * cancel and a confirm are decided once, as Stripe does. `hold` stops the next matching request until
 * released.
 */
function fakeStripe() {
  const intents = new Map<string, Intent>();
  const sessions = new Map<string, Session>();
  const byKey = new Map<string, string>();
  const holds: Array<{
    method: string;
    path: RegExp;
    reached: () => void;
    gate: Promise<void>;
  }> = [];
  const metadataOf = (params: URLSearchParams) => {
    const metadata: Record<string, string> = {};
    for (const [k, v] of params) {
      const m = /^metadata\[(.+)\]$/.exec(k);
      if (m) metadata[m[1]] = v;
    }
    return metadata;
  };
  const full = (pi: Intent) => ({
    ...pi,
    amount_received: pi.status === "succeeded" ? pi.amount : 0,
    payment_method: {
      id: "pm_typed",
      type: "card",
      card: { brand: "mastercard", last4: "4444", exp_month: 9, exp_year: 2031 },
    },
    latest_charge: { id: `ch_${pi.id}`, payment_method_details: { type: "card", card: {} } },
  });
  const sessionJson = (s: Session) => ({
    ...s,
    url: s.status === "open" ? `https://checkout.stripe.com/c/${s.id}` : null,
    payment_intent: s.payment_intent
      ? { id: s.payment_intent, status: intents.get(s.payment_intent)?.status }
      : null,
  });
  const CANCELABLE = ["requires_payment_method", "requires_confirmation", "requires_action"];
  /** PayPal's Orders v2, as far as an invoice's PayPal button uses it. */
  const paypalOrders = new Map<string, Record<string, any>>();
  const orderJson = (o: Record<string, any>) => ({
    id: o.id,
    status: o.status,
    links: [
      { rel: "payer-action", href: `https://www.sandbox.paypal.com/checkoutnow?token=${o.id}` },
    ],
    purchase_units: [
      { custom_id: o.customId, amount: o.amount, payments: { captures: o.captures, refunds: [] } },
    ],
  });
  /** Waits until the request is aborted (its timeout): an answer that never comes. */
  const never = (signal?: AbortSignal | null) =>
    new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  const paypal = async (
    method: string,
    path: string,
    body: string,
    signal?: AbortSignal | null,
  ) => {
    if (path === "/v1/oauth2/token")
      return Response.json({ access_token: "A21_test", expires_in: 32400 });
    if (method === "POST" && path === "/v2/checkout/orders") {
      const unit = JSON.parse(body).purchase_units[0];
      const o = {
        id: `ORDER${paypalOrders.size + 1}`,
        status: "PAYER_ACTION_REQUIRED",
        customId: unit.custom_id,
        amount: unit.amount,
        captures: [] as any[],
      };
      paypalOrders.set(o.id, o);
      return Response.json(orderJson(o), { status: 201 });
    }
    const cap = /^\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(path);
    if (method === "POST" && cap) {
      const o = paypalOrders.get(cap[1])!;
      if (o.status === "COMPLETED") {
        if (hooks.paypalHang > 0) {
          hooks.paypalHang--;
          return never(signal);
        }
        return Response.json(
          { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] },
          { status: 422 },
        );
      }
      o.status = "COMPLETED";
      o.captures = [
        {
          id: `CAP${o.id}`,
          status: "COMPLETED",
          amount: o.amount,
          custom_id: o.customId,
          seller_receivable_breakdown: {
            gross_amount: o.amount,
            paypal_fee: { currency_code: o.amount.currency_code, value: "3.20" },
            net_amount: {
              currency_code: o.amount.currency_code,
              value: (Number(o.amount.value) - 3.2).toFixed(2),
            },
          },
        },
      ];
      // PayPal captured it, but its answer is lost.
      if (hooks.paypalHang > 0) {
        hooks.paypalHang--;
        return never(signal);
      }
      return Response.json(orderJson(o), { status: 201 });
    }
    const get = /^\/v2\/checkout\/orders\/([^/]+)$/.exec(path);
    if (method === "GET" && get) {
      if (hooks.paypalHang > 0) {
        hooks.paypalHang--;
        return never(signal);
      }
      return Response.json(orderJson(paypalOrders.get(get[1])!));
    }
    return Response.json({ name: "NOT_FOUND" }, { status: 404 });
  };
  const hooks = {
    completeOnExpire: false,
    refuseOffStepLines: false,
    /** The next saved-card charge is made but its answer never comes; then Stripe answers 409. */
    slowCharge: false,
    inProgressAnswers: 0,
    /** PayPal requests (capture, read) whose answer never comes. */
    paypalHang: 0,
    /** Checkout refuses the amount: below Stripe's minimum once converted (#764). */
    amountTooSmall: false,
    /** Idempotency keys whose stored answer is a 500 with no PaymentIntent. */
    storedErrors: new Set<string>(),
    /** Answers this many charge requests 503 without acting on them (nothing stored). */
    unavailable: 0,
  };
  const inProgress = new Map<string, number>();
  const lists: URLSearchParams[] = [];
  /** Every POST /v1/payment_intents (a charge asked for), held or not. */
  const chargePosts = { count: 0 };
  const completeSession = (s: Session, bank = false) => {
    const piId = `pi_${s.id}`;
    intents.set(piId, {
      id: piId,
      object: "payment_intent",
      amount: s.amount_total,
      currency: s.currency,
      status: bank ? "processing" : "succeeded",
      metadata: s.metadata,
    });
    Object.assign(s, {
      status: "complete",
      payment_status: bank ? "unpaid" : "paid",
      payment_intent: piId,
    });
  };
  /** How an off-session charge answers: a card succeeds, a bank debit is processing for days. */
  const mode = { offSession: "succeeded" as "succeeded" | "processing" };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const path = u.pathname;
      if (u.hostname.includes("paypal"))
        return paypal(method, path, String(init?.body ?? ""), init?.signal);
      const held = holds.findIndex((h) => h.method === method && h.path.test(path));
      if (held >= 0) {
        const [h] = holds.splice(held, 1);
        h.reached();
        // A request the caller gives up on (its timeout) is aborted, as fetch does.
        const signal = init?.signal;
        await Promise.race([
          h.gate,
          new Promise<never>((_, reject) => {
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
        ]);
      }
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      const key = headers.get("Idempotency-Key");
      if (method === "POST" && path === "/v1/payment_intents") chargePosts.count++;
      if (method === "GET" && path === "/v1/account")
        return Response.json({ id: "acct_x", country: "US", default_currency: "usd" });
      if (method === "GET" && path.startsWith("/v1/country_specs/"))
        return Response.json({ supported_payment_currencies: ["usd", "eur", "cad", "kwd"] });
      if (method === "POST" && path === "/v1/customers") return Response.json({ id: "cus_new" });
      if (method === "POST" && path === "/v1/payment_intents") {
        // Stripe still working on this key's first request (Stripe: wait, then retry the same key).
        if (hooks.unavailable > 0) {
          hooks.unavailable--;
          return Response.json(
            { error: { type: "api_error", message: "Service unavailable" } },
            { status: 503 },
          );
        }
        if (key && hooks.storedErrors.has(key))
          return Response.json(
            { error: { type: "api_error", message: "An unknown error occurred" } },
            { status: 500 },
          );
        const busy = key ? inProgress.get(key) : undefined;
        if (key && busy !== undefined) {
          if (busy > 0) {
            inProgress.set(key, busy - 1);
            return Response.json(
              {
                error: {
                  type: "idempotency_error",
                  code: "idempotency_key_in_use",
                  message:
                    "There is currently another in-progress request using this Idempotent Key.",
                },
              },
              { status: 409 },
            );
          }
          inProgress.delete(key);
        }
        const known = key ? byKey.get(key) : undefined;
        if (known) {
          const pi = intents.get(known)!;
          return Response.json({ ...pi, client_secret: `${pi.id}_secret` });
        }
        const id = `pi_${intents.size + 1}`;
        if (key) byKey.set(key, id);
        const offSession = params.get("off_session") === "true";
        const pi: Intent = {
          id,
          object: "payment_intent",
          amount: Number(params.get("amount")),
          currency: params.get("currency"),
          customer: params.get("customer"),
          created: Math.floor(Date.now() / 1000),
          status: offSession ? mode.offSession : "requires_payment_method",
          metadata: metadataOf(params),
        };
        intents.set(id, pi);
        if (offSession && hooks.slowCharge && key) {
          // Charged, but the answer is slower than the caller waits.
          hooks.slowCharge = false;
          inProgress.set(key, hooks.inProgressAnswers);
          return never(init?.signal);
        }
        return Response.json({ ...pi, client_secret: `${id}_secret` });
      }
      if (method === "GET" && path === "/v1/payment_intents") {
        lists.push(params);
        // List PaymentIntents: by customer and created window, newest first.
        const from = Number(params.get("created[gte]") ?? 0);
        const to = Number(params.get("created[lte]") ?? Infinity);
        const data = [...intents.values()]
          .filter(
            (pi) =>
              pi.customer === params.get("customer") &&
              (pi.created ?? 0) >= from &&
              (pi.created ?? 0) <= to,
          )
          .reverse()
          .map(full);
        return Response.json({ object: "list", has_more: false, data });
      }
      const cancel = /^\/v1\/payment_intents\/([^/]+)\/cancel$/.exec(path);
      if (method === "POST" && cancel) {
        const pi = intents.get(cancel[1]);
        if (!pi) return Response.json({ error: { message: "No such" } }, { status: 404 });
        if (!CANCELABLE.includes(pi.status))
          return Response.json(
            { error: { message: `You cannot cancel this PaymentIntent (${pi.status})` } },
            { status: 400 },
          );
        pi.status = "canceled";
        return Response.json(pi);
      }
      const getPi = /^\/v1\/payment_intents\/([^/]+)$/.exec(path);
      if (method === "GET" && getPi) {
        const pi = intents.get(getPi[1]);
        if (!pi) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json(full(pi));
      }
      if (method === "POST" && path === "/v1/checkout/sessions" && hooks.amountTooSmall)
        return Response.json(
          {
            error: {
              code: "amount_too_small",
              message:
                "Amount must convert to at least 50 cents. ¥55 converts to approximately $0.49.",
            },
          },
          { status: 400 },
        );
      if (method === "POST" && path === "/v1/checkout/sessions") {
        // Stripe refusing a KWD line that isn't on its 0.010 step (the case #668 couldn't try).
        if (
          hooks.refuseOffStepLines &&
          [...params.entries()].some(
            ([k, v]) => k.endsWith("[unit_amount]") && Number(v) % 10 !== 0,
          )
        )
          return Response.json(
            {
              error: {
                message:
                  "Invalid amount. Currency KWD has three decimals and the amount must be evenly divisible by 10.",
              },
            },
            { status: 400 },
          );
        const id = `cs_${sessions.size + 1}`;
        const s: Session = {
          id,
          status: "open",
          payment_status: "unpaid",
          amount_total: Number(params.get("line_items[0][price_data][unit_amount]") ?? 0),
          currency: params.get("line_items[0][price_data][currency]") ?? "usd",
          metadata: metadataOf(params),
          payment_intent: null,
        };
        // Several line items (the portal's Checkout): the total of them all.
        let total = 0;
        for (let i = 0; params.has(`line_items[${i}][price_data][unit_amount]`); i++)
          total += Number(params.get(`line_items[${i}][price_data][unit_amount]`));
        s.amount_total = total;
        s.lines = Array.from(
          { length: [...params.keys()].filter((k) => k.endsWith("[unit_amount]")).length },
          (_, i) => Number(params.get(`line_items[${i}][price_data][unit_amount]`)),
        );
        sessions.set(id, s);
        return Response.json(sessionJson(s));
      }
      const expire = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
      if (method === "POST" && expire) {
        const s = sessions.get(expire[1]);
        // The client finishes paying just as staff close it: Stripe refuses to expire it.
        if (s && hooks.completeOnExpire) {
          hooks.completeOnExpire = false;
          completeSession(s);
        }
        if (!s || s.status !== "open")
          return Response.json({ error: { message: "Not open" } }, { status: 400 });
        s.status = "expired";
        return Response.json(sessionJson(s));
      }
      const getSession = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path);
      if (method === "GET" && getSession) {
        const s = sessions.get(getSession[1]);
        if (!s) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json(sessionJson(s));
      }
      return Response.json({ error: { message: `Unexpected ${method} ${path}` } }, { status: 400 });
    }),
  );

  return {
    mode,
    intents,
    sessions,
    /** Stops the next `method path` request until `release()`; `reached` settles when it arrives. */
    hold(method: string, path: RegExp) {
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const arrived = new Promise<void>((r) => (reached = r));
      holds.push({ method, path, reached, gate });
      return { reached: arrived, release };
    },
    /** Staff press Charge in Stripe Elements: false when Stripe refuses (the intent was canceled). */
    confirmTyped(id: string): boolean {
      const pi = intents.get(id)!;
      if (!CANCELABLE.includes(pi.status)) return false;
      pi.status = "succeeded";
      return true;
    },
    /** The client pays in Checkout: false when it was closed first. */
    payCheckout(id: string, opts: { bank?: boolean } = {}): Session | null {
      const s = sessions.get(id)!;
      if (s.status !== "open") return null;
      completeSession(s, opts.bank);
      return s;
    },
    hooks,
    lists,
    chargePosts,
    lineAmounts: (id: string): number[] => sessions.get(id)!.lines,
    paypalOrders,
    /** What PayPal captured, in cents. */
    paypalTaken: () =>
      [...paypalOrders.values()]
        .flatMap((o) => o.captures)
        .reduce((sum, c) => sum + Math.round(Number(c.amount.value) * 100), 0),
    /** Everything Stripe took, in cents. */
    taken: () =>
      [...intents.values()]
        .filter((pi) => pi.status === "succeeded" || pi.status === "processing")
        .reduce((sum, pi) => sum + Number(pi.amount), 0),
  };
}

const visa = {
  customerId: "cus_acme",
  paymentMethodId: "pm_acme",
  brand: "visa",
  last4: "4242",
  expMonth: 4,
  expYear: 2031,
};

async function setup() {
  const t = createTestApp({
    stripeSecretKey: "sk_test_races",
    stripeWebhookSecret: WEBHOOK_SECRET,
  });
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
  writeSettingsSection(t.db, "payments", { stripe: true, stripePublishableKey: "pk_test_races" });
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c-acme",
      organization: "Acme Inc.",
      email: "ap@acme.example.com",
      currencyCode: "USD",
      rawJson: {},
    })
    .run();
  storeSavedCard(t.db, "c-acme", visa);
  const invoice = (sourceId: string, amount: string, currencyCode = "USD") => {
    t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId.toUpperCase(),
        clientSourceId: "c-acme",
        status: "sent",
        currencyCode,
        createDate: "2026-11-01",
        paidAmount: "0",
        amount,
        outstanding: amount,
        rawJson: {},
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  };
  const tokens = { a1: invoice("a1", "100.00"), a2: invoice("a2", "250.50") };
  const portal = `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(
    createClientPortalSession(t.sqlite, "c-acme", "ap@acme.example.com").token,
  )}`;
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
  const inv = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!;
  const raw = (sourceId: string) => (inv(sourceId).rawJson ?? {}) as Record<string, any>;
  const paymentsOf = (sourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, sourceId))
      .all()
      .filter((p) => p.visibilityState !== 1);
  let events = 0;
  const webhook = async (type: string, object: Record<string, unknown>) => {
    const body = JSON.stringify({ id: `evt_${++events}`, type, data: { object } });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    const res = await t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
      body,
    });
    expect(res.status).toBe(200);
  };
  /** The client finishes a Checkout in Stripe and its webhook arrives. */
  const checkoutPaid = async (session: Session) =>
    webhook("checkout.session.completed", {
      id: session.id,
      payment_status: "paid",
      amount_total: session.amount_total,
      currency: session.currency,
      payment_intent: session.payment_intent,
      customer_details: { email: "jane@example.com", name: "Jane Doe" },
      metadata: session.metadata,
    });
  /** Staff's Charge Card (owner session). */
  const charge = (sourceId: string, body: Record<string, unknown>) =>
    t.request("POST", `/api/invoices/${sourceId}/charge`, body);
  const confirm = (sourceId: string, paymentIntentId: string) =>
    t.request("POST", `/api/invoices/${sourceId}/charge/confirm`, { paymentIntentId });
  /** The share page's Pay button. */
  const shareCheckout = (token: string) =>
    call("POST", `/api/public/invoices/${token}/checkout`, {});
  /** The portal's Pay with the saved method, one invoice or several. */
  const paySaved = (token: string, requestId: string, amount?: string) =>
    call("POST", "/api/portal/pay-saved", { token, requestId, amount }, portal);
  /** The portal's Pay for several invoices in Stripe Checkout. */
  const portalCheckout = (tokens: string[]) =>
    call("POST", "/api/portal/checkout", { invoices: tokens.map((token) => ({ token })) }, portal);
  const payMany = (tokens: string[], requestId: string) =>
    call(
      "POST",
      "/api/portal/pay-saved",
      { invoices: tokens.map((token) => ({ token })), requestId },
      portal,
    );
  /** Remembers an open Checkout on the invoice, as the share page does. */
  const openCheckout = (stripe: ReturnType<typeof fakeStripe>, sourceId: string) => {
    const id = `cs_open_${sourceId}`;
    stripe.sessions.set(id, {
      id,
      status: "open",
      payment_status: "unpaid",
      amount_total: 10000,
      currency: "usd",
      metadata: { freshbos_kind: "invoice", invoice_source_id: sourceId },
      payment_intent: null,
    });
    t.db
      .update(schema.invoices)
      .set({ rawJson: { ...raw(sourceId), stripe_checkout: { id } } })
      .where(eq(schema.invoices.sourceId, sourceId))
      .run();
    return id;
  };
  return {
    t,
    invoice,
    tokens,
    inv,
    raw,
    paymentsOf,
    webhook,
    checkoutPaid,
    charge,
    confirm,
    shareCheckout,
    paySaved,
    payMany,
    portalCheckout,
    openCheckout,
  };
}

describe("Charge Card with a typed card and the client's own payment (#558)", () => {
  it("cancels staff's open PaymentIntent when the client starts a Checkout: one $100 taken", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // Staff open Charge Card and start typing the card.
    const typed = await s.charge("a1", { requestId: "req-typed001" });
    expect(typed.status, JSON.stringify(typed.json)).toBe(200);
    const pi = typed.json.data.paymentIntentId as string;
    // The pay link stays on: staff who walk away from the form don't block the client.
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
    // Meanwhile the client clicks Pay on the share page and pays.
    const co = await s.shareCheckout(s.tokens.a1);
    expect(co.status, JSON.stringify(co.json)).toBe(200);
    expect(stripe.intents.get(pi)!.status).toBe("canceled");
    const session = stripe.payCheckout([...stripe.sessions.keys()].at(-1)!)!;
    await s.checkoutPaid(session);
    // Staff finish the card: Stripe refuses it.
    expect(stripe.confirmTyped(pi)).toBe(false);
    await s.confirm("a1", pi);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("closes the client's open Checkout when staff start a typed card first", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const co = await s.shareCheckout(s.tokens.a1);
    expect(co.status).toBe(200);
    const sessionId = [...stripe.sessions.keys()].at(-1)!;
    const typed = await s.charge("a1", { requestId: "req-typed002" });
    expect(typed.status).toBe(200);
    expect(stripe.payCheckout(sessionId)).toBeNull();
    expect(stripe.confirmTyped(typed.json.data.paymentIntentId)).toBe(true);
    await s.confirm("a1", typed.json.data.paymentIntentId);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.raw("a1").card_typed).toBeUndefined();
  });

  it("records staff's card that went through before the client's Checkout, and refuses the Checkout", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const typed = await s.charge("a1", { requestId: "req-typed003" });
    // Confirmed in Stripe, but the browser closed before it told Freshbos.
    expect(stripe.confirmTyped(typed.json.data.paymentIntentId)).toBe(true);
    const co = await s.shareCheckout(s.tokens.a1);
    expect(co.status).toBe(409);
    expect(stripe.sessions.size).toBe(0);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("cancels it when the client pays with the saved card in the portal", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const typed = await s.charge("a1", { requestId: "req-typed004" });
    const pi = typed.json.data.paymentIntentId as string;
    const paid = await s.paySaved(s.tokens.a1, "req-portal004");
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    expect(stripe.confirmTyped(pi)).toBe(false);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("cancels the PaymentIntent of another Charge Card form for the same invoice", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const first = await s.charge("a1", { requestId: "req-tab00001" });
    const second = await s.charge("a1", { requestId: "req-tab00002" });
    expect(second.status).toBe(200);
    expect(stripe.confirmTyped(first.json.data.paymentIntentId)).toBe(false);
    expect(stripe.confirmTyped(second.json.data.paymentIntentId)).toBe(true);
    // The same form asking again keeps its own PaymentIntent.
    const again = await s.charge("a1", { requestId: "req-tab00002" });
    expect(again.json.data?.paymentIntentId ?? null).not.toBe(first.json.data.paymentIntentId);
    expect(stripe.taken()).toBe(10000);
  });
});

describe("Charge Card with a typed card and PayPal (#632)", () => {
  const turnOnPayPal = async (s: Awaited<ReturnType<typeof setup>>) => {
    const saved = await s.t.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripePublishableKey: "pk_test_races",
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "client-secret",
      paypalWebhookId: "WH-1",
      paypalSandbox: true,
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  };
  const startPayPal = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal`,
      {},
      {
        "CF-Connecting-IP": nextIp(),
      },
    );
  const capturePayPal = (s: Awaited<ReturnType<typeof setup>>, orderId: string) =>
    s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal-capture`,
      { orderId },
      { "CF-Connecting-IP": nextIp() },
    );

  it("cancels staff's typed card when the client's PayPal order is captured: one $100 taken", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await turnOnPayPal(s);
    // The client starts paying with PayPal...
    const order = await startPayPal(s);
    expect(order.status, JSON.stringify(order.json)).toBe(200);
    // ...staff start a typed card with Charge Card meanwhile...
    const typed = await s.charge("a1", { requestId: "req-pp000001" });
    expect(typed.status, JSON.stringify(typed.json)).toBe(200);
    const pi = typed.json.data.paymentIntentId as string;
    // ...the client approves at PayPal and comes back: the order is captured.
    stripe.paypalOrders.get(order.json.orderId)!.status = "APPROVED";
    const captured = await capturePayPal(s, order.json.orderId);
    expect(captured.status, JSON.stringify(captured.json)).toBe(200);
    expect(stripe.intents.get(pi)!.status).toBe("canceled");
    // Staff press Charge: Stripe refuses it.
    expect(stripe.confirmTyped(pi)).toBe(false);
    const read = await s.confirm("a1", pi);
    expect(read.json.status).toBe("canceled");
    expect(stripe.taken() + stripe.paypalTaken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("records staff's card that went through first, and doesn't capture the PayPal order", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await turnOnPayPal(s);
    const order = await startPayPal(s);
    const typed = await s.charge("a1", { requestId: "req-pp000002" });
    expect(stripe.confirmTyped(typed.json.data.paymentIntentId)).toBe(true);
    stripe.paypalOrders.get(order.json.orderId)!.status = "APPROVED";
    const captured = await capturePayPal(s, order.json.orderId);
    expect(captured.status).toBe(409);
    expect(stripe.paypalTaken()).toBe(0);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });
});

describe("An AutoPay retry and the client portal (#597)", () => {
  it("doesn't charge again when the client pays while the retry waits on Stripe", async () => {
    const s = await setup();
    // A saved bank account: the client's debit is processing (not recorded) when the retry charges.
    storeSavedCard(s.t.db, "c-acme", {
      customerId: "cus_acme",
      paymentMethodId: "pm_bank",
      methodType: "us_bank_account",
      brand: null,
      last4: "6789",
      expMonth: null,
      expYear: null,
      bankName: "Acme Bank",
      mandateId: "mandate_1",
    });
    const stripe = fakeStripe();
    stripe.mode.offSession = "processing";
    // The first AutoPay charge failed; its PaymentIntent is read and canceled before the retry.
    stripe.intents.set("pi_prev", {
      id: "pi_prev",
      amount: 10000,
      currency: "usd",
      status: "requires_payment_method",
      metadata: { freshbos_kind: "autobill", invoice_source_id: "a1" },
    });
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: {
          autobill: {
            status: "retrying",
            attempt: 1,
            paymentIntentId: "pi_prev",
            card: "Visa ending 4242",
            method: "card",
            at: "2026-12-01T00:00:00.000Z",
          },
        },
      })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    const held = stripe.hold("GET", /^\/v1\/payment_intents\/pi_prev$/);
    const retry = s.t.request("POST", "/api/invoices/a1/autopay");
    await held.reached;
    // The client pays with the saved card in the portal during that wait.
    const portal = s.paySaved(s.tokens.a1, "req-portal101");
    await tick();
    held.release();
    const [r, p] = await Promise.all([retry, portal]);
    expect([r.status, p.status]).toContain(200);
    expect(stripe.taken()).toBe(10000);
  });

  it("AutoPay skips an invoice whose saved method is already being charged", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    setCardChargeState(s.t.db, "a1", {
      status: "pending",
      requestId: "req-other01",
      card: "Visa ending 4242",
      method: "card",
      amount: "100.00",
      paymentIntentId: null,
    });
    const result = await autoBillInvoice(s.t.db, { secretKey: "sk_test_races" } as never, "a1", {
      attempt: 2,
    });
    expect(result).toEqual({ status: "skipped", reason: "already-charging" });
    expect(stripe.intents.size).toBe(0);
  });
});

describe("The portal's saved-method charge and staff's Charge Card (#597, #619)", () => {
  it("doesn't charge from a stale invoice after closing the Checkout (one invoice)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const sessionId = s.openCheckout(stripe, "a1");
    // The portal's close of the client's Checkout waits on Stripe...
    const held = stripe.hold("GET", new RegExp(`^/v1/checkout/sessions/${sessionId}$`));
    const portal = s.paySaved(s.tokens.a1, "req-portal201");
    await held.reached;
    // ...while staff charge the saved card with Charge Card.
    const staff = s.charge("a1", { useSavedMethod: true, requestId: "req-staff201" });
    await tick();
    held.release();
    const [p, st] = await Promise.all([portal, staff]);
    expect([p.status, st.status]).toContain(200);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("doesn't charge an invoice of a set again when staff charged it during the awaits", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const sessionId = s.openCheckout(stripe, "a1");
    const held = stripe.hold("GET", new RegExp(`^/v1/checkout/sessions/${sessionId}$`));
    const portal = s.payMany([s.tokens.a1, s.tokens.a2], "req-many0301");
    await held.reached;
    const staff = s.charge("a1", { useSavedMethod: true, requestId: "req-staff301" });
    await tick();
    held.release();
    const [p, st] = await Promise.all([portal, staff]);
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    expect(st.status).toBe(409);
    // 100.00 + 250.50 owed, 350.50 taken.
    expect(stripe.taken()).toBe(35050);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.paymentsOf("a2")).toHaveLength(1);
  });

  it("refuses a set when another charge holds one of its invoices, and leaves that charge's state", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // Staff's saved-bank debit (pending for days) holds a2 only by its state: never taken over.
    const other = {
      status: "pending" as const,
      requestId: "req-staffbank",
      card: "Acme Bank ending 6789",
      method: "bank" as const,
      amount: "250.50",
      paymentIntentId: "pi_bank",
    };
    setCardChargeState(s.t.db, "a2", other);
    const res = await s.payMany([s.tokens.a1, s.tokens.a2], "req-many0401");
    expect(res.status).toBe(409);
    expect(stripe.intents.size).toBe(0);
    expect(s.raw("a2").card_charge).toMatchObject({
      requestId: "req-staffbank",
      status: "pending",
    });
    expect(s.raw("a1").card_charge).toBeUndefined();
  });
});

describe("Replaying a request that already charged (#597, #619)", () => {
  it("the portal's one-invoice charge: recorded once and the rest can still be paid", async () => {
    const s = await setup();
    writeSettingsSection(s.t.db, "payment-options", { allowPartial: true });
    const stripe = fakeStripe();
    expect((await s.paySaved(s.tokens.a1, "req-replay01", "40.00")).status).toBe(200);
    const again = await s.paySaved(s.tokens.a1, "req-replay01", "40.00");
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect(stripe.taken()).toBe(4000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.raw("a1").card_charge).toBeUndefined();
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  });

  it("staff's Charge Card with the saved method", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const body = { amount: "40.00", useSavedMethod: true, requestId: "req-replay02" };
    expect((await s.charge("a1", body)).status).toBe(200);
    expect((await s.charge("a1", body)).status).toBe(200);
    expect(stripe.taken()).toBe(4000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.raw("a1").card_charge).toBeUndefined();
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  });

  it("Stripe's webhook arriving again, or before the charge's answer", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.charge("a1", {
      amount: "40.00",
      useSavedMethod: true,
      requestId: "req-replay03",
    });
    expect(res.status).toBe(200);
    const pi = stripe.intents.get(res.json.data.paymentIntentId)!;
    // The same charge's state set again (the replay before the fix left it so): the webhook clears it.
    setCardChargeState(s.t.db, "a1", {
      status: "pending",
      requestId: "req-replay03",
      card: "Visa ending 4242",
      method: "card",
      amount: "40.00",
      paymentIntentId: null,
    });
    await s.webhook("payment_intent.succeeded", { ...pi, amount_received: pi.amount });
    expect(s.raw("a1").card_charge).toBeUndefined();
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("the portal's charge for several invoices", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // a2 is partly paid, so a replay of the set finds both still owed.
    expect((await s.payMany([s.tokens.a1, s.tokens.a2], "req-replay04")).status).toBe(200);
    s.t.db
      .update(schema.invoices)
      .set({ outstanding: "50.00", paidAmount: "0", amount: "150.00" })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    // The set's Stripe answer replayed through the webhook: nothing new, nothing left pending.
    const pi = [...stripe.intents.values()].at(-1)!;
    setCardChargeState(s.t.db, "a1", {
      status: "pending",
      requestId: "req-replay04",
      card: "Visa ending 4242",
      method: "card",
      amount: "100.00",
      paymentIntentId: pi.id,
    });
    await s.webhook("payment_intent.succeeded", { ...pi, amount_received: pi.amount });
    expect(s.raw("a1").card_charge).toBeUndefined();
    expect(stripe.taken()).toBe(35050);
  });
});

describe("Stripe and PayPal calls give up after a set time (#659)", () => {
  it("a Stripe charge that never answers frees the invoice's queue, and the invoice stays pending", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    // Stripe never answers the saved card's charge (every try).
    for (let i = 0; i <= CHARGE_RETRY_BACKOFF_MS.length; i++)
      stripe.hold("POST", /^\/v1\/payment_intents$/);
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-hang0001" });
    expect(res.status).toBe(502);
    expect(res.json.error ?? res.json.message ?? JSON.stringify(res.json)).toMatch(/not known yet/);
    // It may have been charged: no pay link, no second charge, until Stripe's webhook says.
    expect(s.raw("a1").card_charge).toMatchObject({ status: "pending", requestId: "req-hang0001" });
    expect(isInvoicePayable(s.inv("a1"))).toBe(false);
    // The next payment on the invoice isn't stuck behind it.
    const next = await s.shareCheckout(s.tokens.a1);
    expect(next.status).toBe(409);
  }, 5000);

  it("a PayPal request that never answers times out", async () => {
    GATEWAY_TIMEOUT_MS.paypal = 30;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
          ),
      ),
    );
    await expect(
      gatewayFetch("PayPal", "https://api-m.sandbox.paypal.com/v2/checkout/orders", {}),
    ).rejects.toBeInstanceOf(GatewayTimeoutError);
  }, 5000);
});

describe("What Charge Card says (#659)", () => {
  it("a typed card canceled by a Checkout the client didn't pay: the invoice still owes", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const typed = await s.charge("a1", { requestId: "req-msg00001" });
    const pi = typed.json.data.paymentIntentId as string;
    expect((await s.shareCheckout(s.tokens.a1)).status).toBe(200);
    expect(stripe.confirmTyped(pi)).toBe(false);
    const read = await s.confirm("a1", pi);
    expect(read.json).toMatchObject({ status: "canceled", outstanding: "100.00" });
    // A new form request starts a new charge (and closes the client's Checkout).
    const again = await s.charge("a1", { requestId: "req-msg00002" });
    expect(again.json.data.paymentIntentId).not.toBe(pi);
    expect(stripe.confirmTyped(again.json.data.paymentIntentId)).toBe(true);
  });

  it("the client finishes Checkout as staff close it: 'just paid', not 'couldn't be reached'", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const id = s.openCheckout(stripe, "a1");
    stripe.hooks.completeOnExpire = true;
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-msg00003" });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.json)).toMatch(/just paid this invoice online/);
    expect(stripe.sessions.get(id)!.status).toBe("complete");
    // The client's payment, and nothing else.
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("a bank debit from the client's Checkout that is still clearing says so", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const id = s.openCheckout(stripe, "a1");
    stripe.payCheckout(id, { bank: true });
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-msg00004" });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.json)).toMatch(/still clearing/);
    expect(JSON.stringify(res.json)).not.toMatch(/just paid/);
    expect(s.paymentsOf("a1")).toHaveLength(0);
  });
});

describe("Paying several invoices with the saved card rounds the total once (#659)", () => {
  it("three KWD 24.691 invoices: 74.080 charged, 0.007 Card Rounding once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const tokens = ["k1", "k2", "k3"].map((id) => s.invoice(id, "24.691", "KWD"));
    const res = await s.payMany(tokens, "req-kwd00001");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.amount).toBe("74.080");
    const pi = [...stripe.intents.values()].at(-1)!;
    expect(pi.amount).toBe(74080);
    for (const id of ["k1", "k2", "k3"]) {
      expect(s.paymentsOf(id).map((p) => p.amount)).toEqual(["24.691"]);
      expect(s.inv(id).outstanding).toMatch(/^0(\.0+)?$/);
    }
    const income = s.t.db
      .select()
      .from(schema.otherIncomes)
      .all()
      .map((o) => [o.categoryName, o.amount]);
    expect(income).toEqual([["Card Rounding", "0.007"]]);
  });
});

describe("The portal's Checkout for several invoices rounds the total once (#668)", () => {
  it("three KWD 24.691 invoices: a 74.080 session, 0.007 Card Rounding once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const tokens = ["k1", "k2", "k3"].map((id) => s.invoice(id, "24.691", "KWD"));
    const res = await s.portalCheckout(tokens);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const session = [...stripe.sessions.values()].at(-1)!;
    // Stripe checks only the total against the 0.010 step: the extra fils sit on one line.
    expect(session.amount_total).toBe(74080);
    expect(stripe.lineAmounts(session.id)).toEqual([24691, 24691, 24698]);
    await s.checkoutPaid(stripe.payCheckout(session.id)!);
    for (const id of ["k1", "k2", "k3"])
      expect(s.paymentsOf(id).map((p) => p.amount)).toEqual(["24.691"]);
    const income = s.t.db
      .select()
      .from(schema.otherIncomes)
      .all()
      .map((o) => [o.categoryName, o.amount]);
    expect(income).toEqual([["Card Rounding", "0.007"]]);
  });
});

describe("If Stripe refuses a line off the step, the portal's Checkout rounds each line (#668)", () => {
  it("retries once with per-line rounding, records from it and logs an event", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.hooks.refuseOffStepLines = true;
    const events: string[] = [];
    const record = s.t.services.recordEvent;
    vi.spyOn(s.t.services, "recordEvent").mockImplementation((type, source, payload) => {
      events.push(type);
      return record.call(s.t.services, type, source, payload);
    });
    const tokens = ["k1", "k2", "k3"].map((id) => s.invoice(id, "24.691", "KWD"));
    const res = await s.portalCheckout(tokens);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(events).toContain("stripe.checkout_round_once_refused");
    const session = [...stripe.sessions.values()].at(-1)!;
    expect(stripe.sessions.size).toBe(1);
    expect(stripe.lineAmounts(session.id)).toEqual([24700, 24700, 24700]);
    expect(session.amount_total).toBe(74100);
    await s.checkoutPaid(stripe.payCheckout(session.id)!);
    for (const id of ["k1", "k2", "k3"])
      expect(s.paymentsOf(id).map((p) => p.amount)).toEqual(["24.691"]);
    const rounding = s.t.db
      .select()
      .from(schema.otherIncomes)
      .all()
      .map((o) => [o.categoryName, o.amount]);
    expect(rounding).toEqual([
      ["Card Rounding", "0.009"],
      ["Card Rounding", "0.009"],
      ["Card Rounding", "0.009"],
    ]);
  });

  it("doesn't retry other refusals", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const tokens = ["k1", "k2"].map((id) => s.invoice(id, "24.691", "KWD"));
    stripe.hold("POST", /^\/v1\/checkout\/sessions$/);
    GATEWAY_TIMEOUT_MS.stripe = 50;
    const res = await s.portalCheckout(tokens);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(stripe.sessions.size).toBe(0);
  }, 5000);
});

describe("A slow or lost answer is never taken for a decline (#659, second round)", () => {
  it("Charge Card: Stripe still working on the key (409) is asked again, charged once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    // The charge is made, but its answer is slower than the timeout; the same key then gets 409
    // idempotency_key_in_use twice before Stripe answers with the charge.
    stripe.hooks.slowCharge = true;
    stripe.hooks.inProgressAnswers = 2;
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-slow0001" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.status).toBe("succeeded");
    // Staff press again with a new form: nothing more is taken.
    const again = await s.charge("a1", { useSavedMethod: true, requestId: "req-slow0002" });
    expect(again.status).toBe(409);
    expect(stripe.taken()).toBe(10000);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  }, 10000);

  it("still in progress after every try: 'not known yet', pending, never a decline", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    stripe.hooks.slowCharge = true;
    stripe.hooks.inProgressAnswers = 99;
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-slow0003" });
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.json)).toMatch(/not known yet/);
    expect(s.raw("a1").card_charge).toMatchObject({ status: "pending" });
    const again = await s.charge("a1", { useSavedMethod: true, requestId: "req-slow0004" });
    expect(again.status).toBe(409);
    expect(stripe.taken()).toBe(10000);
  }, 10000);

  it("the portal's charge for several invoices too", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    stripe.hooks.slowCharge = true;
    stripe.hooks.inProgressAnswers = 1;
    const res = await s.payMany([s.tokens.a1, s.tokens.a2], "req-slow0005");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect((await s.payMany([s.tokens.a1, s.tokens.a2], "req-slow0006")).status).toBe(409);
    expect(stripe.taken()).toBe(35050);
  }, 10000);

  it("AutoPay: not told 'wasn't charged' for a charge Stripe is still making", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    stripe.hooks.slowCharge = true;
    stripe.hooks.inProgressAnswers = 99;
    const result = await autoBillInvoice(s.t.db, { secretKey: "sk_test_races" } as never, "a1", {
      attempt: 1,
    });
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result)).toMatch(/not known yet/);
    // Still pending: no pay link, no automatic retry, until Stripe says.
    expect(autoBillStateOf(s.inv("a1"))?.status).toBe("pending");
  }, 10000);
});

describe("Charges left 'not known yet' are settled with Stripe (#659, second round)", () => {
  const leavePending = (s: Awaited<ReturnType<typeof setup>>, requestId: string, ago: number) =>
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: {
          ...s.raw("a1"),
          card_charge: {
            status: "pending",
            requestId,
            card: "Visa ending 4242",
            method: "card",
            amount: "100.00",
            paymentIntentId: null,
            at: new Date(Date.now() - ago).toISOString(),
          },
        },
      })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
  const deps = (s: Awaited<ReturnType<typeof setup>>) => ({
    db: s.t.db,
    sqlite: s.t.sqlite,
    services: s.t.services,
    stripe: { secretKey: "sk_test_races" } as never,
  });

  it("the alarm finds a charge that went through by its request id and records it", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.intents.set("pi_lost", {
      id: "pi_lost",
      object: "payment_intent",
      amount: 10000,
      currency: "usd",
      customer: "cus_acme",
      created: Math.floor(Date.now() / 1000) - 20 * 60,
      status: "succeeded",
      metadata: {
        freshbos_kind: "virtual_terminal",
        invoice_source_id: "a1",
        saved_method: "1",
        payment_method_type: "card",
        request_id: "req-lost0001",
      },
    });
    leavePending(s, "req-lost0001", 20 * 60 * 1000);
    await runSavedChargeReconcileStep(deps(s));
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.raw("a1").card_charge).toBeUndefined();
  });

  it("the alarm clears one Stripe never got, after an hour, and the invoice can be paid", async () => {
    const s = await setup();
    fakeStripe();
    leavePending(s, "req-lost0002", 20 * 60 * 1000);
    // Too soon to tell (Stripe's search lags): it waits.
    await runSavedChargeReconcileStep(deps(s));
    expect(s.raw("a1").card_charge).toMatchObject({ status: "pending" });
    await runSavedChargeReconcileStep(deps(s), {
      now: Date.now() + SAVED_CHARGE_GIVE_UP_MS,
    });
    expect(s.raw("a1").card_charge).toBeUndefined();
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  });

  it("Check with Stripe never clears one Stripe may still be making (#659, third round)", async () => {
    const s = await setup();
    fakeStripe();
    // Just after "not known yet": not found, but too soon to say it was never made.
    leavePending(s, "req-lost0003", 60 * 1000);
    const soon = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(soon.status, JSON.stringify(soon.json)).toBe(200);
    expect(soon.json.outcome).toBe("waiting");
    expect(isInvoicePayable(s.inv("a1"))).toBe(false);
    // Stripe said it was still making it (409): never cleared for not being found.
    leavePending(s, "req-lost0004", 30 * 60 * 1000);
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: { ...s.raw("a1"), card_charge: { ...s.raw("a1").card_charge, stripeHasIt: true } },
      })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    expect((await s.t.request("POST", "/api/invoices/a1/charge/pending")).json.outcome).toBe(
      "waiting",
    );
    // After the window, with no such charge in Stripe: cleared.
    leavePending(s, "req-lost0005", 20 * 60 * 1000);
    const later = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(later.json.outcome).toBe("cleared");
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  });

  it("finds the charge by listing the customer's PaymentIntents, not Search", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    // Made, but the answer is lost and the same key answers 409 to every try.
    stripe.hooks.slowCharge = true;
    stripe.hooks.inProgressAnswers = 99;
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-list0001" });
    expect(res.status).toBe(502);
    expect(s.raw("a1").card_charge).toMatchObject({ stripeHasIt: true, customerId: "cus_acme" });
    // Pressing Check with Stripe at once: Stripe has it, so it's found and recorded.
    const check = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(check.json.outcome).toBe("recorded");
    expect(s.paymentsOf("a1")).toHaveLength(1);
    // Nothing more can be charged.
    expect((await s.charge("a1", { useSavedMethod: true, requestId: "req-list0002" })).status).toBe(
      409,
    );
    expect(stripe.taken()).toBe(10000);
  }, 10000);
});

describe("A PayPal capture whose answer is lost (#659, second round)", () => {
  const turnOnPayPal = async (s: Awaited<ReturnType<typeof setup>>) => {
    const saved = await s.t.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripePublishableKey: "pk_test_races",
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "client-secret",
      paypalWebhookId: "WH-1",
      paypalSandbox: true,
    });
    expect(saved.status).toBe(200);
  };
  const start = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal`,
      {},
      {
        "CF-Connecting-IP": nextIp(),
      },
    );
  const capture = (s: Awaited<ReturnType<typeof setup>>, orderId: string) =>
    s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal-capture`,
      { orderId },
      { "CF-Connecting-IP": nextIp() },
    );

  it("is asked again with the same request id: recorded once, not paid twice", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await turnOnPayPal(s);
    GATEWAY_TIMEOUT_MS.paypal = 50;
    const order = await start(s);
    stripe.paypalOrders.get(order.json.orderId)!.status = "APPROVED";
    stripe.hooks.paypalHang = 1;
    const res = await capture(s, order.json.orderId);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    // Paying again with PayPal is refused.
    expect((await start(s)).status).toBe(409);
    expect(stripe.paypalTaken()).toBe(10000);
  }, 10000);

  it("still unknown: the invoice is held until the reconcile step reads the order", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await turnOnPayPal(s);
    GATEWAY_TIMEOUT_MS.paypal = 50;
    const order = await start(s);
    stripe.paypalOrders.get(order.json.orderId)!.status = "APPROVED";
    stripe.hooks.paypalHang = 3;
    const res = await capture(s, order.json.orderId);
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.json)).toMatch(/not known yet/);
    // Held: no new PayPal order, no Checkout, no Charge Card.
    expect(isInvoicePayable(s.inv("a1"))).toBe(false);
    expect((await start(s)).status).toBe(409);
    expect((await s.shareCheckout(s.tokens.a1)).status).toBe(409);
    expect((await s.charge("a1", { useSavedMethod: true, requestId: "req-pp-held1" })).status).toBe(
      409,
    );
    // The alarm reads the order back: captured, recorded once.
    await runPayPalReconcileStep(
      {
        db: s.t.db,
        sqlite: s.t.sqlite,
        services: s.t.services,
        paypal: getPayPalConfig(s.t.services),
      },
      { now: Date.now() + 60 * 60 * 1000 },
    );
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(stripe.paypalTaken()).toBe(10000);
    expect(stripe.taken()).toBe(0);
  }, 10000);
});

describe("Stripe's smallest charge (#764)", () => {
  it("a Checkout Stripe refuses as too small says so (400), not 'try again later'", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.hooks.amountTooSmall = true;
    const res = await s.shareCheckout(s.tokens.a1);
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ code: "amount_too_small" });
    expect(JSON.stringify(res.json)).toMatch(/smallest amount/);
  });

  it("the pay page's smallest partial amount is Stripe's: ¥50, not ¥0.50", async () => {
    const s = await setup();
    fakeStripe();
    writeSettingsSection(s.t.db, "payment-options", { allowPartial: true });
    const token = s.invoice("j1", "10000", "JPY");
    const page = await s.t.request("GET", `/api/public/invoices/${token}`);
    expect(JSON.stringify(page.json)).toMatch(/"minimum":"50(\.00)?"/);
    const res = await s.t.request(
      "POST",
      `/api/public/invoices/${token}/checkout`,
      { amount: "1" },
      { "CF-Connecting-IP": nextIp() },
    );
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ code: "invalid_amount" });
  });

  it("Charge Card refuses $0.49 before Stripe is asked", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.charge("a1", {
      amount: "0.49",
      useSavedMethod: true,
      requestId: "req-min00001",
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toMatch(/less than \$?0\.50/);
    expect(stripe.intents.size).toBe(0);
  });
});

describe("AutoPay's owner email while a charge is being confirmed (#659, third round)", () => {
  it("says it's being confirmed, not that it didn't go through, and doesn't offer the pay link", async () => {
    const s = await setup();
    configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m@example.com>" })) });
    writeSettingsSection(s.t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    stripe.hooks.slowCharge = true;
    stripe.hooks.inProgressAnswers = 99;
    const events: Array<[string, Record<string, unknown>]> = [];
    await autoBillInvoice(s.t.db, { secretKey: "sk_test_races" } as never, "a1", {
      attempt: 1,
      recordEvent: (type, source, payload) => {
        events.push([type, payload]);
        s.t.services.recordEvent(type, source, payload);
      },
    });
    const failed = events.find(([t]) => t === "invoice.autobill_failed")!;
    expect(failed[1].unknown).toBe(true);
    const mails = s.t.db
      .select()
      .from(schema.notificationEmails)
      .all()
      .filter((m) => m.kind === "payment_failed");
    expect(mails.length).toBeGreaterThan(0);
    for (const m of mails) {
      expect(m.subject).toMatch(/being confirmed/);
      expect(m.body).not.toMatch(/didn't go through|invoice's link/);
    }
    // The client isn't emailed.
    expect(
      s.t.db
        .select()
        .from(schema.notificationEmails)
        .all()
        .filter((m) => m.recipient === "client"),
    ).toHaveLength(0);
  }, 10000);
});

describe("A PayPal hold when PayPal is no longer set up (#659, third round)", () => {
  it("owners release it from the invoice", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const saved = await s.t.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripePublishableKey: "pk_test_races",
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "client-secret",
      paypalWebhookId: "WH-1",
      paypalSandbox: true,
    });
    expect(saved.status).toBe(200);
    GATEWAY_TIMEOUT_MS.paypal = 50;
    const order = await s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal`,
      {},
      {
        "CF-Connecting-IP": nextIp(),
      },
    );
    stripe.paypalOrders.get(order.json.orderId)!.status = "APPROVED";
    stripe.hooks.paypalHang = 3;
    await s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal-capture`,
      { orderId: order.json.orderId },
      { "CF-Connecting-IP": nextIp() },
    );
    expect(isInvoicePayable(s.inv("a1"))).toBe(false);
    // PayPal is removed from Settings: the reconcile step can't ask it any more.
    await s.t.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripePublishableKey: "pk_test_races",
      paypal: false,
      paypalClientId: "",
      paypalClientSecret: "",
    });
    const hold = await s.t.request("GET", "/api/invoices/a1/charge/paypal-hold");
    expect(hold.json.data).toMatchObject({ held: true, paypalConfigured: false });
    const released = await s.t.request("POST", "/api/invoices/a1/charge/paypal-hold");
    expect(released.json).toMatchObject({ released: true });
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
    expect((await s.t.request("GET", "/api/invoices/a1/charge/paypal-hold")).json.data.held).toBe(
      false,
    );
  }, 10000);
});

describe("Settling a charge whose answer was lost (#659, fourth round)", () => {
  const pending = (
    s: Awaited<ReturnType<typeof setup>>,
    extra: Record<string, unknown>,
    ago = 20 * 60 * 1000,
  ) =>
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: {
          ...s.raw("a1"),
          card_charge: {
            status: "pending",
            requestId: "req-four0001",
            card: "Visa ending 4242",
            method: "card",
            amount: "100.00",
            paymentIntentId: null,
            customerId: "cus_acme",
            at: new Date(Date.now() - ago).toISOString(),
            ...extra,
          },
        },
      })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();

  it("doesn't take another invoice's charge with the same request id for this one's", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.intents.set("pi_other", {
      id: "pi_other",
      object: "payment_intent",
      amount: 25050,
      currency: "usd",
      customer: "cus_acme",
      created: Math.floor(Date.now() / 1000) - 20 * 60,
      status: "processing",
      metadata: {
        freshbos_kind: "virtual_terminal",
        invoice_source_id: "a2",
        saved_method: "1",
        request_id: "req-four0001",
      },
    });
    pending(s, {});
    const res = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(res.json.outcome).toBe("cleared");
  });

  it("lists only around when the charge started, not up to now", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    pending(s, {}, 3 * 60 * 60 * 1000);
    await s.t.request("POST", "/api/invoices/a1/charge/pending");
    const started = Math.floor((Date.now() - 3 * 60 * 60 * 1000) / 1000);
    expect(Number(stripe.lists[0].get("created[lte]"))).toBeLessThanOrEqual(started + 6 * 60);
  });

  it("asks again with the same key: a stored error with no PaymentIntent clears it", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.hooks.storedErrors.add("freshbos-vt-saved-a1-req-four0001-10000");
    pending(s, {
      stripeHasIt: true,
      replay: { key: "freshbos-vt-saved-a1-req-four0001-10000", body: "amount=10000&currency=usd" },
    });
    const res = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(res.json.outcome).toBe("cleared");
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
    expect(stripe.taken()).toBe(0);
  });

  it("asks again with the same key: a charge Stripe made is recorded", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // Stripe has the charge under the key, but it isn't listed (made outside the window).
    const body = new URLSearchParams({
      amount: "10000",
      currency: "usd",
      customer: "cus_other",
      off_session: "true",
      confirm: "true",
      "metadata[freshbos_kind]": "virtual_terminal",
      "metadata[invoice_source_id]": "a1",
      "metadata[saved_method]": "1",
      "metadata[request_id]": "req-four0001",
    }).toString();
    pending(s, { stripeHasIt: true, replay: { key: "k-four-2", body } });
    const res = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(res.json.outcome).toBe("recorded");
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(stripe.taken()).toBe(10000);
  });
});

describe("Being confirmed, then not made: the owner hears both (#659, fourth round)", () => {
  it("emails 'being confirmed' (debit, for a bank account), then 'wasn't made' when cleared", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, "c-acme", {
      customerId: "cus_acme",
      paymentMethodId: "pm_bank",
      methodType: "us_bank_account",
      brand: null,
      last4: "6789",
      expMonth: null,
      expYear: null,
      bankName: "Acme Bank",
      mandateId: "mandate_1",
    });
    const stripe = fakeStripe();
    configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m@example.com>" })) });
    writeSettingsSection(s.t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    GATEWAY_TIMEOUT_MS.stripe = 50;
    // Stripe never answers, and keeps a 500 as the key's answer.
    for (let i = 0; i <= CHARGE_RETRY_BACKOFF_MS.length; i++)
      stripe.hold("POST", /^\/v1\/payment_intents$/);
    await autoBillInvoice(s.t.db, { secretKey: "sk_test_races" } as never, "a1", {
      attempt: 1,
      recordEvent: s.t.services.recordEvent,
    });
    const owner = () =>
      s.t.db
        .select()
        .from(schema.notificationEmails)
        .all()
        .filter((m) => m.recipient !== "client");
    expect(owner()).toHaveLength(1);
    expect(owner()[0].subject).toMatch(/being confirmed/);
    expect(owner()[0].body).toMatch(/whether the account was debited/);
    expect(owner()[0].body).not.toMatch(/card was charged/);
    // No answer at all, so it's never replayed; two hours on, Stripe lists nothing: not made.
    expect(s.raw("a1").autobill.replay ?? null).toBeNull();
    const posted = stripe.chargePosts.count;
    await runSavedChargeReconcileStep(
      {
        db: s.t.db,
        sqlite: s.t.sqlite,
        services: s.t.services,
        stripe: { secretKey: "x" } as never,
      },
      { now: Date.now() + 2 * 60 * 60 * 1000 },
    );
    expect(stripe.chargePosts.count).toBe(posted);
    expect(owner()).toHaveLength(2);
    expect(owner()[1].subject).toMatch(/automatic debit on invoice A1 wasn't made/);
  }, 10000);
});

describe("The PayPal hold with PayPal still set up (#659, fourth round)", () => {
  it("asks PayPal and records a capture that went through, instead of releasing the hold", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const saved = await s.t.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripePublishableKey: "pk_test_races",
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "client-secret",
      paypalWebhookId: "WH-1",
      paypalSandbox: true,
    });
    expect(saved.status).toBe(200);
    GATEWAY_TIMEOUT_MS.paypal = 50;
    const order = await s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal`,
      {},
      {
        "CF-Connecting-IP": nextIp(),
      },
    );
    stripe.paypalOrders.get(order.json.orderId)!.status = "APPROVED";
    stripe.hooks.paypalHang = 3;
    await s.t.request(
      "POST",
      `/api/public/invoices/${s.tokens.a1}/paypal-capture`,
      { orderId: order.json.orderId },
      { "CF-Connecting-IP": nextIp() },
    );
    expect(isInvoicePayable(s.inv("a1"))).toBe(false);
    const res = await s.t.request("POST", "/api/invoices/a1/charge/paypal-hold");
    expect(res.json).toMatchObject({ released: true, outcome: "recorded" });
    expect(s.paymentsOf("a1")).toHaveLength(1);
    // Paid: no second PayPal payment.
    expect(
      (
        await s.t.request(
          "POST",
          `/api/public/invoices/${s.tokens.a1}/paypal`,
          {},
          {
            "CF-Connecting-IP": nextIp(),
          },
        )
      ).status,
    ).toBe(409);
    expect(stripe.paypalTaken()).toBe(10000);
  }, 10000);
});

describe("The PayPal hold bar for managers (#659, fourth round)", () => {
  it("reads the hold without a 403; only owners and admins act on it", async () => {
    const s = await setup();
    fakeStripe();
    const invite = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: "casey@example.com",
      role: "manager",
    });
    expect(invite.status).toBe(201);
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    expect(
      (
        await s.t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    const read = await s.t.request("GET", "/api/invoices/a1/charge/paypal-hold");
    expect(read.status, JSON.stringify(read.json)).toBe(200);
    expect(read.json.data.held).toBe(false);
    expect((await s.t.request("POST", "/api/invoices/a1/charge/paypal-hold")).status).toBe(403);
  });
});

describe("Check with Stripe never makes a charge (#659, fifth round)", () => {
  it("a stored 500 from Stripe: the request is replayed with its key and settles it", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // Stripe answers 500 to the charge and keeps that as the key's answer.
    stripe.hooks.storedErrors.add("freshbos-vt-saved-a1-req-five0001-10000");
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-five0001" });
    expect(res.status).toBe(502);
    expect(s.raw("a1").card_charge.replay).toMatchObject({
      key: "freshbos-vt-saved-a1-req-five0001-10000",
    });
    const check = await s.t.request("POST", "/api/invoices/a1/charge/pending");
    expect(check.json.outcome).toBe("cleared");
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
    expect(stripe.taken()).toBe(0);
  });

  it("no answer at all: never replayed; cleared after the window when List finds nothing", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    GATEWAY_TIMEOUT_MS.stripe = 50;
    // Every try times out: Stripe may never have got the request.
    for (let i = 0; i <= CHARGE_RETRY_BACKOFF_MS.length; i++)
      stripe.hold("POST", /^\/v1\/payment_intents$/);
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-five0002" });
    expect(res.status).toBe(502);
    expect(s.raw("a1").card_charge.replay ?? null).toBeNull();
    const posted = stripe.chargePosts.count;
    // Right away: waiting, and nothing is sent to Stripe that could charge.
    expect((await s.t.request("POST", "/api/invoices/a1/charge/pending")).json.outcome).toBe(
      "waiting",
    );
    // After the window, with nothing listed: cleared.
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: {
          ...s.raw("a1"),
          card_charge: {
            ...s.raw("a1").card_charge,
            at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          },
        },
      })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    expect((await s.t.request("POST", "/api/invoices/a1/charge/pending")).json.outcome).toBe(
      "cleared",
    );
    expect(stripe.chargePosts.count).toBe(posted);
    expect(stripe.taken()).toBe(0);
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  }, 10000);
});

describe("QA round 9 payments (#828, #829, #830)", () => {
  it("learns the smallest JPY charge from Stripe's refusal, and offers it (#828)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    writeSettingsSection(s.t.db, "payment-options", { allowPartial: true });
    const token = s.invoice("j9", "10000", "JPY");
    stripe.hooks.amountTooSmall = true;
    const res = await s.t.request(
      "POST",
      `/api/public/invoices/${token}/checkout`,
      { amount: "55" },
      { "CF-Connecting-IP": nextIp() },
    );
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ code: "amount_too_small" });
    // ¥55 converts to about $0.49: at least ¥57 works, and the page now says so.
    const page = await s.t.request("GET", `/api/public/invoices/${token}`);
    expect(JSON.stringify(page.json)).toMatch(/"minimum":"57(\.00)?"/);
    const one = await s.t.request(
      "POST",
      `/api/public/invoices/${token}/checkout`,
      { amount: "1" },
      { "CF-Connecting-IP": nextIp() },
    );
    expect(one.status).toBe(400);
    expect(JSON.stringify(one.json)).toMatch(/between 57 and 10000\./);
  });

  it("Charge Card refuses an amount above what's due now, saying what is (#829)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.t.db
      .update(schema.invoices)
      .set({ outstanding: "30.00", paidAmount: "70.00" })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    // The dialog opened at $100.00 sends that amount, not "the balance".
    const res = await s.charge("a1", {
      amount: "100.00",
      useSavedMethod: true,
      requestId: "req-stale001",
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toMatch(/has \$?30\.00 due now/);
    expect(stripe.intents.size).toBe(0);
  });

  it("records a paid Checkout when the client comes back to the invoice, without its webhook (#830)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const co = await s.shareCheckout(s.tokens.a1);
    expect(co.status).toBe(200);
    const id = [...stripe.sessions.keys()].at(-1)!;
    stripe.payCheckout(id);
    // Back from Checkout's success page: no webhook came.
    await s.t.request("GET", `/api/public/invoices/${s.tokens.a1}`);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    // Again: once.
    await s.t.request("GET", `/api/public/invoices/${s.tokens.a1}`);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });
});

describe("Only a 500 or a 409 in progress is evidence Stripe got the charge (#659, sixth round)", () => {
  it("a 503 Stripe never acted on: not replayed; cleared after the window, no new charge", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.hooks.unavailable = 99;
    const res = await s.charge("a1", { useSavedMethod: true, requestId: "req-six00001" });
    expect(res.status).toBe(502);
    expect(s.raw("a1").card_charge.replay ?? null).toBeNull();
    stripe.hooks.unavailable = 0;
    const posted = stripe.chargePosts.count;
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: {
          ...s.raw("a1"),
          card_charge: {
            ...s.raw("a1").card_charge,
            at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          },
        },
      })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    expect((await s.t.request("POST", "/api/invoices/a1/charge/pending")).json.outcome).toBe(
      "cleared",
    );
    expect(stripe.chargePosts.count).toBe(posted);
    expect(stripe.taken()).toBe(0);
  });

  it("a bank debit's 'being confirmed' says 'debited', and 'wasn't made' names the invoice", async () => {
    const s = await setup();
    storeSavedCard(s.t.db, "c-acme", {
      customerId: "cus_acme",
      paymentMethodId: "pm_bank",
      methodType: "us_bank_account",
      brand: null,
      last4: "6789",
      expMonth: null,
      expYear: null,
      bankName: "Acme Bank",
      mandateId: "mandate_1",
    });
    const stripe = fakeStripe();
    stripe.hooks.unavailable = 99;
    const result = await autoBillInvoice(s.t.db, { secretKey: "sk_test_races" } as never, "a1", {
      attempt: 1,
      recordEvent: s.t.services.recordEvent,
    });
    expect(JSON.stringify(result)).toMatch(/whether the account was debited/);
    stripe.hooks.unavailable = 0;
    await runSavedChargeReconcileStep(
      {
        db: s.t.db,
        sqlite: s.t.sqlite,
        services: s.t.services,
        stripe: { secretKey: "x" } as never,
      },
      { now: Date.now() + 2 * 60 * 60 * 1000 },
    );
    const cleared = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .find((e) => e.type === "invoice.saved_charge_cleared");
    expect((cleared!.payloadJson as Record<string, unknown>).invoiceNumber).toBe("A1");
  });
});
