// Projects → project → Reports (FreshBooks: a project's own reports): its time by team member and
// by service, its profitability, and the full Time Entry Details and Project Profitability reports
// for the project only.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { apiGet } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { formatDuration, money } from "../../lib/format";
import { useCanRequest } from "../../lib/can";
import { entryIdentityId, entryServiceId } from "./projects";
import { timeBy } from "./project-services";
import type { ServiceTime } from "./project-services";

function TimeTable({
  caption,
  firstColumn,
  rows,
}: {
  caption: string;
  firstColumn: string;
  rows: Array<{ key: string; name: string; time: ServiceTime }>;
}) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>{caption}</h2>
      </div>
      {rows.length ? (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">{firstColumn}</th>
                <th scope="col" className="num">
                  Entries
                </th>
                <th scope="col" className="num">
                  Hours Logged
                </th>
                <th scope="col" className="num">
                  Unbilled Hours
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="cell-main">{r.name}</td>
                  <td className="num">{r.time.entries}</td>
                  <td className="num" style={{ fontWeight: 600 }}>
                    {formatDuration(r.time.loggedSeconds)}
                  </td>
                  <td className="num">{formatDuration(r.time.unbilledSeconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted" style={{ padding: "0 16px 16px", margin: 0 }}>
          No time logged to this project yet.
        </p>
      )}
    </section>
  );
}

type ProfitabilityReport = {
  rows: Array<{ kind?: string; cells: Array<string | number> }>;
};

/**
 * The project's line of Reports → Project Profitability, all time, in the project's currency: the
 * same revenue (sent invoices, drafts left out), expenses, labour and net profit (#682).
 */
export function profitabilityFigures(report: ProfitabilityReport | undefined): {
  revenue: number;
  expenses: number;
  labour: number;
  profit: number;
} | null {
  const total = report?.rows.find((r) => r.kind === "total");
  if (!total) return null;
  const n = (i: number) => Number(String(total.cells[i] ?? 0).replaceAll(",", "")) || 0;
  return { revenue: n(2), expenses: n(3), labour: n(4), profit: n(5) };
}

function Figure({ label, value, red }: { label: string; value: string; red?: boolean }) {
  return (
    <div>
      <dt className="muted" style={{ fontSize: 12.5 }}>
        {label}
      </dt>
      <dd
        style={{
          margin: 0,
          fontSize: 18,
          fontWeight: 600,
          color: red ? "var(--red)" : undefined,
        }}
      >
        {value}
      </dd>
    </div>
  );
}

export function ProjectReports({
  projectId,
  entries,
  memberName,
  serviceName,
  currency,
  billedByCurrency,
  expenseTotal,
  expenseCount,
}: {
  projectId: string;
  entries: GenericRow[];
  memberName: (id: string, entry: GenericRow) => string;
  serviceName: (id: string, entry: GenericRow) => string;
  currency: string;
  billedByCurrency: Array<{ currency: string; amount: number }>;
  expenseTotal: number;
  expenseCount: number;
}) {
  const can = useCanRequest();
  const canReports = can("GET", "/api/reports/time-entry-details");
  const canProfit = can("GET", "/api/reports/project-profitability");
  const report = useQuery({
    queryKey: ["report", "project-profitability", projectId, currency, "allTime"],
    enabled: canProfit && Boolean(projectId),
    queryFn: () =>
      apiGet<ProfitabilityReport>(
        `/api/reports/project-profitability?${new URLSearchParams({
          start: "1900-01-01",
          end: "9999-12-31",
          method: "accrual",
          currency,
          project: projectId,
        }).toString()}`,
      ),
  });
  const figures = profitabilityFigures(report.data);
  const grouped = (
    keyOf: (e: GenericRow) => string,
    name: (id: string, e: GenericRow) => string,
  ) => {
    const first = new Map<string, GenericRow>();
    for (const e of entries) if (!first.has(keyOf(e))) first.set(keyOf(e), e);
    return [...timeBy(entries, keyOf).entries()]
      .map(([key, time]) => ({ key, name: name(key, first.get(key) ?? ({} as GenericRow)), time }))
      .sort((x, y) => y.time.loggedSeconds - x.time.loggedSeconds || x.name.localeCompare(y.name));
  };
  const byMember = grouped(entryIdentityId, memberName);
  const byService = grouped(entryServiceId, serviceName);
  const search = { project: projectId, preset: "allTime" } as never;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section className="card pad">
        <h2 style={{ marginTop: 0, fontSize: 17 }}>Profitability</h2>
        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
            gap: 12,
            margin: 0,
          }}
        >
          {figures ? (
            <>
              <Figure label="Invoiced Revenue" value={money(figures.revenue, currency)} />
              <Figure label="Expenses" value={money(figures.expenses, currency)} />
              <Figure label="Labour Cost" value={money(figures.labour, currency)} />
              <Figure
                label="Net Profit"
                value={money(figures.profit, currency)}
                red={figures.profit < 0}
              />
            </>
          ) : (
            <>
              <Figure
                label="Billed"
                value={
                  billedByCurrency.length
                    ? billedByCurrency.map((b) => money(b.amount, b.currency)).join(" + ")
                    : money(0, currency)
                }
              />
              <Figure label={`Expenses (${expenseCount})`} value={money(expenseTotal, currency)} />
            </>
          )}
        </dl>
        {figures ? (
          <p className="muted" style={{ margin: "10px 0 0", fontSize: 12.5 }}>
            As in Project Profitability, all time, in {currency}: invoices that aren&apos;t drafts,
            less expenses and logged time at cost rates.
            {billedByCurrency.some((b) => b.currency !== currency.toUpperCase())
              ? ` Also billed: ${billedByCurrency
                  .filter((b) => b.currency !== currency.toUpperCase())
                  .map((b) => money(b.amount, b.currency))
                  .join(", ")}.`
              : ""}
          </p>
        ) : null}
        {canReports ? (
          <p style={{ margin: "14px 0 0", display: "flex", gap: 16, flexWrap: "wrap" }}>
            <Link
              to="/reports/$reportId"
              params={{ reportId: "time-entry-details" }}
              search={search}
            >
              Time Entry Details report
            </Link>
            <Link
              to="/reports/$reportId"
              params={{ reportId: "project-profitability" }}
              search={search}
            >
              Project Profitability report
            </Link>
          </p>
        ) : null}
      </section>
      <TimeTable caption="Time by Team Member" firstColumn="Team Member" rows={byMember} />
      <TimeTable caption="Time by Service" firstColumn="Service" rows={byService} />
    </div>
  );
}
