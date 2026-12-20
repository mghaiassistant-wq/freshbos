import { describe, expect, it } from "vite-plus/test";
import { webhookLogLine, webhookOutcome } from "./webhook-log";

describe("webhook log line", () => {
  it("names the gateway, event and verification, and strips anything odd", () => {
    expect(
      webhookLogLine({
        gateway: "stripe",
        type: "charge.refunded",
        id: "evt_123",
        verified: true,
        outcome: webhookOutcome({ ok: true }),
      }),
    ).toBe("[webhook] stripe charge.refunded evt_123 verified: processed");
    expect(
      webhookLogLine({
        gateway: "paypal",
        type: "PAYMENT.CAPTURE.COMPLETED\n[fake] line",
        id: "",
        verified: false,
        outcome: "rejected",
      }),
    ).toBe("[webhook] paypal PAYMENT.CAPTURE.COMPLETEDfakeline (no id) not verified: rejected");
    expect(webhookOutcome({ ok: true, ignored: true })).toBe("ignored");
    expect(webhookOutcome({ ok: true, duplicate: true })).toBe("duplicate");
  });
});
