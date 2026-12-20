/**
 * Text fitting in the hand-written PDFs: with long French and German labels, long names and
 * 999,999,999.99 amounts, no two text runs of an invoice, estimate, proposal, statement or agreement
 * overlap, every run stays on the page, and header labels wrap at their own size instead of shrinking.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessSettings, clients, estimates, invoices } from "../db/schema";
import {
  generateAgreementPdfBuffer,
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
} from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { overlappingTextBoxes, pdfTextBoxes } from "./pdf-test-text";
import type { PdfTextBox } from "./pdf-test-text";
import { DOCUMENT_LANGUAGES } from "../shared/document-i18n";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const BIG = "999999999.99";
const LONG_ORG = "Ölwerk Großhandelsgesellschaft für Industriebedarf und Anlagenbau mbH & Co. KG";

async function setup(language: string) {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  t.db
    .update(businessSettings)
    .set({
      companyName: "Acme Internationale Beratungsgesellschaft für Gestaltung und Entwicklung",
      street: "Rue de la Longue Adresse Fictive Numéro Cent Vingt-Trois, Bâtiment B",
      city: "Saint-Rémy-de-Provence",
      phone: "+33 1 23 45 67 89",
      email: "facturation.internationale@example.com",
    })
    .run();
  t.db
    .insert(clients)
    .values({
      sourceId: "c1",
      organization: LONG_ORG,
      firstName: "Jane",
      lastName: "Example-Doppelname-Mustermann",
      email: "jane@example.com",
      pStreet: "Industriestraße 1234, Gebäude Nord, Eingang Süd, Hinterhof",
      pCity: "Frankfurt am Main",
      pCountry: "DE",
      currencyCode: "EUR",
      language,
      rawJson: {},
    })
    .run();
  const line = {
    name: "Vollständige Neugestaltung der Unternehmenswebseite mit Mehrsprachigkeit und Barrierefreiheit",
    description: "Konzeption, Gestaltung, Umsetzung und Qualitätssicherung",
    qty: 1,
    unit_cost: BIG,
    amount: BIG,
  };
  t.db
    .insert(invoices)
    .values({
      sourceId: "i1",
      invoiceNumber: "RE-2026-000000001234",
      poNumber: "Bestellung-2026-ABCDEFGH-0001",
      clientSourceId: "c1",
      status: "sent",
      currencyCode: "EUR",
      amount: BIG,
      outstanding: BIG,
      createDate: "2026-09-30",
      dueDate: "2026-12-31",
      rawJson: { lines: [line] },
    })
    .run();
  for (const [sourceId, documentType] of [
    ["e1", "estimate"],
    ["e2", "proposal"],
  ]) {
    t.db
      .insert(estimates)
      .values({
        sourceId,
        estimateNumber: "AN-2026-000000001234",
        clientSourceId: "c1",
        status: "sent",
        currencyCode: "EUR",
        amount: BIG,
        createDate: "2026-09-30",
        rawJson: {
          lines: [line],
          documentType,
          dueDate: "2026-12-31",
          proposalSections: [{ title: "Überblick", content: "<p>Ein langer Absatz.</p>" }],
        },
      })
      .run();
  }
  return t;
}

function check(bytes: Uint8Array | Buffer | null, what: string): PdfTextBox[] {
  expect(bytes, what).toBeTruthy();
  const boxes = pdfTextBoxes(new Uint8Array(bytes!));
  expect(boxes.length, what).toBeGreaterThan(5);
  expect(overlappingTextBoxes(boxes), what).toEqual([]);
  for (const b of boxes) {
    expect(b.x, `${what}: ${b.text}`).toBeGreaterThanOrEqual(40);
    expect(b.x + b.width, `${what}: ${b.text}`).toBeLessThanOrEqual(572);
    expect(b.fontSize, `${what}: ${b.text}`).toBeGreaterThanOrEqual(6);
  }
  return boxes;
}

describe("PDF text fitting", () => {
  for (const language of DOCUMENT_LANGUAGES) {
    it(`keeps every text run apart and on the page (${language})`, async () => {
      const t = await setup(language);
      const invoice = check(generateInvoicePdfBuffer(t.db, "i1"), `${language} invoice`);
      check(generateEstimatePdfBuffer(t.db, "e1"), `${language} estimate`);
      const proposal = check(generateEstimatePdfBuffer(t.db, "e2"), `${language} proposal`);
      const statement = check(
        generateClientStatementPdfBuffer(t.db, "c1"),
        `${language} statement`,
      );
      check(
        generateAgreementPdfBuffer(t.db, {
          sourceId: "a1",
          number: "AGR-0001",
          title: "Rahmenvertrag über die Erbringung von Beratungs- und Entwicklungsleistungen",
          contentHtml: "<p>Die Parteien vereinbaren Folgendes.</p>",
          contentHash: "a".repeat(64),
          language,
          clientName: LONG_ORG,
          effectiveDate: "2026-10-01",
          signers: [
            {
              name: "Jane Example-Doppelname-Mustermann von und zu Beispielhausen",
              email: "jane.example-doppelname-mustermann@example.com",
              signedAt: "2026-10-02T10:11:12Z",
              type: "typed",
              text: "Jane Example-Doppelname-Mustermann von und zu Beispielhausen",
              image: null,
            },
          ],
          countersign: null,
          events: [
            {
              at: "2026-10-02T10:11:12Z",
              text: "Signed by Jane Example-Doppelname-Mustermann",
              details: "203.0.113.7 · Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
            },
          ],
        }),
        `${language} agreement`,
      );
      // Header labels keep their size: they wrap rather than shrink.
      for (const [what, boxes] of [
        ["invoice", invoice],
        ["proposal", proposal],
        ["statement", statement],
      ] as const) {
        // The labels: the bold capitals (no digits) at the top of the first page.
        const labels = boxes.filter(
          (b) =>
            b.page === 1 &&
            b.bold &&
            b.y > 560 &&
            b.fontSize < 10 &&
            !/\d/.test(b.text) &&
            b.text === b.text.toLocaleUpperCase(),
        );
        expect(labels.length, what).toBeGreaterThanOrEqual(5);
        for (const l of labels) expect(l.fontSize, `${what}: ${l.text}`).toBe(8.5);
      }
    });
  }
});
