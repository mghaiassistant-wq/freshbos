import { describe, expect, it } from "vite-plus/test";
import { LINK_REMOVED, redactDocumentLinks, sentEmailModuleAllows } from "./account-emails";

describe("sent emails and document modules", () => {
  it("needs the module of the emailed document", () => {
    expect(sentEmailModuleAllows("invoice", { invoices: false, clients: true })).toBe(false);
    expect(sentEmailModuleAllows("invoice", { invoices: true })).toBe(true);
    expect(sentEmailModuleAllows("estimate", { invoices: true })).toBe(false);
    expect(sentEmailModuleAllows("agreement", { estimates: true })).toBe(true);
    expect(sentEmailModuleAllows("payment", { payments: true })).toBe(true);
    expect(sentEmailModuleAllows("client_statement", { estimates: true })).toBe(false);
    expect(sentEmailModuleAllows(null, { clients: true })).toBe(false);
  });

  it("removes links to documents the reader can't see", () => {
    const body =
      "Invoice: https://books.example.com/view/invoice/abc123 and estimate /view/estimate/def456.";
    expect(redactDocumentLinks(body, { invoices: true, estimates: true })).toBe(body);
    const noInvoices = redactDocumentLinks(body, { estimates: true });
    expect(noInvoices).not.toContain("abc123");
    expect(noInvoices).toContain(LINK_REMOVED);
    expect(noInvoices).toContain("def456");
    expect(redactDocumentLinks(body, {})).not.toContain("def456");
  });
});
