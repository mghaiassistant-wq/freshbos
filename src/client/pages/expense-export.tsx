// Expenses → More Actions → Export Expenses / Export Expense Receipts (FreshBooks: a dialog with a
// date range and currency; active and archived expenses are exported,
// https://support.freshbooks.com/hc/en-us/articles/4404624622349).
import { useState } from "react";
import { Modal } from "../components/form-bits";
import { DatePicker } from "../components/date-input";

export type ExportPreset =
  | "all"
  | "this-month"
  | "last-month"
  | "this-quarter"
  | "last-quarter"
  | "this-year"
  | "last-year"
  | "custom";

export const EXPORT_PRESET_LABEL: Record<ExportPreset, string> = {
  all: "All dates",
  "this-month": "This month",
  "last-month": "Last month",
  "this-quarter": "This quarter",
  "last-quarter": "Last quarter",
  "this-year": "This year",
  "last-year": "Last year",
  custom: "Custom range",
};

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
/** Last day of month m (1-12) of year y. */
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The date range a preset covers on `today` (YYYY-MM-DD); empty for All dates. */
export function exportRange(
  preset: ExportPreset,
  today: string,
  custom: { start?: string; end?: string } = {},
): { start?: string; end?: string } {
  const [y, m] = today.split("-").map(Number);
  const month = (yy: number, mm: number) => ({
    start: ymd(yy, mm, 1),
    end: ymd(yy, mm, lastDay(yy, mm)),
  });
  const quarter = (yy: number, q: number) => ({
    start: ymd(yy, q * 3 + 1, 1),
    end: ymd(yy, q * 3 + 3, lastDay(yy, q * 3 + 3)),
  });
  const q = Math.floor((m - 1) / 3);
  switch (preset) {
    case "all":
      return {};
    case "this-month":
      return month(y, m);
    case "last-month":
      return m === 1 ? month(y - 1, 12) : month(y, m - 1);
    case "this-quarter":
      return quarter(y, q);
    case "last-quarter":
      return q === 0 ? quarter(y - 1, 3) : quarter(y, q - 1);
    case "this-year":
      return { start: ymd(y, 1, 1), end: ymd(y, 12, 31) };
    case "last-year":
      return { start: ymd(y - 1, 1, 1), end: ymd(y - 1, 12, 31) };
    case "custom":
      return {
        ...(custom.start ? { start: custom.start } : {}),
        ...(custom.end ? { end: custom.end } : {}),
      };
  }
}

/** Why a range can't be exported (start after end), or null. Generate Invoice says the same. */
export function exportRangeError(range: { start?: string; end?: string }): string | null {
  if (range.start && range.end && range.start > range.end)
    return "The start date must be on or before the end date";
  return null;
}

export type ExportFilter = {
  start?: string;
  end?: string;
  /** "" for every currency. */
  currency: string;
  includeArchived: boolean;
};

type Exportable = { date?: unknown; currency_code?: unknown; visibility_state?: unknown };

/** The expenses an export covers: never deleted ones; archived ones unless left out. */
export function expensesToExport<T extends Exportable>(
  rows: T[],
  f: ExportFilter,
  baseCurrency: string,
): T[] {
  return rows.filter((e) => {
    const vis = Number(e.visibility_state ?? 0);
    if (vis === 1) return false;
    if (vis === 2 && !f.includeArchived) return false;
    const date = String(e.date ?? "").slice(0, 10);
    if (f.start && date < f.start) return false;
    if (f.end && date > f.end) return false;
    const cur = String(e.currency_code || baseCurrency).toUpperCase();
    if (f.currency && cur !== f.currency.toUpperCase()) return false;
    return true;
  });
}

/** The export dialog: date range, currency and archived; `onExport` runs the CSV or ZIP export. */
export function ExportExpensesModal({
  mode,
  today,
  currencies,
  onClose,
  onExport,
}: {
  mode: "csv" | "receipts";
  today: string;
  currencies: string[];
  onClose: () => void;
  onExport: (filter: ExportFilter) => Promise<void> | void;
}) {
  const [preset, setPreset] = useState<ExportPreset>("this-year");
  const [custom, setCustom] = useState<{ start?: string; end?: string }>({});
  const [currency, setCurrency] = useState("");
  const [includeArchived, setIncludeArchived] = useState(true);
  const [busy, setBusy] = useState(false);
  const range = exportRange(preset, today, custom);
  const rangeError = exportRangeError(range);
  const run = async () => {
    if (rangeError) return;
    setBusy(true);
    try {
      await onExport({ ...range, currency, includeArchived });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={mode === "csv" ? "Export Expenses" : "Export Expense Receipts"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || rangeError !== null}
            onClick={() => void run()}
          >
            {busy ? "Exporting…" : mode === "csv" ? "Export CSV" : "Download ZIP"}
          </button>
        </>
      }
    >
      <div style={{ display: "grid", gap: 12 }}>
        <div className="field">
          <label htmlFor="expense-export-range">Date range</label>
          <select
            id="expense-export-range"
            className="select"
            value={preset}
            onChange={(e) => setPreset(e.target.value as ExportPreset)}
          >
            {(Object.keys(EXPORT_PRESET_LABEL) as ExportPreset[]).map((p) => (
              <option key={p} value={p}>
                {EXPORT_PRESET_LABEL[p]}
              </option>
            ))}
          </select>
        </div>
        {preset === "custom" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="field">
              <label htmlFor="expense-export-start">From</label>
              <DatePicker
                id="expense-export-start"
                value={custom.start ?? ""}
                onChange={(v) => setCustom((c) => ({ ...c, start: v }))}
              />
            </div>
            <div className="field">
              <label htmlFor="expense-export-end">To</label>
              <DatePicker
                id="expense-export-end"
                value={custom.end ?? ""}
                onChange={(v) => setCustom((c) => ({ ...c, end: v }))}
              />
            </div>
          </div>
        )}
        {rangeError && (
          <p role="alert" style={{ color: "var(--danger)", fontSize: 12.5, margin: 0 }}>
            {rangeError}
          </p>
        )}
        <div className="field">
          <label htmlFor="expense-export-currency">Currency</label>
          <select
            id="expense-export-currency"
            className="select"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
          >
            <option value="">All currencies</option>
            {currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.target.checked)}
          />
          Include archived expenses
        </label>
      </div>
    </Modal>
  );
}
