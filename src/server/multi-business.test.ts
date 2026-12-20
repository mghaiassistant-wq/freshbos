/**
 * Two businesses on one install (#290 stage 3): business #1 ("primary") and a second business made
 * only in tests, each with its own database, served by the same Worker and directory. Nothing of
 * one may be reached from the other: staff routes, personal access tokens, public links, the client
 * portal's cookie, R2 keys and emailed receipts all stay with their business.
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessOfToken, requestedBusiness } from "./business-id";
import { businessBucketKey } from "./file-storage";
import { ops } from "./ops/index";
import { handleReceiptEmail, subaddress } from "./receipts/email-handler";
import { clientPortalCookieName } from "./services/client-portal-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  // The second business first: the first one owns the shared directory.
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

async function setUp(app: App, owner = TEST_OWNER, name = TEST_BUSINESS.name) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

/** Acme (business #1) and Globex (a second business), each set up by its own owner. */
async function twoBusinesses() {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, { ...TEST_OWNER, email: "owner@globex.example.com" }, "Globex Ltd.");
  return { acme, globex, globexId: globex.businessId! };
}

const API_DIR = fileURLToPath(new URL("../routes/api", import.meta.url));
function listRouteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listRouteFiles(full);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [full] : [];
  });
}

/** Every route whose ops are all for signed-in staff, with each method it serves. */
const staffRoutes = listRouteFiles(API_DIR).flatMap((file) => {
  const source = readFileSync(file, "utf-8");
  const id = relative(API_DIR, file).replace(/\.ts$/, "").split(sep).join("/");
  const names = [...source.matchAll(/call(?:DbList|Db|Op)\(\s*request,\s*"([^"]+)"/g)].map(
    (m) => m[1]!,
  );
  const access = (n: string) => (ops as Record<string, { access: string }>)[n]?.access;
  if (!names.length || !names.every((n) => access(n) === "session")) return [];
  const path = `/api/${id
    .split("/")
    .map((s) => (s.startsWith("$") ? "x1" : s))
    .join("/")}`;
  const methods = [
    ...new Set([...source.matchAll(/\b(GET|POST|PUT|PATCH|DELETE):/g)].map((m) => m[1]!)),
  ];
  return methods.map((method) => ({ method, path }));
});

describe("which business a request is for", () => {
  const req = (path: string, headers: Record<string, string> = {}) =>
    new Request(`https://books.example.com${path}`, { headers });
  const A = "biz_0123456789";
  const B = "biz_abcdef0123";

  it("takes the header, then ?business=, then the cookie; none is business #1", () => {
    expect(requestedBusiness(req("/api/clients"))).toBeNull();
    expect(requestedBusiness(req("/api/clients", { cookie: `freshbos_business=${A}` }))).toBe(A);
    expect(
      requestedBusiness(req(`/api/clients?business=${B}`, { cookie: `freshbos_business=${A}` })),
    ).toBe(B);
    expect(
      requestedBusiness(
        req(`/api/clients?business=${B}`, { "x-freshbos-business": A, cookie: "x=1" }),
      ),
    ).toBe(A);
    expect(requestedBusiness(req("/api/clients", { "x-freshbos-business": "primary" }))).toBe(
      "invalid",
    );
  });

  it("lets a public link's token decide, and never the staff cookie on client pages", () => {
    expect(
      requestedBusiness(req(`/api/public/invoices/${B}.tok123`, { "x-freshbos-business": A })),
    ).toBe(B);
    expect(
      requestedBusiness(req("/api/public/invoices/tok123", { "x-freshbos-business": A })),
    ).toBeNull();
    expect(
      requestedBusiness(req("/api/portal/session", { cookie: `freshbos_business=${A}` })),
    ).toBeNull();
    expect(requestedBusiness(req(`/api/portal/session?business=${B}`))).toBe(B);
    expect(businessOfToken(`${B}.abc`)).toBe(B);
    expect(businessOfToken("not_an_id.abc")).toBeNull();
  });
});

describe("two businesses on one install", { timeout: 60_000 }, () => {
  it("refuses every staff route of a business its member doesn't belong to", async () => {
    const { acme, globexId } = await twoBusinesses();
    expect(staffRoutes.length).toBeGreaterThan(150);
    const statuses = new Map<number, number>();
    for (const { method, path } of staffRoutes) {
      // /api/mcp is business #1's endpoint whatever the request names (another business's is
      // /api/mcp/<id>), so it answers Acme here.
      if (path === "/api/mcp") continue;
      // The business list answers from a business the person belongs to (#748).
      if (path === "/api/businesses" && method === "GET") continue;
      const res = await acme.request(method, path, method === "GET" ? undefined : {}, {
        "x-freshbos-business": globexId,
        ...ip(),
      });
      statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
      // A route that always redirects back to the app (an OAuth callback) carries the refusal.
      if (res.status === 303) {
        expect(res.headers.get("location"), `${method} ${path}`).toContain("error=");
        continue;
      }
      // Never served, and never a 401 that would sign Acme's owner out (404: the path names no
      // real business, like /api/mcp/x1).
      expect([400, 403, 404, 405, 411, 413], `${method} ${path}: ${res.status}`).toContain(
        res.status,
      );
    }
    expect(statuses.get(403)).toBeGreaterThan(staffRoutes.length * 0.8);
    // Acme's own data is still Acme's.
    expect((await acme.request("GET", "/api/resources/clients")).status).toBe(200);
  });

  it("keeps a personal access token in its business", async () => {
    const { acme, globex, globexId } = await twoBusinesses();
    const pat = (await acme.request("POST", "/api/auth/tokens", { name: "Script" })).json
      .token as string;
    const bearer = { Authorization: `Bearer ${pat}`, Cookie: "" };
    expect((await acme.request("GET", "/api/resources/clients", undefined, bearer)).status).toBe(
      200,
    );
    expect(
      (
        await acme.request("GET", "/api/resources/clients", undefined, {
          ...bearer,
          "x-freshbos-business": globexId,
        })
      ).status,
    ).toBe(403);
    // Globex's tokens list doesn't show it either.
    const globexTokens = (await globex.request("GET", "/api/auth/tokens")).json.data as unknown[];
    expect(globexTokens).toEqual([]);
  });

  it("refuses a sign-in the directory allows when the business has no such member", async () => {
    const { acme, globex, globexId } = await twoBusinesses();
    const acmeOwner = (
      acme.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    // A stale or wrong membership in the directory alone doesn't open Globex.
    acme.world.directory.service.ensureMember(globexId, acmeOwner, {
      name: "Jane Doe",
      email: TEST_OWNER.email,
    });
    const res = await acme.request("GET", "/api/resources/clients", undefined, {
      "x-freshbos-business": globexId,
    });
    expect(res.status).toBe(403);
    // And a request the Worker meant for another business is refused by the object.
    const executed = await globex.services.identity.businessId();
    expect(executed).toBe(globexId);
  });

  it("names an unknown business 404, and never falls back to business #1", async () => {
    const { acme } = await twoBusinesses();
    const res = await acme.request("GET", "/api/resources/clients", undefined, {
      "x-freshbos-business": "biz_ffffffffff",
    });
    expect(res.status).toBe(404);
    expect(res.json.error).toBe("Unknown business");
  });

  it("gives each business its own public links", async () => {
    const { acme, globex, globexId } = await twoBusinesses();
    const invoiceIn = async (app: App) => {
      const client = (
        await app.request("POST", "/api/resources/clients", { organization: "Initech" })
      ).json.data;
      const invoice = (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          lines: [{ name: "Work", qty: 1, unitCost: 100 }],
        })
      ).json.data;
      return (await app.request("GET", `/api/invoices/${invoice.sourceId}/share-link`)).json
        .token as string;
    };
    const acmeToken = await invoiceIn(acme);
    const globexToken = await invoiceIn(globex);
    // Business #1's links are as they always were; Globex's start with its id.
    expect(businessOfToken(acmeToken)).toBeNull();
    expect(globexToken.startsWith(`${globexId}.`)).toBe(true);
    const view = (app: App, token: string) =>
      app.request("GET", `/api/public/invoices/${encodeURIComponent(token)}`, undefined, {
        Cookie: "",
      });
    expect((await view(acme, acmeToken)).status).toBe(200);
    expect((await view(acme, globexToken)).status).toBe(200);
    expect((await view(acme, globexToken)).json.data.business.name).toBe("Globex Ltd.");
    // Acme's token with Globex's prefix finds nothing, nor does Globex's without it.
    expect((await view(acme, `${globexId}.${acmeToken}`)).status).toBe(404);
    expect((await view(acme, globexToken.slice(globexId.length + 1))).status).toBe(404);
  });

  it("names each business's client portal cookie apart", () => {
    expect(clientPortalCookieName(null)).toBe("freshbos_client_portal");
    expect(clientPortalCookieName("biz_abcdef0123")).toBe("freshbos_client_portal_biz_abcdef0123");
  });

  it("keeps each business's files in its own part of R2", async () => {
    expect(businessBucketKey(null, "uploads/a")).toBe("uploads/a");
    expect(businessBucketKey("biz_abcdef0123", "uploads/a")).toBe("b/biz_abcdef0123/uploads/a");
    expect(businessBucketKey("biz_abcdef0123", "b/biz_abcdef0123/uploads/a")).toBe(
      "b/biz_abcdef0123/uploads/a",
    );
    expect(() => businessBucketKey(null, "b/biz_abcdef0123/uploads/a")).toThrow();
    expect(() => businessBucketKey("biz_abcdef0123", "b/biz_0123456789/uploads/a")).toThrow();
    expect(() => businessBucketKey("biz_abcdef0123", "b/../uploads/a")).toThrow();
  });

  it("sends receipts emailed to receipts+<business id> to that business", async () => {
    expect(subaddress("receipts+biz_abcdef0123@example.com")).toEqual({
      address: "receipts@example.com",
      tag: "biz_abcdef0123",
    });
    const delivered: Array<string | null> = [];
    const rejected: string[] = [];
    const message = (to: string) => ({
      from: "jane@example.com",
      to,
      raw: new Response("From: jane@example.com\r\nSubject: Receipt\r\n\r\nHi").body!,
      rawSize: 40,
      setReject: (reason: string) => rejected.push(reason),
    });
    const deps = {
      inboxAddress: "receipts@example.com",
      skipDmarc: true,
      deliver: async (_email: unknown, businessId: string | null) => {
        delivered.push(businessId);
        return { ok: true as const } as never;
      },
    };
    await handleReceiptEmail(message("receipts@example.com"), deps);
    await handleReceiptEmail(message("receipts+biz_abcdef0123@example.com"), deps);
    await handleReceiptEmail(message("receipts+someone@example.com"), deps);
    await handleReceiptEmail(message("other+biz_abcdef0123@example.com"), deps);
    expect(delivered).toEqual([null, "biz_abcdef0123"]);
    expect(rejected).toEqual(["Unknown recipient.", "Unknown recipient."]);
  });

  it("verifies each business's webhooks with its own secret, at its own URL", async () => {
    const acme = createTestApp({
      stripeSecretKey: "sk_test_acme",
      stripeWebhookSecret: "whsec_acme",
    });
    apps.push(acme);
    await setUp(acme);
    const globex = createSecondBusiness(acme, "Globex Ltd.", {
      stripeSecretKey: "sk_test_acme",
      stripeWebhookSecret: "whsec_acme",
    });
    apps.push(globex);
    await setUp(globex, { ...TEST_OWNER, email: "owner@globex.example.com" }, "Globex Ltd.");
    // Stripe keys from the environment are business #1's: Globex connects its own.
    const globexPayments = (await globex.request("GET", "/api/settings")).json.payments;
    expect(globexPayments.stripeSecretsFromEnv).toBe(false);
    expect(globexPayments.webhookPaths.stripe).toBe(`/api/webhooks/stripe/${globex.businessId}`);
    expect((await acme.request("GET", "/api/settings")).json.payments.webhookPaths.stripe).toBe(
      "/api/webhooks/stripe",
    );
    expect(
      (
        await globex.request("PUT", "/api/settings/payments", {
          stripe: true,
          stripeSecretKey: "sk_test_globex",
          stripeWebhookSecret: "whsec_globex",
        })
      ).status,
    ).toBe(200);

    const send = (app: App, path: string, secret: string) => {
      const event = { id: `evt_${secret}`, type: "customer.created", data: { object: {} } };
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", secret)
        .update(`${ts}.${JSON.stringify(event)}`)
        .digest("hex");
      return app.request("POST", path, event, {
        "Stripe-Signature": `t=${ts},v1=${sig}`,
        Cookie: "",
      });
    };
    const globexUrl = `/api/webhooks/stripe/${globex.businessId}`;
    expect((await send(acme, globexUrl, "whsec_acme")).status).toBe(400);
    expect((await send(acme, globexUrl, "whsec_globex")).status).toBe(200);
    expect((await send(acme, "/api/webhooks/stripe", "whsec_globex")).status).toBe(400);
    expect((await send(acme, "/api/webhooks/stripe", "whsec_acme")).status).toBe(200);
    expect((await send(acme, "/api/webhooks/stripe/biz_ffffffffff", "whsec_acme")).status).toBe(
      404,
    );
  });
});

describe("a remembered business that is gone (#693)", { timeout: 30_000 }, () => {
  it("falls back to business #1 and forgets it, so nobody is locked out", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme);
    const owner = acme.getCookie();
    const gone = `${owner}; freshbos_business=biz_0000000000`;
    const session = await acme.request("GET", "/api/auth/session", undefined, { Cookie: gone });
    expect(session.status).toBe(200);
    expect(session.json.authenticated).toBe(true);
    expect(session.headers.get("set-cookie")).toContain("freshbos_business=;");
    expect(
      (await acme.request("GET", "/api/resources/clients", undefined, { Cookie: gone })).status,
    ).toBe(200);
    // Not a business id at all: ignored the same way.
    expect(
      (
        await acme.request("GET", "/api/resources/clients", undefined, {
          Cookie: `${owner}; freshbos_business=nonsense`,
        })
      ).status,
    ).toBe(200);
    // A header naming a business that's gone still lets the tab check the session and sign out.
    const header = { "x-freshbos-business": "biz_0000000000" };
    expect((await acme.request("GET", "/api/resources/clients", undefined, header)).status).toBe(
      404,
    );
    expect(
      (await acme.request("GET", "/api/auth/session", undefined, header)).json.authenticated,
    ).toBe(true);
    expect((await acme.request("POST", "/api/auth/logout", {}, header)).status).toBe(200);
  });

  it("falls back from a business the person doesn't belong to", async () => {
    const { acme, globexId } = await twoBusinesses();
    const res = await acme.request("GET", "/api/resources/clients", undefined, {
      Cookie: `${acme.getCookie()}; freshbos_business=${globexId}`,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("freshbos_business=;");
  });

  it("names business #1 by its own id", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme);
    const list = (await acme.request("GET", "/api/businesses")).json;
    const id = list.data[0].businessId as string;
    expect(id).toMatch(/^biz_[a-f0-9]{10}$/);
    expect((await acme.request("GET", `/api/resources/clients?business=${id}`)).status).toBe(200);
    expect(
      (
        await acme.request("GET", "/api/resources/clients", undefined, {
          "x-freshbos-business": id,
        })
      ).status,
    ).toBe(200);
  });
});
