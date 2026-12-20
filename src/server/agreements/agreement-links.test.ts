/**
 * Agreements QA round 5: the list filters by linked record (the links back from client, estimate,
 * invoice and recurring template pages), the audit trail's "awaiting countersignature" step, and
 * the signed PDF's labels in the client's language.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { agreementTranslator } from "../../shared/agreement-i18n";
import { createTypedResource } from "../repositories/resources";
import { generateAgreementPdfBuffer } from "../services/pdf-service";
import { readablePdf } from "../pdf-test-text";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { auditTrail, requireAgreement } from "./agreements";

type App = ReturnType<typeof createTestApp>;
let t: App;
const any = (v: unknown) => v as Record<string, any>;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
});

afterEach(() => t.close());

describe("agreement links", () => {
  it("lists the agreements linked to a client, estimate, invoice or recurring template", async () => {
    const client = any(createTypedResource(t.db, "clients", { organization: "Globex Corp" }));
    const other = any(createTypedResource(t.db, "clients", { organization: "Initech" }));
    const estimate = any(
      createTypedResource(t.db, "estimates", { clientSourceId: client.sourceId, amount: "100" }),
    );
    const invoice = any(
      createTypedResource(t.db, "invoices", { clientSourceId: client.sourceId, amount: "100" }),
    );
    const make = async (body: Record<string, unknown>) => {
      const res = await t.request("POST", "/api/agreements", {
        title: "Services",
        bodyHtml: "<p>Terms</p>",
        ...body,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };
    const linked = await make({
      clientSourceId: client.sourceId,
      estimateSourceId: estimate.sourceId,
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
    });
    const plain = await make({ clientSourceId: client.sourceId });
    await make({ clientSourceId: other.sourceId });

    const ids = async (query: string) =>
      (await t.request("GET", `/api/agreements?${query}`)).json.data.map((r: any) => r.sourceId);
    expect((await ids(`clientSourceId=${client.sourceId}`)).sort()).toEqual([linked, plain].sort());
    expect(await ids(`estimateSourceId=${estimate.sourceId}`)).toEqual([linked]);
    expect(await ids(`invoiceSourceId=${invoice.sourceId}`)).toEqual([linked]);
    expect(await ids("recurringProfileSourceId=rp-none")).toEqual([]);
    expect(await ids("projectSourceId=pr-none")).toEqual([]);
    const row = (await t.request("GET", `/api/agreements?invoiceSourceId=${invoice.sourceId}`)).json
      .data[0];
    expect(row).toMatchObject({ onSignedSendInvoice: true, onSignedActivateRecurring: false });
  });

  it("lists the agreements linked to a project (#478)", async () => {
    const client = any(createTypedResource(t.db, "clients", { organization: "Globex Corp" }));
    const project = any(
      createTypedResource(t.db, "projects", { title: "Website", clientSourceId: client.sourceId }),
    );
    const other = any(
      createTypedResource(t.db, "projects", { title: "Logo", clientSourceId: client.sourceId }),
    );
    const make = async (body: Record<string, unknown>) => {
      const res = await t.request("POST", "/api/agreements", {
        title: "Services",
        bodyHtml: "<p>Terms</p>",
        clientSourceId: client.sourceId,
        ...body,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };
    const linked = await make({ projectSourceId: project.sourceId });
    await make({ projectSourceId: other.sourceId });
    await make({});

    const res = await t.request("GET", `/api/agreements?projectSourceId=${project.sourceId}`);
    expect(res.status).toBe(200);
    expect(res.json.data.map((r: any) => r.sourceId)).toEqual([linked]);
    expect(res.json.data[0]).toMatchObject({
      agreementNumber: expect.any(String),
      title: "Services",
    });
  });

  it("shows the awaiting-countersignature step in the audit trail, in every language", async () => {
    const res = await t.request("POST", "/api/agreements", {
      title: "Services",
      bodyHtml: "<p>Terms</p>",
    });
    const id = res.json.data.sourceId as string;
    t.db
      .insert(schema.agreementEvents)
      .values({
        agreementSourceId: id,
        action: "awaiting_countersign",
        createdAt: new Date().toISOString(),
      })
      .run();
    const row = requireAgreement(t.db, id);
    expect(auditTrail(t.db, row).map((l) => l.text)).toContain(
      "Everyone signed: waiting for the countersignature",
    );
    expect(auditTrail(t.db, row, agreementTranslator("fr")).map((l) => l.text)).toContain(
      "Tous ont signé : en attente de la contresignature",
    );
  });

  it("writes the PDF's labels with the language's punctuation, and the effective date in full", () => {
    // Fonts are embedded since #474: read the text back as a PDF reader would.
    const pdfBuf = (language: string) =>
      generateAgreementPdfBuffer(t.db, {
        sourceId: "agr-test",
        number: "AGR-0001",
        title: "Contrat",
        contentHtml: "<p>Conditions</p>",
        contentHash: null,
        language,
        clientName: "Acme Inc.",
        effectiveDate: "2027-01-04",
        signers: [],
        countersign: null,
        events: [],
        images: null,
      })!;
    const pdf = (language: string) => readablePdf(new Uint8Array(pdfBuf(language)));
    const fr = pdf("fr");
    expect(fr).toContain("Préparé pour : Acme Inc.");
    expect(fr).toContain("Date d'entrée en vigueur : 4 janvier 2027");
    const en = pdf("en");
    expect(en).toContain("Prepared for: Acme Inc.");
    expect(en).toContain("Effective date: January 4, 2027");
  });
});
