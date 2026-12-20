/**
 * POST /api/portal/download { invoices: [token], estimates: [token] }: several of the signed-in
 * client's invoices and estimates as PDFs at once (FreshBooks: in a client account, check the
 * documents, then Bulk Actions → Download PDF,
 * https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * `portal.download` checks the selection and returns the list of documents (no PDFs). The route
 * then asks for each PDF with its own `portal.downloadDocument` call and streams them into one ZIP
 * in the Worker (src/server/services/zip.ts), so the download is never one Durable Object result
 * (capped at 32 MiB: 50 PDFs with a 1 MB logo are over 50 MiB).
 *
 * Same rules as the rest of the portal: the client comes from the portal session only, and a token
 * for another client's document, a draft or a deleted document answers exactly like an unknown one.
 */
import { z } from "zod";
import {
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  pdfWithFonts,
} from "../services/pdf-service";
import { loadDocumentLogo } from "../services/document-assets";
import { getBusinessProfile } from "../settings-store";
import { usesQuotes } from "../../shared/document-i18n";
import { requirePortalAuth } from "./client-portal";
import {
  findEstimateByToken,
  findInvoiceByToken,
  isInvoiceDraft,
  publicRateLimit,
} from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** At most this many documents in one download. */
export const MAX_PORTAL_DOWNLOAD = 50;

const Tokens = z.array(z.string().min(1).max(200)).max(MAX_PORTAL_DOWNLOAD).default([]);
export const PortalDownloadInput = z.object({ invoices: Tokens, estimates: Tokens });

/** One document of a portal download: what to render and its name in the ZIP. */
export type PortalDownloadEntry = { kind: "invoice" | "estimate"; token: string; name: string };

export const PortalDownloadDocumentInput = z.object({
  kind: z.enum(["invoice", "estimate"]),
  token: z.string().min(1).max(200),
});

const isDraft = (...values: Array<string | null | undefined>) =>
  values.some((v) => (v ?? "").trim().toLowerCase() === "draft");

/** A safe file name part: letters, digits, dot, dash and underscore. */
const safePart = (value: string | null | undefined) =>
  (value ?? "").replaceAll(/[^\p{L}\p{N}._-]+/gu, "-").replaceAll(/^[-.]+|[-.]+$/g, "") ||
  "document";

/** The signed-in client's invoice for a token; 404 for anything else (another client's, a draft). */
function ownInvoice(ctx: OpContext, clientSourceId: string, token: string) {
  const inv = findInvoiceByToken(ctx, token);
  if (!inv || inv.clientSourceId !== clientSourceId || isInvoiceDraft(inv))
    throw new OpError(404, "Invoice not found");
  return inv;
}

function ownEstimate(ctx: OpContext, clientSourceId: string, token: string) {
  const est = findEstimateByToken(ctx, token);
  if (
    !est ||
    est.clientSourceId !== clientSourceId ||
    isDraft(est.status, est.uiStatus, est.displayStatus, est.v3Status)
  )
    throw new OpError(404, "Estimate not found");
  return est;
}

export const portalDownload = defineOp({
  access: "public",
  input: PortalDownloadInput,
  run: (ctx, input) => {
    publicRateLimit(ctx, "portal-download", 10);
    const { client } = requirePortalAuth(ctx);
    const total = input.invoices.length + input.estimates.length;
    if (total === 0) throw new OpError(400, "Select at least one document.");
    if (total > MAX_PORTAL_DOWNLOAD)
      throw new OpError(400, `Select up to ${MAX_PORTAL_DOWNLOAD} documents at a time.`);

    // Every document is checked before any PDF is made.
    const invoices = [...new Set(input.invoices)].map((token) => ({
      token,
      doc: ownInvoice(ctx, client.sourceId, token),
    }));
    const estimates = [...new Set(input.estimates)].map((token) => ({
      token,
      doc: ownEstimate(ctx, client.sourceId, token),
    }));

    const used = new Set<string>();
    const nameFor = (base: string) => {
      let name = `${base}.pdf`;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}.pdf`;
      used.add(name.toLowerCase());
      return name;
    };
    // "Quote-…" for an English (UK) account (#514).
    const estimateWord = usesQuotes(getBusinessProfile(ctx.db).locale) ? "Quote" : "Estimate";
    const documents: PortalDownloadEntry[] = [
      ...invoices.map(({ token, doc }) => ({
        kind: "invoice" as const,
        token,
        name: nameFor(`Invoice-${safePart(doc.invoiceNumber)}`),
      })),
      ...estimates.map(({ token, doc }) => ({
        kind: "estimate" as const,
        token,
        name: nameFor(
          `${doc.isProposal ? "Proposal" : estimateWord}-${safePart(doc.estimateNumber)}`,
        ),
      })),
    ];
    ctx.services.recordEvent("client_portal.documents_downloaded", "client-portal", {
      clientSourceId: client.sourceId,
      invoices: invoices.length,
      estimates: estimates.length,
    });
    return { ok: true as const, documents };
  },
});

/**
 * One PDF of a portal download, made by the route for each document `portal.download` listed.
 * Checked again on its own (the portal session's client, no drafts), so it never gives out more
 * than the client's own document. The logo is decoded once and reused (loadDocumentLogo).
 */
export const portalDownloadDocument = defineOp({
  access: "public",
  input: PortalDownloadDocumentInput,
  run: async (ctx, { kind, token }) => {
    // Ten downloads a minute of up to 50 documents each, as portal.download allows.
    publicRateLimit(ctx, "portal-download-document", 10 * MAX_PORTAL_DOWNLOAD);
    const { client } = requirePortalAuth(ctx);
    const logo = await loadDocumentLogo(ctx.db, ctx.storage);
    if (kind === "invoice") {
      const inv = ownInvoice(ctx, client.sourceId, token);
      const bytes = await pdfWithFonts(() =>
        generateInvoicePdfBuffer(ctx.db, inv.sourceId, { logo }),
      );
      if (!bytes) throw new OpError(404, "Invoice not found");
      return { bytes: new Uint8Array(bytes) };
    }
    const est = ownEstimate(ctx, client.sourceId, token);
    const bytes = await pdfWithFonts(() =>
      generateEstimatePdfBuffer(ctx.db, est.sourceId, { logo }),
    );
    if (!bytes) throw new OpError(404, "Estimate not found");
    return { bytes: new Uint8Array(bytes) };
  },
});

export const clientPortalDownloadOps = {
  "portal.download": portalDownload,
  "portal.downloadDocument": portalDownloadDocument,
} as const;
