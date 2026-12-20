/**
 * Three-decimal currencies (#460): KWD, BHD, JOD, OMR and TND amounts keep 3 decimals end to end:
 * document totals, payments, overpayment credits, client balances and the client portal, and
 * Stripe is sent ×1000 with the last digit 0.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { computeDocumentMath } from "../../shared/document-math";
import { toStripeAmount } from "../../shared/gateway-amounts";
import {
  fromThousandths,
  moneyAmountProblem,
  moneyDecimals,
  moneyScale,
  moneyText,
  toThousandths,
} from "../../shared/money";
import { getOrCreatePublicToken } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { cardChargeNote } from "./public";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup(currencyCode: string, unitCost: string, taxPercent?: number) {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", { organization: "Acme Inc.", currencyCode })
  ).json.data;
  const res = await t.request("POST", "/api/resources/invoices", {
    clientSourceId: client.sourceId,
    currencyCode,
    status: "sent",
    lines: [
      {
        name: "Work",
        qty: 1,
        unitCost,
        ...(taxPercent ? { taxName1: "VAT", taxPercent1: taxPercent } : {}),
      },
    ],
  });
  expect(res.status).toBe(201);
  return { t, client, invoice: res.json.data };
}

describe("three-decimal currencies: shared rules", () => {
  it("keeps 3 decimals for KWD, BHD, JOD, OMR and TND, and 2 elsewhere", () => {
    for (const c of ["KWD", "bhd", "JOD", "OMR", "TND"]) {
      expect(moneyDecimals(c), c).toBe(3);
      expect(moneyScale(c), c).toBe(3);
    }
    expect(moneyScale("USD")).toBe(2);
    expect(moneyScale("JPY")).toBe(2);
    expect(moneyText("10.5", "KWD")).toBe("10.500");
    expect(moneyAmountProblem("10.005", "KWD")).toBeNull();
    expect(moneyAmountProblem("10.0005", "KWD")).toMatch(/3 decimal places/);
    expect(moneyAmountProblem("10.005", "USD")).toMatch(/2 decimal places/);
  });

  it("works out a KWD document in fils: 1,234.567 + 10% tax is 1,358.024", () => {
    const m = computeDocumentMath([{ qty: 1, unitCost: "1234.567", taxRate1: 10 }], {
      currency: "KWD",
    });
    expect(m.lineMinor).toEqual([1_234_567]);
    expect(m.tax1Minor).toEqual([123_457]);
    expect(m.totalMinor).toBe(1_358_024);
  });

  it("adds 0.001 steps exactly in thousandths, and writes 2-decimal amounts as before", () => {
    let sum = 0;
    for (let i = 0; i < 1000; i++) sum += toThousandths("0.001");
    expect(fromThousandths(sum)).toBe("1.00");
    expect(fromThousandths(toThousandths("10.005") + toThousandths("0.005"))).toBe("10.01");
    expect(fromThousandths(toThousandths("10.123"))).toBe("10.123");
    expect(fromThousandths(toThousandths("1235.00"))).toBe("1235.00");
  });

  it("sends Stripe ×1000 with the last digit 0, and the portal says so", () => {
    expect(toStripeAmount("10.005", "KWD")).toBe(10_010);
    expect(toStripeAmount("10.120", "KWD")).toBe(10_120);
    expect(cardChargeNote(10_005, "KWD")).toMatch(/charges 10\.010 KWD/);
    expect(cardChargeNote(10_120, "KWD")).toBeNull();
    expect(cardChargeNote(1_001, "USD")).toBeNull();
  });
});

describe("three-decimal currencies: invoices and payments", () => {
  it("stores a KWD invoice, its tax and total with 3 decimals", async () => {
    const { invoice } = await setup("KWD", "1234.567", 10);
    expect(invoice.amount).toBe("1358.024");
    expect(invoice.outstanding).toBe("1358.024");
    expect(invoice.lines[0].amount).toBe("1234.567");
    expect(invoice.lines[0].taxAmount1).toBe("123.457");
    // USD keeps cents exactly as before.
    t!.close();
    const usd = await setup("USD", "1234.56", 10);
    expect(usd.invoice.amount).toBe("1358.02");
  });

  it("pays a KWD invoice in fils, and an overpayment of 0.001 becomes credit", async () => {
    const { t, client, invoice } = await setup("KWD", "10.005");
    expect(invoice.amount).toBe("10.005");
    const base = { invoiceSourceId: invoice.sourceId, type: "Cash", date: "2026-12-01" };
    const first = await t.request("POST", "/api/resources/payments", { ...base, amount: "4.002" });
    expect(first.status).toBe(201);
    let inv = (await t.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
    expect(inv.outstanding).toBe("6.003");
    expect(inv.paymentStatus).toBe("partial");
    const tooPrecise = await t.request("POST", "/api/resources/payments", {
      ...base,
      amount: "1.0005",
    });
    expect(tooPrecise.status).toBe(400);
    const rest = await t.request("POST", "/api/resources/payments", { ...base, amount: "6.004" });
    expect(rest.status).toBe(201);
    inv = (await t.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
    expect(inv.outstanding).toBe("0.000");
    expect(inv.paymentStatus).toBe("paid");
    const credits = (
      await t.request("GET", `/api/resources/creditNotes?clientSourceId=${client.sourceId}`)
    ).json.data as Array<Record<string, unknown>>;
    const overpayment = credits.find((c) => String(c.description).startsWith("Overpayment"));
    expect(overpayment?.amount).toBe("0.001");
    expect(overpayment?.currencyCode).toBe("KWD");
  });

  it("shows the KWD balance with 3 decimals in the client portal", async () => {
    const { t, invoice } = await setup("KWD", "10.005");
    const token = getOrCreatePublicToken(t.sqlite, "invoice", invoice.sourceId);
    const data = (await t.request("GET", `/api/public/invoices/${token}`)).json.data;
    expect(data.invoice.outstanding).toBe("10.005");
    expect(data.totals.total).toBe("10.005");
    expect(data.paymentOptions.outstanding).toBe("10.005");
    expect(data.paymentOptions.cardChargeNote).toMatch(/10\.010 KWD/);
  });
});
