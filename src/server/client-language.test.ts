// A client's language (FreshBooks parity): their PDFs, portal and default emails are in it.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { clients, estimates, invoices } from "../db/schema";
import { getOrCreatePublicToken } from "./services/auth-store";
import {
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  renderClientStatementHtml,
  renderInvoicePdfHtml,
} from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { readablePdf } from "./pdf-test-text";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  vi.unstubAllGlobals();
});

async function setup() {
  t = createTestApp({
    vars: { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test", EMAIL_FROM: "billing@example.com" },
  });
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<Record<string, any>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `msg_${sent.length}` }), { status: 200 });
    }),
  );
  const addClient = (sourceId: string, language: string | null) =>
    t!.db
      .insert(clients)
      .values({
        sourceId,
        organization: "Client Co",
        firstName: "Jane",
        email: "jane@example.com",
        pCountry: "FR",
        currencyCode: "EUR",
        language,
        rawJson: {},
      })
      .run();
  const addInvoice = (sourceId: string, clientSourceId: string) =>
    t!.db
      .insert(invoices)
      .values({
        sourceId,
        invoiceNumber: `00${sourceId}`,
        clientSourceId,
        status: "sent",
        currencyCode: "EUR",
        amount: "1234.50",
        outstanding: "1234.50",
        createDate: "2026-03-05",
        dueDate: "2026-04-04",
        rawJson: {
          lines: [{ name: "Consulting", qty: 1, unit_cost: "1234.50", amount: "1234.50" }],
        },
      })
      .run();
  addClient("fr-client", "fr");
  addClient("en-client", "en");
  addInvoice("41", "fr-client");
  addInvoice("42", "en-client");
  return { t, sent };
}

describe("client language", () => {
  it("gives a French client a French invoice page and PDF, with French dates and numbers", async () => {
    const { t } = await setup();
    const html = renderInvoicePdfHtml(t.db, "41") ?? "";
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain("Facturé à");
    expect(html).toContain("Date d&#39;échéance");
    expect(html).toContain("Montant dû (EUR)");
    expect(html).toContain("Sous-total");
    expect(html).toContain("Facture n° 0041");
    // Dates in the French numeric format (Date Format: Automatic): day first.
    expect(html).toContain("05/03/2026");
    expect(html).toContain("04/04/2026");
    expect(html).toMatch(/1\s234,50\s€/u);
    expect(html).not.toContain("Billed To");

    const pdf = readablePdf(generateInvoicePdfBuffer(t.db, "41")!);
    expect(pdf).toContain("FACTURÉ À");
    expect(pdf).toContain("DATE D'ÉCHÉANCE");
    expect(pdf).toContain(String.raw`Montant dû \(EUR\)`);
    // French separators are (non-breaking) spaces.
    expect(pdf).toMatch(/1\s234,50\s€/u);
    expect(pdf).not.toContain("BILLED TO");
  });

  it("keeps English documents for an English client of the same business", async () => {
    const { t } = await setup();
    const html = renderInvoicePdfHtml(t.db, "42") ?? "";
    expect(html).toContain("Billed To");
    expect(html).toContain("€1,234.50");
    const pdf = readablePdf(generateInvoicePdfBuffer(t.db, "42")!);
    expect(pdf).toContain("BILLED TO");
  });

  it("translates estimates and statements too", async () => {
    const { t } = await setup();
    t.db.update(clients).set({ language: "de" }).where(eq(clients.sourceId, "fr-client")).run();
    t.db
      .insert(estimates)
      .values({
        sourceId: "e1",
        estimateNumber: "0007",
        clientSourceId: "fr-client",
        currencyCode: "EUR",
        amount: "10.00",
        createDate: "2026-03-05",
        rawJson: { lines: [{ name: "Design", qty: 1, unit_cost: "10.00", amount: "10.00" }] },
      })
      .run();
    const pdf = readablePdf(generateEstimatePdfBuffer(t.db, "e1")!);
    expect(pdf).toContain("ANGEBOT NR. 0007");
    expect(pdf).toContain("ERSTELLT FÜR");
    const statement = renderClientStatementHtml(t.db, "fr-client") ?? "";
    expect(statement).toContain("Kontoauszug für");
    expect(statement).toContain("Rechnung Nr. 0041");
  });

  it("tells the portal to show the client's language and locale", async () => {
    const { t } = await setup();
    const fr = getOrCreatePublicToken(t.sqlite, "invoice", "41");
    const res = await t.request("GET", `/api/public/invoices/${fr}`);
    expect(res.status).toBe(200);
    expect(res.json.data.documentLocale).toEqual({ language: "fr", locale: "fr-FR" });

    const en = getOrCreatePublicToken(t.sqlite, "invoice", "42");
    const enRes = await t.request("GET", `/api/public/invoices/${en}`);
    expect(enRes.json.data.documentLocale.language).toBe("en");
  });

  it("writes the built-in email in the client's language, but never rewrites a saved template", async () => {
    const { t, sent } = await setup();
    const res = await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "41",
      attachPdf: false,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe(`Facture 0041 – ${TEST_BUSINESS.name}`);
    expect(sent[0].text).toMatch(/^Bonjour Jane,\n\nVeuillez trouver votre facture 0041\./);

    await t.request("PUT", "/api/settings/emails", {
      defaultSubject: "Invoice {{invoice_number}}",
    });
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "41",
      attachPdf: false,
    });
    expect(sent[1].subject).toBe("Invoice 0041");
  });

  it("writes the online link line and the attachment's file name in the client's language", async () => {
    const { t, sent } = await setup();
    const res = await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "41",
      attachPdf: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].text).toContain("Consultez la facture 0041 en ligne sur");
    expect(sent[0].text).not.toMatch(/View invoice|Pay now/);
    expect(sent[0].attachments.map((a: { filename: string }) => a.filename)).toEqual([
      "Facture-0041.pdf",
    ]);
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "42",
      attachPdf: true,
    });
    expect(sent[1].text).toContain("View invoice 0042 online at");
    expect(sent[1].attachments[0].filename).toBe("Invoice-0042.pdf");
  });

  it("saves a client's language on create and edit, defaulting to the business's", async () => {
    const { t } = await setup();
    const created = (
      await t.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
      })
    ).json.data;
    expect(created.language).toBe("en");
    const updated = await t.request("PUT", `/api/resources/clients/${created.sourceId}`, {
      language: "fr-CA",
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);
    expect(updated.json.data.language).toBe("fr");
    const row = t.db.select().from(clients).where(eq(clients.sourceId, created.sourceId)).get();
    expect(row?.language).toBe("fr");
  });
});
