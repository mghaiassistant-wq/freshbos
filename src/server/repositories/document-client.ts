/**
 * The client details an invoice or estimate carries: name, contact, address and tax number,
 * copied from the client when the document is written (src/server/repositories/resources.ts).
 *
 * A sent document keeps the details it was issued with, as the PDF and the client portal show
 * them. A draft hasn't been issued yet, so it follows its client: editing the client, or moving the
 * draft to another client, gives it the client's details as they are now. A document moved to
 * another client always takes that client's details (it is for them now).
 */
import { eq } from "drizzle-orm";
import { inJsonArray } from "../../db/sql-lists";
import type { DatabaseClient } from "../../db/client";
import { clients, estimates, invoices } from "../../db/schema";

type ClientRow = typeof clients.$inferSelect;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const lc = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

/** Whether a stored invoice or estimate is still a draft (never sent): its display status says so. */
export function isDraftDocument(row: {
  status?: string | null;
  displayStatus?: string | null;
  v3Status?: string | null;
}): boolean {
  const shown = [row.displayStatus, row.v3Status, row.status].find((v) => lc(v) !== "");
  return lc(shown) === "draft";
}

function snapshotOf(client: ClientRow) {
  const columns = {
    organization: client.organization ?? null,
    firstName: client.firstName ?? null,
    lastName: client.lastName ?? null,
    street: client.pStreet ?? null,
    street2: client.pStreet2 ?? null,
    city: client.pCity ?? null,
    province: client.pProvince ?? null,
    code: client.pCode ?? null,
    country: client.pCountry ?? null,
    vatName: client.vatName ?? null,
    vatNumber: client.vatNumber ?? null,
  };
  const rawFields = {
    organization: client.organization ?? "",
    current_organization: client.organization ?? "",
    fname: client.firstName ?? "",
    lname: client.lastName ?? "",
    street: client.pStreet ?? "",
    street2: client.pStreet2 ?? "",
    city: client.pCity ?? "",
    province: client.pProvince ?? "",
    code: client.pCode ?? "",
    country: client.pCountry ?? "",
    vat_name: client.vatName ?? null,
    vat_number: client.vatNumber ?? "",
  };
  return { columns, rawFields };
}

/**
 * Gives these invoices and estimates the client's current details. With `contacts`, their
 * recipients become the client's own email too (a merge: the old client's contacts are gone).
 * Returns how many documents changed.
 */
export function readdressDocuments(
  db: DatabaseClient,
  client: ClientRow,
  ids: { invoiceIds?: string[]; estimateIds?: string[] },
  options: { contacts?: boolean } = {},
): number {
  const { columns, rawFields } = snapshotOf(client);
  const contactsFor = (documentId: string, idKey: "invoiceid" | "estimateid") =>
    client.email
      ? [
          {
            contactid: -1,
            email: client.email,
            fname: client.firstName ?? "",
            lname: client.lastName ?? "",
            [idKey]: Number(documentId) || 0,
            userid: Number(client.sourceId) || 0,
          },
        ]
      : [];
  let changed = 0;
  const invoiceIds = ids.invoiceIds ?? [];
  const estimateIds = ids.estimateIds ?? [];
  if (invoiceIds.length) {
    for (const inv of db
      .select()
      .from(invoices)
      .where(inJsonArray(invoices.sourceId, invoiceIds))
      .all()) {
      const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
      const contacts = options.contacts ? contactsFor(inv.sourceId, "invoiceid") : null;
      db.update(invoices)
        .set({
          ...columns,
          ...(contacts ? { contactsJson: contacts } : {}),
          rawJson: { ...raw, ...rawFields, ...(contacts ? { contacts } : {}) },
        })
        .where(eq(invoices.sourceId, inv.sourceId))
        .run();
      changed += 1;
    }
  }
  if (estimateIds.length) {
    for (const est of db
      .select()
      .from(estimates)
      .where(inJsonArray(estimates.sourceId, estimateIds))
      .all()) {
      const raw = isRecord(est.rawJson) ? est.rawJson : {};
      db.update(estimates)
        .set({ ...columns, rawJson: { ...raw, ...rawFields } })
        .where(eq(estimates.sourceId, est.sourceId))
        .run();
      changed += 1;
    }
  }
  return changed;
}

/** After a client is edited: their draft invoices and estimates take the new details. */
export function readdressClientDrafts(db: DatabaseClient, clientSourceId: string): number {
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) return 0;
  const drafts = <T extends { sourceId: string; visibilityState: number | null }>(
    rows: Array<T & Parameters<typeof isDraftDocument>[0]>,
  ) => rows.filter((r) => r.visibilityState !== 1 && isDraftDocument(r)).map((r) => r.sourceId);
  return readdressDocuments(db, client, {
    invoiceIds: drafts(
      db.select().from(invoices).where(eq(invoices.clientSourceId, clientSourceId)).all(),
    ),
    estimateIds: drafts(
      db.select().from(estimates).where(eq(estimates.clientSourceId, clientSourceId)).all(),
    ),
  });
}

/** A document moved to another client: it takes that client's details. */
export function readdressForClient(
  db: DatabaseClient,
  kind: "invoices" | "estimates",
  documentSourceId: string,
  clientSourceId: string | null,
): void {
  if (!clientSourceId) return;
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) return;
  readdressDocuments(
    db,
    client,
    kind === "invoices" ? { invoiceIds: [documentSourceId] } : { estimateIds: [documentSourceId] },
  );
}
