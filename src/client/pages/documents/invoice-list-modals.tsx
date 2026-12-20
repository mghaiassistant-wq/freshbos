// Dialogs for the invoice list (src/client/pages/invoices.tsx): Export Invoices, bulk Mark as Paid
// and bulk Add Payments.
import { useState } from "react";
import { Field, Modal } from "../../components/form-bits";
import { DatePicker, MoneyInput, Select } from "../../components/inputs";
import { money } from "../../lib/format";
import { moneyAmountProblem, moneyText } from "../../../shared/money";
import { PAYMENT_METHODS, PaymentNotificationCheckbox } from "../forms";
import { EXPORT_PRESETS, exportPresetRange } from "./invoice-list";
import type { ExportPreset } from "./invoice-list";

/**
 * Export Invoices (FreshBooks: choose a date range and a currency, then Download CSV). Active and
 * archived invoices issued in the range, in that currency.
 */
export function ExportInvoicesModal({
  today,
  currencies,
  defaultCurrency,
  onExport,
  onClose,
}: {
  today: string;
  currencies: string[];
  defaultCurrency: string;
  onExport: (opts: { from: string; to: string; currency: string }) => void;
  onClose: () => void;
}) {
  const [preset, setPreset] = useState<ExportPreset>("thisYear");
  const [custom, setCustom] = useState({ from: today.slice(0, 4) + "-01-01", to: today });
  const [currency, setCurrency] = useState(defaultCurrency.toUpperCase());
  const range = exportPresetRange(preset, today, custom);
  const invalid = preset === "custom" && (!custom.from || !custom.to || custom.from > custom.to);
  return (
    <Modal
      title="Export Invoices"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={invalid}
            onClick={() => onExport({ ...range, currency })}
          >
            Download CSV
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        Active and archived invoices issued in this range.
      </p>
      <Field label="Date Range">
        <Select
          value={preset}
          options={EXPORT_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
          onChange={(v) => setPreset(v as ExportPreset)}
        />
      </Field>
      {preset === "custom" ? (
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="From">
            <DatePicker
              value={custom.from}
              onChange={(from) => setCustom((c) => ({ ...c, from }))}
            />
          </Field>
          <Field label="To">
            <DatePicker value={custom.to} onChange={(to) => setCustom((c) => ({ ...c, to }))} />
          </Field>
        </div>
      ) : (
        <p className="muted">
          {range.from} – {range.to}
        </p>
      )}
      {invalid && <p className="error">The start date must be on or before the end date.</p>}
      <Field label="Currency">
        <Select
          value={currency}
          options={currencies.map((c) => ({ value: c, label: c }))}
          onChange={setCurrency}
        />
      </Field>
    </Modal>
  );
}

export type BulkPaymentRow = {
  sourceId: string;
  /** "Invoice 0000012". */
  label: string;
  clientName: string;
  currencyCode: string;
  /** The balance the list loaded. */
  outstanding: string;
  issueDate?: string | null;
};

type RowFields = { date: string; type: string; note: string; amount: string };

/** The toast after bulk Add Payments: which invoices were paid, and which weren't and why. */
export function bulkPaymentsSummary(r: {
  paid: string[];
  skipped: string[];
  moved: string[];
  failed: string[];
}): string {
  return [
    `Recorded ${r.paid.length} payment(s)${r.paid.length ? ` (${r.paid.join(", ")})` : ""}`,
    r.skipped.length ? `already paid: ${r.skipped.join(", ")}` : "",
    r.moved.length
      ? `not recorded, balance changed since the list loaded: ${r.moved.join(", ")}`
      : "",
    r.failed.length ? `failed: ${r.failed.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * Bulk Add a Payment, as in FreshBooks ("How do I add, edit, or delete a payment?"): "use the Apply
 * to All Payments section to give them the same Payment Dates, Internal Notes, and/or Payment Type.
 * Otherwise, edit each clients' payments for their invoices with the Payment Date, Internal Notes,
 * Payment Type, and Amount as needed", and "Send client a payment notification email". Each amount
 * starts at the invoice's outstanding balance.
 */
export function BulkAddPaymentsModal({
  rows,
  today,
  onConfirm,
  onClose,
}: {
  rows: BulkPaymentRow[];
  today: string;
  onConfirm: (opts: {
    entries: Array<RowFields & { sourceId: string }>;
    sendClientNotification: boolean;
  }) => void | Promise<void>;
  onClose: () => void;
}) {
  const [all, setAll] = useState({ date: today, type: "Bank Transfer", note: "" });
  const [fields, setFields] = useState<Record<string, RowFields>>(() =>
    Object.fromEntries(
      rows.map((r) => [
        r.sourceId,
        {
          date: today,
          type: "Bank Transfer",
          note: "",
          amount: moneyText(r.outstanding, r.currencyCode),
        },
      ]),
    ),
  );
  const [notify, setNotify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Apply to All Payments: a change here goes to every row; rows can still be edited after.
  const applyAll = (key: "date" | "type" | "note", value: string) => {
    setAll((a) => ({ ...a, [key]: value }));
    setFields((f) =>
      Object.fromEntries(Object.entries(f).map(([id, row]) => [id, { ...row, [key]: value }])),
    );
  };
  const setRow = (id: string, key: keyof RowFields, value: string) =>
    setFields((f) => ({ ...f, [id]: { ...f[id], [key]: value } }));

  const submit = async () => {
    setError(null);
    for (const r of rows) {
      const row = fields[r.sourceId];
      const n = Number(row.amount);
      if (!row.amount.trim() || !Number.isFinite(n) || n <= 0)
        return setError(`Enter an amount greater than zero for ${r.label}.`);
      const problem = moneyAmountProblem(row.amount, r.currencyCode);
      if (problem) return setError(`${r.label}: ${problem}.`);
      if (!row.date) return setError(`Choose a payment date for ${r.label}.`);
    }
    const over = rows.filter((r) => Number(fields[r.sourceId].amount) > Number(r.outstanding));
    if (
      over.length > 0 &&
      !window.confirm(
        `${over.length === 1 ? `The payment for ${over[0].label} is` : `${over.length} payments are`} more than the amount outstanding. The difference becomes credit for the client. Record anyway?`,
      )
    )
      return;
    const early = rows.filter(
      (r) => r.issueDate && fields[r.sourceId].date < r.issueDate.slice(0, 10),
    ).length;
    if (
      early > 0 &&
      !window.confirm(
        `The payment date is before the issue date of ${early} of these invoices. Record it anyway?`,
      )
    )
      return;
    setBusy(true);
    try {
      await onConfirm({
        entries: rows.map((r) => ({ sourceId: r.sourceId, ...fields[r.sourceId] })),
        sendClientNotification: notify,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Add Payments"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={submit}>
            {busy ? "Recording…" : `Record ${rows.length} payment(s)`}
          </button>
        </>
      }
    >
      <fieldset className="bulk-payments-all" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, marginBottom: 6 }}>Apply to All Payments</legend>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Field label="Payment Date">
            <DatePicker value={all.date} onChange={(v) => applyAll("date", v)} />
          </Field>
          <Field label="Payment Type">
            <Select
              value={all.type}
              options={PAYMENT_METHODS}
              onChange={(v) => applyAll("type", v)}
            />
          </Field>
          <Field label="Internal Notes">
            <input
              className="input"
              value={all.note}
              aria-label="Internal Notes for all payments"
              onChange={(e) => applyAll("note", e.target.value)}
            />
          </Field>
        </div>
      </fieldset>
      <div style={{ overflowX: "auto", marginTop: 12 }}>
        <table className="table bulk-payments">
          <thead>
            <tr>
              <th>Invoice</th>
              <th>Payment Date</th>
              <th>Payment Type</th>
              <th>Internal Notes</th>
              <th style={{ textAlign: "right" }}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const row = fields[r.sourceId];
              return (
                <tr key={r.sourceId}>
                  <td>
                    <div>{r.clientName}</div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {r.label} · {money(r.outstanding, r.currencyCode)} due
                    </div>
                  </td>
                  <td>
                    <DatePicker
                      aria-label={`Payment date, ${r.label}`}
                      value={row.date}
                      onChange={(v) => setRow(r.sourceId, "date", v)}
                    />
                  </td>
                  <td>
                    <Select
                      value={row.type}
                      options={PAYMENT_METHODS}
                      onChange={(v) => setRow(r.sourceId, "type", v)}
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      value={row.note}
                      aria-label={`Internal Notes for ${r.label}`}
                      onChange={(e) => setRow(r.sourceId, "note", e.target.value)}
                    />
                  </td>
                  <td style={{ minWidth: 130 }}>
                    <MoneyInput
                      value={row.amount}
                      currency={r.currencyCode}
                      ariaLabel={`Amount for ${r.label}`}
                      onChange={(v) => setRow(r.sourceId, "amount", v)}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <PaymentNotificationCheckbox checked={notify} onChange={setNotify} />
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

/** Bulk Mark as Paid: the payment date and method for every selected invoice's outstanding balance. */
export function BulkMarkPaidModal({
  count,
  today,
  issueDates = [],
  onConfirm,
  onClose,
}: {
  count: number;
  today: string;
  /** The invoices' issue dates: a payment dated before one of them is pointed out. */
  issueDates?: Array<string | null | undefined>;
  onConfirm: (opts: { date: string; method: string }) => void | Promise<void>;
  onClose: () => void;
}) {
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState("Bank Transfer");
  const [busy, setBusy] = useState(false);
  const early = issueDates.filter((d) => d && date && date < d.slice(0, 10)).length;
  return (
    <Modal
      title="Mark as Paid"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !date}
            onClick={async () => {
              if (
                early > 0 &&
                !window.confirm(
                  `The payment date is before the issue date of ${early} of these invoices. Record it anyway?`,
                )
              )
                return;
              setBusy(true);
              try {
                await onConfirm({ date, method });
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Recording…" : `Record ${count} payment(s)`}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        A payment for the outstanding balance is recorded on each of the {count} invoice(s).
      </p>
      <Field label="Payment Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      {early > 0 ? (
        <p className="muted" role="status" style={{ marginTop: 0, color: "var(--amber)" }}>
          This date is before the issue date of {early} of the selected invoice(s).
        </p>
      ) : null}
      <Field label="Payment Method">
        <Select value={method} options={PAYMENT_METHODS} onChange={setMethod} />
      </Field>
    </Modal>
  );
}
