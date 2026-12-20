// The client portal shows the same billing address as the invoice page and the PDF.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PaperDocumentSheet } from "../../components/kit/PaperDocument";
import { clientPayError, documentClient } from "./portal-data";
import { documentTranslator } from "../../../shared/document-i18n";

// The bill-to fields the portal payload carries (src/server/ops/public-shared.ts billTo).
const portalInvoice = {
  organization: "Acme Inc.",
  firstName: "Jane",
  lastName: "Doe",
  street: "100 Example St",
  street2: "Suite 200",
  city: "Springfield",
  province: "ON",
  postalCode: "00000",
  country: "CA",
};

describe("documentClient", () => {
  it("keeps the postal code and line 2 from the portal payload", () => {
    expect(documentClient(portalInvoice)).toMatchObject({
      street: "100 Example St",
      street2: "Suite 200",
      city: "Springfield",
      province: "ON",
      postalCode: "00000",
      country: "CA",
    });
  });

  it("renders the full address on the portal's document sheet", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentSheet
          data={{
            type: "invoice",
            documentNumber: "0001",
            issueDate: "2026-01-15",
            currencyCode: "EUR",
            client: documentClient(portalInvoice),
            company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
            lines: [],
          }}
        />
      </QueryClientProvider>,
    );
    for (const line of ["100 Example St", "Suite 200", "Springfield, ON 00000", "Canada"])
      expect(html).toContain(`<div>${line}</div>`);
  });
});

describe("clientPayError (#828)", () => {
  it("says the amount is below the smallest that can be paid online, not 'try again later'", () => {
    const t = documentTranslator("en");
    const msg = clientPayError(t, { status: 400, data: { code: "amount_too_small" } });
    expect(msg).toMatch(/below the smallest amount/);
    expect(msg).not.toMatch(/try again later/i);
  });
});
