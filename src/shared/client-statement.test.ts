import { describe, expect, it } from "vite-plus/test";
import { computeClientStatement, computeClientStatements, endSentence } from "./client-statement";

const inv = (sourceId: string, amount: string, createDate: string, extra = {}) => ({
  sourceId,
  invoiceNumber: sourceId,
  amount,
  createDate,
  status: "sent",
  ...extra,
});

describe("computeClientStatement", () => {
  it("counts card payments, credit notes and credit refunds, and skips drafts and other currencies", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [
        inv("0001", "300.00", "2026-01-05"),
        inv("0002", "999.00", "2026-01-06", { status: "draft" }),
        inv("0003", "500.00", "2026-01-07", { currencyCode: "EUR" }),
      ],
      payments: [
        {
          sourceId: "p1",
          invoiceSourceId: "0001",
          amount: "100.00",
          date: "2026-01-10",
          type: "Credit Card",
        },
        // Applying a credit moves credit the statement already counted.
        {
          sourceId: "p2",
          invoiceSourceId: "0001",
          amount: "40.00",
          date: "2026-01-12",
          type: "Credit",
          fromCredit: true,
        },
      ],
      credits: [
        {
          sourceId: "c1",
          creditNumber: "C1",
          creditType: "credit",
          amount: "40.00",
          date: "2026-01-11",
          rawJson: { refunds: [] },
        },
        {
          sourceId: "c2",
          creditNumber: "C2",
          creditType: "credit",
          amount: "25.00",
          date: "2026-01-11",
          rawJson: { refunds: [{ id: "r1", amount: "5.00", date: "2026-01-20" }] },
        },
        {
          sourceId: "c3",
          creditNumber: "C3",
          amount: "70.00",
          date: "2026-01-11",
          status: "draft",
        },
      ],
    });
    expect(st.rows.map((r) => [r.kind, r.balanceMinor])).toEqual([
      ["invoice", 30000],
      ["payment", 20000],
      ["credit_note", 16000],
      ["credit_note", 13500],
      ["credit_refund", 14000],
    ]);
    expect(st).toMatchObject({
      invoicedMinor: 30000,
      paidMinor: 10000,
      creditedMinor: 6000,
      closingMinor: 14000,
    });
  });

  it("brings earlier activity forward and leaves out later activity", () => {
    const st = computeClientStatement({
      currency: "USD",
      start: "2026-02-01",
      end: "2026-02-28",
      invoices: [
        inv("0001", "100.00", "2026-01-15"),
        inv("0002", "50.00", "2026-02-10"),
        inv("0003", "70.00", "2026-03-01"),
      ],
      payments: [{ sourceId: "p1", amount: "30.00", date: "2026-02-20", type: "Cash" }],
      credits: [],
    });
    expect(st).toMatchObject({
      start: "2026-02-01",
      end: "2026-02-28",
      openingMinor: 10000,
      invoicedMinor: 5000,
      paidMinor: 3000,
      closingMinor: 12000,
    });
    expect(st.rows.map((r) => r.balanceMinor)).toEqual([15000, 12000]);
  });

  it("ignores a period that isn't a date", () => {
    const st = computeClientStatement({
      currency: "USD",
      start: "nope",
      invoices: [inv("0001", "100.00", "2026-01-15")],
      payments: [],
      credits: [],
    });
    expect(st.start).toBeNull();
    expect(st.closingMinor).toBe(10000);
  });
});

describe("endSentence", () => {
  it("doesn't double a period", () => {
    expect(`${endSentence("Statement of Account for Acme Inc.")} Please pay.`).toBe(
      "Statement of Account for Acme Inc. Please pay.",
    );
    expect(endSentence("Statement of Account for Acme")).toBe("Statement of Account for Acme.");
  });
});

describe("online payments kept as credit, and other currencies", () => {
  it("counts a payment for a deleted invoice (kept as credit) as received", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [
        inv("0001", "100.00", "2026-01-05"),
        inv("0002", "45.00", "2026-01-06", { visibilityState: 1 }),
      ],
      payments: [],
      credits: [
        {
          sourceId: "c11",
          creditNumber: "0000011",
          creditType: "overpayment",
          amount: "45.00",
          date: "2026-01-08",
          description: "Stripe payment for deleted invoice #0002 (pi_test)",
          rawJson: {
            unapplied_payment: {
              gateway: "Stripe",
              invoice_number: "0002",
              invoice_source_id: "0002",
            },
          },
        },
      ],
    });
    expect(st.paidMinor).toBe(4500);
    expect(st.closingMinor).toBe(5500);
    expect(st.rows.map((r) => [r.kind, r.method, r.creditMinor])).toEqual([
      ["invoice", null, 0],
      ["payment", "Stripe", 4500],
    ]);
  });

  it("gives each other currency its own statement, the client's currency first", () => {
    const [cad, eur, usd, ...rest] = computeClientStatements({
      currency: "CAD",
      invoices: [
        inv("0001", "100.00", "2026-01-05"),
        inv("0002", "50.00", "2026-01-06", { currencyCode: "USD" }),
        inv("0003", "20.00", "2026-01-07", { currencyCode: "EUR" }),
        inv("0004", "70.00", "2026-01-07", { currencyCode: "GBP", status: "draft" }),
      ],
      payments: [
        // Stored without a currency: the client's own, never on another currency's statement.
        { sourceId: "p1", invoiceSourceId: "0001", amount: "30.00", date: "2026-01-10" },
        {
          sourceId: "p2",
          invoiceSourceId: "0002",
          amount: "50.00",
          date: "2026-01-10",
          currencyCode: "USD",
        },
      ],
      credits: [],
    });
    expect(rest).toEqual([]);
    expect([cad.currency, cad.closingMinor, cad.rows.length]).toEqual(["CAD", 7000, 2]);
    expect([eur.currency, eur.closingMinor]).toEqual(["EUR", 2000]);
    expect([usd.currency, usd.closingMinor, usd.paidMinor]).toEqual(["USD", 0, 5000]);
  });
});
