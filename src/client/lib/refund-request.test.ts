import { describe, expect, it } from "vite-plus/test";
import { currencySymbol } from "../components/inputs";
import { ApiError } from "./api";
import {
  forgetRefundRequest,
  pendingRefundRequest,
  refundOutcomeUnknown,
  rememberRefundRequest,
} from "./refund-request";

function memoryStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe("refund request ids", () => {
  it("keeps an unanswered attempt's id per payment until it's forgotten", () => {
    const store = memoryStore();
    expect(pendingRefundRequest("pay-1", store)).toBeNull();
    rememberRefundRequest("pay-1", "req-aaaa1111", store);
    expect(pendingRefundRequest("pay-1", store)).toBe("req-aaaa1111");
    expect(pendingRefundRequest("pay-2", store)).toBeNull();
    forgetRefundRequest("pay-1", store);
    expect(pendingRefundRequest("pay-1", store)).toBeNull();
  });

  it("treats a lost or proxy-mangled response as unknown, and Freshbos' answers as final", () => {
    expect(refundOutcomeUnknown(new TypeError("Failed to fetch"))).toBe(true);
    expect(refundOutcomeUnknown(new ApiError(502, "Bad gateway", "<html>502</html>"))).toBe(true);
    expect(refundOutcomeUnknown(new ApiError(502, "x", { ok: false, uncertain: true }))).toBe(true);
    expect(refundOutcomeUnknown(new ApiError(502, "x", { ok: false, uncertain: false }))).toBe(
      false,
    );
    expect(refundOutcomeUnknown(new ApiError(500, "x", { ok: false, error: "boom" }))).toBe(true);
    expect(refundOutcomeUnknown(new ApiError(400, "x", { ok: false, error: "Too much" }))).toBe(
      false,
    );
    expect(refundOutcomeUnknown(new ApiError(409, "x", "Conflict"))).toBe(false);
  });
});

describe("money field symbol", () => {
  it("shows an unambiguous symbol for a currency other than the business's", () => {
    expect(currencySymbol("CAD", "USD", "en-US")).toBe("CA$");
    expect(currencySymbol("USD", "USD", "en-US")).toBe("$");
    expect(currencySymbol("CAD", "CAD", "en-CA")).toBe("$");
    expect(currencySymbol("USD", "CAD", "en-CA")).toBe("US$");
  });
});
