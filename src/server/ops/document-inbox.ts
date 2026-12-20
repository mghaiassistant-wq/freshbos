/** Claim a document inside the existing resource-create transaction. No second posting path. */
import { z } from "zod";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import {
  DOCUMENT_ATTACHMENT_RELATION,
  linkFileToEntity,
  listDocumentAttachments,
} from "../repositories/files";
import { MAX_DOCUMENT_ATTACHMENTS } from "./document-attachments";
import { assertFileAllowed, inboxOrigin } from "./domain-files";
import { PathId, sessionOf } from "./domain-shared";
import { OpError } from "./types";
import type { OpContext } from "./types";

const InboxDocument = z.object({ fileSourceId: PathId, draftSourceId: PathId.optional() });

/** Bills permission by itself must never open an expense upload. */
export function requireInboxFile(ctx: OpContext, fileSourceId: string) {
  const perms = sessionOf(ctx).member.permissions;
  if (!checkApiEndpointPermission("POST", "/api/expenses", perms).allowed)
    throw new OpError(404, "File not found");
  assertFileAllowed(ctx, fileSourceId, "write");
  const file = ctx.sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(fileSourceId) as
    | Record<string, unknown>
    | undefined;
  if (!file || !inboxOrigin(file)) throw new OpError(404, "File not found");
  if (
    ctx.sqlite
      .prepare("SELECT 1 FROM file_links WHERE file_source_id = ? LIMIT 1")
      .get(fileSourceId)
  )
    throw new OpError(409, "This document was already filed. Refresh the inbox.");
}

export function prepareInboxDocument(
  ctx: OpContext,
  resource: string,
  body: Record<string, unknown>,
) {
  if (body.inboxDocument === undefined) return;
  if (resource !== "expenses" && resource !== "bills" && resource !== "billPayments")
    throw new OpError(400, "Choose an expense, bill or bill payment.");
  const input = InboxDocument.safeParse(body.inboxDocument);
  if (!input.success) throw new OpError(400, "Choose a document in the inbox.");
  delete body.inboxDocument;
  const { fileSourceId, draftSourceId } = input.data;
  requireInboxFile(ctx, fileSourceId);
  const draft = ctx.sqlite
    .prepare("SELECT source_id FROM expense_drafts WHERE file_source_id = ?")
    .get(fileSourceId) as { source_id: string } | undefined;
  if (draft?.source_id !== draftSourceId)
    throw new OpError(409, "The review changed. Refresh the inbox.");
  if (resource === "expenses") {
    // Emailed receipts use the existing review endpoint, preserving the sender's attribution.
    if (draft) throw new OpError(409, "Open the emailed receipt to review it.");
    body.receiptFileSourceId = fileSourceId;
  }
  return input.data;
}

/** Called before commit, after the usual amount, currency and lock checks. */
export function fileInboxDocument(
  ctx: OpContext,
  resource: string,
  doc: z.infer<typeof InboxDocument>,
  row: Record<string, unknown>,
) {
  if (resource === "expenses") return; // setExpenseReceipt already attached the file.
  const billId = resource === "billPayments" ? row.billSourceId : row.sourceId;
  if (!billId) throw new OpError(409, "No bill to attach the document to.");
  if (listDocumentAttachments(ctx.db, "bill", String(billId)).length >= MAX_DOCUMENT_ATTACHMENTS)
    throw new OpError(409, "This bill has reached its attachment limit.");
  linkFileToEntity(ctx.db, {
    entityType: "bill",
    entitySourceId: String(billId),
    fileSourceId: doc.fileSourceId,
    relation: DOCUMENT_ATTACHMENT_RELATION,
  });
  if (doc.draftSourceId)
    ctx.sqlite
      .prepare("DELETE FROM expense_drafts WHERE source_id = ? AND file_source_id = ?")
      .run(doc.draftSourceId, doc.fileSourceId);
}
