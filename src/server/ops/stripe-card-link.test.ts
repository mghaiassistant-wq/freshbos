/**
 * Settings → Payments → "Link saved cards from Stripe" (#648): Stripe customers copied from another
 * account (FreshBooks Payments) are matched to clients and their cards saved, after a dry run. With
 * a stubbed Stripe. Fictional data only.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { getSavedCard, storeSavedCard } from "../payments/saved-cards";
import { createTeamMemberRecord } from "../services/auth-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { isExpired, PAGE_SIZE } from "./stripe-card-link";

const WEBHOOK_SECRET = "whsec_link";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

let ipCounter = 0;
const nextIp = () => `10.64.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

type Customer = Record<string, any> & { id: string };
type Call = { method: string; path: string; query: URLSearchParams };

const card = (id: string, last4: string, exp: [number, number] = [4, 2031], customer?: string) => ({
  id,
  object: "payment_method",
  type: "card",
  customer: customer ?? null,
  card: { brand: "visa", last4, exp_month: exp[0], exp_year: exp[1] },
});

/** A Stripe account with `customers` (newest first) and each one's payment methods. */
function fakeStripe(customers: Customer[], methods: Record<string, Record<string, any>[]> = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      calls.push({ method, path: u.pathname, query: u.searchParams });
      if (method !== "GET")
        return Response.json({ error: { message: "Unexpected write" } }, { status: 400 });
      if (u.pathname === "/v1/customers") {
        const limit = Number(u.searchParams.get("limit"));
        const after = u.searchParams.get("starting_after");
        const start = after ? customers.findIndex((c) => c.id === after) + 1 : 0;
        const data = customers.slice(start, start + limit);
        return Response.json({ data, has_more: start + limit < customers.length });
      }
      const list = /^\/v1\/customers\/([^/]+)\/payment_methods$/.exec(u.pathname);
      if (list) return Response.json({ data: methods[list[1]] ?? [], has_more: false });
      const one = /^\/v1\/customers\/([^/]+)\/(payment_methods|sources)\/([^/]+)$/.exec(u.pathname);
      if (one) {
        const cus = customers.find((c) => c.id === one[1]);
        const all = [
          ...(methods[one[1]] ?? []),
          cus?.invoice_settings?.default_payment_method,
          cus?.default_source,
        ].filter(Boolean);
        const pm = all.find((m) => m.id === one[3]);
        if (!pm) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json({ ...pm, customer: one[1] });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return { calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_link", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "CF-Connecting-IP": nextIp() },
  );
  expect(res.status).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  // FreshBooks client ids, as the import keeps them.
  addClient("101", { organization: "Acme Inc.", email: "ap@acme.example.com" });
  addClient("102", { organization: "Globex", email: "billing@globex.example.com" });
  addClient("103", { organization: "Initech", email: "shared@example.com" });
  addClient("104", { organization: "Initrode", email: "shared@example.com" });
  addClient("105", {
    organization: "Umbrella",
    email: "umbrella@example.com",
    currencyCode: "CAD",
  });
  addClient("106", { organization: "Gone Ltd", email: "gone@example.com", visibilityState: 1 });
  return t;
}

const preview = (t: Awaited<ReturnType<typeof setup>>, startingAfter: string | null = null) =>
  t.request("POST", "/api/settings/stripe-saved-cards/preview", { startingAfter });

describe("Link saved cards from Stripe", () => {
  it("previews matches without saving or writing anything to Stripe", async () => {
    const t = await setup();
    const stripe = fakeStripe(
      [
        // FreshBooks' client id in metadata wins over a different email.
        {
          id: "cus_meta",
          email: "someone-else@example.com",
          name: "Acme",
          metadata: { freshbooks_client_id: "101" },
          invoice_settings: { default_payment_method: card("pm_acme", "4242") },
        },
        // No default: the newest card that hasn't expired is picked from the list.
        { id: "cus_globex", email: "Billing@Globex.example.com", metadata: {} },
        { id: "cus_shared", email: "shared@example.com", metadata: {} },
        { id: "cus_nobody", email: "stranger@example.com", metadata: {} },
        { id: "cus_nocard", email: "umbrella@example.com", metadata: {} },
        { id: "cus_gone", email: "gone@example.com", metadata: {} },
        // A legacy Card object as the default source.
        {
          id: "cus_legacy",
          email: "umbrella@example.com",
          currency: "usd",
          metadata: {},
          default_source: {
            id: "card_legacy",
            object: "card",
            brand: "MasterCard",
            last4: "4444",
            exp_month: 1,
            exp_year: 2020,
          },
        },
      ],
      {
        cus_globex: [card("pm_old", "0002", [1, 2020]), card("pm_new", "0001", [12, 2030])],
        cus_shared: [card("pm_shared", "1111")],
        cus_nobody: [card("pm_nobody", "2222")],
        cus_gone: [card("pm_gone", "3333")],
        cus_nocard: [{ id: "pm_klarna", object: "payment_method", type: "klarna" }],
      },
    );
    const res = await preview(t);
    expect(res.status).toBe(200);
    const rows = Object.fromEntries(res.json.data.map((r: any) => [r.customerId, r]));
    expect(rows.cus_meta).toMatchObject({
      status: "ready",
      matchedBy: "metadata",
      candidates: [{ sourceId: "101", name: "Acme Inc." }],
      method: { paymentMethodId: "pm_acme", label: "Visa ending 4242" },
    });
    expect(rows.cus_globex).toMatchObject({
      status: "ready",
      matchedBy: "email",
      candidates: [{ sourceId: "102" }],
      method: { paymentMethodId: "pm_new", expired: false },
    });
    expect(rows.cus_shared.status).toBe("ambiguous");
    expect(rows.cus_shared.candidates.map((c: any) => c.sourceId).sort()).toEqual(["103", "104"]);
    expect(rows.cus_nobody.status).toBe("no_client");
    expect(rows.cus_nocard.status).toBe("no_method");
    expect(rows.cus_gone.status).toBe("no_client");
    expect(rows.cus_legacy).toMatchObject({
      status: "expired",
      currency: "USD",
      candidates: [{ sourceId: "105", currency: "CAD" }],
      method: { paymentMethodId: "card_legacy", label: "Mastercard ending 4444" },
    });
    expect(res.json.nextCursor).toBeNull();
    // A dry run: nothing saved, nothing written to Stripe.
    expect(t.db.select().from(schema.clientPaymentMethods).all()).toHaveLength(0);
    expect(stripe.writes()).toHaveLength(0);
  });

  it("asks when the metadata id and the email name different clients", async () => {
    const t = await setup();
    fakeStripe([
      {
        id: "cus_clash",
        email: "billing@globex.example.com",
        metadata: { user_id: "101" },
        invoice_settings: { default_payment_method: card("pm_clash", "4242") },
      },
    ]);
    const res = await preview(t);
    expect(res.json.data[0].status).toBe("ambiguous");
    expect(res.json.data[0].candidates.map((c: any) => c.sourceId)).toEqual(["101", "102"]);
  });

  it("picks the newest card that hasn't expired when there's no default", async () => {
    const t = await setup();
    fakeStripe([{ id: "cus_globex", email: "billing@globex.example.com", metadata: {} }], {
      cus_globex: [card("pm_expired", "0002", [1, 2020]), card("pm_valid", "0001", [12, 2030])],
    });
    const res = await preview(t);
    expect(res.json.data[0]).toMatchObject({
      status: "ready",
      method: { paymentMethodId: "pm_valid", expired: false },
      otherMethods: 1,
    });
  });

  it("pages through a large account a page at a time", async () => {
    const t = await setup();
    const customers = Array.from({ length: PAGE_SIZE * 2 + 3 }, (_, i) => ({
      id: `cus_n${i}`,
      email: `n${i}@example.com`,
      metadata: {},
      invoice_settings: { default_payment_method: card(`pm_n${i}`, "4242") },
    }));
    const stripe = fakeStripe(customers);
    let cursor: string | null = null;
    const seen: string[] = [];
    let pages = 0;
    do {
      const res = await preview(t, cursor);
      expect(res.status).toBe(200);
      seen.push(...res.json.data.map((r: any) => r.customerId));
      cursor = res.json.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(customers.map((c) => c.id));
    // One customers call per page; defaults need no per-customer calls.
    expect(stripe.calls).toHaveLength(3);
    expect(stripe.calls.every((c) => c.query.get("limit") === String(PAGE_SIZE))).toBe(true);
  });

  it("links the chosen cards so AutoPay can charge them, and never charges", async () => {
    const t = await setup();
    const stripe = fakeStripe(
      [
        {
          id: "cus_meta",
          email: "ap@acme.example.com",
          metadata: { client_id: "101" },
          invoice_settings: { default_payment_method: card("pm_acme", "4242") },
        },
        { id: "cus_shared", email: "shared@example.com", metadata: {} },
      ],
      { cus_shared: [card("pm_shared", "1111")] },
    );
    const res = await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
      links: [
        { customerId: "cus_meta", paymentMethodId: "pm_acme", clientSourceId: "101" },
        // The owner's choice for an ambiguous email.
        { customerId: "cus_shared", paymentMethodId: "pm_shared", clientSourceId: "104" },
        // Not this customer's card: refused.
        { customerId: "cus_meta", paymentMethodId: "pm_shared", clientSourceId: "102" },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.json.data.map((r: any) => r.status)).toEqual(["linked", "linked", "skipped"]);
    expect(getSavedCard(t.db, "101")).toMatchObject({
      customerId: "cus_meta",
      paymentMethodId: "pm_acme",
      brand: "visa",
      last4: "4242",
      methodType: "card",
    });
    expect(getSavedCard(t.db, "104")?.paymentMethodId).toBe("pm_shared");
    expect(getSavedCard(t.db, "102")).toBeNull();
    expect(stripe.writes()).toHaveLength(0);

    // The preview now says so.
    const again = await preview(t);
    expect(again.json.data.find((r: any) => r.customerId === "cus_meta").status).toBe("linked");
  });

  it("keeps a client's existing card unless the owner chose to replace it", async () => {
    const t = await setup();
    storeSavedCard(t.db, "101", {
      customerId: "cus_old",
      paymentMethodId: "pm_old",
      brand: "amex",
      last4: "0005",
      expMonth: 1,
      expYear: 2032,
    });
    const stripe = fakeStripe([
      {
        id: "cus_meta",
        email: "ap@acme.example.com",
        metadata: {},
        invoice_settings: { default_payment_method: card("pm_acme", "4242") },
      },
    ]);
    const p = await preview(t);
    expect(p.json.data[0]).toMatchObject({
      status: "ready",
      currentMethod: "Amex ending 0005",
    });
    const link = { customerId: "cus_meta", paymentMethodId: "pm_acme", clientSourceId: "101" };
    const kept = await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
      links: [link],
    });
    expect(kept.json.data[0]).toMatchObject({ status: "skipped" });
    expect(getSavedCard(t.db, "101")?.paymentMethodId).toBe("pm_old");
    const replaced = await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
      links: [{ ...link, replace: true }],
    });
    expect(replaced.json.data[0]).toMatchObject({ status: "linked" });
    expect(getSavedCard(t.db, "101")?.paymentMethodId).toBe("pm_acme");
    // The replaced card stays in Stripe (no detach).
    expect(stripe.writes()).toHaveLength(0);
  });

  it("links an unmatched customer to the client the owner picked (#657)", async () => {
    const t = await setup();
    fakeStripe([
      {
        id: "cus_nobody",
        email: "stranger@example.com",
        metadata: {},
        invoice_settings: { default_payment_method: card("pm_nobody", "2222") },
      },
    ]);
    expect((await preview(t)).json.data[0].status).toBe("no_client");
    const res = await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
      links: [{ customerId: "cus_nobody", paymentMethodId: "pm_nobody", clientSourceId: "102" }],
    });
    expect(res.json.data[0].status).toBe("linked");
    expect(getSavedCard(t.db, "102")).toMatchObject({
      customerId: "cus_nobody",
      paymentMethodId: "pm_nobody",
    });
  });

  it("won't save one card on two clients", async () => {
    const t = await setup();
    fakeStripe([
      {
        id: "cus_meta",
        email: "ap@acme.example.com",
        metadata: {},
        invoice_settings: { default_payment_method: card("pm_acme", "4242") },
      },
    ]);
    const first = await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
      links: [{ customerId: "cus_meta", paymentMethodId: "pm_acme", clientSourceId: "101" }],
    });
    expect(first.json.data[0].status).toBe("linked");
    const second = await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
      links: [{ customerId: "cus_meta", paymentMethodId: "pm_acme", clientSourceId: "102" }],
    });
    expect(second.json.data[0]).toMatchObject({
      status: "skipped",
      reason: "That card is already saved for Acme Inc.",
    });
    expect(getSavedCard(t.db, "102")).toBeNull();
  });

  it("says which client a card is already saved for, matched or not, so it can't be picked (#702)", async () => {
    const t = await setup();
    fakeStripe([
      // No client has this email, and the ambiguous one names two others: the card is Acme's.
      {
        id: "cus_nobody",
        email: "stranger@example.com",
        metadata: {},
        invoice_settings: { default_payment_method: card("pm_acme", "4242") },
      },
      {
        id: "cus_shared",
        email: "shared@example.com",
        metadata: {},
        invoice_settings: { default_payment_method: card("pm_shared", "1111") },
      },
    ]);
    storeSavedCard(t.db, "101", {
      customerId: "cus_nobody",
      paymentMethodId: "pm_acme",
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2031,
    });
    storeSavedCard(t.db, "103", {
      customerId: "cus_shared",
      paymentMethodId: "pm_shared",
      brand: "visa",
      last4: "1111",
      expMonth: 4,
      expYear: 2031,
    });
    const rows = Object.fromEntries(
      (await preview(t)).json.data.map((r: any) => [r.customerId, r]),
    );
    expect(rows.cus_nobody).toMatchObject({
      status: "linked_elsewhere",
      savedOn: { sourceId: "101", name: "Acme Inc." },
    });
    // Saved on one of the clients the email names: it's linked already.
    expect(rows.cus_shared).toMatchObject({
      status: "linked",
      savedOn: { sourceId: "103", name: "Initech" },
    });
  });

  it("is for owners and admins only, and needs a Stripe key", async () => {
    const t = await setup();
    fakeStripe([]);
    const sam = createTeamMemberRecord(
      t.db,
      { email: "sam@example.com", firstName: "Sam", role: "employee" },
      { status: "Active" },
    );
    t.setCookie(t.sessionCookie(sam.userSourceId));
    expect((await preview(t)).status).toBe(403);
    expect(
      (
        await t.request("POST", "/api/settings/stripe-saved-cards/apply", {
          links: [{ customerId: "cus_x", paymentMethodId: "pm_x", clientSourceId: "101" }],
        })
      ).status,
    ).toBe(403);

    const bare = createTestApp();
    apps.push(bare);
    await bare.request(
      "POST",
      "/api/setup",
      { business: TEST_BUSINESS, owner: TEST_OWNER },
      { "CF-Connecting-IP": nextIp() },
    );
    expect((await preview(bare)).status).toBe(409);
  });

  it("forgets a linked bank account when its mandate is revoked", async () => {
    const t = await setup();
    storeSavedCard(t.db, "102", {
      customerId: "cus_bank",
      paymentMethodId: "pm_bank",
      methodType: "us_bank_account",
      brand: null,
      last4: "6789",
      expMonth: null,
      expYear: null,
      mandateId: null,
    });
    const body = JSON.stringify({
      id: "evt_mandate",
      type: "mandate.updated",
      data: { object: { id: "mandate_1", status: "inactive", payment_method: "pm_bank" } },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    const res = await t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${ts},v1=${sig}` },
      body,
    });
    expect(res.status).toBe(200);
    expect(getSavedCard(t.db, "102")).toBeNull();
  });
});

describe("isExpired", () => {
  it("compares the expiry month with this month", () => {
    const now = new Date("2026-12-19T00:00:00Z");
    expect(isExpired({ expMonth: 12, expYear: 2026 }, now)).toBe(false);
    expect(isExpired({ expMonth: 11, expYear: 2026 }, now)).toBe(true);
    expect(isExpired({ expMonth: 1, expYear: 2025 }, now)).toBe(true);
    expect(isExpired({ expMonth: null, expYear: null }, now)).toBe(false);
  });
});
