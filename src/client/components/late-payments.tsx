// Editors for late-payment reminders and late fees, used by Settings → Reminders, the invoice editor
// ("Settings for this invoice") and the client form. Shapes and rules: src/shared/late-payments.ts.
import { useMemo } from "react";
import { Toggle } from "./inputs";
import { DecimalInput } from "./decimal-input";
import { useResourceList } from "../lib/api";
import { compoundTaxLookup, lineCompounding } from "../../shared/document-math";
import {
  MAX_REMINDER_DAYS,
  defaultLateFee,
  defaultReminders,
  describeReminder,
} from "../../shared/late-payments";
import type { LateFee, LateReminder } from "../../shared/late-payments";
import { storedMoney } from "../../shared/money";
import { defaultCurrency } from "../lib/format";

// Wraps in narrow places (the invoice editor's settings panel): the select drops to its own line.
const rowStyle = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
} as const;

const smallInput = { height: 32, fontSize: 12.5 } as const;

function clampDays(v: string): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(MAX_REMINDER_DAYS, Math.max(0, n)) : 0;
}

/** Always three reminder slots, so each one can be switched on. */
export function reminderSlots(value: LateReminder[] | null | undefined): LateReminder[] {
  const defaults = defaultReminders();
  return defaults.map((d, i) => ({ ...d, ...(value?.[i] ?? {}), position: i + 1 }));
}

export function ReminderRowsEditor({
  value,
  onChange,
  showMessages,
}: {
  value: LateReminder[] | null | undefined;
  onChange: (v: LateReminder[]) => void;
  /** Show each reminder's optional personal message. */
  showMessages?: boolean;
}) {
  const rows = reminderSlots(value);
  const update = (i: number, patch: Partial<LateReminder>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {rows.map((r, i) => (
        <div key={r.position} style={{ display: "grid", gap: 6 }}>
          <div style={rowStyle}>
            <Toggle
              checked={r.enabled}
              onChange={(v) => update(i, { enabled: v })}
              label={<span style={{ fontSize: 12.5 }}>Reminder {r.position}</span>}
            />
            <DecimalInput
              className="input"
              maxDecimals={0}
              maxIntegerDigits={3}
              aria-label={`Reminder ${r.position}: days`}
              style={{ ...smallInput, width: 70 }}
              value={r.delay}
              disabled={!r.enabled}
              onValueChange={(_, text) => update(i, { delay: clampDays(text) })}
            />
            <select
              className="select"
              aria-label={`Reminder ${r.position}: before or after the due date`}
              style={{ ...smallInput, flex: "1 1 180px", minWidth: 0 }}
              value={r.when}
              disabled={!r.enabled}
              onChange={(e) =>
                update(i, { when: e.target.value === "before" ? "before" : "after" })
              }
            >
              <option value="before">days before the due date</option>
              <option value="after">days after the due date</option>
            </select>
          </div>
          {showMessages && r.enabled ? (
            <textarea
              className="input"
              aria-label={`Reminder ${r.position}: personal message`}
              placeholder="Optional personal message for this reminder"
              style={{ minHeight: 48, fontSize: 12.5 }}
              value={r.body}
              onChange={(e) => update(i, { body: e.target.value.slice(0, 4096) })}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** "Reminders 1 day before and 7 days after the due date", or "Off". */
export function summarizeReminders(value: LateReminder[] | null | undefined): string {
  const on = (value ?? []).filter((r) => r.enabled);
  if (!on.length) return "Off";
  return on.map((r) => describeReminder(r)).join(", ");
}

const FEE_KINDS = [
  { value: "percent:outstanding", label: "% of the outstanding balance" },
  { value: "percent:total", label: "% of the invoice total" },
  { value: "flat", label: "Flat amount" },
];

/** A sales tax from Settings → Taxes, offered for the late fee. */
export type LateFeeTaxOption = { name: string; percent: string; compound: boolean };

type TaxRow = {
  title?: unknown;
  name?: unknown;
  amount?: unknown;
  compound?: unknown;
  rawJson?: unknown;
};

/** The saved taxes (Settings → Taxes), once each, as the late fee's tax choices. */
export function lateFeeTaxOptions(rows: ReadonlyArray<TaxRow>): LateFeeTaxOption[] {
  const seen = new Set<string>();
  const out: LateFeeTaxOption[] = [];
  for (const t of rows) {
    const raw = (t.rawJson && typeof t.rawJson === "object" ? t.rawJson : {}) as TaxRow;
    const name = String(raw.name ?? t.name ?? t.title ?? "").trim();
    const n = Number(raw.amount ?? t.amount ?? 0);
    const percent = String(Number.isFinite(n) ? n : 0);
    if (!name || seen.has(`${name}:${percent}`)) continue;
    seen.add(`${name}:${percent}`);
    out.push({ name, percent, compound: Boolean(t.compound ?? raw.compound) });
  }
  return out;
}

/**
 * The late fee with its two tax slots set (null clears one). Which tax compounds follows the taxes'
 * Compound setting, the rule invoice lines use (lineCompounding): a compound tax over a primary one
 * goes second and is charged on the fee plus the first tax.
 */
export function setLateFeeTaxes(
  fee: LateFee,
  first: { name: string; percent: string } | null,
  second: { name: string; percent: string } | null,
  options: ReadonlyArray<LateFeeTaxOption>,
): LateFee {
  const [a, b] = first ? [first, second] : [second, null];
  const { swap, compounded } = lineCompounding(
    { taxName1: a?.name, taxName2: b?.name },
    compoundTaxLookup(options),
  );
  const [t1, t2] = swap ? [b, a] : [a, b];
  return {
    ...fee,
    first_tax_name: t1?.name ?? null,
    first_tax_percent: t1?.percent ?? "0",
    second_tax_name: t2?.name ?? null,
    second_tax_percent: t2?.percent ?? "0",
    compounded_taxes: compounded,
  };
}

function feeTax(name: string | null, percent: string): { name: string; percent: string } | null {
  return name && Number(percent) > 0 ? { name, percent: String(Number(percent)) } : null;
}

export function LateFeeEditor({
  value,
  onChange,
  currencyCode,
}: {
  value: LateFee | null | undefined;
  onChange: (v: LateFee) => void;
  currencyCode?: string;
}) {
  const fee = { ...defaultLateFee(), ...(value ?? {}) };
  const set = (patch: Partial<LateFee>) => onChange({ ...fee, ...patch });
  const kind = fee.type === "flat" ? "flat" : `percent:${fee.calculation_type}`;
  const taxRows = useResourceList<TaxRow>("taxes");
  const taxOptions = useMemo(() => lateFeeTaxOptions(taxRows.data ?? []), [taxRows.data]);
  const taxes = [
    feeTax(fee.first_tax_name, fee.first_tax_percent),
    feeTax(fee.second_tax_name, fee.second_tax_percent),
  ] as const;
  const setTax = (slot: 0 | 1, v: string) => {
    const i = v.lastIndexOf(":");
    const picked = v ? { name: v.slice(0, i), percent: v.slice(i + 1) } : null;
    const next = slot === 0 ? [picked, taxes[1]] : [taxes[0], picked];
    onChange(setLateFeeTaxes(fee, next[0], next[1], taxOptions));
  };
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <Toggle
        checked={fee.enabled}
        onChange={(v) => set({ enabled: v })}
        label={<span style={{ fontSize: 12.5 }}>Charge a late fee</span>}
      />
      {fee.enabled ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "96px minmax(0, 1fr)", gap: 8 }}>
            <DecimalInput
              className="input"
              // A flat fee takes its currency's decimals (3 for KWD, none for JPY), like the server (#804).
              maxDecimals={fee.type === "flat" ? undefined : 4}
              maxIntegerDigits={fee.type === "flat" ? 9 : 3}
              aria-label={fee.type === "flat" ? `Late fee (${currencyCode ?? ""})` : "Late fee %"}
              currency={
                fee.type === "flat" ? currencyCode || defaultCurrency() || undefined : undefined
              }
              style={smallInput}
              value={fee.value === "0" ? "" : fee.value}
              placeholder={fee.type === "flat" ? "0.00" : "0"}
              onValueChange={(_, text) => set({ value: text })}
            />
            <select
              className="select"
              aria-label="How the late fee is worked out"
              style={smallInput}
              value={kind}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "flat") set({ type: "flat" });
                else
                  set({
                    type: "percent",
                    calculation_type: v.endsWith("total") ? "total" : "outstanding",
                  });
              }}
            >
              {FEE_KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.value === "flat" && currencyCode ? `Flat amount (${currencyCode})` : k.label}
                </option>
              ))}
            </select>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
            Added
            <DecimalInput
              className="input"
              maxDecimals={0}
              maxIntegerDigits={3}
              aria-label="Days after the due date"
              style={{ ...smallInput, width: 74 }}
              value={fee.days}
              onValueChange={(_, text) => set({ days: clampDays(text) })}
            />
            days after the due date, once
          </label>
          {([0, 1] as const).map((slot) => {
            if (slot === 1 && !taxes[0]) return null;
            const current = taxes[slot];
            const other = taxes[slot === 0 ? 1 : 0]?.name.trim().toLowerCase();
            // The same tax can't be charged twice: each list leaves out the other slot's tax.
            const choices = taxOptions.filter((t) => t.name.trim().toLowerCase() !== other);
            return (
              <select
                key={slot}
                className="select"
                aria-label={slot === 0 ? "Late fee tax" : "Late fee second tax"}
                style={smallInput}
                value={current ? `${current.name}:${current.percent}` : ""}
                onChange={(e) => setTax(slot, e.target.value)}
              >
                <option value="">
                  {slot === 0
                    ? taxOptions.length
                      ? "No tax on the fee"
                      : "No tax on the fee (add taxes in Settings → Taxes)"
                    : "No second tax"}
                </option>
                {current &&
                !taxOptions.some(
                  (t) => t.name === current.name && t.percent === current.percent,
                ) ? (
                  <option value={`${current.name}:${current.percent}`}>
                    {current.name} ({current.percent}%)
                  </option>
                ) : null}
                {choices.map((t) => (
                  <option key={`${t.name}:${t.percent}`} value={`${t.name}:${t.percent}`}>
                    {t.name} ({t.percent}%){t.compound ? ", compound" : ""}
                  </option>
                ))}
              </select>
            );
          })}
          {fee.compounded_taxes && taxes[0] && taxes[1] ? (
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {taxes[1].name} is compound: charged on the fee plus {taxes[0].name}.
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** "10% of the outstanding balance, 30 days after the due date", or "Off". */
export function summarizeLateFee(value: LateFee | null | undefined, currencyCode?: string): string {
  if (!value?.enabled || !(Number(value.value) > 0)) return "Off";
  const what =
    value.type === "flat"
      ? `${currencyCode ? `${currencyCode} ` : ""}${storedMoney(Number(value.value), currencyCode)}`
      : `${Number(value.value)}% of the ${value.calculation_type === "total" ? "invoice total" : "outstanding balance"}`;
  return `${what}, ${value.days} day${value.days === 1 ? "" : "s"} after the due date`;
}
