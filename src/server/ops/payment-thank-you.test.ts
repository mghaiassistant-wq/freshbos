/**
 * "Send a thank you" for a payment (#629): its own template, translated, editable, sent without
 * a PDF and filed under the payment.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, SESSION_COOKIE_NAME } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

type Sent = { to: string[]; subject: string; text: string; attachments?: unknown[] };

async function setup(language: string | null = null) {
  const t = createTestApp();
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const sends: Sent[] = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({
        to: m.to,
        subject: m.subject,
        text: String(m.text ?? ""),
        attachments: (m as { attachments?: unknown[] }).attachments,
      });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c-acme",
      organization: "Acme Inc.",
      firstName: "Sam",
      email: "ap@example.com",
      currencyCode: "USD",
      language,
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.invoices)
    .values({
      sourceId: "inv-1",
      invoiceNumber: "0042",
      clientSourceId: "c-acme",
      organization: "Acme Inc.",
      status: "paid",
      currencyCode: "USD",
      amount: "500.00",
      outstanding: "0",
      paidAmount: "500.00",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.payments)
    .values({
      sourceId: "pay-1",
      invoiceSourceId: "inv-1",
      clientSourceId: "c-acme",
      amount: "500.00",
      currencyCode: "USD",
      date: "2027-03-04",
      rawJson: {},
    })
    .run();
  const member = (role: string) => {
    const m = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
    return t.sessionCookie(m.userSourceId);
  };
  const as = (cookie: string, method: string, path: string, body?: unknown) => {
    t.setCookie(cookie);
    return t.request(method, path, body);
  };
  return { t, ownerCookie, sends, member, as };
}

const URL = "/api/payments/pay-1/thank-you";

describe("Send a thank you (#629)", () => {
  it("fills the built-in thank-you for the payment and sends it without a PDF, under the payment", async () => {
    const { t, ownerCookie, sends, as } = await setup();
    const draft = await as(ownerCookie, "GET", URL);
    expect(draft.status).toBe(200);
    const d = draft.json.data as { to: string; subject: string; message: string };
    expect(d.to).toBe("ap@example.com");
    expect(d.subject).toBe(`Thank you for your payment, from ${TEST_BUSINESS.name}`);
    expect(d.message).toContain("Hi Sam,");
    expect(d.message).toContain(
      "Thank you for your payment of $500.00 for invoice 0042 on 03/04/2027. We appreciate your business.",
    );
    expect(d.message).toContain("View the invoice: {{link}}");

    const res = await as(ownerCookie, "POST", URL, d);
    expect(res.status).toBe(200);
    expect(sends).toHaveLength(1);
    expect(sends[0].to).toEqual(["ap@example.com"]);
    expect(sends[0].text).toMatch(/View the invoice: https:\/\/books\.example\.com\/\S+/);
    expect(sends[0].attachments ?? []).toHaveLength(0);
    const logged = t.db.select().from(schema.sentEmails).all();
    expect(logged).toHaveLength(1);
    expect(logged[0].entityType).toBe("payment");
    expect(logged[0].entitySourceId).toBe("pay-1");
    // The share link reaches the client but isn't kept.
    expect(logged[0].body).toContain("[link to view online, not stored]");
  });

  it("is in the client's language", async () => {
    const { ownerCookie, as } = await setup("fr");
    const d = (await as(ownerCookie, "GET", URL)).json.data as { subject: string; message: string };
    expect(d.subject).toMatch(/^Merci pour votre paiement/);
    expect(d.message).toContain("Merci pour votre paiement de");
    expect(d.message).toContain("Voir la facture : {{link}}");
  });

  it("uses the business's own template, sent as written", async () => {
    const { t, ownerCookie, as } = await setup("fr");
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
      templates: {
        payment_thank_you: {
          subject: "Thanks, {{client_name}}!",
          body: "We got {{amount_paid}} for {{invoice_number}}.\n\n{{link}}",
        },
      },
    });
    const d = (await as(ownerCookie, "GET", URL)).json.data as { subject: string; message: string };
    expect(d.subject).toBe("Thanks, Acme Inc.!");
    expect(d.message).toContain("We got 500,00");
    expect(d.message).toContain("{{link}}");
  });

  it("needs Payments, and offers the payment in the bell", async () => {
    const { t, ownerCookie, member, as } = await setup();
    expect((await as(member("contractor"), "GET", URL)).status).toBe(403);
    t.services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
      paymentSourceId: "pay-1",
      amount: "500.00",
      currencyCode: "USD",
    });
    const bell = await as(ownerCookie, "GET", "/api/notifications");
    const item = (bell.json.data as Array<{ type: string; action: unknown }>).find(
      (i) => i.type === "invoice.paid",
    );
    expect(item?.action).toEqual({
      label: "Send a thank you",
      linkUrl: "/invoices/inv-1?email=thanks&payment=pay-1",
    });
    expect((await as(ownerCookie, "GET", "/api/payments/nope/thank-you")).status).toBe(404);
  });

  it("isn't offered for a payment refunded in full (#699)", async () => {
    const { t, ownerCookie, as } = await setup();
    t.db
      .update(schema.payments)
      .set({
        amount: "0.00",
        gateway: "Stripe",
        rawJson: {
          original_amount: "500.00",
          refunded_amount: "500.00",
          stripe_refunds: [
            { id: "re_1", amount: "500.00", status: "succeeded", date: "2027-03-05" },
          ],
        },
      })
      .where(eq(schema.payments.sourceId, "pay-1"))
      .run();
    t.services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
      paymentSourceId: "pay-1",
      amount: "500.00",
      currencyCode: "USD",
    });
    const bell = await as(ownerCookie, "GET", "/api/notifications");
    const item = (bell.json.data as Array<{ type: string; action: unknown }>).find(
      (i) => i.type === "invoice.paid",
    );
    expect(item).toBeTruthy();
    expect(item?.action).toBeNull();
    const res = await as(ownerCookie, "GET", URL);
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/refunded in full/);
  });
});
