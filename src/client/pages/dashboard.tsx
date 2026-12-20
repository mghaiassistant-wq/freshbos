import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useEstimateWording } from "../lib/estimate-wording";
import { isUncategorizedName, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Clock,
  GripVertical,
  FileText,
  Landmark,
  PieChart,
  Plus,
  Receipt,
  RefreshCw,
  Repeat,
  RotateCcw,
  TrendingUp,
  UserPlus,
  Wallet,
} from "lucide-react";
import { apiGet, useDashboardWidgets, useResourceList } from "../lib/api";
import { useCanRead, useCanRequest } from "../lib/can";
import { useSession } from "../lib/session";
import type { DashboardWidgets } from "../lib/api";
import { Dropdown, LoadError, Loading } from "../components/ui";
import {
  defaultCurrency,
  defaultLocale,
  formatDate,
  formatDuration,
  money,
  moneyCompact,
} from "../lib/format";
import { useBusinessProfile, useToday } from "../lib/business";
import { fromMinor, toMinor } from "../../shared/business";
import { fiscalPeriod, fiscalStartOf, fiscalYearDates } from "../../shared/fiscal-year";
import type { FiscalStart } from "../../shared/fiscal-year";
import {
  compactNumber,
  currenciesInUse,
  issuesFirst,
  moneyWhole as moneyWholeIn,
  spendingParams,
  niceCeil,
  outstandingScale,
  fiscalYearsInData,
} from "./reporting/dashboard-utils";
import {
  DASHBOARD_WIDGETS,
  isDefaultLayout,
  moveWidget,
  moveWidgetTo,
  useDashboardLayout,
} from "./reporting/dashboard-layout";
import {
  connectionLabel,
  NoBankConnections,
  relativeTime,
  statusBadge,
} from "./reporting/bank-connections";
import type { BankConnectionRow } from "./reporting/bank-connections";
import { GettingStartedCard } from "./reporting/getting-started";
import { topWithOther, useProfitLossRange, useRevenueStreams } from "./reporting/dashboard-data";
import type { ReportLite } from "./reporting/dashboard-data";
import { PeriodField, periodText, rangeText } from "./reporting/period-picker";
import { RecurringRevenueCard, RevenueExpensesCard } from "./reporting/dashboard-cards";
import { resolvePeriod } from "../../shared/dashboard-period";
import type { DateRange } from "../../shared/dashboard-period";
import type { DashboardProfitLoss } from "./reporting/dashboard-data";
import { AGING_RANGES } from "../lib/invoice-search";
import type { ReportSearch } from "../lib/report-search";
import { summarizeReceivables } from "../../shared/receivables";

/**
 * Search params that open a report on a widget's period, currency and method, so "View … Report"
 * shows the figures the widget shows (#352). A null range is All Time.
 */
function reportSearch(
  range: DateRange | null,
  currency: string,
  method?: "accrual" | "cash",
): ReportSearch {
  return {
    ...(range ? { start: range.start, end: range.end } : { preset: "allTime" }),
    ...(currency ? { currency } : {}),
    ...(method ? { method } : {}),
  };
}

/** The business's fiscal start (month and day), as the reports use it. */
function useFiscalStart(): FiscalStart {
  const profile = useBusinessProfile();
  return useMemo(
    () => fiscalStartOf(profile),
    [profile.fiscalYearStartMonth, profile.fiscalYearStartDay],
  );
}

const EMPTY_PL: DashboardProfitLoss = {
  months: [],
  totalIncome: 0,
  totalExpenses: 0,
  netProfit: 0,
};

type CurrencyCode = string;

// Same ranges as the invoices list's ?aging= filter, so each bucket links to its invoices.
const AGING_BUCKET_DEFS = AGING_RANGES.map((range) => ({ ...range, color: "#df868c" }));

const SPENDING_COLORS = [
  "var(--blue)",
  "var(--green)",
  "#f59e0b",
  "#ec4899",
  "#8b5cf6",
  "#14b8a6",
  "#ef4444",
  "#64748b",
];

/**
 * The dashboard's Create New… menu, as in FreshBooks: each record, the page that adds it, the
 * module that page needs and the request that creates it (to hide what the role can't create).
 */
const CREATE_NEW: Array<{
  label: string;
  icon: typeof Plus;
  to: string;
  search?: Record<string, string>;
  module: string;
  createPath: string;
}> = [
  {
    label: "Invoice",
    icon: FileText,
    to: "/invoices/new",
    module: "invoices",
    createPath: "/api/resources/invoices",
  },
  {
    label: "Recurring Template",
    icon: RefreshCw,
    to: "/recurring-templates/new",
    module: "invoices",
    createPath: "/api/resources/recurringProfiles",
  },
  {
    label: "Estimate",
    icon: FileText,
    to: "/estimates/new",
    module: "estimates",
    createPath: "/api/resources/estimates",
  },
  {
    label: "Retainer",
    icon: Repeat,
    to: "/retainers",
    search: { new: "retainer" },
    module: "invoices",
    createPath: "/api/resources/retainers",
  },
  {
    label: "Expense",
    icon: PieChart,
    to: "/expenses/new",
    module: "expenses",
    createPath: "/api/resources/expenses",
  },
  {
    label: "Client",
    icon: Plus,
    to: "/clients/new",
    module: "clients",
    createPath: "/api/resources/clients",
  },
  {
    label: "Project",
    icon: TrendingUp,
    to: "/projects/new",
    module: "projects",
    createPath: "/api/resources/projects",
  },
  {
    label: "Time Entry",
    icon: Clock,
    to: "/time-tracking",
    module: "timeTracking",
    createPath: "/api/resources/timeEntries",
  },
  {
    label: "Other Income",
    icon: Wallet,
    to: "/payments",
    search: { new: "other-income" },
    module: "payments",
    createPath: "/api/resources/otherIncomes",
  },
  {
    label: "Credit",
    icon: Receipt,
    to: "/payments",
    search: { new: "credit-note" },
    module: "payments",
    createPath: "/api/resources/creditNotes",
  },
  {
    label: "Bill",
    icon: FileText,
    to: "/bills/new",
    module: "bills",
    createPath: "/api/resources/bills",
  },
  {
    label: "Vendor",
    icon: Landmark,
    to: "/vendors/new",
    module: "vendors",
    createPath: "/api/resources/billVendors",
  },
  {
    label: "Team Member",
    icon: UserPlus,
    to: "/team-members",
    search: { new: "team-member" },
    module: "teamMembers",
    createPath: "/api/team-members",
  },
];

function moneyWhole(value: number, currency: string): string {
  return moneyWholeIn(value, currency, defaultLocale());
}

export function DashboardPage() {
  const wording = useEstimateWording();
  const [editMode, setEditMode] = useState(false);
  // Which widgets show, and in what order: saved per member on the server (#567).
  const dashboardLayout = useDashboardLayout();
  const { layout } = dashboardLayout;

  const profile = useBusinessProfile();
  const today = useToday();
  // The same fiscal year as the reports (shared/fiscal-year.ts), its start day included.
  const fiscalStart = useFiscalStart();
  const currentYear = String(fiscalPeriod(today, fiscalStart).year);
  const baseCurrency = profile.currency;

  // Independent currency / filter state per widget. Empty means "business default"
  // (base currency / current year) so the defaults follow the business profile once it loads.
  const [outstandingCurrencySel, setOutstandingCurrency] = useState<CurrencyCode>("");
  // Each widget's Date Range (src/shared/dashboard-period.ts, #565): This Year by default.
  const [plCurrencySel, setPlCurrency] = useState<CurrencyCode>("");
  const [plPeriod, setPlPeriod] = useState("thisYear");
  const [plGroup, setPlGroup] = useState<"month" | "quarter">("month");
  const [plAccountingMethod, setPlAccountingMethod] = useState<"accrual" | "cash">("accrual");
  const [revenueCurrencySel, setRevenueCurrency] = useState<CurrencyCode>("");
  const [revenuePeriod, setRevenuePeriod] = useState("thisYear");
  const [spendingCurrencySel, setSpendingCurrency] = useState<CurrencyCode>("");
  const [spendingPeriod, setSpendingPeriod] = useState("thisYear");
  const [unbilledPeriod, setUnbilledPeriod] = useState("thisYear");
  const [revExpCurrencySel, setRevExpCurrency] = useState<CurrencyCode>("");
  const [mrrCurrencySel, setMrrCurrency] = useState<CurrencyCode>("");
  const outstandingCurrency = outstandingCurrencySel || baseCurrency;
  const plCurrency = plCurrencySel || baseCurrency;
  const revenueCurrency = revenueCurrencySel || baseCurrency;
  const spendingCurrency = spendingCurrencySel || baseCurrency;
  const spending = spendingParams(spendingPeriod, today, fiscalStart);

  // Currencies, years, Outstanding Invoices and Spending come worked out from the server
  // (src/server/ops/domain-dashboard-widgets.ts): never every invoice and expense of large books.
  const widgets = useDashboardWidgets({
    outstandingCurrency: outstandingCurrencySel,
    spendingCurrency: spendingCurrencySel,
    // The server's default (this fiscal year) is left out of the request.
    ...(spending.key === currentYear
      ? {}
      : {
          spendingPeriod: spending.spendingPeriod,
          spendingStart: spending.spendingStart,
          spendingEnd: spending.spendingEnd,
        }),
  });
  const bankConnections = useResourceList<BankConnectionRow>("bankConnections");
  // Members without the Banking module (managers) can't open Bank Connections: no card for them.
  const canSeeBanking = useCanRead()("/api/resources/bankConnections");

  // Fresh install: no clients, invoices or expenses yet → show the getting-started card.
  const isEmptyBusiness = widgets.data?.empty === true;
  const currencyOptions = useMemo(
    () => currenciesInUse(baseCurrency, widgets.data?.currencies ?? []),
    [baseCurrency, widgets.data?.currencies],
  );
  const yearOptions = useMemo(
    () =>
      fiscalYearsInData(
        currentYear,
        fiscalStart,
        (widgets.data?.years ?? []).map((y) => `${y}-12-31`),
      ),
    [currentYear, fiscalStart, widgets.data?.years],
  );

  // Create New…: only what this member's role may create (the server's own rules, src/shared/
  // api-permissions.ts), and only pages their role opens (#352).
  const can = useCanRequest();
  const modules = useSession().state?.permissions.modules ?? {};
  const createNewItems = CREATE_NEW.filter(
    (item) => modules[item.module] === true && can("POST", item.createPath),
  );

  const toggleWidget = (id: string) => {
    const hidden = layout.hidden.includes(id)
      ? layout.hidden.filter((h) => h !== id)
      : [...layout.hidden, id];
    dashboardLayout.set({ ...layout, hidden });
  };
  const reorder = (order: string[]) => dashboardLayout.set({ ...layout, order });

  // Each widget's card, shown in the member's order (#567).
  const widgetCards: Record<string, ReactNode> = {
    outstanding: (
      <OutstandingInvoicesCard
        summary={
          widgets.data?.outstanding.currency === outstandingCurrency
            ? widgets.data.outstanding
            : null
        }
        loading={widgets.isLoading}
        loadError={widgets.data ? undefined : widgets.error}
        onRetry={() => void widgets.refetch()}
        currency={outstandingCurrency}
        currencyOptions={currencyOptions}
        onCurrencyChange={(c) => {
          setOutstandingCurrency(c);
        }}
      />
    ),
    bank: canSeeBanking ? (
      <BankConnectionsCard
        connections={bankConnections.data ?? []}
        loading={bankConnections.isLoading}
      />
    ) : null,
    pl: (
      <ProfitAndLossCard
        currency={plCurrency}
        currencyOptions={currencyOptions}
        onCurrencyChange={setPlCurrency}
        period={plPeriod}
        yearOptions={yearOptions}
        onPeriodChange={setPlPeriod}
        group={plGroup}
        onGroupChange={setPlGroup}
        method={plAccountingMethod}
        onMethodChange={setPlAccountingMethod}
      />
    ),
    "revenue-expenses": (
      <RevenueExpensesCard
        currency={revExpCurrencySel || baseCurrency}
        currencyOptions={currencyOptions}
        onCurrencyChange={setRevExpCurrency}
      />
    ),
    revenue: (
      <RevenueStreamsCard
        currency={revenueCurrency}
        currencyOptions={currencyOptions}
        onCurrencyChange={setRevenueCurrency}
        period={revenuePeriod}
        yearOptions={yearOptions}
        onPeriodChange={setRevenuePeriod}
        method={plAccountingMethod}
      />
    ),
    mrr: (
      <RecurringRevenueCard
        currency={mrrCurrencySel || baseCurrency}
        currencyOptions={currencyOptions}
        onCurrencyChange={setMrrCurrency}
      />
    ),
    spending: (
      <SpendingCard
        spending={
          widgets.data?.spending.currency === spendingCurrency &&
          widgets.data.spending.period === spending.key
            ? widgets.data.spending
            : null
        }
        loading={widgets.isLoading}
        loadError={widgets.data ? undefined : widgets.error}
        onRetry={() => void widgets.refetch()}
        currency={spendingCurrency}
        currencyOptions={currencyOptions}
        onCurrencyChange={setSpendingCurrency}
        period={spendingPeriod}
        yearOptions={yearOptions}
        onPeriodChange={setSpendingPeriod}
      />
    ),
    unbilled: (
      <UnbilledTimeCard
        currency={baseCurrency}
        period={unbilledPeriod}
        yearOptions={yearOptions}
        onPeriodChange={setUnbilledPeriod}
      />
    ),
  };

  return (
    <div style={{ maxWidth: 940 }}>
      {/* Dashboard page header */}
      <div
        className="page-head"
        style={{
          marginBottom: 24,
          paddingBottom: 14,
          borderBottom: "1px solid var(--border)",
        }}
      >
        <div>
          <h1 style={{ fontSize: 30, fontWeight: 700, color: "var(--ui-navy)", margin: 0 }}>
            Dashboard
          </h1>
        </div>
        <div className="actions" style={{ gap: 18 }}>
          <button
            type="button"
            onClick={() => setEditMode((v) => !v)}
            style={{
              border: 0,
              background: "transparent",
              color: "var(--ui-navy)",
              fontWeight: 700,
              fontSize: 15,
              cursor: "pointer",
              padding: "6px 8px",
            }}
          >
            {editMode ? "Done Editing" : "Edit Dashboard"}
          </button>

          <Dropdown
            label={
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  color: "#fff",
                  fontWeight: 700,
                }}
              >
                Create New…
              </span>
            }
          >
            {createNewItems.map((item) => (
              <Link key={item.label} to={item.to} search={item.search}>
                <item.icon size={15} /> {wording(item.label)}
              </Link>
            ))}
          </Dropdown>
        </div>
      </div>

      {/* Style override so the Create New... dropdown button uses the brand green */}
      <style>{`
        .page-head .actions .dropdown > .btn {
          background: var(--ui-green);
          border-color: var(--ui-green);
          color: #ffffff;
          font-weight: 700;
          padding: 9px 18px;
          font-size: 15px;
        }
        .page-head .actions .dropdown > .btn:hover {
          background: var(--ui-green-hover);
          border-color: var(--ui-green-hover);
        }
        .page-head .actions .dropdown > .btn svg {
          color: #ffffff;
        }
      `}</style>

      {/* Edit Dashboard: show, hide and reorder widgets, or reset them (#567) */}
      {editMode && (
        <EditDashboardPanel
          order={layout.order}
          hidden={layout.hidden}
          onToggle={toggleWidget}
          onReorder={reorder}
          onReset={dashboardLayout.reset}
          isDefault={isDefaultLayout(layout)}
        />
      )}

      {/* Single-column stack of dashboard cards */}
      <div style={{ display: "flex", flexDirection: "column", gap: 32 }}>
        {isEmptyBusiness && (
          <GettingStartedCard
            state={{
              profileComplete: Boolean(profile.name && profile.currency && profile.timezone),
              hasClients: false,
              hasInvoices: false,
              hasExpenses: false,
            }}
          />
        )}
        {layout.order.map((id) => {
          if (layout.hidden.includes(id)) return null;
          const card = widgetCards[id];
          return card ? <div key={id}>{card}</div> : null;
        })}
      </div>
    </div>
  );
}

/* ============================================================================
   Edit Dashboard: show/hide, reorder (drag or the arrow buttons) and Reset to Default (#567)
   ============================================================================ */

function EditDashboardPanel({
  order,
  hidden,
  onToggle,
  onReorder,
  onReset,
  isDefault,
}: {
  order: string[];
  hidden: string[];
  onToggle: (id: string) => void;
  onReorder: (order: string[]) => void;
  onReset: () => void;
  isDefault: boolean;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const labelOf = (id: string) => DASHBOARD_WIDGETS.find((w) => w.id === id)?.label ?? id;
  return (
    <div
      className="card pad mb"
      style={{ background: "var(--info-bg)", borderColor: "var(--accent-border)" }}
      aria-label="Customize Dashboard Widgets"
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 12,
          marginBottom: 10,
        }}
      >
        <div>
          <strong style={{ color: "var(--ui-navy)" }}>Customize Dashboard Widgets</strong>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
            Drag widgets to reorder them, and show or hide each one. Your layout is saved to your
            account.
          </div>
        </div>
        <button type="button" className="btn sm" onClick={onReset} disabled={isDefault}>
          <RotateCcw size={14} /> Reset to Default
        </button>
      </div>
      <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
        {order.map((id, idx) => {
          const visible = !hidden.includes(id);
          const label = labelOf(id);
          return (
            <li
              key={id}
              draggable
              onDragStart={(e) => {
                setDragging(id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", id);
              }}
              onDragEnd={() => setDragging(null)}
              onDragOver={(e) => {
                if (dragging && dragging !== id) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragging ?? e.dataTransfer.getData("text/plain");
                setDragging(null);
                if (from) onReorder(moveWidgetTo(order, from, id));
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "6px 10px",
                background: "var(--surface)",
                border: "1px solid var(--border)",
                borderRadius: 6,
                opacity: dragging === id ? 0.5 : 1,
              }}
            >
              <GripVertical
                size={16}
                aria-hidden
                style={{ cursor: "grab", color: "var(--text-muted)", flexShrink: 0 }}
              />
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  flex: 1,
                  fontWeight: 600,
                  color: visible ? "var(--ui-navy)" : "var(--text-muted)",
                }}
              >
                <input type="checkbox" checked={visible} onChange={() => onToggle(id)} />
                {label}
              </label>
              <button
                type="button"
                className="btn sm ghost"
                aria-label={`Move ${label} up`}
                disabled={idx === 0}
                onClick={() => onReorder(moveWidget(order, id, -1))}
              >
                <ArrowUp size={14} />
              </button>
              <button
                type="button"
                className="btn sm ghost"
                aria-label={`Move ${label} down`}
                disabled={idx === order.length - 1}
                onClick={() => onReorder(moveWidget(order, id, 1))}
              >
                <ArrowDown size={14} />
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/* ============================================================================
   1. Outstanding Invoices Card
   ============================================================================ */

function OutstandingInvoicesCard({
  summary,
  loading,
  loadError,
  onRetry,
  currency,
  currencyOptions,
  onCurrencyChange,
}: {
  summary: DashboardWidgets["outstanding"] | null;
  loading: boolean;
  /** The widgets failed to load: say so instead of $0.00 in every bucket (#523). */
  loadError?: unknown;
  onRetry?: () => void;
  currency: CurrencyCode;
  currencyOptions: string[];
  onCurrencyChange: (c: CurrencyCode) => void;
}) {
  const stats = useMemo(() => outstandingStats(summary), [summary]);
  // The bar or aging range under the pointer: its invoices are listed (#568).
  const [hover, setHover] = useState<string | null>(null);
  const hoverProps = (key: string) => ({
    onMouseEnter: () => setHover(key),
    onMouseLeave: () => setHover((h) => (h === key ? null : h)),
    onFocus: () => setHover(key),
    onBlur: () => setHover((h) => (h === key ? null : h)),
  });
  const hovered = hover ? summary?.invoices?.[hover] : undefined;

  // Scale markers computed from the data (nice round numbers from 0 to max)
  const scaleConfig = useMemo(() => outstandingScale(stats.total, defaultLocale()), [stats.total]);

  const overduePct = Math.min(100, (stats.overdue / scaleConfig.max) * 100);
  const currentOutstandingPct = Math.min(
    100 - overduePct,
    (stats.notYetOverdue / scaleConfig.max) * 100,
  );

  // Display headline (e.g. $12.3k / $12,345)
  const headlineWhole = moneyWhole(stats.total, currency);

  return (
    <section aria-label="Outstanding Invoices">
      {/* Section Header Row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          marginBottom: 10,
          gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" }}>
            Outstanding Invoices
          </h2>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              fontSize: 13,
              color: "var(--text-muted)",
            }}
          >
            <select
              aria-label="Outstanding Invoices Currency"
              value={currency}
              onChange={(e) => onCurrencyChange(e.target.value as CurrencyCode)}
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
              {currencyOptions.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        </div>

        <Link
          to="/reports/$reportId"
          params={{ reportId: "accounts-aging" }}
          search={{ currency }}
          style={{
            color: "var(--accent)",
            fontSize: 13,
            fontWeight: 500,
            whiteSpace: "nowrap",
          }}
        >
          View Accounts Aging Report
        </Link>
      </div>

      {/* Card Body */}
      <div className="card" style={{ padding: "22px 24px" }}>
        {loading ? (
          <Loading />
        ) : loadError ? (
          <LoadError what="outstanding invoices" onRetry={onRetry} />
        ) : (
          <div className="dash-split dash-split--outstanding">
            {/* Left Column: Scale Markers + Stacked Aging Bar + Total + Overdue/Outstanding Dots */}
            <div>
              <div className="dash-outstanding-bar">
                <div>
                  {/* Scale markers, placed at each tick's true position along the bar */}
                  <div
                    style={{
                      position: "relative",
                      height: 16,
                      fontSize: 12,
                      color: "var(--text-muted)",
                      marginBottom: 6,
                    }}
                  >
                    {scaleConfig.markers.map((m, i) => (
                      <span
                        key={m.val}
                        style={{
                          position: "absolute",
                          top: 0,
                          whiteSpace: "nowrap",
                          ...(i === 0
                            ? { left: 0 }
                            : { left: `${m.pct}%`, transform: "translateX(-50%)" }),
                        }}
                      >
                        {m.label}
                      </span>
                    ))}
                  </div>

                  {/* Horizontal Stacked Progress Bar */}
                  <div
                    style={{
                      height: 24,
                      background: "var(--surface-muted)",
                      borderRadius: 2,
                      display: "flex",
                      overflow: "hidden",
                      border: "1px solid var(--border)",
                    }}
                  >
                    {stats.overdue > 0 && (
                      <div
                        style={{
                          width: `${Math.max(4, overduePct)}%`,
                          background: "#df868c",
                          height: "100%",
                          transition: "width 0.25s ease",
                        }}
                        title={`Overdue: ${money(stats.overdue, currency)}`}
                        onMouseEnter={() => setHover("overdue")}
                        onMouseLeave={() => setHover((h) => (h === "overdue" ? null : h))}
                      />
                    )}
                    {stats.notYetOverdue > 0 && (
                      <div
                        style={{
                          width: `${Math.max(2, currentOutstandingPct)}%`,
                          background: "#efe187",
                          height: "100%",
                          transition: "width 0.25s ease",
                        }}
                        title={`Outstanding: ${money(stats.notYetOverdue, currency)}`}
                        onMouseEnter={() => setHover("notYetOverdue")}
                        onMouseLeave={() => setHover((h) => (h === "notYetOverdue" ? null : h))}
                      />
                    )}
                  </div>
                </div>

                {/* Right-aligned Headline Total */}
                <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <Link
                    to="/invoices"
                    search={{ bucket: "outstanding", currency }}
                    style={{
                      fontSize: 22,
                      fontWeight: 700,
                      color: "var(--accent)",
                      display: "block",
                      lineHeight: 1.15,
                    }}
                    title={money(stats.total, currency)}
                  >
                    {headlineWhole}
                  </Link>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                    Total Outstanding
                  </div>
                </div>
              </div>

              {/* Bottom Left Legend: Red dot Overdue & Yellow dot Outstanding */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 20,
                  marginTop: 14,
                  fontSize: 13,
                  flexWrap: "wrap",
                }}
              >
                <Link
                  to="/invoices"
                  search={{ bucket: "overdue", currency }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    color: "var(--accent)",
                    fontWeight: 500,
                  }}
                >
                  <span
                    style={{
                      width: 11,
                      height: 11,
                      borderRadius: 3,
                      background: "#df868c",
                      display: "inline-block",
                    }}
                  />
                  <span>Overdue</span>
                  <strong style={{ color: "var(--ui-navy)", fontWeight: 600 }}>
                    {money(stats.overdue, currency)}
                  </strong>
                </Link>

                <Link
                  to="/invoices"
                  search={{ bucket: "outstanding", currency }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    color: "var(--accent)",
                    fontWeight: 500,
                  }}
                >
                  <span
                    style={{
                      width: 11,
                      height: 11,
                      borderRadius: 3,
                      background: "#efe187",
                      display: "inline-block",
                    }}
                  />
                  <span>Outstanding</span>
                  <strong style={{ color: "var(--ui-navy)", fontWeight: 600 }}>
                    {money(stats.notYetOverdue, currency)}
                  </strong>
                </Link>
              </div>
              {hovered && hover ? (
                <OwedInvoicesList
                  title={
                    hover === "overdue"
                      ? "Overdue"
                      : hover === "notYetOverdue"
                        ? "Not yet overdue"
                        : (stats.buckets.find((b) => b.key === hover)?.label ?? "")
                  }
                  group={hovered}
                  currency={currency}
                />
              ) : null}
            </div>

            {/* Right Column: Vertical List of Clickable Aging Buckets */}
            <div className="dash-split-side">
              {stats.buckets.map((b) => (
                <Link
                  key={b.key}
                  to="/invoices"
                  search={{ aging: b.key, currency }}
                  {...hoverProps(b.key)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    fontSize: 13,
                    padding: "2px 0",
                  }}
                >
                  <span style={{ color: "var(--text-muted)" }}>{b.label}</span>
                  <span style={{ color: "var(--accent)", fontWeight: 500 }}>
                    {money(b.amount, currency)}
                  </span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** The invoices behind a hovered Outstanding Invoices bar or aging range, largest first (#568). */
function OwedInvoicesList({
  title,
  group,
  currency,
}: {
  title: string;
  group: NonNullable<DashboardWidgets["outstanding"]["invoices"]>[string];
  currency: string;
}) {
  return (
    <div
      role="tooltip"
      style={{
        marginTop: 12,
        padding: "10px 12px",
        background: "var(--ui-navy)",
        color: "#fff",
        borderRadius: 6,
        fontSize: 12.5,
        boxShadow: "var(--shadow-pop)",
      }}
    >
      <div style={{ fontWeight: 700, marginBottom: 6 }}>
        {title}: {group.count} invoice{group.count === 1 ? "" : "s"}
      </div>
      {group.top.map((inv) => (
        <div
          key={inv.sourceId}
          style={{ display: "flex", justifyContent: "space-between", gap: 16, padding: "1px 0" }}
        >
          <span>
            {inv.invoiceNumber ? `#${inv.invoiceNumber}` : "Invoice"}
            {inv.clientName ? ` · ${inv.clientName}` : ""}
            {inv.daysOverdue > 0 ? ` · ${inv.daysOverdue} days overdue` : ""}
          </span>
          <strong>{money(inv.amount, currency)}</strong>
        </div>
      ))}
      {group.count > group.top.length ? (
        <div style={{ opacity: 0.8, marginTop: 4 }}>and {group.count - group.top.length} more</div>
      ) : null}
    </div>
  );
}

/* ============================================================================
   2. Bank Connections Card
   ============================================================================ */

/** Bank connections listed before "Show all" (FreshBooks collapses the list after five). */
const BANK_CONNECTIONS_SHOWN = 5;

function BankConnectionsCard({
  connections,
  loading,
}: {
  connections: BankConnectionRow[];
  loading: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  // Connections with issues first (#568).
  const sorted = useMemo(() => issuesFirst(connections), [connections]);
  const shown = showAll ? sorted : sorted.slice(0, BANK_CONNECTIONS_SHOWN);
  return (
    <section aria-label="Bank Connections">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
        }}
      >
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" }}>
          Bank Connections
        </h2>
        <Link
          to="/banking"
          style={{
            color: "var(--accent)",
            fontSize: 13,
            fontWeight: 500,
          }}
        >
          Manage Bank Connections
        </Link>
      </div>

      <div className="card">
        {loading ? (
          <Loading />
        ) : connections.length === 0 ? (
          <NoBankConnections />
        ) : (
          shown.map((c, idx) => {
            const badge = statusBadge(c.status);
            return (
              <div
                key={c.sourceId}
                style={{
                  padding: "13px 20px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 16,
                  flexWrap: "wrap",
                  borderTop: idx === 0 ? undefined : "1px solid var(--border)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <strong style={{ fontSize: 14, color: "var(--ui-navy)" }}>
                    {c.institutionName || "Bank account"}
                  </strong>
                  <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                    · {connectionLabel(c)}
                    {c.currencyCode ? ` · ${c.currencyCode}` : ""}
                  </span>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    Updated {relativeTime(c.lastSyncedAt)}
                  </span>
                  <span className={badge.className} style={{ fontWeight: 700 }}>
                    {badge.label}
                  </span>
                </div>
              </div>
            );
          })
        )}
        {sorted.length > BANK_CONNECTIONS_SHOWN ? (
          <div style={{ padding: "8px 20px", borderTop: "1px solid var(--border)" }}>
            <button type="button" className="btn sm ghost" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${sorted.length} connections`}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/* ============================================================================
   3. Profit and Loss Card
   ============================================================================ */

function ProfitAndLossCard({
  currency,
  currencyOptions,
  onCurrencyChange,
  period,
  yearOptions,
  onPeriodChange,
  group,
  onGroupChange,
  method,
  onMethodChange,
}: {
  currency: CurrencyCode;
  currencyOptions: string[];
  onCurrencyChange: (c: CurrencyCode) => void;
  period: string;
  yearOptions: string[];
  onPeriodChange: (p: string) => void;
  group: "month" | "quarter";
  onGroupChange: (g: "month" | "quarter") => void;
  method: "accrual" | "cash";
  onMethodChange: (m: "accrual" | "cash") => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [hoveredMonth, setHoveredMonth] = useState<number | null>(null);

  const today = useToday();
  const fiscalStart = useFiscalStart();
  // Profit and Loss has no All Time: an unknown period is this year.
  const range =
    resolvePeriod(period, today, fiscalStart) ?? resolvePeriod("thisYear", today, fiscalStart)!;
  const plQuery = useProfitLossRange(range, currency, method, group);
  const loading = plQuery.isLoading;
  const plData = plQuery.data ?? EMPTY_PL;

  // Y-axis scale computed from the data (nice round number above the largest bar)
  const maxAbs = useMemo(() => {
    const peak = Math.max(
      0,
      ...plData.months.map((m) => Math.max(m.income, m.expenses, Math.abs(m.net))),
    );
    return niceCeil(Math.max(peak, 1));
  }, [plData.months]);

  const halfScale = maxAbs / 2;
  const formatScale = (v: number) => (v === 0 ? "0" : compactNumber(v, defaultLocale()));

  // SVG coordinate system
  const svgW = 580;
  const svgH = 260;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const zeroY = padT + plotH / 2;

  const valToY = (v: number) => {
    const clamped = Math.max(-maxAbs, Math.min(maxAbs, v));
    return zeroY - (clamped / maxAbs) * (plotH / 2);
  };

  const barCount = Math.max(1, plData.months.length);
  const colW = plotW / barCount;
  // Every bar is labelled up to a year of them; past that, every few.
  const labelEvery = Math.ceil(barCount / 12);

  // Draw the Net Profit line up to the last bar with activity, or the bar today is in.
  const lastActiveMonthIdx = useMemo(() => {
    let last = -1;
    plData.months.forEach((m, idx) => {
      if (m.income > 0 || m.expenses > 0) last = idx;
    });
    const todayIdx = plData.months.findIndex((m) => today >= m.start && today <= m.end);
    const current =
      todayIdx >= 0 ? todayIdx : plData.months.length && today > range.end ? barCount - 1 : -1;
    return Math.max(last, current);
  }, [plData.months, today, range.end, barCount]);

  const linePoints = plData.months.slice(0, lastActiveMonthIdx + 1).map((m, idx) => {
    const cx = padL + idx * colW + colW / 2;
    const cy = valToY(m.net);
    return { cx, cy, m, idx };
  });

  const polylineStr = linePoints.map((p) => `${p.cx},${p.cy}`).join(" ");

  return (
    <section aria-label="Profit and Loss">
      {/* Header Row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
            position: "relative",
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" }}>
            Profit and Loss
          </h2>

          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            style={{
              border: 0,
              background: "transparent",
              color: "var(--text-muted)",
              fontSize: 13,
              fontWeight: 500,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "4px 6px",
              borderRadius: 4,
            }}
          >
            <span>
              {periodText(period, today, fiscalStart)} ({currency})
              {group === "quarter" ? " · By Quarter" : ""}
              {method === "cash" ? " · Cash-Based" : ""}
            </span>
            <ChevronDown size={14} />
          </button>

          {pickerOpen && (
            <div
              className="card"
              style={{
                position: "absolute",
                top: "calc(100% + 6px)",
                left: 90,
                zIndex: 40,
                padding: 14,
                minWidth: 290,
                boxShadow: "var(--shadow-pop)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <PeriodField
                id="pl-period"
                value={period}
                onChange={onPeriodChange}
                yearOptions={yearOptions}
                today={today}
                fiscal={fiscalStart}
              />
              <div className="field">
                <label htmlFor="pl-group">Group By</label>
                <select
                  id="pl-group"
                  className="select"
                  value={group}
                  onChange={(e) => onGroupChange(e.target.value as "month" | "quarter")}
                >
                  <option value="month">Month</option>
                  <option value="quarter">Quarter</option>
                </select>
              </div>
              <div className="field">
                <label>Accounting Method</label>
                <select
                  className="select"
                  value={method}
                  onChange={(e) => onMethodChange(e.target.value as "accrual" | "cash")}
                >
                  <option value="accrual">Accrual (Billed)</option>
                  <option value="cash">Cash (Collected)</option>
                </select>
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currency}
                  onChange={(e) => onCurrencyChange(e.target.value as CurrencyCode)}
                >
                  {currencyOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => setPickerOpen(false)}
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </div>

        <Link
          to="/reports/$reportId"
          params={{ reportId: "profit-loss" }}
          search={reportSearch(range, currency, method)}
          style={{
            color: "var(--accent)",
            fontSize: 13,
            fontWeight: 500,
          }}
        >
          View Profit and Loss Report
        </Link>
      </div>

      {/* Card Body: Left 70% SVG Combo Chart + Right 30% Total Profit & Breakdown */}
      <div className="card" style={{ padding: "22px 24px" }}>
        {loading ? (
          <Loading />
        ) : (
          <div className="dash-split dash-split--pl">
            {/* Left (70%): Rich SVG Combo Chart */}
            <div style={{ position: "relative" }}>
              <svg
                viewBox={`0 0 ${svgW} ${svgH}`}
                style={{ width: "100%", height: "auto", display: "block", overflow: "visible" }}
                role="img"
                aria-label={`Profit and Loss chart ${periodText(period, today, fiscalStart)} in ${currency}`}
              >
                {/* Horizontal Gridlines & Y-Axis Labels */}
                {[
                  { val: maxAbs, label: formatScale(maxAbs) },
                  { val: halfScale, label: formatScale(halfScale) },
                  { val: 0, label: "0" },
                  { val: -halfScale, label: formatScale(-halfScale) },
                  { val: -maxAbs, label: formatScale(-maxAbs) },
                ].map((g) => {
                  const y = valToY(g.val);
                  return (
                    <g key={g.label}>
                      <line
                        x1={padL}
                        y1={y}
                        x2={svgW - padR}
                        y2={y}
                        stroke={g.val === 0 ? "var(--border-strong)" : "var(--border-subtle)"}
                        strokeWidth={g.val === 0 ? 1.3 : 1}
                      />
                      <text
                        x={padL - 10}
                        y={y + 4}
                        textAnchor="end"
                        fontSize="11"
                        fill="var(--text-muted)"
                      >
                        {g.label}
                      </text>
                    </g>
                  );
                })}

                {/* A column per month or quarter: Green Income Bars & Red/Coral Expense Bars */}
                {plData.months.map((m, idx) => {
                  const cx = padL + idx * colW + colW / 2;
                  const barW = Math.min(26, colW * 0.62);
                  const incY = valToY(m.income);
                  const incH = Math.max(0, zeroY - incY);
                  const expY = valToY(-m.expenses);
                  const expH = Math.max(0, expY - zeroY);

                  return (
                    <g
                      key={m.start}
                      onMouseEnter={() => setHoveredMonth(idx)}
                      onMouseLeave={() => setHoveredMonth(null)}
                      style={{ cursor: "pointer" }}
                    >
                      {/* Hover highlight column */}
                      <rect
                        x={padL + idx * colW}
                        y={padT}
                        width={colW}
                        height={plotH}
                        fill={hoveredMonth === idx ? "rgba(0, 117, 221, 0.05)" : "transparent"}
                      />

                      {/* Green Income Bar */}
                      {m.income > 0 && (
                        <rect
                          x={cx - barW / 2}
                          y={incY}
                          width={barW}
                          height={Math.max(2, incH)}
                          fill="var(--green-soft)"
                          stroke="#99cc66"
                          strokeWidth="1"
                          rx="1"
                        />
                      )}

                      {/* Red/Coral Expense Bar (below 0 line) */}
                      {m.expenses > 0 && (
                        <rect
                          x={cx - barW / 2}
                          y={zeroY}
                          width={barW}
                          height={Math.max(2, expH)}
                          fill="var(--red-soft)"
                          stroke="#df868c"
                          strokeWidth="1"
                          rx="1"
                        />
                      )}

                      {/* Month Label */}
                      {idx % labelEvery === 0 ? (
                        <text
                          x={cx}
                          y={svgH - 8}
                          textAnchor="middle"
                          fontSize={barCount > 6 && group === "quarter" ? "9" : "11"}
                          fill="var(--text-muted)"
                        >
                          {m.label}
                        </text>
                      ) : null}
                    </g>
                  );
                })}

                {/* Blue Net Profit Line */}
                {linePoints.length > 1 && (
                  <polyline fill="none" stroke="#2563eb" strokeWidth="2.5" points={polylineStr} />
                )}

                {/* Circular Data Points on Net Profit Line */}
                {linePoints.map((p) => (
                  <circle
                    key={p.m.start}
                    cx={p.cx}
                    cy={p.cy}
                    r={hoveredMonth === p.idx ? 6.5 : 5}
                    fill="var(--surface)"
                    stroke="#2563eb"
                    strokeWidth="2.5"
                    onMouseEnter={() => setHoveredMonth(p.idx)}
                    onMouseLeave={() => setHoveredMonth(null)}
                    style={{ cursor: "pointer" }}
                  />
                ))}
              </svg>

              {/* Interactive Tooltip on Hover */}
              {hoveredMonth !== null && plData.months[hoveredMonth] && (
                <div
                  style={{
                    position: "absolute",
                    top: 10,
                    right: 16,
                    background: "var(--ui-navy)",
                    color: "#fff",
                    padding: "8px 12px",
                    borderRadius: 6,
                    fontSize: 12,
                    boxShadow: "var(--shadow-pop)",
                    pointerEvents: "none",
                  }}
                >
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>
                    {rangeText(plData.months[hoveredMonth], " – ")}
                  </div>
                  <div style={{ color: "#bbf7d0" }}>
                    Income: {money(plData.months[hoveredMonth].income, currency)}
                  </div>
                  <div style={{ color: "#fecdd3" }}>
                    Expenses: {money(plData.months[hoveredMonth].expenses, currency)}
                  </div>
                  <div
                    style={{
                      fontWeight: 700,
                      marginTop: 2,
                      borderTop: "1px solid rgba(255,255,255,0.2)",
                      paddingTop: 2,
                    }}
                  >
                    Net Profit: {money(plData.months[hoveredMonth].net, currency)}
                  </div>
                </div>
              )}
            </div>

            {/* Right (30%): Headline Total Profit + Income / Less Expenses Breakdown */}
            <div
              style={{
                borderLeft: "1px solid var(--border)",
                paddingLeft: 22,
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              <div style={{ textAlign: "right" }}>
                {/* Total Profit opens the report for this range, as in FreshBooks. */}
                <Link
                  to="/reports/$reportId"
                  params={{ reportId: "profit-loss" }}
                  search={reportSearch(range, currency, method)}
                  style={{
                    display: "block",
                    fontSize: 24,
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    textDecoration: "none",
                  }}
                >
                  {moneyWhole(plData.netProfit, currency)}
                </Link>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                  Total Profit ({method === "cash" ? "Cash" : "Accrual"})
                </div>
              </div>

              {/* Income Green Bar */}
              <div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 13,
                    marginBottom: 5,
                  }}
                >
                  <span style={{ color: "var(--text-muted)", fontWeight: 500 }}>Income</span>
                  <strong style={{ color: "var(--ui-navy)" }}>
                    {money(plData.totalIncome, currency)}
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
                      width: `${plData.totalIncome > 0 ? 100 : 0}%`,
                      height: "100%",
                      background: "var(--green)",
                    }}
                  />
                </div>
              </div>

              {/* Less Expenses Red Bar */}
              <div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 13,
                    marginBottom: 5,
                  }}
                >
                  <span style={{ color: "var(--text-muted)", fontWeight: 500 }}>Less Expenses</span>
                  <strong style={{ color: "var(--ui-navy)" }}>
                    {money(plData.totalExpenses, currency)}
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
                      width: `${
                        plData.totalIncome > 0
                          ? Math.min(100, (plData.totalExpenses / plData.totalIncome) * 100)
                          : plData.totalExpenses > 0
                            ? 100
                            : 0
                      }%`,
                      height: "100%",
                      background: "var(--red)",
                    }}
                  />
                </div>
              </div>

              <div
                style={{ paddingTop: 6, borderTop: "1px solid var(--border)", textAlign: "right" }}
              >
                <Link
                  to="/reports/$reportId"
                  params={{ reportId: "profit-loss" }}
                  search={reportSearch(range, currency, "cash")}
                  style={{ fontSize: 12.5, color: "var(--accent)", fontWeight: 600 }}
                >
                  View Cash-Based Profit and Loss →
                </Link>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Callout Banner (cash-flow toggle) */}
      <div
        style={{
          marginTop: 10,
          fontSize: 12.5,
          color: "var(--text-muted)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <div>
          Want to check your cash flow?{" "}
          <button
            type="button"
            onClick={() => onMethodChange(method === "accrual" ? "cash" : "accrual")}
            style={{
              border: 0,
              background: "transparent",
              color: "var(--accent)",
              textDecoration: "underline",
              cursor: "pointer",
              padding: 0,
              fontWeight: 600,
              fontSize: 12.5,
            }}
          >
            Switch this graph to see {method === "accrual" ? "cash-based" : "accrual-based"} Profit
            and Loss.
          </button>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
   4. Revenue Streams Card
   ============================================================================ */

function RevenueStreamsCard({
  currency,
  currencyOptions,
  onCurrencyChange,
  period,
  yearOptions,
  onPeriodChange,
  method,
}: {
  currency: CurrencyCode;
  currencyOptions: string[];
  onCurrencyChange: (c: CurrencyCode) => void;
  period: string;
  yearOptions: string[];
  onPeriodChange: (p: string) => void;
  method: "accrual" | "cash";
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const today = useToday();
  const fiscalStart = useFiscalStart();
  // Its own Date Range and Currency, as FreshBooks' Revenue by Client widget (#565).
  const range = resolvePeriod(period, today, fiscalStart);
  const streamsQuery = useRevenueStreams(range, currency, method);
  const streams = streamsQuery.data ?? { list: [], total: 0 };

  return (
    <section aria-label="Revenue Streams">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, position: "relative" }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" }}>
            Revenue Streams
          </h2>
          <PickerButton onClick={() => setPickerOpen((v) => !v)}>
            {periodText(period, today, fiscalStart)} ({currency})
          </PickerButton>
          {pickerOpen && (
            <PickerPanel onDone={() => setPickerOpen(false)}>
              <PeriodField
                id="revenue-period"
                value={period}
                onChange={onPeriodChange}
                yearOptions={yearOptions}
                allowAllTime
                today={today}
                fiscal={fiscalStart}
              />
              <CurrencyField
                id="revenue-currency"
                value={currency}
                options={currencyOptions}
                onChange={onCurrencyChange}
              />
            </PickerPanel>
          )}
        </div>
        <Link
          to="/reports/$reportId"
          params={{ reportId: "revenue-by-client" }}
          search={reportSearch(range, currency, method)}
          style={{ color: "var(--accent)", fontSize: 13, fontWeight: 500 }}
        >
          View Revenue by Client Report
        </Link>
      </div>

      <div className="card" style={{ padding: "18px 24px" }}>
        {streamsQuery.isLoading ? (
          <Loading />
        ) : streamsQuery.error ? (
          <LoadError what="revenue streams" onRetry={() => void streamsQuery.refetch()} />
        ) : streams.list.length === 0 ? (
          <div
            style={{
              padding: "18px 0",
              textAlign: "center",
              color: "var(--text-muted)",
              fontSize: 13.5,
            }}
          >
            No billed revenue in {currency} {periodText(period, today, fiscalStart)}.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {streams.list.map((s, idx) => (
              <div key={s.name}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 13.5,
                    marginBottom: 4,
                  }}
                >
                  <span style={{ fontWeight: 600, color: "var(--ui-navy)" }}>{s.name}</span>
                  <span style={{ color: "var(--text-muted)" }}>
                    <strong style={{ color: "var(--ui-navy)" }}>{money(s.amount, currency)}</strong>{" "}
                    ({s.pct.toFixed(1)}%)
                  </span>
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
                      // A client below zero has a negative share: a short red bar (#660).
                      width: `${Math.min(100, Math.max(3, Math.abs(s.pct)))}%`,
                      height: "100%",
                      background:
                        s.amount < 0 ? "#f87171" : SPENDING_COLORS[idx % SPENDING_COLORS.length],
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/** The muted "for … (CAD) ⌄" button that opens a widget's options. */
function PickerButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        border: 0,
        background: "transparent",
        color: "var(--text-muted)",
        fontSize: 13,
        fontWeight: 500,
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "4px 6px",
        borderRadius: 4,
        textAlign: "left",
      }}
    >
      <span>{children}</span>
      <ChevronDown size={14} />
    </button>
  );
}

/** A widget's options popover, closed with Done. */
function PickerPanel({ onDone, children }: { onDone: () => void; children: ReactNode }) {
  return (
    <div
      className="card"
      style={{
        position: "absolute",
        top: "calc(100% + 6px)",
        left: 0,
        zIndex: 40,
        padding: 14,
        minWidth: 300,
        boxShadow: "var(--shadow-pop)",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {children}
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button type="button" className="btn primary sm" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

function CurrencyField({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string;
  options: string[];
  onChange: (c: string) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>Currency</label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    </div>
  );
}

/* ============================================================================
   5. Spending Card (SVG Donut Chart + Category List)
   ============================================================================ */

function SpendingCard({
  spending,
  loading,
  loadError,
  onRetry,
  currency,
  currencyOptions,
  onCurrencyChange,
  period,
  yearOptions,
  onPeriodChange,
}: {
  spending: DashboardWidgets["spending"] | null;
  loading: boolean;
  loadError?: unknown;
  onRetry?: () => void;
  currency: CurrencyCode;
  currencyOptions: string[];
  onCurrencyChange: (c: CurrencyCode) => void;
  period: string;
  yearOptions: string[];
  onPeriodChange: (p: string) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const fiscalStart = useFiscalStart();
  const today = useToday();
  const periodDates = resolvePeriod(period, today, fiscalStart);

  const breakdown = useMemo(() => {
    const totalMinor = toMinor(spending?.total ?? 0);
    const list = (spending?.categories ?? [])
      .map((c) => ({
        name: c.name,
        amount: c.amount,
        pct: totalMinor > 0 ? (toMinor(c.amount) / totalMinor) * 100 : 0,
        color: "",
      }))
      .sort((a, b) => b.amount - a.amount);
    // The top six, then "Other" for the rest, so the slices add up to the total (#352).
    const topCategories = topWithOther(list, spending?.total ?? 0, 6).map((item, idx) => ({
      ...item,
      color: item.other ? "#94a3b8" : SPENDING_COLORS[idx % SPENDING_COLORS.length],
    }));
    return { total: spending?.total ?? 0, categories: topCategories };
  }, [spending]);

  // SVG Donut segments
  const radius = 58;
  const circumference = 2 * Math.PI * radius;
  let cumulativePct = 0;

  return (
    <section aria-label="Spending">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, position: "relative" }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" }}>
            Spending
          </h2>
          <PickerButton onClick={() => setPickerOpen((v) => !v)}>
            {periodText(period, today, fiscalStart)} ({currency})
          </PickerButton>

          {pickerOpen && (
            <PickerPanel onDone={() => setPickerOpen(false)}>
              <PeriodField
                id="spending-period"
                value={period}
                onChange={onPeriodChange}
                yearOptions={yearOptions}
                allowAllTime
                today={today}
                fiscal={fiscalStart}
              />
              <CurrencyField
                id="spending-currency"
                value={currency}
                options={currencyOptions}
                onChange={onCurrencyChange}
              />
            </PickerPanel>
          )}
        </div>

        <Link
          to="/reports/$reportId"
          params={{ reportId: "expense-report" }}
          search={reportSearch(periodDates, currency)}
          style={{ color: "var(--accent)", fontSize: 13, fontWeight: 500 }}
        >
          View Expense Report
        </Link>
      </div>

      <div className="card" style={{ padding: "22px 24px" }}>
        {loading ? (
          <Loading />
        ) : loadError ? (
          <LoadError what="spending" onRetry={onRetry} />
        ) : breakdown.categories.length === 0 ? (
          <div
            style={{
              padding: "36px 20px",
              textAlign: "center",
              color: "var(--text-muted)",
              fontSize: 13.5,
            }}
          >
            <div>No {currency} expenses in this period.</div>
            {/* Said here too: with only bills on file, Profit and Loss shows spending this doesn't (#660). */}
            <div style={{ fontSize: 12, marginTop: 4 }}>
              Spending shows logged expenses. Bills aren&apos;t included.
            </div>
            <div style={{ marginTop: 10, display: "inline-flex", gap: 8 }}>
              {period !== "all" && (
                <button type="button" className="btn sm" onClick={() => onPeriodChange("all")}>
                  Show All Time
                </button>
              )}
              <Link to="/expenses/new" className="btn sm primary">
                <Plus size={14} /> Add an Expense
              </Link>
            </div>
          </div>
        ) : (
          <div className="dash-split dash-split--spending">
            {/* SVG Donut Chart */}
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
              <svg
                width="156"
                height="156"
                viewBox="0 0 156 156"
                aria-label="Spending by category donut chart"
              >
                <circle
                  cx="78"
                  cy="78"
                  r={radius}
                  fill="none"
                  stroke="var(--border-subtle)"
                  strokeWidth="22"
                />
                {breakdown.categories.map((cat) => {
                  const dash = (cat.pct / 100) * circumference;
                  const offset = -((cumulativePct / 100) * circumference);
                  cumulativePct += cat.pct;
                  return (
                    <circle
                      key={cat.name}
                      cx="78"
                      cy="78"
                      r={radius}
                      fill="none"
                      stroke={cat.color}
                      strokeWidth="22"
                      strokeDasharray={`${dash} ${circumference - dash}`}
                      strokeDashoffset={offset}
                      transform="rotate(-90 78 78)"
                    >
                      <title>{`${cat.name}: ${money(cat.amount, currency)} (${cat.pct.toFixed(1)}%)`}</title>
                    </circle>
                  );
                })}
                <text
                  x="78"
                  y="74"
                  textAnchor="middle"
                  fontSize="14"
                  fontWeight="700"
                  fill="var(--ui-navy)"
                >
                  {moneyCompact(breakdown.total, currency)}
                </text>
                <text x="78" y="92" textAnchor="middle" fontSize="11" fill="var(--text-muted)">
                  Total Spent
                </text>
              </svg>
            </div>

            {/* Color-Coded Category List */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  marginBottom: 12,
                  paddingBottom: 8,
                  borderBottom: "1px solid var(--border)",
                }}
              >
                <div>
                  <span style={{ fontSize: 13, color: "var(--text-muted)", fontWeight: 600 }}>
                    Top Expense Categories ({currency})
                  </span>
                  <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 2 }}>
                    {/* FreshBooks' Spending is "all logged expenses": bills aren't in it, though
                        Profit and Loss counts them; the Expense Report shows amounts with tax (#660). */}
                    Logged expenses, excluding sales tax you claim back. Bills aren&apos;t included.
                  </div>
                </div>
                <strong style={{ fontSize: 16, color: "var(--ui-navy)" }}>
                  {money(breakdown.total, currency)}
                </strong>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {breakdown.categories.map((cat) => (
                  <div
                    key={cat.name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 13.5,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                      <span
                        style={{
                          width: 11,
                          height: 11,
                          borderRadius: 3,
                          background: cat.color,
                          display: "inline-block",
                          flexShrink: 0,
                        }}
                      />
                      {cat.other ? (
                        <span style={{ color: "var(--text)" }}>{cat.name}</span>
                      ) : (
                        // The category's expenses (its sub-categories' too, archived ones
                        // included, as Spending counts them) for the widget's period and currency (#566, #636).
                        <Link
                          to="/expenses"
                          search={{
                            category: cat.name,
                            archived: "include",
                            // Spending is per currency: list only the widget's currency (#636).
                            currency,
                            ...(periodDates
                              ? { from: periodDates.start, to: periodDates.end }
                              : {}),
                          }}
                          style={{ color: "var(--accent)" }}
                        >
                          {cat.name}
                        </Link>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {cat.pct.toFixed(1)}%
                      </span>
                      <strong style={{ color: "var(--ui-navy)", minWidth: 90, textAlign: "right" }}>
                        {money(cat.amount, currency)}
                      </strong>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/* ============================================================================
   6. Unbilled Time Card (Unbilled Hours & Billable Amount)
   ============================================================================ */

type UnbilledTimeSummary = {
  totalSeconds: number;
  billableAmount: number;
  unratedSeconds: number;
  entriesCount: number;
  /** Amounts per currency (the client's): an invoice is in one currency, so they're never added (#352). */
  byCurrency?: Array<{ currency: string; amount: number; seconds: number }>;
  /** Each client's unbilled time, in its currency, with its projects' hours (#565). */
  byClient?: UnbilledClient[];
};

type UnbilledClient = {
  clientSourceId: string;
  clientName: string;
  currency: string;
  seconds: number;
  amount: number;
  unratedSeconds: number;
  entries: number;
  projects: Array<{ projectSourceId: string; title: string; seconds: number }>;
};

/** Clients listed before "Show all". */
const UNBILLED_CLIENTS_SHOWN = 6;

function UnbilledTimeCard({
  currency,
  period,
  yearOptions,
  onPeriodChange,
}: {
  currency: string;
  period: string;
  yearOptions: string[];
  onPeriodChange: (p: string) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  // FreshBooks: "Order By: Unbilled Amount or Unbilled Time".
  const [orderBy, setOrderBy] = useState<"amount" | "time">("amount");
  const [showAll, setShowAll] = useState(false);
  const today = useToday();
  const fiscalStart = useFiscalStart();
  const range = resolvePeriod(period, today, fiscalStart);
  // Valued on the server with the shared rate rule (src/shared/time-rates.ts: the project's billing
  // method, then fallbacks), exactly as generate_invoice bills it.
  const unbilledQuery = useQuery({
    queryKey: ["dashboard", "unbilled-time", range?.start ?? "", range?.end ?? ""],
    queryFn: () =>
      apiGet<{ unbilledTime: UnbilledTimeSummary }>(
        `/api/dashboard/unbilled-time${range ? `?start=${range.start}&end=${range.end}` : ""}`,
      ).then((r) => r.unbilledTime),
    placeholderData: (previous) => previous,
  });
  const unbilledStats = {
    seconds: unbilledQuery.data?.totalSeconds ?? 0,
    unratedSeconds: unbilledQuery.data?.unratedSeconds ?? 0,
    entriesCount: unbilledQuery.data?.entriesCount ?? 0,
    billableAmount: unbilledQuery.data?.billableAmount ?? 0,
  };
  // The base currency's amount first, then one line per other currency the time bills in.
  const otherCurrencies = (unbilledQuery.data?.byCurrency ?? []).filter(
    (c) => c.currency !== currency.toUpperCase() && (c.amount !== 0 || c.seconds > 0),
  );
  const clientsList = useMemo(() => {
    const list = [...(unbilledQuery.data?.byClient ?? [])];
    return orderBy === "time"
      ? list.sort((a, b) => b.seconds - a.seconds || b.amount - a.amount)
      : list.sort((a, b) => b.amount - a.amount || b.seconds - a.seconds);
  }, [unbilledQuery.data?.byClient, orderBy]);
  const shownClients = showAll ? clientsList : clientsList.slice(0, UNBILLED_CLIENTS_SHOWN);
  const canGenerate = useCanRequest()("POST", "/api/resources/invoices");
  const loading = unbilledQuery.isLoading;

  return (
    <section aria-label="Unbilled Time">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "4px 12px",
            flexWrap: "wrap",
            minWidth: 0,
            position: "relative",
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--ui-navy)" }}>
            Unbilled Time
          </h2>
          <PickerButton onClick={() => setPickerOpen((v) => !v)}>
            {periodText(period, today, fiscalStart)}
          </PickerButton>
          {pickerOpen && (
            <PickerPanel onDone={() => setPickerOpen(false)}>
              <PeriodField
                id="unbilled-period"
                value={period}
                onChange={onPeriodChange}
                yearOptions={yearOptions}
                allowAllTime
                today={today}
                fiscal={fiscalStart}
              />
            </PickerPanel>
          )}
        </div>
      </div>

      <div className="card" style={{ padding: "22px 24px" }}>
        {loading ? (
          <Loading />
        ) : unbilledQuery.error && !unbilledQuery.data ? (
          <LoadError what="unbilled time" onRetry={() => void unbilledQuery.refetch()} />
        ) : (
          <>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 20,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 28, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 600 }}>
                    Unbilled Hours
                  </div>
                  <div
                    style={{
                      fontSize: 26,
                      fontWeight: 700,
                      color: "var(--ui-navy)",
                      marginTop: 2,
                    }}
                  >
                    {formatDuration(unbilledStats.seconds)}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                    {unbilledStats.entriesCount} unbilled billable time entries
                  </div>
                </div>

                <div
                  style={{
                    borderLeft: "1px solid var(--border)",
                    paddingLeft: 24,
                  }}
                >
                  <div style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 600 }}>
                    Unbilled Billable Amount
                  </div>
                  <div
                    style={{ fontSize: 26, fontWeight: 700, color: "var(--accent)", marginTop: 2 }}
                  >
                    {money(unbilledStats.billableAmount, currency)}
                  </div>
                  {otherCurrencies.map((c) => (
                    <div
                      key={c.currency}
                      style={{
                        fontSize: 15,
                        fontWeight: 700,
                        color: "var(--accent)",
                        marginTop: 2,
                      }}
                    >
                      {money(c.amount, c.currency)}{" "}
                      <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>
                        {c.currency}
                      </span>
                    </div>
                  ))}
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                    {unbilledStats.unratedSeconds > 0
                      ? `${formatDuration(unbilledStats.unratedSeconds)} has no hourly rate set`
                      : "Ready to convert to invoice"}
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <Link to="/time-tracking" className="btn">
                  <Clock size={15} /> Log Time
                </Link>
                {canGenerate ? (
                  <Link to="/time-tracking" search={{ generate: 1 }} className="btn primary">
                    <Plus size={15} /> Generate Invoice
                  </Link>
                ) : null}
              </div>
            </div>

            {clientsList.length > 0 ? (
              <div style={{ marginTop: 18, borderTop: "1px solid var(--border)", paddingTop: 12 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 6,
                    fontSize: 12.5,
                    color: "var(--text-muted)",
                  }}
                >
                  <strong>By Client</strong>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    Order By
                    <select
                      aria-label="Order unbilled clients by"
                      value={orderBy}
                      onChange={(e) => setOrderBy(e.target.value as "amount" | "time")}
                      style={{
                        border: 0,
                        background: "transparent",
                        color: "var(--ui-navy)",
                        fontWeight: 600,
                        fontSize: 12.5,
                        cursor: "pointer",
                      }}
                    >
                      <option value="amount">Unbilled Amount</option>
                      <option value="time">Unbilled Time</option>
                    </select>
                  </label>
                </div>
                <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                  {shownClients.map((c) => (
                    <li
                      key={`${c.clientSourceId}:${c.currency}`}
                      // Hover: the client's hours by project, as FreshBooks shows them.
                      title={c.projects
                        .map((p) => `${p.title || "No project"}: ${formatDuration(p.seconds)}`)
                        .join("\n")}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 12,
                        padding: "6px 0",
                        borderTop: "1px dashed var(--border-subtle)",
                        fontSize: 13.5,
                      }}
                    >
                      {c.clientSourceId && canGenerate ? (
                        // The Generate Invoice modal, this client picked.
                        <div>
                          <Link
                            to="/time-tracking"
                            search={{ generate: 1, clientId: c.clientSourceId }}
                            style={{ color: "var(--accent)", fontWeight: 600 }}
                          >
                            {c.clientName || "Client"}
                          </Link>
                        </div>
                      ) : (
                        <span style={{ fontWeight: 600, color: "var(--ui-navy)" }}>
                          {c.clientSourceId ? c.clientName || "Client" : "No client"}
                        </span>
                      )}
                      <span style={{ display: "inline-flex", gap: 16, alignItems: "baseline" }}>
                        <span style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                          {formatDuration(c.seconds)}
                        </span>
                        <strong
                          style={{ color: "var(--ui-navy)", minWidth: 90, textAlign: "right" }}
                        >
                          {money(c.amount, c.currency)}
                        </strong>
                      </span>
                    </li>
                  ))}
                </ul>
                {clientsList.length > UNBILLED_CLIENTS_SHOWN ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    style={{ marginTop: 6 }}
                    onClick={() => setShowAll((v) => !v)}
                  >
                    {showAll ? "Show fewer" : `Show all ${clientsList.length} clients`}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

/* ============================================================================
   Computation Helpers
   ============================================================================ */

/** The Outstanding Invoices widget's totals: the shared receivables rule (archived unpaid invoices count). */
function outstandingStats(summary: DashboardWidgets["outstanding"] | null) {
  return {
    total: summary?.total ?? 0,
    overdue: summary?.overdue ?? 0,
    notYetOverdue: summary?.notYetOverdue ?? 0,
    buckets: AGING_BUCKET_DEFS.map((b) => ({
      key: b.key,
      label: b.label,
      color: b.color,
      amount: summary?.aging[b.key] ?? 0,
    })),
  };
}
