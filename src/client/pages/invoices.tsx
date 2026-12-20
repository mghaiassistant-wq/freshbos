import { useEffect, useId, useMemo, useRef, useState } from "react";
import { tabUrl } from "../lib/tab-business";
import { LinkedAgreements } from "../components/linked-agreements";
import { paymentHistoryEntries } from "../lib/payment-history";
import type { PaymentForHistory } from "../lib/payment-history";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useEmailRequest } from "../lib/email-request";
import { ThankYouModal } from "../components/thank-you-modal";
import { useOpenNewParam } from "../lib/new-document-search";
import {
  Archive,
  Ban,
  ArrowLeft,
  Bell,
  Calendar,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  CreditCard,
  DollarSign,
  FileDown,
  FileEdit,
  FileText,
  FolderPlus,
  History,
  Info,
  Link2,
  Mail,
  Pause,
  Pencil,
  MessageSquare,
  Play,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Send,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  ApiError,
  apiGet,
  apiSend,
  clientNameMap,
  emailGreetingName,
  useCreateResource,
  useDeleteResource,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, GenericRow, InvoiceRow, PaymentRow, Raw } from "../lib/api";
import { fetchClientNames, useClientsByIds, useClientsNamed } from "../lib/client-picker";
import { ClientPicker } from "../components/client-picker";
import { Dropdown, Loading, StatusBadge } from "../components/ui";
import { DatePicker, FileButton } from "../components/inputs";
import {
  DocumentStatusBanner,
  ListTable as DataTable,
  NarrowRowSummary,
  OnboardingBanner,
  PaperDocumentSheet,
  useDocumentTaxNumbers,
  RecentCardsSection,
  RecentDocumentCard,
  SendEmailModal as FbSendEmailModal,
  assertEmailDelivered,
  emailErrorMessage,
} from "../components/kit";
import type {
  BulkAction,
  BulkSelection,
  ListColumn,
  ListServerQuery,
  RowAction,
} from "../components/kit";
import { duplicatedScheduleFields, invoiceScheduleRows } from "./documents/schedule";
import { paymentPrefill } from "./documents/payment-prefill";
import { buildZip } from "../../shared/zip";
import { depositSettingsOf, invoiceListStatus } from "../../shared/invoice-list";
import {
  moneyAmountProblem,
  applyCreditAmountProblem,
  applyCreditDefaultThousandths,
  fromThousandths,
  settleAmountText,
  roundMoney,
  settleDecimals,
  storedMoney,
  currencyMinor,
  formatCurrencyMinor,
  roundMinorToCurrency,
} from "../../shared/money";
import {
  AssignProjectModal,
  CURRENCIES,
  PaymentModal,
  amt,
  mapClientRowToPaperClient,
  mapRawLinesToPaperLines,
} from "./forms";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import {
  isOnlinePayment,
  hasRefundableLeft,
  isStripePayment,
  refundedLabel,
  RefundPaymentModal,
  useCanRefundPayments,
} from "../components/refund-payment-modal";
import { AutoPayBar, PayPalHoldBar } from "./saved-card";
import {
  ChargeCardMenuItem,
  ChargeCardModal,
  useCanChargeCard,
} from "../components/charge-card-modal";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { DocumentComments } from "./documents/comments";
import { fetchShareLink } from "./documents/share-link";
import {
  BulkAddPaymentsModal,
  bulkPaymentsSummary,
  BulkMarkPaidModal,
  ExportInvoicesModal,
} from "./documents/invoice-list-modals";
import {
  MAX_MARK_PAID,
  MAX_PRINT,
  apiLineFromPaper,
  badDebtLines,
  draftsToMarkSent,
  filterExport,
  hasAutomaticReminders,
  remindersScheduleText,
  remindersToTurnOn,
  invoicesPrintUrl,
  isDraftInvoice,
  sharedClient,
  invoiceDescription,
  invoiceHasBilledWork,
  invoicesForExport,
  markSentMessage,
} from "./documents/invoice-list";
import { canSendReminder, sendInvoiceReminder } from "./documents/reminders";
import { normalizeRemindersSettings } from "../../shared/late-payments";
import { useArchivedDocuments, useDocumentLifecycle } from "./documents/lifecycle";
import type { AllMatchingInvoices } from "./documents/lifecycle";
import type { HiddenView } from "./documents/lifecycle";
import { generateNowMessage } from "./documents/generate-now";
import type { GenerateNowResult } from "./documents/generate-now";
import {
  copiedDocumentFields,
  copiedInvoiceSettings,
  copyLines,
  depositStillDue,
  invoiceDeposit,
  documentStyle,
} from "./documents/line-taxes";
import { storedDocumentTotals } from "./documents/totals";
import { RECURRING_FREQUENCIES, frequencyCode } from "./documents/recurring-template";
import { frequencyLabel } from "./recurring-schedule";
import { NotFoundState, errorMessage, useRunAction } from "./documents/states";
import {
  documentAuditEvents,
  historyDate,
  emailHistoryText,
  createdAmount,
  recordChangeEvents,
  sortHistory,
  useCurrentUserName,
  useRecordChanges,
} from "./documents/history";
import { useBusinessProfile, useToday } from "../lib/business";
import {
  addDaysISO,
  currencyOptions,
  daysBetween,
  daysPastDue,
  formatMoneyWhole,
  sumByCurrency,
  totalsByCurrency,
} from "./documents/locale";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import { defaultCurrency, formatDate, money, moneyWithCode } from "../lib/format";
import { markInvoicePaid, recordBulkPayment } from "../lib/mark-paid";
import { availableCredits, creditLabel, overpaymentCreditFor } from "../lib/credits";
import {
  AGING_RANGES,
  agingRangeFor,
  invoicesFromTemplate,
  templateFilterLabel,
} from "../lib/invoice-search";
import { daysOverdue, receivableBalance, summarizeReceivables } from "../../shared/receivables";
import type { InvoiceBucket, InvoiceListSearch } from "../lib/invoice-search";
import { DecimalInput } from "../components/decimal-input";
import { DialogBox, ModalBackdrop } from "../components/form-bits";

// Only statuses displayStatus() can actually return.
const INVOICE_STATUSES = [
  "Outstanding",
  "Paid",
  "Partially Paid",
  "Deposit Paid",
  "Sent",
  "Viewed",
  "Draft",
  "Overdue",
];

function moneyCode(val: unknown, currency = defaultCurrency()): string {
  return moneyWithCode(amt(val), currency);
}

/** Downloads the invoices' PDFs: one PDF for one invoice, else a ZIP of them. */
async function downloadInvoicePdfs(rows: InvoiceRow[]) {
  const files = [];
  for (const inv of rows) {
    const res = await fetch(`/api/invoices/${encodeURIComponent(inv.sourceId)}/pdf?download=1`, {
      credentials: "same-origin",
    });
    if (!res.ok)
      throw new Error(`Invoice ${inv.invoiceNumber ?? inv.sourceId}: HTTP ${res.status}`);
    files.push({
      name: `Invoice-${inv.invoiceNumber ?? inv.sourceId}.pdf`,
      bytes: new Uint8Array(await res.arrayBuffer()),
    });
  }
  if (!files.length) return;
  const blob =
    files.length === 1
      ? new Blob([files[0].bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" })
      : new Blob([buildZip(files)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = files.length === 1 ? files[0].name : `Invoices-${files.length}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function postResourceAction<T = unknown>(
  resource: string,
  sourceId: string,
  action: string,
  body?: unknown,
): Promise<T> {
  return apiSend<T>(`/api/resources/${resource}/${sourceId}/actions/${action}`, "POST", body);
}

/** Due date for a duplicate: keeps the original payment term (issue-to-due days) counted from today. */
function duplicateDueDate(inv: InvoiceRow, today: string): string {
  const term = daysBetween(inv.createDate, inv.dueDate);
  return addDaysISO(today, term != null && term >= 0 ? term : 0);
}

/** Status shown for an invoice. `today` is the business-timezone date (YYYY-MM-DD) from useToday(). */
/**
 * The invoice's status, lowercased. A deleted invoice's status is "deleted"; the status it had
 * (and gets back on restore) is kept in v3Status, so the deleted list shows Draft, Sent…
 */
/** The status the list shows (src/shared/invoice-list.ts, which the server's list uses too). */
export function displayStatus(inv: InvoiceRow, today: string): string {
  return invoiceListStatus(inv, today, depositSettingsOf((inv.rawJson ?? {}) as Raw));
}

/** The status badge on invoice lists (Invoices, and a client's Invoices tab): Paid, Partially Paid, Draft, Viewed, Overdue or Sent. */
export function invoiceBadgeLabel(inv: InvoiceRow, today: string): string {
  const st = displayStatus(inv, today);
  const raw = (inv.rawJson ?? {}) as Raw;
  const rawSt = String(raw.display_status ?? inv.status ?? "").toLowerCase();
  if (st === "Paid" || st === "Partially Paid" || st === "Deposit Paid" || st === "Draft")
    return st;
  if (rawSt === "viewed") return "Viewed";
  return st === "Overdue" ? "Overdue" : "Sent";
}

type InvoiceListParams = {
  view: "active" | "archived" | "deleted";
  status?: string;
  client?: string;
  template?: string;
  currency?: string;
  from?: string;
  to?: string;
  bucket?: string;
  aging?: string;
  kpiCurrency: string;
};

/** What GET /api/invoices/list answers (src/server/ops/domain-list-pages.ts). */
type InvoicesPageData = {
  rows: InvoiceRow[];
  total: number;
  totals: { currency: string; overdue: number; outstanding: number; draft: number };
  currencies: string[];
  recent: InvoiceRow[];
};

const INVOICE_SORT_KEYS: Record<string, string> = {
  client: "client",
  dates: "dates",
  amount: "amount",
};

function invoicesListUrl(
  params: InvoiceListParams,
  table: ListServerQuery | null,
  opts: { all?: boolean } = {},
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
  if (table?.search) qs.set("q", table.search);
  const sort = table?.sortKey ? INVOICE_SORT_KEYS[table.sortKey] : undefined;
  if (sort) {
    qs.set("sort", sort);
    qs.set("dir", table?.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) qs.set("all", "1");
  else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `/api/invoices/list?${qs.toString()}`;
}

/** One page of the Invoices list, its cards and recent invoices, from the server. */
function useInvoicesPage(params: InvoiceListParams, table: ListServerQuery | null) {
  return useQuery({
    // Under ["resources", "invoices"], so every invoice change refreshes it.
    queryKey: ["resources", "invoices", "page", params, table],
    enabled: table !== null,
    queryFn: () =>
      apiGet<{ data: InvoicesPageData }>(invoicesListUrl(params, table)).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

export function InvoicesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const updateInvoice = useUpdateResource("invoices");
  const toast = useToast();
  const today = useToday();
  const business = useBusinessProfile();
  const lifecycle = useDocumentLifecycle("invoices");
  const run = useRunAction();
  // Filters live in the URL (validated by the route's validateSearch), so they can be linked to.
  const search = useSearch({ from: "/invoices" });
  const setSearch = (patch: Partial<InvoiceListSearch>) =>
    navigate({
      to: "/invoices",
      search: (prev: InvoiceListSearch) => {
        const next: Record<string, unknown> = { ...prev, ...patch };
        for (const key of Object.keys(next))
          if (next[key] === undefined || next[key] === "") delete next[key];
        return next as InvoiceListSearch;
      },
      replace: true,
    });
  // The archived or deleted list (FreshBooks: deleted documents can be viewed and restored), or
  // null for the active one. In the URL too, so Back and a link keep it.
  const hiddenView: HiddenView | null = search.view ?? null;
  const showArchived = hiddenView !== null;
  const setHiddenView = (view: HiddenView | null) => setSearch({ view: view ?? undefined });
  // The table's search, sort, page and page size (ListTable `urlState`).
  const tableUrlState = useMemo(
    () => ({ q: search.q, sort: search.sort, dir: search.dir, page: search.page, per: search.per }),
    [search.q, search.sort, search.dir, search.page, search.per],
  );

  // Empty until the user picks one, so the business currency applies once the profile has loaded.
  const kpiCurrency = (search.currency || business.currency || defaultCurrency()).toUpperCase();
  const setKpiCurrency = (currency: string) => setSearch({ currency: currency || undefined });
  const kpiBucketFilter: InvoiceBucket | "" = search.bucket ?? "";
  const setKpiBucketFilter = (bucket: InvoiceBucket | "") =>
    setSearch({ bucket: bucket || undefined, aging: undefined });
  const agingFilter = search.aging ?? "";
  const agingLabel = AGING_RANGES.find((r) => r.key === agingFilter)?.label ?? "";

  // Advanced Filters
  const statusFilter = INVOICE_STATUSES.find((st) => st.toLowerCase() === search.status) ?? "";
  const setStatusFilter = (status: string) =>
    setSearch({ status: status ? status.toLowerCase() : undefined });
  const clientFilter = search.client ?? "";
  const templateFilter = search.template ?? "";
  const filterTemplate = useResource<{
    profileNumber?: string | null;
    description?: string | null;
    clientSourceId?: string | null;
  }>("recurringProfiles", templateFilter || undefined);
  const setClientFilter = (client: string) => setSearch({ client: client || undefined });
  const currencyFilter = search.cur ?? "";
  const setCurrencyFilter = (cur: string) => setSearch({ cur: cur || undefined });
  const dateFrom = search.from ?? "";
  const setDateFrom = (from: string) => setSearch({ from: from || undefined });
  const dateTo = search.to ?? "";
  const setDateTo = (to: string) => setSearch({ to: to || undefined });

  // Modals
  const [paymentModalInv, setPaymentModalInv] = useState<InvoiceRow | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [bulkPaid, setBulkPaid] = useState<{ rows: InvoiceRow[]; clear: () => void } | null>(null);
  const [bulkPayments, setBulkPayments] = useState<{
    rows: InvoiceRow[];
    clear: () => void;
  } | null>(null);
  const [bulkAssign, setBulkAssign] = useState<{ rows: InvoiceRow[]; clear: () => void } | null>(
    null,
  );
  const [emailModalInv, setEmailModalInv] = useState<InvoiceRow | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);

  // The list is filtered, sorted and paged on the server (src/server/ops/domain-list-pages.ts),
  // with the same rules (src/shared/invoice-list.ts): never every invoice of large books.
  const [tableQuery, setTableQuery] = useState<ListServerQuery | null>(null);
  const listFilters: InvoiceListParams = {
    view: hiddenView ?? "active",
    status: statusFilter || undefined,
    client: clientFilter || undefined,
    template: templateFilter || undefined,
    currency: currencyFilter || undefined,
    from: dateFrom || undefined,
    to: dateTo || undefined,
    bucket: kpiBucketFilter || undefined,
    aging: agingFilter || undefined,
    kpiCurrency,
  };
  const invoicesPage = useInvoicesPage(listFilters, tableQuery);
  const pageData = invoicesPage.data;
  // Currencies offered in the KPI/filters: the business currency plus every currency actually used.
  const usedCurrencies = pageData?.currencies ?? [business.currency.toUpperCase()];
  const kpiTotals = pageData?.totals ?? { overdue: 0, outstanding: 0, draft: 0 };
  // A failed load shows a dash, never $0: zeros would read as "no invoices" (#523).
  const kpiMoney = (n: number) =>
    !pageData && invoicesPage.isError ? "—" : formatMoneyWhole(n, kpiCurrency, business.locale);
  const recent = pageData?.recent ?? [];
  const pageRows = pageData?.rows ?? [];
  // The clients of the invoices on screen only (#492).
  const screenClients = useClientsByIds(
    [...pageRows, ...recent, ...(bulkPayments?.rows ?? []), emailModalInv].map(
      (i) => i?.clientSourceId,
    ),
  );
  const names = useMemo(() => clientNameMap(screenClients.data), [screenClients.data]);
  const clientMap = useMemo(
    () => new Map((screenClients.data ?? []).map((c) => [c.sourceId, c as ClientRow])),
    [screenClients.data],
  );
  /** Every invoice matching the filters, as the few fields the list keeps (select all, export). */
  const allMatching = (
    view: "active" | "archived" | "deleted" = "active",
    filters: InvoiceListParams = listFilters,
    table: ListServerQuery | null = tableQuery,
  ) =>
    apiGet<{ data: { rows: InvoiceRow[] } }>(
      invoicesListUrl({ ...filters, view }, table, { all: true }),
    ).then((r) => r.data.rows);
  /**
   * "Every matching invoice" for POST /api/invoices/bulk: the list's filters as GET
   * /api/invoices/list takes them (the server matches them again), the count, the ones unticked.
   */
  const allMatchingBody = (selection: BulkSelection): AllMatchingInvoices | undefined => {
    if (!selection.allMatching) return undefined;
    const qs = new URLSearchParams(
      invoicesListUrl(selection.filters as InvoiceListParams, {
        ...selection.query,
        page: 1,
        pageSize: 1,
      }).split("?")[1],
    );
    const filters: Record<string, unknown> = {};
    for (const [k, v] of qs) if (k !== "offset" && k !== "limit") filters[k] = v;
    return { filters, total: selection.total, excluded: selection.excluded };
  };

  // One copy per click: a second click (or a double click) while the first is saving does nothing.
  const [duplicating, setDuplicating] = useState(false);
  const duplicate = async (i: InvoiceRow) => {
    if (duplicating) return;
    setDuplicating(true);
    try {
      await duplicateInvoice(i);
    } finally {
      setDuplicating(false);
    }
  };
  const duplicateInvoice = (i: InvoiceRow) =>
    run(async () => {
      const raw = (i.rawJson ?? {}) as Raw;
      const lines = copyLines(raw.lines);
      const created = await createInvoice.mutateAsync({
        clientSourceId: i.clientSourceId,
        currencyCode: i.currencyCode ?? defaultCurrency(),
        createDate: today,
        dueDate: duplicateDueDate(i, today),
        status: "draft",
        lines,
        description: invoiceDescription(i),
        notes: raw.notes,
        terms: raw.terms,
        ...copiedDocumentFields(i, raw),
        ...copiedInvoiceSettings(i, raw),
        ...duplicatedScheduleFields(raw, i.createDate, today),
      });
      toast(`Duplicated invoice ${i.invoiceNumber ?? i.sourceId}`, "success");
      if (created.data?.sourceId) {
        navigate({
          to: "/invoices/$invoiceId",
          params: (p) => ({ ...p, invoiceId: created.data.sourceId }),
        });
      }
    }, "Couldn't duplicate the invoice");

  const shareRowLink = async (inv: InvoiceRow) => {
    try {
      const link = await fetchShareLink("invoices", inv.sourceId);
      await navigator.clipboard.writeText(link);
      toast("Share link copied to the clipboard", "success");
    } catch (err) {
      toast(`Couldn't create a share link: ${errorMessage(err)}`, "error");
    }
  };

  // FreshBooks' row ••• menu: Print, Send by Email, Mark as Sent, Download PDF, Share via Link.
  const rowMenuActions: RowAction<InvoiceRow>[] = [
    {
      label: "Print",
      icon: <Printer size={14} />,
      onClick: (inv) => window.open(invoicesPrintUrl([inv.sourceId]), "_blank", "noopener"),
    },
    {
      label: "Mark as Sent",
      icon: <CheckCircle size={14} />,
      isVisible: (inv) => isDraftInvoice(inv) && (inv.visibilityState ?? 0) === 0,
      onClick: (inv) =>
        void run(async () => {
          await updateInvoice.mutateAsync({
            sourceId: inv.sourceId,
            body: { status: "sent", displayStatus: "sent" },
          });
          toast(`Marked invoice ${inv.invoiceNumber ?? inv.sourceId} as sent`, "success");
        }, "Couldn't mark the invoice as sent"),
    },
    {
      label: "Download PDF",
      icon: <FileDown size={14} />,
      onClick: (inv) =>
        void downloadInvoicePdfs([inv]).catch((err: unknown) =>
          toast(`Couldn't download the PDF: ${errorMessage(err)}`, "error"),
        ),
    },
    {
      label: "Share via Link",
      icon: <Link2 size={14} />,
      onClick: (inv) => void shareRowLink(inv),
    },
  ];

  const bulkActions: BulkAction<InvoiceRow>[] = [
    {
      // FreshBooks: Bulk Actions → Edit and Duplicate, for one checked invoice.
      label: "Edit",
      icon: <FileEdit size={13} />,
      isVisible: (rows) => rows.length === 1 && (rows[0].visibilityState ?? 0) === 0,
      onClick: ([inv]) =>
        void navigate({
          to: "/invoices/$invoiceId/edit",
          params: (p) => ({ ...p, invoiceId: inv.sourceId }),
        }),
    },
    {
      label: "Duplicate",
      icon: <Copy size={13} />,
      isVisible: (rows) => rows.length === 1,
      onClick: ([inv], clearSelection) => {
        clearSelection();
        void duplicate(inv);
      },
    },
    {
      // FreshBooks: Bulk Actions → Send by Email, each invoice to its client with the default email.
      label: "Send by Email",
      icon: <Mail size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        const sendable = selectedRows.filter((inv) => (inv.visibilityState ?? 0) === 0);
        if (sendable.length === 0) {
          toast("Archived and deleted invoices can't be sent", "default");
          return;
        }
        if (
          !window.confirm(
            `Email ${sendable.length} invoice(s) to their clients with your default invoice email?`,
          )
        )
          return;
        const failed: string[] = [];
        let done = 0;
        for (const inv of sendable) {
          try {
            const res = await postResourceAction("invoices", inv.sourceId, "send_by_email", {
              clientSourceId: inv.clientSourceId,
            });
            assertEmailDelivered(res);
            done++;
          } catch (err) {
            failed.push(`${inv.invoiceNumber ?? inv.sourceId}: ${emailErrorMessage(err)}`);
          }
        }
        if (failed.length)
          toast(`Sent ${done} of ${sendable.length}. Not sent: ${failed.join("; ")}`, "error");
        else toast(`Sent ${done} invoice(s)`, "success");
        if (done) clearSelection();
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
        qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      },
    },
    {
      // FreshBooks: Bulk Actions → Download PDF. Several invoices come as one ZIP of PDFs.
      label: "Download PDFs",
      icon: <FileDown size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        try {
          await downloadInvoicePdfs(selectedRows);
          clearSelection();
        } catch (err) {
          toast(`Couldn't download the PDFs: ${errorMessage(err)}`, "error");
        }
      },
    },
    {
      label: "Mark as Sent",
      icon: <Send size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        // Only active drafts: a Viewed, paid or overdue invoice keeps its status (FreshBooks does the
        // same), and archived or deleted invoices are read-only (#242).
        const { drafts, skipped } = draftsToMarkSent(selectedRows);
        if (drafts.length === 0) {
          toast("Only active draft invoices can be marked as sent", "default");
          return;
        }
        let done = 0;
        try {
          for (const inv of drafts) {
            await updateInvoice.mutateAsync({
              sourceId: inv.sourceId,
              body: { status: "sent", displayStatus: "sent" },
            });
            done++;
          }
          toast(markSentMessage(done, skipped), "success");
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${drafts.length} as sent, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      },
    },
    {
      // FreshBooks: Bulk Actions → Send Reminder, to each invoice's client.
      label: "Send Reminder",
      icon: <Bell size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        const due = selectedRows.filter(canSendReminder);
        if (due.length === 0) {
          toast("Reminders only go out for sent invoices with something outstanding", "default");
          return;
        }
        if (!window.confirm(`Email a payment reminder for ${due.length} invoice(s)?`)) return;
        let done = 0;
        try {
          for (const inv of due) {
            await sendInvoiceReminder(inv.sourceId);
            done++;
          }
          const skipped = selectedRows.length - due.length;
          toast(
            `Sent ${done} reminder(s)${skipped ? `; skipped ${skipped} draft or paid invoice(s)` : ""}`,
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Sent ${done} of ${due.length} reminder(s), then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      },
    },
    {
      label: "Mark as Paid",
      icon: <CheckCircle size={13} />,
      onClick: (selectedRows, clearSelection) => {
        // Marking as paid records a payment for the outstanding balance; the server recomputes the
        // invoice's paid/outstanding/status from its payments. FreshBooks: up to 30 at once, with a
        // date and method.
        const unpaid = selectedRows.filter((inv) => Number(inv.outstanding ?? inv.amount ?? 0) > 0);
        if (unpaid.length === 0) {
          toast("The selected invoices have nothing outstanding", "default");
          return;
        }
        if (unpaid.length > MAX_MARK_PAID) {
          toast(`Mark up to ${MAX_MARK_PAID} invoices as paid at once`, "default");
          return;
        }
        setBulkPaid({ rows: unpaid, clear: clearSelection });
      },
    },
    {
      // FreshBooks' bulk payments: one date, type and notes for all (or each its own), and an
      // amount per invoice starting at its balance.
      label: "Add Payments",
      icon: <CreditCard size={13} />,
      onClick: (selectedRows, clearSelection) => {
        const unpaid = selectedRows.filter((inv) => Number(inv.outstanding ?? inv.amount ?? 0) > 0);
        if (unpaid.length === 0) {
          toast("The selected invoices have nothing outstanding", "default");
          return;
        }
        if (unpaid.length > MAX_MARK_PAID) {
          toast(`Add payments to up to ${MAX_MARK_PAID} invoices at once`, "default");
          return;
        }
        setBulkPayments({ rows: unpaid, clear: clearSelection });
      },
    },
    {
      // FreshBooks: Bulk Actions → Print, up to 50 invoices.
      label: "Print",
      icon: <Printer size={13} />,
      onClick: (selectedRows) => {
        if (selectedRows.length > MAX_PRINT) {
          toast(`Print up to ${MAX_PRINT} invoices at once`, "default");
          return;
        }
        window.open(invoicesPrintUrl(selectedRows.map((r) => r.sourceId)), "_blank", "noopener");
      },
    },
    {
      // FreshBooks: Bulk Actions → Assign to Project, for one client's invoices.
      label: "Assign to Project",
      icon: <FolderPlus size={13} />,
      onClick: (selectedRows, clearSelection) => {
        if (selectedRows.some((r) => (r.visibilityState ?? 0) !== 0)) {
          toast("Archived and deleted invoices can't be assigned to a project", "default");
          return;
        }
        if (!sharedClient(selectedRows)) {
          toast(
            "Choose invoices for one client: they can only go on that client's projects",
            "default",
          );
          return;
        }
        setBulkAssign({ rows: selectedRows, clear: clearSelection });
      },
    },
    ...(showArchived
      ? [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            onClick: async (
              selectedRows: InvoiceRow[],
              clearSelection: () => void,
              selection: BulkSelection,
            ) => {
              if (await lifecycle.restore(selectedRows, allMatchingBody(selection)))
                clearSelection();
            },
          },
        ]
      : [
          {
            label: "Archive",
            icon: <Archive size={13} />,
            onClick: async (
              selectedRows: InvoiceRow[],
              clearSelection: () => void,
              selection: BulkSelection,
            ) => {
              if (await lifecycle.archive(selectedRows, allMatchingBody(selection)))
                clearSelection();
            },
          },
        ]),
    {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: async (selectedRows, clearSelection, selection) => {
        if (await lifecycle.remove(selectedRows, allMatchingBody(selection))) clearSelection();
      },
    },
  ];

  const columns: ListColumn<InvoiceRow>[] = [
    {
      key: "client",
      header: "Client / Invoice Number",
      width: "25%",
      sortable: true,
      sortValue: (i: InvoiceRow) => names.get(i.clientSourceId ?? "") ?? "",
      render: (i: InvoiceRow) => {
        const raw = (i.rawJson ?? {}) as Raw;
        const cName =
          names.get(i.clientSourceId ?? "") ||
          (raw.current_organization as string) ||
          (raw.organization as string) ||
          "—";
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 600, color: "var(--text)" }}>
              {cName}
            </div>
            <div className="cell-sub">
              {i.invoiceNumber ?? i.sourceId}
              {/* Archived invoices still owed show in the Outstanding/aging drill-down (#242). */}
              {(i.visibilityState ?? 0) === 2 && !showArchived && (
                <span style={{ marginLeft: 6 }}>
                  <StatusBadge status="Archived" />
                </span>
              )}
            </div>
            <NarrowRowSummary>
              <span>{moneyCode(i.amount, i.currencyCode ?? defaultCurrency())}</span>
              <StatusBadge status={invoiceBadgeLabel(i, today)} />
            </NarrowRowSummary>
          </div>
        );
      },
    },
    {
      key: "desc",
      header: "Description",
      width: "33%",
      render: (i: InvoiceRow) => {
        const d = invoiceDescription(i);
        return (
          <div
            className="cell-sub"
            style={{
              color: "var(--text)",
              fontSize: 13,
              display: "block",
              maxWidth: 340,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {d || "—"}
          </div>
        );
      },
    },
    {
      key: "dates",
      header: "Issued Date / Due Date",
      width: "20%",
      sortable: true,
      sortValue: (i: InvoiceRow) => i.createDate ?? "",
      render: (i: InvoiceRow) => {
        const st = displayStatus(i, today);
        const daysOverdue = st === "Overdue" ? daysPastDue(i.dueDate || i.createDate, today) : 0;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 400 }}>
              {formatDate(i.createDate)}
            </div>
            {daysOverdue > 0 ? (
              <div
                className="cell-sub"
                style={{ color: "var(--danger)", fontSize: 12, fontWeight: 500 }}
              >
                Due {daysOverdue} {daysOverdue === 1 ? "day" : "days"} ago
              </div>
            ) : i.dueDate ? (
              <div className="cell-sub">Due {formatDate(i.dueDate)}</div>
            ) : (
              <div className="cell-sub">Due on receipt</div>
            )}
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      width: "22%",
      num: true,
      sortable: true,
      sortValue: (i: InvoiceRow) => Number(i.amount ?? 0),
      render: (i: InvoiceRow) => {
        const badgeLabel = invoiceBadgeLabel(i, today);
        return (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 700, color: "var(--text)" }}>
              {moneyCode(i.amount, i.currencyCode ?? defaultCurrency())}
            </div>
            <div className="cell-sub" style={{ marginTop: 2 }}>
              <StatusBadge status={badgeLabel} />
            </div>
          </div>
        );
      },
    },
  ];

  const toggleKpiBucket = (bucket: "overdue" | "outstanding" | "draft") => {
    setKpiBucketFilter(kpiBucketFilter === bucket ? "" : bucket);
  };

  return (
    <>
      {/* Page header */}
      <div
        className="page-head"
        style={{
          display: "grid",
          gridTemplateColumns: "1fr auto 1fr",
          alignItems: "center",
          marginBottom: 20,
        }}
      >
        <h1 style={{ margin: 0 }}>Invoices</h1>
        <div />
        <div className="actions" style={{ justifySelf: "end" }}>
          <Dropdown label="More Actions">
            <button onClick={() => setShowImportModal(true)}>
              <Upload size={15} /> Import Invoices
            </button>
            <button onClick={() => setShowExport(true)}>
              <FileDown size={15} /> Export Invoices
            </button>
            <button onClick={() => navigate({ to: "/recurring-templates" })}>
              <RefreshCw size={15} /> Recurring Templates
            </button>
            <button onClick={() => navigate({ to: "/retainers" })}>
              <Calendar size={15} /> Retainers
            </button>
          </Dropdown>
          <Link
            to="/invoices/new"
            className="btn primary"
            style={{ fontWeight: 600, padding: "9px 18px" }}
          >
            New Invoice
          </Link>
        </div>
      </div>

      {
        <>
          {/* 3-Column Currency-Scoped KPI Strip */}
          <div style={{ marginBottom: 24 }}>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 13,
                  fontWeight: 600,
                  color: "var(--accent)",
                  cursor: "pointer",
                }}
              >
                <span>in</span>
                <select
                  value={kpiCurrency}
                  onChange={(e) => setKpiCurrency(e.target.value)}
                  aria-label="KPI Currency"
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--accent)",
                    fontWeight: 700,
                    fontSize: 13,
                    cursor: "pointer",
                  }}
                >
                  {usedCurrencies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                textAlign: "center",
                padding: "8px 0 14px",
              }}
            >
              <button
                type="button"
                onClick={() => toggleKpiBucket("overdue")}
                style={{
                  background: kpiBucketFilter === "overdue" ? "var(--accent-soft)" : "transparent",
                  border: "none",
                  borderRadius: 8,
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    fontSize: "clamp(20px, 6vw, 30px)",
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    overflowWrap: "anywhere",
                  }}
                >
                  {kpiMoney(kpiTotals.overdue)}
                </div>
                <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 4 }}>
                  overdue
                </div>
              </button>

              <button
                type="button"
                onClick={() => toggleKpiBucket("outstanding")}
                style={{
                  background:
                    kpiBucketFilter === "outstanding" ? "var(--accent-soft)" : "transparent",
                  border: "none",
                  borderRadius: 8,
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    fontSize: "clamp(20px, 6vw, 30px)",
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    overflowWrap: "anywhere",
                  }}
                >
                  {kpiMoney(kpiTotals.outstanding)}
                </div>
                <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 4 }}>
                  total outstanding
                </div>
              </button>

              <button
                type="button"
                onClick={() => toggleKpiBucket("draft")}
                style={{
                  background: kpiBucketFilter === "draft" ? "var(--accent-soft)" : "transparent",
                  border: "none",
                  borderRadius: 8,
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    fontSize: "clamp(20px, 6vw, 30px)",
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    overflowWrap: "anywhere",
                  }}
                >
                  {kpiMoney(kpiTotals.draft)}
                </div>
                <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 4 }}>
                  in draft
                </div>
              </button>
            </div>
          </div>

          {/* Recently Updated 4-Card Strip */}
          {recent.length > 0 && (
            <RecentCardsSection title="Recently Updated">
              {recent.map((inv) => {
                const raw = (inv.rawJson ?? {}) as Raw;
                const clientObj = clientMap.get(inv.clientSourceId ?? "");
                const orgName =
                  clientObj?.organization ||
                  names.get(inv.clientSourceId ?? "") ||
                  (raw.current_organization as string) ||
                  "—";
                const contactFull = [
                  clientObj?.firstName ?? (raw.fname as string),
                  clientObj?.lastName ?? (raw.lname as string),
                ]
                  .filter(Boolean)
                  .join(" ");
                const st = displayStatus(inv, today);
                const rawSt = String(raw.display_status ?? inv.status ?? "").toLowerCase();
                const cardStatusLabel =
                  st === "Paid"
                    ? "Paid"
                    : st === "Draft"
                      ? "Draft"
                      : rawSt === "viewed"
                        ? "Viewed"
                        : st === "Overdue"
                          ? "Overdue"
                          : "Sent";

                return (
                  <RecentDocumentCard
                    key={inv.sourceId}
                    documentNumber={inv.invoiceNumber ?? inv.sourceId}
                    clientName={orgName}
                    contactName={contactFull && contactFull !== orgName ? contactFull : undefined}
                    issueDate={formatDate(inv.createDate)}
                    amountFormatted={moneyCode(inv.amount, inv.currencyCode ?? defaultCurrency())}
                    status={cardStatusLabel}
                    onClick={() =>
                      navigate({
                        to: "/invoices/$invoiceId",
                        params: (p) => ({ ...p, invoiceId: inv.sourceId }),
                      })
                    }
                  />
                );
              })}
            </RecentCardsSection>
          )}

          {templateFilter ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <span className="badge blue">
                Invoices from recurring template{" "}
                {templateFilterLabel(
                  templateFilter,
                  filterTemplate.data?.data,
                  names.get(filterTemplate.data?.data?.clientSourceId ?? ""),
                )}
              </span>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setSearch({ template: undefined })}
              >
                Show all invoices
              </button>
            </div>
          ) : null}

          {/* Active KPI Filter Pill if toggled */}
          {(kpiBucketFilter || agingFilter) && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <span className="badge blue">
                Filtered by: {agingFilter ? `${agingLabel} overdue` : kpiBucketFilter.toUpperCase()}{" "}
                ({kpiCurrency})
              </span>
              <button type="button" className="btn ghost sm" onClick={() => setKpiBucketFilter("")}>
                Clear filter
              </button>
            </div>
          )}

          {/* All Invoices Table */}
          <DataTable<InvoiceRow>
            title={
              hiddenView === "deleted"
                ? "Deleted Invoices"
                : hiddenView === "archived"
                  ? "Archived Invoices"
                  : "All Invoices"
            }
            onQuickAdd={() => navigate({ to: "/invoices/new" })}
            rows={pageRows}
            columns={columns}
            rowKey={(i) => i.sourceId}
            loading={invoicesPage.isLoading}
            loadError={pageData ? undefined : invoicesPage.error}
            onRetry={() => void invoicesPage.refetch()}
            server={{
              total: pageData?.total ?? 0,
              onQueryChange: setTableQuery,
              selectAll: () => allMatching(hiddenView ?? "active"),
              // A filter change is a new list: Select all no longer applies (QA R6 bug 1). The
              // cards' currency as the URL has it: the business currency arriving isn't a change.
              filters: { ...listFilters, kpiCurrency: search.currency },
            }}
            urlState={{
              values: tableUrlState,
              onChange: (next) =>
                setSearch({
                  q: next.q,
                  sort: next.sort,
                  dir: next.dir,
                  page: next.page,
                  per: next.per,
                }),
            }}
            emptyMessage={
              hiddenView
                ? `No ${hiddenView} invoices.`
                : tableQuery?.search ||
                    Object.entries(tableQuery?.filters ?? {}).some(([, v]) => v) ||
                    statusFilter ||
                    clientFilter ||
                    templateFilter ||
                    currencyFilter ||
                    dateFrom ||
                    dateTo ||
                    kpiBucketFilter ||
                    agingFilter
                  ? undefined
                  : "No invoices yet. Click + to create your first invoice."
            }
            onRowClick={(i) =>
              navigate({
                to: "/invoices/$invoiceId",
                params: (p) => ({ ...p, invoiceId: i.sourceId }),
              })
            }
            selectable={true}
            bulkActions={
              hiddenView === "deleted"
                ? bulkActions.filter((a) => a.label === "Restore")
                : bulkActions
            }
            searchPlaceholder="Search"
            advancedSearchContent={
              <div>
                <div
                  className="adv-grid"
                  style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 12 }}
                >
                  <div className="field">
                    <label htmlFor="invoice-adv-status">Status</label>
                    <select
                      id="invoice-adv-status"
                      className="select"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                    >
                      <option value="">All Statuses</option>
                      {INVOICE_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="invoice-client-filter">Client</label>
                    <ClientPicker
                      id="invoice-client-filter"
                      includeArchived
                      value={clientFilter}
                      options={[{ value: "", label: "All Clients" }]}
                      onChange={(v) => setClientFilter(v)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="invoice-adv-currency">Currency</label>
                    <select
                      id="invoice-adv-currency"
                      className="select"
                      value={currencyFilter}
                      onChange={(e) => setCurrencyFilter(e.target.value)}
                    >
                      <option value="">All Currencies</option>
                      {usedCurrencies.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Issued Date From</label>
                    <DatePicker
                      aria-label="Issued Date From"
                      value={dateFrom}
                      onChange={(v) => setDateFrom(v)}
                    />
                  </div>
                  <div className="field">
                    <label>Issued Date To</label>
                    <DatePicker
                      aria-label="Issued Date To"
                      value={dateTo}
                      onChange={(v) => setDateTo(v)}
                    />
                  </div>
                </div>
                <div className="toolbar" style={{ marginTop: 12, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setSearch({
                        cur: undefined,
                        status: undefined,
                        client: undefined,
                        from: undefined,
                        to: undefined,
                        bucket: undefined,
                        aging: undefined,
                      });
                    }}
                  >
                    Reset all
                  </button>
                </div>
              </div>
            }
            onEditRow={(i) =>
              navigate({
                to: "/invoices/$invoiceId/edit",
                params: (p) => ({ ...p, invoiceId: i.sourceId }),
              })
            }
            onDuplicateRow={(i) => duplicate(i)}
            onAddPaymentRow={hiddenView === "deleted" ? undefined : (i) => setPaymentModalInv(i)}
            onArchiveRow={showArchived ? undefined : (i) => void lifecycle.archive([i])}
            onDeleteRow={hiddenView === "deleted" ? undefined : (i) => void lifecycle.remove([i])}
            moreRowActions={[
              {
                // Only active invoices can be sent: archived ones (in the archived view, or an
                // Outstanding/aging drill-down) are read-only until unarchived (#242).
                label: "Send by Email",
                icon: <Send size={14} />,
                isVisible: (i) => (i.visibilityState ?? 0) === 0,
                onClick: (i) => setEmailModalInv(i),
              },
              ...(hiddenView === "deleted" ? [] : rowMenuActions),
              ...(showArchived
                ? [
                    {
                      label: "Restore",
                      icon: <RotateCcw size={14} />,
                      onClick: (i: InvoiceRow) => void lifecycle.restore([i]),
                    },
                  ]
                : []),
            ]}
            resourceLabel="Invoices"
            // Rows are already split into active / archived lists here.
            getVisibilityState={() => 0}
            showArchivedToggle={false}
          />
          <div style={{ textAlign: "center", margin: "14px 0 8px" }}>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setHiddenView(showArchived ? null : "archived")}
            >
              {showArchived ? "Back to active invoices" : "View archived invoices"}
            </button>
            {!showArchived && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setHiddenView("deleted")}
              >
                View deleted invoices
              </button>
            )}
          </div>
        </>
      }

      {showExport && (
        <ExportInvoicesModal
          today={today}
          currencies={usedCurrencies}
          defaultCurrency={business.currency}
          onClose={() => setShowExport(false)}
          onExport={async (opts) => {
            const everyFilter = { kpiCurrency, view: "active" as const };
            const [active, archivedRows] = await Promise.all([
              allMatching("active", everyFilter, null),
              allMatching("archived", everyFilter, null),
            ]);
            const rows = filterExport(invoicesForExport(active, archivedRows), {
              ...opts,
              defaultCurrency: defaultCurrency(),
            });
            const exportNames = await fetchClientNames(rows.map((r) => r.invoice.clientSourceId));
            exportCsv(
              `invoices-${opts.currency}-${opts.from}-to-${opts.to}`,
              rows.map(({ invoice: i, archived: isArchived }) => ({
                number: i.invoiceNumber,
                client: exportNames.get(i.clientSourceId ?? "") ?? "",
                description: invoiceDescription(i),
                issued: i.createDate,
                due: i.dueDate,
                amount: i.amount,
                outstanding: i.outstanding,
                currency: i.currencyCode ?? defaultCurrency(),
                status: displayStatus(i, today),
                archived: isArchived ? "Yes" : "No",
              })),
            );
            setShowExport(false);
            toast(`Exported ${rows.length} invoice(s) to CSV`, "success");
          }}
        />
      )}

      {bulkPaid && (
        <BulkMarkPaidModal
          count={bulkPaid.rows.length}
          today={today}
          issueDates={bulkPaid.rows.map((r) => r.createDate)}
          onClose={() => setBulkPaid(null)}
          onConfirm={async ({ date, method }) => {
            const unpaid = bulkPaid.rows;
            let done = 0;
            let alreadyPaid = 0;
            try {
              for (const inv of unpaid) {
                // What each invoice owes now, not what the list loaded (#360).
                const result = await markInvoicePaid(apiSend, inv, {
                  date,
                  type: method,
                  note: "Marked as paid",
                });
                if (result.status === "paid") done++;
                else alreadyPaid++;
              }
              toast(
                `Recorded payments for ${done} invoice(s)${alreadyPaid ? `; ${alreadyPaid} already paid` : ""}`,
                "success",
              );
              bulkPaid.clear();
            } catch (err) {
              toast(
                `Recorded ${done} of ${unpaid.length} payment(s), then failed: ${errorMessage(err)}`,
                "error",
              );
            }
            setBulkPaid(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            qc.invalidateQueries({ queryKey: ["resources", "payments"] });
          }}
        />
      )}

      {bulkPayments && (
        <BulkAddPaymentsModal
          today={today}
          rows={bulkPayments.rows.map((i) => {
            const raw = (i.rawJson ?? {}) as Raw;
            return {
              sourceId: i.sourceId,
              label: `Invoice ${i.invoiceNumber ?? i.sourceId}`,
              clientName:
                names.get(i.clientSourceId ?? "") ||
                (raw.current_organization as string) ||
                (raw.organization as string) ||
                "—",
              currencyCode: i.currencyCode ?? defaultCurrency(),
              outstanding: String(i.outstanding ?? i.amount ?? "0"),
              issueDate: i.createDate,
            };
          })}
          onClose={() => setBulkPayments(null)}
          onConfirm={async ({ entries, sendClientNotification }) => {
            const byId = new Map(bulkPayments.rows.map((r) => [r.sourceId, r]));
            const paid: string[] = [];
            const skipped: string[] = [];
            const moved: string[] = [];
            const failed: string[] = [];
            // Every row is tried, and the toast names what happened to each (#427): one invoice
            // that fails (deleted since the list loaded, say) doesn't stop the others.
            for (const entry of entries) {
              const inv = byId.get(entry.sourceId)!;
              const label = inv.invoiceNumber ?? inv.sourceId;
              try {
                const result = await recordBulkPayment(apiSend, inv, {
                  ...entry,
                  sendClientNotification,
                });
                if (result.status === "paid") paid.push(label);
                else if (result.status === "already_paid") skipped.push(label);
                else
                  moved.push(
                    `${label} (now ${money(result.outstanding, inv.currencyCode ?? defaultCurrency())})`,
                  );
              } catch (err) {
                failed.push(`${label} (${errorMessage(err)})`);
              }
            }
            toast(
              bulkPaymentsSummary({ paid, skipped, moved, failed }),
              moved.length || failed.length ? "error" : "success",
            );
            if (!moved.length && !failed.length) bulkPayments.clear();
            setBulkPayments(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            qc.invalidateQueries({ queryKey: ["resources", "payments"] });
            qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
          }}
        />
      )}

      {bulkAssign && (
        <AssignProjectModal
          clientSourceId={sharedClient(bulkAssign.rows)}
          billedWork={bulkAssign.rows.some((i) =>
            invoiceHasBilledWork((((i.rawJson ?? {}) as Raw).lines as Raw[] | undefined) ?? []),
          )}
          onClose={() => setBulkAssign(null)}
          onAssign={async (projectId) => {
            let done = 0;
            try {
              for (const inv of bulkAssign.rows) {
                await updateInvoice.mutateAsync({
                  sourceId: inv.sourceId,
                  body: { projectSourceId: projectId },
                });
                done++;
              }
              toast(
                projectId
                  ? `Assigned ${done} invoice(s) to the project`
                  : `Removed ${done} invoice(s) from their project`,
                "success",
              );
              bulkAssign.clear();
            } catch (err) {
              toast(
                `Updated ${done} of ${bulkAssign.rows.length}, then failed: ${errorMessage(err)}`,
                "error",
              );
            }
            setBulkAssign(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
          }}
        />
      )}

      {/* Row-level Add Payment Modal */}
      {paymentModalInv && (
        <PaymentModal
          invoiceSourceId={paymentModalInv.sourceId}
          clientSourceId={paymentModalInv.clientSourceId}
          currency={paymentModalInv.currencyCode ?? defaultCurrency()}
          outstanding={Number(paymentModalInv.outstanding ?? paymentModalInv.amount ?? 0)}
          prefill={paymentPrefill({
            rawJson: paymentModalInv.rawJson,
            lines: mapRawLinesToPaperLines((paymentModalInv.rawJson ?? {}) as Raw),
            amount: paymentModalInv.amount,
            outstanding: paymentModalInv.outstanding,
            today,
            currency: paymentModalInv.currencyCode,
          })}
          onClose={() => {
            setPaymentModalInv(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            qc.invalidateQueries({ queryKey: ["resources", "payments"] });
          }}
        />
      )}

      {/* Row-level Send Email Modal */}
      {emailModalInv && (
        <FbSendEmailModal
          open={true}
          onClose={() => setEmailModalInv(null)}
          documentType="Invoice"
          documentNumber={emailModalInv.invoiceNumber ?? emailModalInv.sourceId}
          recipientEmail={clientMap.get(emailModalInv.clientSourceId ?? "")?.email ?? ""}
          clientSourceId={emailModalInv.clientSourceId}
          recipientName={emailGreetingName(clientMap.get(emailModalInv.clientSourceId ?? ""))}
          language={clientMap.get(emailModalInv.clientSourceId ?? "")?.language}
          amountFormatted={moneyCode(
            emailModalInv.amount,
            emailModalInv.currencyCode ?? defaultCurrency(),
          )}
          amount={emailModalInv.amount}
          currencyCode={emailModalInv.currencyCode ?? defaultCurrency()}
          onSent={async ({ to, cc, subject, message, attachPdf }) => {
            const sendRes = await postResourceAction(
              "invoices",
              emailModalInv.sourceId,
              "send_by_email",
              {
                to,
                cc,
                subject,
                message,
                attachPdf,
              },
            );
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            return sendRes;
          }}
        />
      )}

      {/* CSV Import Modal */}
      {showImportModal && (
        <ImportInvoicesCsvModal
          onClose={() => setShowImportModal(false)}
          onImported={() => {
            setShowImportModal(false);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
          }}
        />
      )}
    </>
  );
}

type CsvImportRow = {
  line: number;
  clientName: string;
  client?: ClientRow;
  description: string;
  amount: number;
  currency: string;
  dueDate: string;
  problem?: string;
};

const CSV_COLUMNS: Array<{
  key: "client" | "description" | "amount" | "currency" | "dueDate";
  label: string;
  aliases: string[];
}> = [
  {
    key: "client",
    label: "Client",
    aliases: ["client", "client name", "organization", "company", "customer"],
  },
  {
    key: "description",
    label: "Description",
    aliases: ["description", "item", "line", "details", "memo"],
  },
  { key: "amount", label: "Amount", aliases: ["amount", "total", "price", "unit cost"] },
  { key: "currency", label: "Currency", aliases: ["currency", "currency code", "cur"] },
  { key: "dueDate", label: "Due date", aliases: ["duedate", "due date", "due", "due_date"] },
];

function guessColumn(headers: string[], aliases: string[]): string {
  const norm = (v: string) => v.trim().toLowerCase().replaceAll(/[_-]+/g, " ");
  return headers.find((h) => aliases.includes(norm(h))) ?? "";
}

function ImportInvoicesCsvModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const toast = useToast();
  const [csvText, setCsvText] = useState("");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ imported: number; failed: string[] } | null>(null);

  const parsed = useMemo(() => parseCsv(csvText), [csvText]);
  const headers = useMemo(() => (parsed[0] ? Object.keys(parsed[0]) : []), [parsed]);
  const columnFor = (key: string) =>
    mapping[key] ?? guessColumn(headers, CSV_COLUMNS.find((c) => c.key === key)?.aliases ?? []);
  // Only the clients the file names, matched on the server (#492).
  const clientColumn = columnFor("client");
  const namedClients = useClientsNamed(
    useMemo(
      () => (clientColumn ? parsed.map((r) => r[clientColumn] ?? "") : []),
      [parsed, clientColumn],
    ),
  );
  const clients = useMemo(() => namedClients.data ?? [], [namedClients.data]);

  const rows: CsvImportRow[] = useMemo(() => {
    const lc = (v: string) => v.trim().toLowerCase();
    return parsed.map((r, i) => {
      const get = (key: string) => {
        const col = columnFor(key);
        return col ? (r[col] ?? "").trim() : "";
      };
      const clientName = get("client");
      const rawAmount = get("amount")
        .replaceAll(/[^\d.,-]/g, "")
        .replaceAll(/,(?=\d{3}(\D|$))/g, "");
      const parsedAmount = Number(rawAmount.replace(",", "."));
      const currency = (get("currency") || defaultCurrency()).toUpperCase();
      // Rounded to what the currency keeps (whole yen, KWD fils), as the expense import does: the
      // server refuses a rate with more decimals than a typed one may have (#717).
      let amount = parsedAmount;
      if (Number.isFinite(parsedAmount) && /^[A-Z]{3}$/.test(currency)) {
        try {
          amount = Number(
            formatCurrencyMinor(
              roundMinorToCurrency(currencyMinor(parsedAmount, currency), currency),
              currency,
            ),
          );
        } catch {
          amount = parsedAmount;
        }
      }
      const dueDate = get("dueDate");
      const matches = clientName
        ? clients.filter(
            (c) =>
              lc(c.organization ?? "") === lc(clientName) ||
              lc(`${c.firstName ?? ""} ${c.lastName ?? ""}`) === lc(clientName) ||
              (c.email ? lc(c.email) === lc(clientName) : false),
          )
        : [];
      let problem: string | undefined;
      if (!clientName) problem = "Missing client";
      else if (matches.length === 0)
        problem = `No client named "${clientName}". Create the client first.`;
      else if (matches.length > 1) problem = `More than one client matches "${clientName}"`;
      else if (!rawAmount || !Number.isFinite(amount) || amount <= 0)
        problem = `Invalid amount "${get("amount")}"`;
      else if (!/^[A-Z]{3}$/.test(currency)) problem = `Invalid currency "${currency}"`;
      else if (
        dueDate &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate)))
      )
        problem = `Due date "${dueDate}" must be YYYY-MM-DD`;
      return {
        line: i + 2,
        clientName,
        client: matches.length === 1 ? matches[0] : undefined,
        description: get("description"),
        amount,
        currency,
        dueDate,
        problem,
      };
    });
  }, [parsed, clients, mapping, headers]);

  const validRows = rows.filter((r) => !r.problem);
  const invalidRows = rows.filter((r) => r.problem);
  const missingRequired = CSV_COLUMNS.filter(
    (c) => c.key === "client" || c.key === "amount",
  ).filter((c) => !columnFor(c.key));

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (namedClients.isFetching || validRows.length === 0 || missingRequired.length > 0) return;
    if (
      invalidRows.length > 0 &&
      !window.confirm(
        `${invalidRows.length} row(s) have problems and will be skipped. Import the other ${validRows.length}?`,
      )
    )
      return;
    setProgress({ done: 0, total: validRows.length });
    const failed: string[] = [];
    let imported = 0;
    for (const row of validRows) {
      try {
        await createInvoice.mutateAsync({
          clientSourceId: row.client!.sourceId,
          currencyCode: row.currency,
          ...(row.dueDate ? { dueDate: row.dueDate } : {}),
          status: "draft",
          description: row.description,
          lines: [
            { name: row.description || "Services", description: "", qty: 1, unitCost: row.amount },
          ],
        });
        imported++;
      } catch (err) {
        failed.push(`Line ${row.line}: ${err instanceof Error ? err.message : String(err)}`);
      }
      setProgress({ done: imported + failed.length, total: validRows.length });
    }
    setProgress(null);
    setResult({
      imported,
      failed: [...failed, ...invalidRows.map((r) => `Line ${r.line}: skipped (${r.problem})`)],
    });
    if (imported > 0) {
      toast(`Imported ${imported} invoice(s) as drafts`, "success");
      onImported();
    }
  };

  const importing = progress !== null;

  return (
    <ModalBackdrop className="modal-backdrop" onClose={importing ? undefined : onClose}>
      <DialogBox onClose={importing ? () => {} : onClose} style={{ maxWidth: 760 }}>
        <div className="modal-head">
          <h3>Import Invoices from CSV</h3>
          <button
            type="button"
            className="icon-x"
            onClick={onClose}
            disabled={importing}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        {result ? (
          <>
            <div className="modal-body">
              <p>
                Imported <strong>{result.imported}</strong> invoice(s) as drafts.
                {result.failed.length > 0
                  ? ` ${result.failed.length} row(s) were not imported:`
                  : ""}
              </p>
              {result.failed.length > 0 ? (
                <ul
                  role="alert"
                  style={{
                    color: "var(--danger-text)",
                    fontSize: 12.5,
                    margin: "8px 0 0",
                    paddingLeft: 18,
                    maxHeight: 200,
                    overflow: "auto",
                  }}
                >
                  {result.failed.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn primary" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleImport}>
            <div className="modal-body">
              <p className="muted" style={{ margin: 0 }}>
                Upload a <code>.csv</code> file or paste rows. The first line must be a header row.
                Each row becomes a draft invoice for an existing client.
              </p>
              <div className="field" style={{ marginBottom: 12 }}>
                <label htmlFor="invoice-import-file" id="invoice-import-file-label">
                  Upload CSV File
                </label>
                <FileButton
                  id="invoice-import-file"
                  labelledBy="invoice-import-file-label"
                  accept=".csv,text/csv"
                  onFile={(file) => {
                    if (!file) return;
                    readFileText(file)
                      .then((text) => {
                        setMapping({});
                        setCsvText(text);
                      })
                      .catch(() => toast("Couldn't read that file", "error"));
                  }}
                />
              </div>
              <div className="field">
                <label>CSV Content</label>
                <textarea
                  className="textarea"
                  rows={4}
                  value={csvText}
                  placeholder={
                    "client,description,amount,currency,dueDate\nAcme Inc.,Consulting services,1200.00,USD,2026-01-31"
                  }
                  onChange={(e) => setCsvText(e.target.value)}
                  style={{ fontFamily: "var(--mono)", fontSize: 12 }}
                />
              </div>

              {headers.length > 0 ? (
                <>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(5, 1fr)",
                      gap: 8,
                      margin: "12px 0",
                    }}
                  >
                    {CSV_COLUMNS.map((c) => (
                      <div className="field" key={c.key}>
                        <label>
                          {c.label}
                          {c.key === "client" || c.key === "amount" ? " *" : ""}
                        </label>
                        <select
                          className="select"
                          value={columnFor(c.key)}
                          onChange={(e) => setMapping((m) => ({ ...m, [c.key]: e.target.value }))}
                        >
                          <option value="">— None —</option>
                          {headers.map((h) => (
                            <option key={h} value={h}>
                              {h}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                  {missingRequired.length > 0 ? (
                    <p role="alert" style={{ color: "var(--danger-text)", fontSize: 12.5 }}>
                      Choose which column holds the{" "}
                      {missingRequired.map((c) => c.label.toLowerCase()).join(" and ")}.
                    </p>
                  ) : (
                    <div className="table-wrap" style={{ maxHeight: 240, overflow: "auto" }}>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>Line</th>
                            <th>Client</th>
                            <th>Description</th>
                            <th className="num">Amount</th>
                            <th>Due</th>
                            <th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((r) => (
                            <tr key={r.line} style={{ cursor: "default" }}>
                              <td>{r.line}</td>
                              <td>{r.clientName || "—"}</td>
                              <td>{r.description || "—"}</td>
                              <td className="num">
                                {Number.isFinite(r.amount) && r.amount > 0
                                  ? money(
                                      r.amount,
                                      /^[A-Z]{3}$/.test(r.currency) ? r.currency : undefined,
                                    )
                                  : "—"}
                              </td>
                              <td>{r.dueDate || "—"}</td>
                              <td
                                style={{
                                  color: r.problem ? "var(--danger)" : "var(--success)",
                                  fontSize: 12,
                                }}
                              >
                                {r.problem ?? "Ready"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : csvText.trim() ? (
                <p role="alert" style={{ color: "var(--danger-text)", fontSize: 12.5 }}>
                  No rows found. The first line must be a header row followed by at least one data
                  row.
                </p>
              ) : null}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={onClose} disabled={importing}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn primary"
                disabled={
                  importing ||
                  namedClients.isFetching ||
                  validRows.length === 0 ||
                  missingRequired.length > 0
                }
              >
                {progress
                  ? `Importing ${progress.done} of ${progress.total}…`
                  : `Import ${validRows.length} invoice${validRows.length === 1 ? "" : "s"}`}
              </button>
            </div>
          </form>
        )}
      </DialogBox>
    </ModalBackdrop>
  );
}

/* ============================================================================
 * INVOICE DETAIL PAGE (/invoices/$invoiceId)
 * ========================================================================== */

export function InvoiceDetailPage() {
  const { invoiceId } = useParams({ from: "/invoices/$invoiceId" });
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();

  const { data, isLoading, error } = useResource<InvoiceRow>("invoices", invoiceId);
  // This client's invoices (for what they owe overall), archived too: an archived unpaid invoice is
  // still owed (src/shared/receivables.ts). Only theirs and only this invoice's payments, never
  // every record of large books.
  const allInvoices = useResourceList<InvoiceRow>("invoices", undefined, {
    enabled: Boolean(data?.data?.clientSourceId),
    list: { includeArchived: true, clientSourceId: data?.data?.clientSourceId ?? undefined },
  });
  const payments = useResourceList<PaymentRow>("payments", undefined, {
    list: { invoiceSourceId: invoiceId },
  });
  const deletePayment = useDeleteResource("payments");
  const canRefund = useCanRefundPayments();
  const [refunding, setRefunding] = useState<PaymentRow | null>(null);
  const [editingPayment, setEditingPayment] = useState<PaymentRow | null>(null);
  // Only this invoice's client, their credits, and this invoice's emails and audit entries: never
  // every record of large books (#488).
  const invoiceClientId = data?.data?.clientSourceId ?? undefined;
  const clientDetail = useResource<ClientRow>("clients", invoiceClientId);
  const clients = { data: clientDetail.data?.data ? [clientDetail.data.data] : [] };
  const creditNotes = useResourceList<GenericRow>("creditNotes", undefined, {
    enabled: Boolean(invoiceClientId),
    list: { clientSourceId: invoiceClientId },
  });
  const auditLogs = useResourceList<GenericRow>("auditLogs", undefined, {
    list: { entitySourceId: invoiceId },
  });
  // Audited edits, deletions and restores, with the values before and after (#171).
  const recordChanges = useRecordChanges("invoices", invoiceId, data ?? null);
  const sentEmails = useResourceList<GenericRow>("sentEmails", undefined, {
    list: { entitySourceId: invoiceId },
  });
  const createAuditLog = useCreateResource<GenericRow>("auditLogs");
  const currentUserName = useCurrentUserName();
  const today = useToday();
  const { timezone } = useBusinessProfile();
  const lifecycle = useDocumentLifecycle("invoices");
  const run = useRunAction();
  const updateInvoice = useUpdateResource("invoices");
  const dupInvoice = useCreateResource<InvoiceRow>("invoices");
  const duplicating = useRef(false);
  const attachments = useDocumentAttachments("invoice", invoiceId);

  const [showPayment, setShowPayment] = useState(false);
  const [showChargeCard, setShowChargeCard] = useState(false);
  const canChargeCard = useCanChargeCard(invoiceId);
  // Read-only roles (accountants see invoices but can't change or send them): no Edit or Send.
  const canRequest = useCanRequest();
  const canEditInvoice = canRequest("PUT", `/api/resources/invoices/${invoiceId}`);
  const canSendInvoice = canRequest("POST", "/api/emails/send");
  const canCreateInvoice = canRequest("POST", "/api/resources/invoices");
  // Remove Payment: not for roles without Delete Records, and never for an online payment (refund it).
  const canDeletePayments = canRequest("DELETE", "/api/resources/payments/x");
  const canEditPayments = canRequest("PUT", "/api/resources/payments/x");
  const canCreateTemplate = canRequest("POST", "/api/resources/recurringProfiles");
  const canDeleteInvoice = canRequest("DELETE", `/api/resources/invoices/${invoiceId}`);
  const [showApplyCredit, setShowApplyCredit] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  // A notification's "Follow-up" or "Send a thank you" (#570) opens the email dialog.
  const [emailRequest, clearEmailRequest] = useEmailRequest(Boolean(data?.data));
  useEffect(() => {
    if (emailRequest?.kind === "send") setShowEmail(true);
  }, [emailRequest]);
  const [showAssign, setShowAssign] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [commentText, setCommentText] = useState("");

  const taxNumbers = useDocumentTaxNumbers();
  if (isLoading) return <Loading />;
  if (!data?.data) {
    return (
      <NotFoundState
        title="Invoice not found"
        error={error}
        onBack={() => navigate({ to: "/invoices" })}
        backLabel="Back to invoices"
      />
    );
  }

  const inv = data.data;
  const raw = (inv.rawJson ?? {}) as Raw;
  const currency = inv.currencyCode ?? defaultCurrency();
  const rawLines = (raw.lines as Raw[] | undefined) ?? [];
  const paperLines = mapRawLinesToPaperLines(raw);

  const clientRow = (clients.data ?? []).find((c) => c.sourceId === inv.clientSourceId);
  const paperClient = mapClientRowToPaperClient(clientRow, raw, { issued: true });
  const clientName =
    paperClient?.organization ||
    paperClient?.contactName ||
    clientNameMap(clients.data).get(inv.clientSourceId ?? "") ||
    "—";

  const invPayments = (payments.data ?? []).filter((p) => p.invoiceSourceId === invoiceId);

  // Show the totals the server stored (same figures as the PDF and the client portal), never a recomputation.
  const stored = storedDocumentTotals(inv.lines ?? rawLines, inv, taxNumbers);
  const totalAmount = stored.total;
  // The server keeps paid/outstanding in sync with recorded payments; display what it says.
  const amountDue = inv.outstanding != null ? Number(inv.outstanding) : totalAmount;
  const amountPaid =
    inv.paidAmount != null
      ? Number(inv.paidAmount)
      : Math.max(0, roundMoney(totalAmount - amountDue, inv.currencyCode));
  // Payments above the total become the client's Overpayment credit (FreshBooks behaviour).
  // Rounded to the currency's minor unit: a KWD fils over the total counts (#601).
  const overpaidBy = Math.max(0, roundMoney(amountPaid - totalAmount, inv.currencyCode));
  const overpaymentCredit = overpaymentCreditFor(creditNotes.data ?? [], inv.sourceId);

  // Client outstanding invoices summary banner
  // The receivables rule (src/shared/receivables.ts): issued, not deleted, archived included.
  const clientOutstandingInvoices = (allInvoices.data ?? []).filter(
    (other) =>
      other.clientSourceId === inv.clientSourceId &&
      (other.status ?? "").toLowerCase() !== "deleted" &&
      receivableBalance(other) > 0,
  );
  // Per currency, this invoice's first: amounts in different currencies are never added together.
  const clientOutstandingByCurrency = totalsByCurrency(
    clientOutstandingInvoices,
    (other) => other.currencyCode ?? defaultCurrency(),
    (other) => receivableBalance(other),
    currency,
  );

  // Status banner text & tone
  const st = displayStatus(inv, today);
  const rawDisp = String(raw.display_status ?? inv.status ?? "").toLowerCase();
  const daysOverdue = st === "Overdue" ? daysPastDue(inv.dueDate || inv.createDate, today) : 0;
  // Deleted (visibilityState 1): shown read-only with Restore, as FreshBooks does.
  const isDeleted = Number(inv.visibilityState ?? 0) === 1;
  const bannerLabel = isDeleted
    ? "Deleted"
    : st === "Paid"
      ? "Paid"
      : st === "Partially Paid" || st === "Deposit Paid"
        ? st
        : st === "Draft"
          ? "Draft"
          : rawDisp === "viewed"
            ? "Viewed"
            : st === "Overdue"
              ? "Overdue"
              : "Sent";
  const bannerMessage = isDeleted
    ? "This invoice has been deleted. It isn't in your lists or reports until you restore it."
    : st === "Overdue" && daysOverdue > 0
      ? `This invoice is overdue by ${daysOverdue} ${daysOverdue === 1 ? "day" : "days"}.`
      : rawDisp === "viewed"
        ? raw.last_viewed_at || raw.viewedAt || raw.viewed_at
          ? `Viewed by client on ${historyDate(String(raw.last_viewed_at ?? raw.viewedAt ?? raw.viewed_at), timezone)}.`
          : "Viewed by client."
        : st === "Paid"
          ? "This invoice has been paid in full."
          : st === "Partially Paid"
            ? "This invoice has been partially paid."
            : st === "Deposit Paid"
              ? "The deposit on this invoice has been paid."
              : st === "Draft"
                ? "This invoice is currently in draft."
                : "This invoice has been sent.";

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceId] });
    qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
    qc.invalidateQueries({ queryKey: ["resources", "payments"] });
    qc.invalidateQueries({ queryKey: ["resources", "auditLogs"] });
    // Payments can create, resize or use the client's credit.
    qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
    qc.invalidateQueries({ queryKey: ["resources", "clients"] });
  };

  const setStatus = async (status: string, label: string) => {
    try {
      await updateInvoice.mutateAsync({
        sourceId: inv.sourceId,
        body: { status, displayStatus: status },
      });
      refresh();
      toast(label, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't update the invoice", "error");
    }
  };

  // A one-off late-payment reminder (FreshBooks: More Actions → Send Reminder).
  const canRemind = st !== "Draft" && amountDue > 0 && canSendReminder(inv);
  const sendReminder = () =>
    run(async () => {
      await sendInvoiceReminder(inv.sourceId);
      refresh();
      qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      toast("Payment reminder sent", "success");
      // FreshBooks: a one-off reminder, "or set up automatic reminders" for this invoice. The
      // question names the days, since with every reminder off in Settings all of them are offered.
      if (hasAutomaticReminders(inv)) return;
      const settings = normalizeRemindersSettings(
        await apiGet<Record<string, unknown>>("/api/settings/reminders").catch(() => ({})),
      );
      const reminders = remindersToTurnOn(settings.reminders);
      if (
        window.confirm(
          `Reminder sent. Also send automatic reminders for this invoice, ${remindersScheduleText(reminders)}?`,
        )
      ) {
        await updateInvoice.mutateAsync({
          sourceId: inv.sourceId,
          body: { lateReminders: reminders },
        });
        refresh();
        toast("Automatic reminders turned on", "success");
      }
    }, "Couldn't send the reminder");

  // FreshBooks: More Actions → View Audit Log, the Audit Log report for this invoice only.
  const viewAuditLog = () =>
    navigate({
      to: "/reports/$reportId",
      params: { reportId: "audit-log" },
      search: { preset: "allTime", record: `invoices:${inv.sourceId}` },
    });

  // One copy per click: a second click (or a double click) while the first is saving does nothing.
  const duplicate = async () => {
    if (duplicating.current) return;
    duplicating.current = true;
    try {
      await duplicateInvoice();
    } finally {
      duplicating.current = false;
    }
  };
  const duplicateInvoice = () =>
    run(async () => {
      const r = await dupInvoice.mutateAsync({
        clientSourceId: inv.clientSourceId,
        currencyCode: currency,
        createDate: today,
        dueDate: duplicateDueDate(inv, today),
        status: "draft",
        description: invoiceDescription(inv),
        notes: raw.notes,
        terms: raw.terms,
        ...copiedDocumentFields(inv, raw),
        ...copiedInvoiceSettings(inv, raw),
        ...duplicatedScheduleFields(raw, inv.createDate, today),
        lines: copyLines(rawLines),
      });
      toast("Invoice duplicated", "success");
      const id = r.data?.sourceId;
      if (id) navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: id }) });
    }, "Couldn't duplicate the invoice");

  const shareLink = async () => {
    let link: string;
    try {
      link = await fetchShareLink("invoices", inv.sourceId);
    } catch (err) {
      toast(
        err instanceof Error
          ? `Couldn't create a share link: ${err.message}`
          : "Couldn't create a share link",
        "error",
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      toast("Client portal link copied to clipboard", "success");
    } catch {
      window.prompt("Copy this client portal link:", link);
    }
  };

  const openClientPortal = async () => {
    try {
      window.open(await fetchShareLink("invoices", inv.sourceId), "_blank", "noopener");
    } catch (err) {
      toast(
        err instanceof Error
          ? `Couldn't open the client portal: ${err.message}`
          : "Couldn't open the client portal",
        "error",
      );
    }
  };

  const downloadPdf = () => {
    const a = document.createElement("a");
    a.href = tabUrl(`/api/invoices/${encodeURIComponent(inv.sourceId)}/pdf?download=1`);
    a.download = `Invoice-${inv.invoiceNumber ?? inv.sourceId}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  // FreshBooks' Mark as Bad Debt in one step: a negative "Bad Debt" line (same tax as the other lines;
  // one per tax when they differ) brings the amount due to 0 with no tax left charged, and the server
  // then counts the invoice as settled.
  const markBadDebt = () => {
    const badDebt = badDebtLines(paperLines, {
      discountPercent: amt(raw.discountPercent ?? raw.discount_value ?? 0),
      discountAmount: Math.abs(amt(inv.discountTotal ?? 0)),
      paid: amountPaid,
    });
    if (!badDebt) {
      toast(
        "This invoice is partly paid and has lines taxed differently, or a fixed discount. Edit it and add negative Bad Debt lines instead.",
        "default",
      );
      return;
    }
    const amount = money(amountDue, currency);
    if (
      !window.confirm(
        badDebt.length === 1
          ? `Write off ${amount} as bad debt? A "Bad Debt" line of ${amount} is added, and the invoice is settled.`
          : `Write off ${amount} as bad debt? A "Bad Debt" line is added for each tax on the invoice, so no tax is left charged, and the invoice is settled.`,
      )
    )
      return;
    return run(async () => {
      await updateInvoice.mutateAsync({
        sourceId: inv.sourceId,
        body: { lines: [...paperLines, ...badDebt].map(apiLineFromPaper) },
      });
      refresh();
      toast("Marked as bad debt", "success");
    }, "Couldn't mark the invoice as bad debt");
  };

  const assign = (projectId: string) =>
    run(async () => {
      await updateInvoice.mutateAsync({
        sourceId: inv.sourceId,
        body: { projectSourceId: projectId },
      });
      setShowAssign(false);
      refresh();
      toast(projectId ? "Assigned to project" : "Removed from project", "success");
    }, "Couldn't update the project");

  const isArchived = Number(inv.visibilityState ?? 0) === 2;
  const archive = async () => {
    if (await lifecycle.archive([inv])) navigate({ to: "/invoices" });
  };
  const restore = async () => {
    if (await lifecycle.restore([inv])) refresh();
  };
  const remove = async () => {
    if (await lifecycle.remove([inv])) navigate({ to: "/invoices" });
  };

  // History: only real events for this invoice (creation, recorded payments, its own audit logs).
  const historyItems = sortHistory(
    [
      ...(inv.createDate
        ? [
            {
              sortKey: inv.createDate,
              date: formatDate(inv.createDate),
              actor: "",
              text: `Invoice ${inv.invoiceNumber ?? inv.sourceId} created for ${moneyCode(createdAmount(recordChanges, totalAmount), currency)}`,
            },
          ]
        : []),
      // Each payment at what was charged, and each refund of it as its own entry.
      ...invPayments.flatMap((p) =>
        paymentHistoryEntries(p as PaymentForHistory, timezone).map((h) => ({
          sortKey: h.at ?? h.date,
          date: formatDate(h.date),
          actor: "",
          text:
            h.kind === "payment"
              ? `Payment of ${moneyCode(h.amount, p.currencyCode ?? currency)} recorded (${h.detail ?? "Payment"})`
              : `Refund of ${moneyCode(h.amount, p.currencyCode ?? currency)}${h.detail ? ` (${h.detail})` : ""}`,
        })),
      ),
      ...recordChangeEvents(recordChanges),
      ...documentAuditEvents(auditLogs.data, "invoice", inv.sourceId, timezone),
      // Emails sent for this invoice (Send by Email), and a manual "Mark as Sent".
      ...(sentEmails.data ?? [])
        .map((e) => e as unknown as Raw)
        .filter(
          (e) => e.entityType === "invoice" && String(e.entitySourceId ?? "") === inv.sourceId,
        )
        .map((e) => ({
          sortKey: String(e.sentAt ?? ""),
          date: historyDate(String(e.sentAt ?? ""), timezone),
          actor: "",
          text: emailHistoryText({
            type: (e.rawJson as Raw | undefined)?.type,
            status: e.status,
            toEmail: e.toEmail,
            ccEmail: e.ccEmail,
          }),
        })),
      // A late fee added by the reminders scheduler (src/server/reminders).
      ...(raw.late_fee_applied && typeof raw.late_fee_applied === "object"
        ? [
            {
              sortKey: String((raw.late_fee_applied as Raw).at ?? ""),
              date: formatDate(String((raw.late_fee_applied as Raw).date ?? "")),
              actor: "",
              text: `Late fee of ${moneyCode(Number((raw.late_fee_applied as Raw).amount ?? 0), currency)} added`,
            },
          ]
        : []),
      ...(raw.marked_sent_at
        ? [
            {
              sortKey: String(raw.marked_sent_at),
              date: historyDate(String(raw.marked_sent_at), timezone),
              actor: "",
              text: "Marked as sent",
            },
          ]
        : []),
    ],
    timezone,
  );

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentText.trim()) return;
    const ok = await run(
      () =>
        createAuditLog.mutateAsync({
          category: "comment",
          title: commentText.trim(),
          description: commentText.trim(),
          createdAt: new Date().toISOString(),
          actorName: currentUserName || undefined,
          entityType: "invoice",
          entitySourceId: inv.sourceId,
          invoiceSourceId: inv.sourceId,
          invoiceId: inv.sourceId,
        }),
      "Couldn't add the comment",
    );
    if (!ok) return;
    setCommentText("");
    refresh();
    toast("Comment added to invoice history", "success");
  };

  return (
    <div style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Back Link */}
      <div style={{ marginBottom: 8 }}>
        <button
          type="button"
          className="back-link"
          onClick={() => navigate({ to: "/invoices" })}
          style={{ fontSize: 14, fontWeight: 600, color: "var(--accent)" }}
        >
          <ArrowLeft size={15} /> Invoices
        </button>
      </div>

      {/* Top Action Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 18,
          flexWrap: "wrap",
          gap: 12,
        }}
      >
        <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, color: "var(--text)" }}>
          Invoice {inv.invoiceNumber ?? inv.sourceId}
        </h1>

        {isDeleted ? (
          <div
            className="actions"
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
          >
            <Dropdown label="More Actions">
              <button onClick={duplicate}>
                <Copy size={15} /> Duplicate
              </button>
              <button onClick={() => window.print()}>
                <Printer size={15} /> Print
              </button>
              <button onClick={downloadPdf}>
                <FileDown size={15} /> Download PDF
              </button>
            </Dropdown>
            <button
              type="button"
              className="btn primary"
              style={{ padding: "8px 20px", fontWeight: 600 }}
              onClick={restore}
            >
              <RotateCcw size={15} /> Restore
            </button>
          </div>
        ) : (
          <div
            className="actions"
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
          >
            <Dropdown label="More Actions">
              {canCreateInvoice && (
                <button onClick={duplicate}>
                  <Copy size={15} /> Duplicate
                </button>
              )}
              {/* FreshBooks' Make Recurring: a recurring template with this invoice's lines and client. */}
              {canCreateTemplate && (
                <button
                  onClick={() =>
                    navigate({
                      to: "/recurring-templates/new",
                      search: { fromInvoice: inv.sourceId },
                    })
                  }
                >
                  <RefreshCw size={15} /> Make Recurring
                </button>
              )}
              <button onClick={() => setShowPayment(true)}>
                <CreditCard size={15} /> Add a Payment
              </button>
              {canChargeCard && Number(inv.outstanding ?? 0) > 0 && st !== "Draft" ? (
                <ChargeCardMenuItem
                  invoiceSourceId={inv.sourceId}
                  onOpen={() => setShowChargeCard(true)}
                />
              ) : null}
              <button onClick={() => setShowApplyCredit(true)}>
                <DollarSign size={15} /> Apply Credit
              </button>
              {canEditInvoice && st === "Draft" && !isArchived && (
                <button onClick={() => setStatus("sent", "Marked as sent")}>
                  <CheckCircle size={15} /> Mark as Sent
                </button>
              )}
              {canSendInvoice && canRemind && !isArchived && (
                <button onClick={sendReminder}>
                  <Bell size={15} /> Send Reminder
                </button>
              )}
              <button onClick={() => setShowPayment(true)}>
                <CheckCircle size={15} /> Mark as Paid
              </button>
              {canEditInvoice && !isArchived && st !== "Draft" && amountDue > 0 && (
                <button onClick={markBadDebt}>
                  <Ban size={15} /> Mark as Bad Debt
                </button>
              )}
              {canEditInvoice && !isArchived && (
                <button onClick={() => setShowAssign(true)}>
                  <FolderPlus size={15} /> Assign to Project
                </button>
              )}
              {!isArchived && (
                // Sharing marks a draft sent: an archived invoice refuses it until unarchived.
                <button onClick={shareLink}>
                  <Link2 size={15} /> Get Share Link
                </button>
              )}
              <button onClick={openClientPortal}>
                <Link2 size={15} /> Open Client Portal View ↗
              </button>
              <button onClick={() => window.print()}>
                <Printer size={15} /> Print
              </button>
              <button onClick={viewAuditLog}>
                <History size={15} /> View Audit Log
              </button>
              <button onClick={downloadPdf}>
                <FileDown size={15} /> Download PDF
              </button>
              {(canEditInvoice || canDeleteInvoice) && <div className="sep" />}
              {canEditInvoice &&
                (isArchived ? (
                  <button onClick={restore}>
                    <RotateCcw size={15} /> Unarchive
                  </button>
                ) : (
                  <button onClick={archive}>
                    <Archive size={15} /> Archive
                  </button>
                ))}
              {canDeleteInvoice && (
                <button style={{ color: "var(--red)" }} onClick={remove}>
                  <Trash2 size={15} /> Delete
                </button>
              )}
            </Dropdown>

            {isArchived && !canEditInvoice ? null : isArchived ? (
              // An archived invoice is read-only (the server refuses edits): unarchive it first.
              <button
                type="button"
                className="btn primary"
                style={{ padding: "8px 20px", fontWeight: 600 }}
                onClick={restore}
              >
                <RotateCcw size={15} /> Unarchive
              </button>
            ) : (
              <>
                {canEditInvoice && (
                  <button
                    type="button"
                    className="btn primary"
                    style={{ padding: "8px 20px", fontWeight: 600 }}
                    onClick={() =>
                      navigate({
                        to: "/invoices/$invoiceId/edit",
                        params: (p) => ({ ...p, invoiceId }),
                      })
                    }
                  >
                    Edit
                  </button>
                )}

                {canSendInvoice && (
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: "8px 18px", fontWeight: 600 }}
                    onClick={() => setShowEmail(true)}
                  >
                    Send...
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Status Pill + Comment Button Row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 14,
        }}
      >
        <div className="ui-detail-banner-wrap" style={{ flex: 1, minWidth: 0 }}>
          {isArchived ? (
            // Archived: read-only until unarchived; it still counts toward what the client owes.
            <DocumentStatusBanner
              status="Archived"
              message={`This invoice is archived (${bannerLabel.toLowerCase()}). Unarchive it to edit or send it. Payments can still be recorded.`}
              actionLabel="Unarchive"
              onAction={restore}
            />
          ) : (
            <DocumentStatusBanner status={bannerLabel} message={bannerMessage} />
          )}
        </div>
        <button
          type="button"
          className="btn"
          title="Jump to History & Comments"
          onClick={() => {
            setHistoryOpen(true);
            document
              .getElementById("invoice-history-section")
              ?.scrollIntoView({ behavior: "smooth" });
          }}
          style={{ padding: "7px 11px", flexShrink: 0 }}
        >
          <MessageSquare size={16} />
        </button>
      </div>

      <AutoPayBar invoiceSourceId={inv.sourceId} />
      <PayPalHoldBar invoiceSourceId={inv.sourceId} />

      {/* Client Outstanding Invoices Info Alert Banner */}
      {clientOutstandingInvoices.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            background: "var(--accent-soft)",
            border: "1px solid var(--accent-border)",
            borderLeft: "4px solid var(--accent)",
            borderRadius: 6,
            padding: "12px 16px",
            marginBottom: 20,
            color: "var(--text)",
            fontSize: 13.5,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Info size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <span>
              <strong>{clientName}</strong> has {clientOutstandingInvoices.length} outstanding{" "}
              {clientOutstandingInvoices.length === 1 ? "invoice" : "invoices"} totalling{" "}
              {clientOutstandingByCurrency.map(([code, total], i) => (
                <span key={code}>
                  {i > 0 ? " and " : null}
                  <strong style={{ color: "var(--accent)", textDecoration: "underline" }}>
                    {moneyCode(total, code)}
                  </strong>
                </span>
              ))}
            </span>
          </div>
          {inv.clientSourceId && (
            <Link
              to="/clients/$clientId"
              params={{ clientId: inv.clientSourceId }}
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "var(--accent)",
                whiteSpace: "nowrap",
              }}
            >
              View Client →
            </Link>
          )}
        </div>
      )}

      {/* Skeuomorphic White Paper Document Sheet */}
      <div style={{ marginBottom: 28 }}>
        <PaperDocumentSheet
          data={{
            type: "invoice",
            documentNumber: inv.invoiceNumber ?? inv.sourceId,
            status: bannerLabel,
            issueDate: inv.createDate ?? "",
            dueDate: inv.dueDate ?? undefined,
            poNumber: (raw.po_number as string) || (raw.poNumber as string) || undefined,
            currencyCode: currency,
            client: paperClient,
            lines: paperLines,
            subtotal: stored.subtotal,
            discountPercent: Number(inv.discountValue ?? raw.discount_value ?? 0) || undefined,
            discountAmount: stored.discountAmount,
            taxes: stored.taxes,
            total: totalAmount,
            ...invoiceDeposit(raw, totalAmount, amountPaid),
            paymentSchedule: invoiceScheduleRows({
              rawJson: raw,
              lines: paperLines,
              amount: inv.amount,
              outstanding: inv.outstanding,
              today,
              currency: inv.currencyCode,
            }),
            amountPaid,
            amountDue,
            terms: (raw.terms as string) || undefined,
            notes: (raw.notes as string) || undefined,
            ...documentStyle(raw),
          }}
        />
      </div>

      <LinkedAgreements
        filter={{ invoiceSourceId: inv.sourceId }}
        note={(r) =>
          r.onSignedSendInvoice && r.status === "completed"
            ? "this invoice was sent when it was signed"
            : r.onSignedSendInvoice
              ? "this invoice is sent when it's signed"
              : null
        }
      />
      <DocumentAttachments kind="invoice" sourceId={inv.sourceId} />
      <DocumentComments kind="invoice" sourceId={inv.sourceId} />

      {overpaidBy > 0 ? (
        <div className="credit-notice" role="status">
          <span>
            <strong>Overpaid {moneyCode(overpaidBy, currency)}</strong>
            {overpaymentCredit ? (
              <>
                {" "}
                — added to {clientName}'s credit ({creditLabel(overpaymentCredit)})
              </>
            ) : null}
          </span>
          {overpaymentCredit && inv.clientSourceId ? (
            <Link
              to="/clients/$clientId"
              params={{ clientId: inv.clientSourceId }}
              className="btn sm"
            >
              View client credit
            </Link>
          ) : null}
        </div>
      ) : null}

      {/* All Payments For Invoice Table */}
      <section className="card" style={{ marginBottom: 24 }}>
        <div
          className="card-head"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              All Payments For Invoice {inv.invoiceNumber ?? inv.sourceId}
            </h2>
            <button
              type="button"
              className="ui-table-add-btn"
              title="Add a Payment"
              onClick={() => setShowPayment(true)}
            >
              <Plus size={16} />
            </button>
          </div>
          <div className="actions" style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn sm" onClick={() => setShowApplyCredit(true)}>
              Apply Credit
            </button>
            <button type="button" className="btn sm primary" onClick={() => setShowPayment(true)}>
              <Plus size={14} /> Add a Payment
            </button>
          </div>
        </div>
        {invPayments.length > 0 ? (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Payment Date</th>
                  <th>Type / Method</th>
                  <th>Notes</th>
                  <th className="num">Amount</th>
                  <th style={{ width: 60 }}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {invPayments.map((p) => {
                  const pRaw = (p.rawJson ?? {}) as Raw;
                  return (
                    <tr key={p.sourceId} style={{ cursor: "default" }}>
                      <td>{formatDate(p.date)}</td>
                      {/* cell-main/cell-sub are block styles: keep them inside the cells, not on the td. */}
                      <td>
                        <span className="cell-main">{p.type ?? "Payment"}</span>
                      </td>
                      <td>
                        <span className="cell-sub">
                          {String((p as unknown as Raw).note ?? pRaw.note ?? "") || "—"}
                        </span>
                        {refundedLabel(p, p.currencyCode ?? currency) ? (
                          <span className="cell-sub">
                            {refundedLabel(p, p.currencyCode ?? currency)}
                          </span>
                        ) : null}
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {moneyCode(p.amount, p.currencyCode ?? currency)}
                      </td>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {canEditPayments ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            title={isOnlinePayment(p) ? "Edit notes" : "Edit Payment"}
                            aria-label="Edit Payment"
                            onClick={() => setEditingPayment(p)}
                          >
                            <Pencil size={14} />
                          </button>
                        ) : null}
                        {canRefund && isStripePayment(p) && hasRefundableLeft(p) ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            title="Refund through Stripe"
                            onClick={() => setRefunding(p)}
                          >
                            Refund
                          </button>
                        ) : null}
                        {canDeletePayments && !isOnlinePayment(p) ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            title="Remove Payment"
                            onClick={async () => {
                              if (
                                !window.confirm(
                                  `Remove this ${moneyCode(p.amount, p.currencyCode ?? currency)} payment?`,
                                )
                              )
                                return;
                              try {
                                // The server recomputes the invoice balance and status.
                                await deletePayment.mutateAsync(p.sourceId);
                                refresh();
                                toast("Payment removed", "default");
                              } catch (err) {
                                toast(
                                  err instanceof Error
                                    ? err.message
                                    : "Couldn't remove the payment",
                                  "error",
                                );
                              }
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div style={{ padding: "20px 24px", color: "var(--text-muted)", fontSize: 13.5 }}>
            No payments recorded for this invoice yet. Click <strong>Add a Payment</strong> to
            record one.
          </div>
        )}
      </section>

      {refunding ? (
        <RefundPaymentModal
          payment={refunding}
          onClose={() => setRefunding(null)}
          onDone={() => {
            setRefunding(null);
            refresh();
          }}
        />
      ) : null}

      {/* Collapsible History and Comments Section */}
      <section id="invoice-history-section" className="card" style={{ marginBottom: 40 }}>
        {/* A real button (WCAG 4.1.2): it says whether the section is open. */}
        <h2 className="card-head" style={{ margin: 0, fontSize: 18 }}>
          <button
            type="button"
            className="section-toggle"
            aria-expanded={historyOpen}
            aria-controls="invoice-history-body"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {historyOpen ? (
                <ChevronDown size={18} aria-hidden="true" />
              ) : (
                <ChevronRight size={18} aria-hidden="true" />
              )}
              History and Comments ({historyItems.length})
            </span>
            <span className="muted" style={{ fontSize: 12, fontWeight: 400 }} aria-hidden="true">
              {historyOpen ? "Hide" : "Show"}
            </span>
          </button>
        </h2>

        {historyOpen && (
          <div id="invoice-history-body" style={{ padding: "16px 24px 24px" }}>
            <form
              onSubmit={handleAddComment}
              style={{ display: "flex", gap: 10, marginBottom: 20 }}
            >
              <input
                className="input"
                aria-label="Comment"
                placeholder="Write a comment or note on this invoice..."
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                style={{ flex: 1 }}
              />
              <button type="submit" className="btn primary">
                Add Comment
              </button>
            </form>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {historyItems.map((ev, idx) => (
                <div
                  key={idx}
                  style={{
                    display: "grid",
                    // Shrinks on a phone instead of pushing the text past the card.
                    gridTemplateColumns:
                      "minmax(min-content, 120px) minmax(0, max-content) minmax(0, 1fr)",
                    overflowWrap: "anywhere",
                    gap: 12,
                    fontSize: 13,
                    paddingBottom: 10,
                    borderBottom:
                      idx < historyItems.length - 1 ? "1px solid var(--border-subtle)" : "none",
                  }}
                >
                  <span style={{ color: "var(--text-muted)" }}>{ev.date}</span>
                  <span style={{ fontWeight: 600, color: "var(--text)" }}>{ev.actor}</span>
                  <span style={{ color: "var(--text)" }}>{ev.text}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Modals */}
      {showChargeCard ? (
        <ChargeCardModal
          invoiceSourceId={inv.sourceId}
          onClose={() => setShowChargeCard(false)}
          onSendInvoice={canSendInvoice ? () => setShowEmail(true) : undefined}
        />
      ) : null}
      {showPayment && (
        <PaymentModal
          invoiceSourceId={inv.sourceId}
          clientSourceId={inv.clientSourceId}
          currency={currency}
          outstanding={amountDue}
          prefill={paymentPrefill({
            rawJson: raw,
            lines: paperLines,
            amount: totalAmount,
            outstanding: amountDue,
            today,
            currency,
          })}
          onClose={() => {
            setShowPayment(false);
            refresh();
          }}
        />
      )}

      {editingPayment ? (
        <PaymentModal
          invoiceSourceId={inv.sourceId}
          clientSourceId={inv.clientSourceId}
          currency={editingPayment.currencyCode ?? currency}
          outstanding={amountDue}
          payment={{
            ...editingPayment,
            note: String(
              (editingPayment as unknown as Raw).note ??
                ((editingPayment.rawJson ?? {}) as Raw).note ??
                "",
            ),
          }}
          onClose={() => {
            setEditingPayment(null);
            refresh();
          }}
        />
      ) : null}

      {showApplyCredit && (
        <ApplyCreditModal
          invoice={inv}
          amountDue={amountDue}
          amountPaid={amountPaid}
          totalAmount={totalAmount}
          creditNotes={creditNotes.data ?? []}
          creditsLoading={creditNotes.isLoading}
          onClose={() => setShowApplyCredit(false)}
          onApplied={() => {
            setShowApplyCredit(false);
            refresh();
          }}
        />
      )}

      {emailRequest?.kind === "thanks" ? (
        <ThankYouModal paymentSourceId={emailRequest.paymentSourceId} onClose={clearEmailRequest} />
      ) : null}

      <FbSendEmailModal
        open={showEmail}
        onClose={() => {
          setShowEmail(false);
          clearEmailRequest();
        }}
        documentType="Invoice"
        documentNumber={inv.invoiceNumber ?? inv.sourceId}
        recipientEmail={paperClient?.email || ""}
        clientSourceId={inv.clientSourceId}
        recipientName={emailGreetingName(paperClient)}
        language={paperClient?.language}
        amountFormatted={moneyCode(amountDue, currency)}
        amount={amountDue}
        currencyCode={currency}
        depositDue={depositStillDue(invoiceDeposit(raw, totalAmount, amountPaid), amountPaid)}
        attachmentCount={attachments.data?.length ?? 0}
        onSent={async ({ to, cc, subject, message, attachPdf, includeAttachments }) => {
          const sendRes = await postResourceAction("invoices", inv.sourceId, "send_by_email", {
            to,
            cc,
            subject,
            message,
            attachPdf,
            includeAttachments,
          });
          refresh();
          return sendRes;
        }}
      />

      {showAssign && (
        <AssignProjectModal
          current={(raw.projectSourceId as string) ?? undefined}
          clientSourceId={inv.clientSourceId}
          billedWork={invoiceHasBilledWork(rawLines)}
          onAssign={assign}
          onClose={() => setShowAssign(false)}
        />
      )}
    </div>
  );
}

function ApplyCreditModal({
  invoice,
  amountDue,
  amountPaid,
  totalAmount,
  creditNotes,
  creditsLoading = false,
  onClose,
  onApplied,
}: {
  invoice: InvoiceRow;
  amountDue: number;
  amountPaid: number;
  totalAmount: number;
  creditNotes: GenericRow[];
  /** The client's credits are still loading: say so rather than "no credit". */
  creditsLoading?: boolean;
  onClose: () => void;
  onApplied: () => void;
}) {
  const toast = useToast();
  const [applying, setApplying] = useState(false);
  // FreshBooks lets you date a credit application; it defaults to today.
  const today = useToday();
  const [applyDate, setApplyDate] = useState(today);
  // Set before the request goes out (state lags a render): a double click sends one request.
  const inFlight = useRef(false);
  // One per application: the server applies a request id once, so a retried request can't apply twice.
  const requestId = useRef(crypto.randomUUID());

  const remainingOf = (c: GenericRow) => {
    const r = (c.rawJson ?? {}) as Raw;
    return amt((c as Raw).remainingAmount ?? r.remainingAmount ?? r.remaining_amount ?? c.amount);
  };
  // Credit notes and overpayment credits alike, in the invoice's currency.
  const clientCredits = availableCredits(
    creditNotes,
    invoice.clientSourceId,
    invoice.currencyCode || defaultCurrency(),
  );
  const [selectedCreditId, setSelectedCreditId] = useState(clientCredits[0]?.sourceId ?? "");
  const selected = clientCredits.find((c) => c.sourceId === selectedCreditId);
  const maxApplicable = Math.min(amountDue, selected ? remainingOf(selected) : 0);
  const creditCurrency = invoice.currencyCode || defaultCurrency();
  // The most the invoice can take, cut to a whole amount when it would move a pre-#459 fraction (#508).
  const defaultAmount = (credit: GenericRow | undefined) => {
    const start = applyCreditDefaultThousandths(
      creditCurrency,
      credit ? remainingOf(credit) : 0,
      amountDue,
    );
    return start > 0 ? settleAmountText(fromThousandths(start), creditCurrency) : "";
  };
  const [creditAmount, setCreditAmount] = useState(() => defaultAmount(selected));
  // Opened before the credits loaded (R5 bug 3): the select shows the first credit, so pick it and
  // fill in its amount when they arrive, as if the modal had opened with them.
  const firstCredit = clientCredits[0];
  useEffect(() => {
    if (!firstCredit || clientCredits.some((c) => c.sourceId === selectedCreditId)) return;
    setSelectedCreditId(firstCredit.sourceId);
    setCreditAmount((current) => current || defaultAmount(firstCredit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstCredit?.sourceId, selectedCreditId]);

  const handleApply = async (e: React.FormEvent) => {
    e.preventDefault();
    const applied = Number(creditAmount);
    if (inFlight.current) return;
    if (!selected) {
      toast("Choose a credit to apply", "error");
      return;
    }
    // A pre-#459 JPY or UGX fraction can be applied only when it leaves both sides whole (#508).
    const problem = applyCreditAmountProblem(
      creditAmount,
      creditCurrency,
      remainingOf(selected),
      amountDue,
    );
    if (problem) {
      toast(problem, "error");
      return;
    }
    if (!Number.isFinite(applied) || applied <= 0) {
      toast("Enter an amount greater than zero", "error");
      return;
    }
    if (applied > maxApplicable + 0.0001) {
      toast(
        `You can apply at most ${moneyCode(maxApplicable, invoice.currencyCode ?? undefined)}`,
        "error",
      );
      return;
    }
    inFlight.current = true;
    setApplying(true);
    try {
      // The server records the credit application, reduces the credit note's remaining balance and
      // recomputes the invoice.
      await postResourceAction("invoices", invoice.sourceId, "apply_credit", {
        creditNoteSourceId: selected.sourceId,
        amount: storedMoney(applied, creditCurrency),
        date: applyDate || today,
        requestId: requestId.current,
      });
      toast(
        `Applied ${moneyCode(applied, invoice.currencyCode ?? undefined)} credit to invoice`,
        "success",
      );
      onApplied();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't apply the credit", "error");
    } finally {
      inFlight.current = false;
      setApplying(false);
    }
  };

  return (
    <ModalBackdrop className="modal-backdrop" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ maxWidth: 460 }}>
        <div className="modal-head">
          <h3>Apply Credit to Invoice {invoice.invoiceNumber ?? invoice.sourceId}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        {clientCredits.length === 0 ? (
          <>
            <div className="modal-body">
              <p className="muted" style={{ margin: 0 }}>
                {creditsLoading
                  ? "Loading the client's credits…"
                  : `This client has no credit with a remaining balance in ${invoice.currencyCode}.`}
              </p>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleApply}>
            <div className="modal-body">
              <div className="form-grid">
                <div className="field full">
                  <label htmlFor="apply-credit-select">Credit</label>
                  <select
                    id="apply-credit-select"
                    className="select"
                    value={selectedCreditId}
                    onChange={(e) => {
                      setSelectedCreditId(e.target.value);
                      setCreditAmount(
                        defaultAmount(clientCredits.find((c) => c.sourceId === e.target.value)),
                      );
                    }}
                  >
                    {clientCredits.map((c) => (
                      <option key={c.sourceId} value={c.sourceId}>
                        {creditLabel(c)} ({money(remainingOf(c), c.currencyCode || undefined)}{" "}
                        remaining)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field full">
                  <label htmlFor="apply-credit-amount">
                    Amount to apply ({invoice.currencyCode})
                  </label>
                  <DecimalInput
                    currency={creditCurrency}
                    id="apply-credit-amount"
                    className="input"
                    maxDecimals={settleDecimals(creditCurrency, [
                      amountDue,
                      selected ? remainingOf(selected) : null,
                    ])}
                    value={creditAmount}
                    onValueChange={(_, text) => setCreditAmount(text)}
                  />
                </div>
                <div className="field full">
                  <label>Date Applied</label>
                  <DatePicker aria-label="Date Applied" value={applyDate} onChange={setApplyDate} />
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={applying}>
                {applying ? "Applying…" : "Apply Credit"}
              </button>
            </div>
          </form>
        )}
      </DialogBox>
    </ModalBackdrop>
  );
}

/* ============================================================================
 * RECURRING TEMPLATES PAGE (/recurring-templates)
 * ========================================================================== */

interface RecurringProfileRow {
  sourceId: string;
  sourceNumber?: string | null;
  clientSourceId?: string | null;
  status?: string | null;
  frequency?: string | null;
  amount?: string | null;
  currencyCode?: string | null;
  createDate?: string | null;
  /** Next issue date (stored in next_date). */
  nextDate?: string | null;
  updatedAt?: string | null;
  /** Email each invoice to the client automatically (else drafts are created). */
  sendEmail?: boolean | null;
  includePdf?: boolean | null;
  /** Charge the client's saved card when each invoice is issued. */
  autoBill?: boolean | null;
  /** Invoices it issued with an AutoPay retry still to run (#842). */
  pendingAutoPayRetries?: number | null;
  /** Invoices issued so far, and how many in total (0 = until stopped). */
  occurrences?: number | null;
  totalOccurrences?: number | null;
  /** 0 active, 1 deleted, 2 archived (in FreshBooks, for imported templates). */
  visibilityState?: number | null;
  description?: string | null;
  linesJson?: unknown;
  discountValue?: string | null;
  discountTotal?: string | null;
  rawJson?: Raw | null;
  /** When it last issued an invoice (the list adds it); null before its first. */
  lastIssueDate?: string | null;
}

/** A template's status as a word: "Active", "Paused", "Completed" (stored in either case). */
function templateStatusLabel(status: string | null | undefined): string {
  const s = String(status || "Active").trim();
  if (/^disabled$/i.test(s)) return "Paused";
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/** The template's first line's item name (FreshBooks' Description column), else its description. */
function templateDescription(r: RecurringProfileRow): string {
  const lines = Array.isArray(r.linesJson) ? (r.linesJson as Raw[]) : [];
  const raw = (r.rawJson ?? {}) as Raw;
  const rawLines = Array.isArray(raw.lines) ? (raw.lines as Raw[]) : [];
  const first = lines[0] ?? rawLines[0];
  const name = first && typeof first.name === "string" ? first.name.trim() : "";
  return name || (raw.description as string) || r.description || "Recurring billing template";
}

function frequencyLabelOf(value: string | null | undefined): string {
  const code = frequencyCode(value);
  return (
    RECURRING_FREQUENCIES.find((f) => f.code === code)?.label ??
    (/^\d*[dwmy]$/i.test(code) ? frequencyLabel(code) : code)
  );
}

/** A template's next issue date: the stored column, or what older records kept in rawJson. */
function templateNextDate(r: RecurringProfileRow): string | null {
  const raw = (r.rawJson ?? {}) as Raw;
  return r.nextDate || (raw.next_date as string) || (raw.nextIssueDate as string) || null;
}

export function RecurringTemplatesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  // The active list, or the archived or deleted one (FreshBooks: Archive tidies the list away but
  // the template still bills while Active; deleted templates never bill and can be restored).
  const [view, setView] = useState<"active" | "archived" | "deleted">("active");
  const templates = useResourceList<RecurringProfileRow>("recurringProfiles", undefined, {
    list: view === "active" ? undefined : { visibilityState: view === "archived" ? 2 : 1 },
  });
  // Archived templates still bill, so they count in the recurring revenue.
  const archivedTemplates = useResourceList<RecurringProfileRow>("recurringProfiles", undefined, {
    list: { visibilityState: 2 },
  });
  const updateTemplate = useUpdateResource("recurringProfiles");
  const deleteTemplate = useDeleteResource("recurringProfiles");

  // Templates open in the invoice editor (/recurring-templates/new and /…/$templateId/edit).
  const newTemplate = () => navigate({ to: "/recurring-templates/new" });
  const editTemplate = (r: RecurringProfileRow) =>
    navigate({
      to: "/recurring-templates/$templateId/edit",
      params: (p) => ({ ...p, templateId: r.sourceId }),
    });
  const business = useBusinessProfile();
  const today = useToday();
  const run = useRunAction();

  // The templates' clients only (#492).
  const templateClients = useClientsByIds(
    [...(templates.data ?? []), ...(archivedTemplates.data ?? [])].map((r) => r.clientSourceId),
  );
  const names = useMemo(() => clientNameMap(templateClients.data), [templateClients.data]);
  // A deleted client's templates are stopped until the client is restored (#342, #691).
  const deletedClients = useMemo(
    () =>
      new Set(
        (templateClients.data ?? [])
          .filter((c) => Number(c.visibilityState ?? 0) === 1)
          .map((c) => c.sourceId),
      ),
    [templateClients.data],
  );
  const clientDeleted = (r: RecurringProfileRow) => deletedClients.has(r.clientSourceId ?? "");
  const rows = templates.data ?? [];
  const billing = useMemo(
    () => [...(view === "active" ? rows : []), ...(archivedTemplates.data ?? [])],
    [view, rows, archivedTemplates.data],
  );

  // Recurring revenue per currency; currencies are never merged or converted.
  const totalsByCurrency = useMemo(
    () =>
      [
        ...sumByCurrency(
          billing.filter(
            (r) => String(r.status ?? "Active").toLowerCase() === "active" && !clientDeleted(r),
          ),
          (r) =>
            r.currencyCode ?? ((r.rawJson as Raw)?.currency_code as string) ?? business.currency,
          (r) => Number(r.amount ?? 0),
        ),
      ].sort((a, b) =>
        a[0] === business.currency ? -1 : b[0] === business.currency ? 1 : a[0].localeCompare(b[0]),
      ),
    [billing, business.currency, deletedClients],
  );

  // A resumed or restored template picks up at its next date on or after today: the dates it
  // missed aren't billed (#325), so say when the next invoice is.
  const nextInvoiceNote = (saved: unknown) => {
    const row = (saved ?? {}) as RecurringProfileRow;
    const active = /^active$/i.test(String(row.status ?? "Active"));
    return active && row.nextDate && Number(row.visibilityState ?? 0) !== 1
      ? ` Next invoice: ${formatDate(row.nextDate)}.`
      : "";
  };
  const setVisibility = (tpl: RecurringProfileRow, visibilityState: 0 | 2, done: string) =>
    run(async () => {
      const res = await updateTemplate.mutateAsync({
        sourceId: tpl.sourceId,
        body: { visibilityState },
      });
      qc.invalidateQueries({ queryKey: ["resources", "recurringProfiles"] });
      toast(`${done}.${visibilityState === 0 ? nextInvoiceNote(res.data) : ""}`, "success");
    }, "Couldn't change the template");

  // Same path as the scheduled run (src/server/recurring): template lines, placeholders and payment terms.
  const generateInvoiceNow = (tpl: RecurringProfileRow) =>
    run(async () => {
      const res = await postResourceAction<GenerateNowResult>(
        "recurringProfiles",
        tpl.sourceId,
        "generate_now",
      );
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "recurringProfiles"] });
      const { message, tone } = generateNowMessage(res);
      toast(message, tone);
      if (res.invoiceSourceId) {
        navigate({
          to: "/invoices/$invoiceId",
          params: (p) => ({ ...p, invoiceId: String(res.invoiceSourceId) }),
        });
      }
    }, "Couldn't generate the invoice");

  const setTemplateStatus = (tpl: RecurringProfileRow, status: "Active" | "Paused") => {
    // A failed AutoPay charge on an invoice it already issued is still retried: that invoice is
    // owed (#766). Asked first, so pausing isn't taken to stop it (#842).
    const retries = tpl.pendingAutoPayRetries ?? 0;
    if (
      status === "Paused" &&
      retries > 0 &&
      !window.confirm(
        `${retries === 1 ? "An invoice" : `${retries} invoices`} from this template ${retries === 1 ? "has" : "have"} an automatic payment retry scheduled. Pausing stops new invoices, but the retry still runs, as the invoice is owed. Pause the template?`,
      )
    )
      return;
    return run(async () => {
      const res = await updateTemplate.mutateAsync({ sourceId: tpl.sourceId, body: { status } });
      qc.invalidateQueries({ queryKey: ["resources", "recurringProfiles"] });
      toast(
        status === "Paused"
          ? "Recurring template paused. No new invoices are made."
          : `Recurring template resumed.${nextInvoiceNote(res.data)}`,
        "success",
      );
    }, "Couldn't change the template's status");
  };

  const columns: ListColumn<RecurringProfileRow>[] = [
    {
      key: "client",
      header: "Client / Template Number",
      width: "26%",
      sortable: true,
      sortValue: (r: RecurringProfileRow) => names.get(r.clientSourceId ?? "") ?? "",
      render: (r: RecurringProfileRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        const cName = names.get(r.clientSourceId ?? "") || (raw.organization as string) || "—";
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{cName}</div>
            <div className="cell-sub">{r.sourceNumber ?? r.sourceId}</div>
          </div>
        );
      },
    },
    {
      key: "desc",
      header: "Description",
      width: "26%",
      render: (r: RecurringProfileRow) => {
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-sub">{templateDescription(r)}</div>
            {Number(r.visibilityState ?? 0) === 2 ? (
              <div
                className="cell-sub"
                title="Archived templates still bill while Active, as in FreshBooks"
              >
                Archived
              </div>
            ) : null}
          </div>
        );
      },
    },
    {
      key: "dates",
      header: "Last Issued / Next Issue Date",
      width: "20%",
      render: (r: RecurringProfileRow) => {
        const next =
          /^completed$/i.test(r.status ?? "") || clientDeleted(r) ? null : templateNextDate(r);
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">
              {r.lastIssueDate ? formatDate(r.lastIssueDate) : "Not issued yet"}
            </div>
            <div className="cell-sub">
              {clientDeleted(r)
                ? "Stopped: the client was deleted"
                : next
                  ? `Next: ${formatDate(next)}`
                  : /^completed$/i.test(r.status ?? "")
                    ? "No more invoices"
                    : "Next: not set"}
            </div>
          </div>
        );
      },
    },
    {
      key: "freq",
      header: "Frequency / Duration",
      width: "14%",
      render: (r: RecurringProfileRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        const freq = frequencyLabelOf(r.frequency || (raw.frequency as string));
        const total = Number(r.totalOccurrences ?? 0);
        const done = Number(r.occurrences ?? 0);
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{freq}</div>
            <div className="cell-sub">
              {total > 0
                ? `${done} of ${total} ${r.sendEmail ? "sent" : "created"}`
                : "Until stopped"}
            </div>
            <div className="cell-sub">{r.sendEmail ? "Emails the client" : "Creates drafts"}</div>
            {r.autoBill ? <div className="cell-sub">Charges saved card</div> : null}
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      width: "14%",
      num: true,
      render: (r: RecurringProfileRow) => (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
          <div className="cell-main" style={{ fontWeight: 700 }}>
            {moneyCode(r.amount ?? 0, r.currencyCode ?? defaultCurrency())}
          </div>
          <div className="cell-sub">
            <StatusBadge status={clientDeleted(r) ? "Stopped" : templateStatusLabel(r.status)} />
          </div>
        </div>
      ),
    },
  ];

  return (
    <>
      <div style={{ marginBottom: 8 }}>
        <button type="button" className="back-link" onClick={() => navigate({ to: "/invoices" })}>
          <ArrowLeft size={15} /> Invoices
        </button>
      </div>

      <div className="page-head">
        <h1>Recurring Templates</h1>
        <div className="actions">
          <Dropdown label="More Actions">
            <button onClick={() => navigate({ to: "/invoices" })}>View All Invoices</button>
            <button onClick={() => navigate({ to: "/retainers" })}>View Retainers</button>
          </Dropdown>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              newTemplate();
            }}
          >
            New Recurring Template
          </button>
        </div>
      </div>

      {/* Recurring revenue per currency */}
      {totalsByCurrency.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: 40,
            textAlign: "center",
            padding: "8px 0 12px",
            marginBottom: 24,
          }}
        >
          {totalsByCurrency.map(([cur, total]) => (
            <div key={cur}>
              <div style={{ fontSize: 28, fontWeight: 700, color: "var(--accent)" }}>
                {formatMoneyWhole(total, cur, business.locale)} {cur}
              </div>
              <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 4 }}>
                active recurring revenue per cycle
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-recurring"
        headline="Reuse Invoices You Send Regularly"
        columns={[
          {
            title: "Save a Template",
            description:
              "Build it like an invoice: the client, lines, taxes and notes, then how often to bill. Add unbilled time and expenses to each invoice, and use ::month:: and ::year:: to name the period.",
            ctaLabel: "Create Template",
            illustration: "timer-clock",
            onCtaClick: () => {
              newTemplate();
            },
          },
          {
            title: "Billed Automatically",
            description:
              "On each issue date the invoice is created and emailed to your client, or saved as a draft for you to review. Generate Invoice Now issues one right away.",
            illustration: "estimate-check",
          },
        ]}
      />
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 12px" }}>
        Invoices are issued early on each next issue date (business time zone). Templates imported
        from FreshBooks arrive Paused: set one to Active after you turn it off in FreshBooks, so a
        client is never billed twice.
      </p>

      {/* All Recurring Templates Table */}
      <DataTable<RecurringProfileRow>
        title={
          view === "archived"
            ? "Archived Recurring Templates"
            : view === "deleted"
              ? "Deleted Recurring Templates"
              : "All Recurring Templates"
        }
        onQuickAdd={() => {
          newTemplate();
        }}
        rows={rows}
        // Rows are already split into the active, archived and deleted lists here.
        getVisibilityState={() => 0}
        showArchivedToggle={false}
        columns={columns}
        rowKey={(r) => r.sourceId}
        loading={templates.isLoading}
        onRowClick={(r) => {
          editTemplate(r);
        }}
        searchPlaceholder="Search recurring templates"
        filterPredicate={(r, q) => {
          const raw = (r.rawJson ?? {}) as Raw;
          const cName = names.get(r.clientSourceId ?? "") ?? (raw.organization as string) ?? "";
          return [cName, r.sourceNumber, r.frequency, r.status, String(r.amount ?? "")].some((v) =>
            String(v ?? "")
              .toLowerCase()
              .includes(q.toLowerCase()),
          );
        }}
        emptyMessage={
          view === "active"
            ? "No recurring templates yet. Click + to create one."
            : `No ${view} recurring templates.`
        }
        onEditRow={(r) => {
          editTemplate(r);
        }}
        // One confirmation, ours: a deleted template can be restored, so it isn't "can't be undone".
        confirmDelete={false}
        onDeleteRow={
          view === "deleted"
            ? undefined
            : (r) => {
                if (
                  !window.confirm(
                    `Delete recurring template ${r.sourceNumber ?? r.sourceId}? It stops issuing invoices. You can restore it from the deleted templates.`,
                  )
                )
                  return;
                deleteTemplate.mutate(r.sourceId, {
                  onSuccess: () => toast("Recurring template deleted", "success"),
                  onError: (err) =>
                    toast(
                      err instanceof Error ? err.message : "Couldn't delete the template",
                      "error",
                    ),
                });
              }
        }
        moreRowActions={[
          {
            label: "View Invoices",
            icon: <FileText size={14} />,
            onClick: (r) => navigate({ to: "/invoices", search: { template: r.sourceId } }),
          },
          {
            label: "Archive",
            icon: <Archive size={14} />,
            isVisible: () => view === "active",
            onClick: (r) => setVisibility(r, 2, "Recurring template archived"),
          },
          {
            label: "Restore",
            icon: <RotateCcw size={14} />,
            isVisible: () => view !== "active",
            onClick: (r) => setVisibility(r, 0, "Recurring template restored"),
          },
          {
            label: "Generate Invoice Now",
            icon: <Play size={14} />,
            isVisible: () => view !== "deleted",
            onClick: (r) => generateInvoiceNow(r),
          },
          // Pause / Resume sends only the status, so nothing else on the template changes.
          {
            label: "Pause",
            icon: <Pause size={14} />,
            isVisible: (r) => /^active$/i.test(r.status ?? "Active"),
            onClick: (r) => setTemplateStatus(r, "Paused"),
          },
          {
            label: "Resume",
            icon: <Play size={14} />,
            isVisible: (r) => /^(paused|disabled)$/i.test(r.status ?? ""),
            onClick: (r) => setTemplateStatus(r, "Active"),
          },
        ]}
      />
      <div style={{ textAlign: "center", margin: "14px 0 8px" }}>
        {view !== "active" ? (
          <button type="button" className="btn ghost sm" onClick={() => setView("active")}>
            Back to active recurring templates
          </button>
        ) : (
          <>
            <button type="button" className="btn ghost sm" onClick={() => setView("archived")}>
              View archived recurring templates
            </button>
            <button type="button" className="btn ghost sm" onClick={() => setView("deleted")}>
              View deleted recurring templates
            </button>
          </>
        )}
      </div>
      {view === "archived" ? (
        <p className="muted" style={{ fontSize: 12.5, textAlign: "center" }}>
          As in FreshBooks, an archived template still makes invoices while it's Active. Pause it to
          stop billing.
        </p>
      ) : null}
    </>
  );
}

/* ============================================================================
 * RETAINERS PAGE (/retainers)
 * ========================================================================== */

interface RetainerRow {
  sourceId: string;
  clientSourceId?: string | null;
  /** 0 active, 1 deleted, 2 archived. */
  visibilityState?: number | null;
  status?: string | null;
  amount?: string | null;
  currencyCode?: string | null;
  startDate?: string | null;
  frequency?: string | null;
  nextIssueDate?: string | null;
  hoursBudget?: string | null;
  rateAmount?: string | null;
  description?: string | null;
  rawJson?: Raw | null;
  /** The period today falls in (else the latest), with the time drawn down in it. */
  currentPeriod?: RetainerPeriod | null;
  periods?: RetainerPeriod[];
}

/** One retainer period and its drawdown (src/server/repositories/retainer-usage.ts). */
interface RetainerPeriod {
  periodStart: string;
  periodEnd: string;
  lastDay: string;
  fee: string | null;
  hoursBudget: string | null;
  excessRate: string | null;
  currencyCode: string | null;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  excessInvoiceSourceId: string | null;
  excessInvoiceNumber: string | null;
  current: boolean;
  ended: boolean;
  canInvoiceExcess: boolean;
  timeEntryCount: number;
  usage: {
    includedHours: number | null;
    usedHours: number;
    remainingHours: number;
    excessHours: number;
    excessAmount: number;
  };
}

/** "6.5 of 10 hrs used" and what's left or over, for a period. */
function RetainerUsageCell({ period, currency }: { period: RetainerPeriod; currency: string }) {
  const u = period.usage;
  const included = u.includedHours;
  const pct = included && included > 0 ? Math.min(100, (u.usedHours / included) * 100) : 0;
  const over = u.excessHours > 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div className="cell-main">
        {included != null ? `${u.usedHours} of ${included} hrs used` : `${u.usedHours} hrs logged`}
      </div>
      {included != null && included > 0 && (
        <div
          aria-hidden
          style={{ height: 4, borderRadius: 2, background: "var(--border)", maxWidth: 160 }}
        >
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              borderRadius: 2,
              background: over || pct >= 90 ? "var(--danger)" : "var(--accent)",
            }}
          />
        </div>
      )}
      <div className="cell-sub">
        {over
          ? `${u.excessHours} hrs excess${u.excessAmount > 0 ? ` (${moneyCode(u.excessAmount, currency)})` : ""}`
          : included != null
            ? `${u.remainingHours} hrs remaining`
            : ""}
      </div>
    </div>
  );
}

export function RetainersPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  // Archived and deleted retainers too, for the archived and deleted views (#342).
  const retainers = useResourceList<RetainerRow>("retainers", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  const createRetainer = useCreateResource<RetainerRow>("retainers");
  const deleteRetainer = useDeleteResource("retainers");
  const updateRetainer = useUpdateResource("retainers");
  /** Archive (visibilityState 2) or restore (0) retainers. Archived ones keep billing, as in FreshBooks. */
  const setRetainersVisibility = async (list: RetainerRow[], visibilityState: 0 | 2) => {
    const verb = visibilityState === 0 ? "Restored" : "Archived";
    const results = await Promise.allSettled(
      list.map((r) =>
        updateRetainer.mutateAsync({ sourceId: r.sourceId, body: { visibilityState } }),
      ),
    );
    const failed = results.filter((x) => x.status === "rejected").length;
    if (failed) toast(`${verb} ${list.length - failed} retainer(s); ${failed} failed`, "error");
    else toast(`${verb} ${list.length} retainer(s)`, "success");
  };
  const run = useRunAction();

  // ?new=retainer (the dashboard's Create New… menu) opens New Retainer.
  const [showModal, setShowModal] = useState(useOpenNewParam("retainer"));
  const [usageFor, setUsageFor] = useState<string | null>(null);

  // The retainers' clients only (#492).
  const retainerClients = useClientsByIds((retainers.data ?? []).map((r) => r.clientSourceId));
  const names = useMemo(() => clientNameMap(retainerClients.data), [retainerClients.data]);
  const rows = retainers.data ?? [];

  const columns: ListColumn<RetainerRow>[] = [
    {
      key: "client",
      header: "Client",
      width: "28%",
      render: (r: RetainerRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">
              {names.get(r.clientSourceId ?? "") || (raw.organization as string) || "—"}
            </div>
            <div className="cell-sub">{r.description || (raw.description as string) || "—"}</div>
          </div>
        );
      },
    },
    {
      key: "schedule",
      header: "Schedule / Start Date",
      width: "24%",
      render: (r: RetainerRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{r.frequency || (raw.frequency as string) || "Monthly"}</div>
            <div className="cell-sub">
              Started {formatDate(r.startDate || (raw.startDate as string))}
              {r.nextIssueDate ? ` · Next invoice ${formatDate(r.nextIssueDate)}` : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "hours",
      header: "This Period / Excess Rate",
      width: "24%",
      render: (r: RetainerRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        if (r.currentPeriod)
          return (
            <RetainerUsageCell
              period={r.currentPeriod}
              currency={r.currencyCode ?? defaultCurrency()}
            />
          );
        const hrsIn = r.hoursBudget ?? raw.monthlyHours;
        const rateIn = r.rateAmount ?? raw.excessRate;
        const hrs = hrsIn != null && hrsIn !== "" ? Number(hrsIn) : null;
        const excessRate = rateIn != null && rateIn !== "" ? Number(rateIn) : null;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">
              {hrs != null && Number.isFinite(hrs) ? `${hrs} hrs / period` : "—"}
            </div>
            <div className="cell-sub">
              {excessRate != null && Number.isFinite(excessRate)
                ? `Excess @ ${money(excessRate, r.currencyCode || undefined)}/hr`
                : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Retainer Fee / Status",
      width: "24%",
      num: true,
      render: (r: RetainerRow) => (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
          <div className="cell-main" style={{ fontWeight: 700 }}>
            {moneyCode(
              r.amount ?? (r.rawJson as Raw)?.amount ?? 0,
              r.currencyCode ?? defaultCurrency(),
            )}
          </div>
          <div className="cell-sub">
            <StatusBadge status={templateStatusLabel(r.status)} />
          </div>
        </div>
      ),
    },
  ];

  return (
    <>
      <div style={{ marginBottom: 8 }}>
        <button type="button" className="back-link" onClick={() => navigate({ to: "/invoices" })}>
          <ArrowLeft size={15} /> Invoices
        </button>
      </div>

      <div className="page-head">
        <h1>Retainers</h1>
        <div className="actions">
          <button type="button" className="btn primary" onClick={() => setShowModal(true)}>
            New Retainer
          </button>
        </div>
      </div>

      {/* Guaranteed Income, Happier Clients Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-retainers"
        headline="Guaranteed Income, Happier Clients"
        columns={[
          {
            title: "Set Terms and Send Invoice",
            description: "Set retainer terms and a billing schedule to create a recurring invoice.",
            ctaLabel: "Let's Do It",
            illustration: "estimate-check",
            onCtaClick: () => setShowModal(true),
          },
          {
            title: "Track Time Against It",
            description:
              "Each period's invoice is created on schedule. Time logged for the client draws down the period's hours.",
            illustration: "timer-clock",
          },
        ]}
      />

      {/* Promo Comparison Cards */}
      <div className="grid cols-2 mb" style={{ gap: 16 }}>
        <div
          className="card pad"
          style={{ display: "flex", flexDirection: "column", justifyContent: "space-between" }}
        >
          <div>
            <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>Record a Retainer</h3>
            <p className="muted" style={{ margin: "0 0 14px", fontSize: 13 }}>
              Set the fee, billing schedule and included hours you agreed with your client. Each
              period is invoiced automatically, time logged for the client draws down its hours, and
              hours past them can be billed at the excess rate once the period ends. Unused hours
              don't roll over.
            </p>
          </div>
          <div>
            <button type="button" className="btn primary sm" onClick={() => setShowModal(true)}>
              Create a Retainer
            </button>
          </div>
        </div>
        <div
          className="card pad"
          style={{ display: "flex", flexDirection: "column", justifyContent: "space-between" }}
        >
          <div>
            <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>Explore Recurring Invoices</h3>
            <p className="muted" style={{ margin: "0 0 14px", fontSize: 13 }}>
              Need to bill the same flat amount every month without tracking retainer hours? Set up
              a recurring invoice template instead.
            </p>
          </div>
          <div>
            <button
              type="button"
              className="btn sm"
              onClick={() => navigate({ to: "/recurring-templates" })}
            >
              Explore Recurring Invoices
            </button>
          </div>
        </div>
      </div>

      {/* All Retainers Table */}
      <DataTable<RetainerRow>
        title="All Retainers"
        onQuickAdd={() => setShowModal(true)}
        rows={rows}
        columns={columns}
        rowKey={(r) => r.sourceId}
        loading={retainers.isLoading}
        searchPlaceholder="Search retainers"
        filterPredicate={(r, q) => {
          const raw = (r.rawJson ?? {}) as Raw;
          const cName = names.get(r.clientSourceId ?? "") ?? (raw.organization as string) ?? "";
          return [cName, r.frequency, r.status, String(r.amount ?? "")].some((v) =>
            String(v ?? "")
              .toLowerCase()
              .includes(q.toLowerCase()),
          );
        }}
        emptyMessage="No retainers yet. Click + to create a retainer."
        onRowClick={(r) => setUsageFor(r.sourceId)}
        onArchiveRow={(r) => void setRetainersVisibility([r], 2)}
        onBulkArchive={(list) => void setRetainersVisibility(list, 2)}
        onRestoreRow={(r) => void setRetainersVisibility([r], 0)}
        onBulkRestore={(list) => void setRetainersVisibility(list, 0)}
        onDeleteRow={(r) => {
          if (
            !window.confirm(
              "Delete this retainer? It stops invoicing. You can restore it from the deleted view.",
            )
          )
            return;
          deleteRetainer.mutate(r.sourceId, {
            onSuccess: () => toast("Retainer deleted", "success"),
            onError: (err) =>
              toast(err instanceof Error ? err.message : "Couldn't delete the retainer", "error"),
          });
        }}
        moreRowActions={[
          {
            label: "View Usage",
            icon: <Calendar size={14} />,
            onClick: (r) => setUsageFor(r.sourceId),
          },
          {
            label: "Generate Retainer Invoice",
            icon: <Play size={14} />,
            isVisible: (r) => Number(r.visibilityState ?? 0) !== 1,
            onClick: (r) =>
              run(async () => {
                // The server bills the next period (fee, included hours, excess rate) and moves the
                // retainer on to the period after it.
                const call = (body: Record<string, unknown>) =>
                  postResourceAction<{
                    ok: boolean;
                    error?: string;
                    code?: string;
                    invoiceSourceId?: string;
                    nextIssueDate?: string;
                  }>("retainers", r.sourceId, "generate_invoice", body).catch((err) => {
                    if (err instanceof ApiError && err.body && typeof err.body === "object")
                      return err.body as {
                        ok: boolean;
                        error?: string;
                        code?: string;
                        invoiceSourceId?: string;
                        nextIssueDate?: string;
                      };
                    throw err;
                  });
                let res = await call({});
                if (!res.ok && res.code === "not_due") {
                  if (
                    !window.confirm(
                      `${res.error?.replace(/ Send early: true to invoice it now\.$/, "") ?? "This period was already invoiced."} Invoice the next period now?`,
                    )
                  )
                    return;
                  res = await call({ early: true });
                }
                if (!res.ok) throw new Error(res.error || "Couldn't generate the retainer invoice");
                qc.invalidateQueries({ queryKey: ["resources"] });
                toast(
                  `Retainer invoice generated${res.nextIssueDate ? `; next period starts ${formatDate(res.nextIssueDate)}` : ""}`,
                  "success",
                );
                const invId = res.invoiceSourceId;
                if (invId) {
                  navigate({
                    to: "/invoices/$invoiceId",
                    params: (p) => ({ ...p, invoiceId: invId }),
                  });
                }
              }, "Couldn't generate the retainer invoice"),
          },
        ]}
      />

      {usageFor && (
        <RetainerUsageModal
          sourceId={usageFor}
          clientName={(id) => names.get(id ?? "") ?? ""}
          onClose={() => setUsageFor(null)}
        />
      )}

      {showModal && (
        <NewRetainerModal
          onClose={() => setShowModal(false)}
          onSave={(payload) =>
            run(async () => {
              await createRetainer.mutateAsync(payload);
              setShowModal(false);
              qc.invalidateQueries({ queryKey: ["resources", "retainers"] });
              toast("Retainer created", "success");
            }, "Couldn't create the retainer").then(() => undefined)
          }
        />
      )}
    </>
  );
}

/** A retainer's periods: hours used, remaining and excess in each, and billing the excess. */
function RetainerUsageModal({
  sourceId,
  clientName,
  onClose,
}: {
  sourceId: string;
  clientName: (id: string | null | undefined) => string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const run = useRunAction();
  const { data: detail, isLoading } = useResource<RetainerRow & { title?: string | null }>(
    "retainers",
    sourceId,
  );
  const data = detail?.data;
  const periods = data?.periods ?? [];
  const currency = data?.currencyCode ?? defaultCurrency();

  const invoiceExcess = (p: RetainerPeriod) =>
    run(async () => {
      const res = await postResourceAction<{
        ok: boolean;
        error?: string;
        invoiceSourceId?: string;
      }>("retainers", sourceId, "invoice_excess", { periodStart: p.periodStart });
      if (!res.ok) throw new Error(res.error || "Couldn't invoice the excess hours");
      qc.invalidateQueries({ queryKey: ["resources"] });
      qc.invalidateQueries({ queryKey: ["resource", "retainers", sourceId] });
      toast("Excess hours invoice created", "success");
      const invId = res.invoiceSourceId;
      if (invId)
        navigate({ to: "/invoices/$invoiceId", params: (q) => ({ ...q, invoiceId: invId }) });
    }, "Couldn't invoice the excess hours");

  return (
    <ModalBackdrop className="modal-backdrop" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ maxWidth: 860 }}>
        <div className="modal-head">
          <h3>
            {data?.title || "Retainer"}
            {data?.clientSourceId ? ` for ${clientName(data.clientSourceId)}` : ""}
          </h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
            Time logged for this client draws down each period's included hours. Unused hours don't
            roll over. Hours past them are billed at the excess rate on a separate invoice once the
            period has ended.
          </p>
          {isLoading ? (
            <Loading />
          ) : periods.length === 0 ? (
            <p className="muted">
              No periods yet. The first one starts
              {data?.nextIssueDate
                ? ` on ${formatDate(data.nextIssueDate)}`
                : " when it's invoiced"}
              .
            </p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Invoice</th>
                  <th>Hours</th>
                  <th className="num">Excess</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {periods.map((p) => (
                  <tr key={p.periodStart}>
                    <td>
                      <div className="cell-main">
                        {formatDate(p.periodStart)} to {formatDate(p.lastDay)}
                      </div>
                      <div className="cell-sub">
                        {p.current ? "Current period" : p.ended ? "Ended" : "Upcoming"} ·{" "}
                        {p.timeEntryCount} time {p.timeEntryCount === 1 ? "entry" : "entries"}
                      </div>
                    </td>
                    <td>
                      {p.invoiceSourceId ? (
                        <Link
                          to="/invoices/$invoiceId"
                          params={{ invoiceId: p.invoiceSourceId }}
                          onClick={onClose}
                        >
                          {p.invoiceNumber || p.invoiceSourceId}
                        </Link>
                      ) : (
                        "—"
                      )}
                      <div className="cell-sub">
                        {moneyCode(p.fee ?? 0, p.currencyCode ?? currency)}
                      </div>
                    </td>
                    <td>
                      <RetainerUsageCell period={p} currency={p.currencyCode ?? currency} />
                    </td>
                    <td className="num">
                      {p.usage.excessAmount > 0
                        ? moneyCode(p.usage.excessAmount, p.currencyCode ?? currency)
                        : "—"}
                      {p.excessInvoiceSourceId && (
                        <div className="cell-sub">
                          <Link
                            to="/invoices/$invoiceId"
                            params={{ invoiceId: p.excessInvoiceSourceId }}
                            onClick={onClose}
                          >
                            Invoiced {p.excessInvoiceNumber || ""}
                          </Link>
                        </div>
                      )}
                    </td>
                    <td className="num">
                      {p.canInvoiceExcess && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void invoiceExcess(p)}
                        >
                          Invoice Excess
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

function NewRetainerModal({
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (payload: Raw) => Promise<void>;
}) {
  const today = useToday();
  const [clientSourceId, setClientSourceId] = useState("");
  const [startDate, setStartDate] = useState(today);
  const [frequency, setFrequency] = useState("Monthly");
  const [monthlyHours, setMonthlyHours] = useState("");
  const [excessRate, setExcessRate] = useState("");
  const [amount, setAmount] = useState("");
  const [currencyCode, setCurrencyCode] = useState(defaultCurrency());
  const [description, setDescription] = useState("");
  const [sendEmail, setSendEmail] = useState(false);
  const [numberOfInvoices, setNumberOfInvoices] = useState("");
  // No more decimals than the currency keeps (3 for KWD), like every other amount (src/shared/money.ts).
  const amountProblem = amount.trim() ? moneyAmountProblem(amount.trim(), currencyCode) : null;

  const [selectedClient, setSelectedClient] = useState<ClientRow | undefined>();
  const [clientMissing, setClientMissing] = useState(false);

  return (
    <ModalBackdrop className="modal-backdrop" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ maxWidth: 520 }}>
        <div className="modal-head">
          <h3>New Retainer</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!clientSourceId) {
              setClientMissing(true);
              return;
            }
            if (amountProblem) return;
            await onSave({
              clientSourceId,
              organization:
                selectedClient?.organization ||
                [selectedClient?.firstName, selectedClient?.lastName].filter(Boolean).join(" ") ||
                "—",
              startDate,
              frequency,
              monthlyHours: monthlyHours ? Number(monthlyHours) : null,
              excessRate: excessRate ? Number(excessRate) : null,
              amount: storedMoney(amount.trim() || 0, currencyCode),
              currencyCode,
              description,
              status: "Active",
              sendEmail,
              numberOfInvoices: numberOfInvoices ? Number(numberOfInvoices) : 0,
            });
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field full">
                <label htmlFor="retainer-client">Client *</label>
                <ClientPicker
                  id="retainer-client"
                  value={clientSourceId}
                  placeholder="— Select Client —"
                  onChange={(id, c) => {
                    setClientSourceId(id);
                    setSelectedClient(c);
                    setClientMissing(false);
                  }}
                />
                {clientMissing && (
                  <div className="field-error" role="alert">
                    Choose a client.
                  </div>
                )}
              </div>
              <div className="field">
                <label>Start Date</label>
                <DatePicker
                  aria-label="Start Date"
                  value={startDate}
                  onChange={(v) => setStartDate(v)}
                />
              </div>
              <div className="field">
                <label>Billing Frequency</label>
                <select
                  aria-label="Billing Frequency"
                  className="select"
                  value={frequency}
                  onChange={(e) => setFrequency(e.target.value)}
                >
                  <option value="Weekly">Weekly</option>
                  <option value="Monthly">Monthly</option>
                  <option value="Quarterly">Quarterly</option>
                  <option value="Yearly">Yearly</option>
                </select>
              </div>
              <div className="field">
                <label>Invoice Delivery</label>
                <select
                  aria-label="Invoice Delivery"
                  className="select"
                  value={sendEmail ? "send" : "draft"}
                  onChange={(e) => setSendEmail(e.target.value === "send")}
                >
                  <option value="draft">Create drafts and send manually</option>
                  <option value="send">Send invoices automatically</option>
                </select>
              </div>
              <div className="field">
                <label>Number of Invoices</label>
                <DecimalInput
                  aria-label="Number of Invoices"
                  maxDecimals={0}
                  maxIntegerDigits={4}
                  className="input"
                  placeholder="Infinite"
                  value={numberOfInvoices}
                  onValueChange={(_, text) => setNumberOfInvoices(text)}
                />
              </div>
              <div className="field">
                <label>Included Hours per Period</label>
                <DecimalInput
                  aria-label="Included Hours per Period"
                  maxDecimals={2}
                  maxIntegerDigits={6}
                  className="input"
                  value={monthlyHours}
                  onValueChange={(_, text) => setMonthlyHours(text)}
                />
              </div>
              <div className="field">
                <label>Excess Hourly Rate</label>
                <DecimalInput
                  currency={currencyCode}
                  aria-label="Excess Hourly Rate"
                  className="input"
                  value={excessRate}
                  onValueChange={(_, text) => setExcessRate(text)}
                />
              </div>
              <div className="field">
                <label>Retainer Fee Amount</label>
                <DecimalInput
                  currency={currencyCode}
                  aria-label="Retainer Fee Amount"
                  className="input"
                  value={amount}
                  onValueChange={(_, text) => setAmount(text)}
                  required
                  aria-invalid={amountProblem ? true : undefined}
                />
                {amountProblem ? (
                  <div role="alert" className="field-error">
                    {amountProblem}
                  </div>
                ) : null}
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  aria-label="Currency"
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.value}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field full">
                <label>Description / Terms</label>
                <input
                  aria-label="Description / Terms"
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary">
              Save Retainer
            </button>
          </div>
        </form>
      </DialogBox>
    </ModalBackdrop>
  );
}
