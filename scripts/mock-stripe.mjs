#!/usr/bin/env node
/**
 * A fake Stripe API for the end-to-end tests (and for trying online payments on your machine without
 * a Stripe account). Test tooling only: Freshbos itself never runs this. All data is in memory.
 *
 *   node scripts/mock-stripe.mjs [port] [--webhook-url=URL] [--webhook-secret=whsec_...]
 *
 * Defaults: port 4392, webhooks to http://localhost:4391/api/webhooks/stripe signed with
 * whsec_e2e_mock_stripe (MOCK_STRIPE_WEBHOOK_URL and STRIPE_WEBHOOK_SECRET also set them).
 *
 * Point a development Worker at it (honoured ONLY when ENVIRONMENT=development; production always
 * talks to https://api.stripe.com):
 *
 *   # .dev.vars
 *   ENVIRONMENT=development
 *   STRIPE_API_BASE_URL=http://localhost:4392
 *   STRIPE_SECRET_KEY=sk_test_mock
 *   STRIPE_WEBHOOK_SECRET=whsec_e2e_mock_stripe
 *
 * The endpoints Freshbos calls (src/server/stripe.ts):
 *   POST /v1/checkout/sessions, GET /v1/checkout/sessions/:id, POST /v1/checkout/sessions/:id/expire
 *   POST /v1/payment_intents, GET /v1/payment_intents/:id, POST /v1/payment_intents/:id/cancel
 *   POST /v1/customers, GET /v1/customers/:id
 *   GET /v1/payment_methods/:id, POST /v1/payment_methods/:id/detach
 *   GET /v1/setup_intents/:id
 *   POST /v1/refunds, GET /v1/refunds?payment_intent=pi_...
 *   GET /v1/balance_transactions/:id (a charge's fee: 2.9% + 30 minor units)
 *   GET /v1/account (a US account), GET /v1/country_specs/:country (its currencies: no KWD, like a
 *   test account that can't charge three-decimal currencies)
 * Requests need `Authorization: Bearer sk_test_...` (or rk_test_), and an `Idempotency-Key` replays
 * the first answer, like Stripe.
 *
 * The hosted Checkout page is GET /checkout/:id: "Pay" completes the session (a card saved on a
 * customer when the session asked for it), sends a signed `checkout.session.completed` webhook and
 * then redirects to the session's success_url; "Cancel" goes to its cancel_url.
 *
 * Test controls (not Stripe API):
 *   GET  /__mock/health                       ready check
 *   GET  /__mock/state                        everything the mock holds, as JSON
 *   POST /__mock/checkout/:id/pay             what the Pay button does, answering JSON
 *                                             ({ "webhook": false }: Stripe's webhook never arrives)
 *   POST /__mock/payment_intents/:id/succeed  a PaymentIntent confirmed in the browser (Stripe.js)
 *   POST /__mock/refunds                      a refund made in the Stripe dashboard
 *                                             ({ payment_intent, amount? }), with its webhooks
 *   POST /__mock/webhook                      sends { type, object } as a signed event
 *   POST /__mock/decline                      { payment_method } is declined from now on
 *                                             ({ payment_method, decline: false } accepts it again)
 *
 * A PaymentIntent confirmed off-session (AutoPay) succeeds and sends `payment_intent.succeeded`,
 * unless its payment method is pm_card_chargeDeclined or was declined through /__mock/decline.
 */
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const PORT = Number(args.find((a) => /^\d+$/.test(a)) ?? process.env.PORT ?? 4392);
const SELF = `http://localhost:${PORT}`;
const WEBHOOK_URL =
  option("webhook-url") ??
  process.env.MOCK_STRIPE_WEBHOOK_URL ??
  "http://localhost:4391/api/webhooks/stripe";
const WEBHOOK_SECRET =
  option("webhook-secret") ?? process.env.STRIPE_WEBHOOK_SECRET ?? "whsec_e2e_mock_stripe";

const db = {
  checkoutSessions: new Map(),
  paymentIntents: new Map(),
  customers: new Map(),
  paymentMethods: new Map(),
  setupIntents: new Map(),
  refunds: new Map(),
  events: [],
};
const idempotent = new Map();
const declined = new Set(["pm_card_chargeDeclined"]);

const now = () => Math.floor(Date.now() / 1000);
const newId = (prefix) => `${prefix}_mock${randomBytes(9).toString("hex")}`;

// ---------------------------------------------------------------------------------------------
// Request parsing: Stripe's form encoding (a[b][c]=v, a[]=v) into nested objects.
// ---------------------------------------------------------------------------------------------

function parseForm(text) {
  const out = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const m = /^([^[]+)(.*)$/.exec(key);
    if (!m) continue;
    const path = [m[1]];
    for (const seg of m[2].matchAll(/\[([^\]]*)\]/g)) path.push(seg[1]);
    let node = out;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i];
      const nextIsArray = path[i + 1] === "" || /^\d+$/.test(path[i + 1]);
      if (node[seg] === undefined) node[seg] = nextIsArray ? [] : {};
      node = node[seg];
    }
    const last = path[path.length - 1];
    if (last === "" && Array.isArray(node)) node.push(value);
    else node[last] = value;
  }
  return out;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

// ---------------------------------------------------------------------------------------------
// Webhooks: signed like Stripe (`Stripe-Signature: t=...,v1=HMAC-SHA256(secret, "t.body")`).
// ---------------------------------------------------------------------------------------------

async function sendWebhook(type, object) {
  const event = {
    id: newId("evt"),
    object: "event",
    api_version: "2024-06-20",
    created: now(),
    livemode: false,
    type,
    data: { object },
  };
  db.events.push(event);
  const body = JSON.stringify(event);
  const t = now();
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${t},v1=${signature}` },
      body,
    });
    const text = await res.text();
    console.log(`webhook ${type} → ${res.status}`);
    return { status: res.status, body: text, event };
  } catch (err) {
    console.error(`webhook ${type} failed: ${err instanceof Error ? err.message : err}`);
    return { status: 0, body: String(err), event };
  }
}

/** Sends after the current response, like Stripe's webhooks arriving shortly after an API call. */
function sendWebhookSoon(type, object, delayMs = 250) {
  setTimeout(() => void sendWebhook(type, object), delayMs);
}

// ---------------------------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------------------------

function makeCustomer(params = {}) {
  const customer = {
    id: newId("cus"),
    object: "customer",
    created: now(),
    email: params.email ?? null,
    name: params.name ?? null,
    metadata: params.metadata ?? {},
  };
  db.customers.set(customer.id, customer);
  return customer;
}

function makeCard(customerId) {
  const pm = {
    id: newId("pm"),
    object: "payment_method",
    type: "card",
    created: now(),
    customer: customerId ?? null,
    card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: new Date().getFullYear() + 3 },
  };
  db.paymentMethods.set(pm.id, pm);
  return pm;
}

function refundedOf(intentId) {
  let sum = 0;
  for (const r of db.refunds.values())
    if (r.payment_intent === intentId && (r.status === "succeeded" || r.status === "pending"))
      sum += r.amount;
  return sum;
}

function chargeOf(pi) {
  if (pi.status !== "succeeded") return null;
  const refunded = refundedOf(pi.id);
  const pm = pi.payment_method ? db.paymentMethods.get(pi.payment_method) : null;
  return {
    id: pi.latest_charge,
    object: "charge",
    amount: pi.amount,
    amount_refunded: refunded,
    refunded: refunded >= pi.amount,
    currency: pi.currency,
    payment_intent: pi.id,
    customer: pi.customer,
    status: "succeeded",
    payment_method: pi.payment_method,
    payment_method_details: pm ? { type: pm.type, [pm.type]: { ...pm[pm.type] } } : null,
    balance_transaction: `txn_${pi.latest_charge.slice(3)}`,
  };
}

/** A charge's balance transaction: Stripe's fee, made up as 2.9% + 30 minor units. */
function balanceTransactionOf(pi) {
  const fee = Math.round(pi.amount * 0.029) + 30;
  return {
    id: `txn_${pi.latest_charge.slice(3)}`,
    object: "balance_transaction",
    amount: pi.amount,
    currency: pi.currency,
    fee,
    net: pi.amount - fee,
    source: pi.latest_charge,
    type: "charge",
  };
}

function makePaymentIntent(params) {
  const pi = {
    id: newId("pi"),
    object: "payment_intent",
    created: now(),
    amount: Number(params.amount),
    currency: String(params.currency ?? "usd").toLowerCase(),
    customer: params.customer ?? null,
    description: params.description ?? null,
    metadata: params.metadata ?? {},
    payment_method: params.payment_method ?? null,
    payment_method_types: params.payment_method_types ?? ["card"],
    setup_future_usage: params.setup_future_usage ?? null,
    status: "requires_payment_method",
    latest_charge: null,
    client_secret: null,
  };
  pi.client_secret = `${pi.id}_secret_${randomBytes(6).toString("hex")}`;
  db.paymentIntents.set(pi.id, pi);
  return pi;
}

function succeed(pi) {
  pi.status = "succeeded";
  pi.amount_received = pi.amount;
  pi.latest_charge = newId("ch");
  if (!pi.payment_method) pi.payment_method = makeCard(pi.customer).id;
  const pm = db.paymentMethods.get(pi.payment_method);
  if (pm && pi.customer && pi.setup_future_usage) pm.customer = pi.customer;
  return pi;
}

/** A PaymentIntent as the API returns it, with `expand[]` honoured for payment_method and latest_charge. */
function intentJson(pi, expand = []) {
  const out = { ...pi };
  if (expand.includes("payment_method") && pi.payment_method)
    out.payment_method = db.paymentMethods.get(pi.payment_method) ?? pi.payment_method;
  if (expand.includes("latest_charge") && pi.latest_charge) out.latest_charge = chargeOf(pi);
  if (expand.includes("latest_charge.balance_transaction") && pi.status === "succeeded")
    out.latest_charge = { ...chargeOf(pi), balance_transaction: balanceTransactionOf(pi) };
  return out;
}

function setupIntentJson(si, expand = []) {
  const out = { ...si };
  if (expand.some((e) => e === "payment_method" || e.endsWith("setup_intent.payment_method")))
    out.payment_method = db.paymentMethods.get(si.payment_method) ?? si.payment_method;
  return out;
}

function sessionJson(session, expand = []) {
  const out = { ...session };
  if (expand.includes("payment_intent") && session.payment_intent) {
    const pi = db.paymentIntents.get(session.payment_intent);
    if (pi) out.payment_intent = intentJson(pi);
  }
  if (expand.some((e) => e.startsWith("setup_intent")) && session.setup_intent) {
    const si = db.setupIntents.get(session.setup_intent);
    if (si) out.setup_intent = setupIntentJson(si, expand);
  }
  return out;
}

/** Completes a Checkout Session the way paying on Stripe's page does, and sends its webhook. */
async function completeCheckout(session, { webhook = true } = {}) {
  if (session.status !== "open") return { error: `This session is ${session.status}.` };
  const saveCard =
    session.mode === "setup" || session.payment_intent_data?.setup_future_usage === "off_session";
  let customer = session.customer;
  if (!customer && (saveCard || session.customer_creation === "always"))
    customer = makeCustomer({ email: session.customer_email, metadata: {} }).id;
  session.customer = customer ?? null;
  const pm = makeCard(saveCard ? customer : null);
  if (session.mode === "setup") {
    const si = {
      id: newId("seti"),
      object: "setup_intent",
      created: now(),
      customer,
      payment_method: pm.id,
      status: "succeeded",
      usage: "off_session",
      metadata: session.setup_intent_data?.metadata ?? session.metadata ?? {},
      mandate: null,
    };
    db.setupIntents.set(si.id, si);
    session.setup_intent = si.id;
  } else {
    const pi = makePaymentIntent({
      amount: session.amount_total,
      currency: session.currency,
      customer,
      metadata: session.payment_intent_data?.metadata ?? {},
      payment_method: pm.id,
      setup_future_usage: saveCard ? "off_session" : null,
    });
    succeed(pi);
    session.payment_intent = pi.id;
    session.payment_status = "paid";
  }
  session.status = "complete";
  // `webhook: false` is a webhook Stripe never delivered (the endpoint was down).
  const sent = webhook
    ? await sendWebhook("checkout.session.completed", sessionJson(session))
    : null;
  return { session, webhook: sent };
}

/** Refunds (part of) a PaymentIntent, or returns a Stripe-style error. */
function refund(params, { webhooks = true } = {}) {
  const pi = db.paymentIntents.get(String(params.payment_intent ?? ""));
  if (!pi)
    return stripeErr(404, "invalid_request_error", "No such payment_intent", "resource_missing");
  if (pi.status !== "succeeded")
    return stripeErr(400, "invalid_request_error", "This PaymentIntent has not succeeded.");
  const left = pi.amount - refundedOf(pi.id);
  const amount = params.amount !== undefined ? Number(params.amount) : left;
  if (!Number.isInteger(amount) || amount <= 0)
    return stripeErr(
      400,
      "invalid_request_error",
      "Invalid positive integer",
      "parameter_invalid_integer",
    );
  if (amount > left)
    return stripeErr(
      400,
      "invalid_request_error",
      `Refund amount (${amount}) is greater than unrefunded amount on charge (${left})`,
      "amount_too_large",
    );
  const r = {
    id: newId("re"),
    object: "refund",
    amount,
    currency: pi.currency,
    payment_intent: pi.id,
    charge: pi.latest_charge,
    created: now(),
    reason: params.reason ?? null,
    status: "succeeded",
    metadata: params.metadata ?? {},
  };
  db.refunds.set(r.id, r);
  if (webhooks) {
    sendWebhookSoon("refund.created", { ...r });
    sendWebhookSoon("charge.refunded", chargeOf(pi), 400);
  }
  return { status: 200, json: r };
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

function stripeErr(status, type, message, code) {
  return { status, json: { error: { type, message, ...(code ? { code } : {}) } } };
}
const ok = (json) => ({ status: 200, json });
const missing = (what, id) =>
  stripeErr(404, "invalid_request_error", `No such ${what}: '${id}'`, "resource_missing");

/** The currencies the mock account charges (GET /v1/country_specs/US). */
const MOCK_CURRENCIES = [
  "usd",
  "aud",
  "brl",
  "cad",
  "chf",
  "cny",
  "czk",
  "dkk",
  "eur",
  "gbp",
  "hkd",
  "huf",
  "idr",
  "ils",
  "inr",
  "isk",
  "jpy",
  "krw",
  "mxn",
  "myr",
  "nok",
  "nzd",
  "php",
  "pln",
  "ron",
  "sek",
  "sgd",
  "thb",
  "try",
  "twd",
  "ugx",
  "zar",
];

/** The Stripe API (/v1/...). */
function api(method, path, params, query) {
  const expand = query.getAll("expand[]");
  let m;
  if (method === "POST" && path === "/v1/checkout/sessions") {
    const items = Array.isArray(params.line_items) ? params.line_items : [];
    const session = {
      id: newId("cs_test"),
      object: "checkout.session",
      created: now(),
      mode: params.mode ?? "payment",
      status: "open",
      payment_status: params.mode === "setup" ? "no_payment_required" : "unpaid",
      amount_total: items.reduce(
        (sum, i) => sum + Number(i.price_data?.unit_amount ?? 0) * Number(i.quantity ?? 1),
        0,
      ),
      currency: String(params.currency ?? items[0]?.price_data?.currency ?? "usd").toLowerCase(),
      customer: params.customer ?? null,
      customer_creation: params.customer_creation ?? null,
      customer_email: params.customer_email ?? null,
      locale: params.locale ?? null,
      line_items: items,
      metadata: params.metadata ?? {},
      payment_intent_data: params.payment_intent_data ?? null,
      setup_intent_data: params.setup_intent_data ?? null,
      payment_intent: null,
      setup_intent: null,
      success_url: params.success_url,
      cancel_url: params.cancel_url,
      expires_at: now() + 24 * 3600,
      url: null,
    };
    if (!session.success_url)
      return stripeErr(400, "invalid_request_error", "Missing required param: success_url.");
    session.url = `${SELF}/checkout/${session.id}`;
    db.checkoutSessions.set(session.id, session);
    return ok(sessionJson(session));
  }
  if ((m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path)) && method === "GET") {
    const session = db.checkoutSessions.get(m[1]);
    return session ? ok(sessionJson(session, expand)) : missing("checkout.session", m[1]);
  }
  if ((m = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path)) && method === "POST") {
    const session = db.checkoutSessions.get(m[1]);
    if (!session) return missing("checkout.session", m[1]);
    if (session.status !== "open")
      return stripeErr(
        400,
        "invalid_request_error",
        `Only Checkout Sessions with a status in ["open"] can be expired. This Checkout Session has a status of "${session.status}".`,
      );
    session.status = "expired";
    session.url = null;
    return ok(sessionJson(session));
  }
  if (method === "POST" && path === "/v1/payment_intents") {
    if (!params.amount || !params.currency)
      return stripeErr(400, "invalid_request_error", "Missing required param: amount.");
    const pi = makePaymentIntent(params);
    if (params.confirm === "true") {
      if (!pi.payment_method)
        return stripeErr(400, "invalid_request_error", "A payment method is required to confirm.");
      if (declined.has(pi.payment_method)) {
        pi.status = "requires_payment_method";
        sendWebhookSoon("payment_intent.payment_failed", {
          ...pi,
          last_payment_error: { code: "card_declined", decline_code: "generic_decline" },
        });
        return {
          status: 402,
          json: {
            error: {
              type: "card_error",
              code: "card_declined",
              decline_code: "generic_decline",
              message: "Your card was declined.",
              payment_intent: { id: pi.id, status: pi.status },
            },
          },
        };
      }
      succeed(pi);
      sendWebhookSoon("payment_intent.succeeded", intentJson(pi));
    }
    return ok(intentJson(pi));
  }
  if ((m = /^\/v1\/payment_intents\/([^/]+)$/.exec(path)) && method === "GET") {
    const pi = db.paymentIntents.get(m[1]);
    return pi ? ok(intentJson(pi, expand)) : missing("payment_intent", m[1]);
  }
  if ((m = /^\/v1\/balance_transactions\/(txn_[^/]+)$/.exec(path)) && method === "GET") {
    const chargeId = `ch_${m[1].slice(4)}`;
    const pi = [...db.paymentIntents.values()].find((p) => p.latest_charge === chargeId);
    return pi ? ok(balanceTransactionOf(pi)) : missing("balance_transaction", m[1]);
  }
  if ((m = /^\/v1\/payment_intents\/([^/]+)\/cancel$/.exec(path)) && method === "POST") {
    const pi = db.paymentIntents.get(m[1]);
    if (!pi) return missing("payment_intent", m[1]);
    if (pi.status === "succeeded" || pi.status === "canceled")
      return stripeErr(
        400,
        "invalid_request_error",
        `You cannot cancel this PaymentIntent because it has a status of ${pi.status}.`,
        "payment_intent_unexpected_state",
      );
    pi.status = "canceled";
    return ok(intentJson(pi));
  }
  if (method === "POST" && path === "/v1/customers") return ok(makeCustomer(params));
  if ((m = /^\/v1\/customers\/([^/]+)$/.exec(path)) && method === "GET") {
    const c = db.customers.get(m[1]);
    return c ? ok(c) : missing("customer", m[1]);
  }
  if ((m = /^\/v1\/payment_methods\/([^/]+)$/.exec(path)) && method === "GET") {
    const pm = db.paymentMethods.get(m[1]);
    return pm ? ok(pm) : missing("payment_method", m[1]);
  }
  if ((m = /^\/v1\/payment_methods\/([^/]+)\/detach$/.exec(path)) && method === "POST") {
    const pm = db.paymentMethods.get(m[1]);
    if (!pm) return missing("payment_method", m[1]);
    if (!pm.customer)
      return stripeErr(
        400,
        "invalid_request_error",
        "The payment method you provided is not attached to a customer so detachment is impossible.",
      );
    pm.customer = null;
    return ok(pm);
  }
  if ((m = /^\/v1\/setup_intents\/([^/]+)$/.exec(path)) && method === "GET") {
    const si = db.setupIntents.get(m[1]);
    return si ? ok(setupIntentJson(si, expand)) : missing("setup_intent", m[1]);
  }
  if (method === "GET" && path === "/v1/account")
    return ok({ id: "acct_mock", object: "account", country: "US", default_currency: "usd" });
  if ((m = /^\/v1\/country_specs\/([A-Z]{2})$/.exec(path)) && method === "GET")
    return ok({
      id: m[1],
      object: "country_spec",
      default_currency: "usd",
      supported_payment_currencies: MOCK_CURRENCIES,
    });
  if (method === "POST" && path === "/v1/refunds") return refund(params);
  if (method === "GET" && path === "/v1/refunds") {
    const intent = query.get("payment_intent");
    const after = query.get("starting_after");
    const limit = Math.min(Number(query.get("limit") ?? 10) || 10, 100);
    let list = [...db.refunds.values()]
      .filter((r) => !intent || r.payment_intent === intent)
      .sort((a, b) => b.created - a.created);
    if (after) list = list.slice(list.findIndex((r) => r.id === after) + 1);
    return ok({
      object: "list",
      url: "/v1/refunds",
      data: list.slice(0, limit),
      has_more: list.length > limit,
    });
  }
  return stripeErr(404, "invalid_request_error", `Unrecognized request URL (${method}: ${path}).`);
}

const escapeHtml = (s) => String(s).replaceAll(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function checkoutPage(session) {
  const amount = (session.amount_total / 100).toFixed(2);
  const lines = session.line_items
    .map((i) => `<li>${escapeHtml(i.price_data?.product_data?.name ?? "Item")}</li>`)
    .join("");
  const open = session.status === "open";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mock Stripe Checkout</title></head>
<body style="font-family:system-ui;max-width:480px;margin:40px auto">
<main>
<h1>Mock Stripe Checkout</h1>
<p>Test mode. No real card is charged.</p>
<ul>${lines}</ul>
<p>${session.mode === "setup" ? "Save a card for later payments" : `Total: <strong>${escapeHtml(session.currency.toUpperCase())} ${amount}</strong>`}</p>
${
  open
    ? `<form method="post" action="/checkout/${encodeURIComponent(session.id)}/pay"><button type="submit">${session.mode === "setup" ? "Save card" : "Pay"}</button></form>
<p><a href="${escapeHtml(session.cancel_url ?? "/")}">Cancel</a></p>`
    : `<p>This checkout session is ${escapeHtml(session.status)}.</p>`
}
</main></body></html>`;
}

function send(res, status, json) {
  // The test controls are also called from the page (a stand-in for Stripe.js in the e2e tests).
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(json));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", SELF);
  const method = req.method ?? "GET";
  const path = url.pathname;
  try {
    const raw = method === "GET" || method === "HEAD" ? "" : await readBody(req);
    let m;

    // Hosted Checkout page.
    if ((m = /^\/checkout\/([^/]+)$/.exec(path)) && method === "GET") {
      const session = db.checkoutSessions.get(m[1]);
      if (!session) return send(res, 404, { error: "No such checkout session" });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(checkoutPage(session));
    }
    if ((m = /^\/checkout\/([^/]+)\/pay$/.exec(path)) && method === "POST") {
      const session = db.checkoutSessions.get(m[1]);
      if (!session) return send(res, 404, { error: "No such checkout session" });
      const done = await completeCheckout(session);
      if (done.error) return send(res, 409, { error: done.error });
      res.writeHead(303, { Location: session.success_url });
      return res.end();
    }

    // Test controls.
    if (path === "/__mock/health") return send(res, 200, { ok: true });
    if (path === "/__mock/state" && method === "GET") {
      const dump = {};
      for (const [k, v] of Object.entries(db)) dump[k] = v instanceof Map ? [...v.values()] : v;
      return send(res, 200, dump);
    }
    if (path.startsWith("/__mock/") && method === "POST") {
      const body = raw ? JSON.parse(raw) : {};
      if ((m = /^\/__mock\/checkout\/([^/]+)\/pay$/.exec(path))) {
        const session = db.checkoutSessions.get(m[1]);
        if (!session) return send(res, 404, { error: "No such checkout session" });
        const done = await completeCheckout(session, { webhook: body.webhook !== false });
        if (done.error) return send(res, 409, { error: done.error });
        return send(res, 200, { session: sessionJson(session), webhook: done.webhook });
      }
      if ((m = /^\/__mock\/payment_intents\/([^/]+)\/succeed$/.exec(path))) {
        const pi = db.paymentIntents.get(m[1]);
        if (!pi) return send(res, 404, { error: "No such payment_intent" });
        succeed(pi);
        const webhook = await sendWebhook("payment_intent.succeeded", intentJson(pi));
        return send(res, 200, { payment_intent: intentJson(pi), webhook });
      }
      if (path === "/__mock/refunds") {
        const intent = db.paymentIntents.get(String(body.payment_intent ?? ""));
        const result = refund(
          {
            payment_intent: body.payment_intent,
            ...(body.amount !== undefined ? { amount: String(body.amount) } : {}),
          },
          { webhooks: false },
        );
        if (result.status !== 200) return send(res, result.status, result.json);
        const webhook = await sendWebhook("charge.refunded", chargeOf(intent));
        return send(res, 200, { refund: result.json, webhook });
      }
      if (path === "/__mock/webhook")
        return send(res, 200, await sendWebhook(String(body.type), body.object ?? {}));
      if (path === "/__mock/decline") {
        if (body.decline === false) declined.delete(String(body.payment_method));
        else declined.add(String(body.payment_method));
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "Unknown mock control" });
    }

    // The Stripe API.
    if (!path.startsWith("/v1/")) return send(res, 404, { error: "Not found" });
    const auth = req.headers.authorization ?? "";
    if (!/^Bearer (sk|rk)_test_\S+$/.test(auth)) {
      const e = stripeErr(
        401,
        "invalid_request_error",
        "Invalid API Key provided (mock Stripe accepts sk_test_ keys only).",
      );
      return send(res, e.status, e.json);
    }
    const key = req.headers["idempotency-key"];
    const cacheKey = typeof key === "string" && key ? `${auth} ${method} ${path} ${key}` : null;
    if (cacheKey && idempotent.has(cacheKey)) {
      const replay = idempotent.get(cacheKey);
      res.writeHead(replay.status, {
        "Content-Type": "application/json",
        "Idempotent-Replayed": "true",
      });
      return res.end(JSON.stringify(replay.json));
    }
    const params = raw ? parseForm(raw) : {};
    const result = api(method, path, params, url.searchParams);
    if (cacheKey) idempotent.set(cacheKey, result);
    console.log(`${method} ${path} → ${result.status}`);
    return send(res, result.status, result.json);
  } catch (error) {
    console.error(error);
    return send(res, 500, { error: { type: "api_error", message: "mock error" } });
  }
});

server.listen(PORT, () => console.log(`Mock Stripe API on ${SELF} (webhooks to ${WEBHOOK_URL})`));
