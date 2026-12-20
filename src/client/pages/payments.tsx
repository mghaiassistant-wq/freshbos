import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useOpenNewParam } from "../lib/new-document-search";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpDown,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  CreditCard,
  DollarSign,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Link2,
  Plus,
  Printer,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  apiGet,
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type {
  ClientRow,
  DetailResponse,
  GenericRow,
  InvoiceRow,
  PaymentRow,
  Raw,
} from "../lib/api";
import {
  AmountStatusCell,
  DocumentStatusBanner,
  FolderSubTabs,
  ListTable as DataTable,
  NarrowRowSummary,
  OnboardingBanner,
  PaperDocumentSheet,
  StackedCell,
} from "../components/kit";
import type {
  ListColumn,
  FilterField,
  ListServerQuery,
  PaperDocumentData,
} from "../components/kit";
import type { PaymentListRow } from "../../shared/payment-list";
import { paymentGatewayInfo, paymentNote } from "../../shared/payment-list";
import { Dropdown, EmptyState, Loading, PageHeader, StatusBadge } from "../components/ui";
import { DatePicker, FileButton } from "../components/inputs";
import { creditLabel } from "../lib/credits";
import { useClientsByIds, usePickedClient } from "../lib/client-picker";
import { ClientPicker, OwedInvoicePicker } from "../components/client-picker";
import { overpaymentThousandths } from "../lib/payment-overpay";
import {
  DecimalField,
  DialogBox,
  Field,
  Modal,
  ModalBackdrop,
  TextField,
} from "../components/form-bits";
import {
  isOnlinePayment,
  hasRefundableLeft,
  isStripePayment,
  RefundPaymentModal,
  useCanRefundPayments,
} from "../components/refund-payment-modal";
import { useToast } from "../components/toast";
import { stripeConvertedFeeNote } from "../../shared/gateway-amounts";
import { useCanRead, useCanRequest } from "../lib/can";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import { defaultCurrency, formatDate, formatDateShort, money } from "../lib/format";
import { useToday } from "../lib/business";
import { thousandthsToAmount } from "../../shared/client-balances";
import {
  fromThousandths,
  settleAmountProblem,
  settleDecimals,
  applyCreditAmountProblem,
  applyCreditDefaultThousandths,
  moneyDecimals,
  QTY_DECIMALS,
  storedMoney,
  toThousandths,
  UNIT_COST_DECIMALS,
} from "../../shared/money";
import { currencyOptions, parseAmount, useBaseCurrency } from "./ops/shared";
import { fetchShareLink } from "./documents/share-link";
import {
  creditDraftProblem,
  creditDraftToApiLines,
  creditDraftTotals,
  creditNotePreviewLines,
  creditNoteToDrafts,
  emptyCreditLine,
} from "./documents/credit-note-lines";
import { isOverpaymentCreditType } from "../../shared/credits";
import type { CreditLineDraft } from "./documents/credit-note-lines";
import { compoundTaxLookup } from "../../shared/document-math";
import { ONLINE_STATUSES, parseMaybeJson } from "../../shared/online-payment-list";
import type { OnlineTx, OnlineTxSummary } from "../../shared/online-payment-list";
import { DecimalInput } from "../components/decimal-input";
import {
  ImportOtherIncomeCsvModal,
  OtherIncomeForm,
  otherIncomeCsvRow,
  otherIncomeTableVisibility,
  otherIncomeVisibility,
} from "./other-income-form";
import { paymentMethodFilterOptions, paymentMethodOptions } from "./forms";

type PaymentRowExtended = PaymentRow & {
  gateway?: string | null;
  note?: string | null;
  creditNoteSourceId?: string | null;
  fromCredit?: boolean | number | null;
  orderId?: string | null;
  transactionId?: string | null;
  orderJson?: unknown;
  visibilityState?: number | null;
};

function getPaymentNote(p: PaymentRowExtended): string {
  return paymentNote(p);
}

function getPaymentGatewayInfo(p: PaymentRowExtended): {
  isOnline: boolean;
  gatewayName: string | null;
  chargeId: string | null;
} {
  return paymentGatewayInfo(p);
}

/**
 * Online or entered by hand, for the bar at the start of each payment row. FreshBooks colours
 * online payments blue and manual ones green; credit applied to an invoice counts as manual.
 */
export function paymentOrigin(p: PaymentRowExtended): {
  kind: "online" | "manual";
  color: string;
  label: string;
} {
  const online = !p.fromCredit && !p.creditNoteSourceId && getPaymentGatewayInfo(p).isOnline;
  return online
    ? { kind: "online", color: "var(--blue)", label: "Online payment" }
    : { kind: "manual", color: "var(--green)", label: "Manual payment" };
}

// ============================================================================
// 1. PAYMENTS PAGE (`/payments`)
// ============================================================================

/** A page of payments from GET /api/payments/list, each with its client's name and invoice number. */
type PaymentsPageData = {
  rows: Array<PaymentRowExtended & { clientName?: string; invoiceNumber?: string | null }>;
  total: number;
  currencies: string[];
  methods?: string[];
};

const PAYMENT_SORT_KEYS = new Set(["client_invoice", "date", "type_gateway", "amount"]);

function paymentsListUrl(
  table: ListServerQuery | null,
  checkout: boolean,
  opts: { all?: boolean; ignorePaging?: boolean } = {},
): string {
  const qs = new URLSearchParams();
  qs.set("view", table?.view ?? "active");
  if (table?.search) qs.set("q", table.search);
  for (const [k, v] of Object.entries(table?.filters ?? {})) if (v) qs.set(k, v);
  if (checkout) qs.set("checkout", "1");
  if (table?.sortKey && PAYMENT_SORT_KEYS.has(table.sortKey)) {
    qs.set("sort", table.sortKey);
    qs.set("dir", table.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) qs.set("all", "1");
  else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `/api/payments/list?${qs.toString()}`;
}

function usePaymentsPage(table: ListServerQuery | null, checkout: boolean) {
  return useQuery({
    // Under ["resources", "payments"], so every payment change refreshes it.
    queryKey: ["resources", "payments", "page", checkout, table],
    enabled: table !== null,
    queryFn: () =>
      apiGet<{ data: PaymentsPageData }>(paymentsListUrl(table, checkout)).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

/**
 * Every payment matching a table's search and filters (every active one without a table), as the
 * few fields the server lists (Select all, the CSV export).
 */
async function allPayments(
  table: ListServerQuery | null = null,
  checkout = false,
): Promise<Array<PaymentListRow & PaymentRowExtended>> {
  const res = await apiGet<{ data: { rows: Array<PaymentListRow & PaymentRowExtended> } }>(
    paymentsListUrl(table, checkout, { all: true }),
  );
  return res.data.rows;
}

type IncomeTabPage = { rows: GenericRow[]; total: number };
type CreditNotesPageData = IncomeTabPage & { activeCount: number };
type OtherIncomePageData = IncomeTabPage & {
  past: Array<{ sourceName: string; categoryName: string | null; date: string | null }>;
  categories: string[];
};

const CREDIT_SORT_KEYS = new Set(["client_num", "date_type", "amount"]);
const OTHER_SORT_KEYS = new Set(["source", "date", "amount"]);

/** GET /api/credit-notes/list or /api/other-income/list for a table's view, search, sort and page. */
function incomeTabUrl(
  path: "/api/credit-notes/list" | "/api/other-income/list",
  table: ListServerQuery | null,
  opts: { all?: boolean; view?: string } = {},
): string {
  const qs = new URLSearchParams();
  const sorts = path === "/api/credit-notes/list" ? CREDIT_SORT_KEYS : OTHER_SORT_KEYS;
  qs.set("view", opts.view ?? table?.view ?? "active");
  if (table?.search) qs.set("q", table.search);
  if (table?.sortKey && sorts.has(table.sortKey)) {
    qs.set("sort", table.sortKey);
    qs.set("dir", table.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) qs.set("all", "1");
  else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `${path}?${qs.toString()}`;
}

/** The Credit Notes tab: one page, filtered and sorted on the server (#492). */
function useCreditNotesPage(table: ListServerQuery | null) {
  return useQuery({
    // Under ["resources", "creditNotes"], so every credit note change refreshes it.
    queryKey: ["resources", "creditNotes", "page", table],
    queryFn: () =>
      apiGet<{ data: CreditNotesPageData }>(incomeTabUrl("/api/credit-notes/list", table)).then(
        (r) => r.data,
      ),
    placeholderData: (previous) => previous,
  });
}

/** The Other Income tab: one page, filtered and sorted on the server (#492). */
function useOtherIncomePage(table: ListServerQuery | null, enabled: boolean) {
  return useQuery({
    queryKey: ["resources", "otherIncomes", "page", table],
    enabled,
    queryFn: () =>
      apiGet<{ data: OtherIncomePageData }>(incomeTabUrl("/api/other-income/list", table)).then(
        (r) => r.data,
      ),
    placeholderData: (previous) => previous,
  });
}

/** The credit notes with these ids (the credits payments on screen were applied from). */
function useCreditNotesByIds(ids: Array<string | null | undefined>) {
  const wanted = Array.from(new Set(ids.filter((id): id is string => Boolean(id)))).sort();
  return useQuery({
    queryKey: ["resources", "creditNotes", "ids", wanted],
    enabled: wanted.length > 0,
    queryFn: () =>
      apiGet<{ data: { rows: GenericRow[] } }>(
        `/api/credit-notes/list?ids=${encodeURIComponent(wanted.join(","))}`,
      ).then((r) => r.data.rows),
    placeholderData: (previous) => previous,
  });
}

/**
 * The active invoices with these numbers (an imported file's), read 200 numbers at a time: never
 * every invoice (#505).
 */
async function fetchInvoicesByNumbers(numbers: string[]): Promise<InvoiceRow[]> {
  const wanted = Array.from(new Set(numbers.map((n) => n.trim()).filter(Boolean)));
  const out: InvoiceRow[] = [];
  for (let i = 0; i < wanted.length; i += 200) {
    const part = wanted.slice(i, i + 200);
    const res = await apiGet<{ data: { rows: InvoiceRow[] } }>(
      `/api/invoices/list?numbers=${encodeURIComponent(JSON.stringify(part))}`,
    );
    out.push(...res.data.rows);
  }
  return out;
}

type PaymentsSubTab = "invoice" | "checkout" | "other" | "credit_notes";

export function PaymentsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  // The Invoice Payments and Checkout Link Payments lists are filtered, sorted and paged on the
  // server (src/server/ops/domain-list-pages.ts): never every payment of large books. Each row
  // comes with its client's name and its invoice's number.
  const [paymentsTable, setPaymentsTable] = useState<ListServerQuery | null>(null);
  const [checkoutTable, setCheckoutTable] = useState<ListServerQuery | null>(null);
  const paymentsQuery = usePaymentsPage(paymentsTable, false);
  const checkoutPaymentsQuery = usePaymentsPage(checkoutTable, true);
  // Invoices still owed on (to record a payment against, or apply a credit to), as a few fields.
  // The invoice picked in the payment form (owed invoices are searched on the server, #492).
  const [payInvoice, setPayInvoice] = useState<InvoiceRow | null>(null);
  // The Credit Notes and Other Income tabs, a page at a time from the server (#492).
  const [creditTable, setCreditTable] = useState<ListServerQuery | null>(null);
  const [otherTable, setOtherTable] = useState<ListServerQuery | null>(null);
  const creditNotesQuery = useCreditNotesPage(creditTable);
  const checkoutLinksQuery = useResourceList<GenericRow>("checkoutLinks");

  const createPayment = useCreateResource("payments");
  const updatePayment = useUpdateResource("payments");
  const deletePayment = useDeleteResource("payments");
  const canRefund = useCanRefundPayments();
  // Roles without Delete Records (Manager, Accountant) get no Delete; the server refuses it too.
  const can = useCanRequest();
  const canDeletePayments = can("DELETE", "/api/resources/payments/x");
  const canDeleteOtherIncome = can("DELETE", "/api/resources/otherIncomes/x");
  const canDeleteCredits = can("DELETE", "/api/resources/creditNotes/x");
  const canEditCredits = can("PUT", "/api/resources/creditNotes/x");
  // More Actions → reports and payment settings, for roles that may open them.
  const canSeeReports = can("GET", "/api/reports/payments-collected");
  const canSeeSettings = can("PUT", "/api/settings/payments");
  const [refunding, setRefunding] = useState<PaymentRowExtended | null>(null);

  const deleteOtherIncome = useDeleteResource("otherIncomes");
  const updateOtherIncome = useUpdateResource("otherIncomes");
  const [showOtherImport, setShowOtherImport] = useState(false);

  const createCreditNote = useCreateResource("creditNotes");
  const qc = useQueryClient();
  const deleteCreditNote = useDeleteResource("creditNotes");
  const updateCreditNote = useUpdateResource("creditNotes");

  // ?new=other-income / ?new=credit-note (the dashboard's Create New… menu) opens that form.
  const newOtherIncome = useOpenNewParam("other-income");
  const newCreditNote = useOpenNewParam("credit-note");
  const [tab, setTab] = useState<PaymentsSubTab>(
    newOtherIncome ? "other" : newCreditNote ? "credit_notes" : "invoice",
  );

  // Inline new-payment / edit-payment entry bar state
  const [inlinePaymentOpen, setInlinePaymentOpen] = useState(false);
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  // The gateway of the online (Stripe, PayPal) payment being edited: only its notes can change.
  const [editingGateway, setEditingGateway] = useState<string | null>(null);
  // The payment as the edit form loaded it: its version (sent back as `expectedVersion`, so a
  // stale save is refused instead of undoing someone else's edit) and the fields shown, so only
  // what was changed is sent (#360).
  const [editingLoaded, setEditingLoaded] = useState<{
    version: string | undefined;
    fields: Record<string, string | null>;
  } | null>(null);
  const [payClientSourceId, setPayClientSourceId] = useState("");
  const [payInvoiceSourceId, setPayInvoiceSourceId] = useState("");
  const [payDate, setPayDate] = useState(() => today);
  const [payMethod, setPayMethod] = useState("Check");
  const [payNotes, setPayNotes] = useState("");
  // "Send client a payment notification email" (new payments only), as in FreshBooks.
  const [payNotifyClient, setPayNotifyClient] = useState(false);
  const [payAmount, setPayAmount] = useState("");
  const [payCurrency, setPayCurrency] = useState(() => defaultCurrency());

  // Inline Other Income form: null closed, "new", or the entry being edited.
  const [otherForm, setOtherForm] = useState<GenericRow | "new" | null>(
    newOtherIncome ? "new" : null,
  );

  // Credit Note modals state
  const [viewingCreditNote, setViewingCreditNote] = useState<GenericRow | null>(null);
  const [showNewCreditNote, setShowNewCreditNote] = useState(newCreditNote);
  // A credit note being edited (date, lines, description), as in FreshBooks (QA round 3).
  const [editingCreditNote, setEditingCreditNote] = useState<GenericRow | null>(null);
  const [applyingCreditNote, setApplyingCreditNote] = useState<GenericRow | null>(null);

  // Import CSV modal state
  const [showImportModal, setShowImportModal] = useState(false);

  const otherIncomesQuery = useOtherIncomePage(otherTable, tab === "other" || otherForm !== null);
  // The clients of the rows on screen only (#492): payments, credits, other income, owed invoices.
  const screenClients = useClientsByIds([
    ...(paymentsQuery.data?.rows ?? []).map((p) => p.clientSourceId),
    ...(checkoutPaymentsQuery.data?.rows ?? []).map((p) => p.clientSourceId),
    ...(creditNotesQuery.data?.rows ?? []).map((c) => c.clientSourceId),
    ...(otherIncomesQuery.data?.rows ?? []).map((r) => r.clientSourceId),
    viewingCreditNote?.clientSourceId,
    applyingCreditNote?.clientSourceId,
  ]);
  const clientNames = useMemo(() => clientNameMap(screenClients.data), [screenClients.data]);
  const clientById = useMemo(
    () => new Map((screenClients.data ?? []).map((c) => [c.sourceId, c as ClientRow])),
    [screenClients.data],
  );

  const invoiceById = useMemo(
    () => new Map(payInvoice ? [[payInvoice.sourceId, payInvoice]] : []),
    [payInvoice],
  );

  const invoiceNumbers = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of [
      ...(paymentsQuery.data?.rows ?? []),
      ...(checkoutPaymentsQuery.data?.rows ?? []),
    ])
      if (p.invoiceSourceId && p.invoiceNumber) m.set(p.invoiceSourceId, p.invoiceNumber);
    return m;
  }, [paymentsQuery.data, checkoutPaymentsQuery.data]);

  const paymentRows = paymentsQuery.data?.rows ?? [];
  const isDeletedPayment = (p: PaymentRowExtended) => Number(p.visibilityState ?? 0) === 1;
  // A deleted payment comes back with its invoice and credit, or the server says why it can't.
  /** Restore deleted credit notes (#342): the deleted view lists them, so it offers Restore. */
  const restoreCreditNotes = async (rows: GenericRow[]) => {
    const results = await Promise.allSettled(
      rows.map((r) =>
        updateCreditNote.mutateAsync({ sourceId: r.sourceId, body: { visibilityState: 0 } }),
      ),
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected.length)
      toast(
        `Restored ${rows.length - rejected.length} credit note(s); ${rejected.length} failed: ${(rejected[0].reason as Error)?.message ?? ""}`,
        "error",
      );
    else toast(`Restored ${rows.length} credit note(s)`, "success");
  };
  const restorePayment = async (p: PaymentRowExtended) => {
    try {
      await updatePayment.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 0 } });
      toast("Payment restored", "success");
    } catch (err) {
      toast(`Could not restore the payment: ${(err as Error).message}`, "error");
    }
  };
  const otherIncomeRows = otherIncomesQuery.data?.rows ?? [];
  const creditNoteRows = creditNotesQuery.data?.rows ?? [];
  const checkoutLinkRows = checkoutLinksQuery.data ?? [];

  // Open inline add payment
  const openInlineAddPayment = () => {
    setEditingPaymentId(null);
    setEditingLoaded(null);
    setEditingGateway(null);
    // Nothing pre-selected: the user picks the invoice the payment is for.
    setPayInvoiceSourceId("");
    setPayInvoice(null);
    setPayClientSourceId("");
    setPayDate(today);
    setPayMethod("Check");
    setPayNotes("");
    setPayNotifyClient(false);
    setPayAmount("");
    setPayCurrency(baseCurrency);
    setInlinePaymentOpen(true);
  };

  // Open inline edit payment, from the payment as the server has it now (with its version).
  const openInlineEditPayment = async (row: PaymentRowExtended) => {
    let p: PaymentRowExtended = row;
    let version: string | undefined;
    try {
      const detail = await apiGet<DetailResponse<PaymentRowExtended>>(
        `/api/resources/payments/${encodeURIComponent(row.sourceId)}`,
      );
      p = { ...row, ...detail.data };
      version = detail.version;
      // The payment's invoice, read on its own: it may be paid or archived (#217, #360).
      const invoiceId = p.invoiceSourceId;
      setPayInvoice(
        invoiceId
          ? (
              await apiGet<DetailResponse<InvoiceRow>>(
                `/api/resources/invoices/${encodeURIComponent(invoiceId)}`,
              )
            ).data
          : null,
      );
    } catch (err) {
      toast(`Could not open payment: ${(err as Error).message}`, "error");
      return;
    }
    const fields = {
      invoiceSourceId: p.invoiceSourceId ?? "",
      clientSourceId: p.clientSourceId ?? "",
      date: p.date ?? today,
      type: p.type ?? "Check",
      note: getPaymentNote(p),
      amount: String(p.amount ?? ""),
      currencyCode: p.currencyCode || baseCurrency,
    };
    setEditingPaymentId(p.sourceId);
    setEditingGateway(p.fromCredit ? null : p.gateway?.trim() || null);
    setEditingLoaded({ version, fields });
    setPayInvoiceSourceId(fields.invoiceSourceId);
    setPayClientSourceId(fields.clientSourceId);
    setPayDate(fields.date);
    setPayMethod(fields.type);
    setPayNotes(fields.note);
    setPayAmount(fields.amount);
    setPayCurrency(fields.currencyCode);
    setInlinePaymentOpen(true);
  };

  /** Only the fields the edit changed, so a save never writes back values it didn't touch. */
  const changedFields = (body: Record<string, string | null>) => {
    const loaded = editingLoaded?.fields ?? {};
    const same = (key: string, value: string | null) => {
      const before = loaded[key] ?? null;
      if (key === "amount")
        return before !== null && value !== null && toThousandths(before) === toThousandths(value);
      if (key === "currencyCode")
        return (before ?? "").toUpperCase() === (value ?? "").toUpperCase();
      return (before || null) === (value || null);
    };
    return Object.fromEntries(Object.entries(body).filter(([key, value]) => !same(key, value)));
  };

  const handleSelectInvoiceForPayment = (invSourceId: string, inv?: InvoiceRow) => {
    setPayInvoiceSourceId(invSourceId);
    setPayInvoice(inv ?? null);
    if (inv) {
      if (inv.clientSourceId) setPayClientSourceId(inv.clientSourceId);
      if (inv.currencyCode) setPayCurrency(inv.currencyCode);
      const dueCents = toThousandths(inv.outstanding ?? 0);
      if (!editingPaymentId) setPayAmount(dueCents > 0 ? fromThousandths(dueCents) : "");
    }
  };

  const handleSaveInlinePayment = async () => {
    if (editingPaymentId && editingGateway) {
      // An online payment is what the gateway took: only its notes change (refund to give money back).
      try {
        await updatePayment.mutateAsync({
          sourceId: editingPaymentId,
          body: { note: payNotes },
          expectedVersion: editingLoaded?.version,
        });
        toast("Payment notes updated", "success");
      } catch (err) {
        toast(`Could not save payment: ${(err as Error).message}`, "error");
        return;
      }
      setInlinePaymentOpen(false);
      setEditingPaymentId(null);
      return;
    }
    const parsed = parseAmount(payAmount);
    if (parsed === null || parsed <= 0) {
      toast("Please enter a payment amount greater than zero", "error");
      return;
    }
    // A pre-#459 fraction in JPY or UGX can be paid when it is exactly what's owed (#508).
    const problem = settleAmountProblem(parsed, payCurrency, [
      payInvoiceSourceId ? invoiceById.get(payInvoiceSourceId)?.outstanding : null,
      editingLoaded?.fields.amount ?? null,
    ]);
    if (problem) {
      toast(problem, "error");
      return;
    }
    // Integer cents for comparisons and the stored amount: no float drift.
    const amtCents = toThousandths(parsed);
    const amount = fromThousandths(amtCents);
    const inv = payInvoiceSourceId ? invoiceById.get(payInvoiceSourceId) : undefined;
    if (!inv) {
      toast("Choose the invoice this payment is for", "error");
      return;
    }
    const effectiveClientId = inv.clientSourceId || payClientSourceId || "";
    const invCurrency = (inv.currencyCode || baseCurrency).toUpperCase();
    if (payCurrency.toUpperCase() !== invCurrency) {
      toast(`This invoice is in ${invCurrency}; record the payment in ${invCurrency}`, "error");
      return;
    }
    const { owedThousandths: outstandingCents, extraThousandths } = overpaymentThousandths({
      amount,
      invoiceSourceId: inv.sourceId,
      invoiceOutstanding: inv.outstanding,
      editing:
        editingPaymentId && editingLoaded
          ? {
              invoiceSourceId: editingLoaded.fields.invoiceSourceId ?? null,
              amount: editingLoaded.fields.amount ?? null,
            }
          : null,
    });
    if (extraThousandths > 0) {
      const ok = window.confirm(
        `${money(amount, invCurrency)} is more than the ${money(thousandthsToAmount(outstandingCents), invCurrency)} still owed on this invoice. Record it anyway? The extra ${money(thousandthsToAmount(extraThousandths), invCurrency)} becomes credit for the client.`,
      );
      if (!ok) return;
    }

    try {
      if (editingPaymentId) {
        const changes = changedFields({
          invoiceSourceId: inv.sourceId,
          clientSourceId: effectiveClientId || null,
          date: payDate,
          type: payMethod,
          note: payNotes,
          amount,
          currencyCode: invCurrency,
        });
        if (Object.keys(changes).length > 0)
          await updatePayment.mutateAsync({
            sourceId: editingPaymentId,
            body: changes,
            expectedVersion: editingLoaded?.version,
          });
        toast("Invoice payment updated", "success");
      } else {
        await createPayment.mutateAsync({
          invoiceSourceId: inv.sourceId,
          clientSourceId: effectiveClientId || null,
          date: payDate,
          type: payMethod,
          note: payNotes,
          amount,
          currencyCode: invCurrency,
          sendClientNotification: payNotifyClient,
        });
        toast("Invoice payment recorded", "success");
      }
    } catch (err) {
      toast(`Could not save payment: ${(err as Error).message}`, "error");
      return;
    }
    setInlinePaymentOpen(false);
    setEditingPaymentId(null);
  };

  // Invoice Payments table columns
  // "Overpayment #0000008" or "Credit Note #0000004": the kind and number of the credit a payment
  // was applied from.
  const paymentCredits = useCreditNotesByIds(
    [...(paymentsQuery.data?.rows ?? []), ...(checkoutPaymentsQuery.data?.rows ?? [])].map(
      (p) => (p as { creditNoteSourceId?: string | null }).creditNoteSourceId,
    ),
  );
  const creditById = useMemo(
    () => new Map((paymentCredits.data ?? []).map((c) => [c.sourceId, c])),
    [paymentCredits.data],
  );
  const creditSourceLabel = (creditSourceId: string | null | undefined) => {
    const credit = creditSourceId ? creditById.get(creditSourceId) : undefined;
    return credit ? creditLabel(credit) : `Credit #${creditSourceId ?? ""}`;
  };

  const paymentColumns: ListColumn<PaymentRowExtended>[] = [
    {
      key: "client_invoice",
      header: "Client / Invoice Number",
      sortable: true,
      sortValue: (p) => (clientNames.get(p.clientSourceId ?? "") ?? "").toLowerCase(),
      render: (p) => {
        const clientName = clientNames.get(p.clientSourceId ?? "") ?? "Client";
        const invNum = p.invoiceSourceId
          ? (invoiceNumbers.get(p.invoiceSourceId) ?? p.invoiceSourceId)
          : null;
        const origin = paymentOrigin(p);
        return (
          <StackedCell
            accentBarColor={origin.color}
            accentBarLabel={origin.label}
            primary={clientName}
            secondary={
              <>
                {invNum ? (
                  <button
                    type="button"
                    style={{
                      border: 0,
                      background: "transparent",
                      padding: 0,
                      color: "var(--accent)",
                      cursor: "pointer",
                      fontSize: 12.5,
                      fontWeight: 500,
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (p.invoiceSourceId) {
                        navigate({
                          to: "/invoices/$invoiceId",
                          params: (prev) => ({ ...prev, invoiceId: p.invoiceSourceId! }),
                        });
                      }
                    }}
                  >
                    {invNum}
                  </button>
                ) : (
                  "—"
                )}
                <NarrowRowSummary>
                  <span>{money(p.amount, p.currencyCode || baseCurrency)}</span>
                </NarrowRowSummary>
              </>
            }
          />
        );
      },
    },
    {
      key: "date",
      header: "Payment Date",
      sortable: true,
      sortValue: (p) => p.date ?? "",
      render: (p) => (
        <span style={{ fontSize: 14, color: "var(--ui-navy)" }}>{formatDateShort(p.date)}</span>
      ),
    },
    {
      key: "type_gateway",
      header: "Type / Gateway",
      sortable: true,
      sortValue: (p) => (p.type ?? "").toLowerCase(),
      render: (p) => {
        const gw = getPaymentGatewayInfo(p);
        return (
          <StackedCell
            primary={p.type || "Check"}
            secondary={
              gw.isOnline ? (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    color: "var(--accent)",
                    fontWeight: 500,
                  }}
                >
                  <span>{gw.gatewayName ?? "Online"}</span>
                  {gw.chargeId && (
                    <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                      · {gw.chargeId}
                    </span>
                  )}
                </span>
              ) : p.fromCredit || p.creditNoteSourceId ? (
                <span>{creditSourceLabel(p.creditNoteSourceId)}</span>
              ) : undefined
            }
          />
        );
      },
    },
    {
      key: "notes",
      header: "Internal Notes",
      render: (p) => {
        const note = getPaymentNote(p);
        return note ? (
          <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{note}</span>
        ) : (
          <span className="faint">—</span>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      num: true,
      sortable: true,
      sortValue: (p) => Number(p.amount ?? 0),
      render: (p) => (
        <AmountStatusCell
          amount={p.amount}
          currency={p.currencyCode || baseCurrency}
          status="Paid"
        />
      ),
    },
  ];

  const paymentFilterFields: FilterField[] = [
    {
      key: "clientOrInvoice",
      label: "Client / Invoice #",
      type: "text",
      placeholder: "e.g. Acme Inc. or 0001",
      match: (row: PaymentRowExtended, val: string) => {
        const q = val.toLowerCase();
        const client = (clientNames.get(row.clientSourceId ?? "") ?? "").toLowerCase();
        const inv = (
          invoiceNumbers.get(row.invoiceSourceId ?? "") ??
          row.invoiceSourceId ??
          ""
        ).toLowerCase();
        return client.includes(q) || inv.includes(q);
      },
    },
    {
      key: "method",
      label: "Payment Method",
      type: "select",
      options: paymentMethodFilterOptions(
        paymentsQuery.data?.methods,
        paymentsTable?.filters?.method,
      ),
      match: (row: PaymentRowExtended, val: string) =>
        (row.type ?? "").toLowerCase() === val.toLowerCase(),
    },
    {
      key: "currency",
      label: "Currency",
      type: "select",
      options: currencyOptions(baseCurrency, ...(paymentsQuery.data?.currencies ?? [])),
      match: (row: PaymentRowExtended, val: string) =>
        (row.currencyCode || baseCurrency).toUpperCase() === val.toUpperCase(),
    },
    {
      key: "dateFrom",
      label: "Date From",
      type: "date",
      match: (row: PaymentRowExtended, val: string) => Boolean(row.date && row.date >= val),
    },
    {
      key: "dateTo",
      label: "Date To",
      type: "date",
      match: (row: PaymentRowExtended, val: string) => Boolean(row.date && row.date <= val),
    },
  ];

  // Other Income columns
  const otherIncomeColumns: ListColumn<GenericRow>[] = [
    {
      key: "source",
      header: "Source / Category",
      sortable: true,
      sortValue: (r) => (r.title ?? "").toLowerCase(),
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        const src = r.title || String(raw?.sourceName ?? raw?.source_name ?? "Other Income");
        const cat = String(
          (r as { categoryName?: string | null }).categoryName ??
            raw?.categoryName ??
            raw?.category_name ??
            "General Income",
        );
        const clientId = (r as { clientSourceId?: string | null }).clientSourceId;
        const client = clientId ? clientNames.get(clientId) : null;
        return (
          <StackedCell
            accentBarColor="var(--green)"
            primary={src}
            secondary={client ? `${cat} · ${client}` : cat}
          />
        );
      },
    },
    {
      key: "date",
      header: "Date",
      sortable: true,
      sortValue: (r) => r.issueDate ?? "",
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        return formatDateShort(r.issueDate ?? String(raw?.date ?? ""));
      },
    },
    {
      key: "method",
      header: "Payment Method",
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        return r.type || String(raw?.paymentType ?? raw?.payment_type ?? "—");
      },
    },
    {
      key: "notes",
      header: "Internal Notes",
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        const n = String(raw?.note ?? raw?.notes ?? "");
        return n ? <span className="muted">{n}</span> : <span className="faint">—</span>;
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      num: true,
      sortable: true,
      sortValue: (r) => Number(r.amount ?? 0),
      render: (r) => (
        <AmountStatusCell
          amount={r.amount}
          currency={r.currencyCode || baseCurrency}
          status="Paid"
        />
      ),
    },
  ];

  // Credit Notes columns
  const creditNoteColumns: ListColumn<GenericRow>[] = [
    {
      key: "client_num",
      header: "Client / Credit Note Number",
      sortable: true,
      sortValue: (r) => String(r.sourceNumber ?? r.sourceId),
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        const clientName =
          (r.clientSourceId ? clientNames.get(r.clientSourceId) : null) ||
          r.title ||
          String(raw?.current_organization ?? raw?.organization ?? "Client");
        const cnNum = r.sourceNumber || String(raw?.credit_number ?? r.sourceId);
        return (
          <StackedCell
            accentBarColor="var(--purple)"
            primary={clientName}
            secondary={<span style={{ color: "var(--accent)", fontWeight: 500 }}>{cnNum}</span>}
          />
        );
      },
    },
    {
      key: "date_type",
      header: "Issued Date / Type",
      sortable: true,
      sortValue: (r) => r.issueDate ?? "",
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        const dateStr = r.issueDate ?? String(raw?.create_date ?? raw?.date ?? "");
        const cType = String(raw?.credit_type ?? r.type ?? "Credit Note");
        return (
          <StackedCell
            primary={formatDateShort(dateStr)}
            secondary={<span style={{ textTransform: "capitalize" }}>{cType}</span>}
          />
        );
      },
    },
    {
      key: "description",
      header: "Description / Notes",
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        const desc = String(raw?.description ?? raw?.notes ?? "");
        const notes = String(raw?.notes ?? "");
        return (
          <StackedCell
            primary={desc || "Credit Note"}
            secondary={notes && notes !== desc ? notes : undefined}
          />
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      num: true,
      sortable: true,
      sortValue: (r) => Number(r.amount ?? 0),
      render: (r) => {
        const bal = creditNoteBalance(r);
        return (
          <AmountStatusCell
            amount={r.amount}
            currency={r.currencyCode || baseCurrency}
            status={bal.label}
            subtext={
              bal.label === "Partially Applied"
                ? `${money(thousandthsToAmount(bal.remainingCents), r.currencyCode || baseCurrency)} remaining`
                : undefined
            }
          />
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Payments"
        actions={
          <Dropdown label="More Actions">
            <button
              type="button"
              onClick={async () => {
                // Every active payment, as the few fields the export writes.
                const active = await allPayments();
                exportCsv(
                  "invoice-payments",
                  active.map((p) => ({
                    date: p.date,
                    client: p.clientName,
                    invoiceNumber: p.invoiceNumber ?? p.invoiceSourceId ?? "",
                    method: p.type ?? "",
                    gateway: p.gatewayName,
                    notes: p.note,
                    amount: p.amount,
                    currency: p.currencyCode ?? "",
                  })),
                );
                toast(`Exported ${active.length} invoice payments to CSV`, "success");
              }}
            >
              <Download size={15} /> Export Invoice Payments (CSV)
            </button>
            <button
              type="button"
              onClick={async () => {
                // Every active credit note (not just the page on screen).
                const every = await apiGet<{ data: { rows: GenericRow[] } }>(
                  incomeTabUrl("/api/credit-notes/list", null, { all: true }),
                ).then((r) => r.data.rows);
                exportCsv(
                  "credit-notes",
                  every.map((c) => {
                    const raw = parseMaybeJson(c.rawJson);
                    return {
                      creditNumber: c.sourceNumber ?? raw?.credit_number ?? c.sourceId,
                      client: c.title ?? raw?.organization ?? "",
                      date: c.issueDate ?? raw?.create_date ?? "",
                      type: raw?.credit_type ?? "credit",
                      description: raw?.description ?? "",
                      amount: c.amount,
                      currency: c.currencyCode ?? "",
                    };
                  }),
                );
                toast("Exported credit notes to CSV", "success");
              }}
            >
              <Download size={15} /> Export Credit Notes (CSV)
            </button>
            <button type="button" onClick={() => setShowImportModal(true)}>
              <Upload size={15} /> Import Payments (CSV)
            </button>
            <button
              type="button"
              onClick={async () => {
                // Every active and archived entry (deleted ones aren't exported).
                const [active, archived] = await Promise.all(
                  ["active", "archived"].map((view) =>
                    apiGet<{ data: { rows: GenericRow[] } }>(
                      incomeTabUrl("/api/other-income/list", null, { all: true, view }),
                    ).then((r) => r.data.rows),
                  ),
                );
                const rows = [...active, ...archived];
                const names = new Map(
                  rows.map((r) => [String(r.clientSourceId ?? ""), String(r.clientName ?? "")]),
                );
                exportCsv(
                  "other-income",
                  rows.map((r) => otherIncomeCsvRow(r, names)),
                );
                toast(`Exported ${rows.length} other income entries to CSV`, "success");
              }}
            >
              <Download size={15} /> Export Other Income (CSV)
            </button>
            <button type="button" onClick={() => setShowOtherImport(true)}>
              <Upload size={15} /> Import Other Income (CSV)
            </button>
            {canSeeReports ? (
              <>
                <button
                  type="button"
                  onClick={() =>
                    navigate({
                      to: "/reports/$reportId",
                      params: (prev) => ({ ...prev, reportId: "payments-collected" }),
                    })
                  }
                >
                  <BarChart3 size={15} /> Payments Collected Report
                </button>
                <button
                  type="button"
                  onClick={() =>
                    navigate({
                      to: "/reports/$reportId",
                      params: (prev) => ({ ...prev, reportId: "online-payments" }),
                    })
                  }
                >
                  <BarChart3 size={15} /> Online Payments Report
                </button>
              </>
            ) : null}
            {canSeeSettings ? (
              <>
                <button
                  type="button"
                  onClick={() =>
                    navigate({
                      to: "/settings/$section",
                      params: (prev) => ({ ...prev, section: "payments" }),
                    })
                  }
                >
                  <Settings size={15} /> Online Payment Settings
                </button>
                <button
                  type="button"
                  onClick={() =>
                    navigate({
                      to: "/settings/$section",
                      params: (prev) => ({ ...prev, section: "recurring-templates" }),
                    })
                  }
                >
                  <Settings size={15} /> Auto-apply Credit Setting
                </button>
              </>
            ) : null}
          </Dropdown>
        }
      />

      <OnboardingBanner
        headline="Track and Manage All Invoice Payments"
        storageKey="payments"
        columns={[
          {
            title: "See Your Invoice Income",
            description: "View all the invoice payments you've received in a single place.",
            illustration: "payment-eye",
          },
          {
            title: "Get the Bigger Picture",
            description: "See which payments make up Invoice Income on your P&L report.",
            ctaLabel: "View Report",
            onCtaClick: () =>
              navigate({
                to: "/reports/$reportId",
                params: (prev) => ({ ...prev, reportId: "profit-loss" }),
              }),
            illustration: "payment-chart",
          },
          {
            title: "Manage Payments Quickly",
            description: "Add, edit, and delete invoice payments right from here.",
            illustration: "payment-coin",
          },
        ]}
      />

      <FolderSubTabs<PaymentsSubTab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "invoice", label: "Invoice Payments" },
          { value: "checkout", label: "Checkout Link Payments" },
          { value: "other", label: "Other Income" },
          {
            value: "credit_notes",
            label: "Credit Notes",
            count: creditNotesQuery.data?.activeCount ?? 0,
          },
        ]}
      />

      {/* TAB 1: INVOICE PAYMENTS */}
      {tab === "invoice" && (
        <DataTable<PaymentRowExtended>
          title="All Invoice Payments"
          rows={paymentRows}
          columns={paymentColumns}
          rowKey={(p) => p.sourceId}
          onQuickAdd={openInlineAddPayment}
          quickAddTitle="Add a new payment"
          searchPlaceholder="Search"
          filterFields={paymentFilterFields}
          server={{
            total: paymentsQuery.data?.total ?? 0,
            onQueryChange: setPaymentsTable,
            selectAll: () => allPayments(paymentsTable, false),
          }}
          noticeBanner={
            inlinePaymentOpen ? (
              <div
                className="card pad"
                style={{
                  background: "var(--surface-subtle)",
                  border: "2px solid var(--ui-green)",
                  borderRadius: 8,
                  padding: "14px 16px",
                  marginBottom: 8,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 10,
                  }}
                >
                  <strong style={{ color: "var(--ui-navy)", fontSize: 13.5 }}>
                    {editingPaymentId ? "Edit Invoice Payment" : "Record New Invoice Payment"}
                  </strong>
                  {editingGateway ? (
                    <span
                      className="muted"
                      role="note"
                      style={{ fontSize: 12.5, flex: 1, marginLeft: 12 }}
                    >
                      Paid online through {editingGateway}: only the notes can change. To give money
                      back, refund the payment.
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => {
                      setInlinePaymentOpen(false);
                      setEditingPaymentId(null);
                    }}
                  >
                    <X size={14} />
                  </button>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1.6fr 1fr 1fr 1.3fr 1fr auto",
                    gap: 10,
                    alignItems: "end",
                  }}
                >
                  <div className="field">
                    <label htmlFor="pay-invoice">Client / Invoice</label>
                    <OwedInvoicePicker
                      id="pay-invoice"
                      value={payInvoiceSourceId}
                      selected={payInvoice ?? undefined}
                      disabled={Boolean(editingGateway)}
                      placeholder="Select Invoice…"
                      label={(inv) => {
                        const dueCents = toThousandths(inv.outstanding ?? 0);
                        const name =
                          (inv as { clientName?: string }).clientName ||
                          clientNames.get(inv.clientSourceId ?? "") ||
                          "Client";
                        return `${name}: #${inv.invoiceNumber ?? inv.sourceId} (${
                          dueCents > 0
                            ? `${money(thousandthsToAmount(dueCents), inv.currencyCode || undefined)} due`
                            : `${money(inv.amount, inv.currencyCode || undefined)}, paid`
                        })`;
                      }}
                      onChange={(id, inv) => handleSelectInvoiceForPayment(id, inv)}
                    />
                  </div>
                  <div className="field">
                    <label>Payment Date</label>
                    <DatePicker
                      aria-label="Payment Date"
                      value={payDate}
                      disabled={Boolean(editingGateway)}
                      onChange={(v) => setPayDate(v)}
                    />
                  </div>
                  <div className="field">
                    <label>Payment Method</label>
                    <select
                      className="select"
                      value={payMethod}
                      disabled={Boolean(editingGateway)}
                      onChange={(e) => setPayMethod(e.target.value)}
                    >
                      {paymentMethodOptions(editingLoaded?.fields.type ?? payMethod).map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Internal Notes</label>
                    <input
                      type="text"
                      className="input"
                      placeholder="Add payment notes…"
                      value={payNotes}
                      onChange={(e) => setPayNotes(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Amount ({payCurrency})</label>
                    <div style={{ display: "flex", gap: 4 }}>
                      <DecimalInput
                        currency={payCurrency}
                        className="input"
                        aria-label={`Amount (${payCurrency})`}
                        style={{ textAlign: "right", flex: 1 }}
                        maxDecimals={settleDecimals(payCurrency, [
                          payInvoiceSourceId
                            ? invoiceById.get(payInvoiceSourceId)?.outstanding
                            : null,
                          editingLoaded?.fields.amount ?? null,
                        ])}
                        placeholder={moneyDecimals(payCurrency) === 0 ? "0" : "0.00"}
                        value={payAmount}
                        disabled={Boolean(editingGateway)}
                        onValueChange={(_, text) => setPayAmount(text)}
                      />
                      <select
                        className="select"
                        style={{ width: 74, padding: "0 6px" }}
                        value={payCurrency}
                        disabled={Boolean(editingGateway)}
                        onChange={(e) => setPayCurrency(e.target.value)}
                      >
                        {currencyOptions(payCurrency, baseCurrency).map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  {!editingPaymentId && (
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 13,
                        cursor: "pointer",
                        alignSelf: "center",
                      }}
                    >
                      <input
                        type="checkbox"
                        className="ui-checkbox"
                        checked={payNotifyClient}
                        onChange={(e) => setPayNotifyClient(e.target.checked)}
                      />
                      Send client a payment notification email
                    </label>
                  )}
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn primary sm"
                      style={{ height: 36, padding: "0 14px" }}
                      disabled={createPayment.isPending || updatePayment.isPending}
                      onClick={handleSaveInlinePayment}
                    >
                      <Check size={14} /> Save
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      style={{ height: 36 }}
                      onClick={() => {
                        setInlinePaymentOpen(false);
                        setEditingPaymentId(null);
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            ) : undefined
          }
          onRowClick={(p) => {
            if (p.invoiceSourceId) {
              navigate({
                to: "/invoices/$invoiceId",
                params: (prev) => ({ ...prev, invoiceId: p.invoiceSourceId! }),
              });
            } else {
              void openInlineEditPayment(p);
            }
          }}
          onEditRow={(p) =>
            isDeletedPayment(p)
              ? toast("Restore this payment to edit it", "default")
              : void openInlineEditPayment(p)
          }
          // Online (Stripe, PayPal) payments can only be refunded, never deleted (FreshBooks).
          canDeleteRow={(p) => !isOnlinePayment(p) && !isDeletedPayment(p)}
          onDeleteRow={
            !canDeletePayments
              ? undefined
              : async (p) => {
                  const effect = p.invoiceSourceId
                    ? " The linked invoice will show this amount as unpaid again."
                    : "";
                  if (
                    !window.confirm(
                      `Delete this payment of ${money(p.amount, p.currencyCode ?? undefined)}?${effect}`,
                    )
                  )
                    return;
                  try {
                    await deletePayment.mutateAsync(p.sourceId);
                    toast("Payment deleted", "success");
                  } catch (err) {
                    toast(`Could not delete payment: ${(err as Error).message}`, "error");
                  }
                }
          }
          onBulkDelete={
            !canDeletePayments
              ? undefined
              : async (rows) => {
                  const linked = rows.filter((r) => r.invoiceSourceId).length;
                  const effect = linked
                    ? ` ${linked} linked invoice(s) will show these amounts as unpaid again.`
                    : "";
                  if (!window.confirm(`Delete ${rows.length} payment(s)?${effect}`)) return;
                  const results = await Promise.allSettled(
                    rows.map((r) => deletePayment.mutateAsync(r.sourceId)),
                  );
                  const failed = results.filter((r) => r.status === "rejected").length;
                  if (failed)
                    toast(`Deleted ${rows.length - failed} payment(s); ${failed} failed`, "error");
                  else toast(`Deleted ${rows.length} payment(s)`, "success");
                }
          }
          moreRowActions={[
            {
              label: "Restore",
              onClick: (p) => void restorePayment(p),
              isVisible: (p) => isDeletedPayment(p),
            },
            {
              label: "Refund",
              onClick: (p) => setRefunding(p),
              isVisible: (p) =>
                canRefund && !isDeletedPayment(p) && isStripePayment(p) && hasRefundableLeft(p),
            },
            {
              label: "View Invoice",
              icon: <FileText size={14} />,
              onClick: (p) => {
                if (p.invoiceSourceId) {
                  navigate({
                    to: "/invoices/$invoiceId",
                    params: (prev) => ({ ...prev, invoiceId: p.invoiceSourceId! }),
                  });
                } else {
                  toast("No linked invoice on this payment", "default");
                }
              },
            },
          ]}
          loading={paymentsQuery.isLoading}
          loadError={paymentsQuery.data ? undefined : paymentsQuery.error}
          onRetry={() => void paymentsQuery.refetch()}
          resourceLabel="Invoice Payments"
        />
      )}

      {/* TAB 2: CHECKOUT LINK PAYMENTS */}
      {tab === "checkout" && (
        <div>
          <div
            className="card pad mb"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              background: "linear-gradient(90deg, var(--info-bg) 0%, var(--surface) 100%)",
            }}
          >
            <div>
              <h3 style={{ margin: "0 0 4px", color: "var(--ui-navy)" }}>
                Accept Instant Payments with Checkout Links
              </h3>
              <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
                Share reusable payment links for fixed-price products, workshops, or consultations.{" "}
                {checkoutLinkRows.length > 0 &&
                  `You have ${checkoutLinkRows.length} active checkout link(s).`}
              </p>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button
                type="button"
                className="btn primary"
                onClick={() => navigate({ to: "/checkout-links" })}
              >
                <Link2 size={15} /> Manage Checkout Links
              </button>
            </div>
          </div>

          <DataTable<PaymentRowExtended>
            title="All Checkout Link Payments"
            rows={checkoutPaymentsQuery.data?.rows ?? []}
            columns={paymentColumns}
            rowKey={(p) => p.sourceId}
            onQuickAdd={() => navigate({ to: "/checkout-links" })}
            quickAddTitle="Create a Checkout Link"
            loading={checkoutPaymentsQuery.isLoading}
            loadError={checkoutPaymentsQuery.data ? undefined : checkoutPaymentsQuery.error}
            onRetry={() => void checkoutPaymentsQuery.refetch()}
            server={{
              total: checkoutPaymentsQuery.data?.total ?? 0,
              onQueryChange: setCheckoutTable,
              selectAll: () => allPayments(checkoutTable, true),
            }}
            emptyMessage="No checkout link payments recorded yet. Create a Checkout Link to start collecting payments."
            resourceLabel="Checkout Link Payments"
          />
        </div>
      )}

      {/* TAB 3: OTHER INCOME */}
      {tab === "other" && (
        <DataTable<GenericRow>
          title="All Other Income"
          rows={otherIncomeRows}
          columns={otherIncomeColumns}
          rowKey={(r) => r.sourceId}
          server={{
            total: otherIncomesQuery.data?.total ?? 0,
            onQueryChange: setOtherTable,
            selectAll: () =>
              apiGet<{ data: { rows: GenericRow[] } }>(
                incomeTabUrl("/api/other-income/list", otherTable, { all: true }),
              ).then((r) => r.data.rows),
          }}
          onQuickAdd={() => setOtherForm("new")}
          quickAddTitle="Record Other Income"
          noticeBanner={
            otherForm ? (
              <OtherIncomeForm
                key={otherForm === "new" ? "new" : otherForm.sourceId}
                row={otherForm === "new" ? null : otherForm}
                past={otherIncomesQuery.data?.past ?? []}
                pastCategories={otherIncomesQuery.data?.categories ?? []}
                onClose={() => setOtherForm(null)}
              />
            ) : undefined
          }
          onEditRow={(r) => setOtherForm(r)}
          getVisibilityState={otherIncomeTableVisibility}
          onArchiveRow={async (r) => {
            const archived = otherIncomeVisibility(r) !== 0;
            try {
              await updateOtherIncome.mutateAsync({
                sourceId: r.sourceId,
                body: { visibilityState: archived ? 0 : 2 },
              });
              toast(
                archived
                  ? "Other income restored"
                  : "Other income archived. Find it under View Archived Other Income.",
                "success",
              );
            } catch (err) {
              toast(`Could not update income entry: ${(err as Error).message}`, "error");
            }
          }}
          onBulkArchive={async (rows) => {
            const results = await Promise.allSettled(
              rows.map((r) =>
                updateOtherIncome.mutateAsync({
                  sourceId: r.sourceId,
                  body: { visibilityState: 2 },
                }),
              ),
            );
            const failed = results.filter((r) => r.status === "rejected").length;
            if (failed)
              toast(`Archived ${rows.length - failed} entries; ${failed} failed`, "error");
            else toast(`Archived ${rows.length} entries`, "success");
          }}
          moreRowActions={[
            {
              label: "Restore",
              isVisible: (r) => otherIncomeVisibility(r) !== 0,
              onClick: async (r) => {
                try {
                  await updateOtherIncome.mutateAsync({
                    sourceId: r.sourceId,
                    body: { visibilityState: 0 },
                  });
                  toast("Other income restored", "success");
                } catch (err) {
                  toast(`Could not restore income entry: ${(err as Error).message}`, "error");
                }
              },
            },
          ]}
          onDeleteRow={
            !canDeleteOtherIncome
              ? undefined
              : async (r) => {
                  if (
                    !window.confirm(
                      "Delete this income entry? You can restore it from the deleted other income list.",
                    )
                  )
                    return;
                  try {
                    await deleteOtherIncome.mutateAsync(r.sourceId);
                    toast("Other income entry deleted", "success");
                  } catch (err) {
                    toast(`Could not delete income entry: ${(err as Error).message}`, "error");
                  }
                }
          }
          canDeleteRow={(r) => otherIncomeVisibility(r) !== 1}
          confirmDelete={false}
          onBulkDelete={
            !canDeleteOtherIncome
              ? undefined
              : async (rows) => {
                  if (
                    !window.confirm(
                      `Delete ${rows.length} income entr${rows.length === 1 ? "y" : "ies"}? You can restore them from the deleted other income list.`,
                    )
                  )
                    return;
                  const results = await Promise.allSettled(
                    rows.map((r) => deleteOtherIncome.mutateAsync(r.sourceId)),
                  );
                  const failed = results.filter((r) => r.status === "rejected").length;
                  if (failed)
                    toast(`Deleted ${rows.length - failed} entries; ${failed} failed`, "error");
                  else toast(`Deleted ${rows.length} entries`, "success");
                }
          }
          loading={otherIncomesQuery.isLoading}
          loadError={otherIncomesQuery.data ? undefined : otherIncomesQuery.error}
          onRetry={() => void otherIncomesQuery.refetch()}
          emptyMessage="No other income recorded yet. Click [+] above to log non-invoice income."
          resourceLabel="Other Income"
        />
      )}

      {/* TAB 4: CREDIT NOTES */}
      {tab === "credit_notes" && (
        <DataTable<GenericRow>
          title="All Credit Notes"
          rows={creditNoteRows}
          columns={creditNoteColumns}
          rowKey={(r) => r.sourceId}
          server={{
            total: creditNotesQuery.data?.total ?? 0,
            onQueryChange: setCreditTable,
            selectAll: () =>
              apiGet<{ data: { rows: GenericRow[] } }>(
                incomeTabUrl("/api/credit-notes/list", creditTable, { all: true }),
              ).then((r) => r.data.rows),
          }}
          onQuickAdd={() => setShowNewCreditNote(true)}
          quickAddTitle="New Credit Note"
          onRowClick={(r) => setViewingCreditNote(r)}
          onEditRow={(r) =>
            // An overpayment credit follows its invoice's payments: it is viewed, not edited.
            isOverpaymentCreditType(
              (r as unknown as { creditType?: string | null }).creditType ?? r.rawJson?.credit_type,
            ) || !canEditCredits
              ? setViewingCreditNote(r)
              : setEditingCreditNote(r)
          }
          onDeleteRow={
            !canDeleteCredits
              ? undefined
              : async (r) => {
                  if (
                    !window.confirm(
                      "Delete this credit note? Credit already applied to invoices stays recorded as payments. You can restore it from the deleted view.",
                    )
                  )
                    return;
                  try {
                    await deleteCreditNote.mutateAsync(r.sourceId);
                    toast("Credit note deleted", "success");
                  } catch (err) {
                    toast(`Could not delete credit note: ${(err as Error).message}`, "error");
                  }
                }
          }
          onBulkDelete={
            !canDeleteCredits
              ? undefined
              : async (rows) => {
                  if (
                    !window.confirm(
                      `Delete ${rows.length} credit note(s)? You can restore them from the deleted view.`,
                    )
                  )
                    return;
                  const results = await Promise.allSettled(
                    rows.map((r) => deleteCreditNote.mutateAsync(r.sourceId)),
                  );
                  const failed = results.filter((r) => r.status === "rejected").length;
                  if (failed)
                    toast(
                      `Deleted ${rows.length - failed} credit note(s); ${failed} failed`,
                      "error",
                    );
                  else toast(`Deleted ${rows.length} credit note(s)`, "success");
                }
          }
          onRestoreRow={canEditCredits ? (r) => void restoreCreditNotes([r]) : undefined}
          onBulkRestore={canEditCredits ? (rows) => void restoreCreditNotes(rows) : undefined}
          moreRowActions={[
            {
              label: "View Credit Note Sheet",
              icon: <Eye size={14} />,
              onClick: (r) => setViewingCreditNote(r),
            },
            {
              label: "Apply to Invoice",
              icon: <DollarSign size={14} />,
              onClick: (r) => setApplyingCreditNote(r),
            },
          ]}
          loading={creditNotesQuery.isLoading}
          loadError={creditNotesQuery.data ? undefined : creditNotesQuery.error}
          onRetry={() => void creditNotesQuery.refetch()}
          emptyMessage="No credit notes found."
          resourceLabel="Credit Notes"
        />
      )}

      {/* Modal: Click-to-view Credit Note PaperDocumentSheet */}
      {viewingCreditNote && (
        <CreditNotePreviewModal
          creditNote={viewingCreditNote}
          clientById={clientById}
          onClose={() => setViewingCreditNote(null)}
          onApplyToInvoice={() => {
            const cn = viewingCreditNote;
            setViewingCreditNote(null);
            setApplyingCreditNote(cn);
          }}
        />
      )}

      {/* Modal: Edit Credit Note */}
      {editingCreditNote && (
        <NewCreditNoteModal
          existing={editingCreditNote}
          onClose={() => setEditingCreditNote(null)}
          onSave={async (payload) => {
            try {
              await updateCreditNote.mutateAsync({
                sourceId: editingCreditNote.sourceId,
                body: payload,
              });
              toast("Credit note updated", "success");
              setEditingCreditNote(null);
            } catch (err) {
              toast(`Could not update credit note: ${(err as Error).message}`, "error");
            }
          }}
          saving={updateCreditNote.isPending}
        />
      )}

      {/* Modal: New Credit Note */}
      {showNewCreditNote && (
        <NewCreditNoteModal
          onClose={() => setShowNewCreditNote(false)}
          onSave={async (payload) => {
            try {
              await createCreditNote.mutateAsync(payload);
              toast("Credit note created", "success");
              setShowNewCreditNote(false);
            } catch (err) {
              toast(`Could not create credit note: ${(err as Error).message}`, "error");
            }
          }}
          saving={createCreditNote.isPending}
        />
      )}

      {/* Modal: Apply Credit Note to Invoice */}
      {applyingCreditNote && (
        <ApplyCreditToInvoiceModal
          creditNote={applyingCreditNote}
          clientNames={clientNames}
          onClose={() => setApplyingCreditNote(null)}
          onApply={async ({ invoiceSourceId, clientSourceId, amount, currencyCode, date }) => {
            const cnNum =
              applyingCreditNote.sourceNumber ??
              String(
                parseMaybeJson(applyingCreditNote.rawJson)?.credit_number ??
                  applyingCreditNote.sourceId,
              );
            try {
              // The server recomputes the credit note's remaining balance and the invoice balance
              // from this payment, so the note is only "applied" once all of it has been used.
              await createPayment.mutateAsync({
                invoiceSourceId,
                clientSourceId,
                amount,
                currencyCode,
                date: date || today,
                type: "Credit",
                creditNoteSourceId: applyingCreditNote.sourceId,
                fromCredit: true,
                note: `Applied from Credit Note #${cnNum}`,
              });
            } catch (err) {
              toast(`Could not apply credit: ${(err as Error).message}`, "error");
              return;
            }
            await Promise.all([
              qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] }),
              qc.invalidateQueries({ queryKey: ["resources", "invoices"] }),
              qc.invalidateQueries({ queryKey: ["resources", "clients"] }),
            ]);
            toast(`Applied ${money(amount, currencyCode)} from Credit Note #${cnNum}`, "success");
            setApplyingCreditNote(null);
          }}
        />
      )}

      {refunding ? (
        <RefundPaymentModal
          payment={refunding}
          onClose={() => setRefunding(null)}
          onDone={() => {
            setRefunding(null);
            void paymentsQuery.refetch();
          }}
        />
      ) : null}

      {showOtherImport && <ImportOtherIncomeCsvModal onClose={() => setShowOtherImport(false)} />}

      {/* Modal: Import Payments CSV */}
      {showImportModal && (
        <ImportPaymentsCsvModal
          findInvoices={fetchInvoicesByNumbers}
          onClose={() => setShowImportModal(false)}
          onImport={async (items) => {
            let ok = 0;
            for (const item of items) {
              try {
                await createPayment.mutateAsync(item);
                ok++;
              } catch (err) {
                toast(
                  `Imported ${ok} of ${items.length} payments, then stopped: ${(err as Error).message}. Remove the imported rows before retrying.`,
                  "error",
                );
                return;
              }
            }
            toast(`Imported ${ok} payment(s)`, "success");
            setShowImportModal(false);
          }}
        />
      )}
    </>
  );
}

/**
 * Credit note balance from the server-maintained columns (amount, remainingAmount/balance).
 * The server recomputes the remaining credit from payments applied from the note.
 */
function creditNoteBalance(r: GenericRow): {
  totalCents: number;
  remainingCents: number;
  label: "Active" | "Partially Applied" | "Applied";
} {
  const raw = parseMaybeJson(r.rawJson) ?? {};
  const totalCents = toThousandths(
    (r.amount ?? (raw.amount as Raw | undefined)?.amount ?? 0) as string | number,
  );
  const cols = r as unknown as { remainingAmount?: string | null; balance?: string | null };
  const stored = cols.remainingAmount ?? cols.balance ?? raw.remaining_credit;
  const remainingCents =
    stored === null || stored === undefined || stored === ""
      ? totalCents
      : Math.max(0, toThousandths(stored as string | number));
  const label =
    remainingCents <= 0 && totalCents > 0
      ? "Applied"
      : remainingCents < totalCents
        ? "Partially Applied"
        : "Active";
  return { totalCents, remainingCents, label };
}

// ---------- Credit Note PaperDocumentSheet Modal ----------
function CreditNotePreviewModal({
  creditNote,
  clientById,
  onClose,
  onApplyToInvoice,
}: {
  creditNote: GenericRow;
  clientById: Map<string, ClientRow>;
  onClose: () => void;
  onApplyToInvoice: () => void;
}) {
  const raw = parseMaybeJson(creditNote.rawJson) ?? {};
  const clientRow = creditNote.clientSourceId
    ? clientById.get(creditNote.clientSourceId)
    : undefined;
  const cnNumber = creditNote.sourceNumber || String(raw.credit_number ?? creditNote.sourceId);
  const currency = creditNote.currencyCode || String(raw.currency_code ?? "") || defaultCurrency();
  const amt = Number(creditNote.amount ?? (raw.amount as Raw | undefined)?.amount ?? 0);
  const desc = String(raw.description ?? raw.notes ?? "Credit Adjustment");
  const cType = String(raw.credit_type ?? creditNote.type ?? "overpayment");
  const preview = creditNotePreviewLines(creditNote, {
    name: cType === "overpayment" ? "Invoice Overpayment Credit" : "Prepayment / Credit Note",
    description: desc,
  });

  const docData: PaperDocumentData = {
    type: "credit_note",
    documentNumber: cnNumber,
    status: creditNoteBalance(creditNote).label,
    issueDate: creditNote.issueDate || String(raw.create_date ?? raw.date ?? ""),
    dueDate: cType.toUpperCase(),
    currencyCode: currency,
    client: {
      organization:
        clientRow?.organization ||
        String(raw.current_organization ?? raw.organization ?? creditNote.title ?? "Client"),
      contactName: [
        clientRow?.firstName ?? (raw.fname ? String(raw.fname) : ""),
        clientRow?.lastName ?? (raw.lname ? String(raw.lname) : ""),
      ]
        .filter(Boolean)
        .join(" "),
      email: clientRow?.email ?? undefined,
      street: String(raw.street ?? ""),
      city: String(raw.city ?? ""),
      province: String(raw.province ?? ""),
      postalCode: String(raw.code ?? ""),
      country: String(raw.country ?? ""),
    },
    // The credit's own lines and taxes (a taxable credit note), or one line for the amount.
    lines: preview.lines,
    subtotal: preview.totals.subtotal,
    taxes: preview.totals.taxes,
    total: preview.totals.total,
    amountDue: amt,
    notes: String(raw.notes ?? ""),
    terms: String(raw.terms ?? ""),
  };

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox
        onClose={onClose}

        style={{
          width: 920,
          maxWidth: "calc(100vw - 32px)",
          maxHeight: "calc(100vh - 48px)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div className="modal-head">
          <h3>Credit Note #{cnNumber}</h3>
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
            <button type="button" className="btn sm" onClick={() => window.print()}>
              <Printer size={14} /> Print
            </button>
            <button type="button" className="btn primary sm" onClick={onApplyToInvoice}>
              <DollarSign size={14} /> Apply to Invoice
            </button>
            <button type="button" className="icon-x" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>
        <div
          className="modal-body"
          style={{ overflowY: "auto", background: "var(--surface-muted)", padding: 24 }}
        >
          <PaperDocumentSheet
            data={docData}
            statusBanner={
              <DocumentStatusBanner
                status={(() => {
                  const l = creditNoteBalance(creditNote).label;
                  return l === "Applied" ? "paid" : l === "Partially Applied" ? "partial" : "sent";
                })()}
                message={`Credit Note #${cnNumber} (${cType}): ${money(amt, currency)} total credit, ${money(
                  thousandthsToAmount(creditNoteBalance(creditNote).remainingCents),
                  currency,
                )} remaining`}
                actionLabel="Apply to Invoice"
                onAction={onApplyToInvoice}
              />
            }
          />
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

// ---------- New Credit Note Modal ----------
function NewCreditNoteModal({
  existing,
  onClose,
  onSave,
  saving,
}: {
  /** Edit this credit note instead of making a new one: its client, number and currency stay. */
  existing?: GenericRow | null;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const today = useToday();
  const editing = Boolean(existing);
  const existingRaw = existing ? (parseMaybeJson(existing.rawJson) ?? {}) : {};
  const field = (key: string) =>
    existing ? (existing as unknown as Record<string, unknown>)[key] : undefined;
  const [clientSourceId, setClientSourceId] = useState(() => existing?.clientSourceId ?? "");
  // Blank = the server assigns the next unused number.
  const [creditNumber, setCreditNumber] = useState(() =>
    existing ? String(existing.sourceNumber ?? existingRaw.credit_number ?? "") : "",
  );
  const [issueDate, setIssueDate] = useState(() =>
    existing ? String(existing.issueDate ?? existingRaw.create_date ?? today).slice(0, 10) : today,
  );
  const [creditType, setCreditType] = useState(() =>
    String(field("creditType") ?? existingRaw.credit_type ?? "credit"),
  );
  const [currencyCode, setCurrencyCode] = useState(
    () => existing?.currencyCode || defaultCurrency(),
  );
  const [description, setDescription] = useState(() =>
    existing ? String(field("description") ?? existingRaw.description ?? "") : "",
  );
  // Line items with taxes, like an invoice (FreshBooks credit notes are itemized and taxable).
  const [lines, setLines] = useState<CreditLineDraft[]>(() =>
    existing ? creditNoteToDrafts(existing) : [emptyCreditLine("line-1")],
  );
  const [notes, setNotes] = useState(() =>
    existing ? String(field("notes") ?? existingRaw.notes ?? "") : "",
  );
  const taxesQuery = useResourceList<GenericRow>("taxes");
  const taxOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ id: string; name: string; percent: number; compound: boolean }> = [];
    for (const t of taxesQuery.data ?? []) {
      const raw = parseMaybeJson(t.rawJson) ?? {};
      const name = String(raw.name ?? t.title ?? "").trim();
      const percent = Number((raw.amount as unknown) ?? t.amount ?? 0) || 0;
      if (!name || seen.has(`${name}:${percent}`)) continue;
      seen.add(`${name}:${percent}`);
      out.push({
        id: t.sourceId,
        name,
        percent,
        compound: Boolean((t as { compound?: unknown }).compound ?? raw.compound),
      });
    }
    return out;
  }, [taxesQuery.data]);
  const isCompound = useMemo(() => compoundTaxLookup(taxOptions), [taxOptions]);
  const totals = creditDraftTotals(lines, isCompound);
  const problem = creditDraftProblem(lines);
  const updateLine = (id: string, patch: Partial<CreditLineDraft>) =>
    setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const [notifyClient, setNotifyClient] = useState(false);

  const selectedClient = usePickedClient(clientSourceId || undefined);
  const clientDisplay =
    selectedClient?.organization ||
    [selectedClient?.firstName, selectedClient?.lastName].filter(Boolean).join(" ") ||
    "Client";

  return (
    <Modal
      title={
        editing ? `Edit Credit Note #${creditNumber || existing?.sourceId}` : "New Credit Note"
      }
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving || !clientSourceId || problem !== null}
            title={!clientSourceId ? "Select a client" : (problem ?? undefined)}
            onClick={() =>
              onSave(
                editing
                  ? {
                      // The server refuses a date after the credit was first used, a total below
                      // what was used (#232) and dates in a locked period.
                      date: issueDate,
                      lines: creditDraftToApiLines(lines, currencyCode),
                      description: description || "Credit Note",
                      notes,
                    }
                  : {
                      ...(creditNumber.trim() ? { creditNumber: creditNumber.trim() } : {}),
                      title: clientDisplay,
                      organization: clientDisplay,
                      current_organization: clientDisplay,
                      clientSourceId,
                      type: creditType,
                      credit_type: creditType,
                      issueDate,
                      create_date: issueDate,
                      currencyCode,
                      currency_code: currencyCode,
                      // The server works out the amount and the taxes from the lines.
                      lines: creditDraftToApiLines(lines, currencyCode),
                      amount: storedMoney(totals.total, currencyCode),
                      description: description || "Credit Note",
                      notes,
                      status: "created",
                      display_status: "created",
                      // Emails the client the credit (src/server/notifications).
                      sendClientNotification: notifyClient,
                    },
              )
            }
          >
            {saving ? "Saving…" : "Save Credit Note"}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <Field label="Client" required>
          <ClientPicker
            value={clientSourceId}
            disabled={editing}
            onChange={(id, cl) => {
              setClientSourceId(id);
              if (cl?.currencyCode) setCurrencyCode(cl.currencyCode);
            }}
          />
        </Field>
        {editing ? (
          <Field label="Credit Note Number">
            <input className="input" value={creditNumber} disabled readOnly />
          </Field>
        ) : (
          <TextField
            label="Credit Note Number"
            value={creditNumber}
            onChange={setCreditNumber}
            placeholder="Assigned automatically"
          />
        )}
        <Field label="Issue Date">
          <DatePicker value={issueDate} onChange={setIssueDate} />
        </Field>
        <Field label="Credit Type">
          <select
            className="select"
            value={creditType}
            disabled={editing}
            onChange={(e) => setCreditType(e.target.value)}
          >
            <option value="credit">Credit Note</option>
            <option value="prepayment">Prepayment</option>
          </select>
        </Field>
        <Field label="Currency">
          <select
            className="select"
            value={currencyCode}
            disabled={editing}
            onChange={(e) => setCurrencyCode(e.target.value)}
          >
            {currencyOptions(currencyCode, defaultCurrency()).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </Field>
        <TextField
          label="Description"
          value={description}
          onChange={setDescription}
          placeholder="e.g. Service credit"
          full
        />
        <TextField label="Internal Notes" value={notes} onChange={setNotes} full />
      </div>
      <div style={{ display: "grid", gap: 10, marginTop: 14 }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>Line Items</span>
        {lines.map((l, idx) => {
          const lineTotal = totals.lineTotals[idx] ?? 0;
          const taxSelect = (slot: 1 | 2) => {
            const name = slot === 1 ? l.taxName1 : l.taxName2;
            const pct = slot === 1 ? l.taxPercent1 : l.taxPercent2;
            // Each tax once per line: a list leaves out the tax picked in the other slot.
            const other = (slot === 1 ? l.taxName2 : l.taxName1).trim().toLowerCase();
            return (
              <select
                className="select"
                aria-label={slot === 1 ? `Line ${idx + 1} tax` : `Line ${idx + 1} second tax`}
                value={name ? `${name}:${pct ?? 0}` : ""}
                disabled={slot === 2 && !l.taxName1}
                onChange={(e) => {
                  const val = e.target.value;
                  const at = val.lastIndexOf(":");
                  const tName = val ? val.slice(0, at) : "";
                  const tPct = val ? Number(val.slice(at + 1)) : null;
                  updateLine(
                    l.id,
                    slot === 1
                      ? {
                          taxName1: tName,
                          taxPercent1: tPct,
                          ...(tName ? {} : { taxName2: "", taxPercent2: null }),
                        }
                      : { taxName2: tName, taxPercent2: tPct },
                  );
                }}
              >
                <option value="">
                  {slot === 1 ? (taxOptions.length ? "No Tax" : "No taxes set up") : "No 2nd Tax"}
                </option>
                {taxOptions
                  .filter((t) => !other || t.name.toLowerCase() !== other)
                  .map((t) => (
                    <option key={t.id} value={`${t.name}:${t.percent}`}>
                      {t.name} ({t.percent}%)
                    </option>
                  ))}
              </select>
            );
          };
          return (
            <div
              key={l.id}
              style={{
                display: "grid",
                gridTemplateColumns: "2fr 1fr 0.6fr",
                gap: 6,
                padding: 10,
                border: "1px solid var(--border)",
                borderRadius: 8,
              }}
            >
              <input
                className="input"
                aria-label={`Line ${idx + 1} item`}
                placeholder="Item or service"
                value={l.name}
                onChange={(e) => updateLine(l.id, { name: e.target.value })}
              />
              <DecimalInput
                currency={currencyCode}
                className="input"
                allowNegative
                maxDecimals={UNIT_COST_DECIMALS}
                aria-label={`Line ${idx + 1} rate`}
                placeholder="Rate"
                value={l.rate}
                onValueChange={(_, text) => updateLine(l.id, { rate: text })}
              />
              <DecimalInput
                className="input"
                maxDecimals={QTY_DECIMALS}
                aria-label={`Line ${idx + 1} quantity`}
                placeholder="Qty"
                value={l.qty}
                onValueChange={(_, text) => updateLine(l.id, { qty: text })}
              />
              {taxSelect(1)}
              {taxSelect(2)}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "flex-end",
                  gap: 6,
                  fontWeight: 600,
                }}
              >
                {money(lineTotal, currencyCode)}
                {lines.length > 1 && (
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={`Remove line ${idx + 1}`}
                    onClick={() => setLines((ls) => ls.filter((x) => x.id !== l.id))}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <div>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              setLines((ls) => [...ls, emptyCreditLine(`line-${Date.now()}-${ls.length}`)])
            }
          >
            <Plus size={14} /> Add a Line
          </button>
        </div>
        <div style={{ display: "grid", gap: 4, justifyItems: "end", fontSize: 13.5 }}>
          <div>
            Subtotal: <strong>{money(totals.subtotal, currencyCode)}</strong>
          </div>
          {totals.taxes.map((t) => (
            <div key={`${t.name}:${t.percent}`}>
              {t.name} ({t.percent}%): <strong>{money(t.amount, currencyCode)}</strong>
            </div>
          ))}
          <div style={{ fontSize: 15 }}>
            Total Credit: <strong>{money(totals.total, currencyCode)}</strong>
          </div>
        </div>
      </div>
      {!editing && (
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 13.5,
            cursor: "pointer",
            marginTop: 12,
          }}
        >
          <input
            type="checkbox"
            className="ui-checkbox"
            checked={notifyClient}
            onChange={(e) => setNotifyClient(e.target.checked)}
          />
          <span>Email the client about this credit</span>
        </label>
      )}
    </Modal>
  );
}

// ---------- Apply Credit Note to Invoice Modal ----------
function ApplyCreditToInvoiceModal({
  creditNote,
  clientNames,
  onClose,
  onApply,
}: {
  creditNote: GenericRow;
  clientNames: Map<string, string>;
  onClose: () => void;
  onApply: (args: {
    invoiceSourceId: string;
    clientSourceId: string | null;
    amount: string;
    currencyCode: string;
    date: string;
  }) => Promise<void>;
}) {
  const today = useToday();
  // FreshBooks lets you date a credit application; it defaults to today.
  const [date, setDate] = useState(today);
  const raw = parseMaybeJson(creditNote.rawJson) ?? {};
  const cnNumber = creditNote.sourceNumber || String(raw.credit_number ?? creditNote.sourceId);
  const currency = (creditNote.currencyCode || defaultCurrency()).toUpperCase();
  const { remainingCents } = creditNoteBalance(creditNote);
  const invoiceOutstandingThousandths = (i: InvoiceRow) =>
    Math.max(
      0,
      toThousandths(
        (i.outstanding ?? (i.rawJson?.outstanding as Raw | undefined)?.amount ?? i.amount ?? 0) as
          | string
          | number,
      ),
    );
  // Only the credit's own client's open invoices in the same currency: never another client's,
  // and never a currency the credit can't pay without conversion.
  // Read from the server for this client and currency only (#492).
  const owedQuery = useQuery({
    queryKey: ["resources", "invoices", "owed", creditNote.clientSourceId, currency],
    enabled: Boolean(creditNote.clientSourceId),
    queryFn: () =>
      apiGet<{ data: { rows: InvoiceRow[] } }>(
        `/api/invoices/list?${new URLSearchParams({
          all: "1",
          owed: "1",
          client: creditNote.clientSourceId ?? "",
          currency,
        })}`,
      ).then((r) => r.data.rows),
  });
  const invoices = owedQuery.data;
  const matchingInvoices = useMemo(
    () =>
      (invoices ?? []).filter(
        (i) =>
          Boolean(creditNote.clientSourceId) &&
          i.clientSourceId === creditNote.clientSourceId &&
          String(i.currencyCode || defaultCurrency()).toUpperCase() === currency &&
          invoiceOutstandingThousandths(i) > 0 &&
          Number(i.visibilityState ?? 0) === 0,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [invoices, creditNote.clientSourceId, currency],
  );

  const [pickedId, setInvoiceId] = useState("");
  const invoiceId = pickedId || matchingInvoices[0]?.sourceId || "";
  const selectedInv = matchingInvoices.find((i) => i.sourceId === invoiceId);
  const maxCents = selectedInv
    ? Math.min(remainingCents, invoiceOutstandingThousandths(selectedInv))
    : remainingCents;
  // Apply Credit's default (#508): the most both allow, cut to a whole amount in JPY, UGX or ISK when
  // the full amount would move a pre-#459 fraction from one side to the other.
  const defaultFor = (inv: InvoiceRow | undefined) =>
    inv
      ? applyCreditDefaultThousandths(
          currency,
          fromThousandths(remainingCents),
          fromThousandths(invoiceOutstandingThousandths(inv)),
        )
      : remainingCents;
  const [amount, setAmount] = useState(() => fromThousandths(defaultFor(selectedInv)));
  // Once the invoices arrive: at most what the first one owes.
  const amountSeeded = useRef(false);
  useEffect(() => {
    if (amountSeeded.current || !selectedInv) return;
    amountSeeded.current = true;
    setAmount(fromThousandths(defaultFor(selectedInv)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedInv]);
  const [saving, setSaving] = useState(false);
  const amountCents = /^\s*\d*\.?\d+\s*$/.test(amount) ? toThousandths(amount) : Number.NaN;
  const amountError =
    !Number.isFinite(amountCents) || amountCents <= 0
      ? "Enter an amount greater than zero."
      : amountCents > maxCents
        ? `You can apply at most ${money(thousandthsToAmount(maxCents), currency)} (the smaller of the remaining credit and the invoice balance).`
        : selectedInv
          ? applyCreditAmountProblem(
              amount,
              currency,
              fromThousandths(remainingCents),
              fromThousandths(invoiceOutstandingThousandths(selectedInv)),
            )
          : null;

  return (
    <Modal
      title={`Apply Credit Note #${cnNumber} to Invoice`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving || !selectedInv || Boolean(amountError) || remainingCents <= 0}
            onClick={async () => {
              if (!selectedInv || amountError) return;
              setSaving(true);
              try {
                await onApply({
                  invoiceSourceId: selectedInv.sourceId,
                  clientSourceId: selectedInv.clientSourceId ?? creditNote.clientSourceId,
                  amount: fromThousandths(amountCents),
                  currencyCode: currency,
                  date: date || today,
                });
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Applying…" : "Apply Credit"}
          </button>
        </>
      }
    >
      <div className="notice mb">
        Applying credit from <strong>Credit Note #{cnNumber}</strong>:{" "}
        {money(thousandthsToAmount(remainingCents), currency)} of{" "}
        {money(creditNote.amount, currency)} remaining.
      </div>
      {remainingCents <= 0 ? (
        <EmptyState message="This credit note has been fully applied." />
      ) : owedQuery.isLoading ? (
        <div className="muted">Loading invoices…</div>
      ) : matchingInvoices.length === 0 ? (
        <EmptyState
          message={`This client has no open ${currency} invoices to apply the credit to.`}
        />
      ) : (
        <>
          <Field label="Target Invoice" required>
            <select
              className="select"
              value={invoiceId}
              onChange={(e) => {
                setInvoiceId(e.target.value);
                const inv = matchingInvoices.find((i) => i.sourceId === e.target.value);
                if (inv) setAmount(fromThousandths(defaultFor(inv)));
              }}
            >
              {matchingInvoices.map((inv) => (
                <option key={inv.sourceId} value={inv.sourceId}>
                  #{inv.invoiceNumber ?? inv.sourceId}:{" "}
                  {clientNames.get(inv.clientSourceId ?? "") ?? "Client"} (
                  {money(thousandthsToAmount(invoiceOutstandingThousandths(inv)), currency)} due)
                </option>
              ))}
            </select>
          </Field>
          <DecimalField
            label={`Amount to Apply (${currency})`}
            currency={currency}
            value={amount}
            onChange={setAmount}
          />
          {amountError && (
            <div style={{ color: "var(--danger)", fontSize: 12.5, marginTop: 4 }}>
              {amountError}
            </div>
          )}
          <Field label="Date Applied">
            <DatePicker value={date} onChange={setDate} />
          </Field>
        </>
      )}
    </Modal>
  );
}

// ---------- Import Payments CSV Modal ----------
function ImportPaymentsCsvModal({
  findInvoices,
  onClose,
  onImport,
}: {
  /** The invoices with these numbers (the file's), looked up on the server. */
  findInvoices: (numbers: string[]) => Promise<InvoiceRow[]>;
  onClose: () => void;
  onImport: (rows: Array<Record<string, unknown>>) => Promise<void>;
}) {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  /** Case-insensitive column lookup by any of the given header names. */
  const col = (r: Record<string, string>, ...names: string[]) => {
    for (const k of Object.keys(r)) {
      if (names.includes(k.trim().toLowerCase())) return String(r[k] ?? "").trim();
    }
    return "";
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    let parsed: Array<Record<string, string>>;
    try {
      parsed = parseCsv(await readFileText(file));
    } catch (e) {
      setRows([]);
      setErrors([`Couldn't read "${file.name}": ${e instanceof Error ? e.message : String(e)}`]);
      return;
    }
    const numberCols = ["invoice", "invoice number", "invoice #", "invoice_number"];
    let invoices: InvoiceRow[];
    try {
      invoices = await findInvoices(parsed.map((r) => col(r, ...numberCols)));
    } catch (e) {
      setRows([]);
      setErrors([`Couldn't match the invoices: ${e instanceof Error ? e.message : String(e)}`]);
      return;
    }
    const byNumber = new Map<string, InvoiceRow>();
    for (const inv of invoices) {
      if (inv.invoiceNumber) byNumber.set(inv.invoiceNumber.trim().toLowerCase(), inv);
    }
    // Validate every row and match it to an invoice before anything is imported.
    const problems: string[] = [];
    const ready: Array<Record<string, unknown>> = [];
    parsed.forEach((r, idx) => {
      const line = idx + 2;
      const invNum = col(r, ...numberCols);
      const date = col(r, "date", "payment date");
      const amountText = col(r, "amount");
      const method = col(r, "method", "type", "payment method");
      const note = col(r, "notes", "note");
      if (!invNum && !date && !amountText) return; // blank line
      const inv = invNum ? byNumber.get(invNum.toLowerCase()) : undefined;
      if (!invNum) problems.push(`Line ${line}: missing invoice number`);
      else if (!inv) problems.push(`Line ${line}: no invoice numbered "${invNum}"`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`Line ${line}: date must be YYYY-MM-DD`);
      const amount = parseAmount(amountText);
      if (amount === null || amount <= 0)
        problems.push(`Line ${line}: amount must be a number greater than zero`);
      const invCurrency = (inv?.currencyCode || defaultCurrency()).toUpperCase();
      const currency = (col(r, "currency", "currency code") || invCurrency).toUpperCase();
      if (inv && currency !== invCurrency) {
        problems.push(`Line ${line}: invoice ${invNum} is in ${invCurrency}, not ${currency}`);
      }
      if (inv && amount !== null && amount > 0) {
        ready.push({
          invoiceSourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId ?? null,
          date,
          type: method || "Other",
          amount: fromThousandths(toThousandths(amount)),
          currencyCode: invCurrency,
          note,
        });
      }
    });
    if (parsed.length === 0) problems.push("No rows found in the CSV");
    setErrors(problems);
    setRows(problems.length ? [] : ready);
  };

  return (
    <Modal
      title="Import Invoice Payments (CSV)"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || rows.length === 0}
            onClick={async () => {
              setBusy(true);
              try {
                await onImport(rows);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Importing…" : `Import ${rows.length} Payment(s)`}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        Upload a CSV file with columns: <code>invoice, date, amount, currency, method, notes</code>.
        Each payment is matched to an existing invoice by its number; dates use{" "}
        <code>YYYY-MM-DD</code>.
      </p>
      <FileButton
        accept=".csv,text/csv"
        text="Choose CSV file"
        onFile={(f) => void handleFile(f)}
      />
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
      {rows.length > 0 && (
        <div className="notice">
          Ready to import {rows.length} payment(s), each matched to an invoice.
        </div>
      )}
    </Modal>
  );
}

// ============================================================================
// 2. ONLINE PAYMENTS PAGE (`/online-payments`)
// ============================================================================

type OnlinePaymentsData = {
  rows: OnlineTx[];
  total: number;
  summary: OnlineTxSummary;
};

function onlinePaymentsUrl(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== "") qs.set(k, String(v));
  return `/api/online-payments/list?${qs.toString()}`;
}

export function OnlinePaymentsPage() {
  const navigate = useNavigate();
  const toast = useToast();

  const [statusFilter, setStatusFilter] = useState<(typeof ONLINE_STATUSES)[number]>("All");
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);
  const [currencyFilter, setCurrencyFilter] = useState("");
  const [clientQuery, setClientQuery] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [sortAsc, setSortAsc] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(30);
  const [selectedTx, setSelectedTx] = useState<OnlineTx | null>(null);

  // Matched to clients and invoices, filtered, sorted and paged on the server
  // (src/server/ops/domain-list-pages.ts): never every payment, client and invoice (#488).
  const filters = {
    status: statusFilter === "All" ? undefined : statusFilter,
    currency: currencyFilter || undefined,
    q: clientQuery.trim() || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    dir: sortAsc ? "asc" : undefined,
  };
  const canRead = useCanRead();
  const listQuery = useQuery({
    // Under ["resources", "payments"], so a payment change refreshes it.
    queryKey: ["resources", "payments", "online", filters, page, pageSize],
    enabled: canRead("/api/online-payments/list"),
    queryFn: () =>
      apiGet<{ data: OnlinePaymentsData }>(
        onlinePaymentsUrl({ ...filters, offset: (page - 1) * pageSize, limit: pageSize }),
      ).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
  const summary: OnlineTxSummary = listQuery.data?.summary ?? {
    count: 0,
    statusCounts: {},
    currencies: [],
    gateways: [],
    totals: [],
  };
  const statusCounts = summary.statusCounts;
  const currenciesPresent = summary.currencies;
  const gateways = summary.gateways;
  const totalCount = listQuery.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.min(page, pageCount);
  const startIdx = (safePage - 1) * pageSize;
  const pageRows = listQuery.data?.rows ?? [];

  return (
    <>
      <PageHeader
        title="Online Payments"
        actions={
          summary.count > 0 ? (
            <button
              type="button"
              className="btn"
              style={{ fontWeight: 700, padding: "8px 18px", borderColor: "var(--ui-navy)" }}
              onClick={async () => {
                // Every matching transaction, read when exporting.
                const every = await apiGet<{ data: { rows: OnlineTx[] } }>(
                  onlinePaymentsUrl({ ...filters, all: 1 }),
                ).then((r) => r.data.rows);
                exportCsv(
                  "online-payments",
                  every.map((tx) => ({
                    transactionDate: tx.transactionDate,
                    client: tx.clientName,
                    invoice: tx.invoiceSourceId
                      ? `Invoice #${tx.invoiceNumber ?? tx.invoiceSourceId}`
                      : "",
                    gateway: tx.gateway ?? "",
                    cardType: tx.cardType ?? "",
                    chargeId: tx.chargeId ?? "",
                    status: tx.normalizedStatus,
                    refunded: tx.refundedAmount ?? "",
                    feesPaid: tx.feeAmount ?? "",
                    amount: tx.amount ?? "",
                    currency: tx.currencyCode ?? "",
                  })),
                );
                toast(`Exported ${every.length} online transactions to CSV`, "success");
              }}
            >
              Export CSV
            </button>
          ) : undefined
        }
      />

      {/* Overview card: only real, stored figures */}
      <div style={{ marginBottom: 28 }}>
        <div
          className="card"
          style={{
            padding: "24px 28px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 24,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: 10,
                background: "var(--surface-muted)",
                color: "var(--ui-navy)",
                display: "grid",
                placeItems: "center",
                flex: "none",
              }}
            >
              <CreditCard size={22} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: "var(--ui-navy)" }}>
                {summary.count === 0
                  ? "No online payments yet"
                  : gateways.length > 0
                    ? `Online payments via ${gateways.join(", ")}`
                    : "Online payments"}
              </div>
              <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
                {summary.count === 0
                  ? "When Stripe is configured in Settings, clients can pay invoices online and the payments show up here."
                  : `${summary.count} online transaction${summary.count === 1 ? "" : "s"} recorded`}
              </div>
            </div>
          </div>

          {summary.totals.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 32, flexWrap: "wrap" }}>
              {summary.totals.map(({ currency: cur, ...t }) => (
                <div key={cur || "unknown"}>
                  <div className="muted" style={{ fontSize: 12, fontWeight: 600 }}>
                    Total Collected{cur ? ` (${cur})` : ""}
                  </div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: "var(--ui-navy)" }}>
                    {money(t.gross, cur || undefined)}
                  </div>
                  {t.hasFees && (
                    <div className="muted" style={{ fontSize: 12 }}>
                      Fees recorded: {money(t.fees, cur || undefined)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* All Online Payments Table */}
      <section>
        <h2 style={{ margin: "0 0 14px", fontSize: 20, fontWeight: 700, color: "var(--ui-navy)" }}>
          All Online Payments
        </h2>

        {/* Segmented status bar + Filter button inside bordered bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "var(--surface)",
            border: "1px solid var(--border-strong)",
            borderRadius: 6,
            padding: "6px 12px",
            marginBottom: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            {ONLINE_STATUSES.map((st) => {
              const active = statusFilter === st;
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => {
                    setStatusFilter(st);
                    setPage(1);
                  }}
                  style={{
                    border: 0,
                    background: active ? "var(--accent-soft)" : "transparent",
                    color: active ? "var(--accent)" : "var(--ui-navy)",
                    fontWeight: 700,
                    fontSize: 13.5,
                    padding: "6px 12px",
                    borderRadius: 4,
                    cursor: "pointer",
                    borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent",
                  }}
                >
                  {st} ({statusCounts[st] ?? 0})
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setFilterDrawerOpen((v) => !v)}
            style={{
              border: 0,
              background: filterDrawerOpen ? "var(--surface-hover)" : "transparent",
              color: "var(--ui-navy)",
              fontWeight: 700,
              fontSize: 13.5,
              padding: "6px 10px",
              borderRadius: 4,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <SlidersHorizontal size={15} /> Filter
          </button>
        </div>

        {filterDrawerOpen && (
          <div className="adv-panel" style={{ marginBottom: 14 }}>
            <div className="adv-grid">
              <div className="field">
                <label>Client / Invoice / Transaction ID</label>
                <input
                  type="text"
                  className="input"
                  placeholder="Search client, invoice # or transaction ID"
                  value={clientQuery}
                  onChange={(e) => {
                    setClientQuery(e.target.value);
                    setPage(1);
                  }}
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currencyFilter}
                  onChange={(e) => {
                    setCurrencyFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">All Currencies</option>
                  {currenciesPresent.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Transaction Date From</label>
                <DatePicker
                  aria-label="Transaction Date From"
                  value={dateFrom}
                  onChange={(v) => {
                    setDateFrom(v);
                    setPage(1);
                  }}
                />
              </div>
              <div className="field">
                <label>Transaction Date To</label>
                <DatePicker
                  aria-label="Transaction Date To"
                  value={dateTo}
                  onChange={(v) => {
                    setDateTo(v);
                    setPage(1);
                  }}
                />
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setClientQuery("");
                  setCurrencyFilter("");
                  setDateFrom("");
                  setDateTo("");
                  setPage(1);
                }}
              >
                Reset
              </button>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => setFilterDrawerOpen(false)}
              >
                Done
              </button>
            </div>
          </div>
        )}

        {listQuery.isLoading ? (
          <Loading />
        ) : pageRows.length === 0 ? (
          <EmptyState
            message={
              summary.count === 0
                ? "No online payments yet."
                : `No ${statusFilter === "All" ? "" : `${statusFilter.toLowerCase()} `}online transactions match these filters.`
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th className="sortable" aria-sort={sortAsc ? "ascending" : "descending"}>
                    <button
                      type="button"
                      className="th-sort th-active"
                      onClick={() => setSortAsc((v) => !v)}
                    >
                      Transaction Date{" "}
                      <span className="arrow" aria-hidden="true">
                        {sortAsc ? "▲" : "▼"}
                      </span>
                    </button>
                  </th>
                  <th>Client</th>
                  <th>Source</th>
                  <th>Status</th>
                  <th>Fees Paid</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((tx) => {
                  const clientName = tx.clientName || "—";
                  const invNum = tx.invoiceSourceId
                    ? (tx.invoiceNumber ?? tx.invoiceSourceId)
                    : null;
                  const cur = tx.currencyCode ?? undefined;
                  const sourceSub = [tx.cardType, tx.gateway].filter(Boolean).join(" · ");
                  return (
                    <tr key={tx.sourceId} onClick={() => setSelectedTx(tx)}>
                      <td style={{ fontWeight: 500 }}>{formatDateShort(tx.transactionDate)}</td>
                      <td>
                        <div className="cell-main">{clientName}</div>
                        {tx.chargeId && (
                          <div
                            className="cell-sub"
                            style={{ fontFamily: "ui-monospace, monospace", fontSize: 11.5 }}
                          >
                            {tx.chargeId}
                          </div>
                        )}
                      </td>
                      <td>
                        {invNum ? (
                          <button
                            type="button"
                            style={{
                              border: 0,
                              background: "transparent",
                              padding: 0,
                              color: "var(--accent)",
                              fontWeight: 600,
                              cursor: "pointer",
                              fontSize: 13.5,
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (tx.invoiceSourceId) {
                                navigate({
                                  to: "/invoices/$invoiceId",
                                  params: (prev) => ({ ...prev, invoiceId: tx.invoiceSourceId! }),
                                });
                              }
                            }}
                          >
                            Invoice #{invNum}
                          </button>
                        ) : (
                          "Online Payment"
                        )}
                        {sourceSub && <div className="cell-sub">{sourceSub}</div>}
                      </td>
                      <td>
                        <StatusBadge status={tx.normalizedStatus} />
                      </td>
                      <td
                        style={{ color: "var(--text-muted)" }}
                        title={stripeConvertedFeeNote(parseMaybeJson(tx.rawJson), cur) ?? undefined}
                      >
                        {tx.feeAmount
                          ? `${stripeConvertedFeeNote(parseMaybeJson(tx.rawJson), cur) ? "≈ " : ""}${money(tx.feeAmount, cur)}`
                          : "—"}
                      </td>
                      <td className="num">
                        <span style={{ fontWeight: 600, color: "var(--ui-navy)" }}>
                          {money(tx.amount, cur)}
                        </span>{" "}
                        {cur && (
                          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{cur}</span>
                        )}
                        {tx.refundedAmount && (
                          <div className="cell-sub">Refunded {money(tx.refundedAmount, cur)}</div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div className="pagination" style={{ marginTop: 8 }}>
              <span>
                <strong>
                  {startIdx + 1}–{Math.min(startIdx + pageSize, totalCount)}
                </strong>{" "}
                of <strong>{totalCount}</strong>
              </span>
              <div className="spacer" />
              <span style={{ marginRight: 8 }}>Items per page:</span>
              <select
                className="select"
                aria-label="Items per page"
                style={{ height: 32 }}
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
              >
                {[25, 30, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="page-btn"
                aria-label="Previous page"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft size={15} />
              </button>
              <span style={{ margin: "0 6px" }}>
                Page {safePage} of {pageCount}
              </span>
              <button
                type="button"
                className="page-btn"
                aria-label="Next page"
                disabled={safePage >= pageCount}
                onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
              >
                <ChevronRight size={15} />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Transaction Detail Modal */}
      {selectedTx && (
        <Modal
          title={`Online Payment${selectedTx.chargeId ? ` ${selectedTx.chargeId}` : ""}`}
          onClose={() => setSelectedTx(null)}
          footer={
            <>
              {selectedTx.invoiceSourceId && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const invId = selectedTx.invoiceSourceId!;
                    setSelectedTx(null);
                    navigate({
                      to: "/invoices/$invoiceId",
                      params: (prev) => ({ ...prev, invoiceId: invId }),
                    });
                  }}
                >
                  View Linked Invoice
                </button>
              )}
              <button type="button" className="btn primary" onClick={() => setSelectedTx(null)}>
                Close
              </button>
            </>
          }
        >
          <dl className="kv">
            <dt>Transaction Date</dt>
            <dd>{formatDate(selectedTx.transactionDate)}</dd>
            <dt>Client</dt>
            <dd>{selectedTx.clientName || "—"}</dd>
            <dt>Source</dt>
            <dd>
              {selectedTx.invoiceSourceId
                ? `Invoice #${selectedTx.invoiceNumber ?? selectedTx.invoiceSourceId}`
                : "—"}
            </dd>
            <dt>Gateway & Card</dt>
            <dd>{[selectedTx.gateway, selectedTx.cardType].filter(Boolean).join(" · ") || "—"}</dd>
            <dt>Transaction ID</dt>
            <dd style={{ fontFamily: "ui-monospace, monospace" }}>{selectedTx.chargeId ?? "—"}</dd>
            <dt>Gross Amount</dt>
            <dd style={{ fontWeight: 700 }}>
              {money(selectedTx.amount, selectedTx.currencyCode ?? undefined)}{" "}
              {selectedTx.currencyCode ?? ""}
            </dd>
            <dt>Processing Fee</dt>
            <dd>
              {selectedTx.feeAmount
                ? `${stripeConvertedFeeNote(parseMaybeJson(selectedTx.rawJson), selectedTx.currencyCode) ? "≈ " : ""}${money(selectedTx.feeAmount, selectedTx.currencyCode ?? undefined)}`
                : "—"}
              {stripeConvertedFeeNote(
                parseMaybeJson(selectedTx.rawJson),
                selectedTx.currencyCode,
              ) && (
                <div className="cell-sub">
                  {stripeConvertedFeeNote(
                    parseMaybeJson(selectedTx.rawJson),
                    selectedTx.currencyCode,
                  )}
                </div>
              )}
            </dd>
            <dt>Net Amount</dt>
            <dd style={{ color: "var(--ui-green)", fontWeight: 700 }}>
              {selectedTx.netAmount
                ? money(selectedTx.netAmount, selectedTx.currencyCode ?? undefined)
                : "—"}
            </dd>
            {selectedTx.refundedAmount && (
              <>
                <dt>Refunded</dt>
                <dd>
                  {money(selectedTx.refundedAmount, selectedTx.currencyCode ?? undefined)}{" "}
                  {selectedTx.currencyCode ?? ""}
                </dd>
              </>
            )}
            <dt>Status</dt>
            <dd>
              <StatusBadge status={selectedTx.normalizedStatus} />
            </dd>
          </dl>
        </Modal>
      )}
    </>
  );
}

// ============================================================================
// 3. CHECKOUT LINKS PAGE (`/checkout-links`)
// ============================================================================

type CheckoutLinkRow = GenericRow & {
  name?: string | null;
  description?: string | null;
  urlSlug?: string | null;
  paymentsCount?: number | null;
  totalCollected?: string | null;
  active?: boolean | number | null;
};

export function CheckoutLinksPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const baseCurrency = useBaseCurrency();
  // Archived and deleted links too, for the archived and deleted views (#342).
  const checkoutLinksQuery = useResourceList<CheckoutLinkRow>("checkoutLinks", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  const createCheckoutLink = useCreateResource("checkoutLinks");
  const updateCheckoutLink = useUpdateResource("checkoutLinks");
  const deleteCheckoutLink = useDeleteResource("checkoutLinks");
  const canDeleteLinks = useCanRequest()("DELETE", "/api/resources/checkoutLinks/x");

  const [showNewModal, setShowNewModal] = useState(false);
  const [editingLink, setEditingLink] = useState<CheckoutLinkRow | null>(null);

  const rows = checkoutLinksQuery.data ?? [];
  const canEditLinks = useCanRequest()("PUT", "/api/resources/checkoutLinks/x");
  /** Archive (visibilityState 2) or restore (0) links. An archived link's page stops taking payments. */
  const setLinksVisibility = async (list: CheckoutLinkRow[], visibilityState: 0 | 2) => {
    const verb = visibilityState === 0 ? "Restored" : "Archived";
    const results = await Promise.allSettled(
      list.map((r) =>
        updateCheckoutLink.mutateAsync({ sourceId: r.sourceId, body: { visibilityState } }),
      ),
    );
    const failed = results.filter((x) => x.status === "rejected").length;
    if (failed) toast(`${verb} ${list.length - failed} link(s); ${failed} failed`, "error");
    else toast(`${verb} ${list.length} link(s)`, "success");
  };

  const getSlugValue = (link: CheckoutLinkRow) => {
    const raw = parseMaybeJson(link.rawJson);
    return (
      link.urlSlug ||
      (raw?.urlSlug ? String(raw.urlSlug) : "") ||
      (raw?.url_slug ? String(raw.url_slug) : "") ||
      link.sourceId
    );
  };

  /** Only long random slugs resolve publicly (the server ignores short or guessable ones). */
  const getCheckoutUrl = (link: CheckoutLinkRow): string | null => {
    const slug = getSlugValue(link);
    return slug && slug !== link.sourceId && slug.length >= 16
      ? `${window.location.origin}/checkout/${slug}`
      : null;
  };

  /** The public URL: the link's own slug when it's unguessable, otherwise a server-issued share token. */
  const resolveCheckoutUrl = async (link: CheckoutLinkRow): Promise<string> =>
    getCheckoutUrl(link) ?? (await fetchShareLink("checkout-links", link.sourceId));

  const copyShareUrl = async (link: CheckoutLinkRow) => {
    let url = "";
    try {
      url = await resolveCheckoutUrl(link);
      await navigator.clipboard.writeText(url);
      toast("Checkout link copied to clipboard", "success");
    } catch (err) {
      toast(
        url
          ? `Could not copy to the clipboard. Copy this link manually: ${url}`
          : `Could not get the checkout link: ${(err as Error).message}`,
        "error",
      );
    }
  };

  const openCheckoutPage = async (link: CheckoutLinkRow) => {
    const direct = getCheckoutUrl(link);
    if (direct) {
      window.open(direct, "_blank", "noopener,noreferrer");
      return;
    }
    // Open the tab synchronously (so it isn't popup-blocked), then point it at the share URL.
    const tab = window.open("about:blank", "_blank");
    try {
      const url = await fetchShareLink("checkout-links", link.sourceId);
      if (tab) {
        tab.opener = null;
        tab.location.href = url;
      } else {
        window.location.assign(url);
      }
    } catch (err) {
      tab?.close();
      toast(`Could not open the checkout page: ${(err as Error).message}`, "error");
    }
  };

  const columns: ListColumn<CheckoutLinkRow>[] = [
    {
      key: "name",
      header: "Item Name / Description",
      sortable: true,
      sortValue: (r) => (r.name ?? r.title ?? "").toLowerCase(),
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        return (
          <StackedCell
            accentBarColor="var(--green)"
            primary={r.name ?? r.title ?? String(raw?.name ?? "Checkout Link")}
            secondary={r.description || String(raw?.description ?? "") || undefined}
          />
        );
      },
    },
    {
      key: "link",
      header: "Share Link",
      render: (r) => {
        const url = getCheckoutUrl(r);
        return (
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {url ? (
              <code
                style={{
                  background: "var(--surface-muted)",
                  padding: "3px 8px",
                  borderRadius: 4,
                  fontSize: 12,
                  color: "var(--accent)",
                }}
              >
                {url}
              </code>
            ) : null}
            <button
              type="button"
              className="btn sm"
              onClick={(e) => {
                e.stopPropagation();
                void copyShareUrl(r);
              }}
            >
              <Copy size={13} /> Copy Checkout Link
            </button>
            <button
              type="button"
              className="btn sm primary"
              onClick={(e) => {
                e.stopPropagation();
                void openCheckoutPage(r);
              }}
            >
              <ExternalLink size={13} /> Open Checkout Page ↗
            </button>
          </div>
        );
      },
    },
    {
      key: "collected",
      header: "Payments Collected",
      render: (r) => {
        const raw = parseMaybeJson(r.rawJson);
        const count = Number(r.paymentsCount ?? raw?.paymentsCount ?? 0);
        const total = Number(r.totalCollected ?? raw?.totalCollected ?? 0);
        return (
          <StackedCell
            primary={`${count} payment${count === 1 ? "" : "s"}`}
            secondary={`${money(total, r.currencyCode || undefined)} collected`}
          />
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      num: true,
      sortable: true,
      sortValue: (r) => Number(r.amount ?? 0),
      render: (r) => (
        <AmountStatusCell
          amount={r.amount}
          currency={r.currencyCode || baseCurrency}
          status={
            r.status === "inactive" || r.active === false || r.active === 0 ? "Inactive" : "Active"
          }
        />
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Checkout Links"
        actions={
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              setEditingLink(null);
              setShowNewModal(true);
            }}
          >
            New Checkout Link
          </button>
        }
      />

      {/* Promo Card + 3-column How It Works strip */}
      <OnboardingBanner
        headline="Sell Anywhere and Get Paid Upfront"
        storageKey="checkout-links"
        columns={[
          {
            title: "Quick Setup",
            description: "Create links once and reuse for fixed priced items and services.",
            illustration: "timer-clock",
          },
          {
            title: "Expand Reach",
            description: "Post Checkout Links on your website, social or share by email.",
            illustration: "project-team",
          },
          {
            title: "Recorded Automatically",
            description:
              "Each payment through Stripe is recorded with a paid invoice. Stripe can email receipts if you turn them on in your Stripe account.",
            illustration: "expense-receipt",
          },
        ]}
      />

      <DataTable<CheckoutLinkRow>
        title="All Checkout Links"
        rows={rows}
        columns={columns}
        rowKey={(r) => r.sourceId}
        onQuickAdd={() => {
          setEditingLink(null);
          setShowNewModal(true);
        }}
        quickAddTitle="New Checkout Link"
        onRowClick={(r) => {
          setEditingLink(r);
          setShowNewModal(true);
        }}
        onEditRow={(r) => {
          setEditingLink(r);
          setShowNewModal(true);
        }}
        onArchiveRow={canEditLinks ? (r) => void setLinksVisibility([r], 2) : undefined}
        onBulkArchive={canEditLinks ? (list) => void setLinksVisibility(list, 2) : undefined}
        onRestoreRow={canEditLinks ? (r) => void setLinksVisibility([r], 0) : undefined}
        onBulkRestore={canEditLinks ? (list) => void setLinksVisibility(list, 0) : undefined}
        onDeleteRow={
          !canDeleteLinks
            ? undefined
            : async (r) => {
                if (
                  !window.confirm(
                    "Delete this checkout link? Anyone with the link will no longer be able to pay through it.",
                  )
                )
                  return;
                try {
                  await deleteCheckoutLink.mutateAsync(r.sourceId);
                  toast("Checkout link deleted", "success");
                } catch (err) {
                  toast(`Could not delete checkout link: ${(err as Error).message}`, "error");
                }
              }
        }
        onBulkDelete={
          !canDeleteLinks
            ? undefined
            : async (rows) => {
                if (
                  !window.confirm(
                    `Delete ${rows.length} checkout link(s)? Their public URLs will stop working.`,
                  )
                )
                  return;
                const results = await Promise.allSettled(
                  rows.map((r) => deleteCheckoutLink.mutateAsync(r.sourceId)),
                );
                const failed = results.filter((r) => r.status === "rejected").length;
                if (failed)
                  toast(`Deleted ${rows.length - failed} link(s); ${failed} failed`, "error");
                else toast(`Deleted ${rows.length} link(s)`, "success");
              }
        }
        moreRowActions={[
          {
            label: "Open Checkout Page ↗",
            icon: <ExternalLink size={14} />,
            onClick: (r) => void openCheckoutPage(r),
          },
          {
            label: "Copy Checkout Link",
            icon: <Copy size={14} />,
            onClick: (r) => void copyShareUrl(r),
          },
        ]}
        loading={checkoutLinksQuery.isLoading}
        loadError={checkoutLinksQuery.data ? undefined : checkoutLinksQuery.error}
        onRetry={() => void checkoutLinksQuery.refetch()}
        emptyMessage="No checkout links yet. Click 'New Checkout Link' or [+] to create your first payment link."
        resourceLabel="Checkout Links"
      />

      {showNewModal && (
        <CheckoutLinkModal
          initial={editingLink}
          onClose={() => {
            setShowNewModal(false);
            setEditingLink(null);
          }}
          saving={createCheckoutLink.isPending || updateCheckoutLink.isPending}
          onSave={async (payload) => {
            try {
              if (editingLink) {
                await updateCheckoutLink.mutateAsync({
                  sourceId: editingLink.sourceId,
                  body: payload,
                });
                toast("Checkout link updated", "success");
              } else {
                await createCheckoutLink.mutateAsync(payload);
                toast("Checkout link created", "success");
              }
            } catch (err) {
              toast(`Could not save checkout link: ${(err as Error).message}`, "error");
              return;
            }
            setShowNewModal(false);
            setEditingLink(null);
          }}
        />
      )}
    </>
  );
}

function CheckoutLinkModal({
  initial,
  onClose,
  onSave,
  saving,
}: {
  initial: CheckoutLinkRow | null;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const toast = useToast();
  const raw = parseMaybeJson(initial?.rawJson) ?? {};
  const [name, setName] = useState(initial?.name ?? initial?.title ?? String(raw.name ?? ""));
  const [amount, setAmount] = useState(initial?.amount ? String(initial.amount) : "");
  const [currencyCode, setCurrencyCode] = useState(initial?.currencyCode || defaultCurrency());
  const [description, setDescription] = useState(
    initial?.description ?? String(raw.description ?? ""),
  );
  // Keep the link's current active state on edit; new links start active.
  const [active, setActive] = useState<boolean>(
    initial
      ? Boolean(
          (initial as { active?: boolean | number | null }).active ?? initial.status === "active",
        )
      : true,
  );
  // 128 random bits per new link, so public checkout URLs can't collide or be guessed.
  const [randomSuffix] = useState(() => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  });
  const parsedAmount = /^\s*\d*\.?\d+\s*$/.test(amount) ? toThousandths(amount) : 0;

  const slug = useMemo(() => {
    if (initial?.urlSlug) return initial.urlSlug;
    const base = (name || "payment")
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "")
      .slice(0, 40);
    return `${base || "payment"}-${randomSuffix}`;
  }, [name, initial?.urlSlug, randomSuffix]);

  // Older/imported links can have short slugs that the public route ignores; those get a share token instead.
  const shareUrl = slug.length >= 16 ? `${window.location.origin}/checkout/${slug}` : "";

  return (
    <Modal
      title={initial ? `Edit Checkout Link` : "New Checkout Link"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving || !name.trim() || parsedAmount <= 0}
            onClick={() =>
              // Payment counts and totals are computed by the server; never send them from here.
              onSave({
                title: name.trim(),
                name: name.trim(),
                description: description.trim(),
                amount: fromThousandths(parsedAmount),
                currencyCode,
                ...(initial ? {} : { urlSlug: slug }),
                active,
              })
            }
          >
            {saving ? "Saving…" : initial ? "Save Changes" : "Create Checkout Link"}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <TextField
          label="Item Name"
          required
          full
          placeholder="e.g. 1-Hour Consultation or Workshop Ticket"
          value={name}
          onChange={setName}
        />
        <Field label="Amount" required>
          <DecimalInput
            currency={currencyCode}
            className="input"
            value={amount}
            onValueChange={(_, text) => setAmount(text)}
          />
        </Field>
        <Field label="Currency">
          <select
            className="select"
            value={currencyCode}
            onChange={(e) => setCurrencyCode(e.target.value)}
          >
            {currencyOptions(currencyCode, defaultCurrency()).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Description" full>
          <textarea
            className="input"
            placeholder="Describe what is included for your customer…"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field label="Shareable Checkout Link" full>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="input"
              readOnly
              value={
                shareUrl || "Save, then use Copy Checkout Link in the list to get this link's URL"
              }
              style={{ flex: 1, background: "var(--surface-subtle)" }}
            />
            <button
              type="button"
              className="btn"
              disabled={!shareUrl}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(shareUrl);
                  toast("Checkout link copied to clipboard", "success");
                } catch {
                  toast(
                    "Could not copy to the clipboard. Select the link and copy it manually.",
                    "error",
                  );
                }
              }}
            >
              <Copy size={14} /> Copy Checkout Link
            </button>
          </div>
        </Field>
        <Field label="Status" full>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            Active (customers can pay through this link)
          </label>
        </Field>
      </div>
    </Modal>
  );
}
