/**
 * Agreements in the client portal (#408): a client signed in to their client account (/portal) sees
 * the agreements the business sent them (never drafts), reads each one, signs or declines it when
 * they are one of its signers, and downloads the signed PDF once everyone signed.
 *
 * - Scoped like every other portal document: the client comes only from the portal session
 *   (requireFullPortalAccess: not a team member limited to invoices and estimates, #555), and an agreement of another client (or a draft, or a deleted one) answers
 *   404, whatever its id.
 * - Signing reuses the signing page's own path (signAsSigner / declineAsSigner / markViewed in
 *   src/server/agreements/agreements.ts) for the signer whose email is the signed-in address. The
 *   portal never hands out that signer's private link; it looks the signer up on the server. Anyone
 *   else at the client can read the agreement but not sign it.
 * - Images in the text (#409) are served only for the client's own agreements, and only the ones
 *   the text shows.
 * - The PDF is offered once the agreement is completed (the stored, fingerprint-checked signed PDF).
 */
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { agreements } from "../../db/schema";
import {
  AgreementError,
  declineAsSigner,
  loadAgreement,
  loadSigners,
  markViewed,
  pdfFilename,
  publicAgreement,
  signAsSigner,
  signedPdf,
} from "../agreements/agreements";
import type { AgreementDeps, AgreementRow, SignerRow } from "../agreements/agreements";
import { readAgreementImage } from "../agreements/agreement-images";
import { getOrCreatePublicToken } from "../services/auth-store";
import { SignBody } from "./agreements";
import { requireFullPortalAccess } from "./client-portal";
import type { PortalAuth } from "./client-portal";
import type { BinaryResult } from "./public";
import { publicRateLimit } from "./public-shared";
import { emailLinkBase } from "./session";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

function deps(ctx: OpContext): AgreementDeps {
  return {
    db: ctx.db,
    sqlite: ctx.sqlite,
    storage: ctx.storage,
    recordEvent: ctx.services.recordEvent,
    linkBase: emailLinkBase(ctx.env, ctx.request, false),
  };
}

const req = (ctx: OpContext) => ({
  ip: ctx.request.clientIp || null,
  userAgent: ctx.request.userAgent,
  via: "portal" as const,
});

async function run<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AgreementError)
      throw new OpError(err.status, err.message, err.code ? { code: err.code } : undefined);
    throw err;
  }
}

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

/**
 * The signer the signed-in address signs as: the first one with that email whose part isn't done,
 * else the first with that email. Null when the address isn't a signer (read only).
 */
export function portalSigner(signers: SignerRow[], email: string): SignerRow | null {
  const mine = signers.filter((s) => lc(s.email) === lc(email));
  return mine.find((s) => s.status !== "signed" && s.status !== "declined") ?? mine[0] ?? null;
}

/** The signed-in client's agreement, or 404: drafts, deleted ones and other clients' never show. */
function clientAgreement(ctx: OpContext, auth: PortalAuth, sourceId: string): AgreementRow {
  const row = loadAgreement(ctx.db, sourceId);
  if (!row || row.status === "draft" || row.clientSourceId !== auth.client.sourceId)
    throw new OpError(404, "Agreement not found");
  return row;
}

/** The signing token of the signed-in address's signer, for the shared signing functions. */
function signerToken(ctx: OpContext, auth: PortalAuth, row: AgreementRow): string | null {
  const signer = portalSigner(loadSigners(ctx.db, row.sourceId), auth.session.email);
  return signer ? getOrCreatePublicToken(ctx.sqlite, "agreement_signer", signer.sourceId) : null;
}

/** GET /api/portal/agreements: the client's sent agreements, newest first, with their status. */
export const portalAgreements = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-docs", 60);
    const auth = requireFullPortalAccess(ctx);
    const rows = ctx.db
      .select()
      .from(agreements)
      .where(
        and(
          eq(agreements.clientSourceId, auth.client.sourceId),
          ne(agreements.status, "draft"),
          isNull(agreements.deletedAt),
        ),
      )
      .orderBy(desc(agreements.sentAt), desc(agreements.createdAt))
      .all();
    return {
      ok: true as const,
      data: rows.map((row) => {
        const signers = loadSigners(ctx.db, row.sourceId);
        const me = portalSigner(signers, auth.session.email);
        const earlierSigned = (s: SignerRow) =>
          !row.signingOrder ||
          signers.filter((o) => o.position < s.position).every((o) => o.status === "signed");
        return {
          id: row.sourceId,
          number: row.agreementNumber,
          title: row.title,
          status: row.status,
          sentAt: row.sentAt,
          completedAt: row.completedAt,
          expiresOn: row.expiresOn,
          signersTotal: signers.length,
          signersSigned: signers.filter((s) => s.status === "signed").length,
          /** The signed-in address signs it (null: read only). */
          you: me ? { status: me.status, signedAt: me.signedAt } : null,
          /** Waiting for the signed-in address's signature now. */
          awaitingYou: Boolean(
            me &&
            row.status === "sent" &&
            me.status !== "signed" &&
            me.status !== "declined" &&
            earlierSigned(me),
          ),
          hasSignedPdf: row.status === "completed",
        };
      }),
    };
  },
});

export const PortalAgreementInput = z.object({ sourceId: z.string().min(1).max(200) });

/**
 * GET /api/portal/agreements/:sourceId: what the signing page shows. For an address that isn't one
 * of its signers, the same view with `you: null` (read only).
 */
export const portalAgreement = defineOp({
  access: "public",
  input: PortalAgreementInput,
  run: async (ctx, { sourceId }) => {
    publicRateLimit(ctx, "agreement", 60);
    const auth = requireFullPortalAccess(ctx);
    const row = clientAgreement(ctx, auth, sourceId);
    const token = signerToken(ctx, auth, row);
    if (token) {
      const view = await run(() => publicAgreement(deps(ctx), token));
      return { ok: true as const, data: { ...view, viewOnly: false } };
    }
    // Read only: the view through the first signer, without anything about "you".
    const first = loadSigners(ctx.db, row.sourceId)[0];
    if (!first) throw new OpError(404, "Agreement not found");
    const view = await run(() =>
      publicAgreement(
        deps(ctx),
        getOrCreatePublicToken(ctx.sqlite, "agreement_signer", first.sourceId),
      ),
    );
    return {
      ok: true as const,
      data: {
        ...view,
        signers: view.signers.map((s) => ({ ...s, isYou: false })),
        you: null,
        viewOnly: true,
      },
    };
  },
});

function signerTokenOr403(ctx: OpContext, auth: PortalAuth, row: AgreementRow): string {
  const token = signerToken(ctx, auth, row);
  if (!token)
    throw new OpError(403, "You're not one of this agreement's signers.", { code: "not_signer" });
  return token;
}

/** POST /api/portal/agreements/:sourceId/viewed: the signer opened it (in the audit trail once). */
export const portalAgreementViewed = defineOp({
  access: "public",
  input: PortalAgreementInput,
  run: async (ctx, { sourceId }) => {
    publicRateLimit(ctx, "agreement-viewed", 30);
    const auth = requireFullPortalAccess(ctx);
    const token = signerToken(ctx, auth, clientAgreement(ctx, auth, sourceId));
    if (token) await run(() => markViewed(deps(ctx), token, req(ctx)));
    return { ok: true as const };
  },
});

export const PortalAgreementSignInput = SignBody.extend({ sourceId: z.string().min(1).max(200) });

/** POST /api/portal/agreements/:sourceId/sign { signature, consent: true, contentHash } */
export const portalAgreementSign = defineOp({
  access: "public",
  input: PortalAgreementSignInput,
  run: async (ctx, { sourceId, ...body }) => {
    publicRateLimit(ctx, "agreement-sign", 10);
    const auth = requireFullPortalAccess(ctx);
    const token = signerTokenOr403(ctx, auth, clientAgreement(ctx, auth, sourceId));
    const result = await run(() => signAsSigner(deps(ctx), token, body, req(ctx)));
    return { ok: true as const, data: result };
  },
});

export const PortalAgreementDeclineInput = z.object({
  sourceId: z.string().min(1).max(200),
  reason: z.unknown().optional(),
});

/** POST /api/portal/agreements/:sourceId/decline { reason? } */
export const portalAgreementDecline = defineOp({
  access: "public",
  input: PortalAgreementDeclineInput,
  run: async (ctx, { sourceId, reason }) => {
    publicRateLimit(ctx, "agreement-sign", 10);
    const auth = requireFullPortalAccess(ctx);
    const token = signerTokenOr403(ctx, auth, clientAgreement(ctx, auth, sourceId));
    await run(() => declineAsSigner(deps(ctx), token, reason, req(ctx)));
    return { ok: true as const };
  },
});

/** GET /api/portal/agreements/:sourceId/pdf: the signed PDF, once everyone signed. */
export const portalAgreementPdf = defineOp({
  access: "public",
  input: PortalAgreementInput,
  run: async (ctx, { sourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "pdf", 30);
    const auth = requireFullPortalAccess(ctx);
    const row = clientAgreement(ctx, auth, sourceId);
    if (row.status !== "completed")
      throw new OpError(404, "This agreement hasn't been signed by everyone yet.");
    const bytes = await run(() => signedPdf(deps(ctx), row));
    return { bytes, filename: pdfFilename(row, true), mediaType: "application/pdf" };
  },
});

export const PortalAgreementImageInput = PortalAgreementInput.extend({
  fileSourceId: z.string().min(1).max(300),
});

/** GET /api/portal/agreements/:sourceId/images/:fileSourceId: an image the agreement text shows. */
export const portalAgreementImage = defineOp({
  access: "public",
  input: PortalAgreementImageInput,
  run: async (ctx, { sourceId, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 120);
    const auth = requireFullPortalAccess(ctx);
    const row = clientAgreement(ctx, auth, sourceId);
    const found = await readAgreementImage(ctx.db, ctx.storage, row.contentHtml, fileSourceId);
    if (!found) throw new OpError(404, "Image not found");
    return found;
  },
});

export const clientPortalAgreementOps = {
  "portal.agreements": portalAgreements,
  "portal.agreement": portalAgreement,
  "portal.agreementViewed": portalAgreementViewed,
  "portal.agreementSign": portalAgreementSign,
  "portal.agreementDecline": portalAgreementDecline,
  "portal.agreementPdf": portalAgreementPdf,
  "portal.agreementImage": portalAgreementImage,
} as const;
