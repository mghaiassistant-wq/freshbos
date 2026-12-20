// The client portal's own words (footer) follow the client's language, like the document.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { documentTranslator } from "../../shared/document-i18n";
import { depositBannerKey, PortalShell, selectedInstallmentsDue } from "./public-portal";

describe("PortalShell", () => {
  it("writes the footer in the client's language", () => {
    const html = renderToStaticMarkup(
      <PortalShell t={documentTranslator("fr")}>
        <p>Facture</p>
      </PortalShell>,
    );
    expect(html).toContain("Connectez-vous pour voir tous vos documents");
    expect(html).toContain("Propulsé par Freshbos");
    expect(html).not.toContain("Sign in to see all your documents");
  });

  it("stays in English without a translator", () => {
    const html = renderToStaticMarkup(
      <PortalShell>
        <p>Invoice</p>
      </PortalShell>,
    );
    expect(html).toContain("Sign in to see all your documents");
    expect(html).toContain("Powered by Freshbos");
  });
});

describe("depositBannerKey", () => {
  it("only says to pay the deposit now when the client can pay online", () => {
    const fr = documentTranslator("fr");
    expect(depositBannerKey(true, "due")).toBe("depositDueBanner");
    expect(depositBannerKey(true, "partial")).toBe("depositPartialBanner");
    const offline = depositBannerKey(false, "due");
    expect(offline).toBe("depositDueOfflineBanner");
    expect(documentTranslator("en")(offline, { amount: "$50.00", total: "$200.00" })).toBe(
      "Deposit due: $50.00. Total due: $200.00.",
    );
    expect(fr(offline, { amount: "50,00 $", total: "200,00 $" })).not.toMatch(/maintenant/);
  });
});

describe("ticking installments to pay (#314)", () => {
  it("adds up the next installment and the ones after it, never more than the balance", () => {
    const open = [{ due: "400.00" }, { due: "300.00" }, { due: "300.00" }];
    expect(selectedInstallmentsDue(open, 1, 1000)).toBe(400);
    expect(selectedInstallmentsDue(open, 2, 1000)).toBe(700);
    expect(selectedInstallmentsDue(open, 3, 950)).toBe(950);
  });

  it("adds KWD installments to the fils (#460)", () => {
    const kwd = [{ due: "3.335" }, { due: "3.335" }, { due: "3.336" }];
    expect(selectedInstallmentsDue(kwd, 2, 10.006)).toBe(6.67);
    expect(selectedInstallmentsDue(kwd, 3, 10.006)).toBe(10.006);
  });
});
