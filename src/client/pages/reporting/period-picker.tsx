/**
 * The dashboard widgets' Date Range field (#565): FreshBooks' presets (This Month … Last Year), each
 * fiscal year with data, All Time where the widget offers it, and Custom (two dates).
 */
import { useState } from "react";
import { DatePicker } from "../../components/date-input";
import { formatDate } from "../../lib/format";
import {
  customPeriod,
  MAX_RANGE_MONTHS,
  parseCustomPeriod,
  PERIOD_PRESETS,
  presetLabel,
  resolvePeriod,
} from "../../../shared/dashboard-period";
import type { DateRange } from "../../../shared/dashboard-period";
import { monthBuckets } from "../../../shared/fiscal-year";
import type { FiscalStart } from "../../../shared/fiscal-year";

/** "Jan 1, 2026 to Dec 31, 2026". */
export function rangeText(range: DateRange, separator = " to "): string {
  return `${formatDate(range.start)}${separator}${formatDate(range.end)}`;
}

/** A widget's period as its header says it: "for This Quarter (Apr 1, 2026 to Jun 30, 2026)". */
export function periodText(period: string, today: string, fiscal: FiscalStart): string {
  const range = resolvePeriod(period, today, fiscal);
  if (!range) return "for All Time";
  const preset = presetLabel(period);
  return preset ? `for ${preset} (${rangeText(range)})` : `for ${rangeText(range)}`;
}

export function PeriodField({
  id,
  value,
  onChange,
  yearOptions,
  allowAllTime = false,
  today,
  fiscal,
}: {
  id: string;
  value: string;
  onChange: (period: string) => void;
  /** Fiscal years with data (by the year they start in), newest first. */
  yearOptions: string[];
  allowAllTime?: boolean;
  today: string;
  fiscal: FiscalStart;
}) {
  const current = parseCustomPeriod(value);
  const [custom, setCustom] = useState(Boolean(current));
  const fallback = resolvePeriod("thisYear", today, fiscal)!;
  const [start, setStart] = useState(current?.start ?? fallback.start);
  const [end, setEnd] = useState(current?.end ?? fallback.end);
  const tooLong = start && end && start <= end && !monthBuckets(start, end, MAX_RANGE_MONTHS);
  const problem =
    !start || !end
      ? "Choose both dates."
      : start > end
        ? "The start date must be on or before the end date."
        : tooLong
          ? "Choose a range of ten years or less."
          : "";
  return (
    <>
      <div className="field">
        <label htmlFor={id}>Date Range</label>
        <select
          id={id}
          className="select"
          value={custom ? "custom" : value}
          onChange={(e) => {
            if (e.target.value === "custom") {
              setCustom(true);
              return;
            }
            setCustom(false);
            onChange(e.target.value);
          }}
        >
          {PERIOD_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
          <optgroup label="Fiscal Years">
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {rangeText(resolvePeriod(y, today, fiscal)!, " – ")}
              </option>
            ))}
          </optgroup>
          {allowAllTime ? <option value="all">All Time</option> : null}
          <option value="custom">Custom…</option>
        </select>
      </div>
      {custom ? (
        <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
          <div className="field">
            <label htmlFor={`${id}-start`}>From</label>
            <DatePicker id={`${id}-start`} value={start} onChange={setStart} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-end`}>To</label>
            <DatePicker id={`${id}-end`} value={end} onChange={setEnd} />
          </div>
          {problem ? (
            <div style={{ gridColumn: "1 / -1", color: "var(--red)", fontSize: 12.5 }}>
              {problem}
            </div>
          ) : null}
          <div style={{ gridColumn: "1 / -1", display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn sm"
              disabled={Boolean(problem)}
              onClick={() => onChange(customPeriod(start, end))}
            >
              Apply Range
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
