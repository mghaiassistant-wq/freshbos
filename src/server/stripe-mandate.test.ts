/**
 * Charging a saved bank account that has no debit mandate in this Stripe account (#658), such as
 * one copied from another Stripe account without its mandate. Stripe's answers are the ones it
 * gave in test mode. Fictional data only.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { chargeSavedCard, MANDATE_MISSING_MESSAGE } from "./stripe";

afterEach(() => vi.unstubAllGlobals());

const config = { secretKey: "sk_test_mandate", webhookSecret: null };
const input = (methodType: string) => ({
  amount: "10.00",
  currency: "USD",
  customerId: "cus_acme",
  paymentMethodId: "pm_bank",
  methodType,
  mandateId: null,
  description: "Invoice 0001",
  idempotencyKey: "autobill:inv-1:1",
  metadata: {},
});

function stripeAnswers(json: unknown, status: number) {
  const calls: URLSearchParams[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(new URLSearchParams(String(init?.body ?? "")));
      return Response.json(json, { status });
    }),
  );
  return calls;
}

describe("chargeSavedCard and bank mandates", () => {
  it("charges a bank account without a mandate id: Stripe uses its active mandate", async () => {
    const calls = stripeAnswers({ id: "pi_1", status: "processing" }, 200);
    const res = await chargeSavedCard(config, input("us_bank_account"));
    expect(res).toEqual({ outcome: "started", paymentIntentId: "pi_1", status: "processing" });
    expect(calls[0].has("mandate")).toBe(false);
    expect(calls[0].get("payment_method_types[]")).toBe("us_bank_account");
  });

  it("explains a bank account Stripe has no mandate for", async () => {
    stripeAnswers(
      {
        error: {
          type: "invalid_request_error",
          message:
            "This PaymentIntent requires a mandate, but no existing mandate was found. Collect mandate acceptance from the customer and try again, providing acceptance data in the mandate_data parameter.",
        },
      },
      400,
    );
    const res = await chargeSavedCard(config, input("sepa_debit"));
    expect(res).toEqual({
      outcome: "failed",
      paymentIntentId: null,
      code: "mandate_missing",
      message: MANDATE_MISSING_MESSAGE,
    });
  });

  it("leaves card errors as Stripe gave them", async () => {
    stripeAnswers({ error: { code: "card_declined", message: "Your card was declined." } }, 402);
    const res = await chargeSavedCard(config, input("card"));
    expect(res).toMatchObject({ outcome: "failed", code: "card_declined" });
  });
});
