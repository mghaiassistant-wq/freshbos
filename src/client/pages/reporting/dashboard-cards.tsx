/**
 * Dashboard widgets FreshBooks has that Freshbos added in #568: Revenue and Expenses (six months of
 * invoices received and outstanding, and bills paid and outstanding) and Monthly Recurring Revenue
 * (the Recurring Revenue report's monthly figure). Each reads its figures from the server.
 */
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { apiGet } from "../../lib/api";
import { useToday } from "../../lib/business";
import { defaultLocale, money } from "../../lib/format";
import { LoadError, Loading } from "../../components/ui";
import { compactNumber, niceCeil } from "./dashboard-utils";
import type { ReportLite } from "./dashboard-data";

const H2 = { margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" } as const;
const HEAD = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  marginBottom: 10,
  flexWrap: "wrap",
  gap: 10,
} as const;
const LINK = { color: "var(--accent)", fontSize: 13, fontWeight: 500 } as const;

function CurrencySelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (c: string) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      style={{
        border: "1px solid transparent",
        background: "transparent",
        color: "var(--text-muted)",
        fontWeight: 600,
        fontSize: 13,
        cursor: "pointer",
        padding: "3px 6px",
        borderRadius: 4,
      }}
    >
      {options.map((c) => (
        <option key={c} value={c}>
          {c}
        </option>
      ))}
    </select>
  );
}

type RevenueExpensesMonth = {
  month: string;
  label: string;
  start: string;
  end: string;
  received: number;
  outstanding: number;
  billsPaid: number | null;
  billsOutstanding: number | null;
};

const COLORS = {
  received: "var(--green)",
  outstanding: "#efe187",
  billsPaid: "var(--red)",
  billsOutstanding: "#f3b6ba",
};

/** Revenue and Expenses: the last six months, invoices beside bills, each split paid / owed. */
export function RevenueExpensesCard({
  currency,
  currencyOptions,
  onCurrencyChange,
}: {
  currency: string;
  currencyOptions: string[];
  onCurrencyChange: (c: string) => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const query = useQuery({
    queryKey: ["dashboard", "revenue-expenses", currency],
    queryFn: () =>
      apiGet<{ data: { currency: string; months: RevenueExpensesMonth[] } }>(
        `/api/dashboard/revenue-expenses?currency=${encodeURIComponent(currency)}`,
      ).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
  const months = query.data?.months ?? [];
  const showBills = months.some((m) => m.billsPaid !== null);
  const peak = Math.max(
    1,
    ...months.map((m) =>
      Math.max(m.received + m.outstanding, (m.billsPaid ?? 0) + (m.billsOutstanding ?? 0)),
    ),
  );
  const max = niceCeil(peak);
  const first = months[0];
  const last = months[months.length - 1];
  const totals = months.reduce(
    (t, m) => ({
      received: t.received + m.received,
      outstanding: t.outstanding + m.outstanding,
      billsPaid: t.billsPaid + (m.billsPaid ?? 0),
      billsOutstanding: t.billsOutstanding + (m.billsOutstanding ?? 0),
    }),
    { received: 0, outstanding: 0, billsPaid: 0, billsOutstanding: 0 },
  );
  type LegendItem = { key: keyof typeof COLORS; label: string; value: number };
  const legend: LegendItem[] = [
    { key: "received", label: "Received", value: totals.received },
    { key: "outstanding", label: "Outstanding Invoices", value: totals.outstanding },
  ];
  if (showBills)
    legend.push(
      { key: "billsPaid", label: "Paid Bills", value: totals.billsPaid },
      { key: "billsOutstanding", label: "Outstanding Bills", value: totals.billsOutstanding },
    );

  const bar = (parts: Array<{ value: number; color: string }>, title: string) => (
    <div
      title={title}
      style={{
        width: 18,
        minWidth: 3,
        flexShrink: 1,
        height: 160,
        display: "flex",
        flexDirection: "column-reverse",
        background: "transparent",
      }}
    >
      {parts.map((p, i) =>
        p.value > 0 ? (
          <div
            key={i}
            style={{
              height: `${(p.value / max) * 100}%`,
              minHeight: 2,
              background: p.color,
              borderRadius: i === parts.length - 1 ? "2px 2px 0 0" : 0,
            }}
          />
        ) : null,
      )}
    </div>
  );

  return (
    <section aria-label="Revenue and Expenses">
      <div style={HEAD}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <h2 style={H2}>Revenue and Expenses</h2>
          <CurrencySelect
            label="Revenue and Expenses Currency"
            value={currency}
            options={currencyOptions}
            onChange={onCurrencyChange}
          />
        </div>
        {first && last ? (
          <Link
            to="/reports/$reportId"
            params={{ reportId: "invoice-details" }}
            search={{ start: first.start, end: last.end, currency }}
            style={LINK}
          >
            View Invoice Details Report
          </Link>
        ) : null}
      </div>
      <div className="card" style={{ padding: "22px 24px" }}>
        {query.isLoading ? (
          <Loading />
        ) : query.error && !query.data ? (
          <LoadError what="revenue and expenses" onRetry={() => void query.refetch()} />
        ) : (
          <>
            <div style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
              <div
                aria-hidden
                style={{
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  height: 160,
                  fontSize: 11,
                  color: "var(--text-muted)",
                  textAlign: "right",
                  minWidth: 36,
                }}
              >
                <span>{compactNumber(max, defaultLocale())}</span>
                <span>{compactNumber(max / 2, defaultLocale())}</span>
                <span>0</span>
              </div>
              <div
                style={{
                  flex: 1,
                  // Narrower than its bars at 320px: the columns and bars shrink, the page doesn't scroll.
                  minWidth: 0,
                  display: "grid",
                  gridTemplateColumns: `repeat(${months.length || 6}, minmax(0, 1fr))`,
                  gap: 8,
                  borderBottom: "1px solid var(--border-strong)",
                  position: "relative",
                }}
              >
                {months.map((m, i) => (
                  <div
                    key={m.month}
                    onMouseEnter={() => setHovered(i)}
                    onMouseLeave={() => setHovered(null)}
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      alignItems: "flex-end",
                      gap: 4,
                      background: hovered === i ? "rgba(0, 117, 221, 0.05)" : "transparent",
                    }}
                  >
                    {bar(
                      [
                        { value: m.received, color: COLORS.received },
                        { value: m.outstanding, color: COLORS.outstanding },
                      ],
                      `${m.label}: received ${money(m.received, currency)}, outstanding ${money(m.outstanding, currency)}`,
                    )}
                    {showBills
                      ? bar(
                          [
                            { value: m.billsPaid ?? 0, color: COLORS.billsPaid },
                            { value: m.billsOutstanding ?? 0, color: COLORS.billsOutstanding },
                          ],
                          `${m.label}: bills paid ${money(m.billsPaid ?? 0, currency)}, outstanding ${money(m.billsOutstanding ?? 0, currency)}`,
                        )
                      : null}
                  </div>
                ))}
              </div>
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: `repeat(${months.length || 6}, minmax(0, 1fr))`,
                gap: 8,
                marginLeft: 48,
                marginTop: 6,
                fontSize: 11.5,
                color: "var(--text-muted)",
                textAlign: "center",
              }}
            >
              {months.map((m) => (
                // Each label its own block: the month's invoices.
                <div key={m.month}>
                  <Link
                    to="/invoices"
                    search={{ from: m.start, to: m.end, currency }}
                    style={{ color: "var(--accent)" }}
                  >
                    {m.label}
                  </Link>
                </div>
              ))}
            </div>
            {hovered !== null && months[hovered] ? (
              <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 8 }}>
                <strong style={{ color: "var(--ui-navy)" }}>{months[hovered].label}</strong>:{" "}
                received {money(months[hovered].received, currency)}, outstanding{" "}
                {money(months[hovered].outstanding, currency)}
                {showBills
                  ? `; bills paid ${money(months[hovered].billsPaid ?? 0, currency)}, outstanding ${money(months[hovered].billsOutstanding ?? 0, currency)}`
                  : ""}
              </div>
            ) : null}
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px 20px",
                marginTop: 14,
                fontSize: 13,
              }}
            >
              {legend.map((l) => (
                <span key={l.key} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <span
                    style={{
                      width: 11,
                      height: 11,
                      borderRadius: 3,
                      background: COLORS[l.key],
                      display: "inline-block",
                    }}
                  />
                  <span style={{ color: "var(--text-muted)" }}>{l.label}</span>
                  <strong style={{ color: "var(--ui-navy)", fontWeight: 600 }}>
                    {money(l.value, currency)}
                  </strong>
                </span>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

const num = (v: unknown) => {
  const x = typeof v === "number" ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** The first day of the month `back` months before `today`'s month (YYYY-MM-DD). */
export function monthStartBefore(today: string, back: number): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1 - back;
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

type MrrMonth = { month: string; end: string; label: string; mrr: number };

/**
 * Monthly Recurring Revenue: the Recurring Revenue report over the last twelve months: today's
 * Monthly total and the clients behind it, and MRR at each month end from the templates' history
 * (#635).
 */
export function RecurringRevenueCard({
  currency,
  currencyOptions,
  onCurrencyChange,
}: {
  currency: string;
  currencyOptions: string[];
  onCurrencyChange: (c: string) => void;
}) {
  const today = useToday();
  const start = monthStartBefore(today, 11);
  const [hovered, setHovered] = useState<number | null>(null);
  const query = useQuery({
    queryKey: ["dashboard-mrr", currency, today],
    queryFn: () =>
      apiGet<ReportLite & { mrrByMonth?: MrrMonth[] }>(
        `/api/reports/recurring-revenue?${new URLSearchParams({ start, end: today, currency })}`,
      ),
    placeholderData: (previous) => previous,
  });
  const history = query.data?.mrrByMonth ?? [];
  const peak = niceCeil(Math.max(1, ...history.map((m) => m.mrr)));
  const rows = query.data?.rows ?? [];
  const total = rows.find((r) => r.kind === "total");
  const monthly = num(total?.cells[4]);
  const annual = num(total?.cells[5]);
  const clients = rows
    .filter((r) => r.kind === "line" && num(r.cells[4]) > 0)
    .map((r) => ({ name: r.label, monthly: num(r.cells[4]) }))
    .slice(0, 5);
  const top = Math.max(1, ...clients.map((c) => c.monthly));

  return (
    <section aria-label="Monthly Recurring Revenue">
      <div style={HEAD}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <h2 style={H2}>Monthly Recurring Revenue</h2>
          <CurrencySelect
            label="Monthly Recurring Revenue Currency"
            value={currency}
            options={currencyOptions}
            onChange={onCurrencyChange}
          />
        </div>
        <Link
          to="/reports/$reportId"
          params={{ reportId: "recurring-revenue" }}
          search={{ start, end: today, currency }}
          style={LINK}
        >
          View Recurring Revenue Report
        </Link>
      </div>
      <div className="card" style={{ padding: "22px 24px" }}>
        {query.isLoading ? (
          <Loading />
        ) : query.error && !query.data ? (
          <LoadError what="recurring revenue" onRetry={() => void query.refetch()} />
        ) : (
          <div className="dash-split dash-split--pl">
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {clients.length === 0 ? (
                <div style={{ color: "var(--text-muted)", fontSize: 13.5, padding: "12px 0" }}>
                  No active recurring templates in {currency}.{" "}
                  <Link
                    to="/recurring-templates/new"
                    style={{ color: "var(--accent)", textDecoration: "underline" }}
                  >
                    Create a recurring template
                  </Link>
                </div>
              ) : (
                clients.map((c) => (
                  <div key={c.name}>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 13.5,
                        marginBottom: 4,
                      }}
                    >
                      <span style={{ fontWeight: 600, color: "var(--ui-navy)" }}>{c.name}</span>
                      <strong style={{ color: "var(--ui-navy)" }}>
                        {money(c.monthly, currency)}
                      </strong>
                    </div>
                    <div
                      style={{
                        height: 8,
                        background: "var(--surface-muted)",
                        borderRadius: 4,
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          width: `${Math.max(3, (c.monthly / top) * 100)}%`,
                          height: "100%",
                          background: "var(--blue)",
                        }}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
            <div
              style={{ borderLeft: "1px solid var(--border)", paddingLeft: 22, textAlign: "right" }}
            >
              <div style={{ fontSize: 24, fontWeight: 700, color: "var(--accent)" }}>
                {money(monthly, currency)}
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                Monthly Recurring Revenue
              </div>
              <div
                style={{ fontSize: 15, fontWeight: 700, color: "var(--ui-navy)", marginTop: 12 }}
              >
                {money(annual, currency)}
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                Annualized
              </div>
            </div>
          </div>
        )}
        {!query.isLoading && history.length > 1 && history.some((m) => m.mrr > 0) ? (
          <div style={{ marginTop: 20, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
              <div
                aria-hidden
                style={{
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  height: 120,
                  fontSize: 11,
                  color: "var(--text-muted)",
                  textAlign: "right",
                  minWidth: 36,
                }}
              >
                <span>{compactNumber(peak, defaultLocale())}</span>
                <span>{compactNumber(peak / 2, defaultLocale())}</span>
                <span>0</span>
              </div>
              <div
                role="list"
                aria-label="Monthly Recurring Revenue by month"
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: "grid",
                  gridTemplateColumns: `repeat(${history.length}, minmax(0, 1fr))`,
                  gap: 6,
                  height: 120,
                  alignItems: "end",
                  borderBottom: "1px solid var(--border-strong)",
                }}
              >
                {history.map((m, i) => (
                  <div
                    key={m.month}
                    role="listitem"
                    aria-label={`${m.label}: ${money(m.mrr, currency)}`}
                    title={`${m.label}: ${money(m.mrr, currency)}`}
                    onMouseEnter={() => setHovered(i)}
                    onMouseLeave={() => setHovered(null)}
                    style={{
                      height: "100%",
                      display: "flex",
                      alignItems: "flex-end",
                      justifyContent: "center",
                      background: hovered === i ? "rgba(0, 117, 221, 0.05)" : "transparent",
                    }}
                  >
                    <div
                      style={{
                        width: "60%",
                        maxWidth: 22,
                        height: `${(m.mrr / peak) * 100}%`,
                        minHeight: m.mrr > 0 ? 2 : 0,
                        background: "var(--blue)",
                        borderRadius: "2px 2px 0 0",
                      }}
                    />
                  </div>
                ))}
              </div>
            </div>
            <div
              aria-hidden
              style={{
                display: "grid",
                gridTemplateColumns: `repeat(${history.length}, minmax(0, 1fr))`,
                gap: 6,
                marginLeft: 48,
                marginTop: 6,
                fontSize: 11,
                color: "var(--text-muted)",
                textAlign: "center",
              }}
            >
              {history.map((m) => (
                // Clipped when the bars are narrow (a phone): never wider than the card.
                <span key={m.month} style={{ overflow: "hidden", whiteSpace: "nowrap" }}>
                  {m.label.slice(0, 3)}
                </span>
              ))}
            </div>
            <div
              style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 8, minHeight: 18 }}
            >
              {hovered !== null && history[hovered] ? (
                <>
                  <strong style={{ color: "var(--ui-navy)" }}>{history[hovered].label}</strong>:{" "}
                  {money(history[hovered].mrr, currency)} MRR at month end
                </>
              ) : (
                "MRR at each month end"
              )}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
