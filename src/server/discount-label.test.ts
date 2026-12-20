// The discount row shows its percent ("Discount (7%)") on every document view (FreshBooks parity, #501).
import { afterEach, describe, expect, it } from "vite-plus/test";
import { clients, estimates, invoices } from "../db/schema";
import {
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  renderEstimatePdfHtml,
  renderInvoicePdfHtml,
} from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { readablePdf } from "./pdf-test-text";
import {
  DOCUMENT_LANGUAGES,
  DOCUMENT_STRINGS,
  discountLabel,
  documentTranslator,
} from "../shared/document-i18n";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const lines = [{ name: "Consulting", qty: 1, unit_cost: "100.00", amount: "100.00" }];

async function setup(language: string | null = "en") {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  t.db
    .insert(clients)
    .values({
      sourceId: "c1",
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: "USD",
      language,
      rawJson: {},
    })
    .run();
  const doc = {
    clientSourceId: "c1",
    currencyCode: "USD",
    amount: "93.00",
    discountValue: "7",
    discountTotal: "-7.00",
    createDate: "2026-03-05",
    rawJson: { lines },
  };
  t.db
    .insert(invoices)
    .values({ ...doc, sourceId: "i1", invoiceNumber: "0001", status: "sent", outstanding: "93.00" })
    .run();
  t.db
    .insert(estimates)
    .values({ ...doc, sourceId: "e1", estimateNumber: "0001" })
    .run();
  return t;
}

describe("discount label", () => {
  it("shows the percent, or just the word for a flat or no discount", () => {
    const T = documentTranslator("en");
    expect(discountLabel(T, "7")).toBe("Discount (7%)");
    expect(discountLabel(T, "7.50")).toBe("Discount (7.5%)");
    expect(discountLabel(T, 0)).toBe("Discount");
    expect(discountLabel(T, null)).toBe("Discount");
    expect(discountLabel(documentTranslator("fr"), 7)).toBe("Remise (7%)");
    expect(discountLabel(documentTranslator("de"), 7)).toBe("Rabatt (7%)");
  });

  it("is translated in every document language", () => {
    for (const lang of DOCUMENT_LANGUAGES) {
      expect(DOCUMENT_STRINGS[lang].discountPercent).toBe(
        `${DOCUMENT_STRINGS[lang].discount} ({percent}%)`,
      );
    }
  });

  it("puts the percent on the invoice and estimate pages and PDFs", async () => {
    const t = await setup();
    expect(renderInvoicePdfHtml(t.db, "i1")).toContain("Discount (7%)");
    expect(renderEstimatePdfHtml(t.db, "e1")).toContain("Discount (7%)");
    expect(readablePdf(generateInvoicePdfBuffer(t.db, "i1")!)).toContain(
      String.raw`Discount \(7%\)`,
    );
    expect(readablePdf(generateEstimatePdfBuffer(t.db, "e1")!)).toContain(
      String.raw`Discount \(7%\)`,
    );
  });

  it("uses the client's language", async () => {
    const t = await setup("fr");
    expect(readablePdf(generateInvoicePdfBuffer(t.db, "i1")!)).toContain(String.raw`Remise \(7%\)`);
    expect(renderEstimatePdfHtml(t.db, "e1")).toContain("Remise (7%)");
  });
});
