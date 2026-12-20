// The read-only document sheet the client portal shows, in the client's language.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  moveItem,
  PaperDocumentEditor,
  PaperDocumentSheet,
  switchDepositMode,
  trackSave,
} from "./PaperDocument";
import { mapClientRowToPaperClient } from "../../pages/forms";
import { defaultLateFee } from "../../../shared/late-payments";
import type { PaperDocumentData } from "./PaperDocument";
import type { DocumentLocale } from "../../../shared/document-i18n";

const data: PaperDocumentData = {
  type: "invoice",
  documentNumber: "0041",
  issueDate: "2026-03-05",
  dueDate: "2026-04-04",
  currencyCode: "EUR",
  client: { organization: "Client Co" },
  company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
  lines: [{ name: "Consulting", rate: 1234.5, qty: 1 }],
  notes: "Merci",
};

function render(documentLocale?: DocumentLocale) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <PaperDocumentSheet data={data} documentLocale={documentLocale} />
    </QueryClientProvider>,
  );
}

describe("PaperDocumentSheet language", () => {
  it("shows a French client's invoice in French, with French dates and numbers", () => {
    const html = render({ language: "fr", locale: "fr-FR" });
    expect(html).toContain("Facturé à");
    expect(html).toContain("Date d&#x27;échéance");
    expect(html).toContain("Numéro de facture");
    expect(html).toContain("Montant dû (EUR)");
    expect(html).toContain("Sous-total");
    expect(html).toContain("05/03/2026");
    expect(html).toMatch(/1\s234,50\s€/u);
    expect(html).not.toContain("Billed To");
  });

  it("keeps English labels without a client language", () => {
    const html = render();
    expect(html).toContain("Billed To");
    expect(html).toContain("Amount Due (EUR)");
  });
});

describe("PaperDocumentSheet taxes", () => {
  it("prints the client's tax ID and each tax's registration number (FreshBooks)", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentSheet
          data={{
            ...data,
            client: { organization: "Client Co", vatName: "VAT", vatNumber: "VAT-CLIENT-1" },
            taxes: [{ name: "GST", percent: 5, registrationNumber: "GST-0001", amount: 61.73 }],
          }}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("<div>VAT: VAT-CLIENT-1</div>");
    expect(html).toContain("GST (5% #GST-0001)");
  });

  it("reads the client's tax ID from the document, with its name", () => {
    const client = mapClientRowToPaperClient(undefined, {
      organization: "Client Co",
      vat_name: "GST",
      vat_number: "GST-CLIENT-2",
    });
    expect([client?.vatName, client?.vatNumber]).toEqual(["GST", "GST-CLIENT-2"]);
  });
});

describe("PaperDocumentEditor late-payment settings", () => {
  const renderEditor = (client: PaperDocumentData["client"]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentEditor
          type="invoice"
          initialData={{ client }}
          onCancel={() => {}}
          onSaveDraft={() => {}}
          onSend={() => {}}
        />
      </QueryClientProvider>,
    );

  it("shows the client's own reminders and late fee as On when the invoice doesn't set them", () => {
    const html = renderEditor({
      organization: "Client Co",
      lateReminders: [{ position: 1, enabled: true, delay: 3, when: "after", body: "" }],
      lateFee: { ...defaultLateFee(), enabled: true, value: "5" },
    });
    expect(html).toContain("Client&#x27;s settings: ");
    expect(html).not.toContain(">Off<");
  });
});

describe("PaperDocumentEditor lines", () => {
  const twoLines = [
    { id: "a", name: "Design", rate: 100, qty: 1 },
    { id: "b", name: "Hosting", rate: 20, qty: 1 },
  ];
  const renderEditor = (linesLockedReason?: string) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentEditor
          type="estimate"
          mode="edit"
          initialData={{ client: { organization: "Acme Inc." }, lines: twoLines }}
          linesLockedReason={linesLockedReason}
          onCancel={() => {}}
          onSaveDraft={() => {}}
          onSend={() => {}}
        />
      </QueryClientProvider>,
    );

  it("gives each line a keyboard-usable reorder handle (#518)", () => {
    const html = renderEditor();
    expect(html).toContain('aria-label="Reorder line 1 (Design)"');
    expect(html).toContain('aria-label="Reorder line 2 (Hosting)"');
    expect(html).toContain("Press the Up or Down arrow to move the line.");
    expect(html).toContain('draggable="true"');
    expect(html).not.toMatch(/<fieldset[^>]*disabled/);
  });

  it("makes a converted estimate's lines, discount and deposit read-only, saying why (#528)", () => {
    const html = renderEditor("This estimate was converted to an invoice.");
    expect(html).toMatch(/<fieldset[^>]*disabled/);
    expect(html).toContain('aria-describedby="ui-paper-lines-locked"');
    expect(html).toContain("This estimate was converted to an invoice.");
    expect(html).toContain('draggable="false"');
    // Add a Line and Add a Discount are inside the disabled fieldset; Notes are not.
    const fieldset = html.slice(html.indexOf("<fieldset"), html.indexOf("</fieldset>"));
    expect(fieldset).toContain("+ Add a Line");
    expect(fieldset).toContain("Add a Discount");
    expect(fieldset).not.toContain("Notes");
  });
});

describe("moveItem", () => {
  it("moves an item up or down, keeping the rest in order", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
  });
});

describe("mapClientRowToPaperClient", () => {
  it("carries the client's currency and late-payment settings to the editor", () => {
    const c = mapClientRowToPaperClient({
      id: 1,
      sourceId: "1",
      organization: "Client Co",
      firstName: null,
      lastName: null,
      email: null,
      phone: null,
      currencyCode: "EUR",
      visibilityState: 0,
      updatedAt: null,
      lateRemindersJson: [{ enabled: true, delay: 1, when: "after" }],
      lateFeeJson: null,
    });
    expect(c?.currencyCode).toBe("EUR");
    expect(c?.lateReminders?.[0]).toMatchObject({ enabled: true, delay: 1 });
    expect(c?.lateFee).toBeNull();
  });

  it("shows an issued document's own client name, as the PDF and the client portal do", () => {
    const row = {
      id: 1,
      sourceId: "1",
      organization: "Acme Inc. (renamed)",
      firstName: "Jane",
      lastName: "Doe",
      email: null,
      phone: null,
      currencyCode: "USD",
      visibilityState: 0,
      updatedAt: null,
    };
    const doc = { organization: "Acme Inc.", fname: "Jane", lname: "Roe", customerid: 1 };
    expect(mapClientRowToPaperClient(row, doc, { issued: true })).toMatchObject({
      organization: "Acme Inc.",
      contactName: "Jane Roe",
    });
    // The editor (picking a client fills the document in) still shows the client's record.
    expect(mapClientRowToPaperClient(row, doc)?.organization).toBe("Acme Inc. (renamed)");
    // An imported document without its own copy falls back to the client.
    expect(mapClientRowToPaperClient(row, { customerid: 1 }, { issued: true })?.organization).toBe(
      "Acme Inc. (renamed)",
    );
  });
});

describe("switchDepositMode", () => {
  it("keeps the deposit when switching between a percent and a flat amount", () => {
    // 25% of 792.45 = 198.11; no flat amount typed yet.
    const pct = { mode: "percent" as const, percent: 25, flat: 0, amount: 198.11, base: 792.45 };
    expect(switchDepositMode(pct, "amount")).toEqual({ mode: "amount", percent: 25, flat: 198.11 });
    // A flat 100 of 400 becomes 25%.
    const flat = { mode: "amount" as const, percent: 0, flat: 100, amount: 100, base: 400 };
    expect(switchDepositMode(flat, "percent")).toEqual({ mode: "percent", percent: 25, flat: 100 });
    // A value already typed for the new type wins.
    expect(switchDepositMode({ ...pct, flat: 50 }, "amount").flat).toBe(50);
  });
});

describe("trackSave (unsaved changes, follow-up on #540)", () => {
  it("counts the document as saved while a save runs and after it succeeds", async () => {
    const saved = { current: "a" as string | null };
    let during: string | null = null;
    await trackSave(saved, "b", () => {
      during = saved.current;
    });
    expect(during).toBe("b");
    expect(saved.current).toBe("b");
  });

  it("keeps the changes unsaved when the save fails and the handler returns false", async () => {
    const saved = { current: "a" as string | null };
    // The page's handler caught a 500, showed "Couldn't save the invoice" and stayed.
    await trackSave(saved, "b", async () => false);
    expect(saved.current).toBe("a");
  });

  it("keeps the changes unsaved when the save throws", async () => {
    const saved = { current: null as string | null };
    await expect(
      trackSave(saved, "b", async () => {
        throw new Error("500");
      }),
    ).rejects.toThrow("500");
    expect(saved.current).toBeNull();
  });
});
