import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useEstimateWording } from "../lib/estimate-wording";
import { LinkedAgreements } from "../components/linked-agreements";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  Archive,
  ChevronLeft,
  Clock,
  DollarSign,
  Download,
  Edit2,
  Eye,
  Feather,
  FileSpreadsheet,
  KeyRound,
  FileText,
  Mail,
  MapPin,
  Phone,
  PieChart,
  Plus,
  Printer,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  apiGet,
  apiSend,
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useExpenses,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, ExpenseRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import { Dropdown, Loading, PageHeader, StatusBadge } from "../components/ui";
import {
  AmountStatusCell,
  FolderSubTabs,
  ListTable as DataTable,
  OnboardingBanner,
  PaperDocumentSheet,
  RecentCardsSection,
  RecentClientCard,
  SegmentedPillSwitch,
  SendEmailModal,
  StackedCell,
} from "../components/kit";
import type { ListColumn, ListServerQuery, PaperDocumentData } from "../components/kit";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import {
  endSentence,
  statementLabelsFor,
  statementRowDescription,
  statementRowLabel,
} from "../../shared/client-statement";
import type { ClientStatement } from "../../shared/client-statement";
import { documentTranslator } from "../../shared/document-i18n";
import {
  currencyMinor,
  formatCurrencyMinor,
  moneyDecimals,
  toThousandths,
} from "../../shared/money";
import { invoiceBadgeLabel } from "./invoices";
import { clientCsvRowToBody, unknownClientCsvHeaders } from "../lib/client-csv";
import { fetchClientsNamed } from "../lib/client-picker";
import { clientCsvRow } from "../lib/client-csv";
import { ClientCreditBar, ClientCreditsPanel } from "./client-credits";
import { SavedCardBar } from "./saved-card";
import { MergeClientsModal, PortalTeamPanel, useCanMergeClients } from "./client-merge";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { emailGreetingName, errorMessage } from "../lib/api";
import {
  defaultCurrency,
  defaultCurrency as defaultCurrencyFn,
  defaultLocale,
  formatDate,
  formatDateShort,
  formatDuration,
  fullName,
  money,
  moneyCompact,
} from "../lib/format";
import { useToday } from "../lib/business";
import {
  currencyOptions,
  memberDisplayName,
  safeExternalUrl,
  useBaseCurrency,
  useCurrentUser,
  useUserNameMap,
} from "./ops/shared";
import {
  computeClientBalances,
  invoiceCountsAsReceivable,
  invoiceIsDraft,
  invoiceIsOverdue,
  invoiceIsPaid,
  invoiceOutstandingThousandths,
  sumThousandths,
  thousandthsToAmount,
} from "./ops/clients";
import type { ClientBalances } from "./ops/clients";
import { balancesFromJson } from "../../shared/client-list";
import type { ClientBalancesJson, SentEmailListRow } from "../../shared/client-list";
import { expenseBilledAmount, isUnbilledBillableExpense } from "../../shared/project-expenses";
import type { ProjectExpenseRow } from "../../shared/project-expenses";
import { DecimalInput } from "../components/decimal-input";
import { DialogBox, ModalBackdrop } from "../components/form-bits";
import { DatePicker } from "../components/date-input";

type CurrencyCode = string;

/** The Clients list's own filters (the Advanced Search and the cards' currency). */
type ClientListParams = {
  company?: string;
  contact?: string;
  email?: string;
  currency?: string;
  balanceStatus?: string;
  kpiCurrency: string;
};

/** A client row as GET /api/clients/list sends it: with its balances (src/shared/client-list.ts). */
type ListedClient = ClientRow & { balances?: ClientBalancesJson };

/** What GET /api/clients/list answers (src/server/ops/domain-list-pages-clients.ts). */
type ClientsPageData = {
  rows: ListedClient[];
  total: number;
  invoiceCounts: Record<string, number>;
  /** Null for members without Invoices: they don't see clients' balances (#681). */
  kpis: { currency: string; overdue: number; outstanding: number; draft: number } | null;
  balanceCurrencies: string[];
  clientCurrencies: string[];
  recent: ListedClient[];
};

const DEFAULT_QUERY: ListServerQuery = {
  search: "",
  sortKey: null,
  sortDir: -1,
  page: 1,
  pageSize: 30,
  filters: {},
  view: "active",
};

function clientsListUrl(
  params: Partial<ClientListParams> & { tab?: "emails" },
  table: ListServerQuery | null,
  opts: { all?: boolean; full?: boolean } = {},
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
  if (table?.view && table.view !== "active") qs.set("view", table.view);
  if (table?.search) qs.set("q", table.search);
  if (table?.sortKey) {
    qs.set("sort", table.sortKey);
    qs.set("dir", table.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) {
    qs.set("all", "1");
    if (opts.full) qs.set("full", "1");
  } else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `/api/clients/list?${qs.toString()}`;
}

/** The client row without its listed balances (what Export Clients writes). */
function withoutBalances(c: ListedClient): ClientRow {
  const { balances: _balances, ...row } = c;
  return row;
}

/** One page of the Clients list, its cards and recent clients, from the server. */
function useClientsPage(params: ClientListParams, table: ListServerQuery | null) {
  return useQuery({
    // Under ["resources", "clients"], so every client change refreshes it.
    queryKey: ["resources", "clients", "page", params, table],
    enabled: table !== null,
    queryFn: () =>
      apiGet<{ data: ClientsPageData }>(clientsListUrl(params, table)).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

/** One page of the Sent Emails tab (the first page until the tab is opened, for its count). */
function useClientEmailsPage(table: ListServerQuery | null, enabled = true) {
  return useQuery({
    enabled,
    queryKey: ["resources", "sentEmails", "clients-page", table],
    queryFn: () =>
      apiGet<{ data: { rows: Array<SentEmailListRow & { body: string }>; total: number } }>(
        clientsListUrl({ tab: "emails" }, table ?? DEFAULT_QUERY),
      ).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

/** Server uses FreshBooks vis_state (0 active, 1 deleted, 2 archived); the table uses 1 archived, 2 deleted. */
function tableVisibility(c: ClientRow): number {
  const v = Number(c.visibilityState ?? 0);
  if (v === 2) return 1;
  if (v === 1) return 2;
  return 0;
}

/** Format a per-currency cents map, e.g. "$1,200.00 + €40.00". */
function formatCurrencyThousandths(
  m: Map<string, number> | undefined,
  fallbackCurrency: string,
): string {
  const entries = Array.from(m?.entries() ?? []).filter(([, c]) => c !== 0);
  if (entries.length === 0) return money(0, fallbackCurrency);
  return entries
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([cur, thousandths]) => money(thousandthsToAmount(thousandths), cur))
    .join(" + ");
}

function clientDisplayName(c: ClientRow): string {
  const org = (c.organization ?? "").trim();
  const person = fullName(c.firstName, c.lastName);
  return org || person || c.email || c.sourceId;
}

function clientContactDisplay(c: ClientRow): string {
  const person = fullName(c.firstName, c.lastName);
  const org = (c.organization ?? "").trim();
  if (person) return person;
  if (org) return org;
  return c.email ?? "";
}

function clientCurrency(c: ClientRow): string {
  const raw = (c.rawJson ?? {}) as Raw;
  return (c.currencyCode || (raw.currency_code as string) || defaultCurrency()).toUpperCase();
}

function clientNote(c: ClientRow): string {
  const raw = (c.rawJson ?? {}) as Raw;
  return String((c as unknown as { note?: string }).note ?? raw.note ?? "").trim();
}

function moneyWhole(value: number, currency?: string): string {
  try {
    return new Intl.NumberFormat(defaultLocale(), {
      style: "currency",
      currency: currency || defaultCurrency(),
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `${Math.round(value).toLocaleString(defaultLocale() || undefined)} ${currency ?? ""}`.trim();
  }
}

/* ============================================================================
   1. CLIENTS LIST PAGE (/clients)
   ============================================================================ */

type SentEmailItem = {
  id: string;
  clientSourceId: string | null;
  clientName: string;
  toEmail: string;
  subject: string;
  type: "Invoice" | "Estimate" | "Reminder" | "Statement";
  sentDate: string;
  status: "Sent" | "Viewed";
  body: string;
  documentId?: string;
  previewUrl?: string | null;
  attachmentFilename?: string | null;
};

export function ClientsPage() {
  const w = useEstimateWording();
  const navigate = useNavigate();
  const toast = useToast();
  const baseCurrency = useBaseCurrency();

  const createClient = useCreateResource("clients");
  const updateClient = useUpdateResource("clients");
  const deleteClient = useDeleteResource("clients");
  // Employees see the clients they work with, read-only.
  const canAddClient = useCanRequest()("POST", "/api/resources/clients");
  // Balances come from invoices and credit notes: members without Invoices don't see them (#681).
  const seesBalances = useCanRequest()("GET", "/api/resources/invoices");
  const seesSentEmails = useCanRequest()("GET", "/api/emails");
  const canMerge = useCanMergeClients();
  const [mergePair, setMergePair] = useState<[string, string] | null>(null);

  const [tab, setTab] = useState<"clients" | "emails">("clients");
  const [kpiCurrencyChoice, setKpiCurrency] = useState<CurrencyCode>("");
  const kpiCurrency = kpiCurrencyChoice || baseCurrency;

  // Independent Advanced Search Filter States
  const [advCompany, setAdvCompany] = useState("");
  const [advContact, setAdvContact] = useState("");
  const [advEmail, setAdvEmail] = useState("");
  const [advCurrency, setAdvCurrency] = useState("");
  const [advBalanceStatus, setAdvBalanceStatus] = useState("");

  // Applied Advanced Search Filter States
  const [appliedAdv, setAppliedAdv] = useState<{
    company: string;
    contact: string;
    email: string;
    currency: string;
    balanceStatus: string;
  }>({
    company: "",
    contact: "",
    email: "",
    currency: "",
    balanceStatus: "",
  });

  // Modals
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [statementClient, setStatementClient] = useState<ClientRow | null>(null);
  const [previewEmail, setPreviewEmail] = useState<SentEmailItem | null>(null);

  // Every client only for what needs them all (duplicates on import, the merge picker).

  // The list is filtered, sorted, paged and totalled on the server (src/server/ops/
  // domain-list-pages-clients.ts, rules in src/shared/client-list.ts): never every client, invoice
  // and credit note of large books.
  const [tableQuery, setTableQuery] = useState<ListServerQuery | null>(null);
  const [emailQuery, setEmailQuery] = useState<ListServerQuery | null>(null);
  const listParams: ClientListParams = { ...appliedAdv, kpiCurrency };
  const clientsPage = useClientsPage(listParams, tableQuery);
  const pageData = clientsPage.data;
  const emailsPage = useClientEmailsPage(emailQuery, seesSentEmails);
  // Active invoices per client seen so far (the delete warning).
  const invoiceCounts = useRef(new Map<string, number>());
  useEffect(() => {
    for (const [id, n] of Object.entries(pageData?.invoiceCounts ?? {}))
      invoiceCounts.current.set(id, n);
  }, [pageData?.invoiceCounts]);

  const bal = (c: ClientRow): ClientBalances | undefined =>
    (c as ListedClient).balances ? balancesFromJson((c as ListedClient).balances) : undefined;
  const hasAny = (m: Map<string, number> | undefined) => sumThousandths(m) > 0;

  const kpiCurrencies = useMemo(() => {
    const present = pageData?.balanceCurrencies ?? [];
    return currencyOptions(baseCurrency, ...present).filter(
      (c) => c === baseCurrency || present.includes(c),
    );
  }, [pageData?.balanceCurrencies, baseCurrency]);

  // Currency-scoped KPI totals (never mixing currencies)
  const kpiTotals = pageData?.kpis ?? { overdue: 0, outstanding: 0, draft: 0 };

  // Recently active clients
  const recentClients = pageData?.recent ?? [];

  /** Every client matching the list (select all), or every active client whole (export). */
  const allMatching = async (opts: { full?: boolean } = {}) => {
    const res = await apiGet<{
      data: { rows: ListedClient[]; invoiceCounts: Record<string, number> };
    }>(
      clientsListUrl(
        opts.full ? { kpiCurrency } : listParams,
        opts.full ? { ...(tableQuery ?? DEFAULT_QUERY), search: "", view: "active" } : tableQuery,
        { all: true, full: opts.full },
      ),
    );
    for (const [id, n] of Object.entries(res.data.invoiceCounts)) invoiceCounts.current.set(id, n);
    return res.data.rows;
  };

  // Sent Emails: only emails that were actually recorded as sent, a page at a time.
  const sentEmails = useMemo<SentEmailItem[]>(
    () =>
      (emailsPage.data?.rows ?? []).map((e) => ({
        ...e,
        previewUrl: safeExternalUrl(e.previewUrl),
      })),
    [emailsPage.data],
  );

  const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const handleArchiveRow = async (c: ClientRow) => {
    try {
      await updateClient.mutateAsync({ sourceId: c.sourceId, body: { visibilityState: 2 } });
      toast(`Archived ${clientDisplayName(c)}`, "success");
    } catch (err) {
      toast(`Could not archive ${clientDisplayName(c)}: ${errMsg(err)}`, "error");
    }
  };

  const handleRestoreRow = async (c: ClientRow) => {
    if (tableVisibility(c) === 0) return;
    try {
      await updateClient.mutateAsync({ sourceId: c.sourceId, body: { visibilityState: 0 } });
      toast(`Restored ${clientDisplayName(c)}`, "success");
    } catch (err) {
      toast(`Could not restore ${clientDisplayName(c)}: ${errMsg(err)}`, "error");
    }
  };

  const invoiceCountFor = (c: ClientRow) => invoiceCounts.current.get(c.sourceId) ?? 0;

  const deleteClients = async (rows: ClientRow[]) => {
    if (rows.length === 0) return;
    const withInvoices = rows.filter((c) => invoiceCountFor(c) > 0);
    const label = rows.length === 1 ? clientDisplayName(rows[0]) : `${rows.length} clients`;
    const warning =
      withInvoices.length > 0
        ? `\n\n${withInvoices.length === 1 && rows.length === 1 ? "This client has" : `${withInvoices.length} of these clients have`} invoices. The invoices are kept, but the client will be hidden. Consider archiving instead.`
        : "";
    if (
      !window.confirm(
        `Delete ${label}?${warning}\n\nTheir recurring templates and retainers stop issuing invoices until the client is restored.`,
      )
    )
      return;
    let failed = 0;
    for (const c of rows) {
      try {
        await deleteClient.mutateAsync(c.sourceId);
      } catch {
        failed++;
      }
    }
    if (failed) toast(`${failed} of ${rows.length} clients could not be deleted`, "error");
    else toast(`Deleted ${label}`, "success");
  };

  const columns: ListColumn<ClientRow>[] = [
    {
      key: "name",
      header: "Client Name",
      subHeader: "Primary Contact",
      sortable: true,
      sortValue: (c) => clientDisplayName(c).toLowerCase(),
      render: (c) => (
        <StackedCell primary={clientDisplayName(c)} secondary={clientContactDisplay(c)} />
      ),
    },
    {
      key: "note",
      header: "Internal Note",
      sortable: true,
      sortValue: (c) => clientNote(c).toLowerCase(),
      render: (c) => {
        const note = clientNote(c);
        return note ? (
          <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{note}</span>
        ) : null;
      },
    },
    ...(seesBalances
      ? ([
          {
            key: "credit",
            header: "Credit",
            num: true,
            sortable: true,
            sortValue: (c) => sumThousandths(bal(c)?.credit),
            render: (c) => {
              const credit = bal(c)?.credit;
              if (!hasAny(credit)) return null;
              return (
                <span style={{ fontWeight: 500, color: "var(--ui-navy)" }}>
                  {formatCurrencyThousandths(credit, clientCurrency(c))}
                </span>
              );
            },
          },
          {
            key: "outstanding",
            header: "Total Outstanding",
            num: true,
            sortable: true,
            sortValue: (c) => sumThousandths(bal(c)?.outstanding),
            render: (c) => {
              const out = bal(c)?.outstanding;
              return (
                <span
                  style={{
                    fontWeight: hasAny(out) ? 600 : 400,
                    color: "var(--ui-navy)",
                  }}
                >
                  {formatCurrencyThousandths(out, clientCurrency(c))}
                </span>
              );
            },
          },
        ] as ListColumn<ClientRow>[])
      : []),
  ];

  const emailColumns: ListColumn<SentEmailItem>[] = [
    {
      key: "to",
      header: "To / Client",
      sortable: true,
      sortValue: (e) => e.clientName.toLowerCase(),
      render: (e) => <StackedCell primary={e.clientName} secondary={e.toEmail} />,
    },
    {
      key: "subject",
      header: "Subject",
      sortable: true,
      sortValue: (e) => e.subject.toLowerCase(),
      render: (e) => <span style={{ fontWeight: 500, color: "var(--ui-navy)" }}>{e.subject}</span>,
    },
    {
      key: "type",
      header: "Type",
      sortable: true,
      sortValue: (e) => e.type,
      render: (e) => (
        <span className="badge blue" style={{ minWidth: 72 }}>
          {e.type}
        </span>
      ),
    },
    {
      key: "date",
      header: "Sent Date",
      sortable: true,
      sortValue: (e) => e.sentDate,
      render: (e) => formatDateShort(e.sentDate),
    },
    {
      key: "status",
      header: "Status",
      num: true,
      sortable: true,
      sortValue: (e) => e.status,
      render: (e) => (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <StatusBadge status={e.status} />
          {e.previewUrl && (
            <a
              href={e.previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(ev) => ev.stopPropagation()}
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                color: "var(--accent)",
                textDecoration: "none",
                background: "var(--accent-soft)",
                padding: "2px 8px",
                borderRadius: 999,
              }}
              title="Open the delivered message preview"
            >
              Preview ↗
            </a>
          )}
        </div>
      ),
    },
  ];

  const activeAdvCount = Object.values(appliedAdv).filter(Boolean).length;

  return (
    <>
      <PageHeader
        title="Clients"
        actions={
          <>
            <Dropdown label="More Actions">
              {canAddClient && (
                <button type="button" onClick={() => setImportModalOpen(true)}>
                  <Upload size={16} /> Import Clients
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  let activeClients: ListedClient[];
                  try {
                    activeClients = await allMatching({ full: true });
                  } catch (err) {
                    toast(`Could not export clients: ${errMsg(err)}`, "error");
                    return;
                  }
                  exportCsv(
                    "clients",
                    // Every client field (Import Clients reads them all back), then the balances.
                    activeClients.map((c) => ({
                      ...clientCsvRow(withoutBalances(c) as unknown as Record<string, unknown>),
                      Currency: clientCurrency(c),
                      ...(seesBalances
                        ? {
                            Credit: thousandthsToAmount(
                              sumThousandths(bal(c)?.credit, clientCurrency(c)),
                            ),
                            Outstanding: thousandthsToAmount(
                              sumThousandths(bal(c)?.outstanding, clientCurrency(c)),
                            ),
                          }
                        : {}),
                    })),
                  );
                  toast("Exported clients to CSV", "success");
                }}
              >
                <Download size={16} /> Export Clients
              </button>
            </Dropdown>
            {canAddClient && (
              <Link to="/clients/new" className="btn primary">
                New Client
              </Link>
            )}
          </>
        }
      />

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="clients-page-v2"
        headline="Make Billing a Breeze with Client Info at Your Fingertips"
        columns={[
          ...(canAddClient
            ? [
                {
                  illustration: "client-magic" as const,
                  title: w("Send Invoices and Estimates"),
                  description:
                    "It All Starts with Clients — Get yourself up and running with organized clients.",
                  ctaLabel: "New Client",
                  onCtaClick: () => navigate({ to: "/clients/new" }),
                },
              ]
            : []),
          ...(seesBalances
            ? [
                {
                  illustration: "client-revenue" as const,
                  title: "Track Client Advances and Credits",
                  description:
                    "Outstanding Client Revenue — Know exactly where your client stands with any outstanding invoices.",
                  ctaLabel: "Show Outstanding",
                  onCtaClick: () => {
                    setAppliedAdv((prev) => ({ ...prev, balanceStatus: "outstanding" }));
                  },
                },
              ]
            : []),
          ...(canAddClient
            ? [
                {
                  illustration: "client-import" as const,
                  title: "Import Your Clients",
                  description:
                    "Have Lots of Clients? Automatically import your clients from a .csv file.",
                  ctaLabel: "Import now",
                  onCtaClick: () => setImportModalOpen(true),
                },
              ]
            : []),
        ]}
      />

      {tab === "clients" && (
        <>
          {/* 3-Column Clickable KPI Strip with Working Currency Selector */}
          {pageData?.kpis === null || !seesBalances ? null : (
            <div style={{ marginBottom: 22 }}>
              <div className="summary-links" style={{ paddingBottom: 10 }}>
                <button
                  type="button"
                  className="sl link"
                  style={{ border: 0, background: "transparent" }}
                  onClick={() =>
                    setAppliedAdv((prev) => ({
                      ...prev,
                      currency: kpiCurrency,
                      balanceStatus: prev.balanceStatus === "overdue" ? "" : "overdue",
                    }))
                  }
                  title={`Filter overdue clients in ${kpiCurrency} (${money(kpiTotals.overdue, kpiCurrency)})`}
                >
                  <span className="amt">
                    {moneyWhole(kpiTotals.overdue, kpiCurrency)}
                    <span className="cur-sub">{kpiCurrency}</span>
                  </span>
                  <span className="cap">overdue</span>
                </button>

                <button
                  type="button"
                  className="sl link"
                  style={{ border: 0, background: "transparent" }}
                  onClick={() =>
                    setAppliedAdv((prev) => ({
                      ...prev,
                      currency: kpiCurrency,
                      balanceStatus: prev.balanceStatus === "outstanding" ? "" : "outstanding",
                    }))
                  }
                  title={`Filter total outstanding clients in ${kpiCurrency} (${money(kpiTotals.outstanding, kpiCurrency)})`}
                >
                  <span className="amt">
                    {moneyWhole(kpiTotals.outstanding, kpiCurrency)}
                    <span className="cur-sub">{kpiCurrency}</span>
                  </span>
                  <span className="cap">total outstanding</span>
                </button>

                <button
                  type="button"
                  className="sl link"
                  style={{ border: 0, background: "transparent" }}
                  onClick={() =>
                    setAppliedAdv((prev) => ({
                      ...prev,
                      currency: kpiCurrency,
                      balanceStatus: prev.balanceStatus === "draft" ? "" : "draft",
                    }))
                  }
                  title={`Filter draft balances in ${kpiCurrency}`}
                >
                  <span className="amt">
                    {moneyWhole(kpiTotals.draft, kpiCurrency)}
                    <span className="cur-sub">{kpiCurrency}</span>
                  </span>
                  <span className="cap">in draft</span>
                </button>
              </div>

              {/* Currency Selector Pill ("in USD ▾") */}
              <div
                style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 6 }}
              >
                <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Totals shown</span>
                <select
                  aria-label="KPI Totals Currency"
                  value={kpiCurrency}
                  onChange={(e) => setKpiCurrency(e.target.value as CurrencyCode)}
                  style={{
                    border: "1px solid var(--border-strong)",
                    borderRadius: 6,
                    background: "var(--surface)",
                    color: "var(--accent)",
                    fontWeight: 700,
                    fontSize: 12.5,
                    padding: "3px 8px",
                    cursor: "pointer",
                  }}
                >
                  {kpiCurrencies.map((cur) => (
                    <option key={cur} value={cur}>
                      in {cur}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {/* 4 Recently Active Portrait Cards */}
          {recentClients.length > 0 && (
            <RecentCardsSection title="Recently Active" storageKey="clients" allowHide>
              {recentClients.map((c, idx) => {
                const raw = (c.rawJson ?? {}) as Raw;
                const person = fullName(c.firstName, c.lastName);
                const org = (c.organization ?? "").trim();
                const topTitle = person || org || c.email || c.sourceId;
                const subOrg = person && org ? org : undefined;
                return (
                  <RecentClientCard
                    key={c.sourceId}
                    index={idx}
                    organization={topTitle}
                    contactName={subOrg}
                    email={c.email}
                    phone={c.phone}
                    country={(raw.p_country as string) || undefined}
                    onClick={() =>
                      navigate({
                        to: "/clients/$clientId",
                        params: (p) => ({ ...p, clientId: c.sourceId }),
                      })
                    }
                  />
                );
              })}
            </RecentCardsSection>
          )}
        </>
      )}

      {/* FolderSubTabs: Clients | Sent Emails */}
      <FolderSubTabs
        tabs={[
          { value: "clients", label: "Clients" },
          // Sent Emails need the module of the emailed documents (Invoices or Estimates).
          ...(seesSentEmails
            ? [
                {
                  value: "emails" as const,
                  label: "Sent Emails",
                  count: emailsPage.data?.total ?? 0,
                },
              ]
            : []),
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === "emails" && seesSentEmails ? (
        <DataTable<SentEmailItem>
          title="Sent Emails"
          rows={sentEmails}
          columns={emailColumns}
          rowKey={(e) => e.id}
          loading={emailsPage.isLoading}
          server={{ total: emailsPage.data?.total ?? 0, onQueryChange: setEmailQuery }}
          searchPlaceholder="Search sent emails..."
          selectable={false}
          showArchivedToggle={false}
          onRowClick={(e) => setPreviewEmail(e)}
          moreRowActions={[
            {
              label: "Preview Email",
              icon: <Eye size={14} />,
              onClick: (e) => setPreviewEmail(e),
            },
          ]}
          emptyMessage="No sent emails found."
        />
      ) : (
        <>
          {/* Active Advanced Search Filter Pills */}
          {activeAdvCount > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                marginBottom: 10,
              }}
            >
              <span style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 600 }}>
                Active Filters:
              </span>
              {Object.entries(appliedAdv).map(([k, v]) => {
                if (!v) return null;
                return (
                  <span
                    key={k}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "var(--accent-soft)",
                      color: "var(--accent)",
                      border: "1px solid var(--accent-border)",
                      borderRadius: 999,
                      padding: "3px 10px",
                      fontSize: 12.5,
                      fontWeight: 600,
                    }}
                  >
                    {k}: {v}
                    <button
                      type="button"
                      style={{
                        border: 0,
                        background: "transparent",
                        cursor: "pointer",
                        padding: 0,
                        color: "inherit",
                        display: "grid",
                      }}
                      onClick={() => {
                        setAppliedAdv((prev) => ({ ...prev, [k]: "" }));
                        if (k === "company") setAdvCompany("");
                        if (k === "contact") setAdvContact("");
                        if (k === "email") setAdvEmail("");
                        if (k === "currency") setAdvCurrency("");
                        if (k === "balanceStatus") setAdvBalanceStatus("");
                      }}
                    >
                      <X size={13} />
                    </button>
                  </span>
                );
              })}
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  setAdvCompany("");
                  setAdvContact("");
                  setAdvEmail("");
                  setAdvCurrency("");
                  setAdvBalanceStatus("");
                  setAppliedAdv({
                    company: "",
                    contact: "",
                    email: "",
                    currency: "",
                    balanceStatus: "",
                  });
                }}
              >
                Clear All
              </button>
            </div>
          )}

          <DataTable<ClientRow>
            title="All Clients"
            rows={pageData?.rows ?? []}
            columns={columns}
            rowKey={(c) => c.sourceId}
            loading={clientsPage.isLoading}
            loadError={clientsPage.data ? undefined : clientsPage.error}
            onRetry={() => void clientsPage.refetch()}
            server={{
              total: pageData?.total ?? 0,
              onQueryChange: setTableQuery,
              selectAll: () => allMatching(),
              filters: appliedAdv,
            }}
            onQuickAdd={canAddClient ? () => navigate({ to: "/clients/new" }) : undefined}
            quickAddTitle="New Client"
            searchPlaceholder="Search"
            resourceLabel="Clients"
            getVisibilityState={tableVisibility}
            onRowClick={(c) =>
              navigate({
                to: "/clients/$clientId",
                params: (p) => ({ ...p, clientId: c.sourceId }),
              })
            }
            onEditRow={(c) =>
              navigate({
                to: "/clients/$clientId/edit",
                params: (p) => ({ ...p, clientId: c.sourceId }),
              })
            }
            onArchiveRow={handleArchiveRow}
            onBulkArchive={(rows) => {
              void (async () => {
                for (const c of rows) await handleArchiveRow(c);
              })();
            }}
            onDeleteRow={(c) => void deleteClients([c])}
            onBulkDelete={(rows) => void deleteClients(rows)}
            moreRowActions={[
              // A deleted client only offers Restore, as in FreshBooks (#691).
              {
                label: "Invoice",
                icon: <FileText size={14} />,
                isVisible: (c) => tableVisibility(c) !== 2,
                onClick: (c) =>
                  navigate({
                    to: "/invoices/new",
                    search: { clientId: c.sourceId },
                  }),
              },
              {
                label: "Generate Statement",
                icon: <FileSpreadsheet size={14} />,
                isVisible: (c) => tableVisibility(c) !== 2,
                onClick: (c) => setStatementClient(c),
              },
              {
                label: "Restore",
                icon: <RotateCcw size={14} />,
                isVisible: (c) => tableVisibility(c) !== 0,
                onClick: (c) => void handleRestoreRow(c),
              },
            ]}
            bulkActions={[
              // Its own bulk actions replace the table's default bar, so Archive and Delete are
              // listed here too (#342), each offered only where it does something.
              {
                label: "Archive",
                icon: <Archive size={13} />,
                isVisible: (rows) => rows.some((c) => tableVisibility(c) === 0),
                onClick: async (rows, clear) => {
                  for (const c of rows.filter((r) => tableVisibility(r) === 0))
                    await handleArchiveRow(c);
                  clear();
                },
              },
              {
                label: "Restore",
                icon: <RotateCcw size={13} />,
                isVisible: (rows) => rows.some((c) => tableVisibility(c) !== 0),
                onClick: async (rows, clear) => {
                  const toRestore = rows.filter((c) => tableVisibility(c) !== 0);
                  if (toRestore.length === 0) {
                    toast("Only archived or deleted clients can be restored");
                  }
                  for (const c of toRestore) await handleRestoreRow(c);
                  clear();
                },
              },
              {
                label: "Generate Statement",
                icon: <FileSpreadsheet size={13} />,
                onClick: (rows, clear) => {
                  if (rows[0]) setStatementClient(rows[0]);
                  clear();
                },
              },
              ...(canMerge
                ? [
                    {
                      label: "Merge",
                      icon: <Users size={13} />,
                      onClick: (rows: ClientRow[], clear: () => void) => {
                        if (rows.length !== 2) {
                          toast("Select the two clients to merge");
                          return;
                        }
                        setMergePair([rows[0].sourceId, rows[1].sourceId]);
                        clear();
                      },
                    },
                  ]
                : []),
              {
                label: "Delete",
                icon: <Trash2 size={13} />,
                danger: true,
                isVisible: (rows) => rows.every((c) => tableVisibility(c) !== 2),
                onClick: async (rows, clear) => {
                  await deleteClients(rows);
                  clear();
                },
              },
            ]}
            advancedSearchContent={
              <div>
                <div className="adv-grid">
                  <div className="field">
                    <label htmlFor="client-adv-company-name">Company name</label>
                    <input
                      id="client-adv-company-name"
                      className="input"
                      placeholder="e.g. Acme Inc."
                      value={advCompany}
                      onChange={(e) => setAdvCompany(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="client-adv-contact-name">Contact name</label>
                    <input
                      id="client-adv-contact-name"
                      className="input"
                      placeholder="e.g. Jane Doe"
                      value={advContact}
                      onChange={(e) => setAdvContact(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="client-adv-contact-email">Contact email</label>
                    <input
                      id="client-adv-contact-email"
                      className="input"
                      placeholder="e.g. ap@example.com"
                      value={advEmail}
                      onChange={(e) => setAdvEmail(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="client-adv-currency">Currency</label>
                    <select
                      id="client-adv-currency"
                      className="select"
                      value={advCurrency}
                      onChange={(e) => setAdvCurrency(e.target.value)}
                    >
                      <option value="">All Currencies</option>
                      {currencyOptions(baseCurrency, ...(pageData?.clientCurrencies ?? [])).map(
                        (c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ),
                      )}
                    </select>
                  </div>
                  {seesBalances ? (
                    <div className="field">
                      <label htmlFor="client-adv-balance-status">Balance Status</label>
                      <select
                        id="client-adv-balance-status"
                        className="select"
                        value={advBalanceStatus}
                        onChange={(e) => setAdvBalanceStatus(e.target.value)}
                      >
                        <option value="">All Balances</option>
                        <option value="overdue">Overdue</option>
                        <option value="outstanding">Total Outstanding</option>
                        <option value="draft">In Draft</option>
                        <option value="credit">Has Available Credit</option>
                        <option value="zero">Zero Balance</option>
                      </select>
                    </div>
                  ) : null}
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: 8,
                    marginTop: 14,
                  }}
                >
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setAdvCompany("");
                      setAdvContact("");
                      setAdvEmail("");
                      setAdvCurrency("");
                      setAdvBalanceStatus("");
                      setAppliedAdv({
                        company: "",
                        contact: "",
                        email: "",
                        currency: "",
                        balanceStatus: "",
                      });
                    }}
                  >
                    Reset all
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    onClick={() => {
                      setAppliedAdv({
                        company: advCompany.trim(),
                        contact: advContact.trim(),
                        email: advEmail.trim(),
                        currency: advCurrency,
                        balanceStatus: advBalanceStatus,
                      });
                    }}
                  >
                    Apply
                  </button>
                </div>
              </div>
            }
          />
        </>
      )}

      {/* Import Clients CSV Modal */}
      {importModalOpen && (
        <ImportClientsModal
          onClose={() => setImportModalOpen(false)}
          onImportClient={async (payload) => {
            await createClient.mutateAsync(payload);
          }}
        />
      )}

      {mergePair && (
        <MergeClientsModal
          keepId={mergePair[0]}
          duplicateId={mergePair[1]}
          onClose={() => setMergePair(null)}
          onMerged={(kept) => {
            setMergePair(null);
            navigate({ to: "/clients/$clientId", params: { clientId: kept } });
          }}
        />
      )}

      {/* Client Statement Modal */}
      {statementClient && (
        <ClientStatementModal client={statementClient} onClose={() => setStatementClient(null)} />
      )}

      {/* Sent Email Preview Modal */}
      {previewEmail && (
        <ModalBackdrop className="modal-overlay" onClose={() => setPreviewEmail(null)}>
          <DialogBox onClose={() => setPreviewEmail(null)} style={{ width: 580 }}>
            <div className="modal-head">
              <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                <Mail size={18} style={{ color: "var(--accent)" }} />
                <h3>Email Preview</h3>
              </div>
              <button
                type="button"
                className="icon-x"
                onClick={() => setPreviewEmail(null)}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <div
                style={{
                  background: "var(--surface-subtle)",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: "12px 16px",
                  fontSize: 13,
                  display: "grid",
                  gridTemplateColumns: "90px 1fr",
                  rowGap: 6,
                }}
              >
                <strong style={{ color: "var(--text-muted)" }}>Client:</strong>
                <span>{previewEmail.clientName}</span>
                <strong style={{ color: "var(--text-muted)" }}>To:</strong>
                <span>{previewEmail.toEmail}</span>
                <strong style={{ color: "var(--text-muted)" }}>Subject:</strong>
                <span style={{ fontWeight: 600 }}>{previewEmail.subject}</span>
                <strong style={{ color: "var(--text-muted)" }}>Sent Date:</strong>
                <span>{formatDate(previewEmail.sentDate)}</span>
                <strong style={{ color: "var(--text-muted)" }}>Status:</strong>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <StatusBadge status={previewEmail.status} />
                  {previewEmail.attachmentFilename && (
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      📎 {previewEmail.attachmentFilename}
                    </span>
                  )}
                </span>
              </div>

              <div
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: 18,
                  background: "var(--surface)",
                  whiteSpace: "pre-line",
                  fontSize: 13.5,
                  lineHeight: 1.6,
                  color: "var(--text)",
                }}
              >
                {previewEmail.body || <span className="muted">No message body was recorded.</span>}
              </div>
            </div>
            <div className="modal-foot">
              {previewEmail.previewUrl && (
                <a
                  href={previewEmail.previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                  style={{
                    color: "var(--accent)",
                    borderColor: "var(--accent-border)",
                    background: "var(--info-bg)",
                    fontWeight: 700,
                    textDecoration: "none",
                  }}
                >
                  Open preview ↗
                </a>
              )}
              {previewEmail.clientSourceId && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const cid = previewEmail.clientSourceId!;
                    setPreviewEmail(null);
                    navigate({
                      to: "/clients/$clientId",
                      params: (p) => ({ ...p, clientId: cid }),
                    });
                  }}
                >
                  View Client
                </button>
              )}
              <button type="button" className="btn primary" onClick={() => setPreviewEmail(null)}>
                Done
              </button>
            </div>
          </DialogBox>
        </ModalBackdrop>
      )}
    </>
  );
}

/* ============================================================================
   2. CLIENT DETAIL PAGE (/clients/$clientId)
   ============================================================================ */

/** A recurring template row (recurring_profiles columns the client's tab shows). */
type TemplateRow = GenericRow & {
  description?: string | null;
  nextDate?: string | null;
  autoBill?: boolean | null;
};

type DetailFolderTab =
  | "invoices"
  | "recurring"
  | "contacts"
  | "retainer"
  | "credits"
  | "checkout"
  | "estimates"
  | "expenses"
  | "projects"
  | "time"
  | "agreements";

export function ClientDetailPage() {
  const w = useEstimateWording();
  const { clientId } = useParams({ from: "/clients/$clientId" });
  const navigate = useNavigate();
  const toast = useToast();
  const can = useCanRequest();
  // Employees see the clients they work with, read-only: no edits to the client or its contacts.
  const canEditContacts = can("PUT", "/api/resources/clientContacts/x");
  // Agreements sit with the Estimates module (#361).
  const canSeeAgreements = can("GET", "/api/agreements");
  // Outstanding Revenue comes from invoices: members without Invoices don't see it (#681, #728).
  const canSeeRevenue = can("GET", "/api/resources/invoices");
  const [invitingToPortal, setInvitingToPortal] = useState(false);
  const canMerge = useCanMergeClients();
  const [mergeOpen, setMergeOpen] = useState(false);

  const { data, isLoading } = useResource<ClientRow>("clients", clientId);
  // Only this client's records, never every record of large books (#488).
  const forClient = { clientSourceId: clientId };
  // Archived invoices too: an archived unpaid invoice is still owed (src/shared/receivables.ts).
  const invoicesQuery = useResourceList<InvoiceRow>("invoices", undefined, {
    list: { clientSourceId: forClient.clientSourceId, includeArchived: true },
  });
  const estimatesQuery = useResourceList<EstimateRow>("estimates", undefined, {
    list: { clientSourceId: forClient.clientSourceId },
  });
  const expensesQuery = useExpenses(forClient);
  const projectsQuery = useResourceList<GenericRow>("projects", undefined, { list: forClient });
  const timeEntriesQuery = useResourceList<GenericRow>("timeEntries", undefined, {
    list: { clientSourceId: forClient.clientSourceId },
  });
  const contactsQuery = useResourceList<GenericRow>("clientContacts", undefined, {
    list: forClient,
  });
  const creditsQuery = useResourceList<GenericRow>("creditNotes", undefined, {
    list: { clientSourceId: forClient.clientSourceId },
  });
  // Archived templates still bill (as in FreshBooks), so they're listed with the rest.
  const recurringQuery = useResourceList<GenericRow>("recurringProfiles", undefined, {
    list: { clientSourceId: forClient.clientSourceId, includeArchived: true },
  });
  const retainersQuery = useResourceList<GenericRow>("retainers");
  const checkoutLinksQuery = useResourceList<GenericRow>("checkoutLinks");

  const updateClient = useUpdateResource("clients");
  const deleteClient = useDeleteResource("clients");
  const createContact = useCreateResource("clientContacts");
  const updateContact = useUpdateResource("clientContacts");
  const deleteContact = useDeleteResource("clientContacts");
  const createCredit = useCreateResource("creditNotes");
  const createRetainer = useCreateResource("retainers");

  const [topMode, setTopMode] = useState<"overview" | "relationship">("overview");
  const [subTab, setSubTab] = useState<DetailFolderTab>("invoices");
  // Only the tabs of modules the member can see (#758): an employee without Invoices sees no
  // Invoices, Recurring, Retainer, Credits or Checkout Links tabs.
  const detailTabs = (
    [
      { value: "invoices", label: "Invoices", show: canSeeRevenue },
      { value: "recurring", label: "Recurring Templates", show: canSeeRevenue },
      { value: "contacts", label: "Contacts", show: true },
      { value: "retainer", label: "Retainer", show: canSeeRevenue },
      { value: "credits", label: "Credits", show: canSeeRevenue },
      { value: "checkout", label: "Checkout Links", show: canSeeRevenue },
      { value: "estimates", label: w("Estimates"), show: can("GET", "/api/resources/estimates") },
      { value: "expenses", label: "Expenses", show: can("GET", "/api/resources/expenses") },
      { value: "projects", label: "Projects", show: can("GET", "/api/resources/projects") },
      { value: "time", label: "Time Tracking", show: can("GET", "/api/resources/timeEntries") },
      { value: "agreements", label: "Agreements", show: canSeeAgreements },
    ] as Array<{ value: DetailFolderTab; label: string; show: boolean }>
  )
    .filter((t) => t.show)
    .map(({ value, label }) => ({ value, label }));
  const shownSubTab = detailTabs.some((t) => t.value === subTab)
    ? subTab
    : (detailTabs[0]?.value ?? "contacts");
  const [revenueCurrency, setRevenueCurrency] = useState<string>("");

  // Modals
  const [statementOpen, setStatementOpen] = useState(false);
  const [addContactOpen, setAddContactOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<ContactFields & { id: string }>();
  const [newCreditOpen, setNewCreditOpen] = useState(false);
  const [newRetainerOpen, setNewRetainerOpen] = useState(false);

  const client = data?.data;
  const raw = ((client?.rawJson ?? data?.raw ?? {}) as Raw) || {};
  // The client a merged duplicate went to, and every client only while Merge is open.
  const mergedIntoQuery = useResource<ClientRow>(
    "clients",
    typeof raw.merged_into === "string" && raw.merged_into ? raw.merged_into : undefined,
  );

  // Relationship form state
  const [relNote, setRelNote] = useState<string | null>(null);
  const [relVatName, setRelVatName] = useState<string | null>(null);
  const [relVatNumber, setRelVatNumber] = useState<string | null>(null);
  const [relStreet, setRelStreet] = useState<string | null>(null);
  const [relCity, setRelCity] = useState<string | null>(null);
  const [relProvince, setRelProvince] = useState<string | null>(null);
  const [relPostal, setRelPostal] = useState<string | null>(null);
  const [relCountry, setRelCountry] = useState<string | null>(null);
  const [relShipStreet, setRelShipStreet] = useState<string | null>(null);
  const [relShipCity, setRelShipCity] = useState<string | null>(null);
  const [relShipProvince, setRelShipProvince] = useState<string | null>(null);
  const [relShipPostal, setRelShipPostal] = useState<string | null>(null);
  const [relShipCountry, setRelShipCountry] = useState<string | null>(null);
  const today = useToday();
  const currentUser = useCurrentUser();
  const userNames = useUserNameMap();

  if (isLoading) return <Loading />;
  if (!client) return <PageHeader title="Client not found" />;

  const effectiveClientId = client.sourceId || clientId;
  const name = clientDisplayName(client);
  // A duplicate removed by Merge Clients (src/server/ops/client-merge.ts records where it went).
  const mergedIntoId =
    typeof raw.merged_into === "string" && raw.merged_into ? raw.merged_into : null;
  const mergedInto = mergedIntoId ? mergedIntoQuery.data?.data : undefined;
  const defaultCur = clientCurrency(client);
  const activeCurrency = revenueCurrency || defaultCur;

  const clientInvoices = (invoicesQuery.data ?? []).filter(
    (i) =>
      i.clientSourceId === effectiveClientId &&
      (i.visibilityState ?? 0) === 0 &&
      (i.status ?? "") !== "deleted",
  );
  // Issued (not draft, not deleted) invoices, archived included: what the client was billed and owes.
  const clientIssuedInvoices = (invoicesQuery.data ?? []).filter(
    (i) => i.clientSourceId === effectiveClientId && invoiceCountsAsReceivable(i),
  );
  const clientEstimates = (estimatesQuery.data ?? []).filter(
    (e) => e.clientSourceId === effectiveClientId,
  );
  const clientExpenses = (expensesQuery.data ?? []).filter(
    (e) => (e.client_source_id || (e.rawJson?.clientid as string)) === effectiveClientId,
  );
  const clientProjects = (projectsQuery.data ?? []).filter(
    (p) =>
      p.clientSourceId === effectiveClientId ||
      String(p.rawJson?.client_id ?? "") === effectiveClientId,
  );
  const clientTimeEntries = (timeEntriesQuery.data ?? []).filter(
    (t) =>
      t.clientSourceId === effectiveClientId ||
      String(t.rawJson?.client_id ?? "") === effectiveClientId,
  );
  const clientRecurring = (recurringQuery.data ?? []).filter(
    (r) => r.clientSourceId === effectiveClientId,
  );
  const clientRetainers = (retainersQuery.data ?? []).filter(
    (r) => r.clientSourceId === effectiveClientId,
  );

  // Contacts for this client (primary contact + contacts in raw.contacts + /api/resources/clientContacts)
  const contactsList = (() => {
    const rows: Array<{
      id: string;
      firstName: string;
      lastName: string;
      email: string;
      phone: string;
      isPrimary: boolean;
    }> = [];

    if (client.firstName || client.lastName || client.email) {
      rows.push({
        id: "primary-contact",
        firstName: client.firstName || name,
        lastName: client.lastName || "",
        email: client.email || "",
        phone: client.phone || (raw.bus_phone as string) || "",
        isPrimary: true,
      });
    }

    for (const c of contactsQuery.data ?? []) {
      if (c.clientSourceId !== effectiveClientId) continue;
      // Read the stored columns (rawJson only keeps the imported shape). The primary contact is the
      // client's own name and email, already listed above.
      const row = c as unknown as Raw;
      const cr = (c.rawJson ?? {}) as Raw;
      if (row.isPrimary) continue;
      rows.push({
        id: c.sourceId,
        firstName: String(row.firstName ?? cr.fname ?? ""),
        lastName: String(row.lastName ?? cr.lname ?? ""),
        email: String(row.email ?? cr.email ?? ""),
        phone: String(row.phone ?? row.mobilePhone ?? ""),
        isPrimary: false,
      });
    }

    return rows;
  })();

  // Credits (both for this client AND account-wide credit notes)
  const allCredits = creditsQuery.data ?? [];

  // Outstanding Revenue metrics in activeCurrency, computed from this client's invoices (in cents).
  const invCur = (i: InvoiceRow) => (i.currencyCode || defaultCur).toUpperCase();
  const invoiceCurrencies = Array.from(new Set(clientInvoices.map(invCur)));
  const inActive = clientInvoices.filter((i) => invCur(i) === activeCurrency);
  // Owed and billed totals count archived invoices too, like the dashboard and the statement.
  const issuedInActive = clientIssuedInvoices.filter((i) => invCur(i) === activeCurrency);
  // Summed in thousandths, so a three-decimal currency keeps its fils (KWD 38.982, not 38.980).
  const outstandingAmount = thousandthsToAmount(
    issuedInActive.reduce((acc, i) => acc + invoiceOutstandingThousandths(i), 0),
  );
  const overdueAmount = thousandthsToAmount(
    issuedInActive
      .filter((i) => invoiceIsOverdue(i, today))
      .reduce((acc, i) => acc + invoiceOutstandingThousandths(i), 0),
  );
  const draftAmount = thousandthsToAmount(
    inActive.filter(invoiceIsDraft).reduce((acc, i) => acc + toThousandths(i.amount), 0),
  );
  const lifetimeBilled = thousandthsToAmount(
    issuedInActive.reduce((acc, i) => acc + toThousandths(i.amount), 0),
  );

  const unbilledTimeSeconds = clientTimeEntries.reduce((acc, t) => {
    const cols = t as unknown as { duration?: number | null; billed?: boolean | number | null };
    const tr = (t.rawJson ?? {}) as { duration?: number; billed?: boolean };
    if (cols.billed ?? tr.billed) return acc;
    return acc + Number(cols.duration ?? tr.duration ?? 0);
  }, 0);

  const unbilledExpensesAmount = thousandthsToAmount(
    clientExpenses.reduce((acc, e) => {
      // Billable, not deleted and not on an invoice yet; valued with its markup, as it is billed.
      if (!isUnbilledBillableExpense(e as unknown as ProjectExpenseRow)) return acc;
      const cur = String(e.currency_code || e.currencyCode || defaultCur).toUpperCase();
      if (cur !== activeCurrency) return acc;
      return acc + toThousandths(expenseBilledAmount(e as unknown as ProjectExpenseRow, cur));
    }, 0),
  );

  // Invoice columns
  const invoiceColumns: ListColumn<InvoiceRow>[] = [
    {
      key: "number",
      header: "Client",
      subHeader: "Invoice Number",
      sortable: true,
      sortValue: (i) => i.invoiceNumber ?? i.sourceId,
      render: (i) => <StackedCell primary={name} secondary={i.invoiceNumber ?? i.sourceId} />,
    },
    {
      key: "description",
      header: "Description",
      sortable: true,
      sortValue: (i) =>
        String(
          (i as unknown as { description?: string }).description ?? i.rawJson?.description ?? "",
        ),
      render: (i) => {
        const desc =
          (i as unknown as { description?: string }).description ||
          (i.rawJson?.description as string) ||
          "—";
        return <span style={{ color: "var(--text)" }}>{desc}</span>;
      },
    },
    {
      key: "date",
      header: "Issued Date",
      subHeader: "Due Date",
      sortable: true,
      sortValue: (i) => i.createDate ?? "",
      render: (i) => {
        const isPaid = invoiceIsPaid(i);
        let dueSub = "—";
        if (!isPaid && i.dueDate) {
          const dueMs = new Date(`${i.dueDate}T00:00:00Z`).getTime();
          const todayMs = new Date(`${today}T00:00:00Z`).getTime();
          const daysAgo = Math.round((todayMs - dueMs) / 86_400_000);
          dueSub =
            daysAgo > 0 && daysAgo <= 30
              ? `Due ${daysAgo} day${daysAgo === 1 ? "" : "s"} ago`
              : daysAgo === 0
                ? "Due today"
                : formatDateShort(i.dueDate);
        }
        return <StackedCell primary={formatDateShort(i.createDate)} secondary={dueSub} />;
      },
    },
    {
      key: "amount",
      header: "Amount",
      subHeader: "Status",
      num: true,
      sortable: true,
      sortValue: (i) => Number(i.amount ?? 0),
      render: (i) => {
        return (
          <AmountStatusCell
            amount={i.amount}
            currency={i.currencyCode ?? defaultCur}
            status={invoiceBadgeLabel(i, today)}
          />
        );
      },
    },
  ];

  const countryCityDisplay = [
    (client as unknown as { pCity?: string }).pCity ?? (raw.p_city as string),
    (client as unknown as { pProvince?: string }).pProvince ?? (raw.p_province as string),
    (client as unknown as { pCountry?: string }).pCountry ?? (raw.p_country as string) ?? "",
  ]
    .filter(Boolean)
    .join(", ");

  const effectiveNote = relNote ?? clientNote(client);
  const effectiveVatName = relVatName ?? String(raw.vat_name ?? "VAT / GST");
  const effectiveVatNumber = relVatNumber ?? String(raw.vat_number ?? "");
  const effectiveStreet = relStreet ?? String(raw.p_street ?? "");
  const effectiveCity = relCity ?? String(raw.p_city ?? "");
  const effectiveProvince = relProvince ?? String(raw.p_province ?? "");
  const effectivePostal = relPostal ?? String(raw.p_code ?? "");
  const effectiveCountry = relCountry ?? String(raw.p_country ?? "");
  const effectiveShipStreet = relShipStreet ?? String(raw.s_street ?? "");
  const effectiveShipCity = relShipCity ?? String(raw.s_city ?? "");
  const effectiveShipProvince = relShipProvince ?? String(raw.s_province ?? "");
  const effectiveShipPostal = relShipPostal ?? String(raw.s_code ?? "");
  const effectiveShipCountry = relShipCountry ?? String(raw.s_country ?? "");

  // FreshBooks vis_state: 0 active, 1 deleted, 2 archived. Archived and deleted clients offer Restore (#691).
  const clientVisibility = mergedIntoId ? 0 : Number(client.visibilityState ?? 0);
  // A deleted (or merged-away) client only offers Restore: nothing new is made for it (#763).
  const clientDeleted = Boolean(mergedIntoId) || clientVisibility === 1;
  const restoreClient = async () => {
    try {
      await updateClient.mutateAsync({ sourceId: effectiveClientId, body: { visibilityState: 0 } });
      toast(`Restored ${name}`, "success");
    } catch (err) {
      toast(
        `Could not restore ${name}: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  return (
    <>
      {/* Top Bar */}
      <div>
        <button type="button" className="back-link" onClick={() => navigate({ to: "/clients" })}>
          <ChevronLeft size={16} /> Clients
        </button>

        {mergedIntoId ? (
          <div className="notice warn" role="status" style={{ margin: "8px 0" }}>
            This client was merged into{" "}
            <Link to="/clients/$clientId" params={{ clientId: mergedIntoId }}>
              {mergedInto ? clientDisplayName(mergedInto) : "another client"}
            </Link>{" "}
            and deleted. Its invoices, estimates, payments and other records are now on that client.
          </div>
        ) : clientVisibility === 1 ? (
          <div className="notice warn" role="status" style={{ margin: "8px 0" }}>
            This client is deleted. Restore it to work with it again.{" "}
            <button type="button" className="btn sm" onClick={() => void restoreClient()}>
              <RotateCcw size={14} /> Restore
            </button>
          </div>
        ) : clientVisibility === 2 ? (
          <div className="notice" role="status" style={{ margin: "8px 0" }}>
            This client is archived: it's hidden from the Clients list and pickers.{" "}
            <button type="button" className="btn sm" onClick={() => void restoreClient()}>
              <RotateCcw size={14} /> Restore
            </button>
          </div>
        ) : null}

        <div className="page-head" style={{ borderBottom: 0, marginBottom: 6, paddingBottom: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h1>{name}</h1>
            <button
              type="button"
              className="icon-btn"
              title="Settings for this client"
              onClick={() => setTopMode(topMode === "overview" ? "relationship" : "overview")}
            >
              <SlidersHorizontal size={18} />
            </button>
          </div>

          <div className="actions">
            {mergedIntoId ? null : (
              <Dropdown label="More Actions">
                {clientDeleted ? null : (
                  <>
                    <button type="button" onClick={() => setStatementOpen(true)}>
                      <FileSpreadsheet size={15} /> Generate Statement
                    </button>
                    <Link to="/invoices/new" search={{ clientId: effectiveClientId }}>
                      <FileText size={15} /> New Invoice
                    </Link>
                    <Link to="/estimates/new" search={{ clientId: effectiveClientId }}>
                      <FileText size={15} /> {w("New Estimate")}
                    </Link>
                    <button type="button" onClick={() => setNewCreditOpen(true)}>
                      <DollarSign size={15} /> New Credit
                    </button>
                    <Link to="/time-tracking" search={{ clientId: effectiveClientId }}>
                      <Clock size={15} /> Log Time
                    </Link>
                  </>
                )}
                {!clientDeleted &&
                can(
                  "POST",
                  `/api/clients/${encodeURIComponent(effectiveClientId)}/portal-invite`,
                ) ? (
                  <button
                    type="button"
                    disabled={invitingToPortal}
                    title={w(
                      "Email the client a sign-in link to their client account, where they see all their invoices, estimates and payments",
                    )}
                    onClick={async () => {
                      setInvitingToPortal(true);
                      try {
                        const res = await apiSend<{ email: string }>(
                          `/api/clients/${encodeURIComponent(effectiveClientId)}/portal-invite`,
                          "POST",
                        );
                        toast(`Portal invite sent to ${res.email}`, "success");
                      } catch (err) {
                        toast(errorMessage(err, "Couldn't send the portal invite"), "error");
                      } finally {
                        setInvitingToPortal(false);
                      }
                    }}
                  >
                    <KeyRound size={15} />{" "}
                    {invitingToPortal ? "Sending invite…" : "Send Portal Invite"}
                  </button>
                ) : null}
                {canMerge && !clientDeleted ? (
                  <button
                    type="button"
                    title="Move everything from a duplicate of this client here, then delete the duplicate"
                    onClick={() => setMergeOpen(true)}
                  >
                    <Users size={15} /> Merge Duplicate…
                  </button>
                ) : null}
                {clientDeleted ? null : <div className="sep" />}
                {clientVisibility !== 0 ? (
                  <button type="button" onClick={() => void restoreClient()}>
                    <RotateCcw size={15} /> Restore
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await updateClient.mutateAsync({
                          sourceId: effectiveClientId,
                          body: { visibilityState: 2 },
                        });
                        toast(`Archived ${name}`, "success");
                        navigate({ to: "/clients" });
                      } catch (err) {
                        toast(
                          `Could not archive ${name}: ${err instanceof Error ? err.message : String(err)}`,
                          "error",
                        );
                      }
                    }}
                  >
                    <Archive size={15} /> Archive
                  </button>
                )}
                {clientDeleted ? null : (
                  <button
                    type="button"
                    style={{ color: "var(--red)" }}
                    onClick={async () => {
                      const warning =
                        clientInvoices.length > 0
                          ? `\n\nThis client has ${clientInvoices.length} invoice${clientInvoices.length === 1 ? "" : "s"}. The invoices and payments are kept, but the client will be hidden. Consider archiving instead.`
                          : "";
                      if (
                        !window.confirm(
                          `Delete ${name}?${warning}\n\nTheir recurring templates and retainers stop issuing invoices until the client is restored.`,
                        )
                      )
                        return;
                      try {
                        await deleteClient.mutateAsync(effectiveClientId);
                        toast(`Deleted ${name}`, "success");
                        navigate({ to: "/clients" });
                      } catch (err) {
                        toast(
                          `Could not delete ${name}: ${err instanceof Error ? err.message : String(err)}`,
                          "error",
                        );
                      }
                    }}
                  >
                    <Trash2 size={15} /> Delete
                  </button>
                )}
              </Dropdown>
            )}

            {canEditContacts && (
              <Link to="/clients/$clientId/edit" params={{ clientId }} className="btn primary">
                <Edit2 size={15} /> Edit
              </Link>
            )}

            {/* Only what the member's role can create (#758). */}
            {clientDeleted ? null : (
              <Dropdown label="Create New…">
                {can("POST", "/api/resources/invoices") ? (
                  <Link to="/invoices/new" search={{ clientId: effectiveClientId }}>
                    Invoice
                  </Link>
                ) : null}
                {can("POST", "/api/resources/estimates") ? (
                  <Link to="/estimates/new" search={{ clientId: effectiveClientId }}>
                    {w("Estimate")}
                  </Link>
                ) : null}
                {can("POST", "/api/resources/creditNotes") ? (
                  <button type="button" onClick={() => setNewCreditOpen(true)}>
                    Credit
                  </button>
                ) : null}
                {can("POST", "/api/resources/expenses") ? (
                  <Link to="/expenses/new" search={{ clientId: effectiveClientId }}>
                    Expense
                  </Link>
                ) : null}
                {can("POST", "/api/resources/projects") ? (
                  <Link to="/projects/new" search={{ clientId: effectiveClientId }}>
                    Project
                  </Link>
                ) : null}
                {can("POST", "/api/resources/timeEntries") ? (
                  <Link to="/time-tracking" search={{ clientId: effectiveClientId }}>
                    Time Entry
                  </Link>
                ) : null}
              </Dropdown>
            )}
          </div>
        </div>
      </div>

      {/* Centered Segmented Pill Switch: Overview | Relationship */}
      <SegmentedPillSwitch
        options={[
          { value: "overview", label: "Overview" },
          { value: "relationship", label: "Relationship" },
        ]}
        value={topMode}
        onChange={setTopMode}
      />

      {topMode === "relationship" ? (
        <section className="card pad mb">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 18,
              paddingBottom: 12,
              borderBottom: "1px solid var(--border)",
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18, color: "var(--ui-navy)" }}>
                Relationship & Client Settings
              </h2>
              <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
                Manage internal notes, tax identification, addresses, and automated billing rules
                for {name}.
              </div>
            </div>
            <button
              type="button"
              className="btn primary"
              onClick={async () => {
                await updateClient.mutateAsync({
                  sourceId: clientId,
                  body: {
                    note: effectiveNote,
                    vat_name: effectiveVatName,
                    vat_number: effectiveVatNumber,
                    p_street: effectiveStreet,
                    p_city: effectiveCity,
                    p_province: effectiveProvince,
                    p_code: effectivePostal,
                    p_country: effectiveCountry,
                    s_street: effectiveShipStreet,
                    s_city: effectiveShipCity,
                    s_province: effectiveShipProvince,
                    s_code: effectiveShipPostal,
                    s_country: effectiveShipCountry,
                  },
                });
                toast("Saved relationship details", "success");
              }}
            >
              Save Settings
            </button>
          </div>

          <div className="form-grid">
            <div className="field full">
              <label>Internal Notes</label>
              <textarea
                className="input"
                placeholder="Add private notes about this client relationship..."
                value={effectiveNote}
                onChange={(e) => setRelNote(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Tax / VAT Name</label>
              <input
                className="input"
                value={effectiveVatName}
                onChange={(e) => setRelVatName(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Tax / VAT ID Number</label>
              <input
                className="input"
                placeholder="e.g. tax registration number"
                value={effectiveVatNumber}
                onChange={(e) => setRelVatNumber(e.target.value)}
              />
            </div>

            {/* Billing Address */}
            <div className="field full" style={{ marginTop: 8 }}>
              <h3 style={{ margin: "0 0 8px", fontSize: 15, color: "var(--ui-navy)" }}>
                Billing Address
              </h3>
              <div className="form-grid">
                <div className="field full">
                  <label>Street Address</label>
                  <input
                    className="input"
                    value={effectiveStreet}
                    onChange={(e) => setRelStreet(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>City</label>
                  <input
                    className="input"
                    value={effectiveCity}
                    onChange={(e) => setRelCity(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Province / State</label>
                  <input
                    className="input"
                    value={effectiveProvince}
                    onChange={(e) => setRelProvince(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Postal / ZIP Code</label>
                  <input
                    className="input"
                    value={effectivePostal}
                    onChange={(e) => setRelPostal(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Country</label>
                  <input
                    className="input"
                    value={effectiveCountry}
                    onChange={(e) => setRelCountry(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {/* Shipping Address */}
            <div className="field full" style={{ marginTop: 8 }}>
              <h3 style={{ margin: "0 0 8px", fontSize: 15, color: "var(--ui-navy)" }}>
                Shipping Address
              </h3>
              <div className="form-grid">
                <div className="field full">
                  <label>Street Address</label>
                  <input
                    className="input"
                    value={effectiveShipStreet}
                    onChange={(e) => setRelShipStreet(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>City</label>
                  <input
                    className="input"
                    value={effectiveShipCity}
                    onChange={(e) => setRelShipCity(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Province / State</label>
                  <input
                    className="input"
                    value={effectiveShipProvince}
                    onChange={(e) => setRelShipProvince(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Postal / ZIP Code</label>
                  <input
                    className="input"
                    value={effectiveShipPostal}
                    onChange={(e) => setRelShipPostal(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Country</label>
                  <input
                    className="input"
                    value={effectiveShipCountry}
                    onChange={(e) => setRelShipCountry(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {/* Account Activity Log */}
            <div className="field full" style={{ marginTop: 12 }}>
              <h3 style={{ margin: "0 0 8px", fontSize: 15, color: "var(--ui-navy)" }}>
                Account Activity
              </h3>
              <div
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  background: "var(--surface-subtle)",
                  padding: "12px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  fontSize: 13,
                }}
              >
                <div>
                  <strong>Latest status:</strong>{" "}
                  {String(raw.last_activity ?? "Active client account")}
                </div>
                <div>
                  <strong>Total Lifetime Billed:</strong> {money(lifetimeBilled, activeCurrency)}{" "}
                  across {clientIssuedInvoices.length} invoices
                </div>
                <div>
                  <strong>Last Updated:</strong> {formatDate(client.updatedAt)}
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : (
        /* 2-Column Overview Header */
        <div
          className="client-overview-grid"
          style={{
            display: "grid",
            gridTemplateColumns: canSeeRevenue
              ? "minmax(0, 330px) minmax(0, 1fr)"
              : "minmax(0, 330px)",
            gap: 24,
            alignItems: "start",
            marginBottom: 28,
          }}
        >
          {/* Left Card: Client VCard with 6px green top border bar */}
          <div className="ui-portrait-frame" style={{ cursor: "default" }}>
            <div className="ui-portrait-inner" style={{ minHeight: 224 }}>
              <div className="ui-portrait-topbar" style={{ height: 6, background: "#8fd19e" }} />
              <div className="ui-client-card-body" style={{ padding: "18px 18px" }}>
                <div className="ui-client-card-top" style={{ alignItems: "flex-start" }}>
                  <div
                    className="ui-client-avatar"
                    style={{
                      width: 44,
                      height: 44,
                      borderColor: "#8fd19e",
                      fontSize: 19,
                    }}
                  >
                    {name.charAt(0).toUpperCase()}
                  </div>
                  <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                    <div className="ui-client-org" style={{ fontSize: 14.5 }}>
                      {name}
                    </div>
                    {fullName(client.firstName, client.lastName) &&
                      fullName(client.firstName, client.lastName) !== name && (
                        <div className="ui-client-contact">
                          {fullName(client.firstName, client.lastName)}
                        </div>
                      )}
                    {client.email && (
                      <a
                        href={`mailto:${client.email}`}
                        className="ui-client-meta"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <Mail size={14} style={{ flex: "none" }} />
                        <span>{client.email}</span>
                      </a>
                    )}
                    {(client.phone || (raw.bus_phone as string)) && (
                      <div className="ui-client-meta">
                        <Phone size={14} style={{ flex: "none" }} />
                        <span>{client.phone || (raw.bus_phone as string)}</span>
                      </div>
                    )}
                    {countryCityDisplay ? (
                      <div className="ui-client-meta">
                        <MapPin size={14} style={{ flex: "none" }} />
                        <span>{countryCityDisplay}</span>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div style={{ marginTop: "auto", paddingTop: 12 }}>
                  <button
                    type="button"
                    onClick={() => setTopMode("relationship")}
                    style={{
                      border: 0,
                      background: "transparent",
                      color: "var(--accent)",
                      fontSize: 12.5,
                      fontWeight: 600,
                      cursor: "pointer",
                      padding: 0,
                      textDecoration: "underline",
                    }}
                  >
                    {effectiveNote ? `Note: ${effectiveNote}` : "Add relationship details"}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Right Card: Outstanding Revenue Card */}
          {canSeeRevenue ? (
            <div className="card" style={{ overflow: "hidden" }}>
              <div style={{ padding: "20px 24px" }}>
                {/* Header row with currency selector & large total */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 14,
                    gap: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                    <h2
                      style={{ margin: 0, fontSize: 19, fontWeight: 700, color: "var(--ui-navy)" }}
                    >
                      Outstanding Revenue
                    </h2>
                    <select
                      aria-label="Client Outstanding Revenue Currency"
                      value={activeCurrency}
                      onChange={(e) => setRevenueCurrency(e.target.value)}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 5,
                        background: "var(--surface)",
                        color: "var(--text-muted)",
                        fontSize: 12.5,
                        fontWeight: 600,
                        padding: "2px 6px",
                        cursor: "pointer",
                      }}
                    >
                      {currencyOptions(defaultCur, ...invoiceCurrencies)
                        .filter((c) => c === defaultCur || invoiceCurrencies.includes(c))
                        .map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                    </select>
                  </div>

                  <div style={{ textAlign: "right" }}>
                    <span
                      style={{
                        fontSize: 22,
                        fontWeight: 700,
                        color: outstandingAmount > 0 ? "var(--red)" : "var(--accent)",
                      }}
                      title={moneyCompact(outstandingAmount, activeCurrency)}
                    >
                      {money(outstandingAmount, activeCurrency)}{" "}
                      <span style={{ fontSize: 13, color: "var(--accent)", fontWeight: 600 }}>
                        ({moneyCompact(outstandingAmount, activeCurrency)})
                      </span>
                    </span>
                  </div>
                </div>

                {/* Aging bar: overdue vs. not-yet-due share of the outstanding balance */}
                <div
                  style={{
                    height: 26,
                    background: "var(--surface-muted)",
                    borderRadius: 3,
                    overflow: "hidden",
                    marginBottom: 14,
                    display: "flex",
                  }}
                >
                  {outstandingAmount > 0 && (
                    <>
                      <div
                        style={{
                          width: `${(overdueAmount / outstandingAmount) * 100}%`,
                          height: "100%",
                          background: "#f28b94",
                        }}
                      />
                      <div
                        style={{
                          width: `${((outstandingAmount - overdueAmount) / outstandingAmount) * 100}%`,
                          height: "100%",
                          background: "#9ec5fe",
                        }}
                      />
                    </>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "flex-start", gap: 28 }}>
                  {[
                    { label: "Overdue", amount: overdueAmount, color: "#f28b94" },
                    {
                      label: "Not yet due",
                      amount: outstandingAmount - overdueAmount,
                      color: "#9ec5fe",
                    },
                  ].map((seg) => (
                    <div
                      key={seg.label}
                      style={{ display: "flex", alignItems: "flex-start", gap: 8 }}
                    >
                      <span
                        style={{
                          width: 11,
                          height: 11,
                          borderRadius: 3,
                          background: seg.color,
                          display: "inline-block",
                          marginTop: 3,
                        }}
                      />
                      <div>
                        <div style={{ fontSize: 13.5, color: "var(--ui-navy)", fontWeight: 500 }}>
                          {seg.label}
                        </div>
                        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                          {money(seg.amount, activeCurrency)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 3-Column Bottom Metric Strip with Icons ($0 in draft | 0h 00m unbilled time | $0 unbilled expenses) */}
              <div
                style={{
                  borderTop: "1px solid var(--border)",
                  display: "grid",
                  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                  padding: "16px 12px",
                  textAlign: "center",
                  background: "var(--surface)",
                }}
              >
                <div
                  style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}
                >
                  <Feather size={16} style={{ color: "var(--text-muted)", marginBottom: 2 }} />
                  <strong style={{ fontSize: 18, color: "var(--ui-navy)" }}>
                    {moneyWhole(draftAmount, activeCurrency)}
                  </strong>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>in draft</span>
                </div>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 3,
                    borderLeft: "1px solid var(--border-subtle)",
                    borderRight: "1px solid var(--border-subtle)",
                  }}
                >
                  <Clock size={16} style={{ color: "var(--text-muted)", marginBottom: 2 }} />
                  <strong style={{ fontSize: 18, color: "var(--ui-navy)" }}>
                    {formatDuration(unbilledTimeSeconds)}
                  </strong>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>unbilled time</span>
                </div>

                <div
                  style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}
                >
                  <PieChart size={16} style={{ color: "var(--text-muted)", marginBottom: 2 }} />
                  <strong style={{ fontSize: 18, color: "var(--ui-navy)" }}>
                    {moneyWhole(unbilledExpensesAmount, activeCurrency)}
                  </strong>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    unbilled expenses
                  </span>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}

      <ClientCreditBar
        credits={allCredits}
        clientSourceId={effectiveClientId}
        defaultCurrency={defaultCur}
        onView={() => setSubTab("credits")}
      />
      <SavedCardBar clientSourceId={effectiveClientId} />

      {/* All 10 Boxed FolderSubTabs */}
      <FolderSubTabs<DetailFolderTab> tabs={detailTabs} value={shownSubTab} onChange={setSubTab} />

      {/* Tab 1: Invoices */}
      {shownSubTab === "invoices" && (
        <DataTable<InvoiceRow>
          title={`Invoices for ${name}`}
          rows={clientInvoices}
          columns={invoiceColumns}
          rowKey={(i) => i.sourceId}
          onQuickAdd={() =>
            navigate({ to: "/invoices/new", search: { clientId: effectiveClientId } })
          }
          quickAddTitle="New Invoice"
          showSearch={false}
          showArchivedToggle={false}
          onRowClick={(i) =>
            navigate({
              to: "/invoices/$invoiceId",
              params: (p) => ({ ...p, invoiceId: i.sourceId }),
            })
          }
          onEditRow={(i) =>
            navigate({
              to: "/invoices/$invoiceId/edit",
              params: (p) => ({ ...p, invoiceId: i.sourceId }),
            })
          }
          emptyMessage={`No invoices for ${name} yet.`}
        />
      )}

      {/* Tab 2: Recurring Templates */}
      {shownSubTab === "recurring" && (
        <DataTable<GenericRow>
          title={`Recurring Templates for ${name}`}
          rows={clientRecurring}
          columns={[
            {
              key: "title",
              header: "Template",
              render: (r) => {
                const t = r as TemplateRow;
                return (
                  <StackedCell
                    primary={
                      t.description ||
                      (r.rawJson?.description as string) ||
                      r.sourceNumber ||
                      r.sourceId
                    }
                    secondary={t.autoBill ? "Charges the saved card" : name}
                  />
                );
              },
            },
            {
              key: "issue",
              header: "Next Issue Date",
              render: (r) =>
                formatDate((r as TemplateRow).nextDate || (r.rawJson?.next_date as string) || null),
            },
            {
              key: "amount",
              header: "Amount / Status",
              num: true,
              render: (r) => (
                <AmountStatusCell
                  amount={r.amount}
                  currency={r.currencyCode ?? defaultCur}
                  status={r.status ?? "Active"}
                />
              ),
            },
          ]}
          rowKey={(r) => r.sourceId}
          onRowClick={(r) =>
            navigate({
              to: "/recurring-templates/$templateId/edit",
              params: (p) => ({ ...p, templateId: r.sourceId }),
            })
          }
          onQuickAdd={() =>
            navigate({ to: "/recurring-templates/new", search: { clientId: effectiveClientId } })
          }
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage={`No recurring templates for ${name}. Click [+] to create one.`}
        />
      )}

      {/* Tab 3: Contacts */}
      {shownSubTab === "contacts" && (
        <section className="ui-table-section">
          <div className="ui-table-titlebar">
            <div className="ui-table-title-left">
              <h2>Contacts for {name}</h2>
              {canEditContacts && (
                <button
                  type="button"
                  className="ui-quick-add-btn"
                  title="Add Contact"
                  onClick={() => setAddContactOpen(true)}
                >
                  <Plus />
                </button>
              )}
            </div>
            {canEditContacts && (
              <button
                type="button"
                className="btn primary sm"
                onClick={() => setAddContactOpen(true)}
              >
                <UserPlus size={14} /> + Add Contact
              </button>
            )}
          </div>

          <div className="card">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Contact Name</th>
                  <th>Email</th>
                  <th>Phone</th>
                  <th>Role</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {contactsList.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 600, color: "var(--ui-navy)" }}>
                      {fullName(c.firstName, c.lastName) || name}
                    </td>
                    <td>{c.email || "—"}</td>
                    <td>{c.phone || "—"}</td>
                    <td>
                      <StatusBadge status={c.isPrimary ? "Primary" : "Secondary"} />
                    </td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      {!canEditContacts ? null : c.isPrimary ? (
                        // The primary contact is the client's own name and email.
                        <Link
                          to="/clients/$clientId/edit"
                          params={{ clientId }}
                          className="btn ghost sm"
                          title="The primary contact is edited with the client"
                        >
                          <Edit2 size={14} /> Edit
                        </Link>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Edit ${fullName(c.firstName, c.lastName) || c.email}`}
                            onClick={() => setEditingContact(c)}
                          >
                            <Edit2 size={14} /> Edit
                          </button>
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Delete ${fullName(c.firstName, c.lastName) || c.email}`}
                            disabled={deleteContact.isPending}
                            onClick={async () => {
                              const label = fullName(c.firstName, c.lastName) || c.email;
                              if (!window.confirm(`Delete the contact ${label}?`)) return;
                              try {
                                await deleteContact.mutateAsync(c.id);
                                toast(`Deleted contact ${label}`, "success");
                              } catch (err) {
                                toast(errorMessage(err), "error");
                              }
                            }}
                          >
                            <Trash2 size={14} /> Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PortalTeamPanel clientSourceId={effectiveClientId} />
        </section>
      )}

      {/* Tab 4: Retainer */}
      {shownSubTab === "retainer" && (
        <section className="card pad">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 14,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18, color: "var(--ui-navy)" }}>
                Retainer for {name}
              </h2>
              <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
                Collect recurring advance payments and track hours worked against a monthly
                retainer.
              </div>
            </div>
            <button type="button" className="btn primary" onClick={() => setNewRetainerOpen(true)}>
              <Plus size={15} /> Set Up Retainer
            </button>
          </div>

          {clientRetainers.length === 0 ? (
            <div style={{ padding: "24px 0", textAlign: "center", color: "var(--text-muted)" }}>
              No active retainer configured for {name}.
            </div>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Retainer Title</th>
                  <th>Start Date</th>
                  <th className="num">Amount</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {clientRetainers.map((r) => (
                  <tr key={r.sourceId}>
                    <td style={{ fontWeight: 600 }}>{r.title || "Monthly Retainer"}</td>
                    <td>{formatDate(r.issueDate)}</td>
                    <td className="num">{money(r.amount, r.currencyCode ?? defaultCur)}</td>
                    <td>
                      <StatusBadge status={r.status ?? "Active"} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {/* Tab 5: Credits */}
      {shownSubTab === "credits" && (
        <section className="ui-table-section">
          <div className="ui-table-titlebar">
            <div className="ui-table-title-left">
              <h2>Credits for {name}</h2>
              <button
                type="button"
                className="ui-quick-add-btn"
                title="New Credit"
                onClick={() => setNewCreditOpen(true)}
              >
                <Plus />
              </button>
            </div>
            <button type="button" className="btn primary sm" onClick={() => setNewCreditOpen(true)}>
              <Plus size={14} /> + New Credit
            </button>
          </div>

          <ClientCreditsPanel
            clientName={name}
            clientSourceId={effectiveClientId}
            defaultCurrency={defaultCur}
            credits={allCredits}
            invoices={invoicesQuery.data ?? []}
            onNewCredit={() => setNewCreditOpen(true)}
          />
        </section>
      )}

      {/* Tab 6: Checkout Links */}
      {shownSubTab === "checkout" && (
        <DataTable<GenericRow>
          title={`Checkout Links for ${name}`}
          rows={(checkoutLinksQuery.data ?? []).filter(
            (r) => r.clientSourceId === effectiveClientId,
          )}
          columns={[
            {
              key: "name",
              header: "Item Name",
              render: (r) => (
                <StackedCell primary={r.title || "Checkout Link"} secondary={r.sourceId} />
              ),
            },
            {
              key: "amount",
              header: "Amount",
              num: true,
              render: (r) => money(r.amount, r.currencyCode ?? defaultCur),
            },
          ]}
          rowKey={(r) => r.sourceId}
          onQuickAdd={() => navigate({ to: "/checkout-links" })}
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage="No checkout links created yet."
        />
      )}

      {/* Tab 7: Estimates */}
      {shownSubTab === "estimates" && (
        <DataTable<EstimateRow>
          title={`${w("Estimates")} for ${name}`}
          rows={clientEstimates}
          columns={[
            {
              key: "num",
              header: w("Client / Estimate Number"),
              render: (e) => (
                <StackedCell primary={name} secondary={e.estimateNumber ?? e.sourceId} />
              ),
            },
            {
              key: "date",
              header: "Issued Date",
              render: (e) => formatDateShort(e.createDate),
            },
            {
              key: "amount",
              header: "Amount / Status",
              num: true,
              render: (e) => (
                <AmountStatusCell
                  amount={e.amount}
                  currency={e.currencyCode ?? defaultCur}
                  status={e.uiStatus ?? e.status ?? "Sent"}
                />
              ),
            },
          ]}
          rowKey={(e) => e.sourceId}
          onQuickAdd={() =>
            navigate({ to: "/estimates/new", search: { clientId: effectiveClientId } })
          }
          showSearch={false}
          showArchivedToggle={false}
          onRowClick={(e) =>
            navigate({
              to: "/estimates/$estimateId",
              params: (p) => ({ ...p, estimateId: e.sourceId }),
            })
          }
          emptyMessage={`${w("No estimates")} for ${name}.`}
        />
      )}

      {/* Tab 8: Expenses */}
      {shownSubTab === "expenses" && (
        <DataTable<ExpenseRow>
          title={`Expenses for ${name}`}
          rows={clientExpenses}
          columns={[
            {
              key: "vendor",
              header: "Merchant / Category",
              render: (e) => (
                <StackedCell
                  primary={e.vendor || "Expense"}
                  secondary={e.category_name || "Operating Expense"}
                />
              ),
            },
            {
              key: "date",
              header: "Date",
              render: (e) => formatDateShort(e.date),
            },
            {
              key: "amount",
              header: "Amount",
              num: true,
              render: (e) => money(e.amount, e.currency_code || e.currencyCode || defaultCur),
            },
          ]}
          rowKey={(e, idx) => e.source_id || e.sourceId || String(idx)}
          onQuickAdd={() =>
            navigate({ to: "/expenses/new", search: { clientId: effectiveClientId } })
          }
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage={`No expenses assigned to ${name}.`}
        />
      )}

      {/* Tab 9: Projects */}
      {shownSubTab === "projects" && (
        <DataTable<GenericRow>
          title={`Projects for ${name}`}
          rows={clientProjects}
          columns={[
            {
              key: "title",
              header: "Project Name",
              render: (p) => <StackedCell primary={p.title || p.sourceId} secondary={name} />,
            },
            {
              key: "due",
              header: "Due Date",
              render: (p) => formatDate(p.dueDate),
            },
            {
              key: "status",
              header: "Status",
              num: true,
              render: (p) => <StatusBadge status={p.status ?? "Active"} />,
            },
          ]}
          rowKey={(p) => p.sourceId}
          onQuickAdd={() =>
            navigate({ to: "/projects/new", search: { clientId: effectiveClientId } })
          }
          showSearch={false}
          showArchivedToggle={false}
          onRowClick={(p) =>
            navigate({
              to: "/projects/$projectId",
              params: (pr) => ({ ...pr, projectId: p.sourceId }),
            })
          }
          emptyMessage={`No projects linked to ${name}.`}
        />
      )}

      {/* Tab 11: Agreements, with a link to the full list for this client */}
      {shownSubTab === "agreements" && canSeeAgreements ? (
        <>
          <LinkedAgreements
            filter={{ clientSourceId: effectiveClientId }}
            title={`Agreements for ${name}`}
            showEmpty
          />
          <p style={{ fontSize: 13 }}>
            <a href={`/agreements?client=${encodeURIComponent(effectiveClientId)}`}>
              Open in Agreements
            </a>
          </p>
        </>
      ) : null}

      {/* Tab 10: Time Tracking */}
      {shownSubTab === "time" && (
        <DataTable<GenericRow>
          title={`Time Tracking for ${name}`}
          rows={clientTimeEntries}
          columns={[
            {
              key: "note",
              header: "Team Member / Note",
              render: (t) => {
                const tr = (t.rawJson ?? {}) as { note?: string; identity_id?: string | number };
                const cols = t as unknown as {
                  identitySourceId?: string | null;
                  note?: string | null;
                };
                const memberId = String(cols.identitySourceId ?? tr.identity_id ?? "");
                const member = memberDisplayName(userNames, currentUser, memberId, t.memberName);
                return (
                  <StackedCell primary={member} secondary={cols.note || tr.note || "Time entry"} />
                );
              },
            },
            {
              key: "date",
              header: "Date",
              render: (t) => {
                const tr = (t.rawJson ?? {}) as { started_at?: string };
                return formatDateShort(tr.started_at || t.issueDate);
              },
            },
            {
              key: "duration",
              header: "Duration / Status",
              num: true,
              render: (t) => {
                const tr = (t.rawJson ?? {}) as { duration?: number; billed?: boolean };
                return (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-end",
                      gap: 4,
                    }}
                  >
                    <strong>{formatDuration(Number(tr.duration ?? 0))}</strong>
                    <StatusBadge status={tr.billed ? "Billed" : "Unbilled"} />
                  </div>
                );
              },
            },
          ]}
          rowKey={(t) => t.sourceId}
          onQuickAdd={() =>
            navigate({ to: "/time-tracking", search: { clientId: effectiveClientId } })
          }
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage={`No time entries logged for ${name}.`}
        />
      )}

      {mergeOpen && (
        <MergeClientsModal
          keepId={effectiveClientId}
          lockKeep
          onClose={() => setMergeOpen(false)}
          onMerged={() => setMergeOpen(false)}
        />
      )}

      {/* Generate Statement Modal (<PaperDocumentSheet />) */}
      {statementOpen && (
        <ClientStatementModal client={client} onClose={() => setStatementOpen(false)} />
      )}

      {/* + Add Contact Modal */}
      {addContactOpen && (
        <AddContactModal
          clientName={name}
          onClose={() => setAddContactOpen(false)}
          onSave={async (contact) => {
            await createContact.mutateAsync({
              clientSourceId: clientId,
              title: fullName(contact.firstName, contact.lastName) || contact.email,
              ...contact,
            });
            toast(`Added contact ${fullName(contact.firstName, contact.lastName)}`, "success");
            setAddContactOpen(false);
          }}
        />
      )}

      {editingContact && (
        <AddContactModal
          clientName={name}
          initial={editingContact}
          onClose={() => setEditingContact(undefined)}
          onSave={async (contact) => {
            await updateContact.mutateAsync({
              sourceId: editingContact.id,
              body: {
                firstName: contact.firstName,
                lastName: contact.lastName,
                email: contact.email,
                phone: contact.phone,
              },
            });
            toast(`Updated contact ${fullName(contact.firstName, contact.lastName)}`, "success");
            setEditingContact(undefined);
          }}
        />
      )}

      {/* + New Credit Modal */}
      {newCreditOpen && (
        <NewCreditModal
          clientName={name}
          defaultCurrency={defaultCur}
          onClose={() => setNewCreditOpen(false)}
          onSave={async (credit) => {
            try {
              await createCredit.mutateAsync({
                clientSourceId: effectiveClientId,
                // Blank = the server assigns the next unused credit note number.
                ...(credit.creditNumber.trim() ? { creditNumber: credit.creditNumber.trim() } : {}),
                title: name,
                amount: credit.amount,
                currencyCode: credit.currencyCode,
                date: credit.date,
                description: credit.description,
                credit_type: "prepayment",
              });
            } catch (err) {
              toast(`Could not create credit: ${(err as Error).message}`, "error");
              return;
            }
            toast(
              `Created credit note for ${money(credit.amount, credit.currencyCode)}`,
              "success",
            );
            setNewCreditOpen(false);
            setSubTab("credits");
          }}
        />
      )}

      {/* + Set Up Retainer Modal */}
      {newRetainerOpen && (
        <NewRetainerModal
          clientName={name}
          defaultCurrency={defaultCur}
          onClose={() => setNewRetainerOpen(false)}
          onSave={async (ret) => {
            await createRetainer.mutateAsync({
              clientSourceId: clientId,
              title: ret.title,
              amount: ret.amount,
              currencyCode: ret.currencyCode,
              issueDate: ret.startDate,
              status: "Active",
            });
            toast(`Created retainer for ${name}`, "success");
            setNewRetainerOpen(false);
          }}
        />
      )}
    </>
  );
}

/* ============================================================================
   Modals: Import Clients CSV, Generate Statement (<PaperDocumentSheet />),
   Add Contact, New Credit, Set Up Retainer
   ============================================================================ */

function ImportClientsModal({
  onClose,
  onImportClient,
}: {
  onClose: () => void;
  onImportClient: (body: Record<string, unknown>) => Promise<void>;
}) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [csvText, setCsvText] = useState("");
  const [importing, setImporting] = useState(false);

  const [errors, setErrors] = useState<string[]>([]);
  // Columns Import Clients doesn't read, shown before importing (FreshBooks maps each column first).
  const ignored = useMemo(() => {
    try {
      return unknownClientCsvHeaders(Object.keys(parseCsv(csvText)[0] ?? {}));
    } catch {
      return [];
    }
  }, [csvText]);

  const runImport = async (rawText: string) => {
    let rows: Array<Record<string, string>>;
    try {
      rows = parseCsv(rawText);
    } catch (e) {
      toast(`Couldn't read the CSV: ${e instanceof Error ? e.message : String(e)}`, "error");
      return;
    }
    if (rows.length === 0) {
      toast("No rows found in CSV", "error");
      return;
    }
    // Existing clients with the file's emails or names (found on the server, #492), keyed by email
    // and by organization/name, so re-importing doesn't duplicate them.
    let existingClients: ClientRow[];
    try {
      existingClients = await fetchClientsNamed(
        rows.flatMap((r) => {
          const b = clientCsvRowToBody(r);
          return [
            b.email ?? "",
            b.organization ?? "",
            [b.firstName, b.lastName].filter(Boolean).join(" "),
          ];
        }),
        { includeArchived: true },
      );
    } catch (e) {
      toast(`Couldn't check for existing clients: ${errorMessage(e)}`, "error");
      return;
    }
    const norm = (v: string | null | undefined) =>
      String(v ?? "")
        .trim()
        .toLowerCase();
    const knownEmails = new Set(existingClients.map((c) => norm(c.email)).filter(Boolean));
    const knownNames = new Set(
      existingClients
        .map((c) => norm(c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ")))
        .filter(Boolean),
    );

    // Validate every row before creating anything.
    const problems: string[] = [];
    const toCreate: Array<Record<string, unknown>> = [];
    let duplicates = 0;
    rows.forEach((r, idx) => {
      const line = idx + 2; // header is line 1
      const body = clientCsvRowToBody(r);
      const organization = body.organization ?? "";
      const firstName = body.firstName ?? "";
      const lastName = body.lastName ?? "";
      const email = body.email ?? "";
      const currency = (body.currencyCode || defaultCurrency()).trim().toUpperCase();
      if (!organization && !firstName && !lastName && !email) return; // blank line
      if (!organization && !firstName && !lastName)
        problems.push(`Line ${line}: needs an organization or a name`);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        problems.push(`Line ${line}: "${email}" is not a valid email`);
      if (!/^[A-Z]{3}$/.test(currency))
        problems.push(`Line ${line}: "${currency}" is not a 3-letter currency code`);
      const nameKey = norm(organization || [firstName, lastName].filter(Boolean).join(" "));
      if (
        (email && knownEmails.has(norm(email))) ||
        (!email && nameKey && knownNames.has(nameKey))
      ) {
        duplicates++;
        return;
      }
      if (email) knownEmails.add(norm(email));
      if (nameKey) knownNames.add(nameKey);
      toCreate.push({ ...body, currencyCode: currency });
    });
    setErrors(problems);
    // Columns no client field reads: say so instead of dropping them silently.
    const unknown = unknownClientCsvHeaders(Object.keys(rows[0] ?? {}));
    if (problems.length > 0) {
      toast(
        `Fix ${problems.length} problem${problems.length === 1 ? "" : "s"} in the CSV; nothing was imported`,
        "error",
      );
      return;
    }
    if (toCreate.length === 0) {
      toast(
        duplicates ? `All ${duplicates} clients already exist` : "No clients to import",
        "error",
      );
      return;
    }

    setImporting(true);
    let ok = 0;
    try {
      for (const body of toCreate) {
        await onImportClient(body);
        ok++;
      }
      toast(
        `Imported ${ok} client${ok === 1 ? "" : "s"}${duplicates ? `; skipped ${duplicates} already in your list` : ""}${unknown.length ? `. Ignored column${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}` : ""}`,
        unknown.length ? "default" : "success",
      );
      onClose();
    } catch (err) {
      // No server batch endpoint yet: report exactly how far the import got.
      toast(
        `Imported ${ok} of ${toCreate.length} clients, then stopped: ${err instanceof Error ? err.message : String(err)}. Re-importing the same file skips the ones already created.`,
        "error",
      );
    } finally {
      setImporting(false);
    }
  };

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ width: 560 }}>
        <div className="modal-head">
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <Upload size={18} style={{ color: "var(--accent)" }} />
            <h3>Import Clients from CSV</h3>
          </div>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            style={{ display: "none" }}
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) {
                try {
                  setCsvText(await readFileText(file));
                } catch (err) {
                  toast(
                    `Couldn't read "${file.name}": ${err instanceof Error ? err.message : String(err)}`,
                    "error",
                  );
                }
              }
              e.target.value = "";
            }}
          />

          <div
            style={{
              border: "2px dashed var(--control-border)",
              borderRadius: 8,
              padding: "18px 16px",
              textAlign: "center",
              background: "var(--surface-subtle)",
            }}
          >
            <div style={{ fontWeight: 600, color: "var(--ui-navy)", marginBottom: 6 }}>
              Upload a .csv file or edit the CSV data below
            </div>
            <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
              <Upload size={14} /> Choose CSV File
            </button>
          </div>

          <div className="field">
            <label>
              CSV Rows (Organization, First Name, Last Name, Email, Phone, Currency, Address Line 1,
              City, State/Province, Postal Code, Country, Tax ID, Language, Notes…)
            </label>
            <textarea
              className="input code"
              style={{ minHeight: 110 }}
              placeholder={
                "Organization,First Name,Last Name,Email,Phone,Currency\nAcme Inc.,Jane,Doe,jane@example.com,,USD"
              }
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
            />
          </div>
          {ignored.length > 0 && (
            <div role="status" style={{ marginTop: 8, fontSize: 12.5, color: "var(--text-muted)" }}>
              These columns don&apos;t match a client field and won&apos;t be imported:{" "}
              {ignored.join(", ")}
            </div>
          )}
          {errors.length > 0 && (
            <ul
              style={{
                margin: "8px 0 0",
                paddingLeft: 18,
                color: "var(--danger)",
                fontSize: 12.5,
              }}
            >
              {errors.slice(0, 20).map((er) => (
                <li key={er}>{er}</li>
              ))}
              {errors.length > 20 && <li>…and {errors.length - 20} more</li>}
            </ul>
          )}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={importing}
            onClick={() => void runImport(csvText)}
          >
            {importing ? "Importing…" : "Import Clients"}
          </button>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

function ClientStatementModal({ client, onClose }: { client: ClientRow; onClose: () => void }) {
  const [sendEmailOpen, setSendEmailOpen] = useState(false);
  const today = useToday();
  const name = clientDisplayName(client);
  const currency = clientCurrency(client);
  const raw = (client.rawJson ?? {}) as Raw;
  // Statement period chosen by the user; defaults to year-to-date.
  const [periodFrom, setPeriodFrom] = useState("");
  const [periodTo, setPeriodTo] = useState("");
  const from = periodFrom || `${today.slice(0, 4)}-01-01`;
  const to = periodTo || today;

  const statementUrl = (params: Record<string, string>) =>
    `/api/clients/${encodeURIComponent(client.sourceId)}/statement?${new URLSearchParams({
      start: from,
      end: to,
      ...params,
    })}`;
  // The server computes the statement (src/shared/client-statement.ts), so this view, the printable
  // page, the PDF, the emailed PDF and the CSV all show the same rows and totals.
  const statementQuery = useQuery({
    queryKey: ["client-statement", client.sourceId, from, to],
    queryFn: () =>
      apiGet<{ data: ClientStatement & { otherCurrencies?: ClientStatement[] } }>(
        statementUrl({ format: "json" }),
      ).then((r) => r.data),
  });
  const statement = statementQuery.data;
  // Invoices, payments or credits in other currencies than the client's: a section for each.
  const otherStatements = statement?.otherCurrencies ?? [];
  const amountDueNow = statement
    ? Number(formatCurrencyMinor(statement.closingMinor, statement.currency))
    : 0;

  const sheetFor = (st: ClientStatement | undefined, sheetCurrency: string): PaperDocumentData => ({
    ...statementData,
    currencyCode: sheetCurrency,
    statement: st,
    amountDue: st ? Number(formatCurrencyMinor(st.closingMinor, st.currency)) : 0,
  });
  const statementData = useMemo<PaperDocumentData>(
    () => ({
      type: "statement",
      documentNumber: `STMT-${client.sourceId}`,
      issueDate: today,
      dueDate: `${formatDate(from)} – ${formatDate(to)}`,
      currencyCode: currency,
      client: {
        id: client.sourceId,
        organization: client.organization ?? name,
        contactName: fullName(client.firstName, client.lastName) || undefined,
        email: client.email ?? undefined,
        // The same address as the statement PDF (src/shared/address.ts prints these lines).
        street: (raw.p_street as string) || undefined,
        street2: (raw.p_street2 as string) || undefined,
        city: (raw.p_city as string) || undefined,
        province: (raw.p_province as string) || undefined,
        postalCode: (raw.p_code as string) || undefined,
        country: (raw.p_country as string) || undefined,
      },
      lines: [],
      statement,
      amountDue: amountDueNow,
      notes: `${endSentence(`Statement of Account for ${name}`)} Please remit any overdue balance at your earliest convenience.`,
    }),
    [client, statement, amountDueNow, name, currency, raw, from, to, today],
  );

  const exportStatementCsv = () => {
    if (!statement) return;
    const L = statementLabelsFor(documentTranslator("en"));
    const rows: Array<Record<string, unknown>> = [];
    for (const st of [statement, ...otherStatements]) {
      // Minor units of this section's currency: cents, or fils for KWD (#481).
      const amount = (minor: number) => formatCurrencyMinor(minor, st.currency);
      if (st !== statement) rows.push({ Document: `Statement (${st.currency})` });
      if (st.start)
        rows.push({
          Date: st.start,
          Document: "Opening Balance",
          Balance: amount(st.openingMinor),
        });
      for (const r of st.rows) {
        rows.push({
          Date: r.date,
          Document: statementRowLabel(r, L),
          Description: statementRowDescription(r, L),
          Amount: r.chargeMinor > 0 ? amount(r.chargeMinor) : "",
          // An Overpayment credit is shown in brackets, as on the statement: it doesn't move the balance.
          "Payment / Credit":
            r.creditMinor > 0
              ? amount(r.creditMinor)
              : r.infoMinor > 0
                ? `(${amount(r.infoMinor)})`
                : "",
          Balance: amount(r.balanceMinor),
        });
      }
      rows.push({
        Date: st.end ?? today,
        Document: `Balance Due (${st.currency})`,
        Balance: amount(st.closingMinor),
      });
    }
    exportCsv(`Statement-${name}-${from}-to-${to}`.replaceAll(/[^\w.-]+/g, "_"), rows, [
      "Date",
      "Document",
      "Description",
      "Amount",
      "Payment / Credit",
      "Balance",
    ]);
  };

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox
        onClose={onClose}

        style={{
          width: 920,
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div className="modal-head">
          <h3>Statement of Account — {name}</h3>
          <div style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
            <a
              className="btn sm"
              href={statementUrl({ print: "1" })}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Printer size={14} /> Print
            </a>
            <a className="btn sm" href={statementUrl({ format: "pdf" })} download>
              <Download size={14} /> Download PDF
            </a>
            <button
              type="button"
              className="btn sm"
              onClick={exportStatementCsv}
              disabled={!statement}
            >
              <FileSpreadsheet size={14} /> Export CSV
            </button>
            <button type="button" className="btn primary sm" onClick={() => setSendEmailOpen(true)}>
              <Send size={14} /> Send Statement
            </button>
            <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>
        </div>

        <div
          className="modal-body"
          style={{ overflowY: "auto", background: "var(--surface-muted)", padding: 24 }}
        >
          <div style={{ display: "flex", gap: 12, alignItems: "end", marginBottom: 14 }}>
            <div className="field">
              <label>Period from</label>
              <DatePicker
                aria-label="Period from"
                value={from}
                onChange={(v) => setPeriodFrom(v)}
              />
            </div>
            <div className="field">
              <label>to</label>
              <DatePicker aria-label="Period to" value={to} onChange={(v) => setPeriodTo(v)} />
            </div>
          </div>
          {statementQuery.isError ? (
            <div className="form-error" role="alert" style={{ color: "var(--danger-text)" }}>
              {errorMessage(statementQuery.error)}
            </div>
          ) : statement ? (
            <>
              <PaperDocumentSheet data={statementData} />
              {otherStatements.map((o) => (
                <div key={o.currency} style={{ marginTop: 20 }}>
                  <h4 style={{ margin: "0 0 8px" }}>In {o.currency}</h4>
                  <PaperDocumentSheet data={sheetFor(o, o.currency)} />
                </div>
              ))}
            </>
          ) : (
            <Loading />
          )}
        </div>
      </DialogBox>

      <SendEmailModal
        open={sendEmailOpen}
        onClose={() => setSendEmailOpen(false)}
        documentType="Statement"
        recipientEmail={client.email ?? ""}
        recipientName={emailGreetingName(client)}
        language={client.language}
        amountFormatted={money(amountDueNow, currency)}
        amount={amountDueNow}
        currencyCode={currency}
        onSent={({ to: toEmail, cc, subject, message, attachPdf }) =>
          apiSend("/api/emails/send", "POST", {
            entityType: "client_statement",
            clientSourceId: client.sourceId,
            entitySourceId: client.sourceId,
            toEmail,
            ccEmail: cc || null,
            subject,
            body: message,
            attachPdf,
            periodStart: from,
            periodEnd: to,
          })
        }
      />
    </ModalBackdrop>
  );
}

type ContactFields = { firstName: string; lastName: string; email: string; phone: string };

/** Adds a contact, or edits one when `initial` is given. */
function AddContactModal({
  clientName,
  initial,
  onClose,
  onSave,
}: {
  clientName: string;
  initial?: ContactFields;
  onClose: () => void;
  onSave: (contact: ContactFields & { isPrimary: boolean }) => Promise<void>;
}) {
  const [firstName, setFirstName] = useState(initial?.firstName ?? "");
  const [lastName, setLastName] = useState(initial?.lastName ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [phone, setPhone] = useState(initial?.phone ?? "");
  const [saving, setSaving] = useState(false);
  // Each input is named by its label (screen readers, and getByLabelText in tests).
  const id = useId();

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ width: 460 }}>
        <div className="modal-head">
          <h3>
            {initial ? "Edit Contact" : "Add Contact"} for {clientName}
          </h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              await onSave({ firstName, lastName, email, phone, isPrimary: false });
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field">
                <label htmlFor={`${id}-first`} className="req">
                  First Name
                </label>
                <input
                  id={`${id}-first`}
                  className="input"
                  required
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${id}-last`}>Last Name</label>
                <input
                  id={`${id}-last`}
                  className="input"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
              </div>
              <div className="field full">
                <label htmlFor={`${id}-email`} className="req">
                  Email
                </label>
                <input
                  id={`${id}-email`}
                  className="input"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="field full">
                <label htmlFor={`${id}-phone`}>Phone</label>
                <input
                  id={`${id}-phone`}
                  className="input"
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                />
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving…" : "Save Contact"}
            </button>
          </div>
        </form>
      </DialogBox>
    </ModalBackdrop>
  );
}

function NewCreditModal({
  clientName,
  defaultCurrency,
  onClose,
  onSave,
}: {
  clientName: string;
  defaultCurrency: string;
  onClose: () => void;
  onSave: (credit: {
    creditNumber: string;
    amount: string;
    currencyCode: string;
    date: string;
    description: string;
  }) => Promise<void>;
}) {
  const today = useToday();
  const [creditNumber, setCreditNumber] = useState("");
  const [amount, setAmount] = useState("");
  const [currencyCode, setCurrencyCode] = useState(defaultCurrency || defaultCurrencyFn());
  const [date, setDate] = useState(today);
  const [description, setDescription] = useState(`Prepayment credit for ${clientName}`);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ width: 480 }}>
        <div className="modal-head">
          <h3>New Credit for {clientName}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            // In the currency's own scale: a KWD credit keeps its fils (10.123).
            const minor = /^\s*\d*\.?\d+\s*$/.test(amount)
              ? currencyMinor(amount, currencyCode)
              : 0;
            if (minor <= 0) {
              setError("Enter an amount greater than zero.");
              document.getElementById("new-credit-amount")?.focus();
              return;
            }
            setError(null);
            setSaving(true);
            try {
              await onSave({
                creditNumber,
                amount: formatCurrencyMinor(minor, currencyCode),
                currencyCode,
                date,
                description,
              });
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field">
                <label htmlFor="new-credit-number">Credit Note #</label>
                <input
                  id="new-credit-number"
                  className="input"
                  placeholder="Assigned automatically"
                  value={creditNumber}
                  onChange={(e) => setCreditNumber(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="req" htmlFor="new-credit-date">
                  Date
                </label>
                <DatePicker
                  id="new-credit-date"
                  required
                  value={date}
                  onChange={(v) => setDate(v)}
                />
              </div>
              <div className="field">
                <label className="req" htmlFor="new-credit-amount">
                  Amount
                </label>
                <DecimalInput
                  currency={currencyCode}
                  id="new-credit-amount"
                  className="input"
                  required
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "new-credit-amount-error" : undefined}
                  maxDecimals={moneyDecimals(currencyCode)}
                  value={amount}
                  onValueChange={(_, text) => setAmount(text)}
                />
              </div>
              <div className="field">
                <label htmlFor="new-credit-currency">Currency</label>
                <select
                  id="new-credit-currency"
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {currencyOptions(currencyCode, defaultCurrency).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field full">
                <label htmlFor="new-credit-description">Description / Notes</label>
                <input
                  id="new-credit-description"
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>
            {error && (
              <div
                id="new-credit-amount-error"
                role="alert"
                style={{ color: "var(--danger)", fontSize: 12.5, marginTop: 8 }}
              >
                {error}
              </div>
            )}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving…" : "Save Credit"}
            </button>
          </div>
        </form>
      </DialogBox>
    </ModalBackdrop>
  );
}

function NewRetainerModal({
  clientName,
  defaultCurrency,
  onClose,
  onSave,
}: {
  clientName: string;
  defaultCurrency: string;
  onClose: () => void;
  onSave: (ret: {
    title: string;
    amount: string;
    currencyCode: string;
    startDate: string;
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState(`Monthly Retainer — ${clientName}`);
  const today = useToday();
  const [amount, setAmount] = useState("");
  const [currencyCode, setCurrencyCode] = useState(defaultCurrency || defaultCurrencyFn());
  const [startDate, setStartDate] = useState(today);
  const [saving, setSaving] = useState(false);

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ width: 460 }}>
        <div className="modal-head">
          <h3>Set Up Retainer — {clientName}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              await onSave({ title, amount, currencyCode, startDate });
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="modal-body">
            <div className="field">
              <label className="req">Retainer Name</label>
              <input
                className="input"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="form-grid">
              <div className="field">
                <label className="req">Monthly Fee</label>
                <DecimalInput
                  currency={currencyCode}
                  className="input"
                  required
                  value={amount}
                  onValueChange={(_, text) => setAmount(text)}
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {currencyOptions(currencyCode, defaultCurrency).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="field">
              <label>Start Date</label>
              <DatePicker
                aria-label="Start Date"
                value={startDate}
                onChange={(v) => setStartDate(v)}
              />
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving…" : "Activate Retainer"}
            </button>
          </div>
        </form>
      </DialogBox>
    </ModalBackdrop>
  );
}
