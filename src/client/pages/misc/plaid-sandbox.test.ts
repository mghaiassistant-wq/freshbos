import { describe, expect, it } from "vite-plus/test";
import { PLAID_SANDBOX_BANKS } from "./plaid-sandbox";

describe("Plaid sandbox banks", () => {
  it("uses Plaid's ids for each institution", () => {
    const byLabel = Object.fromEntries(PLAID_SANDBOX_BANKS.map((b) => [b.label, b.value]));
    expect(byLabel["Tattersall Federal Credit Union (US)"]).toBe("ins_109510");
    expect(byLabel["Tartan Bank (US)"]).toBe("ins_109511");
    expect(new Set(PLAID_SANDBOX_BANKS.map((b) => b.value)).size).toBe(PLAID_SANDBOX_BANKS.length);
  });
});
