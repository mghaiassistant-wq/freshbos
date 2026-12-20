import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businesses, invoices } from "../db/schema";
import { readSettings } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { readablePdf } from "./pdf-test-text";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  await t.request("PUT", "/api/settings/business", { locale: "en-US" });
  t.db
    .insert(invoices)
    .values({
      sourceId: "1001",
      invoiceNumber: "0001",
      status: "sent",
      organization: "Example Client Inc.",
      amount: "100.00",
      outstanding: "100.00",
      currencyCode: "USD",
      createDate: "2026-03-31",
      dueDate: "2026-04-30",
      rawJson: { lines: [{ name: "Consulting", qty: 1, unit_cost: "100.00", amount: "100.00" }] },
    })
    .run();
  return t;
}

async function pdfText(): Promise<string> {
  const res = await t!.app.request("https://books.example.com/api/invoices/1001/pdf?download=1", {
    headers: { Cookie: t!.getCookie() },
  });
  expect(res.status).toBe(200);
  return readablePdf(new Uint8Array(await res.arrayBuffer()));
}

const profile = async () => (await t!.request("GET", "/api/business-profile")).json;

describe("Settings → Business → Date Format (#586)", () => {
  it("writes dates on PDFs and in the portal in the chosen format; Automatic follows the locale", async () => {
    await setup();
    expect((await profile()).dateFormat).toBe("");
    expect(await pdfText()).toContain("03/31/2026");

    expect(
      (await t!.request("PUT", "/api/settings/business", { dateFormat: "dd/mm/yyyy" })).status,
    ).toBe(200);
    expect((await profile()).dateFormat).toBe("dd/mm/yyyy");
    const pdf = await pdfText();
    expect(pdf).toContain("31/03/2026");
    expect(pdf).toContain("30/04/2026");

    const share = await t!.request("GET", "/api/invoices/1001/share-link");
    const portal = await t!.request("GET", `/api/public/invoices/${share.json.token}`);
    expect(portal.json.data.business.dateFormat).toBe("dd/mm/yyyy");

    // Stored and sent as ISO all the same.
    const inv = await t!.request("GET", "/api/resources/invoices/1001");
    expect(JSON.stringify(inv.json)).toContain("2026-03-31");

    expect(
      (await t!.request("PUT", "/api/settings/business", { dateFormat: "yyyy-mm-dd" })).status,
    ).toBe(200);
    expect(await pdfText()).toContain("2026-03-31");
  });

  it("refuses a format FreshBooks doesn't have", async () => {
    await setup();
    const res = await t!.request("PUT", "/api/settings/business", { dateFormat: "dd.mm.yy" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/Date format/);
  });

  it("reads a FreshBooks import's date format, and Automatic can replace it", async () => {
    await setup();
    const id = String(
      (readSettings(t!.db) as Record<string, any>).business?.businessSourceId ?? "",
    );
    expect(id).not.toBe("");
    // What a FreshBooks import stores on the business (its `date_format`).
    t!.db
      .update(businesses)
      .set({ dateFormat: "dd/mm/yyyy" })
      .where(eq(businesses.sourceId, id))
      .run();
    expect((await profile()).dateFormat).toBe("dd/mm/yyyy");
    // Saving other business fields keeps it.
    await t!.request("PUT", "/api/settings/business", { name: "Acme Inc." });
    expect((await profile()).dateFormat).toBe("dd/mm/yyyy");
    expect(await pdfText()).toContain("31/03/2026");

    // Automatic: back to the locale's (en-US) numeric date.
    expect((await t!.request("PUT", "/api/settings/business", { dateFormat: "" })).status).toBe(
      200,
    );
    expect((await profile()).dateFormat).toBe("");
    expect(await pdfText()).toContain("03/31/2026");
    await t!.request("PUT", "/api/settings/business", { name: "Acme Inc." });
    expect((await profile()).dateFormat).toBe("");
  });

  it("writes the lock date in the refusal message in the chosen format (#761)", async () => {
    await setup();
    await t!.request("PUT", "/api/settings/accounting", { financialLockDate: "2020-12-31" });
    await t!.request("PUT", "/api/settings/business", { dateFormat: "dd/mm/yyyy" });
    const res = await t!.request("POST", "/api/expenses", {
      vendor: "Paper Co",
      amount: 12,
      date: "2020-06-01",
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("Your books are locked through 31/12/2020,");
  });
});
