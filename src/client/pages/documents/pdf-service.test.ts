// Regression tests for the server document renderer (src/server/services/pdf-service.ts).
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDatabase, WORKER_SCHEMA_DDL } from "../../../db/client";
import { migrateDatabase } from "../../../db/migrations";
import { clients, estimates, invoices, payments } from "../../../db/schema";
import { readablePdf } from "../../../server/pdf-test-text";
import {
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  pdfTextWidth,
  renderClientStatementHtml,
  renderEstimatePdfHtml,
  renderInvoicePdfHtml,
} from "../../../server/services/pdf-service";

let sqlite: ReturnType<typeof createDatabase>["sqlite"] | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function setup() {
  const database = createDatabase(":memory:");
  sqlite = database.sqlite;
  sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(sqlite);
  const db = database.db;
  db.insert(invoices)
    .values({
      sourceId: "inv-1",
      invoiceNumber: "0001",
      organization: "Société Générale",
      currencyCode: "EUR",
      amount: "100.00",
      outstanding: "50.00",
      createDate: "2026-01-15",
      rawJson: { lines: [{ name: "Consulting", qty: 1, unit_cost: "100.00", amount: "100.00" }] },
    })
    .run();
  db.insert(payments)
    .values({
      sourceId: "pay-1",
      invoiceSourceId: "inv-1",
      type: '<img src=x onerror="alert(1)">',
      note: "<script>alert('xss')</script>",
      amount: "50.00",
      currencyCode: "EUR",
      date: "2026-01-16",
      rawJson: {},
    })
    .run();
  return db;
}

describe("pdf-service", () => {
  it("escapes payment notes and types in the invoice HTML view", () => {
    const db = setup();
    const html = renderInvoicePdfHtml(db, "inv-1") ?? "";
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
    expect(html).toContain("Content-Security-Policy");
    expect(html).not.toMatch(/onclick=/);
  });

  it("shows an overpaid invoice's total as paid and the rest as overpaid", () => {
    const db = setup();
    db.insert(invoices)
      .values({
        sourceId: "inv-over",
        invoiceNumber: "0002",
        organization: "Acme Inc.",
        currencyCode: "USD",
        amount: "200.00",
        paidAmount: "250.00",
        outstanding: "0.00",
        createDate: "2026-01-15",
        rawJson: { lines: [{ name: "Consulting", qty: 1, unit_cost: "200.00", amount: "200.00" }] },
      })
      .run();
    const html = renderInvoicePdfHtml(db, "inv-over") ?? "";
    const row = (label: string) =>
      html.match(new RegExp(`${label}</td>\\s*<td class="val">([^<]+)</td>`))?.[1];
    expect(row("Amount Paid")).toBe("$200.00");
    expect(row("Overpaid")).toBe("$50.00");
    // A partly paid invoice has no Overpaid row.
    expect(renderInvoicePdfHtml(db, "inv-1")).not.toContain("Overpaid");
  });

  it("returns null for unknown ids instead of another record", () => {
    const db = setup();
    expect(renderInvoicePdfHtml(db, "999")).toBeNull();
    expect(generateInvoicePdfBuffer(db, "999")).toBeNull();
    expect(renderEstimatePdfHtml(db, "1")).toBeNull();
    expect(renderClientStatementHtml(db, "1")).toBeNull();
  });

  it("renders a blank sender block when no business settings exist", () => {
    const db = setup();
    const html = renderInvoicePdfHtml(db, "inv-1") ?? "";
    expect(html).not.toContain('class="company-name"');
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/Tax Registration|\(13%/);
  });

  it("keeps accented characters in the binary PDF", () => {
    const db = setup();
    const buf = generateInvoicePdfBuffer(db, "inv-1");
    expect(buf).not.toBeNull();
    const text = readablePdf(buf!);
    expect(text).toContain("Société Générale");
    expect(text.startsWith("%PDF-1.7")).toBe(true);
  });

  it("shows valid-until, proposal sections and deposit on estimates", () => {
    const db = setup();
    db.insert(estimates)
      .values({
        sourceId: "est-1",
        estimateNumber: "E-7",
        organization: "Acme Inc.",
        currencyCode: "EUR",
        amount: "200.00",
        createDate: "2026-02-01",
        rawJson: {
          documentType: "proposal",
          dueDate: "2026-03-01",
          depositPercent: 25,
          proposalSections: [{ id: "a", title: "Scope", content: "Build the <thing>" }],
          lines: [{ name: "Work", qty: 2, unit_cost: "100.00", amount: "200.00" }],
        },
      })
      .run();
    const html = renderEstimatePdfHtml(db, "est-1") ?? "";
    expect(html).toContain("Valid Until");
    expect(html).toContain("Proposal Number");
    expect(html).toContain("Build the &lt;thing&gt;");
    expect(html).toContain("Deposit requested (25%)");
    const pdf = readablePdf(generateEstimatePdfBuffer(db, "est-1")!);
    expect(pdf).toContain("VALID UNTIL");
    expect(pdf).toContain("SCOPE");
    expect(pdf).toContain(String.raw`Deposit requested \(25%\)`);
  });

  it("translates default proposal section titles into the client's language", () => {
    const db = setup();
    db.insert(clients)
      .values({ sourceId: "cl-fr", organization: "Acme SARL", language: "fr", rawJson: {} })
      .run();
    db.insert(estimates)
      .values({
        sourceId: "est-fr",
        estimateNumber: "E-8",
        clientSourceId: "cl-fr",
        currencyCode: "EUR",
        amount: "100.00",
        createDate: "2026-02-01",
        rawJson: {
          documentType: "proposal",
          proposalSections: [
            { id: "a", type: "overview", title: "Overview", content: "Texte" },
            { id: "b", type: "scope", title: "Scope", content: "Texte" },
            { id: "c", type: "timeline", title: "Mon calendrier", content: "Texte" },
          ],
          lines: [{ name: "Work", qty: 1, unit_cost: "100.00", amount: "100.00" }],
        },
      })
      .run();
    const html = renderEstimatePdfHtml(db, "est-fr") ?? "";
    expect(html).toContain("Aperçu");
    expect(html).toContain("Périmètre");
    // A title the owner typed is kept.
    expect(html).toContain("Mon calendrier");
    expect(html).not.toMatch(/>Overview<|>Scope</);
    const pdf = readablePdf(generateEstimatePdfBuffer(db, "est-fr")!);
    expect(pdf).not.toContain("OVERVIEW");
    expect(pdf).not.toContain("(SCOPE)");
  });

  it("repeats the header and numbers pages on long invoices", () => {
    const db = setup();
    const lines = Array.from({ length: 60 }, (_, i) => ({
      name: `Item ${i + 1}`,
      qty: 1,
      unit_cost: "1.00",
      amount: "1.00",
    }));
    db.insert(invoices)
      .values({
        sourceId: "inv-long",
        invoiceNumber: "0002",
        currencyCode: "EUR",
        amount: "60.00",
        createDate: "2026-01-15",
        rawJson: { lines },
      })
      .run();
    const pdf = readablePdf(generateInvoicePdfBuffer(db, "inv-long")!);
    expect(pdf).toContain(String.raw`Invoice #0002 \(continued\)`);
    expect(pdf).toMatch(/Page 1 of [2-9]/);
    expect((pdf.match(/\(LINE TOTAL\)/g) ?? []).length).toBeGreaterThan(1);
  });

  it("prints the client's full address everywhere: line 2 and postal code included", () => {
    const db = setup();
    const address = {
      street: "100 Example St",
      street2: "Suite 200",
      city: "Springfield",
      province: "ON",
      code: "00000",
      country: "CA",
    };
    db.insert(clients)
      .values({
        sourceId: "cl-1",
        organization: "Acme Inc.",
        pStreet: address.street,
        pStreet2: address.street2,
        pCity: address.city,
        pProvince: address.province,
        pCode: address.code,
        pCountry: address.country,
        rawJson: {},
      })
      .run();
    db.insert(invoices)
      .values({
        sourceId: "inv-addr",
        invoiceNumber: "0003",
        clientSourceId: "cl-1",
        organization: "Acme Inc.",
        ...address,
        currencyCode: "EUR",
        amount: "10.00",
        createDate: "2026-01-15",
        rawJson: { lines: [{ name: "Work", qty: 1, unit_cost: "10.00", amount: "10.00" }] },
      })
      .run();
    db.insert(estimates)
      .values({
        sourceId: "est-addr",
        estimateNumber: "E-3",
        clientSourceId: "cl-1",
        organization: "Acme Inc.",
        ...address,
        currencyCode: "EUR",
        amount: "10.00",
        createDate: "2026-01-15",
        rawJson: { lines: [{ name: "Work", qty: 1, unit_cost: "10.00", amount: "10.00" }] },
      })
      .run();
    const expected = ["100 Example St", "Suite 200", "Springfield, ON 00000", "Canada"];
    const outputs = {
      invoiceHtml: renderInvoicePdfHtml(db, "inv-addr") ?? "",
      estimateHtml: renderEstimatePdfHtml(db, "est-addr") ?? "",
      statementHtml: renderClientStatementHtml(db, "cl-1") ?? "",
      invoicePdf: readablePdf(generateInvoicePdfBuffer(db, "inv-addr")!),
      estimatePdf: readablePdf(generateEstimatePdfBuffer(db, "est-addr")!),
      statementPdf: readablePdf(generateClientStatementPdfBuffer(db, "cl-1")!),
    };
    for (const [name, out] of Object.entries(outputs)) {
      for (const line of expected) expect(out, `${name}: ${line}`).toContain(line);
    }
  });

  it("measures text with real Helvetica widths", () => {
    expect(pdfTextWidth("iiii", 10)).toBeCloseTo(8.88, 2);
    expect(pdfTextWidth("MMMM", 10)).toBeCloseTo(33.32, 2);
    expect(pdfTextWidth("é", 10)).toBe(pdfTextWidth("e", 10));
  });
});
