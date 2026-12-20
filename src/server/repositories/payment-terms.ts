/**
 * The payment terms a new invoice gets (#735): the client's own, else Settings → Invoices, else
 * Net 30 (src/shared/invoice-terms.ts).
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients } from "../../db/schema";
import { defaultInvoiceDueDate, effectivePaymentTermsDays } from "../../shared/invoice-terms";
import { getBusinessProfile } from "../settings-store";

/** Days from issue to due for a new invoice to this client. */
export function paymentTermsDaysFor(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): number {
  const client = clientSourceId
    ? db
        .select({ rawJson: clients.rawJson })
        .from(clients)
        .where(eq(clients.sourceId, clientSourceId))
        .get()
    : undefined;
  return effectivePaymentTermsDays(getBusinessProfile(db).paymentTermsDays, client?.rawJson);
}

/** The due date of a new invoice to this client issued on `issueDate`. */
export function termsDueDate(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
  issueDate: string,
): string {
  return defaultInvoiceDueDate(issueDate, paymentTermsDaysFor(db, clientSourceId));
}
