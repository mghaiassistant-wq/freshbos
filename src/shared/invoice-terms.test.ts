import { describe, expect, it } from "vite-plus/test";
import {
  clientPaymentTermsDays,
  defaultInvoiceDueDate,
  effectivePaymentTermsDays,
  normalizePaymentTermsDays,
  paymentTermsLabel,
} from "./invoice-terms";

describe("defaultInvoiceDueDate", () => {
  it("is 30 days after the issue date (net 30) unless given the terms", () => {
    expect(defaultInvoiceDueDate("2026-01-15")).toBe("2026-02-14");
    expect(defaultInvoiceDueDate("2026-12-18")).toBe("2027-01-17");
    expect(defaultInvoiceDueDate("2026-12-18", 0)).toBe("2026-12-18");
    expect(defaultInvoiceDueDate("2026-12-18", 15)).toBe("2027-01-02");
  });
});

describe("payment terms (#735)", () => {
  it("reads whole days from 0 to 365", () => {
    expect(normalizePaymentTermsDays("15")).toBe(15);
    expect(normalizePaymentTermsDays(0)).toBe(0);
    expect(normalizePaymentTermsDays("")).toBeNull();
    expect(normalizePaymentTermsDays(366)).toBeNull();
    expect(normalizePaymentTermsDays(1.5)).toBeNull();
    expect(normalizePaymentTermsDays("net")).toBeNull();
  });

  it("uses the client's terms, else the business's, else Net 30", () => {
    expect(effectivePaymentTermsDays(15, { payment_terms_days: 7 })).toBe(7);
    expect(effectivePaymentTermsDays(15, { payment_terms_days: null })).toBe(15);
    expect(effectivePaymentTermsDays(undefined, {})).toBe(30);
    expect(clientPaymentTermsDays({ payment_terms_days: 0 })).toBe(0);
    expect(paymentTermsLabel(0)).toBe("Due on receipt");
    expect(paymentTermsLabel(45)).toBe("Net 45");
  });
});
