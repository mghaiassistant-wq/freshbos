/**
 * Downloads and lists that used to pass the 32 MiB a Durable Object result may hold (#530): the
 * expense receipts ZIP, the client portal's bulk download, and GET /api/files. The test harness
 * throws like workerd when one RPC argument or result is over the limit (start-test-harness.ts);
 * some tests lower that limit (`rpcLimitBytes`) instead of making 32 MiB of files.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { MAX_UPLOAD_BYTES } from "./file-storage";
import { readStoredZip } from "./services/zip";
import { setup as portalSetup } from "./ops/client-portal-test-setup";
import { opCaller } from "./ops/domain-test-helpers";
import { RPC_LIMIT_BYTES } from "./start-test-harness";
import { createTestApp, TEST_OWNER } from "./test-utils";

const MiB = 1024 * 1024;

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

async function books(options: Parameters<typeof createTestApp>[1] = {}) {
  const t = createTestApp({}, options);
  apps.push(t);
  const r = await t.request("POST", "/api/setup", {
    business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "America/Toronto" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBe(200);
  return t;
}

/** A "PDF" of `size` bytes whose bytes say which one it is. */
function pdfBytes(size: number, n: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(`%PDF-1.4 receipt ${n}\n`));
  bytes[size - 1] = n;
  return bytes;
}

/** Uploads a receipt through the real route (multipart) and makes an expense with it. */
async function expenseWithReceipt(
  t: ReturnType<typeof createTestApp>,
  n: number,
  bytes: Uint8Array,
): Promise<string> {
  const form = new FormData();
  form.set("file", new Blob([bytes as BlobPart], { type: "application/pdf" }), `r${n}.pdf`);
  form.set("entityType", "expense");
  form.set("relation", "receipt");
  const up = await t.app.request("https://books.example.com/api/files/upload", {
    method: "POST",
    headers: { Cookie: t.getCookie() },
    body: form,
  });
  expect(up.status).toBe(201);
  const fileSourceId = ((await up.json()) as { data: { sourceId: string } }).data.sourceId;
  const exp = await t.request("POST", "/api/resources/expenses", {
    vendor: `Vendor ${n}`,
    date: "2026-11-02",
    amount: "10.00",
    receiptFileSourceId: fileSourceId,
  });
  expect(exp.status).toBe(201);
  return fileSourceId;
}

async function exportReceipts(t: ReturnType<typeof createTestApp>) {
  return t.app.request("https://books.example.com/api/expenses/receipts-export", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: t.getCookie() },
    body: JSON.stringify({ start: "2026-11-01", end: "2026-11-30" }),
  });
}

describe("Export Expense Receipts past 32 MiB (#530)", () => {
  it("streams four 9.5 MiB receipts (38 MiB) as one ZIP", async () => {
    const t = await books();
    const size = Math.floor(9.5 * MiB);
    expect(size).toBeLessThanOrEqual(MAX_UPLOAD_BYTES);
    for (let n = 1; n <= 4; n++) await expenseWithReceipt(t, n, pdfBytes(size, n));

    const res = await exportReceipts(t);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="Expense-Receipts-/,
    );
    const zip = new Uint8Array(await res.arrayBuffer());
    expect(zip.byteLength).toBeGreaterThan(RPC_LIMIT_BYTES);
    const entries = readStoredZip(zip);
    expect(entries.map((e) => e.name).sort()).toEqual([
      "2026-11-02_Vendor-1_10.00.pdf",
      "2026-11-02_Vendor-2_10.00.pdf",
      "2026-11-02_Vendor-3_10.00.pdf",
      "2026-11-02_Vendor-4_10.00.pdf",
    ]);
    for (const e of entries) {
      expect(e.data.byteLength).toBe(size);
      const n = Number(/Vendor-(\d)/.exec(e.name)![1]);
      expect(e.data[size - 1]).toBe(n);
    }
  });

  it("reads the files from R2 in the Worker: no file passes through the Durable Object", async () => {
    const t = await books();
    for (let n = 1; n <= 3; n++) await expenseWithReceipt(t, n, pdfBytes(600 * 1024, n));
    const gets: string[] = [];
    t.backend.bindings = {
      FILES: {
        async get(key: string) {
          gets.push(key);
          const bytes = t.storage.objects.get(key);
          return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
        },
      },
    };
    // Smaller than one receipt: the export works only if no file goes through an RPC.
    t.backend.rpcLimitBytes = 256 * 1024;
    const res = await exportReceipts(t);
    expect(res.status).toBe(200);
    expect(readStoredZip(new Uint8Array(await res.arrayBuffer()))).toHaveLength(3);
    expect(gets).toHaveLength(3);
    expect(gets.every((k) => k.startsWith("uploads/"))).toBe(true);
  });

  it("without R2 (files in the database), reads one file per call", async () => {
    const t = await books({ fileStorage: "database" });
    for (let n = 1; n <= 3; n++) await expenseWithReceipt(t, n, pdfBytes(1 * MiB, n));
    // 3 MiB of receipts, more than one call may return here, but each file is under it.
    t.backend.rpcLimitBytes = 1.5 * MiB;
    const res = await exportReceipts(t);
    expect(res.status).toBe(200);
    const entries = readStoredZip(new Uint8Array(await res.arrayBuffer()));
    expect(entries).toHaveLength(3);
    expect(entries.every((e) => e.data.byteLength === 1 * MiB)).toBe(true);
  });

  it("asks for a shorter range past the total size cap, and 404s when every file is missing", async () => {
    const t = await books();
    const a = await expenseWithReceipt(t, 1, pdfBytes(1024, 1));
    const b = await expenseWithReceipt(t, 2, pdfBytes(1024, 2));
    // Recorded sizes stand in for 600 MiB of real files.
    t.sqlite
      .prepare("UPDATE files SET byte_length = ? WHERE source_id IN (?, ?)")
      .run(300 * MiB, a, b);
    const big = await exportReceipts(t);
    expect(big.status).toBe(400);
    expect(((await big.json()) as { error: string }).error).toMatch(
      /600 MB of receipts\. Choose a shorter range \(up to 500 MB at a time\)/,
    );

    t.sqlite.prepare("UPDATE files SET byte_length = 1024").run();
    t.storage.objects.clear();
    const missing = await exportReceipts(t);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toMatch(/missing from storage/);
  });

  it("reads one file only when it's a receipt of an expense that isn't deleted", async () => {
    const t = await books();
    const call = opCaller(t);
    const receipt = await expenseWithReceipt(t, 1, pdfBytes(1024, 1));
    const ok = await call("POST", "/api/expenses/receipts-export", "expenses.exportReceiptFile", {
      fileSourceId: receipt,
    });
    expect(ok.status).toBe(200);
    expect((ok.data as { bytes: Uint8Array }).bytes.byteLength).toBe(1024);

    // A file that isn't attached to an expense (here, a logo) is not a receipt.
    await t.storage.put("uploads/logo.png", new Uint8Array([1, 2, 3]), "image/png");
    t.db
      .insert(schema.files)
      .values({
        sourceId: "logo-x",
        localPath: "uploads/logo.png",
        storageStatus: "stored",
        rawJson: {},
      })
      .run();
    for (const fileSourceId of ["logo-x", "nope"])
      expect(
        (
          await call("POST", "/api/expenses/receipts-export", "expenses.exportReceiptFile", {
            fileSourceId,
          })
        ).status,
      ).toBe(404);

    t.sqlite.prepare("UPDATE expenses SET visibility_state = 1").run();
    expect(
      (
        await call("POST", "/api/expenses/receipts-export", "expenses.exportReceiptFile", {
          fileSourceId: receipt,
        })
      ).status,
    ).toBe(404);
  });
});

/** A baseline JPEG header (SOF0, 10×10, RGB) padded to `size` bytes. */
function jpegLogo(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x03]);
  return bytes;
}

describe("client portal bulk download past the RPC limit (#530)", () => {
  it("makes each PDF in its own call, so a large logo on every PDF still downloads", async () => {
    const s = await portalSetup();
    const logo = jpegLogo(400 * 1024);
    await s.t.storage.put("uploads/logo-1.jpg", logo, "image/jpeg");
    s.t.db
      .insert(schema.files)
      .values({
        sourceId: "logo-1",
        originalFilename: "logo.jpg",
        localPath: "uploads/logo-1.jpg",
        mediaType: "image/jpeg",
        storageStatus: "stored",
        rawJson: { entityType: "logo" },
      })
      .run();
    s.t.setCookie(s.staffCookie);
    expect(
      (await s.t.request("PUT", "/api/settings/business", { logoFileSourceId: "logo-1" })).status,
    ).toBe(200);

    const b = await s.signIn("ap@acme.example.com");
    const docs = (await b.call("GET", "/api/portal/documents")).json.data;
    // Each PDF carries the 400 KB logo: three of them are more than one call may return here.
    s.t.backend.rpcLimitBytes = 1 * MiB;
    const res = await s.t.app.request("https://books.example.com/api/portal/download", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: b.cookie,
        "CF-Connecting-IP": "10.8.0.2",
      },
      body: JSON.stringify({
        invoices: docs.invoices.map((i: { token: string }) => i.token),
        estimates: [docs.estimates[0].token],
      }),
    });
    expect(res.status).toBe(200);
    const zip = new Uint8Array(await res.arrayBuffer());
    expect(zip.byteLength).toBeGreaterThan(1 * MiB);
    const entries = readStoredZip(zip);
    expect(entries.map((e) => e.name).sort()).toEqual([
      "Estimate-E-A1.pdf",
      "Invoice-A-001.pdf",
      "Invoice-A-002.pdf",
    ]);
    for (const e of entries) {
      expect(new TextDecoder().decode(e.data.subarray(0, 5))).toBe("%PDF-");
      expect(e.data.byteLength).toBeGreaterThan(logo.byteLength);
    }
  });
});

describe("GET /api/files past one page (#530)", () => {
  it("streams every file, one row per file with its links, page by page", async () => {
    const t = await books();
    const insert = t.sqlite.prepare(
      `INSERT INTO files (source_id, original_filename, local_path, media_type, byte_length,
         storage_status, raw_json) VALUES (?, ?, ?, 'application/pdf', 10, 'stored', ?)`,
    );
    const padding = "x".repeat(400);
    for (let i = 0; i < 2500; i++)
      insert.run(
        `f-${String(i).padStart(5, "0")}`,
        `file-${i}.pdf`,
        `uploads/f-${i}.pdf`,
        JSON.stringify({ origin: "upload", note: padding }),
      );
    // One file linked to two records stays one row.
    const link = t.sqlite.prepare(
      `INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation)
       VALUES ('f-00007', ?, ?, 'receipt')`,
    );
    link.run("expense", "exp-1");
    link.run("expense", "exp-2");

    // The whole list is more than one call may return here; each page of 1000 is under it.
    t.backend.rpcLimitBytes = 1 * MiB;
    const all = await t.request("GET", "/api/files");
    expect(all.status).toBe(200);
    const rows = all.json.data as Array<{ source_id: string; links: unknown[] }>;
    expect(rows).toHaveLength(2500);
    expect(new Set(rows.map((r) => r.source_id)).size).toBe(2500);
    expect(rows.find((r) => r.source_id === "f-00007")!.links).toHaveLength(2);

    const page = await t.request("GET", "/api/files?limit=10&offset=20");
    // The same order as the whole list.
    expect(page.json.data.map((r: { source_id: string }) => r.source_id)).toEqual(
      rows.slice(20, 30).map((r) => r.source_id),
    );
    expect(page.json.nextOffset).toBe(30);
  });
});
