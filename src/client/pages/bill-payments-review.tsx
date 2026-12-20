import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiSend } from "../lib/api";
import type { GenericRow } from "../lib/api";
import { useToast } from "../components/toast";
import { formatDate, money } from "../lib/format";

type ReviewCols = {
  billSourceId?: string | null;
  vendorSourceId?: string | null;
  currencyCode?: string | null;
  amount?: string | null;
  date?: string | null;
  needsReview?: boolean;
  reviewReason?: string | null;
};

/**
 * Bills → Payments to review (#257): bill payments saved by older versions that pay no bill (no
 * bill, one that doesn't exist, or another vendor's). They lower no bill and sit in Supplier
 * Credits until someone says which bill each one paid; Freshbos doesn't guess. Each can be linked
 * to an open bill in its currency, or kept as a Supplier Credit (money the supplier owes back).
 */
export function BillPaymentsToReview({
  payments,
  bills,
  vendorName,
  billLabel,
}: {
  payments: GenericRow[];
  bills: GenericRow[];
  vendorName: (vendorSourceId: string | null | undefined) => string;
  billLabel: (bill: GenericRow) => string;
}) {
  const toReview = payments.filter((p) => (p as unknown as ReviewCols).needsReview);
  const qc = useQueryClient();
  const toast = useToast();
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  if (toReview.length === 0) return null;

  async function run(p: GenericRow, action: "link_bill" | "keep_supplier_credit") {
    setBusy(p.sourceId);
    try {
      await apiSend(
        `/api/resources/billPayments/${encodeURIComponent(p.sourceId)}/actions/${action}`,
        "POST",
        action === "link_bill" ? { billSourceId: picked[p.sourceId] } : {},
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["resources", "billPayments"] }),
        qc.invalidateQueries({ queryKey: ["resources", "bills"] }),
      ]);
      toast(
        action === "link_bill" ? "Payment linked to the bill" : "Kept as a supplier credit",
        "success",
      );
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="notice warn" role="alert" style={{ marginBottom: 18 }}>
      <strong>
        {toReview.length === 1
          ? "1 bill payment needs review"
          : `${toReview.length} bill payments need review`}
      </strong>
      <p style={{ margin: "4px 0 10px" }}>
        These payments were saved by an earlier version and don't pay any bill, so no bill or vendor
        balance is lower. The money paid is held as a supplier credit until you link each payment to
        the bill it paid, or keep it as a credit the supplier owes you.
      </p>
      {toReview.map((p) => {
        const c = p as unknown as ReviewCols;
        const currency = String(c.currencyCode ?? "");
        // Open bills in the payment's currency: the server checks the bill still owes the payment.
        const open = bills.filter(
          (b) =>
            String(b.currencyCode ?? "").toUpperCase() === currency.toUpperCase() &&
            String(b.status ?? "").toLowerCase() !== "draft" &&
            Number((b as { outstandingAmount?: string | null }).outstandingAmount ?? 0) > 0,
        );
        return (
          <div
            key={p.sourceId}
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
              padding: "8px 0",
              borderTop: "1px solid var(--border-subtle)",
            }}
          >
            <span style={{ flex: "1 1 260px" }}>
              Payment #{p.sourceId}: {money(c.amount ?? 0, currency)} to{" "}
              {vendorName(c.vendorSourceId)} on {formatDate(String(c.date ?? ""))}
              {c.billSourceId ? ` (names bill ${c.billSourceId})` : ""}. {c.reviewReason}
            </span>
            <select
              aria-label={`Bill that payment #${p.sourceId} paid`}
              value={picked[p.sourceId] ?? ""}
              onChange={(e) => setPicked((s) => ({ ...s, [p.sourceId]: e.target.value }))}
            >
              <option value="">Choose the bill it paid…</option>
              {open.map((b) => (
                <option key={b.sourceId} value={b.sourceId}>
                  {billLabel(b)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn primary"
              disabled={!picked[p.sourceId] || busy === p.sourceId}
              onClick={() => run(p, "link_bill")}
            >
              Link to bill
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy === p.sourceId}
              onClick={() => run(p, "keep_supplier_credit")}
            >
              Keep as supplier credit
            </button>
          </div>
        );
      })}
    </div>
  );
}
