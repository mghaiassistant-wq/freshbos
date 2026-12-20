/**
 * Estimate status rules the app shares with the server (#509, src/server/repositories/resources.ts):
 * an accepted or converted estimate can't be marked as sent, and an accepted one whose lines or
 * total change goes back to Sent.
 */
import type { PaperLineItem } from "../../components/kit/PaperDocument";

type EstimateState = {
  accepted?: unknown;
  invoiced?: unknown;
  uiStatus?: unknown;
  status?: unknown;
};

/** Whether Mark as Sent applies: not once the client accepted it or it was converted to an invoice. */
export function canMarkEstimateSent(est: EstimateState): boolean {
  if (est.accepted || est.invoiced) return false;
  const status = String(est.uiStatus ?? est.status ?? "").toLowerCase();
  return status !== "accepted" && status !== "invoiced";
}

/** Whether it was converted to an invoice: no Convert to Invoice or Mark as Accepted then (#690). */
export function isConvertedEstimate(est: EstimateState): boolean {
  if (est.invoiced) return true;
  const status = String(est.uiStatus ?? est.status ?? "").toLowerCase();
  return status === "invoiced" || status === "6";
}

/** Whether Mark as Accepted applies: not once accepted or converted to an invoice (#690). */
export function canMarkEstimateAccepted(est: EstimateState): boolean {
  if (est.accepted || isConvertedEstimate(est)) return false;
  return String(est.uiStatus ?? est.status ?? "").toLowerCase() !== "accepted";
}

/** Whether an accepted estimate that is not yet an invoice: edits to its lines return it to Sent. */
export function isAcceptedNotInvoiced(est: EstimateState): boolean {
  return Boolean(est.accepted) && !est.invoiced;
}

const cents = (n: unknown) => Math.round((Number(n) || 0) * 100);

function lineKey(l: Pick<PaperLineItem, "name" | "qty" | "rate" | "taxPercent1" | "taxPercent2">) {
  return [
    (l.name || "Item").trim().toLowerCase(),
    Number(l.qty) || 1,
    Number(l.rate) || 0,
    Number(l.taxPercent1) || 0,
    Number(l.taxPercent2) || 0,
  ].join("|");
}

/** Whether an edit changes what the client accepted: any line (name, quantity, rate, taxes) or the total. */
export function estimateOfferChanged(
  before: { lines: ReadonlyArray<PaperLineItem>; total: unknown },
  after: { lines: ReadonlyArray<PaperLineItem>; total: unknown },
): boolean {
  if (cents(before.total) !== cents(after.total)) return true;
  if (before.lines.length !== after.lines.length) return true;
  return before.lines.some((l, i) => lineKey(l) !== lineKey(after.lines[i]));
}

export const REOFFER_CONFIRM =
  "The client already accepted this estimate. Changing its lines or total returns it to Sent, so they'll need to accept it again (and pay any deposit on the new total). Save anyway?";

/** Why a converted estimate's lines and total can't change (#509; the server refuses it with a 409). */
export const CONVERTED_ESTIMATE_LOCKED =
  "This estimate was converted to an invoice, so its lines and total can't be changed (notes, terms and Valid Until still can). Edit the invoice instead, or delete the invoice first.";
