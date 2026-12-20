// Project overview → Hours Logged: billable and non-billable hours per week or month over the
// project's life (FreshBooks' project overview chart). A table view carries the same numbers.
import { useId, useState } from "react";
import type { GenericRow } from "../../lib/api";
import { formatDate } from "../../lib/format";
import { bucketProjectHours, defaultGranularity } from "./project-hours";
import type { HoursBucket, HoursGranularity } from "./project-hours";

const BILLABLE = "#2f6fdf";
const NON_BILLABLE = "#e08a2e";
const MAX_BARS = 26;

function hrs(seconds: number): number {
  return Math.round((seconds / 3600) * 100) / 100;
}

function periodLabel(b: HoursBucket, granularity: HoursGranularity): string {
  if (granularity === "month") {
    const [y, m] = b.start.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, {
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
  }
  return `Week of ${formatDate(b.start)}`;
}

/** A round axis maximum (1, 2, 5 × 10^n) at or above `max`. */
function niceMax(max: number): number {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 5, 10]) if (m * p >= max) return m * p;
  return 10 * p;
}

export function HoursLoggedChart({
  entries,
  weekStart = 0,
}: {
  entries: GenericRow[];
  weekStart?: number;
}) {
  const ids = { heading: useId(), granularity: useId() };
  const [picked, setPicked] = useState<HoursGranularity | null>(null);
  const [showTable, setShowTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const granularity = picked ?? defaultGranularity(entries);
  const buckets = bucketProjectHours(entries, granularity, { weekStart, limit: MAX_BARS });
  const total = buckets.reduce((s, b) => s + b.billableSeconds + b.nonBillableSeconds, 0);
  const max = niceMax(
    Math.max(0, ...buckets.map((b) => hrs(b.billableSeconds + b.nonBillableSeconds))),
  );

  const W = 640;
  const H = 180;
  const left = 36;
  const bottom = 22;
  const plotH = H - bottom - 8;
  const slot = buckets.length ? (W - left) / buckets.length : 0;
  const barW = Math.max(4, Math.min(28, slot * 0.6));
  const y = (h: number) => 8 + plotH - (h / max) * plotH;
  const shown = hover !== null ? buckets[hover] : null;

  return (
    <section className="card pad mb" aria-labelledby={ids.heading}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 8,
        }}
      >
        <h2 id={ids.heading} style={{ margin: 0, fontSize: 17 }}>
          Hours Logged
        </h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label htmlFor={ids.granularity} className="sr-only">
            Group hours by
          </label>
          <select
            id={ids.granularity}
            className="select"
            style={{ width: "auto", height: 32 }}
            value={granularity}
            onChange={(e) => setPicked(e.target.value as HoursGranularity)}
          >
            <option value="week">By week</option>
            <option value="month">By month</option>
          </select>
          <button
            type="button"
            className="btn sm"
            aria-pressed={showTable}
            onClick={() => setShowTable((v) => !v)}
          >
            {showTable ? "Show chart" : "Show table"}
          </button>
        </div>
      </div>
      {buckets.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          No time logged to this project yet.
        </p>
      ) : (
        <>
          <div
            style={{ display: "flex", gap: 14, fontSize: 12.5, marginBottom: 6, flexWrap: "wrap" }}
          >
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <span
                aria-hidden="true"
                style={{ width: 10, height: 10, borderRadius: 2, background: BILLABLE }}
              />
              Billable
            </span>
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <span
                aria-hidden="true"
                style={{ width: 10, height: 10, borderRadius: 2, background: NON_BILLABLE }}
              />
              Non-billable
            </span>
            <span className="muted" aria-live="polite">
              {shown
                ? `${periodLabel(shown, granularity)}: ${hrs(shown.billableSeconds)} billable, ${hrs(shown.nonBillableSeconds)} non-billable hours`
                : `${hrs(total)} hours in ${buckets.length} ${granularity === "week" ? "week" : "month"}${buckets.length === 1 ? "" : "s"}`}
            </span>
          </div>
          {showTable ? (
            <div className="table-wrap">
              <table className="tbl">
                <caption className="sr-only">Hours logged by {granularity}</caption>
                <thead>
                  <tr>
                    <th scope="col">{granularity === "week" ? "Week" : "Month"}</th>
                    <th scope="col" className="num">
                      Billable hours
                    </th>
                    <th scope="col" className="num">
                      Non-billable hours
                    </th>
                    <th scope="col" className="num">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {buckets.map((b) => (
                    <tr key={b.start}>
                      <td>{periodLabel(b, granularity)}</td>
                      <td className="num">{hrs(b.billableSeconds)}</td>
                      <td className="num">{hrs(b.nonBillableSeconds)}</td>
                      <td className="num">{hrs(b.billableSeconds + b.nonBillableSeconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <svg
              viewBox={`0 0 ${W} ${H}`}
              width="100%"
              role="img"
              aria-label={`Hours logged by ${granularity}: ${hrs(total)} hours in total. Use Show table for each ${granularity}'s hours.`}
              style={{ display: "block", maxHeight: 220 }}
              onMouseLeave={() => setHover(null)}
            >
              {[0, max / 2, max].map((t) => (
                <g key={t}>
                  <line
                    x1={left}
                    x2={W}
                    y1={y(t)}
                    y2={y(t)}
                    stroke="var(--border-subtle)"
                    strokeWidth={1}
                  />
                  <text
                    x={left - 6}
                    y={y(t) + 4}
                    fontSize={10}
                    textAnchor="end"
                    fill="var(--text-muted)"
                  >
                    {t}h
                  </text>
                </g>
              ))}
              {buckets.map((b, i) => {
                const bill = hrs(b.billableSeconds);
                const non = hrs(b.nonBillableSeconds);
                const x = left + i * slot + (slot - barW) / 2;
                const billTop = y(bill);
                const nonTop = y(bill + non);
                const labelEvery = Math.ceil(buckets.length / 8);
                return (
                  <g key={b.start} onMouseEnter={() => setHover(i)}>
                    <rect
                      x={left + i * slot}
                      y={8}
                      width={slot}
                      height={plotH}
                      fill={hover === i ? "var(--surface-hover)" : "transparent"}
                    />
                    {bill > 0 ? (
                      <rect
                        x={x}
                        y={billTop}
                        width={barW}
                        height={Math.max(1, y(0) - billTop)}
                        rx={non > 0 ? 0 : 3}
                        fill={BILLABLE}
                      />
                    ) : null}
                    {non > 0 ? (
                      <rect
                        x={x}
                        y={nonTop}
                        width={barW}
                        height={Math.max(1, billTop - nonTop - (bill > 0 ? 2 : 0))}
                        rx={3}
                        fill={NON_BILLABLE}
                      />
                    ) : null}
                    {i % labelEvery === 0 ? (
                      <text
                        x={left + i * slot + slot / 2}
                        y={H - 6}
                        fontSize={10}
                        textAnchor="middle"
                        fill="var(--text-muted)"
                      >
                        {granularity === "month"
                          ? periodLabel(b, granularity)
                          : b.start.slice(5).replace("-", "/")}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </svg>
          )}
        </>
      )}
    </section>
  );
}
