/**
 * Expenses → Bulk Actions → Mark as Bill Payment (#303, FreshBooks parity): pick the bill the
 * selected expenses paid. Each becomes a payment of that bill and leaves the expense list, so the
 * purchase is counted once, through the bill (POST /api/expenses/mark-bill-payment). Only the
 * expenses' own vendor's bills are offered. The server refuses invoiced expenses, the locked period,
 * another currency, another vendor's bill or more than the bill owes.
 */
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend, useResourceList } from "../lib/api";
import type { ExpenseRow, GenericRow } from "../lib/api";
import { money } from "../lib/format";
import { toMinor } from "../../shared/business";
import { expenseVendorKey, isSameVendor } from "../../shared/bill-vendor-match";
import { Modal } from "../components/form-bits";
import { useToast } from "../components/toast";

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/**
 * Open bills (posted, not paid, not deleted) in `currency` from the selected expenses' vendor. With
 * `anyVendor`, every vendor's open bills, the vendor's own first (`sameVendor`): the Document inbox
 * pays a bill from a receipt that may not name its vendor the way the bill does.
 */
export function billsToPay(
  bills: GenericRow[],
  vendorNames: Map<string, string>,
  currency: string,
  vendor: string,
  { anyVendor = false }: { anyVendor?: boolean } = {},
): Array<{
  id: string;
  label: string;
  owed: number;
  sameVendor: boolean;
  vendorSourceId: string | null;
}> {
  return bills
    .map((b) => {
      const r = b as Record<string, unknown>;
      const sameVendor = isSameVendor(
        { vendor },
        {
          vendorSourceId: text(r.vendorSourceId),
          vendorName: vendorNames.get(text(r.vendorSourceId)) ?? null,
        },
      );
      return { r, sameVendor };
    })
    .filter(({ r, sameVendor }) => {
      const status = text(r.status).toLowerCase();
      return (
        Number(r.visibilityState ?? 0) !== 1 &&
        status !== "draft" &&
        status !== "paid" &&
        text(r.currencyCode || currency).toUpperCase() === currency.toUpperCase() &&
        Number(r.outstandingAmount ?? r.amount ?? 0) > 0 &&
        (anyVendor || sameVendor)
      );
    })
    .map(({ r, sameVendor }) => {
      const vendorName = vendorNames.get(text(r.vendorSourceId)) || "No vendor";
      const owed = Number(r.outstandingAmount ?? r.amount ?? 0);
      const number = text(r.billNumber) || text(r.sourceId);
      return {
        id: text(r.sourceId),
        label: `${vendorName} · Bill ${number} · ${text(r.issueDate).slice(0, 10)} · ${money(owed, currency)} owed`,
        owed,
        sameVendor,
        vendorSourceId: text(r.vendorSourceId) || null,
      };
    })
    .sort((a, b) => Number(b.sameVendor) - Number(a.sameVendor) || a.label.localeCompare(b.label));
}

export function MarkAsBillPaymentModal({
  rows,
  onClose,
  onDone,
}: {
  rows: ExpenseRow[];
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const vendorsQuery = useResourceList<GenericRow>("billVendors");
  const [billId, setBillId] = useState("");
  const [busy, setBusy] = useState(false);

  const currencies = [...new Set(rows.map((r) => text(r.currency_code ?? r.currencyCode)))];
  const currency = currencies[0] ?? "";
  const vendorKeys = [...new Set(rows.map((r) => expenseVendorKey({ vendor: text(r.vendor) })))];
  const vendors = [...new Set(rows.map((r) => text(r.vendor).trim()))];
  // Only this vendor's open bills in this currency, found on the server (#492).
  const billsQuery = useQuery({
    queryKey: ["resources", "bills", "to-pay", vendors[0] ?? "", currency],
    enabled: Boolean(vendors[0]),
    queryFn: () =>
      apiGet<{ data: { rows: GenericRow[] } }>(
        `/api/bills/vendors?${new URLSearchParams({ vendorName: vendors[0] ?? "", currency })}`,
      ).then((r) => r.data.rows),
  });
  // In thousandths: 3 × KWD 0.335 is 1.005, not 1.02 (#616).
  const totalMills = rows.reduce((n, r) => n + toMinor(Number(r.amount ?? 0), 3), 0);
  const options = useMemo(() => {
    const names = new Map((vendorsQuery.data ?? []).map((v) => [text(v.sourceId), text(v.title)]));
    return billsToPay(billsQuery.data ?? [], names, currency, vendors[0] ?? "");
  }, [billsQuery.data, vendorsQuery.data, currency, vendors[0]]);

  const problem =
    currencies.length > 1
      ? "Select expenses in one currency: a bill is paid in its own currency."
      : vendorKeys.length > 1
        ? "Select expenses from one vendor: they can only pay that vendor's bills."
        : !vendorKeys[0]
          ? "Add the vendor (merchant) to the expense first: it can only pay that vendor's bills."
          : null;

  async function apply() {
    if (problem) return toast(problem, "error");
    if (!billId) return toast("Choose the bill these expenses paid", "error");
    setBusy(true);
    try {
      const res = await apiSend<{ paid: number }>("/api/expenses/mark-bill-payment", "POST", {
        sourceIds: rows.map((r) => text(r.source_id ?? r.sourceId)),
        billSourceId: billId,
      });
      for (const key of ["expenses", "bills", "billPayments", "resources"])
        await qc.invalidateQueries({ queryKey: [key] });
      toast(
        `Recorded ${res.paid} bill payment${res.paid === 1 ? "" : "s"}. The expense${res.paid === 1 ? " was" : "s were"} moved to the bill.`,
        "success",
      );
      onDone();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Mark as Bill Payment (${rows.length} selected)`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || Boolean(problem)}
            onClick={apply}
          >
            {busy ? "Saving…" : "Mark as Bill Payment"}
          </button>
        </>
      }
    >
      <div style={{ display: "grid", gap: 12 }}>
        <p style={{ margin: 0 }}>
          {money(totalMills / 1000, currency)} in {rows.length} expense
          {rows.length === 1 ? "" : "s"} will be recorded as payments of the bill you choose. The
          expenses are removed from your expense list, so the purchase is counted once, through the
          bill.
        </p>
        {problem ? (
          <p className="muted" style={{ margin: 0, color: "var(--danger)" }}>
            {problem}
          </p>
        ) : (
          <div className="field">
            <label htmlFor="bill-payment-bill">Bill</label>
            <select
              id="bill-payment-bill"
              className="select"
              value={billId}
              onChange={(e) => setBillId(e.target.value)}
            >
              <option value="">
                {billsQuery.isLoading
                  ? "Loading bills…"
                  : options.length
                    ? "Choose a bill..."
                    : `No open ${vendors[0]} bills in ${currency}`}
              </option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
        )}
        <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
          Expenses already on an invoice, or dated before your lock date, can't be moved.
        </p>
      </div>
    </Modal>
  );
}
