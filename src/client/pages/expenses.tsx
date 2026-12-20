import { useEffect, useId, useMemo, useRef, useState } from "react";
import { tabUrl } from "../lib/tab-business";
import { UnsavedChangesGuard, useUnsavedChanges } from "../components/unsaved-changes";
import { RecordChangeHistory } from "./documents/record-change-history";
import { LockedSettingsNote } from "../components/locked-settings-note";
import type { ReactNode } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Trash2,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FileText,
  Image as ImageIcon,
  Info,
  Paperclip,
  Pencil,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Tag,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  ApiError,
  ensureOk,
  apiGet,
  apiSend,
  useCreateResource,
  useDeleteResource,
  useExpenses,
  useResourceList,
  useSaveSettings,
  useSettingsSection,
  useUpdateResource,
} from "../lib/api";
import type { ExpenseRow, GenericRow } from "../lib/api";
import { fetchClientNames, useClientNames } from "../lib/client-picker";
import { ClientPicker } from "../components/client-picker";
import { FreeTextCombobox } from "../components/inputs";
import type { Option } from "../components/inputs";
import {
  CategoryIcon,
  ListTable as DataTable,
  NarrowRowSummary,
  OnboardingBanner,
  RecentCardsSection,
  RecentReceiptCard,
} from "../components/kit";
import type { ListColumn, ListServerQuery } from "../components/kit";
import type { ExpenseListRow } from "../../shared/expense-list";
import { Dropdown, PageHeader, StatusBadge } from "../components/ui";
import { FileButton } from "../components/inputs";
import { CameraCaptureButton } from "../components/camera-capture";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import { defaultCurrency, formatDate, money, moneyWithCode } from "../lib/format";
import { validateExpenseListSearch } from "../lib/expense-search";
import type { ExpenseListSearch } from "../lib/expense-search";
import { useBusinessProfile, useToday } from "../lib/business";
import { fromMinor, toMinor } from "../../shared/business";
import {
  currencyMinor,
  formatCurrencyMinor,
  roundMinorToCurrency,
  storedMoney,
} from "../../shared/money";
import {
  canonicalUncategorized,
  foldUncategorized,
  isUncategorizedName,
  UNCATEGORIZED_LABEL,
} from "../../shared/uncategorized";
import { splitExpenseTotal } from "../../shared/expense-tax";
import { invalidDateMessage, isRealIsoDate } from "../../shared/iso-date";
import { compoundTaxLookup } from "../../shared/document-math";
import {
  clientForProject,
  duplicateExpenseBody,
  expenseMerchants,
  expenseProjectsForClient,
  lastExpenseCurrency,
  projectAfterClientChange,
  rememberExpenseCurrency,
  saveExpenseDraft,
} from "../lib/expense-form";
import { uploadReceipt } from "./documents/receipt";
import { NewExpenseCategory } from "../components/new-expense-category";
import {
  RECEIPT_ACCEPT,
  currencyOptions,
  parseAmount,
  uploadFile,
  useBaseCurrency,
} from "./ops/shared";
import { SafePdfFrame } from "./ops/FilePreview";
import { BillDocuments, useBillForm } from "./bill-form";
import { BillPaymentsToReview } from "./bill-payments-review";
import { expenseVendorMatches, vendorContactName } from "./bill-vendors";
import { ExpensesSubTabs } from "./recurring-expenses";
import { useAccountMappingOptions } from "./reporting/chart-of-accounts";
import {
  duplicateHitHeadline,
  duplicateReasonsText,
  useDuplicateExpenseCheck,
} from "../components/duplicate-expense-check";
import type { DuplicateHit } from "../components/duplicate-expense-check";
import {
  DUPLICATE_SENSITIVITIES,
  findDuplicateGroups,
  normalizeSensitivity,
  SENSITIVITY_RULES,
} from "../../shared/expense-duplicates";
import type { DuplicateSensitivity } from "../../shared/expense-duplicates";
import { checkImportRows } from "./expense-import-duplicates";
import type { ImportRowCheck } from "./expense-import-duplicates";
import { BulkEditExpensesModal, bulkUpdateExpenses, MAX_BULK_EXPENSES } from "./expense-bulk-edit";
import type { BulkEditMode } from "./expense-bulk-edit";
import { MarkAsBillPaymentModal } from "./expense-bill-payment";
import { bulkExpenseInvoice } from "./expense-bulk-invoice";
import { ExportExpensesModal, expensesToExport } from "./expense-export";
import type { ExportFilter } from "./expense-export";
import {
  DocumentInbox,
  InboxPayment,
  inboxItems,
  OpenBillNotice,
  OriginalDocument,
  documentRef,
} from "./document-inbox";
import type { InboxItem, InboxAction, PaymentDetails } from "./document-inbox";
import { inlineExpenseBody } from "./expense-inline-body";
import { DecimalInput } from "../components/decimal-input";
import { DialogBox, ModalBackdrop } from "../components/form-bits";
import { DatePicker } from "../components/date-input";

// ─── Local Types & Hooks for Expenses / Files ────────────────────────────────

export type FileRow = {
  inbox_origin?: "email" | "upload" | null;
  id?: number;
  source_id: string;
  original_filename?: string | null;
  local_path?: string | null;
  media_type?: string | null;
  byte_length?: number | null;
  sha256?: string | null;
  storage_status?: string | null;
  downloaded_at?: string | null;
  entity_type?: string | null;
  entity_source_id?: string | null;
  relation?: string | null;
  /** Every record the file is linked to (one row per file; the first link is also above). */
  links?: Array<{ entityType: string; entitySourceId: string; relation: string | null }>;
  raw_json?: unknown;
};

/** True when the file is attached to a record (expense, bill, …). */
const fileIsLinked = (f: FileRow) => Boolean(f.links?.length || f.entity_source_id);

type ExpenseDetailResponse = {
  data: {
    expense: ExpenseRow & Record<string, unknown>;
    category: (GenericRow & Record<string, unknown>) | null;
    taxes: Array<Record<string, unknown>>;
    attachments: Array<Record<string, unknown>>;
  };
};

function useExpenseDetail(sourceId: string | null) {
  return useQuery({
    enabled: Boolean(sourceId),
    queryKey: ["expense-detail", sourceId],
    queryFn: () =>
      apiGet<ExpenseDetailResponse>(`/api/expenses/${encodeURIComponent(sourceId ?? "")}`).then(
        (r) => r.data,
      ),
  });
}

function useUpdateExpenseItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sourceId, patch }: { sourceId: string; patch: Record<string, unknown> }) =>
      apiSend(`/api/expenses/${encodeURIComponent(sourceId)}`, "PUT", patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["expense-detail"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

function useDeleteExpenseItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sourceId: string) =>
      apiSend(`/api/expenses/${encodeURIComponent(sourceId)}`, "DELETE"),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["expense-detail"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

function useDownloadedFiles() {
  return useQuery({
    queryKey: ["files"],
    queryFn: () => apiGet<{ data: FileRow[] }>("/api/files").then((r) => r.data ?? []),
  });
}

// ─── Local Modal Component ───────────────────────────────────────────────────

function LocalModal({
  title,
  onClose,
  wide,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  wide?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <ModalBackdrop className="modal-backdrop" onClose={onClose}>
      <DialogBox
        onClose={onClose}

        style={wide ? { maxWidth: 820, width: "94vw" } : { maxWidth: 520, width: "92vw" }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "16px 20px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "var(--text)" }}>
            {title}
          </h3>
          <button type="button" className="btn ghost sm" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div style={{ padding: 20 }}>{children}</div>
        {footer && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 8,
              padding: "12px 20px",
              borderTop: "1px solid var(--border)",
              background: "var(--surface-subtle)",
            }}
          >
            {footer}
          </div>
        )}
      </DialogBox>
    </ModalBackdrop>
  );
}

// ─── Helper Functions ────────────────────────────────────────────────────────

function parseRaw(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== "object") return {};
  const r = row as Record<string, unknown>;
  const raw = r.raw_json ?? r.rawJson;
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function expId(e: ExpenseRow): string {
  return String(e.source_id ?? e.sourceId ?? e.id ?? "");
}

function expCurrency(e: ExpenseRow): string {
  return String(e.currency_code || e.currencyCode || defaultCurrency());
}

function expCategoryName(e: ExpenseRow, catMap: Map<string, string>): string {
  const raw = parseRaw(e);
  const cid = String(e.category_source_id ?? e.categorySourceId ?? raw.categoryid ?? "");
  const name = String(e.category_name || raw.category_name || catMap.get(cid) || "");
  // Every Uncategorized category, and none, is one "Uncategorized Expenses" (#430).
  return !name || isUncategorizedName(name) ? UNCATEGORIZED_LABEL : name;
}

function expTaxAmount(e: ExpenseRow): number {
  const raw = parseRaw(e);
  let total = 0;
  const t1 = raw.taxAmount1 as { amount?: string | number } | undefined;
  const t2 = raw.taxAmount2 as { amount?: string | number } | undefined;
  if (t1 && t1.amount != null) total += Number(t1.amount) || 0;
  if (t2 && t2.amount != null) total += Number(t2.amount) || 0;
  if (raw.taxAmount != null && total === 0) total += Number(raw.taxAmount) || 0;
  return total;
}

function expTaxLabel(e: ExpenseRow): string | undefined {
  const tax = expTaxAmount(e);
  if (tax <= 0) return undefined;
  return `${money(tax, expCurrency(e))} tax`;
}

/** Where an expense came from: the bank or file it was imported from, or the member who logged it. */
function expSourceLabel(e: ExpenseRow): string {
  const r = e as Record<string, unknown>;
  const raw = parseRaw(e);
  const fromBulk = Boolean(r.from_bulk_import ?? raw.from_bulk_import);
  const bankName = String(r.bank_name ?? raw.bank_name ?? "").trim();
  if (bankName) return `Imported from ${bankName}`;
  if (fromBulk) return "Imported from File";
  const author = String(r.staff_name ?? raw.staff_name ?? raw.author_name ?? "").trim();
  return author || "Manual entry";
}

/** The recurring expense (FreshBooks expense profile) that created this expense, if any. */
function expRecurringId(e: ExpenseRow): string | null {
  const r = e as Record<string, unknown>;
  const id = r.profile_source_id ?? r.profileSourceId ?? parseRaw(e).profileid;
  return id === null || id === undefined || id === "" || id === 0 ? null : String(id);
}

function expHasReceipt(e: ExpenseRow): boolean {
  const r = e as Record<string, unknown>;
  const raw = parseRaw(e);
  return Boolean(
    e.has_receipt ||
    e.hasReceipt ||
    r.attachment_source_id ||
    r.original_filename ||
    raw.has_receipt ||
    (Array.isArray(raw.attachment) && raw.attachment.length > 0),
  );
}

function expFileSourceId(e: ExpenseRow): string | null {
  const r = e as Record<string, unknown>;
  if (r.file_source_id) return String(r.file_source_id);
  if (r.attachment_source_id) return `expense-attachment:${String(r.attachment_source_id)}`;
  const raw = parseRaw(e);
  if (raw.attachment && typeof raw.attachment === "object") {
    const att = raw.attachment as Record<string, unknown>;
    if (att.id || att.attachmentid) {
      return `expense-attachment:${String(att.id ?? att.attachmentid)}`;
    }
  }
  return null;
}

function formatBytes(bytes: number | null | undefined): string {
  const b = Number(bytes ?? 0);
  if (!b || b <= 0) return "—";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function categoryAccentColor(category: string): string {
  const c = category.toLowerCase();
  if (
    c.includes("subscription") ||
    c.includes("software") ||
    c.includes("hosting") ||
    c.includes("online")
  )
    return "var(--blue)";
  if (
    c.includes("meal") ||
    c.includes("entertainment") ||
    c.includes("food") ||
    c.includes("coffee")
  )
    return "#f97316";
  if (
    c.includes("hardware") ||
    c.includes("equipment") ||
    c.includes("office") ||
    c.includes("supplies")
  )
    return "#0d9488";
  if (
    c.includes("shipping") ||
    c.includes("postage") ||
    c.includes("courier") ||
    c.includes("delivery")
  )
    return "#eab308";
  if (
    c.includes("car") ||
    c.includes("truck") ||
    c.includes("gas") ||
    c.includes("travel") ||
    c.includes("vehicle")
  )
    return "#6366f1";
  if (
    c.includes("rent") ||
    c.includes("utilities") ||
    c.includes("phone") ||
    c.includes("internet")
  )
    return "#8b5cf6";
  if (c.includes("fee") || c.includes("bank") || c.includes("stripe") || c.includes("accounting"))
    return "#ec4899";
  return "var(--blue)";
}

/** Add days to a YYYY-MM-DD date without timezone drift. */
function addDaysISO(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// ─── Bill helpers (outstanding/overdue per currency) ─────────────────────────

type BillCols = {
  vendorSourceId?: string | null;
  outstandingAmount?: string | null;
  paidAmount?: string | null;
};

function billCurrency(b: GenericRow): string {
  const raw = parseRaw(b);
  return String(b.currencyCode || raw.currency || raw.currency_code || defaultCurrency());
}

/** Amount still owed on a bill, in thousandths (exact for cents and KWD's fils, #460). */
function billOutstandingMills(b: GenericRow): number {
  const raw = parseRaw(b);
  const st = String(b.status ?? "").toLowerCase();
  if (st === "paid" || st === "archived" || st === "deleted") return 0;
  const cols = b as unknown as BillCols;
  const stored = cols.outstandingAmount ?? b.balance;
  if (stored !== null && stored !== undefined && stored !== "")
    return Math.max(0, toMinor(stored, 3));
  const total = toMinor(b.amount ?? (raw.amount as string | number | undefined) ?? 0, 3);
  const paid = toMinor(cols.paidAmount ?? (raw.amount_paid as string | number | undefined) ?? 0, 3);
  return Math.max(0, total - paid);
}

/** A bill's categories, one per line (FreshBooks bills have a category per line). */
function billCategories(raw: Record<string, unknown>): string[] {
  const lines = Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, unknown>>) : [];
  const names = lines
    .map((l) => String(l?.category ?? "").trim())
    .filter((c, i, all) => c && all.indexOf(c) === i);
  if (names.length) return names;
  return raw.category ? [String(raw.category)] : [];
}

/** Format a per-currency thousandths map, e.g. "$1,200.00 + KWD 40.005". Shows zero in the base currency when empty. */
function formatCurrencyTotals(totals: Map<string, number>, baseCurrency: string): string {
  const entries = Array.from(totals.entries()).filter(([, c]) => c !== 0);
  if (entries.length === 0) return money(0, baseCurrency);
  return entries
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([cur, mills]) => money(fromMinor(mills, 3), cur))
    .join(" + ");
}

interface DuplicateGroup {
  key: string;
  /** Sorted expense IDs in the group; what "Keep all" stores. */
  signature: string;
  date: string;
  amount: number;
  currency: string;
  /** How sure (0-100) and why it was flagged (src/shared/expense-duplicates.ts). */
  score: number;
  reasons: string[];
  items: ExpenseRow[];
}

/** Generic starter categories offered (never auto-created) when the user has none. */
const STARTER_EXPENSE_CATEGORIES = [
  "Advertising & Marketing",
  "Bank & Payment Fees",
  "Contractors",
  "Equipment",
  "Insurance",
  "Meals",
  "Office Supplies",
  "Professional Services",
  "Rent",
  "Software & Subscriptions",
  "Telephone & Internet",
  "Travel",
  "Utilities",
] as const;

// ─── 1. EXPENSES PAGE (/expenses) ──────────────────────────

/** FreshBooks vis_state: 0 active, 1 deleted, 2 archived. */
const VIS_DELETED = 1;
const VIS_ARCHIVED = 2;

/** The list table's view: 0 active, 1 archived, 2 deleted (the server's 1 and 2 are the other way round). */
function expenseTableVisibility(e: ExpenseRow): number {
  const v = Number(e.visibility_state ?? 0);
  if (v === VIS_ARCHIVED) return 1;
  if (v === VIS_DELETED) return 2;
  return 0;
}

/** Advanced Search's merchant filter: part of the merchant name, any case. */
export function expenseMerchantMatches(e: { vendor?: unknown }, query: string): boolean {
  const q = query.trim().toLowerCase();
  return (
    !q ||
    String(e.vendor ?? "")
      .toLowerCase()
      .includes(q)
  );
}

type ExpenseListParams = {
  category?: string;
  archived?: string;
  client?: string;
  billable?: string;
  receipt?: string;
  dateFrom?: string;
  dateTo?: string;
  merchant?: string;
  currency?: string;
};

/** What GET /api/expenses/page answers (src/server/ops/domain-list-pages.ts). */
type ExpensesPageData = {
  rows: ExpenseRow[];
  total: number;
  recent: ExpenseRow[];
  categoryUsage: Record<string, number>;
  merchants: string[];
  currencies: string[];
};

const EXPENSE_SORT_KEYS = new Set(["merchant", "date", "amount"]);

function expensesPageUrl(
  params: ExpenseListParams,
  table: ListServerQuery | null,
  opts: { all?: boolean } = {},
): string {
  const qs = new URLSearchParams();
  qs.set("view", table?.view ?? "active");
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  if (table?.search) qs.set("q", table.search);
  if (table?.sortKey && EXPENSE_SORT_KEYS.has(table.sortKey)) {
    qs.set("sort", table.sortKey);
    qs.set("dir", table.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) qs.set("all", "1");
  else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `/api/expenses/page?${qs.toString()}`;
}

function useExpensesPage(params: ExpenseListParams, table: ListServerQuery | null) {
  return useQuery({
    // Under ["expenses"], so every expense change refreshes it.
    queryKey: ["expenses", "page", params, table],
    enabled: table !== null,
    queryFn: () =>
      apiGet<{ data: ExpensesPageData }>(expensesPageUrl(params, table)).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

/** A listed expense (a few fields) as the row bulk actions take. */
function listRowAsExpense(r: ExpenseListRow): ExpenseRow {
  return {
    source_id: r.sourceId,
    sourceId: r.sourceId,
    vendor: r.vendor,
    notes: r.notes,
    amount: r.amount,
    currency_code: r.currencyCode,
    date: r.date,
    client_source_id: r.clientSourceId,
    billable: r.billable,
    has_receipt: r.hasReceipt,
    visibility_state: r.visibilityState,
    category_name: r.categoryName,
  } as unknown as ExpenseRow;
}

/**
 * The Expenses list. `openExpenseId` (from /expenses/:id) opens that expense's drawer; closing it
 * goes back to /expenses.
 */
export function ExpensesPage({ openExpenseId }: { openExpenseId?: string } = {}) {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();

  // The list is filtered, sorted and paged on the server (src/server/ops/domain-list-pages.ts):
  // never every expense of large books.
  const [expensesTable, setExpensesTable] = useState<ListServerQuery | null>(null);
  const deleteExpenseItem = useDeleteExpenseItem();
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  const projectsQuery = useResourceList<GenericRow>("projects");
  const taxesQuery = useResourceList<GenericRow & { name?: string | null; amount?: string | null }>(
    "taxes",
  );
  const createExpense = useCreateResource("expenses");
  const updateExpense = useUpdateExpenseItem();
  const duplicates = useDuplicateExpenseCheck();

  // UI State
  const [showOnboarding, setShowOnboarding] = useState(true);
  const [showDuplicateAlert, setShowDuplicateAlert] = useState(true);
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  // "Keep both" decisions are saved in settings so reviewed groups stay dismissed after reload.
  const duplicateSettings = useSettingsSection<{
    ignoredGroups?: string[];
    sensitivity?: DuplicateSensitivity;
  }>("expenseDuplicates");
  const saveDuplicateSettings = useSaveSettings("expenseDuplicates");
  const duplicateSensitivity = normalizeSensitivity(duplicateSettings.data?.sensitivity);
  const ignoredDuplicateGroups = useMemo(
    () =>
      new Set(
        Array.isArray(duplicateSettings.data?.ignoredGroups)
          ? duplicateSettings.data.ignoredGroups
          : [],
      ),
    [duplicateSettings.data],
  );

  const [showInlineNew, setShowInlineNew] = useState(false);
  const [activeExpenseId, setActiveExpenseId] = useState<string | null>(openExpenseId ?? null);
  useEffect(() => {
    if (openExpenseId) setActiveExpenseId(openExpenseId);
  }, [openExpenseId]);
  const [showCategoriesModal, setShowCategoriesModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  // `/expenses?receipt=1` (the installed app's "Snap a receipt" shortcut) opens Upload Receipt.
  const [showUploadReceiptModal, setShowUploadReceiptModal] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("receipt") === "1",
  );
  const [reviewDraft, setReviewDraft] = useState<ExpenseDraft | null>(null);
  const [bulkEdit, setBulkEdit] = useState<{
    mode: BulkEditMode;
    rows: ExpenseRow[];
    clear: () => void;
  } | null>(null);
  // Bulk Actions → Mark as Bill Payment (#303): the expenses, and how to clear the selection.
  const [billPayment, setBillPayment] = useState<{ rows: ExpenseRow[]; clear: () => void } | null>(
    null,
  );
  const canPayBills = useCanRequest()("POST", "/api/resources/billPayments");
  const [newCategoryName, setNewCategoryName] = useState("");
  const createCategory = useCreateResource("expenseCategories");
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  // Advanced Search and the table's search, sort and paging live in the URL too
  // (src/client/lib/expense-search.ts), so Back and a link bring the list back (QA R6 bug 5).
  const urlSearch = validateExpenseListSearch(
    useSearch({ strict: false }) as Record<string, unknown>,
  );
  const writeUrlSearch = (patch: Partial<ExpenseListSearch>) =>
    navigate({
      to: ".",
      search: (prev: Record<string, unknown>) => {
        const next: Record<string, unknown> = { ...prev, ...patch };
        for (const key of Object.keys(next))
          if (next[key] === undefined || next[key] === "") delete next[key];
        return next;
      },
      replace: true,
    } as never);
  const [filterCategory, setFilterCategory] = useState(urlSearch.category ?? "");
  const [filterClient, setFilterClient] = useState(urlSearch.client ?? "");
  const [filterBillable, setFilterBillable] = useState<string>(urlSearch.billable ?? "");
  const [filterReceipt, setFilterReceipt] = useState<string>(urlSearch.receipt ?? "");
  const [filterDateFrom, setFilterDateFrom] = useState(urlSearch.from ?? "");
  const [filterDateTo, setFilterDateTo] = useState(urlSearch.to ?? "");
  const [filterMerchant, setFilterMerchant] = useState(urlSearch.merchant ?? "");
  // Archived expenses listed with the active ones (the dashboard's Spending counts them, #566).
  const [filterArchived, setFilterArchived] = useState(urlSearch.archived === "include");
  // One currency's expenses (the dashboard's Spending links pass the widget's currency, #636).
  const [filterCurrency, setFilterCurrency] = useState(urlSearch.currency ?? "");
  const filtersInUrl = JSON.stringify([
    filterCategory,
    filterClient,
    filterBillable,
    filterReceipt,
    filterDateFrom,
    filterDateTo,
    filterMerchant,
    filterArchived,
    filterCurrency,
  ]);
  const lastFiltersInUrl = useRef(filtersInUrl);
  useEffect(() => {
    if (lastFiltersInUrl.current === filtersInUrl) return;
    lastFiltersInUrl.current = filtersInUrl;
    void writeUrlSearch({
      category: filterCategory || undefined,
      client: filterClient || undefined,
      billable: (filterBillable || undefined) as ExpenseListSearch["billable"],
      receipt: (filterReceipt || undefined) as ExpenseListSearch["receipt"],
      from: filterDateFrom || undefined,
      to: filterDateTo || undefined,
      merchant: filterMerchant || undefined,
      archived: filterArchived ? "include" : undefined,
      currency: filterCurrency || undefined,
    });
    // filtersInUrl covers every filter read here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtersInUrl]);
  const expensesTableUrl = useMemo(
    () => ({
      q: urlSearch.q,
      sort: urlSearch.sort,
      dir: urlSearch.dir,
      page: urlSearch.page,
      per: urlSearch.per,
    }),
    [urlSearch.q, urlSearch.sort, urlSearch.dir, urlSearch.page, urlSearch.per],
  );

  // Inline New Expense state
  const [newVendor, setNewVendor] = useState("");
  const [newCategorySourceId, setNewCategorySourceId] = useState("");
  const [newCategoryLabel, setNewCategoryLabel] = useState("");
  const [newDate, setNewDate] = useState("");
  const [newClientId, setNewClientId] = useState("");
  const [newProjectId, setNewProjectId] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [newAmount, setNewAmount] = useState("");
  const [newTaxAmount, setNewTaxAmount] = useState("");
  const [newTaxId, setNewTaxId] = useState("");
  // Whether the entered amount is the total paid (tax included) or the pre-tax amount. Starts from
  // the business setting, like the full form, so both read a typed amount the same way (#315).
  const { expenseAmountsIncludeTax, isLoading: profileLoading } = useBusinessProfile();
  const [newTaxInclusive, setNewTaxInclusive] = useState(expenseAmountsIncludeTax);
  useEffect(() => {
    if (!profileLoading) setNewTaxInclusive(expenseAmountsIncludeTax);
  }, [expenseAmountsIncludeTax, profileLoading]);
  // FreshBooks starts a new expense in the currency of the last one.
  const [newCurrency, setNewCurrency] = useState(() => lastExpenseCurrency(""));
  const [newBillable, setNewBillable] = useState(false);
  const [newReceiptFile, setNewReceiptFile] = useState<File | null>(null);
  const inlineFileInputRef = useRef<HTMLInputElement | null>(null);

  // Maps
  const categoryMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of categoriesQuery.data ?? []) {
      const raw = parseRaw(c);
      const id = String(c.sourceId ?? raw.categoryid ?? raw.id ?? "");
      const name = String(c.title ?? raw.category ?? raw.name ?? "");
      if (id && name) m.set(id, name);
    }
    return m;
  }, [categoriesQuery.data]);

  const categoryOptions = useMemo(() => {
    const list: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    for (const c of categoriesQuery.data ?? []) {
      const raw = parseRaw(c);
      const id = String(c.sourceId ?? raw.categoryid ?? raw.id ?? "");
      const name = String(c.title ?? raw.category ?? raw.name ?? "");
      // Only real categories with real IDs: never use a name as an ID.
      if (id && name && !seen.has(name)) {
        seen.add(name);
        list.push({ id, name });
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [categoriesQuery.data]);
  // Pickers list Uncategorized Expenses once (#430): the blank choice stands for every category
  // named Uncategorized.
  const pickerCategories = useMemo(
    () =>
      foldUncategorized(
        categoryOptions,
        (c) => c.name,
        (c) => c.id,
      ),
    [categoryOptions],
  );

  // The user's configured tax rates (Settings -> Taxes). Never assume a built-in rate.
  const taxOptions = useMemo(
    () =>
      (taxesQuery.data ?? [])
        .map((t) => ({
          id: String(t.sourceId),
          name: String(t.name ?? t.title ?? "").trim(),
          percent: parseAmount(t.amount ?? (t as { rate?: string | null }).rate ?? null),
        }))
        .filter((t) => t.name),
    [taxesQuery.data],
  );

  const listFilters = {
    category: filterCategory || undefined,
    client: filterClient || undefined,
    billable: filterBillable || undefined,
    receipt: filterReceipt || undefined,
    dateFrom: filterDateFrom || undefined,
    dateTo: filterDateTo || undefined,
    merchant: filterMerchant || undefined,
    archived: filterArchived ? "include" : undefined,
    currency: filterCurrency || undefined,
  };
  const expensesQuery = useExpensesPage(listFilters, expensesTable);
  const pageData = expensesQuery.data;
  const filteredRows = pageData?.rows ?? [];
  const recentExpenses = pageData?.recent ?? [];
  // The clients of the expenses on screen only (#492).
  const clientMap = useClientNames(
    [...filteredRows, ...recentExpenses].map((e) => String(e.client_source_id ?? "")),
  );
  // How many (not deleted) expenses use each category, for the Manage Categories rules.
  const categoryUsage = useMemo(
    () => new Map(Object.entries(pageData?.categoryUsage ?? {})),
    [pageData?.categoryUsage],
  );

  // Duplicate groups (#301), found on the server (GET /api/expenses/duplicates) at the business's
  // sensitivity. A group the user chose to keep stays dismissed until its membership changes.
  const duplicatesQuery = useQuery({
    queryKey: ["expenses", "duplicates"],
    queryFn: () =>
      apiGet<{
        data: Array<{
          signature: string;
          date: string;
          amount: string;
          currencyCode: string;
          score: DuplicateGroup["score"];
          reasons: DuplicateGroup["reasons"];
          expenses: ExpenseRow[];
        }>;
      }>("/api/expenses/duplicates").then((r) => r.data),
  });
  const duplicateGroups = useMemo<DuplicateGroup[]>(
    () =>
      (duplicatesQuery.data ?? [])
        .filter((g) => !ignoredDuplicateGroups.has(g.signature))
        .map((g) => {
          const items = [...g.expenses].sort((x, y) =>
            String(y.date ?? "").localeCompare(String(x.date ?? "")),
          );
          return {
            key: g.signature,
            signature: g.signature,
            date: String(items[0]?.date ?? g.date),
            amount: Number(items[0]?.amount ?? g.amount ?? 0),
            currency: items[0] ? expCurrency(items[0]) : g.currencyCode,
            score: g.score,
            reasons: g.reasons,
            items,
          };
        })
        .sort((a, b) => b.date.localeCompare(a.date)),
    [duplicatesQuery.data, ignoredDuplicateGroups],
  );

  const duplicateCount = duplicateGroups.length;
  // Expenses in an open duplicate group show a "Potential Duplicate" link on their row.
  const duplicateIds = useMemo(
    () => new Set(duplicateGroups.flatMap((g) => g.items.map((e) => expId(e)))),
    [duplicateGroups],
  );

  // Save Inline New Expense
  async function handleCreateInlineExpense() {
    const amountNum = parseAmount(newAmount);
    const taxNum = newTaxAmount.trim() ? parseAmount(newTaxAmount) : 0;
    if (!newVendor.trim() || amountNum === null || amountNum <= 0) {
      toast("Please enter a merchant and an amount greater than zero", "error");
      return;
    }
    if (taxNum === null || taxNum < 0) {
      toast("Tax must be a number (or left blank)", "error");
      return;
    }
    const currency = newCurrency || baseCurrency;
    const catObj = categoryOptions.find((c) => c.id === newCategorySourceId);
    const taxObj = taxOptions.find((t) => t.id === newTaxId);
    let createdId = "";
    const body = inlineExpenseBody({
      vendor: newVendor,
      category: catObj ? { id: catObj.id, name: catObj.name } : null,
      date: newDate || today,
      clientId: newClientId,
      projectId: newProjectId,
      notes: newNotes,
      amount: amountNum,
      currency,
      billable: newBillable,
      tax: taxObj ? { name: taxObj.name, percent: taxObj.percent } : null,
      taxAmount: taxNum,
      taxInclusive: newTaxInclusive,
    });
    // Warn before saving one that looks like an expense already in the books (#301).
    if ((await duplicates.check(body)) !== "save") return;
    try {
      const res = (await createExpense.mutateAsync(body)) as {
        data?: { sourceId?: string; source_id?: string };
      };
      createdId = String(res?.data?.sourceId ?? res?.data?.source_id ?? "");
    } catch (err) {
      toast(`Could not save expense: ${(err as Error).message}`, "error");
      return;
    }

    // Upload the receipt and link it to the new expense (this sets has_receipt server-side).
    let receiptError: string | null = null;
    if (newReceiptFile) {
      if (!createdId) {
        receiptError = "the new expense ID was not returned";
      } else {
        try {
          await uploadFile(newReceiptFile, {
            entityType: "expense",
            entitySourceId: createdId,
            relation: "receipt",
          });
        } catch (err) {
          receiptError = (err as Error).message;
        }
      }
    }
    await qc.invalidateQueries({ queryKey: ["expenses"] });
    if (receiptError) {
      toast(
        `Saved expense for ${newVendor.trim()}, but the receipt upload failed: ${receiptError}`,
        "error",
      );
    } else {
      toast(`Saved expense for ${newVendor.trim()}`, "success");
    }
    setNewVendor("");
    setNewNotes("");
    setNewAmount("");
    setNewTaxAmount("");
    setNewTaxId("");
    setNewTaxInclusive(expenseAmountsIncludeTax);
    rememberExpenseCurrency(currency);
    // The next expense isn't billable to this one's client unless it's picked again (#315).
    setNewClientId("");
    setNewProjectId("");
    setNewBillable(false);
    setNewReceiptFile(null);
    setShowInlineNew(false);
  }

  /**
   * "Advanced expense settings": opens the full form with what's typed here (FreshBooks carries it
   * over), for markup, a second tax or Make Recurring. A chosen receipt is uploaded first.
   */
  const [openingAdvanced, setOpeningAdvanced] = useState(false);
  async function openAdvancedExpenseForm() {
    setOpeningAdvanced(true);
    let receipt = null;
    try {
      if (newReceiptFile) receipt = await uploadReceipt(newReceiptFile);
    } catch (err) {
      toast(`Couldn't upload the receipt: ${(err as Error).message}`, "error");
      setOpeningAdvanced(false);
      return;
    }
    const tax = taxOptions.find((t) => t.id === newTaxId);
    saveExpenseDraft({
      vendor: newVendor,
      categorySourceId: newCategorySourceId,
      date: newDate || today,
      notes: newNotes,
      amount: newAmount,
      amountIncludesTax: newTaxInclusive,
      currencyCode: newCurrency || baseCurrency,
      tax:
        tax || newTaxAmount.trim()
          ? {
              name: tax?.name ?? "Tax",
              percent:
                tax?.percent !== null && tax?.percent !== undefined ? String(tax.percent) : "",
              amount: newTaxAmount.trim(),
            }
          : null,
      clientSourceId: newClientId,
      projectSourceId: newProjectId,
      billable: newBillable,
      receipt,
    });
    navigate({ to: "/expenses/new", search: { draft: true } });
  }

  const merchantSuggestions = pageData?.merchants ?? [];
  const merchantOptions: Option[] = useMemo(
    () => merchantSuggestions.map((m) => ({ value: m, label: m })),
    [merchantSuggestions],
  );
  const quickProjectOptions = useMemo(
    () => expenseProjectsForClient(projectsQuery.data ?? [], newClientId, newProjectId),
    [projectsQuery.data, newClientId, newProjectId],
  );

  /** Opens a bulk edit for the selected expenses (FreshBooks: up to 50 at a time). */
  function openBulkEdit(mode: BulkEditMode, rows: ExpenseRow[], clear: () => void) {
    if (rows.length > MAX_BULK_EXPENSES) {
      toast(`Select up to ${MAX_BULK_EXPENSES} expenses at a time`, "error");
      return;
    }
    setBulkEdit({ mode, rows, clear });
  }

  // Hover → Attach Receipt: one hidden file input, aimed at the row it was opened from.
  const attachInputRef = useRef<HTMLInputElement>(null);
  const [attachTarget, setAttachTarget] = useState<string | null>(null);
  async function attachReceipt(file: File) {
    const target = attachTarget;
    setAttachTarget(null);
    if (!target) return;
    try {
      await uploadFile(file, {
        entityType: "expense",
        entitySourceId: target,
        relation: "receipt",
      });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await qc.invalidateQueries({ queryKey: ["expense-detail", target] });
      toast(`Attached ${file.name}`, "success");
    } catch (err) {
      toast(`Could not upload ${file.name}: ${(err as Error).message}`, "error");
    }
  }

  /** Duplicate: a copy of every field (category, taxes, client, project, billable), dated today. */
  async function duplicateRow(e: ExpenseRow) {
    try {
      const { data } = await apiGet<{
        data: { expense: Record<string, unknown>; taxes: Record<string, unknown>[] };
      }>(`/api/expenses/${encodeURIComponent(expId(e))}`);
      await createExpense.mutateAsync(duplicateExpenseBody(data.expense, data.taxes ?? [], today));
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast("Duplicated expense", "success");
    } catch (err) {
      toast(`Could not duplicate expense: ${(err as Error).message}`, "error");
    }
  }

  /** Bulk Archive, Restore or Delete: each selected expense, then one toast with the count. */
  async function bulkEach(
    rows: ExpenseRow[],
    clear: () => void,
    verb: string,
    run: (row: ExpenseRow) => Promise<unknown>,
  ) {
    const results = await Promise.allSettled(rows.map(run));
    const failed = results.filter((r) => r.status === "rejected");
    clear();
    await qc.invalidateQueries({ queryKey: ["expenses"] });
    if (failed.length)
      toast(
        `${verb} ${rows.length - failed.length} expense(s); ${failed.length} failed: ${((failed[0] as PromiseRejectedResult).reason as Error)?.message ?? ""}`,
        "error",
      );
    else toast(`${verb} ${rows.length} expense(s)`, "success");
  }

  // More Actions → Export Expenses / Export Expense Receipts: a dialog with range and currency.
  const [exportMode, setExportMode] = useState<"csv" | "receipts" | null>(null);
  const exportCurrencies = pageData?.currencies ?? [];
  async function exportExpensesCsv(filter: ExportFilter) {
    // Every expense, archived ones too, read a page at a time (GET /api/expenses streams them).
    const every = (await apiGet<{ data: ExpenseRow[] }>("/api/expenses?includeArchived=true")).data;
    const rows = expensesToExport(every, filter, defaultCurrency());
    const exportNames = await fetchClientNames(rows.map((e) => String(e.client_source_id ?? "")));
    exportCsv(
      "expenses",
      rows.map((e) => ({
        date: e.date,
        merchant: e.vendor,
        category: expCategoryName(e, categoryMap),
        description: e.notes,
        client: exportNames.get(String(e.client_source_id ?? "")) ?? "",
        amount: e.amount,
        tax: storedMoney(expTaxAmount(e), expCurrency(e)),
        currency: expCurrency(e),
        billable: e.billable ? "yes" : "no",
        status: expenseTableVisibility(e) === 0 ? "active" : "archived",
        source: expSourceLabel(e),
        has_receipt: expHasReceipt(e) ? "yes" : "no",
      })),
    );
    toast(`Exported ${rows.length} expenses to CSV`, "success");
    setExportMode(null);
  }
  async function exportReceiptsZip(filter: ExportFilter) {
    try {
      const res = await ensureOk(
        await fetch("/api/expenses/receipts-export", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/zip" },
          body: JSON.stringify({
            ...(filter.start ? { start: filter.start } : {}),
            ...(filter.end ? { end: filter.end } : {}),
            ...(filter.currency ? { currency: filter.currency } : {}),
            includeArchived: filter.includeArchived,
          }),
        }),
      );
      const blob = await res.blob();
      const name =
        /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ??
        "Expense-Receipts.zip";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setExportMode(null);
    } catch (err) {
      toast(`Could not export receipts: ${(err as Error).message}`, "error");
    }
  }

  /** Bulk Generate Invoice: one new invoice for the selected expenses' client, then open it. */
  async function bulkGenerateInvoice(rows: ExpenseRow[], clear: () => void) {
    const plan = bulkExpenseInvoice(rows, defaultCurrency());
    if ("error" in plan) {
      toast(plan.error, "error");
      return;
    }
    try {
      const res = await apiSend<{ data?: { sourceId?: string } }>(
        "/api/resources/invoices",
        "POST",
        { ...plan.body, createDate: today },
      );
      clear();
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      const invoiceId = res.data?.sourceId;
      toast(`Invoice created for ${rows.length} expense(s)`, "success");
      if (invoiceId)
        navigate({ to: "/invoices/$invoiceId", params: { invoiceId: String(invoiceId) } });
    } catch (err) {
      toast(`Could not generate the invoice: ${(err as Error).message}`, "error");
    }
  }

  async function bulkSetBillable(rows: ExpenseRow[], clear: () => void, billable: boolean) {
    try {
      const n = await bulkUpdateExpenses(rows, { billable });
      clear();
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast(`Marked ${n} expense(s) ${billable ? "billable" : "not billable"}`, "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  // Table Columns
  const columns: ListColumn<ExpenseRow>[] = [
    {
      key: "merchant",
      header: "Merchant / Category",
      width: "26%",
      sortable: true,
      sortValue: (e) => String(e.vendor ?? "").toLowerCase(),
      render: (e) => {
        const cat = expCategoryName(e, categoryMap);
        return (
          <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
            <div style={{ marginTop: 2 }}>
              <CategoryIcon category={cat} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="ui-cell-primary">
                {e.vendor || "—"}
                {parseRaw(e).receiptReview ? (
                  <span
                    title="Created from an emailed receipt. Check it, then save it to mark it reviewed."
                    style={{ ...REVIEW_BADGE_STYLE, marginLeft: 6 }}
                  >
                    Review
                  </span>
                ) : null}
              </div>
              <div className="ui-cell-sub">{cat}</div>
              <NarrowRowSummary>
                <span>
                  {money(e.amount, expCurrency(e))} {expCurrency(e)}
                </span>
                {e.billable ? <StatusBadge status="Billable" /> : null}
              </NarrowRowSummary>
            </div>
          </div>
        );
      },
    },
    {
      key: "date",
      header: "Date / Source",
      width: "18%",
      sortable: true,
      sortValue: (e) => String(e.date ?? ""),
      render: (e) => (
        <div>
          <div
            className="ui-cell-primary"
            style={{ fontWeight: 500, display: "flex", alignItems: "center", gap: 5 }}
          >
            {formatDate(e.date)}
            {expRecurringId(e) ? (
              <span title="Created by a recurring expense" style={{ display: "inline-flex" }}>
                <RefreshCw size={12} aria-label="Recurring" style={{ color: "var(--accent)" }} />
              </span>
            ) : null}
          </div>
          <div className="ui-cell-sub">{expSourceLabel(e)}</div>
          {duplicateIds.has(expId(e)) ? (
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: 12, color: "var(--amber)", padding: 0 }}
              onClick={(ev) => {
                ev.stopPropagation();
                setShowDuplicateModal(true);
              }}
            >
              Potential Duplicate
            </button>
          ) : null}
        </div>
      ),
    },
    {
      key: "description",
      header: "Client / Project / Description",
      width: "34%",
      render: (e) => {
        const clientName = clientMap.get(String(e.client_source_id ?? ""));
        const notes = String(e.notes ?? "").trim();
        return (
          <div style={{ minWidth: 0 }}>
            {clientName ? (
              <div className="ui-cell-primary" style={{ fontWeight: 600 }}>
                {clientName}
              </div>
            ) : null}
            <div
              className={clientName ? "ui-cell-sub" : "ui-cell-primary"}
              style={{
                fontWeight: 400,
                color: notes ? "var(--text-secondary)" : "var(--text-faint)",
                display: "-webkit-box",
                WebkitLineClamp: 2,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }}
            >
              {notes || ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Tax / Status",
      width: "22%",
      num: true,
      sortable: true,
      sortValue: (e) => Number(e.amount ?? 0),
      render: (e) => {
        const hasRec = expHasReceipt(e);
        const taxLbl = expTaxLabel(e);
        const billable = Boolean(e.billable);
        return (
          <div
            style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 10 }}
          >
            {hasRec && (
              <button
                type="button"
                title="View Receipt Attachment"
                onClick={(ev) => {
                  ev.stopPropagation();
                  setActiveExpenseId(expId(e));
                }}
                style={{
                  background: "none",
                  border: "none",
                  padding: 4,
                  cursor: "pointer",
                  color: "var(--text-muted)",
                  display: "inline-flex",
                  alignItems: "center",
                }}
              >
                <Paperclip size={15} />
              </button>
            )}
            <div style={{ textAlign: "right" }}>
              <div className="ui-cell-amount">
                {money(e.amount, expCurrency(e))} {expCurrency(e)}
              </div>
              {taxLbl && <div className="ui-cell-sub">{taxLbl}</div>}
              {billable && (
                <div style={{ marginTop: 2 }}>
                  <StatusBadge status="Billable" />
                </div>
              )}
            </div>
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Expenses"
        actions={
          <>
            <Dropdown label="More Actions">
              <button type="button" onClick={() => setShowImportModal(true)}>
                Import Expenses
              </button>
              <button type="button" onClick={() => setExportMode("csv")}>
                Export Expenses
              </button>
              <button type="button" onClick={() => setExportMode("receipts")}>
                Export Expense Receipts
              </button>
              <button type="button" onClick={() => setShowCategoriesModal(true)}>
                Manage Categories{categoriesQuery.data ? ` (${categoriesQuery.data.length})` : ""}
              </button>
              <button type="button" onClick={() => setShowDuplicateModal(true)}>
                Review Duplicates{duplicateCount ? ` (${duplicateCount})` : ""}
              </button>
            </Dropdown>

            <Dropdown
              label={
                <>
                  <Plus size={15} /> New Expense
                </>
              }
            >
              <button
                type="button"
                onClick={() => {
                  setShowInlineNew(true);
                  window.scrollTo({ top: 280, behavior: "smooth" });
                }}
              >
                Single Expense (Inline)
              </button>
              <button type="button" onClick={() => navigate({ to: "/expenses/new" })}>
                Full Expense Form
              </button>
              <button type="button" onClick={() => setShowUploadReceiptModal(true)}>
                Upload Receipt
              </button>
              <button
                type="button"
                onClick={() => navigate({ to: "/expenses/new", search: { recurring: true } })}
              >
                Recurring Expense
              </button>
            </Dropdown>
          </>
        }
      />

      {/* Top Onboarding Banner */}
      {showOnboarding && (
        <OnboardingBanner
          storageKey="fb-onboard-expenses-v2"
          headline="Save Time with Expenses that Organize Themselves"
          onDismiss={() => setShowOnboarding(false)}
          columns={[
            {
              title: "Track Your Spending",
              description:
                "Record every business expense and keep the receipt with it for tax time.",
              ctaLabel: "New Expense",
              onCtaClick: () => navigate({ to: "/expenses/new" }),
              illustration: "expense-receipt",
            },
            {
              title: "Connect Your Bank",
              description:
                "Bring in transactions from a connected bank or credit card account in Banking.",
              ctaLabel: "Go to Banking",
              onCtaClick: () => navigate({ to: "/banking" }),
              illustration: "expense-bank",
            },
            {
              title: "Manage Expense Categories",
              description: "Add, rename and organize the categories you file expenses under.",
              ctaLabel: "Manage Categories",
              onCtaClick: () => setShowCategoriesModal(true),
              illustration: "expense-categories",
            },
          ]}
        />
      )}

      {/* Recently Updated 4 Sawtooth Receipt Cards */}
      {recentExpenses.length > 0 && (
        <RecentCardsSection title="Recently Updated" storageKey="fb-recent-expenses-v2" allowHide>
          {recentExpenses.map((e, idx) => {
            const cat = expCategoryName(e, categoryMap);
            return (
              <RecentReceiptCard
                key={expId(e)}
                index={idx}
                category={cat}
                merchant={String(e.vendor ?? "Unknown Merchant")}
                date={formatDate(e.date)}
                amountFormatted={moneyWithCode(e.amount, expCurrency(e))}
                taxFormatted={expTaxLabel(e)}
                hasReceipt={expHasReceipt(e)}
                accentColor={categoryAccentColor(cat)}
                onClick={() => setActiveExpenseId(expId(e))}
              />
            );
          })}
        </RecentCardsSection>
      )}

      <ExpensesSubTabs value="all" />

      <ExpenseDraftsPanel onReview={setReviewDraft} />

      {/* Inline Expense Entry Panel (when opened via + New Expense) */}
      {showInlineNew && (
        <div
          className="card"
          // Escape belongs to the field it is pressed in (closing the merchant suggestions, a
          // select's list): it never closes the panel and loses what was typed. Use Cancel or ×.
          onKeyDown={(e) => {
            if (e.key === "Escape") e.stopPropagation();
          }}
          style={{
            padding: 16,
            marginBottom: 16,
            border: "2px solid var(--accent)",
            background: "var(--surface-subtle)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <strong
              style={{
                fontSize: 14,
                color: "var(--text)",
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Receipt size={16} style={{ color: "var(--accent)" }} /> New Expense (Inline Entry)
            </strong>
            <button
              type="button"
              className="btn sm ghost"
              aria-label="Close new expense"
              onClick={() => setShowInlineNew(false)}
            >
              <X size={15} />
            </button>
          </div>

          {/* Fields wrap onto more rows when the card is narrow, instead of running past its edge. */}
          <div className="inline-expense-fields">
            <div className="field">
              <label htmlFor="inline-expense-merchant">Merchant *</label>
              <FreeTextCombobox
                id="inline-expense-merchant"
                placeholder="e.g. Acme Supplies"
                value={newVendor}
                options={merchantOptions}
                onChange={(v) => setNewVendor(v)}
                autoFocus
              />
            </div>

            <div className="field">
              <label htmlFor="inline-expense-category">Category</label>
              <select
                id="inline-expense-category"
                className="select"
                value={newCategorySourceId}
                onChange={(e) => {
                  setNewCategorySourceId(e.target.value);
                  setNewCategoryLabel(
                    categoryOptions.find((c) => c.id === e.target.value)?.name ?? "",
                  );
                }}
              >
                <option value="">{UNCATEGORIZED_LABEL}</option>
                {pickerCategories.items.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <NewExpenseCategory
                categories={categoriesQuery.data ?? []}
                onCreated={(id, name) => {
                  setNewCategorySourceId(id);
                  setNewCategoryLabel(name);
                }}
              />
            </div>

            <div className="field">
              <label htmlFor="inline-expense-date">Date</label>
              <DatePicker
                id="inline-expense-date"
                value={newDate || today}
                onChange={(v) => setNewDate(v)}
              />
            </div>

            <div className="field">
              <label htmlFor="inline-expense-notes">Description</label>
              <input
                id="inline-expense-notes"
                className="input"
                placeholder="Notes"
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="inline-expense-amount">Amount *</label>
              <DecimalInput
                currency={newCurrency || baseCurrency}
                id="inline-expense-amount"
                className="input"
                placeholder="0.00"
                value={newAmount}
                onValueChange={(_, text) => setNewAmount(text)}
              />
            </div>

            {taxOptions.length > 0 && (
              <div className="field">
                <label htmlFor="inline-expense-tax">Tax</label>
                <select
                  id="inline-expense-tax"
                  className="select"
                  value={newTaxId}
                  onChange={(e) => setNewTaxId(e.target.value)}
                >
                  <option value="">No tax rate</option>
                  {taxOptions.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {t.percent !== null ? ` (${t.percent}%)` : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="field">
              <label htmlFor="inline-expense-tax-amount">Tax amount</label>
              <DecimalInput
                currency={newCurrency || baseCurrency}
                id="inline-expense-tax-amount"
                className="input"
                placeholder={(() => {
                  const t = taxOptions.find((x) => x.id === newTaxId);
                  const amt = parseAmount(newAmount);
                  const taxCurrency = newCurrency || baseCurrency;
                  if (!t || t.percent === null || amt === null)
                    return formatCurrencyMinor(0, taxCurrency);
                  // Tax-inclusive: tax = amount * rate / (100 + rate). Pre-tax: tax = amount * rate / 100.
                  // In the currency's minor units: fils for KWD (#601).
                  const divisor = newTaxInclusive ? 100 + t.percent : 100;
                  return formatCurrencyMinor(
                    Math.round((currencyMinor(amt, taxCurrency) * t.percent) / divisor),
                    taxCurrency,
                  );
                })()}
                value={newTaxAmount}
                onValueChange={(_, text) => setNewTaxAmount(text)}
              />
              {newTaxId || newTaxAmount.trim() ? (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12.5,
                    marginTop: 4,
                    fontWeight: 400,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={newTaxInclusive}
                    onChange={(e) => setNewTaxInclusive(e.target.checked)}
                  />
                  Amount includes tax
                </label>
              ) : null}
            </div>

            <div className="field">
              <label htmlFor="inline-expense-currency">Currency</label>
              <select
                id="inline-expense-currency"
                className="select"
                value={newCurrency || baseCurrency}
                onChange={(e) => setNewCurrency(e.target.value)}
              >
                {currencyOptions(newCurrency, baseCurrency).map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginTop: 12,
              paddingTop: 10,
              borderTop: "1px solid var(--border)",
              flexWrap: "wrap",
              gap: 10,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px 14px",
                flexWrap: "wrap",
                minWidth: 0,
              }}
            >
              <ClientPicker
                ariaLabel="Client"
                value={newClientId}
                options={[{ value: "", label: "Assign to Client (optional)" }]}
                onChange={(id) => {
                  setNewClientId(id);
                  setNewProjectId(
                    projectAfterClientChange(projectsQuery.data ?? [], newProjectId, id),
                  );
                }}
              />
              {/* FreshBooks' Quick Expense can assign a project too (its client comes with it). */}
              <select
                className="select"
                style={{ width: 230, maxWidth: "100%" }}
                aria-label="Project"
                value={newProjectId}
                onChange={(e) => {
                  setNewProjectId(e.target.value);
                  setNewClientId(
                    clientForProject(projectsQuery.data ?? [], e.target.value, newClientId),
                  );
                }}
              >
                <option value="">Assign to Project (optional)</option>
                {quickProjectOptions.map((p) => (
                  <option key={p.sourceId} value={p.sourceId}>
                    {p.title ?? p.sourceId}
                  </option>
                ))}
              </select>

              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={newBillable}
                  onChange={(e) => setNewBillable(e.target.checked)}
                />
                Billable to client
              </label>

              <input
                ref={inlineFileInputRef}
                type="file"
                accept={RECEIPT_ACCEPT}
                style={{ display: "none" }}
                onChange={(e) => setNewReceiptFile(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => inlineFileInputRef.current?.click()}
              >
                <Paperclip size={14} />{" "}
                {newReceiptFile ? newReceiptFile.name : "Attach Receipt Image/PDF"}
              </button>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                marginLeft: "auto",
              }}
            >
              <button
                type="button"
                className="btn ghost sm"
                disabled={openingAdvanced}
                onClick={() => void openAdvancedExpenseForm()}
                title="Open the full expense form with these values, for markup, a second tax or Make Recurring"
              >
                {openingAdvanced ? "Opening…" : "Advanced expense settings"}
              </button>
              <button type="button" className="btn" onClick={() => setShowInlineNew(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={createExpense.isPending}
                onClick={handleCreateInlineExpense}
              >
                <Check size={15} /> {createExpense.isPending ? "Saving…" : "Save Expense"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Expenses Table */}
      <DataTable<ExpenseRow>
        title="All Expenses"
        onQuickAdd={() => setShowInlineNew(true)}
        quickAddTitle="New Expense"
        dashedAddRow={
          !showInlineNew
            ? { label: "+ New Expense", onClick: () => setShowInlineNew(true) }
            : undefined
        }
        noticeBanner={
          showDuplicateAlert && duplicateCount > 0 ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                background: "var(--warning-bg)",
                border: "1px solid var(--warning-border)",
                borderLeft: "4px solid #f59e0b",
                borderRadius: 6,
                padding: "10px 14px",
                marginBottom: 12,
                fontSize: 13.5,
                color: "var(--warning-text)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Info size={17} style={{ color: "var(--amber)", flexShrink: 0 }} />
                <span>
                  You have <strong>{duplicateCount}</strong> potential duplicate{" "}
                  {duplicateCount === 1 ? "expense" : "expenses"}.{" "}
                  <button
                    type="button"
                    onClick={() => setShowDuplicateModal(true)}
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      color: "var(--accent)",
                      fontWeight: 600,
                      textDecoration: "underline",
                      cursor: "pointer",
                      fontSize: 13.5,
                    }}
                  >
                    Review All
                  </button>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowDuplicateAlert(false)}
                aria-label="Dismiss duplicate alert"
                style={{
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  color: "var(--amber)",
                  padding: 2,
                }}
              >
                <X size={16} />
              </button>
            </div>
          ) : undefined
        }
        rows={filteredRows}
        columns={columns}
        rowKey={(e) => expId(e)}
        server={{
          total: pageData?.total ?? 0,
          onQueryChange: setExpensesTable,
          // Advanced Search is this page's own: a change clears Select all (QA R6 bug 1).
          filters: listFilters,
          // Every match, as the rows bulk actions need (ids, receipt, visibility).
          selectAll: async () =>
            (
              await apiGet<{ data: { rows: ExpenseListRow[] } }>(
                expensesPageUrl(listFilters, expensesTable, { all: true }),
              )
            ).data.rows.map(listRowAsExpense),
        }}
        urlState={{
          values: expensesTableUrl,
          onChange: (next) =>
            void writeUrlSearch({
              q: next.q,
              sort: next.sort,
              dir: next.dir,
              page: next.page,
              per: next.per,
            }),
        }}
        onRowClick={(e) => setActiveExpenseId(expId(e))}
        selectable
        bulkActions={[
          {
            label: "Change Category",
            icon: <Tag size={13} />,
            onClick: (rows, clear) => openBulkEdit("category", rows, clear),
          },
          {
            label: "Change Merchant",
            onClick: (rows, clear) => openBulkEdit("merchant", rows, clear),
          },
          {
            label: "Change Client/Project",
            onClick: (rows, clear) => openBulkEdit("client", rows, clear),
          },
          {
            label: "Change Taxes",
            onClick: (rows, clear) => openBulkEdit("taxes", rows, clear),
          },
          {
            label: "Mark Billable",
            onClick: (rows, clear) => bulkSetBillable(rows, clear, true),
          },
          {
            label: "Mark Not Billable",
            onClick: (rows, clear) => bulkSetBillable(rows, clear, false),
          },
          {
            label: "Generate Invoice",
            icon: <FileText size={13} />,
            onClick: (rows, clear) => void bulkGenerateInvoice(rows, clear),
          },
          {
            label: "Mark as Bill Payment",
            isVisible: (rows) => canPayBills && rows.every((r) => expenseTableVisibility(r) !== 1),
            onClick: (rows, clear) => {
              if (rows.length > MAX_BULK_EXPENSES) {
                toast(`Select up to ${MAX_BULK_EXPENSES} expenses at a time`, "error");
                return;
              }
              setBillPayment({ rows, clear });
            },
          },
          // A custom bar replaces ListTable's default one, so Edit, Duplicate, Archive and Delete
          // are listed here (#276).
          {
            label: "Edit",
            icon: <Pencil size={13} />,
            isVisible: (rows) => rows.length === 1,
            onClick: (rows, clear) => {
              setActiveExpenseId(expId(rows[0]));
              clear();
            },
          },
          {
            label: "Duplicate",
            icon: <Copy size={13} />,
            isVisible: (rows) => rows.length === 1,
            onClick: (rows, clear) => {
              clear();
              void duplicateRow(rows[0]);
            },
          },
          {
            label: "Archive",
            icon: <Archive size={13} />,
            isVisible: (rows) => rows.some((r) => expenseTableVisibility(r) === 0),
            onClick: (rows, clear) =>
              void bulkEach(
                rows.filter((r) => expenseTableVisibility(r) === 0),
                clear,
                "Archived",
                (r) =>
                  updateExpense.mutateAsync({
                    sourceId: expId(r),
                    patch: { visibilityState: VIS_ARCHIVED },
                  }),
              ),
          },
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            isVisible: (rows) => rows.every((r) => expenseTableVisibility(r) !== 0),
            onClick: (rows, clear) =>
              void bulkEach(rows, clear, "Restored", (r) =>
                updateExpense.mutateAsync({ sourceId: expId(r), patch: { visibilityState: 0 } }),
              ),
          },
          {
            label: "Delete",
            icon: <Trash2 size={13} />,
            danger: true,
            onClick: (rows, clear) => {
              if (!window.confirm(`Delete ${rows.length} expense(s)? You can restore them later.`))
                return;
              void bulkEach(rows, clear, "Deleted", (r) => deleteExpenseItem.mutateAsync(expId(r)));
            },
          },
        ]}
        searchPlaceholder="Search"
        advancedSearchContent={
          <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 12 }}>
            <div className="field">
              <label htmlFor="expense-filter-merchant">Merchant</label>
              <input
                id="expense-filter-merchant"
                className="input"
                value={filterMerchant}
                onChange={(e) => setFilterMerchant(e.target.value)}
                placeholder="Any merchant"
              />
            </div>
            <div className="field">
              <label htmlFor="expense-filter-category">Category</label>
              <select
                id="expense-filter-category"
                className="select"
                value={filterCategory}
                onChange={(e) => setFilterCategory(e.target.value)}
              >
                <option value="">All Categories ({pickerCategories.items.length + 1})</option>
                <option value={UNCATEGORIZED_LABEL}>{UNCATEGORIZED_LABEL}</option>
                {pickerCategories.items.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="expense-filter-client">Client</label>
              <ClientPicker
                id="expense-filter-client"
                includeArchived
                value={filterClient}
                options={[{ value: "", label: "All Clients" }]}
                onChange={(id) => setFilterClient(id)}
              />
            </div>

            <div className="field">
              <label htmlFor="expense-filter-receipt">Receipt Attachment</label>
              <select
                id="expense-filter-receipt"
                className="select"
                value={filterReceipt}
                onChange={(e) => setFilterReceipt(e.target.value)}
              >
                <option value="">All Expenses</option>
                <option value="with-receipt">Has Receipt Attachment (📎)</option>
                <option value="no-receipt">Missing Receipt</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="expense-filter-date-from">Date From</label>
              <DatePicker
                id="expense-filter-date-from"
                value={filterDateFrom}
                onChange={(v) => setFilterDateFrom(v)}
              />
            </div>

            <div className="field">
              <label htmlFor="expense-filter-date-to">Date To</label>
              <DatePicker
                id="expense-filter-date-to"
                value={filterDateTo}
                onChange={(v) => setFilterDateTo(v)}
              />
            </div>

            <div
              style={{
                gridColumn: "1 / -1",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <div style={{ display: "flex", gap: 12 }}>
                <select
                  className="select"
                  aria-label="Billable"
                  style={{ width: 180 }}
                  value={filterBillable}
                  onChange={(e) => setFilterBillable(e.target.value)}
                >
                  <option value="">All Statuses</option>
                  <option value="billable">Billable</option>
                  <option value="non-billable">Non-Billable</option>
                </select>
                {/* Only when the expenses use more than one currency (or a link picked one, #636). */}
                {(exportCurrencies.length > 1 || filterCurrency) && (
                  <select
                    className="select"
                    aria-label="Currency"
                    style={{ width: 160 }}
                    value={filterCurrency}
                    onChange={(e) => setFilterCurrency(e.target.value)}
                  >
                    <option value="">All Currencies</option>
                    {Array.from(new Set([...exportCurrencies, filterCurrency].filter(Boolean)))
                      .sort()
                      .map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                  </select>
                )}
              </div>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={filterArchived}
                  onChange={(e) => setFilterArchived(e.target.checked)}
                />
                Include archived expenses
              </label>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setFilterCategory("");
                  setFilterClient("");
                  setFilterReceipt("");
                  setFilterBillable("");
                  setFilterDateFrom("");
                  setFilterDateTo("");
                  setFilterMerchant("");
                  setFilterArchived(false);
                  setFilterCurrency("");
                }}
              >
                Reset Filters
              </button>
            </div>
          </div>
        }
        onEditRow={(e) => setActiveExpenseId(expId(e))}
        onDuplicateRow={duplicateRow}
        onArchiveRow={async (e) => {
          const isArchived = expenseTableVisibility(e) !== 0;
          try {
            await updateExpense.mutateAsync({
              sourceId: expId(e),
              patch: { visibilityState: isArchived ? 0 : VIS_ARCHIVED },
            });
            toast(
              isArchived
                ? "Expense restored"
                : "Expense archived. Find it under View Archived Expenses.",
              "success",
            );
          } catch (err) {
            toast(
              `Could not ${isArchived ? "restore" : "archive"} expense: ${(err as Error).message}`,
              "error",
            );
          }
        }}
        onDeleteRow={async (e) => {
          try {
            await deleteExpenseItem.mutateAsync(expId(e));
            toast("Expense deleted. You can restore it from the deleted expenses list.", "success");
          } catch (err) {
            toast(`Could not delete expense: ${(err as Error).message}`, "error");
          }
        }}
        confirmDelete={false}
        moreRowActions={[
          {
            label: "Mark as Bill Payment",
            isVisible: (e) => canPayBills && expenseTableVisibility(e) !== 1,
            onClick: (e) => setBillPayment({ rows: [e], clear: () => {} }),
          },
          {
            label: "Attach Receipt",
            icon: <Paperclip size={13} />,
            isVisible: (e) => !expHasReceipt(e),
            onClick: (e) => {
              setAttachTarget(expId(e));
              attachInputRef.current?.click();
            },
          },
          {
            label: "Restore",
            isVisible: (e) => expenseTableVisibility(e) !== 0,
            onClick: async (e) => {
              try {
                await updateExpense.mutateAsync({
                  sourceId: expId(e),
                  patch: { visibilityState: 0 },
                });
                toast("Expense restored", "success");
              } catch (err) {
                toast(`Could not restore expense: ${(err as Error).message}`, "error");
              }
            },
          },
        ]}
        resourceLabel="Expenses"
        getVisibilityState={expenseTableVisibility}
        showArchivedToggle
        pageSizeDefault={30}
        loading={expensesQuery.isLoading}
        loadError={expensesQuery.data ? undefined : expensesQuery.error}
        onRetry={() => void expensesQuery.refetch()}
        emptyMessage="No matching expenses found."
      />

      <input
        ref={attachInputRef}
        type="file"
        accept="image/*,application/pdf"
        hidden
        onChange={(ev) => {
          const file = ev.target.files?.[0];
          ev.target.value = "";
          if (file) void attachReceipt(file);
        }}
      />

      {exportMode && (
        <ExportExpensesModal
          mode={exportMode}
          today={today}
          currencies={exportCurrencies}
          onClose={() => setExportMode(null)}
          onExport={exportMode === "csv" ? exportExpensesCsv : exportReceiptsZip}
        />
      )}

      {/* Live Expense & Receipt Attachment Viewer Drawer */}
      {activeExpenseId && (
        <ExpenseDetailReceiptDrawer
          sourceId={activeExpenseId}
          fallbackRow={filteredRows.find((r) => expId(r) === activeExpenseId)}
          categoryOptions={categoryOptions}
          projects={projectsQuery.data ?? []}
          onClose={() => {
            setActiveExpenseId(null);
            if (openExpenseId) navigate({ to: "/expenses" });
          }}
        />
      )}

      {duplicates.dialog}

      {/* Duplicate Expenses Reviewer Modal */}
      {showDuplicateModal && (
        <DuplicateExpensesModal
          groups={duplicateGroups}
          categoryMap={categoryMap}
          onKeepAll={async (group) => {
            const next = Array.from(new Set([...ignoredDuplicateGroups, group.signature]));
            try {
              await saveDuplicateSettings.mutateAsync({ ignoredGroups: next });
              toast("Kept all expenses in this group", "success");
            } catch (err) {
              toast(`Could not save your choice: ${(err as Error).message}`, "error");
            }
          }}
          onArchiveDuplicate={async (duplicateItem) => {
            try {
              await updateExpense.mutateAsync({
                sourceId: expId(duplicateItem),
                patch: { visibilityState: VIS_ARCHIVED },
              });
              toast(
                `Archived duplicate expense (${duplicateItem.vendor || "no merchant"})`,
                "success",
              );
            } catch (err) {
              toast((err as Error).message, "error");
            }
          }}
          onClose={() => setShowDuplicateModal(false)}
          sensitivity={duplicateSensitivity}
          onSensitivityChange={async (sensitivity) => {
            try {
              await saveDuplicateSettings.mutateAsync({ sensitivity });
            } catch (err) {
              toast(`Could not save the sensitivity: ${(err as Error).message}`, "error");
            }
          }}
        />
      )}

      {/* Manage Expense Categories Modal */}
      {showCategoriesModal && (
        <LocalModal
          title={`Manage Expense Categories (${categoryOptions.length})`}
          onClose={() => setShowCategoriesModal(false)}
          wide
          footer={
            <button className="btn primary" onClick={() => setShowCategoriesModal(false)}>
              Done
            </button>
          }
        >
          <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
            <input
              className="input"
              placeholder="Create a custom expense category..."
              value={newCategoryName}
              onChange={(e) => setNewCategoryName(e.target.value)}
            />
            <button
              type="button"
              className="btn primary"
              disabled={!newCategoryName.trim() || createCategory.isPending}
              onClick={async () => {
                const name = newCategoryName.trim();
                if (categoryOptions.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
                  toast(`"${name}" already exists`, "error");
                  return;
                }
                try {
                  await createCategory.mutateAsync({
                    title: name,
                    category: name,
                    status: "active",
                  });
                  setNewCategoryName("");
                  toast("Category created", "success");
                } catch (err) {
                  toast(`Could not create category: ${(err as Error).message}`, "error");
                }
              }}
            >
              <Plus size={14} /> Add Category
            </button>
          </div>
          {categoryOptions.length === 0 && (
            <div
              style={{
                padding: 14,
                marginBottom: 14,
                border: "1px dashed var(--border-strong)",
                borderRadius: 8,
                background: "var(--surface-subtle)",
                fontSize: 13.5,
                color: "var(--text-muted)",
              }}
            >
              <p style={{ margin: "0 0 10px" }}>
                You don&apos;t have any expense categories yet. Add your own above, or start with a
                common set you can rename or extend later.
              </p>
              <button
                type="button"
                className="btn"
                disabled={createCategory.isPending}
                onClick={async () => {
                  let created = 0;
                  for (const name of STARTER_EXPENSE_CATEGORIES) {
                    try {
                      await createCategory.mutateAsync({
                        title: name,
                        category: name,
                        status: "active",
                      });
                      created++;
                    } catch (err) {
                      toast(
                        `Added ${created} categories, then failed: ${(err as Error).message}`,
                        "error",
                      );
                      return;
                    }
                  }
                  toast(`Added ${created} starter categories`, "success");
                }}
              >
                <Plus size={14} /> Add starter categories
              </button>
            </div>
          )}
          <ManageCategoryList
            usage={categoryUsage}
            onFilter={(name) => {
              setFilterCategory(name);
              setShowCategoriesModal(false);
            }}
          />
        </LocalModal>
      )}

      {billPayment && (
        <MarkAsBillPaymentModal
          rows={billPayment.rows}
          onClose={() => setBillPayment(null)}
          onDone={() => {
            billPayment.clear();
            setBillPayment(null);
          }}
        />
      )}

      {/* Bulk edit: category, merchant, client/project or taxes */}
      {bulkEdit && (
        <BulkEditExpensesModal
          mode={bulkEdit.mode}
          rows={bulkEdit.rows}
          categories={categoryOptions}
          projects={projectsQuery.data ?? []}
          taxes={taxOptions}
          onClose={() => setBulkEdit(null)}
          onDone={() => {
            bulkEdit.clear();
            setBulkEdit(null);
          }}
        />
      )}

      {/* Import CSV Modal */}
      {showImportModal && (
        <ImportExpensesCsvModal
          onClose={() => setShowImportModal(false)}
          onImported={async (count) => {
            await qc.invalidateQueries({ queryKey: ["expenses"] });
            toast(`Imported ${count} expense(s) from CSV`, "success");
            setShowImportModal(false);
          }}
        />
      )}

      {/* Review an emailed receipt (a draft, not yet in the books) */}
      {reviewDraft && (
        <UploadReceiptToExpenseModal
          key={reviewDraft.sourceId}
          categoryOptions={categoryOptions}
          draft={reviewDraft}
          onClose={() => setReviewDraft(null)}
          onCreated={() => setReviewDraft(null)}
        />
      )}

      {/* Upload Receipt Modal */}
      {showUploadReceiptModal && (
        <UploadReceiptToExpenseModal
          categoryOptions={categoryOptions}
          onClose={() => {
            setShowUploadReceiptModal(false);
            clearReceiptParam();
          }}
          onCreated={async () => {
            clearReceiptParam();
            await qc.invalidateQueries({ queryKey: ["expenses"] });
            await qc.invalidateQueries({ queryKey: ["files"] });
            setShowUploadReceiptModal(false);
          }}
        />
      )}
    </>
  );
}

// ─── Live Expense & Receipt Attachment Viewer Drawer ─────────────────────────

function ExpenseDetailReceiptDrawer({
  sourceId,
  fallbackRow,
  categoryOptions,
  projects,
  onClose,
}: {
  sourceId: string;
  fallbackRow?: ExpenseRow;
  categoryOptions: Array<{ id: string; name: string }>;
  projects: GenericRow[];
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const detailQuery = useExpenseDetail(sourceId);
  const updateExpense = useUpdateExpenseItem();
  const deleteExpense = useDeleteExpenseItem();

  const detail = detailQuery.data;
  const exp = (detail?.expense ?? fallbackRow ?? {}) as ExpenseRow & Record<string, unknown>;
  const attachments = (detail?.attachments ?? []) as Array<Record<string, unknown>>;
  const taxes = (detail?.taxes ?? []) as Array<Record<string, unknown>>;

  const [vendor, setVendor] = useState(String(exp.vendor ?? ""));
  const [date, setDate] = useState(String(exp.date ?? ""));
  const [amount, setAmount] = useState(String(exp.amount ?? ""));
  const [currency, setCurrency] = useState(expCurrency(exp));
  const [notes, setNotes] = useState(String(exp.notes ?? ""));
  const [categorySourceId, setCategorySourceId] = useState(String(exp.category_source_id ?? ""));
  // One "Uncategorized Expenses" choice (#430): an expense in an Uncategorized category keeps it.
  const pickerCategories = useMemo(
    () =>
      foldUncategorized(
        categoryOptions,
        (c) => c.name,
        (c) => c.id,
        String(exp.category_source_id ?? ""),
      ),
    [categoryOptions, exp.category_source_id],
  );
  const [clientSourceId, setClientSourceId] = useState(String(exp.client_source_id ?? ""));
  const [projectSourceId, setProjectSourceId] = useState(String(exp.project_source_id ?? ""));
  const fieldId = useId();
  const idFor = (name: string) => `${fieldId}-${name}`;
  const projectChoices = useMemo(
    () => expenseProjectsForClient(projects, clientSourceId, projectSourceId),
    [projects, clientSourceId, projectSourceId],
  );
  const [zoom, setZoom] = useState(1);
  const [uploadedPreviewUrl, setUploadedPreviewUrl] = useState<string | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedFileMime, setUploadedFileMime] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (detail?.expense) {
      const e = detail.expense;
      setVendor(String(e.vendor ?? ""));
      setDate(String(e.date ?? ""));
      setAmount(String(e.amount ?? ""));
      setCurrency(expCurrency(e));
      setNotes(String(e.notes ?? ""));
      setCategorySourceId(String(e.category_source_id ?? ""));
      setClientSourceId(String(e.client_source_id ?? ""));
      setProjectSourceId(String(e.project_source_id ?? ""));
    }
  }, [detail]);

  const primaryAttachment = attachments[0];
  const fileSourceId = useMemo(() => {
    if (primaryAttachment) {
      if (primaryAttachment.file_source_id) return String(primaryAttachment.file_source_id);
      if (primaryAttachment.source_id)
        return `expense-attachment:${String(primaryAttachment.source_id)}`;
    }
    return expFileSourceId(exp);
  }, [primaryAttachment, exp]);

  const mediaType = String(
    uploadedFileMime ??
      primaryAttachment?.file_media_type ??
      primaryAttachment?.media_type ??
      exp.media_type ??
      "",
  ).toLowerCase();

  const originalFilename = String(
    uploadedFileName ??
      primaryAttachment?.original_filename ??
      exp.original_filename ??
      (fileSourceId ? `receipt-${sourceId}` : ""),
  );

  const previewUrl =
    uploadedPreviewUrl ??
    (fileSourceId ? tabUrl(`/api/files/${encodeURIComponent(fileSourceId)}/content`) : null);

  const isPdf = mediaType.includes("pdf") || originalFilename.toLowerCase().endsWith(".pdf");

  // The drawer edits the total paid. When it changes, the taxes are backed out of the new total
  // (the same math as the full form), so 217.00 at 8.5% stores tax 17.00, not the old 8.50.
  const taxLines = useMemo(
    () =>
      taxes
        .slice()
        .sort((a, b) => Number(a.slot ?? 0) - Number(b.slot ?? 0))
        .slice(0, 2)
        .map((t) => ({
          name: String(t.tax_name ?? "Tax"),
          percent: t.tax_percent == null || t.tax_percent === "" ? null : String(t.tax_percent),
          amount: String(t.tax_amount ?? "0"),
          currency: String(t.currency_code ?? currency),
        })),
    [taxes, currency],
  );
  // Compound taxes (Settings → Taxes) are charged on the subtotal plus the primary tax.
  const taxSettings = useResourceList<GenericRow & { name?: string | null; compound?: unknown }>(
    "taxes",
  );
  const isCompound = useMemo(
    () =>
      compoundTaxLookup(
        (taxSettings.data ?? []).map((t) => {
          const raw = (t.rawJson ?? {}) as Record<string, unknown>;
          return {
            name: String(t.name ?? raw.name ?? t.title ?? ""),
            compound: Boolean(t.compound ?? raw.compound),
          };
        }),
      ),
    [taxSettings.data],
  );
  const typedTotal = parseAmount(amount);
  const totalChanged =
    typedTotal !== null && toMinor(typedTotal, 3) !== toMinor(Number(exp.amount ?? 0), 3);
  const split =
    totalChanged && taxLines.length > 0
      ? splitExpenseTotal(typedTotal, taxLines, isCompound, currency)
      : null;
  const shownTaxes = split ? split.taxes : taxLines;

  async function handleSave() {
    const total = parseAmount(amount);
    // A $0 grand total records a full refund (FreshBooks: How do I manage my expenses?).
    if (total === null || total < 0) {
      toast("Enter the total amount (0 for a full refund)", "error");
      return;
    }
    const taxPatch: Record<string, unknown> = {};
    if (split) {
      if (Number(split.subtotal) < 0) {
        toast("The total can't be less than the expense's tax", "error");
        return;
      }
      taxPatch.taxInclusive = true;
      split.taxes.forEach((t, i) => {
        taxPatch[`taxName${i + 1}`] = t.name;
        taxPatch[`taxPercent${i + 1}`] = t.percent;
        taxPatch[`taxAmount${i + 1}`] = t.amount;
      });
    }
    try {
      await updateExpense.mutateAsync({
        sourceId,
        patch: {
          vendor,
          date,
          amount: storedMoney(total, currency),
          currencyCode: currency,
          notes,
          categorySourceId: categorySourceId || null,
          clientSourceId: clientSourceId || null,
          projectSourceId: projectSourceId || null,
          ...taxPatch,
        },
      });
      toast("Expense updated", "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function handleRemoveReceipt() {
    if (
      !window.confirm(
        "Remove the receipt from this expense? The file stays in the document inbox under All files.",
      )
    )
      return;
    try {
      await updateExpense.mutateAsync({ sourceId, patch: { receiptFileSourceId: null } });
      setUploadedPreviewUrl(null);
      setUploadedFileName(null);
      setUploadedFileMime(null);
      await qc.invalidateQueries({ queryKey: ["files"] });
      toast("Receipt removed", "success");
    } catch (err) {
      toast(`Could not remove the receipt: ${(err as Error).message}`, "error");
    }
  }

  async function handleReplaceReceipt(file: File) {
    try {
      const uploaded = await uploadFile(file, {
        entityType: "expense",
        entitySourceId: sourceId,
        relation: "receipt",
      });
      // Preview the stored copy from the server, never an unsaved local blob.
      if (uploaded.sourceId) {
        setUploadedPreviewUrl(
          tabUrl(`/api/files/${encodeURIComponent(uploaded.sourceId)}/content`),
        );
        setUploadedFileName(file.name);
        setUploadedFileMime(file.type);
      }
      await qc.invalidateQueries({ queryKey: ["expense-detail", sourceId] });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast(`Attached ${file.name}`, "success");
    } catch (err) {
      toast(`Could not upload ${file.name}: ${(err as Error).message}`, "error");
    }
  }

  return (
    <ModalBackdrop
      className="modal-backdrop"
      onClose={onClose}
      style={{
        display: "flex",
        justifyContent: "flex-end",
        alignItems: "stretch",
        padding: 0,
      }}
    >
      <DialogBox
        className=""
        onClose={onClose}
        style={{
          width: "min(1140px, 95vw)",
          height: "100vh",
          background: "var(--surface)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "-12px 0 36px rgba(15, 23, 42, 0.22)",
        }}
      >
        {/* Top Drawer Bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "16px 24px",
            borderBottom: "1px solid var(--border)",
            background: "var(--surface-subtle)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <CategoryIcon
              category={String(
                detail?.category?.title ?? exp.category_name ?? "Uncategorized Expenses",
              )}
            />
            <div>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--text)" }}>
                {vendor || "Expense Details"}
              </h2>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                Expense #{sourceId} · {expSourceLabel(exp)}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                const isHidden = Number(exp.visibility_state ?? 0) !== 0;
                try {
                  await updateExpense.mutateAsync({
                    sourceId,
                    patch: { visibilityState: isHidden ? 0 : 2 },
                  });
                  toast(
                    isHidden
                      ? "Expense restored"
                      : "Expense archived. Find it under View Archived Expenses.",
                    "success",
                  );
                  onClose();
                } catch (err) {
                  toast(
                    `Could not ${isHidden ? "restore" : "archive"} expense: ${(err as Error).message}`,
                    "error",
                  );
                }
              }}
            >
              <Archive size={14} />{" "}
              {Number(exp.visibility_state ?? 0) !== 0 ? "Restore" : "Archive"}
            </button>
            {Number(exp.visibility_state ?? 0) !== 1 && (
              <button
                type="button"
                className="btn danger"
                onClick={async () => {
                  if (
                    !window.confirm(
                      "Delete this expense? It leaves your lists and reports. You can restore it from the deleted expenses list.",
                    )
                  )
                    return;
                  try {
                    await deleteExpense.mutateAsync(sourceId);
                    toast("Expense deleted", "success");
                    onClose();
                  } catch (err) {
                    toast(`Could not delete expense: ${(err as Error).message}`, "error");
                  }
                }}
              >
                <Trash2 size={14} /> Delete
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={updateExpense.isPending}
              onClick={handleSave}
            >
              <Check size={15} /> {updateExpense.isPending ? "Saving…" : "Save Changes"}
            </button>
            <button type="button" className="btn ghost" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Split Body: Left = Editable Expense Fields, Right = Live Receipt Binary Viewer */}
        <div
          style={{
            flex: 1,
            display: "grid",
            gridTemplateColumns: "440px 1fr",
            overflow: "hidden",
          }}
        >
          {/* Left Pane: Editable Expense Metadata */}
          <div
            style={{
              padding: 24,
              overflowY: "auto",
              borderRight: "1px solid var(--border)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div className="field">
              <label htmlFor={idFor("vendor")}>Merchant / Vendor</label>
              <input
                id={idFor("vendor")}
                className="input"
                value={vendor}
                onChange={(e) => setVendor(e.target.value)}
              />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field">
                <label htmlFor={idFor("date")}>Date</label>
                <DatePicker id={idFor("date")} value={date} onChange={(v) => setDate(v)} />
              </div>

              <div className="field">
                <label htmlFor={idFor("category")}>Category</label>
                <select
                  id={idFor("category")}
                  className="select"
                  value={categorySourceId}
                  onChange={(e) => setCategorySourceId(e.target.value)}
                >
                  <option value={pickerCategories.uncategorizedValue}>{UNCATEGORIZED_LABEL}</option>
                  {pickerCategories.items.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1.3fr 0.7fr", gap: 12 }}>
              <div className="field">
                <label htmlFor={idFor("amount")}>Total Amount</label>
                <DecimalInput
                  currency={currency}
                  id={idFor("amount")}
                  className="input"
                  value={amount}
                  onValueChange={(_, text) => setAmount(text)}
                />
              </div>
              <div className="field">
                <label htmlFor={idFor("currency")}>Currency</label>
                <select
                  id={idFor("currency")}
                  className="select"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                >
                  {currencyOptions(currency, defaultCurrency()).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Tax Breakdown Card */}
            <div
              style={{
                background: "var(--surface-subtle)",
                border: "1px solid var(--border)",
                borderRadius: 6,
                padding: 12,
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 700,
                  color: "var(--text-muted)",
                  marginBottom: 6,
                }}
              >
                TAX BREAKDOWN
              </div>
              {shownTaxes.length > 0 ? (
                shownTaxes.map((t, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: 13,
                      padding: "3px 0",
                    }}
                  >
                    <span>
                      {t.name}
                      {t.percent !== null ? ` (${t.percent}%)` : ""}
                    </span>
                    <strong>
                      {money(Number(t.amount), t.currency)} {t.currency}
                    </strong>
                  </div>
                ))
              ) : expTaxAmount(exp) > 0 ? (
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                  <span>Tax</span>
                  <strong>
                    {money(expTaxAmount(exp), currency)} {currency}
                  </strong>
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "var(--text-faint)" }}>
                  No tax recorded on this expense
                </div>
              )}
            </div>

            <div className="field">
              <label htmlFor={idFor("notes")}>Description / Notes</label>
              <textarea
                id={idFor("notes")}
                className="textarea"
                rows={4}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Itemized notes or receipt memo..."
              />
            </div>

            <div className="field">
              <label htmlFor={idFor("client")}>Assigned Client</label>
              <ClientPicker
                id={idFor("client")}
                value={clientSourceId}
                options={[{ value: "", label: "Not assigned to a client" }]}
                onChange={(next) => {
                  setClientSourceId(next);
                  setProjectSourceId((pid) => projectAfterClientChange(projects, pid, next));
                }}
              />
            </div>

            <div className="field">
              <label htmlFor={idFor("project")}>Assigned Project</label>
              <select
                id={idFor("project")}
                className="select"
                value={projectSourceId}
                onChange={(e) => {
                  const next = e.target.value;
                  setProjectSourceId(next);
                  setClientSourceId((cid) => clientForProject(projects, next, cid));
                }}
              >
                <option value="">No project</option>
                {projectChoices.map((p) => (
                  <option key={String(p.sourceId)} value={String(p.sourceId)}>
                    {String(p.title ?? p.sourceId)}
                  </option>
                ))}
              </select>
            </div>

            <RecordChangeHistory resource="expenses" sourceId={sourceId} version={detail ?? null} />

            {primaryAttachment && (
              <div
                style={{
                  marginTop: "auto",
                  padding: 12,
                  background: "var(--green-soft)",
                  border: "1px solid var(--green-border)",
                  borderRadius: 6,
                  fontSize: 12,
                  color: "var(--green)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
                  <ShieldCheck size={15} /> Verified Local Receipt Binary
                </div>
                <div style={{ marginTop: 4, wordBreak: "break-all" }}>
                  File: <strong>{originalFilename}</strong> (
                  {formatBytes(Number(primaryAttachment.byte_length ?? 0))})
                </div>
                {primaryAttachment.sha256 ? (
                  <div
                    style={{
                      marginTop: 2,
                      fontFamily: "monospace",
                      fontSize: 11,
                      opacity: 0.85,
                    }}
                  >
                    SHA-256: {String(primaryAttachment.sha256).slice(0, 24)}…
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* Right Pane: Live Receipt Attachment Binary Viewer */}
          <div
            style={{
              background: "#1e293b",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 16px",
                background: "#0f172a",
                color: "#f8fafc",
                fontSize: 13,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <Paperclip size={15} style={{ color: "#38bdf8" }} />
                <span
                  style={{
                    fontWeight: 600,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {previewUrl ? originalFilename || "Receipt Attachment" : "No Receipt Attached"}
                </span>
                {mediaType && (
                  <span
                    style={{
                      background: "#334155",
                      color: "#e2e8f0",
                      padding: "2px 8px",
                      borderRadius: 4,
                      fontSize: 11,
                      textTransform: "uppercase",
                    }}
                  >
                    {isPdf ? "PDF" : mediaType.replace("image/", "")}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {!isPdf && previewUrl && (
                  <>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
                      title="Zoom Out"
                    >
                      <ZoomOut size={14} />
                    </button>
                    <span style={{ fontSize: 12, minWidth: 44, textAlign: "center" }}>
                      {Math.round(zoom * 100)}%
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
                      title="Zoom In"
                    >
                      <ZoomIn size={14} />
                    </button>
                  </>
                )}

                <input
                  ref={fileInputRef}
                  type="file"
                  accept={RECEIPT_ACCEPT}
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleReplaceReceipt(f);
                  }}
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} /> {previewUrl ? "Replace Receipt" : "Upload Receipt"}
                </button>
                {previewUrl && (
                  <button type="button" className="btn sm" onClick={handleRemoveReceipt}>
                    <Trash2 size={13} /> Remove
                  </button>
                )}

                {previewUrl && (
                  <a
                    href={previewUrl}
                    download={originalFilename || `receipt-${sourceId}`}
                    className="btn sm primary"
                    style={{ textDecoration: "none" }}
                  >
                    <Download size={13} /> Download Original
                  </a>
                )}
              </div>
            </div>

            <div
              style={{
                flex: 1,
                overflow: "auto",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: isPdf ? 0 : 24,
              }}
            >
              {previewUrl ? (
                isPdf ? (
                  <SafePdfFrame
                    src={previewUrl}
                    title={originalFilename || "Receipt PDF"}
                    style={{
                      width: "100%",
                      height: "100%",
                      border: "none",
                      background: "var(--surface)",
                    }}
                  />
                ) : (
                  <div
                    style={{
                      transform: `scale(${zoom})`,
                      transformOrigin: "top center",
                      transition: "transform 0.15s ease",
                    }}
                  >
                    <img
                      src={previewUrl}
                      alt={originalFilename || "Receipt image"}
                      style={{
                        maxWidth: "100%",
                        maxHeight: "82vh",
                        borderRadius: 6,
                        boxShadow: "0 12px 32px rgba(0,0,0,0.45)",
                        background: "var(--surface)",
                      }}
                    />
                  </div>
                )
              ) : (
                <div
                  style={{
                    textAlign: "center",
                    color: "var(--text-faint)",
                    maxWidth: 340,
                    padding: 32,
                    border: "2px dashed #475569",
                    borderRadius: 12,
                  }}
                >
                  <Receipt size={42} style={{ marginBottom: 10, opacity: 0.6 }} />
                  <div style={{ fontSize: 15, fontWeight: 600, color: "#e2e8f0", marginBottom: 6 }}>
                    No Receipt Attached Yet
                  </div>
                  <div style={{ fontSize: 13, marginBottom: 16 }}>
                    Attach a receipt image (JPEG/PNG) or PDF invoice to keep your tax audit trail
                    complete.
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload size={14} /> Upload Receipt File
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

// ─── Duplicate Expense Reviewer Modal ────────────────────────────────────────

function DuplicateExpensesModal({
  groups,
  categoryMap,
  onKeepAll,
  onArchiveDuplicate,
  onClose,
  sensitivity,
  onSensitivityChange,
}: {
  groups: DuplicateGroup[];
  categoryMap: Map<string, string>;
  onKeepAll: (group: DuplicateGroup) => void;
  onArchiveDuplicate: (duplicateItem: ExpenseRow) => void;
  onClose: () => void;
  /** How alike expenses must be to be flagged (Settings, per business). */
  sensitivity: DuplicateSensitivity;
  onSensitivityChange: (s: DuplicateSensitivity) => void;
}) {
  return (
    <LocalModal
      title={`Review Potential Duplicate Expenses (${groups.length} group${groups.length === 1 ? "" : "s"})`}
      onClose={onClose}
      wide
      footer={
        <button className="btn primary" onClick={onClose}>
          Done Reviewing
        </button>
      }
    >
      <p style={{ margin: "0 0 10px", fontSize: 13.5, color: "var(--text-muted)" }}>
        These expenses look like the same spending: the same amount and currency close together from
        the same or a similar merchant, or the same receipt file. Archive the copies you don&apos;t
        need, or keep them all.
      </p>
      <label
        style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, margin: "0 0 14px" }}
      >
        <span style={{ fontWeight: 600 }}>Sensitivity</span>
        <select
          className="select"
          aria-label="Duplicate detection sensitivity"
          value={sensitivity}
          onChange={(e) => onSensitivityChange(e.target.value as DuplicateSensitivity)}
          style={{ maxWidth: 160 }}
        >
          {DUPLICATE_SENSITIVITIES.map((s) => (
            <option key={s} value={s}>
              {s === "off" ? "Off" : SENSITIVITY_RULES[s].label}
            </option>
          ))}
        </select>
        <span className="muted" style={{ fontSize: 12 }}>
          {sensitivity === "off"
            ? "Expenses aren't checked for duplicates."
            : SENSITIVITY_RULES[sensitivity].description}
        </span>
      </label>

      <div
        style={{
          maxHeight: 480,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {groups.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center", color: "var(--text-muted)" }}>
            All potential duplicates have been reviewed.
          </div>
        ) : (
          groups.map((group) => (
            <div
              key={group.signature}
              style={{
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 14,
                background: "var(--surface-subtle)",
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
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text)" }}>
                    {formatDate(group.date)} · {money(group.amount, group.currency)}{" "}
                    {group.currency} · {group.items.length} expenses
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    Why: {group.reasons.join(" · ")} ({group.score}% match)
                  </div>
                </div>
                <button type="button" className="btn sm" onClick={() => onKeepAll(group)}>
                  Keep All
                </button>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                {group.items.map((item, idx) => (
                  <div
                    key={expId(item)}
                    style={{
                      background: "var(--surface)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: 6,
                      padding: 10,
                      fontSize: 12.5,
                    }}
                  >
                    <div
                      style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}
                    >
                      <span>{item.vendor || "Unknown Merchant"}</span>
                      <span>{expHasReceipt(item) ? "📎 Has Receipt" : "No Receipt"}</span>
                    </div>
                    <div style={{ color: "var(--text-muted)", marginTop: 2 }}>
                      {expCategoryName(item, categoryMap)} · {expSourceLabel(item)}
                    </div>
                    {item.notes && (
                      <div style={{ color: "var(--text-secondary)", marginTop: 4, fontSize: 12 }}>
                        {item.notes}
                      </div>
                    )}
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn sm danger"
                        onClick={() => onArchiveDuplicate(item)}
                        title={idx === 0 ? "Archive this copy" : "Archive this duplicate"}
                      >
                        <Archive size={13} /> Archive
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </LocalModal>
  );
}

// ─── Import Expenses CSV Modal ───────────────────────────────────────────────

function ImportExpensesCsvModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (count: number) => void;
}) {
  const createExpense = useCreateResource("expenses");
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const [csvText, setCsvText] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  const categoryIdByName = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of categoriesQuery.data ?? []) {
      const raw = parseRaw(c);
      const name = String(c.title ?? raw.category ?? raw.name ?? "")
        .trim()
        .toLowerCase();
      if (name && c.sourceId) m.set(name, String(c.sourceId));
    }
    return m;
  }, [categoriesQuery.data]);
  const categoryNameById = useMemo(
    () =>
      new Map(
        (categoriesQuery.data ?? []).map((c) => {
          const raw = parseRaw(c);
          return [String(c.sourceId), String(c.title ?? raw.category ?? raw.name ?? "").trim()];
        }),
      ),
    [categoriesQuery.data],
  );
  const uncategorizedId = useMemo(() => {
    const canonical = canonicalUncategorized(
      (categoriesQuery.data ?? []).map((c) => ({
        sourceId: String(c.sourceId ?? ""),
        category: String(c.title ?? parseRaw(c).category ?? parseRaw(c).name ?? ""),
        visibilityState: (c as { visibilityState?: number | null }).visibilityState ?? 0,
      })),
    );
    return canonical?.sourceId || null;
  }, [categoriesQuery.data]);

  // Step 2: the rows to import, each with its duplicate check and whether it is ticked.
  const [preview, setPreview] = useState<{
    rows: Array<Record<string, unknown>>;
    checks: ImportRowCheck[] | null;
    include: boolean[];
    sensitivity: DuplicateSensitivity | null;
    checkFailed: boolean;
  } | null>(null);

  async function handlePreview() {
    // Columns are matched by header name, and quoted values may contain commas.
    let rows: Array<Record<string, string>>;
    try {
      rows = parseCsv(csvText).map((r) => {
        const lower: Record<string, string> = {};
        for (const [k, v] of Object.entries(r)) lower[k.trim().toLowerCase()] = v;
        return lower;
      });
    } catch (e) {
      setErrors([`Couldn't read the CSV: ${e instanceof Error ? e.message : String(e)}`]);
      return;
    }
    if (rows.length === 0) {
      setErrors(["Add a header row and at least one expense row."]);
      return;
    }
    // Validate everything before creating anything.
    const problems: string[] = [];
    const valid: Array<Record<string, unknown>> = [];
    rows.forEach((r, i) => {
      const line = i + 2;
      const vendor = (r.vendor ?? r.merchant ?? "").trim();
      const date = (r.date ?? "").trim() || today;
      const currency = (r.currency ?? "").trim().toUpperCase() || baseCurrency;
      // Rounded to what the currency holds before the "positive" check (#687): 0.01 JPY is ¥0.
      const parsedAmount = parseAmount(r.amount);
      const amount =
        parsedAmount === null
          ? null
          : Number(
              formatCurrencyMinor(
                roundMinorToCurrency(currencyMinor(parsedAmount, currency), currency),
                currency,
              ),
            );
      if (!vendor) problems.push(`Line ${line}: missing vendor`);
      if (amount === null || amount <= 0)
        problems.push(`Line ${line}: amount must be a positive number`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`Line ${line}: date must be YYYY-MM-DD`);
      else if (!isRealIsoDate(date)) problems.push(`Line ${line}: ${invalidDateMessage(date)}`);
      if (!/^[A-Z]{3}$/.test(currency))
        problems.push(`Line ${line}: currency must be a 3-letter code`);
      const catName = (r.category ?? "").trim();
      // Every Uncategorized spelling is the one Uncategorized Expenses category (#687), or none.
      const catId = !catName
        ? undefined
        : isUncategorizedName(catName)
          ? (uncategorizedId ?? "")
          : categoryIdByName.get(catName.toLowerCase());
      if (catName && catId === undefined)
        problems.push(`Line ${line}: unknown category "${catName}"`);
      valid.push({
        date,
        vendor,
        title: vendor,
        ...(catId
          ? {
              categorySourceId: catId,
              category_source_id: catId,
              category_name: categoryNameById.get(catId) ?? catName,
            }
          : {}),
        amount,
        currency_code: currency,
        currencyCode: currency,
        notes: (r.notes ?? r.description ?? "").trim(),
        from_bulk_import: 1,
      });
    });
    if (problems.length > 0) {
      setErrors(problems);
      return;
    }
    setErrors([]);
    setBusy(true);
    // The same duplicate check as every other way of adding an expense (#301, #338): against the
    // books and against the rows above in this file. A failed check never blocks the import.
    try {
      const { checks, sensitivity } = await checkImportRows(
        valid.map((b) => ({
          date: String(b.date),
          amount: Number(b.amount),
          amountMinor: toMinor(Number(b.amount), 3),
          currency: String(b.currencyCode),
          vendor: String(b.vendor),
        })),
      );
      setPreview({
        rows: valid,
        checks,
        include: checks.map((c) => !c.skipByDefault),
        sensitivity,
        checkFailed: false,
      });
    } catch {
      setPreview({
        rows: valid,
        checks: null,
        include: valid.map(() => true),
        sensitivity: null,
        checkFailed: true,
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleImport() {
    if (!preview) return;
    const chosen = preview.rows.filter((_, i) => preview.include[i]);
    if (chosen.length === 0) {
      setErrors(["Tick at least one row to import."]);
      return;
    }
    setErrors([]);
    setBusy(true);
    let count = 0;
    try {
      for (const body of chosen) {
        await createExpense.mutateAsync(body);
        count++;
      }
      onImported(count);
    } catch (err) {
      setErrors([
        `Stopped after importing ${count} of ${chosen.length} rows: ${(err as Error).message}`,
      ]);
      if (count > 0) onImported(count);
    } finally {
      setBusy(false);
    }
  }

  const flagged = preview?.checks?.filter((c) => c.score > 0).length ?? 0;
  const chosenCount = preview?.include.filter(Boolean).length ?? 0;
  const setIncluded = (pick: (check: ImportRowCheck | null, i: number) => boolean) =>
    setPreview((p) =>
      p ? { ...p, include: p.rows.map((_, i) => pick(p.checks?.[i] ?? null, i)) } : p,
    );

  const errorList = errors.length > 0 && (
    <ul
      style={{
        color: "var(--danger)",
        fontSize: 12.5,
        margin: "8px 0 0",
        paddingLeft: 18,
      }}
    >
      {errors.slice(0, 20).map((er) => (
        <li key={er}>{er}</li>
      ))}
      {errors.length > 20 && <li>…and {errors.length - 20} more</li>}
    </ul>
  );

  if (preview) {
    return (
      <LocalModal
        title="Import Expenses from CSV"
        onClose={onClose}
        wide
        footer={
          <>
            <button className="btn" disabled={busy} onClick={() => setPreview(null)}>
              Back
            </button>
            <button
              className="btn primary"
              disabled={busy || chosenCount === 0}
              onClick={handleImport}
            >
              {busy
                ? "Importing..."
                : `Import ${chosenCount} Expense${chosenCount === 1 ? "" : "s"}`}
            </button>
          </>
        }
      >
        <div style={{ fontSize: 13, marginBottom: 10 }} role="status">
          {preview.checkFailed ? (
            <span style={{ color: "var(--danger)" }}>
              Couldn&apos;t check these rows for duplicates. Look them over before importing.
            </span>
          ) : preview.sensitivity === "off" ? (
            <span className="muted">
              Duplicate detection is off (Settings → Expenses), so rows aren&apos;t checked.
            </span>
          ) : flagged === 0 ? (
            <span>
              {preview.rows.length} row{preview.rows.length === 1 ? "" : "s"}. None look like
              expenses you already have.
            </span>
          ) : (
            <span>
              {preview.rows.length} rows. <strong>{flagged}</strong> look like duplicates; the ones
              that almost certainly are start unticked, so they&apos;re skipped. Tick a row to
              import it anyway.
            </span>
          )}
        </div>
        {flagged > 0 && (
          <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => setIncluded((c) => !(c && c.score > 0))}
            >
              Skip all likely duplicates
            </button>
            <button type="button" className="btn sm" onClick={() => setIncluded(() => true)}>
              Import all rows
            </button>
          </div>
        )}
        <div style={{ maxHeight: 420, overflow: "auto" }}>
          <table className="table" style={{ width: "100%", fontSize: 12.5 }}>
            <thead>
              <tr>
                <th style={{ width: 60 }}>Import</th>
                <th>Line</th>
                <th>Date</th>
                <th>Vendor</th>
                <th style={{ textAlign: "right" }}>Amount</th>
                <th>Possible duplicate</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row, i) => {
                const check = preview.checks?.[i] ?? null;
                const hit = check?.book[0];
                const useFile = check?.inFile && (!hit || check.inFile.score > (hit.score ?? 0));
                return (
                  <tr
                    key={i}
                    style={check?.score ? { background: "var(--warning-bg)" } : undefined}
                  >
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Import line ${i + 2}`}
                        checked={preview.include[i]}
                        onChange={(e) => {
                          const on = e.target.checked;
                          setPreview((p) =>
                            p ? { ...p, include: p.include.map((v, j) => (j === i ? on : v)) } : p,
                          );
                        }}
                      />
                    </td>
                    <td>{i + 2}</td>
                    <td>{formatDate(String(row.date))}</td>
                    <td>{String(row.vendor)}</td>
                    <td style={{ textAlign: "right" }}>
                      {money(Number(row.amount), String(row.currencyCode))}
                    </td>
                    <td>
                      {!check || check.score === 0 ? (
                        <span className="muted">—</span>
                      ) : useFile && check.inFile ? (
                        <>
                          <strong>Same as line {check.inFile.index + 2} in this file</strong>
                          <div className="muted">
                            {duplicateReasonsText(check.inFile.reasons)} ({check.inFile.score}%
                            match)
                          </div>
                        </>
                      ) : hit ? (
                        <>
                          <strong>{duplicateHitHeadline(hit)}</strong>
                          <div className="muted">
                            {hit.kind === "draft" ? "A receipt waiting for review · " : ""}
                            {duplicateReasonsText(hit.reasons)} ({hit.score}% match)
                          </div>
                        </>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {errorList}
      </LocalModal>
    );
  }

  return (
    <LocalModal
      title="Import Expenses from CSV"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !csvText.trim()}
            onClick={handlePreview}
          >
            {busy ? "Checking..." : "Preview Import"}
          </button>
        </>
      }
    >
      <div className="field">
        <label>
          Upload CSV File or Paste Rows (columns: date, vendor, category, amount, currency, notes)
        </label>
        <FileButton
          accept=".csv,text/csv"
          text="Choose CSV file"
          onFile={async (f) => {
            if (!f) return;
            try {
              setCsvText(await readFileText(f));
            } catch (err) {
              setErrors([
                `Couldn't read "${f.name}": ${err instanceof Error ? err.message : String(err)}`,
              ]);
            }
          }}
        />
        <textarea
          className="textarea"
          rows={7}
          value={csvText}
          placeholder={
            "date,vendor,category,amount,currency,notes\nYYYY-MM-DD,Acme Inc.,Office Expenses,25.00," +
            baseCurrency +
            ",Monthly plan"
          }
          onChange={(e) => setCsvText(e.target.value)}
          style={{ fontFamily: "monospace", fontSize: 12.5, marginTop: 10 }}
        />
        <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>
          Before anything is imported, each row is checked against your expenses and the rows above
          it, and likely duplicates are marked.
        </p>
        {errorList}
      </div>
    </LocalModal>
  );
}

// ─── Manage Categories: rename, hide/show, delete ────────────────────────────

/**
 * Every category with Rename, Hide and Delete. A hidden category isn't offered for new expenses
 * but keeps its expenses; a category can only be deleted once no expense uses it.
 */
function ManageCategoryList({
  usage,
  onFilter,
}: {
  usage: Map<string, number>;
  onFilter: (name: string) => void;
}) {
  const toast = useToast();
  const all = useResourceList<
    GenericRow & {
      category?: string | null;
      visibilityState?: number | null;
      accountSourceId?: string | null;
      isCogs?: boolean | null;
    }
  >("expenseCategories", undefined, {
    list: { includeArchived: true },
  });
  // Expense accounts a category can post to (empty without access to the Chart of Accounts).
  const accountOptions = useAccountMappingOptions("expense", "Expenses");
  // A Cost of Goods Sold category posts to the COGS account unless it is mapped elsewhere.
  const cogsAccountOptions = useAccountMappingOptions("expense", "Cost of goods sold");
  const update = useUpdateResource("expenseCategories");
  const remove = useDeleteResource("expenseCategories");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const rows = useMemo(
    () =>
      (all.data ?? [])
        .map((c) => ({
          id: c.sourceId,
          name: String(c.category ?? c.title ?? ""),
          hidden: Number(c.visibilityState ?? 0) === 2,
          accountSourceId: String(c.accountSourceId ?? ""),
          isCogs: Boolean(c.isCogs),
        }))
        .filter((c) => c.name)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [all.data],
  );
  const shown = rows.filter((c) => !c.hidden);
  const hidden = rows.filter((c) => c.hidden);

  async function save(id: string, body: Record<string, unknown>, done: string) {
    try {
      await update.mutateAsync({ sourceId: id, body });
      toast(done, "success");
      return true;
    } catch (err) {
      toast((err as Error).message, "error");
      return false;
    }
  }

  const row = (cat: {
    id: string;
    name: string;
    hidden: boolean;
    accountSourceId: string;
    isCogs: boolean;
  }) => {
    const count = usage.get(cat.id) ?? 0;
    const options = cat.isCogs ? cogsAccountOptions : accountOptions;
    const isEditing = editing?.id === cat.id;
    return (
      <div key={cat.id} className="category-manage-row">
        {isEditing ? (
          <form
            style={{ display: "flex", gap: 6, flex: 1 }}
            onSubmit={async (e) => {
              e.preventDefault();
              const name = editing.name.trim();
              if (!name) return toast("Enter a category name", "error");
              if (await save(cat.id, { category: name }, `Renamed to "${name}"`)) setEditing(null);
            }}
          >
            <input
              className="input"
              aria-label={`New name for ${cat.name}`}
              value={editing.name}
              autoFocus
              onChange={(e) => setEditing({ id: cat.id, name: e.target.value })}
            />
            <button type="submit" className="btn sm primary" disabled={update.isPending}>
              Save
            </button>
            <button type="button" className="btn sm ghost" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </form>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
              <CategoryIcon category={cat.name} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--text)" }}>
                  {cat.name}
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {count === 0 ? "No expenses" : `${count} expense${count === 1 ? "" : "s"}`}
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 2, flexShrink: 0, alignItems: "center" }}>
              {accountOptions.length > 0 && (
                <select
                  className="select"
                  style={{ width: 200, height: 30, fontSize: 12.5 }}
                  aria-label={`Account for ${cat.name}`}
                  title="The expense account this category posts to"
                  value={cat.accountSourceId}
                  onChange={(e) => {
                    const option = options.find((o) => o.value === e.target.value);
                    void save(
                      cat.id,
                      { accountSourceId: e.target.value || null },
                      `"${cat.name}" posts to ${option?.label ?? "the default account"}`,
                    );
                  }}
                >
                  {options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              )}
              {!cat.hidden && count > 0 && (
                <button type="button" className="btn sm ghost" onClick={() => onFilter(cat.name)}>
                  Filter
                </button>
              )}
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setEditing({ id: cat.id, name: cat.name })}
              >
                Rename
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() =>
                  save(
                    cat.id,
                    { visibilityState: cat.hidden ? 0 : 2 },
                    cat.hidden
                      ? `"${cat.name}" is shown again`
                      : `"${cat.name}" is hidden from new expenses`,
                  )
                }
              >
                {cat.hidden ? "Show" : "Hide"}
              </button>
              <button
                type="button"
                className="btn sm ghost"
                style={{ color: count > 0 ? undefined : "var(--red)" }}
                title={
                  count > 0 ? "Move its expenses to another category first, or hide it" : undefined
                }
                onClick={async () => {
                  if (count > 0) {
                    toast(
                      `${count} expense${count === 1 ? " uses" : "s use"} "${cat.name}". Move ${count === 1 ? "it" : "them"} to another category first, or hide the category instead.`,
                      "error",
                    );
                    return;
                  }
                  if (!window.confirm(`Delete the "${cat.name}" category?`)) return;
                  try {
                    await remove.mutateAsync(cat.id);
                    toast(`Deleted "${cat.name}"`, "success");
                  } catch (err) {
                    toast((err as Error).message, "error");
                  }
                }}
              >
                Delete
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div style={{ maxHeight: 420, overflowY: "auto" }}>
      <LockedSettingsNote style={{ marginBottom: 12 }} />
      <div className="category-manage-grid">{shown.map(row)}</div>
      {hidden.length > 0 && (
        <>
          <h4 style={{ margin: "16px 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
            Hidden categories ({hidden.length}): not offered for new expenses
          </h4>
          <div className="category-manage-grid">{hidden.map(row)}</div>
        </>
      )}
    </div>
  );
}

// ─── Upload Receipt -> Create Expense Modal ──────────────────────────────────

type ReceiptScanResponse =
  | {
      scanned: true;
      fields: {
        vendor: string | null;
        date: string | null;
        total: string | null;
        tax: string | null;
        taxName: string | null;
        currency: string | null;
      };
      category: { categorySourceId: string; categoryName: string } | null;
    }
  | { scanned: false; reason: string };

/** An emailed receipt waiting for review (GET /api/expenses/drafts). Not an expense yet. */
export type ExpenseDraft = {
  sourceId: string;
  staffName: string | null;
  fileSourceId: string | null;
  originalFilename: string | null;
  mediaType: string | null;
  fields: Record<string, unknown>;
  createdAt: string;
  /** Expenses (or other receipts waiting) it looks like (#301). */
  duplicates?: DuplicateHit[];
};

function useExpenseDrafts() {
  return useQuery({
    queryKey: ["expenses", "drafts"],
    queryFn: () => apiGet<{ data: ExpenseDraft[] }>("/api/expenses/drafts"),
    select: (res) => res.data ?? [],
  });
}

function draftText(draft: ExpenseDraft | undefined, key: string): string {
  const value = draft?.fields[key];
  return value === null || value === undefined ? "" : String(value);
}

/**
 * Emailed receipts waiting for review. They aren't expenses yet, so they're not in the list, the
 * reports or the books until someone reviews and saves them (or discards them).
 */
function ExpenseDraftsPanel({ onReview }: { onReview: (draft: ExpenseDraft) => void }) {
  const drafts = useExpenseDrafts();
  const rows = drafts.data ?? [];
  if (!rows.length) return null;
  return (
    <div className="card" style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
        <strong style={{ fontSize: 14 }}>Receipts to review ({rows.length})</strong>
      </div>
      <div className="muted" style={{ fontSize: 12.5, marginBottom: 10 }}>
        Emailed receipts aren't in your books until you review and save them.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {rows.map((d) => {
          const currency = draftText(d, "currencyCode") || defaultCurrency();
          return (
            <div
              key={d.sourceId}
              style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13.5 }}
            >
              <span style={REVIEW_BADGE_STYLE}>Review</span>
              <span style={{ fontWeight: 600 }}>{draftText(d, "vendor") || "Emailed receipt"}</span>
              <span className="muted">
                {draftText(d, "date") ? formatDate(draftText(d, "date")) : "No date"}
                {d.staffName ? ` · from ${d.staffName}` : ""}
              </span>
              {d.duplicates?.length ? (
                <span
                  style={DUPLICATE_BADGE_STYLE}
                  title={`${duplicateHitHeadline(d.duplicates[0])} ${duplicateReasonsText(d.duplicates[0].reasons)}`}
                >
                  Possible duplicate
                </span>
              ) : null}
              <span style={{ marginLeft: "auto" }}>
                {money(draftText(d, "amount") || "0", currency)} {currency}
              </span>
              <button type="button" className="btn sm" onClick={() => onReview(d)}>
                Review
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const DUPLICATE_BADGE_STYLE = {
  padding: "1px 6px",
  borderRadius: 4,
  fontSize: 11,
  fontWeight: 600,
  background: "var(--danger-bg)",
  color: "var(--danger-text)",
  border: "1px solid var(--danger-border)",
} as const;

const REVIEW_BADGE_STYLE = {
  padding: "1px 6px",
  borderRadius: 4,
  fontSize: 11,
  fontWeight: 600,
  background: "var(--warning-bg)",
  color: "var(--warning-text)",
  border: "1px solid var(--warning-border)",
} as const;

function UploadReceiptToExpenseModal({
  categoryOptions,
  onClose,
  onCreated,
  inboxItem,
  draft,
  onReviewPayment,
}: {
  categoryOptions: Array<{ id: string; name: string }>;
  onClose: () => void;
  onCreated: () => void;
  inboxItem?: InboxItem;
  onReviewPayment?: (details: PaymentDetails) => void;
  /** An emailed receipt to review: the form starts from what was read, and saving posts it. */
  draft?: ExpenseDraft;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const initialFile = inboxItem?.file;
  const createExpense = useCreateResource("expenses", { idempotent: Boolean(inboxItem) });
  const duplicates = useDuplicateExpenseCheck();
  const today = useToday();
  const [file, setFile] = useState<File | null>(null);
  const [vendor, setVendor] = useState(() =>
    draft
      ? draftText(draft, "vendor")
      : initialFile?.original_filename
        ? initialFile.original_filename.replace(/\.[^.]+$/, "").replaceAll(/[-_]/g, " ")
        : "",
  );
  const [category, setCategory] = useState(() => draftText(draft, "categorySourceId"));
  // One "Uncategorized Expenses" choice (#430): a draft already in an Uncategorized category keeps it.
  const pickerCategories = useMemo(
    () =>
      foldUncategorized(
        categoryOptions,
        (c) => c.name,
        (c) => c.id,
        draftText(draft, "categorySourceId"),
      ),
    [categoryOptions, draft],
  );
  const [date, setDate] = useState(() => draftText(draft, "date"));
  const [amount, setAmount] = useState(() => draftText(draft, "amount"));
  const [currency, setCurrency] = useState(
    () => draftText(draft, "currencyCode") || defaultCurrency(),
  );
  const [notes, setNotes] = useState(() => draftText(draft, "notes"));
  const [busy, setBusy] = useState(false);
  // Receipt scanning (Settings → AI): the picked file is uploaded right away and read, and the
  // fields below are filled in from it for review. Without it, everything is typed in as before.
  const scanStatus = useQuery({
    queryKey: ["receipt-scan-status"],
    queryFn: () =>
      apiGet<{ available: boolean; reason: string | null }>("/api/expenses/scan-receipt"),
    staleTime: 60_000,
  });
  const scanAvailable = scanStatus.data?.available === true;
  const [uploadedId, setUploadedId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [tax, setTax] = useState<{ name: string; amount: string } | null>(() =>
    draftText(draft, "taxAmount1")
      ? { name: draftText(draft, "taxName1") || "Tax", amount: draftText(draft, "taxAmount1") }
      : null,
  );
  const scannedFor = useRef<string | null>(null);

  async function scan(fileSourceId: string) {
    if (scannedFor.current === fileSourceId) return;
    scannedFor.current = fileSourceId;
    setScanning(true);
    setScanNote(null);
    try {
      const res = await apiSend<ReceiptScanResponse>("/api/expenses/scan-receipt", "POST", {
        fileSourceId,
      });
      if (!res.scanned) {
        setScanNote(res.reason);
        return;
      }
      const f = res.fields;
      if (f.vendor) setVendor(f.vendor);
      if (f.date) setDate(f.date);
      if (f.total) setAmount(f.total);
      if (f.currency) setCurrency(f.currency);
      if (res.category && categoryOptions.some((c) => c.id === res.category?.categorySourceId))
        setCategory(res.category.categorySourceId);
      setTax(f.tax ? { name: f.taxName || "Tax", amount: f.tax } : null);
      setScanNote(
        f.total
          ? "Filled in from the receipt. Check the details before creating the expense."
          : "The total couldn't be read from this receipt. Enter it below.",
      );
    } catch (err) {
      setScanNote(`The receipt couldn't be read: ${(err as Error).message}`);
    } finally {
      setScanning(false);
    }
  }

  // A document picked from Uploads is read as soon as scanning is known to be available.
  useEffect(() => {
    if (!draft && scanAvailable && initialFile?.source_id) void scan(initialFile.source_id);
  }, [scanAvailable, initialFile?.source_id, draft]);

  /** Saves the reviewed draft: the expense is created now, and the lock date is checked now. */
  async function saveDraft(d: ExpenseDraft, amountNum: number) {
    setBusy(true);
    try {
      await apiSend(`/api/expenses/drafts/${encodeURIComponent(d.sourceId)}`, "POST", {
        vendor: vendor.trim(),
        categorySourceId: category || null,
        date: date || today,
        amount: amountNum,
        currencyCode: currency,
        notes,
        taxName1: tax ? tax.name : null,
        taxAmount1: tax ? tax.amount : null,
        taxInclusive: true,
      });
      toast(`Saved expense for ${vendor}`, "success");
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      onCreated();
    } catch (err) {
      toast(`Could not save expense: ${(err as Error).message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function discardDraft(d: ExpenseDraft) {
    if (
      !window.confirm(
        "Discard this receipt? It won't become an expense. The document will stay in the inbox for manual review.",
      )
    )
      return;
    setBusy(true);
    try {
      await apiSend(`/api/expenses/drafts/${encodeURIComponent(d.sourceId)}`, "DELETE");
      toast("Receipt discarded", "success");
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      onCreated();
    } catch (err) {
      toast(`Could not discard the receipt: ${(err as Error).message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function pickFile(f: File | null) {
    setFile(f);
    setUploadedId(null);
    setTax(null);
    setScanNote(null);
    if (f && !vendor) setVendor(f.name.replace(/\.[^.]+$/, "").replaceAll(/[-_]/g, " "));
    if (!f || !scanAvailable) return;
    setScanning(true);
    try {
      const uploaded = await uploadFile(f, { entityType: "expense", relation: "receipt" });
      setUploadedId(uploaded.sourceId);
      await scan(uploaded.sourceId);
    } catch (err) {
      setScanNote(`The receipt couldn't be uploaded: ${(err as Error).message}`);
    } finally {
      setScanning(false);
    }
  }

  async function handleSave() {
    const amountNum = parseAmount(amount);
    if (!vendor.trim()) {
      toast("Enter a merchant name", "error");
      return;
    }
    if (amountNum === null || amountNum <= 0) {
      toast("Enter an amount greater than zero", "error");
      return;
    }
    const cat0 = categoryOptions.find((c) => c.id === category);
    // Warn before saving one that looks like an expense already in the books, or the same receipt
    // uploaded before (#301).
    const decision = await duplicates.check({
      vendor: vendor.trim(),
      date: date || today,
      amount: amountNum,
      currencyCode: currency,
      ...(cat0 ? { categorySourceId: cat0.id } : {}),
      ...(tax ? { taxName1: tax.name, taxAmount1: tax.amount } : {}),
      taxInclusive: true,
      ...(draft
        ? { draftSourceId: draft.sourceId }
        : uploadedId || initialFile?.source_id
          ? { receiptFileSourceId: uploadedId ?? initialFile?.source_id }
          : {}),
    });
    if (decision !== "save") return;
    if (draft) {
      await saveDraft(draft, amountNum);
      return;
    }
    if (!file && !initialFile?.source_id) {
      toast("Choose a receipt file", "error");
      return;
    }
    setBusy(true);
    try {
      const cat = categoryOptions.find((c) => c.id === category);
      // A document already in Uploads is linked as it is; only a newly picked file is uploaded.
      // A file already uploaded for scanning is linked too, not uploaded a second time.
      const existingFileId =
        uploadedId ?? (!file && initialFile?.source_id ? initialFile.source_id : null);
      let createdId = "";
      try {
        const res = (await createExpense.mutateAsync({
          vendor: vendor.trim(),
          title: vendor.trim(),
          ...(cat
            ? { categorySourceId: cat.id, category_source_id: cat.id, category_name: cat.name }
            : {}),
          date: date || today,
          amount: amountNum,
          currency_code: currency,
          currencyCode: currency,
          notes,
          ...(tax ? { taxName1: tax.name, taxAmount1: tax.amount, taxInclusive: true } : {}),
          ...(inboxItem?.file.inbox_origin
            ? { inboxDocument: documentRef(inboxItem) }
            : existingFileId
              ? { receiptFileSourceId: existingFileId }
              : {}),
        })) as { data?: { sourceId?: string; source_id?: string } };
        createdId = String(res?.data?.sourceId ?? res?.data?.source_id ?? "");
      } catch (err) {
        toast(`Could not create expense: ${(err as Error).message}`, "error");
        return;
      }

      // Attach the receipt to the new expense. The server sets has_receipt only when this succeeds.
      try {
        if (!createdId) throw new Error("the new expense ID was not returned");
        if (file && !uploadedId) {
          await uploadFile(file, {
            entityType: "expense",
            entitySourceId: createdId,
            relation: "receipt",
          });
        }
        toast(`Created expense with receipt for ${vendor}`, "success");
      } catch (err) {
        toast(
          `Expense created, but attaching the receipt failed: ${(err as Error).message}`,
          "error",
        );
      }
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await qc.invalidateQueries({ queryKey: ["files"] });
      onCreated();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <LocalModal
        title={draft ? "Review Emailed Receipt" : "Create Expense from Receipt"}
        onClose={onClose}
        footer={
          <>
            {draft ? (
              <button
                className="btn"
                style={{ marginRight: "auto" }}
                disabled={busy}
                onClick={() => void discardDraft(draft)}
              >
                Discard
              </button>
            ) : null}
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy || scanning} onClick={handleSave}>
              {busy ? "Saving…" : draft ? "Save Expense" : "Create Expense"}
            </button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {draft ? (
            <div className="notice" role="status">
              Read from an emailed receipt
              {draft.staffName ? ` sent by ${draft.staffName}` : ""}. It isn't in your books until
              you save it.{" "}
              {draft.fileSourceId && !inboxItem ? (
                <a
                  href={tabUrl(`/api/files/${encodeURIComponent(draft.fileSourceId)}/content`)}
                  target="_blank"
                  rel="noreferrer"
                >
                  View receipt
                </a>
              ) : null}
            </div>
          ) : null}
          {inboxItem && <OriginalDocument item={inboxItem} />}
          {onReviewPayment && (
            <OpenBillNotice
              details={{ vendor, amount, currency, date }}
              onReview={onReviewPayment}
            />
          )}
          {!initialFile && !draft && (
            <div className="field">
              <CameraCaptureButton
                onFile={(f) => void pickFile(f)}
                disabled={scanning}
                label={file ? "Retake photo" : "Take a photo"}
              />
              <label htmlFor="receipt-file-input" id="receipt-file-label">
                Receipt File (PDF, JPG, PNG)
              </label>
              <FileButton
                id="receipt-file-input"
                labelledBy="receipt-file-label"
                describedBy="receipt-file-hint"
                accept={RECEIPT_ACCEPT}
                showName={false}
                onFile={(f) => void pickFile(f ?? null)}
              />
              {file ? (
                <span className="field-hint" id="receipt-file-hint">
                  {file.name || "Photo"} ({Math.max(1, Math.round(file.size / 1024))} KB)
                </span>
              ) : null}
            </div>
          )}

          {scanning ? (
            <div className="notice" role="status">
              Reading the receipt…
            </div>
          ) : scanNote ? (
            <div className="notice" role="status">
              {scanNote}
            </div>
          ) : !scanAvailable && scanStatus.data?.reason ? (
            <div className="muted" style={{ fontSize: 12.5 }}>
              {scanStatus.data.reason}
            </div>
          ) : null}

          <div className="field">
            <label>Merchant *</label>
            <input
              className="input"
              value={vendor}
              onChange={(e) => setVendor(e.target.value)}
              placeholder="Merchant name"
            />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div className="field">
              <label>Category</label>
              <select
                className="select"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                <option value={pickerCategories.uncategorizedValue}>{UNCATEGORIZED_LABEL}</option>
                {pickerCategories.items.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Date</label>
              <DatePicker aria-label="Date" value={date || today} onChange={(v) => setDate(v)} />
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 100px", gap: 10 }}>
            <div className="field">
              <label>Amount *</label>
              <DecimalInput
                currency={currency}
                className="input"
                aria-label="Amount"
                placeholder="0.00"
                value={amount}
                onValueChange={(_, text) => setAmount(text)}
              />
            </div>
            <div className="field">
              <label>Currency</label>
              <select
                className="select"
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
              >
                {currencyOptions(currency, defaultCurrency()).map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {tax ? (
            <div className="muted" style={{ fontSize: 13, display: "flex", gap: 8 }}>
              <span>
                Includes {tax.name}: {money(tax.amount, currency)}
              </span>
              <button
                type="button"
                className="btn btn-link"
                style={{ padding: 0, fontSize: 13 }}
                onClick={() => setTax(null)}
              >
                Remove tax
              </button>
            </div>
          ) : null}

          <div className="field">
            <label>Notes</label>
            <input
              className="input"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional description..."
            />
          </div>
        </div>
      </LocalModal>
      {duplicates.dialog}
    </>
  );
}

// ─── 2. BILLS PAGE (/bills) ───────────────────────────────────

type BillListParams = { view: "active" | "archived" | "deleted"; status?: string };

/** What GET /api/bills/list answers (src/server/ops/domain-list-pages-documents.ts). */
type BillsPageData = {
  /** The page's bills, each with its payments. */
  rows: Array<GenericRow & { payments?: GenericRow[] }>;
  total: number;
  /** Open bills per currency, in cents (src/shared/bill-list.ts). */
  totals: { outstanding: Record<string, number>; overdue: Record<string, number> };
  /** Stored payments that pay no bill (#257), and the open bills to link them to. */
  review: { payments: GenericRow[]; bills: GenericRow[] };
};

const BILL_SORT_KEYS: Record<string, string> = {
  vendor: "vendor",
  dates: "date",
  amount: "amount",
};

function billsListUrl(
  params: BillListParams,
  table: ListServerQuery | null,
  opts: { all?: boolean } = {},
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
  if (table?.search) qs.set("q", table.search);
  const sort = table?.sortKey ? BILL_SORT_KEYS[table.sortKey] : undefined;
  if (sort) {
    qs.set("sort", sort);
    qs.set("dir", table?.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) qs.set("all", "1");
  else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `/api/bills/list?${qs.toString()}`;
}

export function BillsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const vendorsQuery = useResourceList<GenericRow>("billVendors");
  const qc = useQueryClient();
  const deleteBill = useDeleteResource("bills");
  // Roles without Delete Records (Manager, Accountant) get no Delete; the server refuses it too.
  const canDeleteBills = useCanRequest()("DELETE", "/api/resources/bills/x");
  const canEditBills = useCanRequest()("PUT", "/api/resources/bills/x");
  const updateBill = useUpdateResource("bills");
  /**
   * Archive (visibilityState 2) or restore (0) bills (#342). Restoring a deleted bill brings back
   * the payments deleted with it, so a paid bill comes back paid.
   */
  const setBillsVisibility = async (rows: GenericRow[], visibilityState: 0 | 2) => {
    const verb = visibilityState === 0 ? "Restored" : "Archived";
    const results = await Promise.allSettled(
      rows.map((b) => updateBill.mutateAsync({ sourceId: b.sourceId, body: { visibilityState } })),
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected.length)
      toast(
        `${verb} ${rows.length - rejected.length} bill(s); ${rejected.length} failed: ${(rejected[0].reason as Error)?.message ?? ""}`,
        "error",
      );
    else toast(`${verb} ${rows.length} bill(s)`, "success");
  };
  const createBillPayment = useCreateResource("billPayments");
  const vendorNameById = useMemo(
    () => new Map((vendorsQuery.data ?? []).map((v) => [v.sourceId, String(v.title ?? "")])),
    [vendorsQuery.data],
  );
  const billVendorName = (b: GenericRow) =>
    vendorNameById.get(String((b as unknown as BillCols).vendorSourceId ?? "")) ||
    String(parseRaw(b).vendor ?? "") ||
    "No vendor";
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  const [showNewBillModal, setShowNewBillModal] = useState(false);
  // The saved bill open in the Edit Bill form.
  const [editingBill, setEditingBill] = useState<GenericRow | null>(null);
  const [activeBill, setActiveBill] = useState<GenericRow | null>(null);
  const [statusFilter, setStatusFilter] = useState("");

  // Payment recording state
  const [payAmount, setPayAmount] = useState("");
  const [payDateInput, setPayDate] = useState("");
  const payDate = payDateInput || today;
  const [payMethod, setPayMethod] = useState("");

  // The list is filtered, sorted, paged and totalled on the server
  // (src/server/ops/domain-list-pages-documents.ts, src/shared/bill-list.ts): never every bill.
  const [tableQuery, setTableQuery] = useState<ListServerQuery | null>(null);
  const listParams: BillListParams = {
    view: tableQuery?.view ?? "active",
    status: statusFilter || undefined,
  };
  const billsPage = useQuery({
    // Under ["resources", "bills"], so every bill change refreshes it.
    queryKey: ["resources", "bills", "page", listParams, tableQuery],
    enabled: tableQuery !== null,
    queryFn: () =>
      apiGet<{ data: BillsPageData }>(billsListUrl(listParams, tableQuery)).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
  const pageData = billsPage.data;
  /** Every bill matching the list's filters, as the few fields it filters on. */
  const allMatching = () =>
    apiGet<{ data: { rows: GenericRow[] } }>(
      billsListUrl(listParams, tableQuery, { all: true }),
    ).then((r) => r.data.rows);

  // Totals are kept per currency; amounts in different currencies are never added together.
  const kpis = useMemo(
    () => ({
      outstanding: new Map(Object.entries(pageData?.totals.outstanding ?? {})),
      overdue: new Map(Object.entries(pageData?.totals.overdue ?? {})),
    }),
    [pageData?.totals],
  );
  // The open bill's payments come with its row.
  const activeBillPayments =
    (activeBill && pageData?.rows.find((b) => b.sourceId === activeBill.sourceId)?.payments) ??
    (activeBill as (GenericRow & { payments?: GenericRow[] }) | null)?.payments ??
    [];

  async function handleRecordBillPayment(bill: GenericRow) {
    if (!payMethod) {
      toast("Choose how the bill was paid", "error");
      return;
    }
    const outstandingMills = billOutstandingMills(bill);
    const pay = parseAmount(payAmount);
    if (pay === null || pay <= 0) {
      toast("Enter a payment amount greater than zero", "error");
      return;
    }
    // In the bill currency's decimals (KWD 2.225 stays 2.225, #460), compared in thousandths.
    const payText = storedMoney(pay, billCurrency(bill));
    const payMills = toMinor(payText, 3);
    if (payMills > outstandingMills) {
      toast(
        `The payment is more than the ${money(fromMinor(outstandingMills, 3), billCurrency(bill))} still owed`,
        "error",
      );
      return;
    }
    const cols = bill as unknown as BillCols;
    try {
      // The server links the payment to the bill and recomputes paid/outstanding/status from all its payments.
      await createBillPayment.mutateAsync({
        billSourceId: bill.sourceId,
        vendorSourceId: cols.vendorSourceId ?? null,
        amount: payText,
        currencyCode: billCurrency(bill),
        date: payDate,
        type: payMethod,
      });
    } catch (err) {
      toast(`Could not record payment: ${(err as Error).message}`, "error");
      return;
    }
    await qc.invalidateQueries({ queryKey: ["resources", "bills"] });
    toast(
      `Recorded ${money(fromMinor(payMills, 3), billCurrency(bill))} payment on bill`,
      "success",
    );
    setPayAmount("");
    setPayMethod("");
    setActiveBill(null);
  }

  const columns: ListColumn<GenericRow>[] = [
    {
      key: "vendor",
      header: "Vendor / Bill Number",
      width: "28%",
      // Sorted on the server (BILL_SORT_KEYS); the value only marks it sortable.
      sortable: true,
      sortValue: (b) => billVendorName(b).toLowerCase(),
      render: (b) => {
        const raw = parseRaw(b);
        return (
          <div>
            <div className="ui-cell-primary">{billVendorName(b)}</div>
            <div className="ui-cell-sub">
              {String(raw.bill_number ?? b.sourceNumber ?? b.sourceId)}
            </div>
          </div>
        );
      },
    },
    {
      key: "dates",
      header: "Issue Date / Due Date",
      width: "24%",
      sortable: true,
      sortValue: (b) => String(b.issueDate ?? ""),
      render: (b) => {
        const raw = parseRaw(b);
        return (
          <div>
            <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
              {formatDate(String(raw.issue_date ?? b.issueDate ?? b.updatedAt ?? ""))}
            </div>
            <div className="ui-cell-sub">
              Due {formatDate(String(raw.due_date ?? b.dueDate ?? raw.issue_date ?? ""))}
            </div>
          </div>
        );
      },
    },
    {
      key: "category",
      header: "Category / Notes",
      width: "26%",
      render: (b) => {
        const raw = parseRaw(b);
        const cat = billCategories(raw).join(", ");
        return (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {cat ? <CategoryIcon category={billCategories(raw)[0] ?? cat} /> : null}
            <div>
              <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
                {cat || "—"}
              </div>
              {raw.notes ? <div className="ui-cell-sub">{String(raw.notes)}</div> : null}
            </div>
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
      sortValue: (b) => Number(b.amount ?? 0),
      render: (b) => {
        const raw = parseRaw(b);
        const cur = billCurrency(b);
        return (
          <div style={{ textAlign: "right" }}>
            <div className="ui-cell-amount">
              {money(Number(b.amount ?? raw.amount ?? 0), cur)} {cur}
            </div>
            <div style={{ marginTop: 3 }}>
              <StatusBadge status={String(b.status ?? "unpaid")} />
            </div>
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Bills"
        actions={
          <>
            <Dropdown label="More Actions">
              <button type="button" onClick={() => navigate({ to: "/vendors" })}>
                Manage Vendors
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    const rows = await allMatching();
                    exportCsv("bills", rows);
                    toast("Exported bills to CSV", "success");
                  } catch (err) {
                    toast(`Could not export bills: ${(err as Error).message}`, "error");
                  }
                }}
              >
                Export Bills
              </button>
            </Dropdown>
            <Dropdown
              label={
                <>
                  <Plus size={15} /> New Bill
                </>
              }
            >
              <button type="button" onClick={() => setShowNewBillModal(true)}>
                Create Bill
              </button>
              <button type="button" onClick={() => setShowNewBillModal(true)}>
                Upload Bill
              </button>
            </Dropdown>
          </>
        }
      />

      {/* Top KPI Row ($0 overdue / $0 total outstanding + handwritten callout) */}
      <div
        className="card"
        style={{
          padding: "24px 32px",
          marginBottom: 18,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-around",
          position: "relative",
        }}
      >
        <div
          style={{
            position: "absolute",
            left: 36,
            top: 16,
            color: "var(--accent)",
            fontFamily: "cursive, sans-serif",
            fontSize: 14,
            transform: "rotate(-4deg)",
          }}
        >
          Manage your unpaid Bills here ⤵
        </div>

        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(kpis.overdue, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>overdue</div>
        </div>

        <div style={{ width: 1, height: 48, background: "var(--surface-muted)" }} />

        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(kpis.outstanding, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
            total outstanding
          </div>
        </div>
      </div>

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-bills-v2"
        headline="Organized Bills Make Running Your Business Easy"
        columns={[
          {
            title: "Tax Friendly Categories",
            description: "Create bills with multiple Categories and conquer tax time.",
            ctaLabel: "New Bill",
            onCtaClick: () => setShowNewBillModal(true),
            illustration: "expense-categories",
          },
          {
            title: "Vendors Made Easy",
            description: "Nurture your vendor relationships and keep them in the loop.",
            ctaLabel: "Manage Vendors",
            onCtaClick: () => navigate({ to: "/vendors" }),
            illustration: "client-magic",
          },
        ]}
      />

      {/* Stored payments that pay no bill (#257): link each to its bill or keep it as a credit. */}
      <BillPaymentsToReview
        payments={pageData?.review.payments ?? []}
        bills={pageData?.review.bills ?? []}
        vendorName={(id) => vendorNameById.get(String(id ?? "")) || "No vendor"}
        billLabel={(b) => {
          const raw = parseRaw(b);
          return `${billVendorName(b)} — ${String(raw.bill_number ?? b.title ?? b.sourceId)} (${money(fromMinor(billOutstandingMills(b), 3), billCurrency(b))} owed)`;
        }}
      />

      {/* Bills Table */}
      <DataTable<GenericRow>
        title="All Bills"
        onQuickAdd={() => setShowNewBillModal(true)}
        rows={pageData?.rows ?? []}
        columns={columns}
        defaultSortKey="dates"
        rowKey={(b) => b.sourceId}
        loading={billsPage.isLoading}
        loadError={billsPage.data ? undefined : billsPage.error}
        onRetry={() => void billsPage.refetch()}
        server={{
          total: pageData?.total ?? 0,
          onQueryChange: setTableQuery,
          selectAll: allMatching,
          filters: { status: listParams.status },
        }}
        onRowClick={(b) => {
          setActiveBill(b);
          // Default to what is still owed, not the bill total.
          const due = billOutstandingMills(b);
          setPayAmount(due > 0 ? storedMoney(fromMinor(due, 3), billCurrency(b)) : "");
        }}
        selectable
        searchPlaceholder="Search bills"
        advancedSearchContent={
          <div style={{ display: "flex", gap: 12, alignItems: "end" }}>
            <div className="field" style={{ width: 220 }}>
              <label htmlFor="expense-adv-bill-status">Bill Status</label>
              <select
                id="expense-adv-bill-status"
                className="select"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">All Statuses</option>
                <option value="unpaid">Unpaid</option>
                <option value="partial">Partial</option>
                <option value="paid">Paid</option>
              </select>
            </div>
            <button type="button" className="btn" onClick={() => setStatusFilter("")}>
              Reset
            </button>
          </div>
        }
        onEditRow={(b) => setEditingBill(b)}
        onArchiveRow={canEditBills ? (b) => void setBillsVisibility([b], 2) : undefined}
        onBulkArchive={canEditBills ? (rows) => void setBillsVisibility(rows, 2) : undefined}
        onRestoreRow={canEditBills ? (b) => void setBillsVisibility([b], 0) : undefined}
        onBulkRestore={canEditBills ? (rows) => void setBillsVisibility(rows, 0) : undefined}
        onDeleteRow={
          !canDeleteBills
            ? undefined
            : async (b) => {
                const label = String(parseRaw(b).bill_number ?? b.title ?? "this bill");
                if (
                  !window.confirm(
                    `Delete ${label} and its recorded payments? You can restore them from the deleted view.`,
                  )
                )
                  return;
                try {
                  await deleteBill.mutateAsync(b.sourceId);
                  toast("Bill deleted", "success");
                } catch (err) {
                  toast(`Could not delete bill: ${(err as Error).message}`, "error");
                }
              }
        }
        onBulkDelete={
          !canDeleteBills
            ? undefined
            : async (rows) => {
                if (
                  !window.confirm(
                    `Delete ${rows.length} bill(s) and their recorded payments? You can restore them from the deleted view.`,
                  )
                )
                  return;
                const results = await Promise.allSettled(
                  rows.map((b) => deleteBill.mutateAsync(b.sourceId)),
                );
                const failed = results.filter((r) => r.status === "rejected").length;
                if (failed)
                  toast(`Deleted ${rows.length - failed} bill(s); ${failed} failed`, "error");
                else toast(`Deleted ${rows.length} bill(s)`, "success");
              }
        }
        resourceLabel="Bills"
        showArchivedToggle
        emptyMessage="No bills found. Click '+ New Bill' to record a vendor bill."
      />

      {/* New Bill and Edit Bill: the same form as /bills/new */}
      {showNewBillModal && <BillEditorModal onClose={() => setShowNewBillModal(false)} />}
      {editingBill && <BillEditorModal bill={editingBill} onClose={() => setEditingBill(null)} />}

      {/* Bill Paper Preview & Record Payment Modal */}
      {activeBill && (
        <LocalModal
          title={`Bill ${String(parseRaw(activeBill).bill_number ?? activeBill.sourceId)}`}
          onClose={() => setActiveBill(null)}
          wide
          footer={
            <>
              <button
                className="btn"
                onClick={() => {
                  // The edit form takes the place of the bill's view.
                  setEditingBill(activeBill);
                  setActiveBill(null);
                }}
              >
                <Pencil size={14} /> Edit Bill
              </button>
              <button className="btn" onClick={() => setActiveBill(null)}>
                Close
              </button>
            </>
          }
        >
          <div className="bill-detail-grid">
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <BillSummary bill={activeBill} vendorName={billVendorName(activeBill)} />
              <BillDocuments billSourceId={activeBill.sourceId} />
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <h4 style={{ margin: 0, fontSize: 15 }}>Record a Bill Payment</h4>
              <div className="field">
                <label htmlFor="bill-payment-amount">Payment Amount</label>
                <DecimalInput
                  currency={billCurrency(activeBill)}
                  id="bill-payment-amount"
                  className="input"
                  value={payAmount}
                  onValueChange={(_, text) => setPayAmount(text)}
                />
              </div>
              <div className="field">
                <label htmlFor="bill-payment-date">Payment Date</label>
                <DatePicker
                  id="bill-payment-date"
                  value={payDate}
                  onChange={(v) => setPayDate(v)}
                />
              </div>
              <div className="field">
                <label htmlFor="bill-payment-method">Payment Method</label>
                <select
                  id="bill-payment-method"
                  className="select"
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value)}
                >
                  <option value="">Select a method…</option>
                  <option>Bank Transfer</option>
                  <option>Credit Card</option>
                  <option>Check</option>
                  <option>Cash</option>
                </select>
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => handleRecordBillPayment(activeBill)}
              >
                <Check size={14} /> Record Payment
              </button>

              {activeBillPayments.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: "var(--text-muted)",
                      marginBottom: 6,
                    }}
                  >
                    PAYMENT HISTORY
                  </div>
                  {activeBillPayments.map((p) => (
                    <div
                      key={p.sourceId}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 12.5,
                        padding: "4px 0",
                        borderBottom: "1px solid var(--border-subtle)",
                      }}
                    >
                      <span>
                        {formatDate(String(parseRaw(p).date ?? p.updatedAt ?? ""))}
                        {(p as { needsReview?: boolean }).needsReview
                          ? " · needs review: doesn't pay this bill"
                          : ""}
                      </span>
                      <strong>{money(p.amount ?? 0, billCurrency(activeBill))}</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </LocalModal>
      )}
    </>
  );
}

/** New Bill or Edit Bill in a dialog: the shared bill form (src/client/pages/bill-form.tsx). */
function BillEditorModal({
  bill,
  inboxItem,
  onClose,
  onSaved,
}: {
  bill?: GenericRow;
  inboxItem?: InboxItem;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const form = useBillForm({ bill, inboxItem, onSaved: onSaved ?? onClose });
  // Leaving the page with the bill half entered asks first (#539).
  const unsaved = useUnsavedChanges(form.values);
  return (
    <LocalModal
      title={bill ? `Edit Bill ${String(parseRaw(bill).bill_number ?? bill.sourceId)}` : "New Bill"}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={() => void unsaved.whileSaving(() => form.save())}
            disabled={form.saving}
          >
            {form.saving ? "Saving…" : "Save Bill"}
          </button>
        </>
      }
    >
      <UnsavedChangesGuard
        isDirty={unsaved.isDirty}
        message="Leave this page? This bill hasn't been saved."
      />
      <div {...unsaved.captureProps}>{form.fields}</div>
    </LocalModal>
  );
}

/** A vendor bill at a glance: who it's from, its dates and what is paid and still owed. */
function BillSummary({ bill, vendorName }: { bill: GenericRow; vendorName: string }) {
  const raw = parseRaw(bill);
  const cur = billCurrency(bill);
  const cols = bill as unknown as BillCols;
  const total = Number(bill.amount ?? 0);
  const paid = Number(cols.paidAmount ?? raw.amount_paid ?? 0);
  const owed = fromMinor(billOutstandingMills(bill), 3);
  const row = (label: string, value: string) => (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        gap: 12,
        padding: "6px 0",
        borderBottom: "1px solid var(--border-subtle)",
      }}
    >
      <span style={{ color: "var(--text-muted)" }}>{label}</span>
      <strong style={{ textAlign: "right" }}>{value}</strong>
    </div>
  );
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: 8,
        padding: 18,
        background: "var(--surface)",
        fontSize: 13.5,
      }}
    >
      <div
        style={{
          fontSize: 12,
          fontWeight: 700,
          color: "var(--text-muted)",
          letterSpacing: "0.04em",
        }}
      >
        BILL FROM
      </div>
      <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text)", margin: "2px 0 14px" }}>
        {vendorName}
      </div>
      {row("Bill number", String(raw.bill_number ?? bill.sourceNumber ?? bill.sourceId))}
      {row("Issue date", formatDate(String(raw.issue_date ?? bill.issueDate ?? "")))}
      {row("Due date", formatDate(String(raw.due_date ?? bill.dueDate ?? "")))}
      {billCategories(raw).length
        ? row(
            billCategories(raw).length > 1 ? "Categories" : "Category",
            billCategories(raw).join(", "),
          )
        : null}
      {row("Total", money(total, cur))}
      {row("Paid", money(paid, cur))}
      {row("Still owed", money(owed, cur))}
      {raw.notes ? (
        <p style={{ margin: "12px 0 0", color: "var(--text-muted)", whiteSpace: "pre-wrap" }}>
          {String(raw.notes)}
        </p>
      ) : null}
    </div>
  );
}

// ─── 3. VENDORS PAGE (/vendors) ─────────────────────────────

export function VendorsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  // Archived and deleted vendors too, for View Archived Vendors and the deleted view (#342).
  const vendorsQuery = useResourceList<GenericRow>("billVendors", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  // Open bill totals from the server, and the open vendor's own bills and expenses (#492).
  const vendorTotalsQuery = useQuery({
    queryKey: ["resources", "bills", "vendors"],
    queryFn: () =>
      apiGet<{
        data: {
          totals: { outstanding: Record<string, number>; overdue: Record<string, number> };
          byVendor: Record<string, Record<string, number>>;
          byName: Record<string, Record<string, number>>;
        };
      }>("/api/bills/vendors").then((r) => r.data),
  });
  const createVendor = useCreateResource("billVendors");
  const updateVendor = useUpdateResource("billVendors");
  const deleteVendor = useDeleteResource("billVendors");
  const canDeleteVendors = useCanRequest()("DELETE", "/api/resources/billVendors/x");
  const baseCurrency = useBaseCurrency();

  const [showNewVendorModal, setShowNewVendorModal] = useState(false);
  const [activeVendor, setActiveVendor] = useState<GenericRow | null>(null);
  /** The vendor the form edits, or null when it adds a new one. */
  const [editingVendorId, setEditingVendorId] = useState<string | null>(null);

  // New Vendor fields
  const [vendorName, setVendorName] = useState("");
  const [contactFirst, setContactFirst] = useState("");
  const [contactLast, setContactLast] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [website, setWebsite] = useState("");
  const [currency, setCurrency] = useState("");

  const vendors = vendorsQuery.data ?? [];
  const activeVendors = vendors.filter(
    (v) => Number((v as Record<string, unknown>).visibilityState ?? 0) === 0,
  );
  const canEditVendors = useCanRequest()("PUT", "/api/resources/billVendors/x");
  /** Archive (visibilityState 2) or restore (0) vendors, then one toast with the count. */
  const setVendorsVisibility = async (rows: GenericRow[], visibilityState: 0 | 2) => {
    const verb = visibilityState === 0 ? "Restored" : "Archived";
    const results = await Promise.allSettled(
      rows.map((v) =>
        updateVendor.mutateAsync({ sourceId: v.sourceId, body: { visibilityState } }),
      ),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed) toast(`${verb} ${rows.length - failed} vendor(s); ${failed} failed`, "error");
    else toast(`${verb} ${rows.length} vendor(s)`, "success");
  };
  const vendorTotals = useMemo(() => {
    const t = vendorTotalsQuery.data?.totals;
    return {
      outstanding: new Map(Object.entries(t?.outstanding ?? {})),
      overdue: new Map(Object.entries(t?.overdue ?? {})),
    };
  }, [vendorTotalsQuery.data]);
  /** A vendor's open bills per currency: by its id, plus older imported bills naming it. */
  const vendorOutstanding = (v: GenericRow) => {
    const out = new Map<string, number>();
    const name = String(v.title ?? parseRaw(v).vendor_name ?? "")
      .trim()
      .toLowerCase();
    for (const part of [
      vendorTotalsQuery.data?.byVendor[v.sourceId],
      name ? vendorTotalsQuery.data?.byName[name] : undefined,
    ])
      for (const [cur, cents] of Object.entries(part ?? {}))
        out.set(cur, (out.get(cur) ?? 0) + cents);
    return out;
  };
  const activeVendorName = activeVendor
    ? String(activeVendor.title ?? parseRaw(activeVendor).vendor_name ?? "")
    : "";
  const activeBillsQuery = useQuery({
    queryKey: ["resources", "bills", "vendor", activeVendor?.sourceId],
    enabled: Boolean(activeVendor),
    queryFn: () =>
      apiGet<{ data: { rows: GenericRow[] } }>(
        `/api/bills/vendors?vendor=${encodeURIComponent(activeVendor?.sourceId ?? "")}`,
      ).then((r) => r.data.rows),
  });
  const activeExpensesQuery = useExpenses(
    { vendor: activeVendorName },
    { enabled: Boolean(activeVendorName) },
  );

  function openNewVendor() {
    setEditingVendorId(null);
    setVendorName("");
    setContactFirst("");
    setContactLast("");
    setEmail("");
    setPhone("");
    setAccountNumber("");
    setWebsite("");
    setCurrency("");
    setShowNewVendorModal(true);
  }

  /** Opens the vendor form filled in with this vendor's details, to edit them. */
  function openEditVendor(v: GenericRow) {
    const raw = parseRaw(v);
    const [first = "", ...rest] = vendorContactName(v).split(/\s+/).filter(Boolean);
    setEditingVendorId(v.sourceId);
    setVendorName(String(v.title ?? raw.vendor_name ?? ""));
    setContactFirst(first);
    setContactLast(rest.join(" "));
    setEmail(String(raw.primary_contact_email ?? (v as { email?: string | null }).email ?? ""));
    setPhone(String(raw.phone ?? ""));
    setAccountNumber(String(raw.account_number ?? ""));
    setWebsite(String(raw.website ?? ""));
    setCurrency(String(raw.currency_code ?? v.currencyCode ?? ""));
    setActiveVendor(null);
    setShowNewVendorModal(true);
  }

  async function handleCreateVendor() {
    if (!vendorName.trim()) {
      toast("Vendor name is required", "error");
      return;
    }
    const contactName = [contactFirst.trim(), contactLast.trim()].filter(Boolean).join(" ");
    if (editingVendorId) {
      try {
        await updateVendor.mutateAsync({
          sourceId: editingVendorId,
          body: {
            name: vendorName.trim(),
            primary_contact_name: contactName,
            email: email.trim(),
            phone: phone.trim(),
            account_number: accountNumber.trim(),
            website: website.trim(),
            ...(currency ? { currencyCode: currency } : {}),
          },
        });
      } catch (err) {
        toast(`Could not save the vendor: ${(err as Error).message}`, "error");
        return;
      }
      toast(`Saved vendor ${vendorName.trim()}`, "success");
      setEditingVendorId(null);
      setShowNewVendorModal(false);
      return;
    }
    await createVendor.mutateAsync({
      title: vendorName.trim(),
      vendor_name: vendorName.trim(),
      primary_contact_name: contactName,
      primary_contact_first_name: contactFirst.trim(),
      primary_contact_last_name: contactLast.trim(),
      primary_contact_email: email.trim(),
      phone: phone.trim(),
      account_number: accountNumber.trim(),
      website: website.trim(),
      currencyCode: currency || baseCurrency,
      status: "active",
    });
    toast(`Created vendor ${vendorName}`, "success");
    setVendorName("");
    setContactFirst("");
    setContactLast("");
    setEmail("");
    setPhone("");
    setAccountNumber("");
    setWebsite("");
    setShowNewVendorModal(false);
  }

  const columns: ListColumn<GenericRow>[] = [
    {
      key: "name",
      header: "Vendor / Contact",
      width: "28%",
      render: (v) => {
        const raw = parseRaw(v);
        const contact = vendorContactName(v);
        return (
          <div>
            <div className="ui-cell-primary">{String(v.title ?? raw.vendor_name ?? "—")}</div>
            {contact ? <div className="ui-cell-sub">{contact}</div> : null}
          </div>
        );
      },
    },
    {
      key: "account",
      header: "Account Number",
      width: "18%",
      render: (v) => {
        const raw = parseRaw(v);
        return <span className="ui-cell-sub">{String(raw.account_number || "—")}</span>;
      },
    },
    {
      key: "email",
      header: "Email",
      width: "22%",
      render: (v) => {
        const raw = parseRaw(v);
        return <span className="ui-cell-sub">{String(raw.primary_contact_email || "—")}</span>;
      },
    },
    {
      key: "phone",
      header: "Phone",
      width: "14%",
      render: (v) => {
        const raw = parseRaw(v);
        return <span className="ui-cell-sub">{String(raw.phone || "—")}</span>;
      },
    },
    {
      key: "outstanding",
      header: "Total Outstanding",
      width: "18%",
      num: true,
      render: (v) => (
        <div className="ui-cell-amount">
          {formatCurrencyTotals(vendorOutstanding(v), v.currencyCode || baseCurrency)}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Vendors"
        actions={
          <>
            <Dropdown label="More Actions">
              <button
                type="button"
                onClick={() => {
                  exportCsv("vendors", activeVendors);
                  toast("Exported vendors", "success");
                }}
              >
                Export Vendors
              </button>
            </Dropdown>
            <button
              type="button"
              className="btn primary"

              onClick={openNewVendor}
            >
              New Vendor
            </button>
          </>
        }
      />

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-vendors-v2"
        headline="Manage Key Relationships With Vendors"
        columns={[
          {
            title: "It All Starts with Vendors",
            description: "Get yourself up and running with vendors.",
            ctaLabel: "New Vendor",
            onCtaClick: openNewVendor,
            illustration: "client-magic",
          },
          {
            title: "Outstanding Amounts",
            description: "Keep track of how much you owe in outstanding bills to vendors.",
            ctaLabel: "View Bills",
            onCtaClick: () => navigate({ to: "/bills" }),
            illustration: "client-revenue",
          },
          {
            title: "Everything in One Place",
            description: "See each vendor's bills and payments together on one list.",
            illustration: "client-import",
          },
        ]}
      />

      {/* KPI Summary Bar ($0 overdue / $0 total outstanding) */}
      <div
        className="card"
        style={{
          padding: "22px 32px",
          marginBottom: 18,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-around",
          position: "relative",
        }}
      >
        <div
          style={{
            position: "absolute",
            left: 36,
            top: 14,
            color: "var(--accent)",
            fontFamily: "cursive, sans-serif",
            fontSize: 14,
            transform: "rotate(-4deg)",
          }}
        >
          Keep track of your Vendors here ⤵
        </div>
        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(vendorTotals.overdue, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)" }}>overdue</div>
        </div>
        <div style={{ width: 1, height: 48, background: "var(--surface-muted)" }} />
        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(vendorTotals.outstanding, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)" }}>total outstanding</div>
        </div>
      </div>

      {/* Vendors Table */}
      <DataTable<GenericRow>
        title="All Vendors"
        onQuickAdd={openNewVendor}
        rows={vendors}
        columns={columns}
        rowKey={(v) => v.sourceId}
        onRowClick={(v) => setActiveVendor(v)}
        selectable
        searchPlaceholder="Search"
        filterPredicate={(v, q) => {
          const raw = parseRaw(v);
          return `${v.title ?? ""} ${raw.primary_contact_email ?? ""} ${raw.account_number ?? ""}`
            .toLowerCase()
            .includes(q.toLowerCase());
        }}
        onEditRow={(v) => openEditVendor(v)}
        onArchiveRow={canEditVendors ? (v) => void setVendorsVisibility([v], 2) : undefined}
        onBulkArchive={canEditVendors ? (rows) => void setVendorsVisibility(rows, 2) : undefined}
        onRestoreRow={canEditVendors ? (v) => void setVendorsVisibility([v], 0) : undefined}
        onBulkRestore={canEditVendors ? (rows) => void setVendorsVisibility(rows, 0) : undefined}
        onDeleteRow={
          !canDeleteVendors
            ? undefined
            : async (v) => {
                if (
                  !window.confirm(
                    `Delete vendor ${String(v.title ?? "")}? Existing bills keep their vendor name.`,
                  )
                )
                  return;
                try {
                  await deleteVendor.mutateAsync(v.sourceId);
                  toast("Vendor deleted", "success");
                } catch (err) {
                  toast(`Could not delete vendor: ${(err as Error).message}`, "error");
                }
              }
        }
        onBulkDelete={
          !canDeleteVendors
            ? undefined
            : async (rows) => {
                if (
                  !window.confirm(
                    `Delete ${rows.length} vendor(s)? You can restore them from the deleted view.`,
                  )
                )
                  return;
                const results = await Promise.allSettled(
                  rows.map((v) => deleteVendor.mutateAsync(v.sourceId)),
                );
                const failed = results.filter((r) => r.status === "rejected").length;
                if (failed)
                  toast(`Deleted ${rows.length - failed} vendor(s); ${failed} failed`, "error");
                else toast(`Deleted ${rows.length} vendor(s)`, "success");
              }
        }
        resourceLabel="Vendors"
        showArchivedToggle
        emptyMessage="No vendors yet. Click '+ New Vendor' to add your first vendor."
      />

      {/* New Vendor Modal */}
      {showNewVendorModal && (
        <LocalModal
          title={editingVendorId ? "Edit Vendor" : "New Vendor"}
          onClose={() => setShowNewVendorModal(false)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => setShowNewVendorModal(false)}>
                Cancel
              </button>
              <button className="btn primary" onClick={handleCreateVendor}>
                Save Vendor
              </button>
            </>
          }
        >
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label>Vendor Name *</label>
              <input
                className="input"
                placeholder="e.g. Acme Supplies"
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Contact First Name</label>
              <input
                className="input"
                value={contactFirst}
                onChange={(e) => setContactFirst(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Contact Last Name</label>
              <input
                className="input"
                value={contactLast}
                onChange={(e) => setContactLast(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Email</label>
              <input
                type="email"
                className="input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Phone Number</label>
              <input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </div>
            <div className="field">
              <label>Account Number</label>
              <input
                className="input"
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Website</label>
              <input
                className="input"
                placeholder="https://"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>
          </div>
        </LocalModal>
      )}

      {/* Vendor Detail Modal showing Linked Bills & Expenses */}
      {activeVendor && (
        <LocalModal
          title={`Vendor: ${String(activeVendor.title ?? "Vendor")}`}
          onClose={() => setActiveVendor(null)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => openEditVendor(activeVendor)}>
                Edit Vendor
              </button>
              <button className="btn primary" onClick={() => setActiveVendor(null)}>
                Done
              </button>
            </>
          }
        >
          {(() => {
            const vraw = parseRaw(activeVendor);
            // Bills by the vendor's ID (the bill's vendor), expenses by the vendor's name: an
            // expense keeps its merchant as text, with no vendor ID.
            const matchingBills = activeBillsQuery.data ?? [];
            const matchingExpenses = (activeExpensesQuery.data ?? []).filter((e) =>
              expenseVendorMatches(e, activeVendor),
            );
            // minWidth 0 and wrapping keep a long email inside its own column.
            const info = (label: string, value: string) => (
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{label}</div>
                <strong style={{ display: "block", overflowWrap: "anywhere" }}>
                  {value || "—"}
                </strong>
              </div>
            );
            const rowStyle = {
              display: "flex",
              justifyContent: "space-between",
              gap: 12,
              padding: "8px 0",
              borderBottom: "1px solid var(--border-subtle)",
              fontSize: 13,
            } as const;
            return (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                    gap: 12,
                    background: "var(--surface-subtle)",
                    padding: 12,
                    borderRadius: 6,
                  }}
                >
                  {info("Primary Contact", vendorContactName(activeVendor))}
                  {info(
                    "Email",
                    String(
                      vraw.primary_contact_email ??
                        (activeVendor as { email?: string | null }).email ??
                        "",
                    ),
                  )}
                  {info("Phone", String(vraw.phone ?? ""))}
                  {info("Account #", String(vraw.account_number ?? ""))}
                  {info(
                    "Outstanding",
                    formatCurrencyTotals(vendorOutstanding(activeVendor), baseCurrency),
                  )}
                </div>

                <div>
                  <h4 style={{ margin: "0 0 8px", fontSize: 14 }}>
                    Bills ({matchingBills.length}) & Expenses ({matchingExpenses.length})
                  </h4>
                  <div style={{ maxHeight: 280, overflowY: "auto" }}>
                    {matchingBills.map((b) => {
                      const raw = parseRaw(b);
                      const cur = billCurrency(b);
                      return (
                        <div key={`bill-${b.sourceId}`} style={rowStyle}>
                          <span>
                            {formatDate(String(raw.issue_date ?? b.issueDate ?? ""))} · Bill{" "}
                            {String(raw.bill_number ?? b.sourceNumber ?? b.sourceId)} (
                            {String(b.status ?? "unpaid")})
                          </span>
                          <strong>
                            {money(Number(b.amount ?? 0), cur)} {cur}
                          </strong>
                        </div>
                      );
                    })}
                    {matchingExpenses.map((e) => (
                      <div key={expId(e)} style={rowStyle}>
                        <span>
                          {formatDate(e.date)} · {e.vendor} ({e.category_name || "Expense"})
                        </span>
                        <strong>
                          {money(e.amount, expCurrency(e))} {expCurrency(e)}
                        </strong>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}
        </LocalModal>
      )}
    </>
  );
}

// ─── 4. UPLOADS / DOCUMENTS PAGE (/uploads) ───────────────

export function UploadsPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const filesQuery = useDownloadedFiles();
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");

  const [mediaFilter, setMediaFilter] = useState("");
  const [viewMode, setViewMode] = useState<"table" | "grid">("table");
  const [previewFile, setPreviewFile] = useState<FileRow | null>(null);
  const draftsQuery = useExpenseDrafts();
  const [review, setReview] = useState<{
    item: InboxItem;
    action: InboxAction;
    details?: PaymentDetails;
  } | null>(null);
  const [archive, setArchive] = useState(false);
  const can = useCanRequest();
  const close = () => setReview(null);
  function saved() {
    close();
    void qc.invalidateQueries({ queryKey: ["files"] });
    void qc.invalidateQueries({ queryKey: ["expenses"] });
  }
  const [uploading, setUploading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const allFiles: FileRow[] = filesQuery.data ?? [];

  async function handleDeleteFile(f: FileRow) {
    const linked = fileIsLinked(f);
    const name = f.original_filename || f.source_id;
    const question = linked
      ? `Delete "${name}"? It is attached to a record and will be removed from it too.`
      : `Delete "${name}"?`;
    if (!window.confirm(question)) return;
    try {
      await apiSend(`/api/files/${encodeURIComponent(f.source_id)}`, "DELETE");
      if (previewFile?.source_id === f.source_id) setPreviewFile(null);
      await qc.invalidateQueries({ queryKey: ["files"] });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await qc.invalidateQueries({ queryKey: ["expense-detail"] });
      toast(`Deleted ${name}`, "success");
    } catch (err) {
      toast(`Could not delete ${name}: ${(err as Error).message}`, "error");
    }
  }

  const filteredFiles = useMemo(() => {
    return allFiles.filter((f: FileRow) => {
      const mime = String(f.media_type ?? "").toLowerCase();
      if (mediaFilter === "pdf" && !mime.includes("pdf")) return false;
      if (mediaFilter === "image" && !mime.includes("image")) return false;
      return true;
    });
  }, [allFiles, mediaFilter]);

  const categoryOptions = useMemo(() => {
    const list: Array<{ id: string; name: string }> = [];
    for (const c of categoriesQuery.data ?? []) {
      const name = String(c.title ?? "");
      if (name && c.sourceId) list.push({ id: String(c.sourceId), name });
    }
    return list;
  }, [categoriesQuery.data]);

  const items = useMemo(
    () => inboxItems(allFiles, draftsQuery.data ?? []),
    [allFiles, draftsQuery.data],
  );

  async function handleUploadFiles(fileList: FileList | File[] | null) {
    if (uploading || !fileList?.length) return;
    setArchive(false);
    setUploading(true);
    let ok = 0;
    const failures: string[] = [];
    // The same file uploaded before (FreshBooks warns): uploaded anyway, and said (#842).
    const known = new Map(
      allFiles.flatMap((f) =>
        f.sha256 ? [[f.sha256, f.original_filename || "a file"] as const] : [],
      ),
    );
    const repeats: string[] = [];
    for (const f of Array.from(fileList)) {
      try {
        const sha = await sha256Hex(f);
        const before = sha ? known.get(sha) : undefined;
        if (before) repeats.push(before === f.name ? f.name : `${f.name} (same as ${before})`);
        await uploadFile(f);
        if (sha) known.set(sha, f.name);
        ok++;
      } catch (err) {
        failures.push(`${f.name}: ${(err as Error).message}`);
      }
    }
    setUploading(false);
    await qc.invalidateQueries({ queryKey: ["files"] });
    if (failures.length > 0) {
      toast(`Uploaded ${ok} of ${ok + failures.length}. Failed: ${failures.join("; ")}`, "error");
    } else {
      toast(`Uploaded ${ok} document(s)`, "success");
    }
    if (repeats.length > 0)
      toast(`Already uploaded before: ${repeats.join(", ")}. Check it isn't recorded twice.`);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  const fileColumns: ListColumn<FileRow>[] = [
    {
      key: "filename",
      header: "Document / Filename",
      width: "34%",
      render: (f) => {
        const mime = String(f.media_type ?? "").toLowerCase();
        const isPdf = mime.includes("pdf");
        return (
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 6,
                background: isPdf ? "var(--danger-bg)" : "var(--info-bg)",
                color: isPdf ? "var(--danger-text)" : "var(--accent)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              {isPdf ? <FileText size={16} /> : <ImageIcon size={16} />}
            </div>
            <div style={{ minWidth: 0 }}>
              <div
                className="ui-cell-primary"
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 320,
                }}
              >
                {f.original_filename || f.source_id}
              </div>
              <div className="ui-cell-sub">{f.source_id}</div>
            </div>
          </div>
        );
      },
    },
    {
      key: "type",
      header: "Format",
      width: "12%",
      render: (f) => {
        const mime = String(f.media_type ?? "").toUpperCase();
        const badge = mime.includes("PDF")
          ? "PDF"
          : mime.includes("PNG")
            ? "PNG"
            : mime.includes("JPEG") || mime.includes("JPG")
              ? "JPEG"
              : mime || "FILE";
        return (
          <span
            style={{
              display: "inline-block",
              padding: "2px 8px",
              borderRadius: 4,
              fontSize: 11,
              fontWeight: 700,
              background: badge === "PDF" ? "var(--danger-bg)" : "var(--info-bg)",
              color: badge === "PDF" ? "var(--danger-text)" : "var(--blue-text)",
              border: `1px solid ${badge === "PDF" ? "var(--danger-border)" : "var(--info-border)"}`,
            }}
          >
            {badge}
          </span>
        );
      },
    },
    {
      key: "entity",
      header: "Linked Expense / Entity",
      width: "20%",
      render: (f) => (
        <div>
          <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
            {f.entity_type ? `${f.entity_type} #${f.entity_source_id ?? ""}` : "Unfiled"}
          </div>
          <div className="ui-cell-sub">{f.relation || ""}</div>
        </div>
      ),
    },
    {
      key: "size",
      header: "Size / Integrity",
      width: "18%",
      render: (f) => (
        <div>
          <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
            {formatBytes(f.byte_length)}
          </div>
          <div
            className="ui-cell-sub"
            style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--green)" }}
          >
            <CheckCircle2 size={12} />{" "}
            {f.storage_status === "downloaded" ? "Verified Local" : "Stored"}
          </div>
        </div>
      ),
    },
    {
      key: "actions",
      header: "Quick Actions",
      width: "16%",
      num: true,
      render: (f) => (
        <div
          style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}
          onClick={(ev) => ev.stopPropagation()}
        >
          <button type="button" className="btn sm" onClick={() => setPreviewFile(f)}>
            <Eye size={13} /> Preview
          </button>
        </div>
      ),
    },
  ];

  const allDocuments = archive && (
    <>
      {/* All uploaded / imported documents */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className={`btn sm ${mediaFilter === "" ? "primary" : ""}`}
            onClick={() => setMediaFilter("")}
          >
            All Files ({allFiles.length.toLocaleString()})
          </button>
          <button
            type="button"
            className={`btn sm ${mediaFilter === "pdf" ? "primary" : ""}`}
            onClick={() => setMediaFilter("pdf")}
          >
            PDFs
          </button>
          <button
            type="button"
            className={`btn sm ${mediaFilter === "image" ? "primary" : ""}`}
            onClick={() => setMediaFilter("image")}
          >
            Images (JPEG / PNG)
          </button>
        </div>

        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className={`btn sm ${viewMode === "table" ? "primary" : ""}`}
            onClick={() => setViewMode("table")}
          >
            Table View
          </button>
          <button
            type="button"
            className={`btn sm ${viewMode === "grid" ? "primary" : ""}`}
            onClick={() => setViewMode("grid")}
          >
            Visual Grid
          </button>
        </div>
      </div>

      {viewMode === "table" ? (
        <DataTable<FileRow>
          title={`All documents (${filteredFiles.length.toLocaleString()})`}
          rows={filteredFiles}
          showArchivedToggle={false}
          columns={fileColumns}
          rowKey={(f) => f.source_id}
          onRowClick={(f) => setPreviewFile(f)}
          searchPlaceholder="Search documents…"
          filterPredicate={(f, q) => {
            const name = String(f.original_filename ?? f.source_id ?? "").toLowerCase();
            const needle = q.toLowerCase();
            const linkIds = f.links?.map((l) => l.entitySourceId) ?? [f.entity_source_id ?? ""];
            return name.includes(needle) || linkIds.some((id) => id.toLowerCase().includes(needle));
          }}
          pageSizeDefault={30}
          loading={filesQuery.isLoading}
          loadError={filesQuery.data ? undefined : filesQuery.error}
          onRetry={() => void filesQuery.refetch()}
          emptyMessage="No files match your search."
        />
      ) : (
        <div className="card" style={{ padding: 20 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
              gap: 16,
            }}
          >
            {filteredFiles.map((f: FileRow) => {
              const mime = String(f.media_type ?? "").toLowerCase();
              const isImg = mime.includes("image");
              const url = tabUrl(`/api/files/${encodeURIComponent(f.source_id)}/content`);
              return (
                <div
                  key={f.source_id}
                  onClick={() => setPreviewFile(f)}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    overflow: "hidden",
                    cursor: "pointer",
                    background: "var(--surface)",
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  <div
                    style={{
                      height: 150,
                      background: "var(--surface-muted)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      overflow: "hidden",
                    }}
                  >
                    {isImg ? (
                      <img
                        src={url}
                        alt={f.original_filename ?? f.source_id}
                        loading="lazy"
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      />
                    ) : (
                      <div style={{ textAlign: "center", color: "var(--danger-text)" }}>
                        <FileText size={38} />
                        <div style={{ fontSize: 11, fontWeight: 700, marginTop: 4 }}>
                          PDF DOCUMENT
                        </div>
                      </div>
                    )}
                  </div>
                  <div style={{ padding: 10 }}>
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        color: "var(--text)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {f.original_filename || f.source_id}
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                      {formatBytes(f.byte_length)} · {f.entity_type || "receipt"}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );

  return (
    <>
      <PageHeader
        title="Document inbox"
        actions={
          <div className="inbox-upload">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={RECEIPT_ACCEPT}
              style={{ display: "none" }}
              onChange={(e) => void handleUploadFiles(e.target.files)}
            />
            <CameraCaptureButton
              disabled={uploading}
              onFile={(file) => void handleUploadFiles([file])}
            />
            <button
              type="button"
              className="btn primary"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} /> {uploading ? "Uploading…" : "Upload files"}
            </button>
          </div>
        }
      />
      <div className="inbox-switch">
        <button type="button" aria-pressed={!archive} onClick={() => setArchive(false)}>
          To review ({items.length})
        </button>
        <button type="button" aria-pressed={archive} onClick={() => setArchive(true)}>
          All files
        </button>
      </div>
      {archive ? (
        allDocuments
      ) : filesQuery.isError || draftsQuery.isError ? (
        <div role="alert" className="notice">
          Could not load the inbox.{" "}
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              void filesQuery.refetch();
              void draftsQuery.refetch();
            }}
          >
            Try again
          </button>
        </div>
      ) : filesQuery.isLoading || draftsQuery.isLoading ? (
        <p role="status">Loading documents…</p>
      ) : (
        <DocumentInbox
          items={items}
          onReview={(item, action) => setReview({ item, action })}
          onDelete={handleDeleteFile}
        />
      )}
      {/* Live Document Binary Preview Modal */}
      {previewFile && (
        <LocalModal
          title={previewFile.original_filename || previewFile.source_id}
          onClose={() => setPreviewFile(null)}
          wide
          footer={
            <>
              {can("DELETE", "/api/files/" + encodeURIComponent(previewFile.source_id)) &&
                draftsQuery.isSuccess &&
                !draftsQuery.data.some((d) => d.fileSourceId === previewFile.source_id) && (
                  <button
                    type="button"
                    className="btn danger"
                    onClick={() => handleDeleteFile(previewFile)}
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                )}
              {!previewFile.entity_source_id && previewFile.storage_status === "downloaded" && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setReview({ item: { file: previewFile }, action: "expense" });
                    setPreviewFile(null);
                  }}
                >
                  Create Expense
                </button>
              )}
              <a
                href={tabUrl(`/api/files/${encodeURIComponent(previewFile.source_id)}/content`)}
                download={previewFile.original_filename || previewFile.source_id}
                className="btn primary"
                style={{ textDecoration: "none" }}
              >
                <Download size={14} /> Download ({formatBytes(previewFile.byte_length)})
              </a>
            </>
          }
        >
          <div
            style={{
              marginBottom: 10,
              display: "flex",
              justifyContent: "space-between",
              fontSize: 12.5,
              color: "var(--text-muted)",
            }}
          >
            <span>
              Source ID: <code>{previewFile.source_id}</code> · Media Type:{" "}
              <strong>{previewFile.media_type}</strong>
            </span>
            {previewFile.sha256 && (
              <span style={{ fontFamily: "monospace" }}>
                SHA-256: {previewFile.sha256.slice(0, 20)}…
              </span>
            )}
          </div>
          <div
            style={{
              height: "68vh",
              background: "#0f172a",
              borderRadius: 8,
              overflow: "auto",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {String(previewFile.media_type ?? "")
              .toLowerCase()
              .includes("pdf") ? (
              <SafePdfFrame
                src={tabUrl(`/api/files/${encodeURIComponent(previewFile.source_id)}/content`)}
                title={previewFile.original_filename ?? "PDF Preview"}
                style={{
                  width: "100%",
                  height: "100%",
                  border: "none",
                  background: "var(--surface)",
                }}
              />
            ) : (
              <img
                src={tabUrl(`/api/files/${encodeURIComponent(previewFile.source_id)}/content`)}
                alt={previewFile.original_filename ?? "Receipt Preview"}
                style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }}
              />
            )}
          </div>
        </LocalModal>
      )}

      {review?.action === "bill" && (
        <BillEditorModal inboxItem={review.item} onClose={close} onSaved={saved} />
      )}
      {review?.action === "payment" && (
        <InboxPayment item={review.item} details={review.details} onClose={close} onSaved={saved} />
      )}
      {review?.action === "expense" && (
        <UploadReceiptToExpenseModal
          categoryOptions={categoryOptions}
          draft={review.item.draft}
          onReviewPayment={
            can("POST", "/api/resources/billPayments")
              ? (details) => setReview({ item: review.item, action: "payment", details })
              : undefined
          }
          inboxItem={review.item}
          onClose={close}
          onCreated={saved}
        />
      )}
    </>
  );
}

/** Drops `?receipt=1` from the address once Upload Receipt is closed, so a reload doesn't reopen it. */
function clearReceiptParam() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("receipt")) return;
  url.searchParams.delete("receipt");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}

/** A file's SHA-256 as hex, as the server stores it (files.sha256); null where it can't be read. */
async function sha256Hex(file: Blob): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}
