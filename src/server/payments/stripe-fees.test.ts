import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { expenses, onlinePaymentOrders } from "../../db/schema";
import { getStripeCheckoutConfig } from "../ops/public-shared";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { stripeConvertedFeeNote } from "../../shared/gateway-amounts";
import { runReport } from "../repositories/reports";
import {
  allocate,
  applyStripeBalanceTransaction,
  repairConvertedStripeFees,
  repairFractionalFeeSplits,
  runStripeFeeStep,
  stripeFeesPendingAt,
} from "./stripe-fees";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type Bt = {
  id: string;
  currency: string;
  amount: number;
  fee: number;
  net: number;
  exchange_rate?: number | null;
};

/** Stripe answering PaymentIntents (with the balance transaction expanded) and balance transactions. */
function fakeStripe(intents: Record<string, Bt | null | "error">) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      calls.push(`${u.pathname}${u.search}`);
      const pi = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
      if (pi) {
        if (!(pi[1] in intents))
          return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
        const bt = intents[pi[1]];
        if (bt === "error")
          return Response.json({ error: { message: "Stripe is down" } }, { status: 500 });
        return Response.json({
          id: pi[1],
          status: "succeeded",
          latest_charge: {
            id: "ch_1",
            balance_transaction: bt ? { object: "balance_transaction", ...bt } : null,
          },
        });
      }
      const txn = /^\/v1\/balance_transactions\/([^/]+)$/.exec(u.pathname);
      if (txn) {
        const bt = Object.values(intents).find(
          (b): b is Bt => !!b && b !== "error" && b.id === txn[1],
        );
        return bt
          ? Response.json({ object: "balance_transaction", ...bt })
          : Response.json({ error: { message: "No such" } }, { status: 404 });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return calls;
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const stripe = getStripeCheckoutConfig(t.services)!;
  expect(stripe).toBeTruthy();
  const today = new Date().toISOString().slice(0, 10);
  const addOrder = (o: {
    sourceId: string;
    chargeId: string;
    amount: string;
    currency?: string;
    fee?: string | null;
    date?: string;
    gateway?: string;
    raw?: Record<string, unknown>;
  }) =>
    t.db
      .insert(onlinePaymentOrders)
      .values({
        sourceId: o.sourceId,
        paymentSourceId: `pay-${o.sourceId}`,
        invoiceSourceId: "inv-1",
        gateway: o.gateway ?? "Stripe",
        chargeId: o.chargeId,
        transactionDate: o.date ?? today,
        status: "paid",
        amount: o.amount,
        feeAmount: o.fee ?? null,
        netAmount: o.fee ? "0.00" : null,
        currencyCode: o.currency ?? "USD",
        rawJson: { payment_intent: o.chargeId, ...o.raw },
      })
      .run();
  const order = (sourceId: string) =>
    t.db
      .select()
      .from(onlinePaymentOrders)
      .where(eq(onlinePaymentOrders.sourceId, sourceId))
      .get()!;
  const webhook = (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  return { t, stripe, addOrder, order, webhook, today };
}

describe("Stripe processing fees (#447)", () => {
  it("fills fee and net from the PaymentIntent's balance transaction", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-cs_1", chargeId: "pi_1", amount: "100.00" });
    const calls = fakeStripe({
      pi_1: { id: "txn_1", currency: "usd", amount: 10000, fee: 320, net: 9680 },
    });
    const now = Date.now();
    expect(stripeFeesPendingAt(s.t.db, now)).toBe(now);
    expect(await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now })).toBeNull();
    expect(calls[0]).toContain("expand[]=latest_charge.balance_transaction");
    const o = s.order("stripe-cs_1");
    expect(o.feeAmount).toBe("3.20");
    expect(o.netAmount).toBe("96.80");
    expect(stripeFeesPendingAt(s.t.db, now)).toBeNull();
    // Idempotent: nothing left to look at.
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now });
    expect(calls).toHaveLength(1);
  });

  it("converts zero-decimal and three-decimal currencies", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-jpy", chargeId: "pi_jpy", amount: "5000", currency: "JPY" });
    s.addOrder({ sourceId: "stripe-kwd", chargeId: "pi_kwd", amount: "10.00", currency: "KWD" });
    fakeStripe({
      pi_jpy: { id: "txn_j", currency: "jpy", amount: 5000, fee: 180, net: 4820 },
      pi_kwd: { id: "txn_k", currency: "kwd", amount: 10000, fee: 320, net: 9680 },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(s.order("stripe-jpy").feeAmount).toBe("180.00");
    expect(s.order("stripe-jpy").netAmount).toBe("4820.00");
    expect(s.order("stripe-kwd").feeAmount).toBe("0.320"); // KWD keeps 3 decimals (#460)
    expect(s.order("stripe-kwd").netAmount).toBe("9.680");
  });

  it("keeps a UGX fee in whole shillings (#704)", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-ugx", chargeId: "pi_ugx", amount: "10000", currency: "UGX" });
    // Stripe counts UGX in hundredths: a 359.75 UGX fee is 35,975.
    fakeStripe({
      pi_ugx: { id: "txn_u", currency: "ugx", amount: 1_000_000, fee: 35_975, net: 964_025 },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(s.order("stripe-ugx").feeAmount).toBe("360.00");
    expect(s.order("stripe-ugx").netAmount).toBe("9640.00");
  });

  it("rounds each part of a split as by hand (#834)", () => {
    expect(allocate(1163, [4512, 5488])).toEqual([525, 638]);
    expect(allocate(478, [3000, 4000])).toEqual([205, 273]);
    expect(allocate(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(allocate(0, [1, 2])).toEqual([0, 0]);
  });

  it("splits one charge's fee across the invoices it paid", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-cs_p-0", chargeId: "pi_p", amount: "100.00" });
    s.addOrder({ sourceId: "stripe-cs_p-1", chargeId: "pi_p", amount: "50.00" });
    fakeStripe({ pi_p: { id: "txn_p", currency: "usd", amount: 15000, fee: 465, net: 14535 } });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    const a = s.order("stripe-cs_p-0");
    const b = s.order("stripe-cs_p-1");
    expect([a.feeAmount, b.feeAmount]).toEqual(["3.10", "1.55"]);
    expect([a.netAmount, b.netAmount]).toEqual(["96.90", "48.45"]);
  });

  it("converts the fee of a payment settled in another currency at Stripe's exchange rate (#476)", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-eur", chargeId: "pi_eur", amount: "100.00", currency: "EUR" });
    // 100.00 EUR settled as 108.00 USD (exchange_rate 1.08); Stripe's fee 3.43 USD.
    fakeStripe({
      pi_eur: {
        id: "txn_e",
        currency: "usd",
        amount: 10800,
        fee: 343,
        net: 10457,
        exchange_rate: 1.08,
      },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    const o = s.order("stripe-eur");
    // 3.43 / 1.08 = 3.1759… → 3.18 EUR.
    expect(o.feeAmount).toBe("3.18");
    expect(o.netAmount).toBe("96.82");
    expect((o.rawJson as any).stripe_fee).toMatchObject({
      status: "converted",
      currency: "USD",
      fee: 343,
      net: 10457,
      exchange_rate: 1.08,
    });
    expect(stripeConvertedFeeNote(o.rawJson, "EUR")).toBe(
      "Approximate: Stripe charged the fee in USD, fee 3.43 USD, net 104.57 USD, converted at 1 EUR = 1.08 USD.",
    );
    expect(stripeFeesPendingAt(s.t.db)).toBeNull();
    // The Online Payments report says the fee is approximate.
    const report = runReport(s.t.db, "online-payments", {
      start: "2000-01-01",
      end: "2999-12-31",
      currency: "EUR",
    });
    expect(report.footnotes?.join(" ")).toContain("approximate");
  });

  it("converts into a three-decimal currency and from a zero-decimal settlement currency", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-kwd", chargeId: "pi_kwd", amount: "10.000", currency: "KWD" });
    // 10 KWD settled as 4,900 JPY (1 KWD = 490 JPY). Stripe's rate maps Stripe integers: 10,000
    // (KWD, ×1000) × 0.49 = 4,900 (JPY). Fee 182 JPY → 371 KWD thousandths → 0.371 KWD.
    fakeStripe({
      pi_kwd: {
        id: "txn_k",
        currency: "jpy",
        amount: 4900,
        fee: 182,
        net: 4718,
        exchange_rate: 0.49,
      },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(s.order("stripe-kwd").feeAmount).toBe("0.371");
    expect(s.order("stripe-kwd").netAmount).toBe("9.629");
  });

  it("converts a zero-decimal charge settled in a two-decimal currency (JPY on a CAD account)", async () => {
    const s = await setup();
    s.addOrder({
      sourceId: "stripe-jpy-cad",
      chargeId: "pi_jc",
      amount: "101884",
      currency: "JPY",
    });
    // Stripe's figures for a 101,884 JPY charge settled in CAD: 101,884 × 0.891506 = 90,830 cents.
    fakeStripe({
      pi_jc: {
        id: "txn_jc",
        currency: "cad",
        amount: 90830,
        fee: 5208,
        net: 85622,
        exchange_rate: 0.891506,
      },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    const o = s.order("stripe-jpy-cad");
    // 5,208 / 0.891506 = 5,841.8 → ¥5,842 (not ¥58).
    expect(Number(o.feeAmount)).toBe(5842);
    expect(Number(o.netAmount)).toBe(96042);
    expect(stripeConvertedFeeNote(o.rawJson, "JPY")).toBe(
      "Approximate: Stripe charged the fee in CAD, fee 52.08 CAD, net 856.22 CAD, converted at 1 JPY = 0.00891506 CAD.",
    );
  });

  it("splits a shared JPY or UGX charge's fee in whole units, the rest on one invoice (#765)", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-sj-0", chargeId: "pi_sj", amount: "76000", currency: "JPY" });
    s.addOrder({ sourceId: "stripe-sj-1", chargeId: "pi_sj", amount: "3343", currency: "JPY" });
    s.addOrder({ sourceId: "stripe-su-0", chargeId: "pi_su", amount: "10000", currency: "UGX" });
    s.addOrder({ sourceId: "stripe-su-1", chargeId: "pi_su", amount: "10001", currency: "UGX" });
    s.addOrder({ sourceId: "stripe-su-2", chargeId: "pi_su", amount: "10002", currency: "UGX" });
    fakeStripe({
      // ¥709 fee charged in CAD: 632 cents at 0.891506.
      pi_sj: {
        id: "txn_sj",
        currency: "cad",
        amount: 70734,
        fee: 632,
        net: 70102,
        exchange_rate: 0.891506,
      },
      // A 1,080 UGX fee, in Stripe's hundredths.
      pi_su: { id: "txn_su", currency: "ugx", amount: 3000300, fee: 108000, net: 2892300 },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    const fees = (ids: string[]) => ids.map((id) => Number(s.order(id).feeAmount));
    const jpy = fees(["stripe-sj-0", "stripe-sj-1"]);
    const ugx = fees(["stripe-su-0", "stripe-su-1", "stripe-su-2"]);
    for (const f of [...jpy, ...ugx]) expect(Number.isInteger(f)).toBe(true);
    expect(jpy.reduce((a, b) => a + b, 0)).toBe(709);
    expect(ugx.reduce((a, b) => a + b, 0)).toBe(1080);
  });

  it("splits again a shared yen fee an older version split into fractions, and its expenses (#765)", async () => {
    const s = await setup();
    s.addOrder({
      sourceId: "stripe-old-0",
      chargeId: "pi_old",
      amount: "76000",
      currency: "JPY",
      fee: "679.13",
      raw: { fee_expense_source_id: "exp-0" },
    });
    s.addOrder({
      sourceId: "stripe-old-1",
      chargeId: "pi_old",
      amount: "3343",
      currency: "JPY",
      fee: "29.87",
      raw: { fee_expense_source_id: "exp-1" },
    });
    const corrected: Array<[string, string, string]> = [];
    expect(
      repairFractionalFeeSplits(s.t.db, (id, amount, was) => corrected.push([id, amount, was])),
    ).toBe(2);
    const fees = ["stripe-old-0", "stripe-old-1"].map((id) => Number(s.order(id).feeAmount));
    // Rounded as by hand: 679.13 and 29.87 (#834).
    expect(fees).toEqual([679, 30]);
    expect(corrected.map(([id, , was]) => [id, was])).toEqual([
      ["exp-0", "679.13"],
      ["exp-1", "29.87"],
    ]);
    // Once.
    expect(repairFractionalFeeSplits(s.t.db, () => undefined)).toBe(0);
  });

  it("uses Stripe's integer amounts when there's no exchange rate (JPY on a CAD account)", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-jpy-nr", chargeId: "pi_jn", amount: "101884", currency: "JPY" });
    fakeStripe({
      pi_jn: { id: "txn_jn", currency: "cad", amount: 90830, fee: 5208, net: 85622 },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(Number(s.order("stripe-jpy-nr").feeAmount)).toBe(5842);
  });

  it("works out again a fee converted with the old units, from Stripe's figures, once", async () => {
    const s = await setup();
    s.addOrder({
      sourceId: "stripe-jpy-old",
      chargeId: "pi_jo",
      amount: "101884",
      currency: "JPY",
      fee: "58",
      raw: {
        stripe_fee: {
          status: "converted",
          balance_transaction: "txn_jo",
          currency: "CAD",
          fee: 5208,
          net: 85622,
          exchange_rate: 0.891506,
        },
      },
    });
    const calls = fakeStripe({});
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(calls).toHaveLength(0);
    const o = s.order("stripe-jpy-old");
    expect(Number(o.feeAmount)).toBe(5842);
    expect(Number(o.netAmount)).toBe(96042);
    expect((o.rawJson as any).stripe_fee.units).toBe("stripe");
    expect(repairConvertedStripeFees(s.t.db)).toBe(0);
  });

  it("reads again a payment #473 left without a fee for its currency, and fills it", async () => {
    const s = await setup();
    s.addOrder({
      sourceId: "stripe-old-eur",
      chargeId: "pi_old_eur",
      amount: "50.00",
      currency: "EUR",
      raw: {
        stripe_fee: {
          status: "other_currency",
          balance_transaction: "txn_o",
          currency: "USD",
          fee: 190,
          net: 5210,
        },
      },
    });
    expect(stripeFeesPendingAt(s.t.db)).not.toBeNull();
    const calls = fakeStripe({
      pi_old_eur: {
        id: "txn_o",
        currency: "usd",
        amount: 5400,
        fee: 190,
        net: 5210,
        exchange_rate: 1.08,
      },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(calls).toHaveLength(1);
    expect(s.order("stripe-old-eur").feeAmount).toBe("1.76");
    expect(stripeFeesPendingAt(s.t.db)).toBeNull();
  });

  it("uses the settled amount when Stripe gives no exchange rate, and leaves no fee without either", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-a", chargeId: "pi_a", amount: "100.00", currency: "EUR" });
    s.addOrder({ sourceId: "stripe-b", chargeId: "pi_b", amount: "100.00", currency: "EUR" });
    fakeStripe({
      pi_a: { id: "txn_a", currency: "usd", amount: 10800, fee: 343, net: 10457 },
      pi_b: { id: "txn_b", currency: "usd", amount: 0, fee: 343, net: -343 },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(s.order("stripe-a").feeAmount).toBe("3.18");
    const b = s.order("stripe-b");
    expect(b.feeAmount).toBeNull();
    expect((b.rawJson as any).stripe_fee).toMatchObject({
      status: "other_currency",
      exchange_rate: null,
    });
    // Not read again in a loop.
    expect(stripeFeesPendingAt(s.t.db)).toBeNull();
  });

  it("never overwrites a fee, skips old and imported orders, and retries a missing balance transaction", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-set", chargeId: "pi_set", amount: "10.00", fee: "1.00" });
    s.addOrder({ sourceId: "stripe-old", chargeId: "pi_old", amount: "10.00", date: "2020-01-01" });
    s.addOrder({ sourceId: "98765", chargeId: "pi_imported", amount: "10.00" });
    s.addOrder({ sourceId: "stripe-wait", chargeId: "pi_wait", amount: "10.00" });
    s.addOrder({ sourceId: "stripe-down", chargeId: "pi_down", amount: "10.00" });
    const calls = fakeStripe({ pi_wait: null, pi_down: "error" });
    const now = Date.now();
    const next = await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now });
    expect(calls.map((c) => c.split("?")[0]).sort()).toEqual([
      "/v1/payment_intents/pi_down",
      "/v1/payment_intents/pi_wait",
    ]);
    expect(s.order("stripe-set").feeAmount).toBe("1.00");
    expect(s.order("stripe-wait").feeAmount).toBeNull();
    // Looked at again later, not in a loop.
    expect(next).toBeGreaterThan(now);
    expect((s.order("stripe-down").rawJson as any).stripe_fee.attempts).toBe(1);
    // After the last retry it gives up.
    let at = next!;
    for (let i = 0; i < 10 && at !== null; i++)
      at = (await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now: at })) as number;
    expect(at).toBeNull();
    expect((s.order("stripe-wait").rawJson as any).stripe_fee.status).toBe("unavailable");
  });

  it("fills the fee from charge.updated, once", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-cs_w", chargeId: "pi_w", amount: "20.00" });
    const calls = fakeStripe({
      pi_w: { id: "txn_w", currency: "usd", amount: 2000, fee: 88, net: 1912 },
    });
    const event = {
      id: "evt_1",
      type: "charge.updated",
      data: {
        object: {
          id: "ch_w",
          object: "charge",
          payment_intent: "pi_w",
          balance_transaction: "txn_w",
        },
      },
    };
    const res = await s.webhook(event);
    expect(res.status).toBe(200);
    expect(s.order("stripe-cs_w").feeAmount).toBe("0.88");
    expect(s.order("stripe-cs_w").netAmount).toBe("19.12");
    expect(calls).toEqual(["/v1/balance_transactions/txn_w"]);
    // Again: nothing to fill, Stripe isn't asked.
    expect((await s.webhook({ ...event, id: "evt_2" })).status).toBe(200);
    expect(calls).toHaveLength(1);
    // A charge Freshbos didn't record is ignored.
    await s.webhook({
      ...event,
      id: "evt_3",
      data: { object: { id: "ch_x", payment_intent: "pi_other", balance_transaction: "txn_x" } },
    });
    expect(calls).toHaveLength(1);
  });

  it("adds the fee as an expense when the business records them", async () => {
    const s = await setup();
    writeSettingsSection(s.t.db, "payment-options", { feeExpensesFrom: "2000-01-01" });
    s.addOrder({ sourceId: "stripe-cs_w", chargeId: "pi_w", amount: "20.00" });
    fakeStripe({ pi_w: { id: "txn_w", currency: "usd", amount: 2000, fee: 88, net: 1912 } });
    const object = { id: "ch_w", payment_intent: "pi_w", balance_transaction: "txn_w" };
    for (const id of ["evt_1", "evt_2"])
      expect((await s.webhook({ id, type: "charge.updated", data: { object } })).status).toBe(200);
    const recorded = s.t.db.select().from(expenses).all();
    expect(recorded.map((e) => [e.vendor, e.amount])).toEqual([["Stripe", "0.88"]]);
  });

  it("applyStripeBalanceTransaction keeps a fee set while it was being read", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-x", chargeId: "pi_x", amount: "10.00", fee: "0.50" });
    expect(
      applyStripeBalanceTransaction(s.t.db, "pi_x", {
        id: "txn_x",
        currency: "USD",
        amount: 1000,
        fee: 59,
        net: 941,
        exchangeRate: null,
      }),
    ).toBe(0);
    expect(s.order("stripe-x").feeAmount).toBe("0.50");
  });
});
