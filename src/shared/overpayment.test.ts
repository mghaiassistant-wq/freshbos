import { describe, expect, it } from "vite-plus/test";
import { splitInvoicePayments } from "./overpayment";

describe("splitInvoicePayments", () => {
  it("shows the total as paid and the rest as overpaid", () => {
    expect(splitInvoicePayments(250, 200)).toEqual({ applied: 200, overpaid: 50 });
  });
  it("leaves a partial or exact payment alone", () => {
    expect(splitInvoicePayments(40, 100)).toEqual({ applied: 40, overpaid: 0 });
    expect(splitInvoicePayments(100, 100)).toEqual({ applied: 100, overpaid: 0 });
  });
  it("works in cents", () => {
    expect(splitInvoicePayments(0.3, 0.1 + 0.2)).toEqual({ applied: 0.3, overpaid: 0 });
    expect(splitInvoicePayments(10.01, 10)).toEqual({ applied: 10, overpaid: 0.01 });
  });
});
