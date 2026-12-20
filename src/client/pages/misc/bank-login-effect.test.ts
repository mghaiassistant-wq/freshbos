import { describe, expect, it } from "vite-plus/test";
import { loginEffect } from "./bank-login-effect";

describe("loginEffect", () => {
  it("says the login stays while other accounts use it, and is revoked only for the last one", () => {
    expect(loginEffect({ provider: "plaid" }, 7)).toBe(
      "The bank login stays connected: the other 7 accounts on this login keep syncing.",
    );
    expect(loginEffect({ provider: "plaid" }, 1)).toContain("the other account on this login");
    expect(loginEffect({ provider: "plaid" }, 0)).toBe(
      "No other account uses this bank login, so it's also revoked at Plaid.",
    );
    expect(loginEffect({ provider: "plaid" }, undefined)).toBe("");
    expect(loginEffect({ provider: "manual" }, 0)).toBe("");
  });
});
