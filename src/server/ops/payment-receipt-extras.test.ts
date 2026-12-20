// #703: payment emails give what the client was charged, with the tip or card rounding it includes,
// not only the invoice part. Through a signed Stripe webhook. Fictional data only.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTypedResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_receipt_extras";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

async function paid(currency: string, unitCost: string, chargedStripe: number, tip: string) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  writeSettingsSection(t.db, "payment-options", { allowTips: true });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const sends: Array<{ to: string; subject: string; text: string }> = [];
  configureEmailBinding({
    send: vi.fn(async (m) => {
      sends.push({ to: m.to.join(","), subject: m.subject, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "ap@acme.example.com",
      currencyCode: currency,
    })
  ).json.data;
  const inv = createTypedResource(t.db, "invoices", {
    clientSourceId: client.sourceId,
    currencyCode: currency,
    status: "sent",
    createDate: "2027-01-01",
    dueDate: "2099-01-31",
    lines: [{ name: "Consulting", qty: 1, unitCost }],
  }) as Record<string, unknown>;
  const event = {
    id: "evt_paid",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        amount_total: chargedStripe,
        currency: currency.toLowerCase(),
        payment_intent: "pi_1",
        metadata: {
          freshbos_kind: "invoice",
          freshbos_business: "primary",
          invoice_source_id: String(inv.sourceId),
          ...(tip ? { tip_amount: tip } : {}),
        },
      },
    },
  };
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${ts}.${JSON.stringify(event)}`)
    .digest("hex");
  const res = await t.request("POST", "/api/webhooks/stripe", event, {
    "Stripe-Signature": `t=${ts},v1=${sig}`,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  await deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  return {
    client: sends.find((m) => m.to === "ap@acme.example.com")!,
    owner: sends.find((m) => m.to !== "ap@acme.example.com")!,
  };
}

describe("payment emails give the amount charged (#703)", () => {
  it("a payment with a tip: the total, and the tip it includes", async () => {
    const { client, owner } = await paid("USD", "50.10", 5787, "7.77");
    expect(client.text).toContain("Thank you for your payment of $57.87");
    expect(client.text).toContain("This includes a tip of $7.77.");
    expect(owner.text).toContain("paid $57.87 online for invoice");
    expect(owner.text).toContain("including a $7.77 tip");
  });

  it("card rounding: the amount charged, and the rounding it includes", async () => {
    // Stripe charges KWD in steps of 0.010: a 24.696 balance is charged 24.700.
    const { client, owner } = await paid("KWD", "24.696", 24700, "");
    expect(client.text).toContain("24.700");
    expect(client.text).toMatch(/This includes .*0\.004 of card rounding\./);
    expect(owner.text).toMatch(/including .*0\.004 of card rounding/);
  });

  it("without a tip or rounding, no breakdown line", async () => {
    const { client, owner } = await paid("USD", "50.10", 5010, "");
    expect(client.text).toContain("Thank you for your payment of $50.10");
    expect(client.text).not.toContain("This includes");
    expect(owner.text).not.toContain("including");
  });
});
