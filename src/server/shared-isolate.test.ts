/**
 * Two businesses side by side in one process, the way Cloudflare may run two Durable Objects in
 * one isolate (sharing its module globals): nothing of one may reach the other (#290). Each test app
 * is one business with its own database, storage and settings; the modules are shared.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { files } from "../db/schema";
import { configurePitr, createRestorePoint } from "./backups/restore-points";
import { oneAtATime } from "./payments/charge-lock";
import { readablePdf } from "./pdf-test-text";
import { enableBooksCache } from "./repositories/request-cache";
import { rateLimit } from "./services/auth-store";
import {
  clientAccountUrl,
  documentBaseUrl,
  documentStorage,
  loadDocumentLogo,
  portalUrlFor,
} from "./services/document-assets";
import { tinyPng } from "./test-images";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  vi.restoreAllMocks();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

function app(env: Parameters<typeof createTestApp>[0] = {}) {
  const t = createTestApp(env);
  apps.push(t);
  return t;
}

/** A set-up business with one client and one sent invoice of `amount`. */
async function business(name: string, appUrl: string, amount: number) {
  const t = app({ appUrl });
  const setup = await t.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner: TEST_OWNER },
    ip(),
  );
  expect(setup.status).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", { organization: `${name} Client` })
  ).json.data;
  const invoice = await t.request("POST", "/api/resources/invoices", {
    clientSourceId: client.sourceId,
    status: "sent",
    createDate: "2025-03-01",
    lines: [{ name: "Work", qty: 1, unitCost: amount }],
  });
  expect(invoice.status).toBe(201);
  return { t, client, invoiceId: invoice.json.data.sourceId as string };
}

/** Acme (logo, rose accent, a.example.com) and Globex (neither, b.example.com), made in that order. */
async function twoBusinesses() {
  const a = await business("Acme Inc.", "https://a.example.com", 100);
  const b = await business("Globex Ltd.", "https://b.example.com", 250);
  await a.t.storage.put("logos/logo", await tinyPng(), "image/png");
  a.t.db
    .insert(files)
    .values({
      sourceId: "logo-1",
      originalFilename: "logo",
      localPath: "logos/logo",
      mediaType: "image/png",
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
  expect(
    (await a.t.request("PUT", "/api/settings/business", { logoFileSourceId: "logo-1" })).status,
  ).toBe(200);
  expect(
    (await a.t.request("PUT", "/api/settings/brand", { accentColor: "#e11d48", showLogo: true }))
      .status,
  ).toBe(200);
  return { a, b };
}

async function pdfOf(t: TestApp, invoiceId: string): Promise<string> {
  const res = await t.app.request(
    `https://books.example.com/api/invoices/${invoiceId}/pdf?download=1`,
    { headers: { Cookie: t.getCookie() } },
  );
  expect(res.status).toBe(200);
  return readablePdf(new Uint8Array(await res.arrayBuffer()));
}

const ROSE = "0.882 0.114 0.282 rg"; // #e11d48

describe("two businesses in one isolate", { timeout: 30_000 }, () => {
  it("keeps each business's logo, storage and links with its own documents", async () => {
    const { a, b } = await twoBusinesses();
    // Globex was configured last: Acme's documents still use Acme's storage and address.
    expect(documentStorage(a.t.db)).toBe(a.t.storage);
    expect(documentStorage(b.t.db)).toBe(b.t.storage);
    expect(documentBaseUrl(a.t.db)).toBe("https://a.example.com");
    expect(documentBaseUrl(b.t.db)).toBe("https://b.example.com");
    expect(portalUrlFor(a.t.db, "invoice", a.invoiceId)).toMatch(
      /^https:\/\/a\.example\.com\/view\/invoice\//,
    );
    expect(portalUrlFor(b.t.db, "invoice", b.invoiceId)).toMatch(
      /^https:\/\/b\.example\.com\/view\/invoice\//,
    );
    expect(clientAccountUrl(a.t.db)).toBe("https://a.example.com/portal");
    // The logo (and its cache) is Acme's alone, read from Acme's storage.
    expect(await loadDocumentLogo(a.t.db)).not.toBeNull();
    expect(await loadDocumentLogo(b.t.db)).toBeNull();
    expect(await loadDocumentLogo(a.t.db)).not.toBeNull();
  });

  it("renders each business's PDFs with its own name, logo and accent, interleaved", async () => {
    const { a, b } = await twoBusinesses();
    const [pa1, pb1, pa2, pb2] = await Promise.all([
      pdfOf(a.t, a.invoiceId),
      pdfOf(b.t, b.invoiceId),
      pdfOf(a.t, a.invoiceId),
      pdfOf(b.t, b.invoiceId),
    ]);
    for (const pdf of [pa1, pa2]) {
      expect(pdf).toContain("Acme Inc.");
      expect(pdf).not.toContain("Globex");
      expect(pdf).toContain("/Subtype /Image");
      expect(pdf).toContain(ROSE);
    }
    for (const pdf of [pb1, pb2]) {
      expect(pdf).toContain("Globex Ltd.");
      expect(pdf).not.toContain("Acme");
      expect(pdf).not.toContain("/Subtype /Image");
      expect(pdf).not.toContain(ROSE);
    }
    // The printable HTML too.
    const html = async (t: TestApp, id: string) =>
      (
        await t.app.request(`https://books.example.com/api/invoices/${id}/pdf`, {
          headers: { Cookie: t.getCookie() },
        })
      ).text();
    const [ha, hb] = await Promise.all([html(a.t, a.invoiceId), html(b.t, b.invoiceId)]);
    expect(ha).toContain("--accent: #e11d48");
    expect(hb).not.toContain("#e11d48");
    expect(hb).not.toContain("Acme Inc.");
  });

  it("never serves one business's cached report to the other", async () => {
    const { a, b } = await twoBusinesses();
    enableBooksCache(a.t.db);
    enableBooksCache(b.t.db);
    const asOf = "/api/reports/balance-sheet?asOf=2025-12-31";
    const totalAssets = (r: { rows: Array<{ label: string; cells: unknown[] }> }) =>
      r.rows.find((x) => /^Total Assets/.test(x.label))?.cells[0];
    // Same currency, same report, same date: the same cache key in each business.
    expect(totalAssets((await a.t.request("GET", asOf)).json)).toBe(100);
    expect(totalAssets((await b.t.request("GET", asOf)).json)).toBe(250);
    expect(totalAssets((await a.t.request("GET", asOf)).json)).toBe(100);
    // A change in one drops only its own.
    await b.t.request("POST", "/api/resources/invoices", {
      clientSourceId: b.client.sourceId,
      status: "sent",
      createDate: "2025-04-01",
      lines: [{ name: "More work", qty: 1, unitCost: 50 }],
    });
    expect(totalAssets((await b.t.request("GET", asOf)).json)).toBe(300);
    expect(totalAssets((await a.t.request("GET", asOf)).json)).toBe(100);
  });

  it("takes restore points only through the business's own storage", async () => {
    const { a, b } = await twoBusinesses();
    const pitr = {
      getCurrentBookmark: vi.fn(async () => "0000aaaa-acme"),
      onNextSessionRestoreBookmark: vi.fn(async () => "0000bbbb-acme-undo"),
      getBookmarkForTime: vi.fn(async () => "0000cccc-acme-moment"),
    };
    configurePitr(a.t.sqlite, pitr);
    expect((await a.t.request("GET", "/api/backups")).json.pitrAvailable).toBe(true);
    expect((await b.t.request("GET", "/api/backups")).json.pitrAvailable).toBe(false);
    expect(await createRestorePoint(b.t.sqlite, "before_restore", "Globex", "1.0.0")).toBeNull();
    expect(pitr.getCurrentBookmark).not.toHaveBeenCalled();
    const point = await createRestorePoint(a.t.sqlite, "before_restore", "Acme", "1.0.0");
    expect(point).toMatchObject({ bookmark: "0000aaaa-acme" });
    expect(pitr.getCurrentBookmark).toHaveBeenCalledTimes(1);
    // Restoring in Globex never reaches Acme's object.
    const restore = await b.t.request("POST", "/api/backups/restore-points/restore", {
      id: point!.id,
      password: TEST_OWNER.password,
    });
    expect(restore.status).not.toBe(200);
    // Nor does restoring Globex to a moment.
    const moment = await b.t.request(
      "POST",
      "/api/backups/restore-moment",
      { at: new Date(Date.now() - 60 * 60 * 1000).toISOString(), password: TEST_OWNER.password },
      ip(),
    );
    expect(moment.status).toBe(501);
    expect(pitr.getBookmarkForTime).not.toHaveBeenCalled();
    expect(pitr.onNextSessionRestoreBookmark).not.toHaveBeenCalled();
  });

  it("keeps setup codes, backup grants, creates, rate limits and charge holds apart", async () => {
    // Setup codes: each business prints its own, and only its own works.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = app({ setupProtection: "code" });
    const d = app({ setupProtection: "code" });
    await c.request("GET", "/api/setup/status");
    await d.request("GET", "/api/setup/status");
    const codes = warn.mock.calls
      .map((call) => /setup code[^:]*: (\S+)/.exec(String(call[0]))?.[1])
      .filter(Boolean);
    expect(codes).toHaveLength(2);
    expect(codes[0]).not.toBe(codes[1]);
    const setUp = (t: TestApp, code: string | undefined) =>
      t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER, setupCode: code },
        ip(),
      );
    expect((await setUp(d, codes[0])).status).toBe(403);
    expect((await setUp(d, codes[1])).status).toBe(200);
    expect((await setUp(c, codes[0])).status).toBe(200);
    warn.mockRestore();

    const { a, b } = await twoBusinesses();

    // A backup grant from one business is no grant in the other.
    const grant = (
      await a.t.request(
        "POST",
        "/api/backups/authorize",
        { purpose: "download", password: TEST_OWNER.password },
        ip(),
      )
    ).json.grant as string;
    expect(grant).toBeTruthy();
    const download = (t: TestApp) =>
      t.app.request(`https://books.example.com/api/backups/download?grant=${grant}`, {
        headers: { Cookie: t.getCookie() },
      });
    expect((await download(b.t)).status).toBe(403);
    expect((await download(a.t)).status).toBe(200);

    // The same client request id makes a record in each business.
    const create = (t: TestApp, clientSourceId: string) =>
      t.request("POST", "/api/resources/invoices", {
        clientSourceId,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
        clientRequestId: "req-shared",
      });
    const [ca, cb] = await Promise.all([
      create(a.t, a.client.sourceId),
      create(b.t, b.client.sourceId),
    ]);
    expect([ca.status, cb.status]).toEqual([201, 201]);
    expect(ca.json.replayed).toBeUndefined();
    expect(cb.json.replayed).toBeUndefined();
    expect(cb.json.data.clientSourceId).toBe(b.client.sourceId);

    // In-memory rate limits count per business.
    expect(rateLimit(a.t.sqlite, "public:pdf:203.0.113.7", 1, 60_000)).toBe(true);
    expect(rateLimit(a.t.sqlite, "public:pdf:203.0.113.7", 1, 60_000)).toBe(false);
    expect(rateLimit(b.t.sqlite, "public:pdf:203.0.113.7", 1, 60_000)).toBe(true);

    // A charge held on invoice "1001" in one business doesn't hold up "1001" in the other.
    let release!: () => void;
    const held = oneAtATime(
      a.t.db,
      "1001",
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await expect(oneAtATime(b.t.db, "1001", async () => "globex")).resolves.toBe("globex");
    let acmeNext = false;
    const queued = oneAtATime(a.t.db, "1001", async () => {
      acmeNext = true;
    });
    await Promise.resolve();
    expect(acmeNext).toBe(false);
    release();
    await held;
    await queued;
    expect(acmeNext).toBe(true);
  });
});
