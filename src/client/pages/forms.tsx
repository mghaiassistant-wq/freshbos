import { useEffect, useMemo, useRef, useState } from "react";
import { LinkedAgreements } from "../components/linked-agreements";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { CameraCaptureButton } from "../components/camera-capture";
import { FileText, Paperclip, Plus, Trash2, Upload, UserPlus } from "lucide-react";
import {
  apiGet,
  apiSend,
  emailGreetingName,
  useCreateResource,
  useExpenses,
  useResource,
  useResourceList,
  useLoadedVersion,
  useOpenedVersion,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, ExpenseRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import { useClientsByIds } from "../lib/client-picker";
import { ClientPicker, OwedInvoicePicker } from "../components/client-picker";
import {
  PaperDocumentEditor,
  SendEmailModal as FbSendEmailModal,
  assertEmailDelivered,
} from "../components/kit";
import type {
  CatalogItemOption,
  PaperClientInfo,
  PaperDocumentData,
  PaperDocumentEditorProps,
  PaperEditorSaveControl,
  PaperLineItem,
  PaperProposalSection,
  PaperTaxBreakdown,
  TaxOption,
} from "../components/kit";
import {
  DecimalField,
  Field,
  FormShell,
  Modal,
  TextField,
  focusFirstInvalid,
} from "../components/form-bits";
import { isValidEmail } from "./settings/options";
import {
  clientPaymentTermsDays,
  normalizePaymentTermsDays,
  paymentTermsLabel,
} from "../../shared/invoice-terms";
import { PaymentTermsField } from "../components/payment-terms-field";
import { DecimalInput } from "../components/decimal-input";
import { DatePicker, FreeTextCombobox, MoneyInput, Select, Toggle } from "../components/inputs";
import type { Option } from "../components/inputs";
import { Loading } from "../components/ui";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { isNotesOnlyPayment, owedBeforePayment, paymentEditBody } from "../lib/payment-edit";
import type { EditablePayment } from "../lib/payment-edit";
import type { PaymentPrefill } from "./documents/payment-prefill";
import { useCurrentUser } from "./ops/shared";
import { projectManagerId } from "./ops/projects";
import { ServicesChecklist } from "./ops/project-services-picker";
import { projectServiceIds } from "./ops/project-services";
import { BILLING_METHODS, normalizeBillingMethod } from "../../shared/time-rates";
import {
  defaultCurrency,
  defaultLocale,
  formatDuration,
  money,
  moneyWithCode,
} from "../lib/format";
import { computeDocumentTotals } from "./documents/totals";
import { useDuplicateExpenseCheck } from "../components/duplicate-expense-check";
import {
  formatUnitCost,
  moneyText,
  normalizeUnitCost,
  UNIT_COST_DECIMALS,
} from "../../shared/money";
import { expenseBilledAmount } from "../../shared/project-expenses";
import { compoundTaxLookup } from "../../shared/document-math";
import { useBusinessProfile, useToday } from "../lib/business";
import { currencyOptions, languageOptions } from "./documents/locale";
import { shippingSameAsBilling } from "../lib/client-address";
import { normalizeDocumentLanguage } from "../../shared/document-i18n";
import { NotFoundState, errorMessage } from "./documents/states";
import { applyCreditsToInvoice, availableCredits } from "../lib/credits";
import { creditRemainingThousandths, thousandthsToAmount } from "./ops/clients";
import { fileContentUrl, safeReceiptUrl, uploadReceipt } from "./documents/receipt";
import {
  copiedDocumentFields,
  copyLines,
  documentStyle,
  lineTaxPercent,
} from "./documents/line-taxes";
import {
  clearExpenseDraft,
  clientForProject,
  expenseMerchants,
  expenseProjectsForClient,
  lastExpenseCurrency,
  markupForProject,
  projectAfterClientChange,
  readExpenseDraft,
  rememberExpenseCurrency,
} from "../lib/expense-form";
import type { QuickExpenseDraft } from "../lib/expense-form";
import { projectExpenseMarkup } from "../../shared/project-settings";
import { NewExpenseCategory } from "../components/new-expense-category";
import { invoiceProjectChoices } from "./documents/invoice-list";
import { expenseEntryTotals, expenseTaxesForEntry } from "../../shared/expense-tax";
import { clientIdParam, useNewDocumentClientId } from "../lib/new-document-search";
import { fromMinor, toMinor } from "../../shared/business";
import {
  settleAmountProblem,
  settleDecimals,
  parseLocalizedAmount,
  storedMoney,
  toThousandths,
} from "../../shared/money";
import {
  defaultLateFee,
  isLateFeeLine,
  normalizeLateFee,
  normalizeReminders,
  normalizeRemindersSettings,
} from "../../shared/late-payments";
import type { LateFee, LateReminder } from "../../shared/late-payments";
import { invoicePaymentSchedule } from "../../shared/payment-schedule";
import {
  LateFeeEditor,
  ReminderRowsEditor,
  reminderSlots,
  summarizeLateFee,
  summarizeReminders,
} from "../components/late-payments";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { UnbilledImportButton } from "./documents/unbilled-import";
import { useBillForm } from "./bill-form";
import {
  emptySchedule,
  RecurringScheduleFields,
  scheduleFromTemplate,
  schedulePayload,
  scheduleProblem,
  templateFromExpensePayload,
  useCreateRecurringExpense,
  useRecurringExpense,
  useUpdateRecurringExpense,
} from "./recurring-schedule";
import type { ScheduleValues } from "./recurring-schedule";
import { RecurringTemplateSettings } from "./documents/recurring-template-settings";
import { CLIENT_REQUEST_ID_KEY, EXPECTED_VERSION_KEY } from "../../shared/record-version";
import {
  splitImportedUnbilled,
  templateBody,
  templateSettingsFrom,
  pastNextDateProblem,
  templateSettingsProblem,
} from "./documents/recurring-template";
import type { TemplateSettingsValues } from "./documents/recurring-template";
import { useEstimateWording } from "../lib/estimate-wording";
import { generateNowMessage } from "./documents/generate-now";
import type { GenerateNowResult } from "./documents/generate-now";
import { foldUncategorized, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import {
  estimateOfferChanged,
  CONVERTED_ESTIMATE_LOCKED,
  isAcceptedNotInvoiced,
  REOFFER_CONFIRM,
} from "./documents/estimate-status";

/** An amount as typed in the business locale ("1,250.50") as a number, or null when it isn't one. */
function typedAmount(value: string | number | null | undefined): number | null {
  const parsed = parseLocalizedAmount(value ?? "", defaultLocale());
  if (parsed === null) return null;
  const n = Number(parsed);
  return Number.isFinite(n) ? n : null;
}

/** Thrown by a form's own checks: shown as the message itself, not as "Couldn't save: …". */
class FormProblem extends Error {}
/**
 * A problem already shown on its field (an alert tied to the field, which gets focus): the save
 * stops without a toast, so screen readers hear the message once.
 */
class FieldProblem extends FormProblem {}

/** Every ISO 4217 currency the runtime knows ("EUR — Euro"). */
export const CURRENCIES: Option[] = currencyOptions();

/** The currency an item's rate is stored in (its unit_cost code), when it has one (#688). */
function itemCurrency(raw: Raw, item: GenericRow): string | undefined {
  const unit = raw.unit_cost;
  const code = unit && typeof unit === "object" ? (unit as { code?: unknown }).code : undefined;
  const fromRow = (item as { unitCostCurrencyCode?: unknown }).unitCostCurrencyCode;
  const value = typeof code === "string" && code ? code : fromRow;
  return typeof value === "string" && value ? value : undefined;
}

export function amt(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === "object") {
    const obj = v as { amount?: unknown; value?: unknown };
    if (obj.amount !== undefined) return amt(obj.amount);
    if (obj.value !== undefined) return amt(obj.value);
    return 0;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ---------- Shared Data Mappers for Paper Documents ----------

/**
 * The client block of a document. By default the client's record wins (the editor, where picking a
 * client fills it in). With `issued`, the document's own copy wins for the name, as the PDF and the
 * client portal show it: a sent invoice keeps the details it was issued with, and a draft's copy
 * follows its client (src/server/repositories/document-client.ts).
 */
export function mapClientRowToPaperClient(
  clientRow?: ClientRow | null,
  docRaw?: Raw,
  options: { issued?: boolean } = {},
): PaperClientInfo | undefined {
  const cRaw = (clientRow?.rawJson ?? {}) as Raw;
  const embeddedClient = (
    docRaw?.client && typeof docRaw.client === "object" ? (docRaw.client as Raw) : {}
  ) as Raw;

  const id =
    clientRow?.sourceId ??
    (docRaw?.clientSourceId ? String(docRaw.clientSourceId) : undefined) ??
    (docRaw?.customerid ? String(docRaw.customerid) : undefined);

  const docName = (key: string) =>
    options.issued && typeof docRaw?.[key] === "string" ? (docRaw[key] as string) : "";
  const hasDocName = Boolean(docName("organization") || docName("fname") || docName("lname"));
  const organization = hasDocName
    ? docName("organization") || undefined
    : clientRow?.organization ||
      (docRaw?.current_organization as string) ||
      (docRaw?.organization as string) ||
      (embeddedClient.organization as string) ||
      (cRaw.organization as string) ||
      undefined;

  const first = hasDocName
    ? docName("fname")
    : clientRow?.firstName ||
      (docRaw?.fname as string) ||
      (embeddedClient.fname as string) ||
      (cRaw.fname as string) ||
      "";
  const last = hasDocName
    ? docName("lname")
    : clientRow?.lastName ||
      (docRaw?.lname as string) ||
      (embeddedClient.lname as string) ||
      (cRaw.lname as string) ||
      "";
  const contactName = [first, last].filter(Boolean).join(" ").trim() || undefined;

  const email =
    clientRow?.email ||
    (docRaw?.email as string) ||
    (embeddedClient.email as string) ||
    (cRaw.email as string) ||
    undefined;

  const street =
    (docRaw?.street as string) ||
    (cRaw.p_street as string) ||
    (embeddedClient.p_street as string) ||
    (cRaw.street as string) ||
    undefined;

  const street2 =
    (docRaw?.street2 as string) ||
    (cRaw.p_street2 as string) ||
    (embeddedClient.p_street2 as string) ||
    undefined;

  const city =
    (docRaw?.city as string) ||
    (cRaw.p_city as string) ||
    (embeddedClient.p_city as string) ||
    undefined;

  const province =
    (docRaw?.province as string) ||
    (cRaw.p_province as string) ||
    (embeddedClient.p_province as string) ||
    undefined;

  const postalCode =
    (docRaw?.code as string) ||
    (cRaw.p_code as string) ||
    (embeddedClient.p_code as string) ||
    (cRaw.postalCode as string) ||
    undefined;

  const country =
    (docRaw?.country as string) ||
    (cRaw.p_country as string) ||
    (embeddedClient.p_country as string) ||
    (cRaw.country as string) ||
    undefined;

  const phone =
    clientRow?.phone ||
    (cRaw.bus_phone as string) ||
    (cRaw.mob_phone as string) ||
    (cRaw.home_phone as string) ||
    (embeddedClient.bus_phone as string) ||
    undefined;

  // The client's tax ID (and its name, "VAT"), from the same record as the number.
  const vatSource = [docRaw ?? {}, cRaw, embeddedClient].find(
    (r) => typeof r.vat_number === "string" && r.vat_number.trim(),
  );
  const vatNumber = vatSource ? String(vatSource.vat_number).trim() : undefined;
  const vatName =
    vatSource && typeof vatSource.vat_name === "string" && vatSource.vat_name.trim()
      ? vatSource.vat_name.trim()
      : undefined;

  if (!organization && !contactName && !email && !id) return undefined;

  const language = clientRow?.language || (cRaw.language as string) || undefined;

  return {
    id,
    organization: organization || contactName || "Client",
    contactName,
    firstName: first || undefined,
    email,
    street,
    street2,
    city,
    province,
    postalCode,
    country,
    phone,
    vatNumber,
    vatName,
    language,
    currencyCode: clientRow?.currencyCode || (cRaw.currency_code as string) || undefined,
    paymentTermsDays: clientRow ? clientPaymentTermsDays(cRaw) : null,
    lateReminders: clientRow ? normalizeReminders(clientRow.lateRemindersJson) : null,
    lateFee: clientRow ? normalizeLateFee(clientRow.lateFeeJson) : null,
  };
}

/** The expense a stored line rebills (FreshBooks lines keep it as expenseid; 0 is none). */
function lineExpenseId(l: Raw): string | undefined {
  const id = l.expenseSourceId ?? l.expenseid;
  return id != null && id !== "" && String(id) !== "0" ? String(id) : undefined;
}

export function mapRawLinesToPaperLines(raw?: Raw): PaperLineItem[] {
  const arr = (raw?.lines as Raw[] | undefined) ?? [];
  return arr.map((l, idx) => {
    // At most UNIT_COST_DECIMALS, as stored: a 33.335 rate never shows as 33.334999084472656.
    const rate = normalizeUnitCost(amt(l.rate ?? l.unitCost ?? l.unit_cost ?? 0));
    const qty = amt(l.qty ?? l.quantity ?? 1);
    const lineTotal = amt(l.lineTotal ?? l.amount) || rate * qty;
    const taxName1 = l.taxName1 ? String(l.taxName1) : undefined;
    const taxPercent1 = lineTaxPercent(l, 1) || undefined;
    const taxName2 = l.taxName2 ? String(l.taxName2) : undefined;
    const taxPercent2 = lineTaxPercent(l, 2) || undefined;
    return {
      id: String(l.lineid ?? l.id ?? `line-${idx + 1}`),
      name: String(l.name ?? ""),
      description: l.description ? String(l.description) : "",
      rate,
      qty: qty || 1,
      taxName1,
      taxPercent1,
      taxName2,
      taxPercent2,
      ...((l.compoundedTax ?? l.compounded_tax) ? { compoundedTax: true } : {}),
      lineTotal,
      modernTimeEntries: Array.isArray(l.modern_time_entries)
        ? (l.modern_time_entries as unknown[]).map(String)
        : [],
      projectSourceId:
        l.project_id != null && l.project_id !== "" ? String(l.project_id) : undefined,
      ...(lineExpenseId(l) ? { expenseSourceId: lineExpenseId(l) } : {}),
      ...(isLateFeeLine(l) ? { lateFee: true } : {}),
      ...((l.itemSourceId ?? l.itemid) ? { itemSourceId: String(l.itemSourceId ?? l.itemid) } : {}),
    };
  });
}

export function computeTaxesFromPaperLines(
  lines: PaperLineItem[],
  explicitTaxes?: PaperTaxBreakdown[],
  includeZeroTaxFallback = false,
  discountPercent?: number,
): PaperTaxBreakdown[] {
  if (explicitTaxes && explicitTaxes.length > 0) return explicitTaxes;
  const list = computeDocumentTotals(lines, { discountPercent }).taxes;
  if (list.length === 0 && includeZeroTaxFallback) {
    return [{ name: "Tax", amount: 0 }];
  }
  return list;
}

/**
 * Catalog items flagged as taxable (`tax1`/`tax2` from an import) map to the user's own tax records
 * by name. Never invent a tax name or rate.
 */
function catalogItemTax(raw: Raw, taxRows: GenericRow[] | undefined): Partial<CatalogItemOption> {
  // Imported items reference a tax by id (FreshBooks `tax1`) or by name. 0/empty means "no tax".
  const ref = raw.tax1 ?? raw.taxName1;
  if (ref === undefined || ref === null || ref === "" || ref === 0 || ref === "0" || ref === false)
    return {};
  const key = String(ref);
  const row = (taxRows ?? []).find((t) => {
    const tr = (t.rawJson ?? {}) as Raw;
    return (
      t.sourceId === key ||
      String(tr.taxid ?? tr.id ?? "") === key ||
      String(tr.name ?? t.title ?? "") === key
    );
  });
  if (!row) return {};
  const tr = (row.rawJson ?? {}) as Raw;
  const name = String(tr.name ?? row.title ?? "").trim();
  const percent = amt(tr.amount ?? row.amount);
  return name && percent ? { taxName1: name, taxPercent1: percent } : {};
}

/** The editor's client picker: clients matching `q`, searched on the server (#492). */
async function searchPaperClients(q: string): Promise<PaperClientInfo[]> {
  const qs = new URLSearchParams({ limit: "15" });
  if (q) qs.set("q", q);
  const res = await apiGet<{ data: ClientRow[] }>(`/api/clients/pick?${qs}`);
  return res.data
    .map((c) => mapClientRowToPaperClient(c))
    .filter((c): c is PaperClientInfo => Boolean(c));
}

/**
 * What the document editors need: the catalog, the taxes, and only the clients named by
 * `clientIds` (the document's own, or the one it was opened for), never every client (#492). The
 * picker searches the rest (searchPaperClients).
 */
function usePaperEditorResources(clientIds: Array<string | null | undefined> = []) {
  const clientsQuery = useClientsByIds(clientIds);
  const itemsQuery = useResourceList<GenericRow>("items");
  const servicesQuery = useResourceList<GenericRow>("services");
  const taxesQuery = useResourceList<GenericRow>("taxes");

  const taxRowsForCatalog = taxesQuery.data;

  const paperClients = useMemo<PaperClientInfo[]>(() => {
    return (clientsQuery.data ?? [])
      .map((c) => mapClientRowToPaperClient(c))
      .filter((c): c is PaperClientInfo => Boolean(c));
  }, [clientsQuery.data]);

  const catalogItems = useMemo<CatalogItemOption[]>(() => {
    const list: CatalogItemOption[] = [];
    for (const item of itemsQuery.data ?? []) {
      const raw = (item.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? item.title ?? "").trim();
      if (!name) continue;
      const inventory = (item as { inventory?: string | null }).inventory;
      list.push({
        id: `item-${item.sourceId}`,
        itemSourceId: item.sourceId,
        stock:
          inventory !== null && inventory !== undefined && String(inventory).trim() !== ""
            ? Number(inventory)
            : null,
        name,
        description: raw.description ? String(raw.description) : undefined,
        rate: amt(raw.unit_cost ?? item.amount ?? 0),
        currencyCode: itemCurrency(raw, item),
        ...catalogItemTax(raw, taxRowsForCatalog),
      });
    }
    for (const srv of servicesQuery.data ?? []) {
      const raw = (srv.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? srv.title ?? "").trim();
      if (!name) continue;
      list.push({
        id: `srv-${srv.sourceId}`,
        name,
        description: raw.description ? String(raw.description) : undefined,
        rate: amt(raw.rate ?? srv.amount ?? 0),
      });
    }
    return list;
  }, [itemsQuery.data, servicesQuery.data, taxRowsForCatalog]);

  const availableTaxes = useMemo<TaxOption[]>(() => {
    const rows = taxesQuery.data ?? [];
    // No built-in defaults: taxes come only from the user's configured tax records.
    const seen = new Set<string>();
    const out: TaxOption[] = [];
    for (const t of rows) {
      const raw = (t.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? t.title ?? "Tax").trim();
      const percent = amt(raw.amount ?? t.amount ?? 0);
      const key = `${name}:${percent}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: t.sourceId,
        name,
        percent,
        number: raw.number ? String(raw.number) : undefined,
        compound: Boolean((t as { compound?: unknown }).compound ?? raw.compound),
      });
    }
    return out;
  }, [taxesQuery.data]);

  const loading =
    clientsQuery.isLoading ||
    itemsQuery.isLoading ||
    servicesQuery.isLoading ||
    taxesQuery.isLoading;

  // Edit Client and Create Tax from the editor (#519).
  const updateClient = useUpdateResource<ClientRow>("clients");
  const createTax = useCreateResource<GenericRow>("taxes");
  const editorActions: Pick<PaperDocumentEditorProps, "onUpdateClient" | "onCreateTax"> = {
    onUpdateClient: async (c) => {
      if (!c.id) throw new Error("This client hasn't been saved yet.");
      const res = await updateClient.mutateAsync({
        sourceId: c.id,
        body: {
          organization: c.organization ?? "",
          firstName: c.firstName ?? "",
          lastName: c.lastName ?? "",
          email: c.email ?? "",
          phone: c.phone ?? "",
          p_street: c.street ?? "",
          p_street2: c.street2 ?? "",
          p_city: c.city ?? "",
          p_province: c.province ?? "",
          p_code: c.postalCode ?? "",
          p_country: c.country ?? "",
        },
      });
      return mapClientRowToPaperClient(res.data) ?? c;
    },
    onCreateTax: async (t) => {
      const res = await createTax.mutateAsync({
        name: t.name,
        amount: String(t.percent),
        ...(t.number ? { number: t.number } : {}),
        compound: t.compound,
      });
      const id = res.data?.sourceId;
      if (!id) throw new Error("The server didn't return the new tax.");
      return { id, name: t.name, percent: t.percent, number: t.number, compound: t.compound };
    },
  };
  return {
    editorActions,
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList: (clientsQuery.data ?? []) as ClientRow[],
    /** The document's client is still loading (wait before opening the editor on it). */
    clientLoading: clientsQuery.isLoading,
    loading,
  };
}

/** A new document's description: its first line's description, else that line's item name. */
function firstLineDescription(lines: PaperDocumentData["lines"]): string {
  const first = lines[0];
  return first ? first.description || first.name || "Item" : "";
}

/**
 * The body that saves an edited invoice or estimate. The editor has no description field, so the
 * saved description stays as it is unless it was only ever the first line's (then it follows that
 * line, as a new document's does): changing a rate no longer renames the document.
 */
export function paperDocToUpdateBody(
  doc: PaperDocumentData,
  saved: { description: unknown; lines: PaperDocumentData["lines"] | undefined },
  statusOverride?: string,
): Record<string, unknown> {
  const body = paperDocToApiBody(doc, statusOverride);
  const stored = typeof saved.description === "string" ? saved.description.trim() : "";
  if (stored && stored !== firstLineDescription(saved.lines ?? []).trim()) delete body.description;
  return body;
}

export function paperDocToApiBody(
  doc: PaperDocumentData,
  statusOverride?: string,
): Record<string, unknown> {
  const currencyCode = doc.currencyCode || defaultCurrency();
  const isProposal = doc.type === "proposal";
  const mappedLines = doc.lines.map((l) => {
    const qty = Number(l.qty) || 1;
    const unitCost = Number(l.rate) || 0;
    // In the document's currency: a KWD line keeps its fils (#460).
    const lineTotals = computeDocumentTotals([{ ...l, qty }], { currency: currencyCode });
    const baseAmount = lineTotals.subtotal;
    const amountWithTax = lineTotals.total;
    return {
      name: l.name || "Item",
      description: l.description ?? "",
      qty,
      quantity: qty,
      rate: unitCost,
      unitCost,
      // Unit costs keep up to 4 decimals (e.g. 0.333); the server rounds only the line amount.
      unit_cost: { amount: formatUnitCost(unitCost), code: currencyCode },
      amount: { amount: storedMoney(baseAmount, currencyCode), code: currencyCode },
      lineTotal: baseAmount,
      taxName1: l.taxName1 ?? null,
      taxPercent1: l.taxPercent1 ?? 0,
      taxRate1: l.taxPercent1 ?? 0,
      // taxAmountN follows the FreshBooks line convention (a percent); the rate is also in taxPercentN/taxRateN.
      taxAmount1: l.taxPercent1 ? String(l.taxPercent1) : "0",
      taxName2: l.taxName2 ?? null,
      taxPercent2: l.taxPercent2 ?? 0,
      taxRate2: l.taxPercent2 ?? 0,
      taxAmount2: l.taxPercent2 ? String(l.taxPercent2) : "0",
      totalWithTax: amountWithTax,
      // The time this line bills: a removed line releases its time on the server.
      modernTimeEntries: l.modernTimeEntries ?? [],
      // The expense this line rebills (null for none): a removed line unbills it on the server.
      expenseSourceId: l.expenseSourceId ?? null,
      ...(l.projectSourceId ? { projectSourceId: l.projectSourceId } : {}),
      // The catalog item it sells: stock moves with it once the invoice is sent.
      ...(l.itemSourceId ? { itemSourceId: l.itemSourceId } : {}),
      // Kept on save, so the line stays a late fee whatever its name says.
      ...(l.lateFee ? { lateFee: true } : {}),
    };
  });

  const firstLineDesc = firstLineDescription(doc.lines);

  return {
    clientSourceId: doc.client?.id ?? null,
    organization: doc.client?.organization ?? null,
    current_organization: doc.client?.organization ?? null,
    email: doc.client?.email ?? null,
    street: doc.client?.street ?? "",
    street2: doc.client?.street2 ?? "",
    city: doc.client?.city ?? "",
    province: doc.client?.province ?? "",
    code: doc.client?.postalCode ?? "",
    country: doc.client?.country ?? "",
    invoiceNumber: doc.documentNumber,
    estimateNumber: doc.documentNumber,
    createDate: doc.issueDate,
    dueDate: doc.dueDate,
    currencyCode,
    language: doc.language || undefined,
    poNumber: doc.poNumber ?? "",
    po_number: doc.poNumber ?? "",
    description: firstLineDesc,
    notes: doc.notes ?? "",
    terms: doc.terms ?? "",
    lines: mappedLines,
    subtotal: doc.subtotal,
    discountPercent: doc.discountPercent ?? 0,
    discount_value: String(doc.discountPercent ?? 0),
    discountAmount: doc.discountAmount ?? 0,
    // A flat discount (no percent) is saved as the discount amount; 0 with a percent.
    discountTotal: doc.discountPercent ? 0 : (doc.discountAmount ?? 0),
    taxes: doc.taxes ?? [],
    total: doc.total,
    amount: String(doc.total ?? 0),
    // Without a percent, the amount alone is a flat deposit, and 0 clears any deposit.
    depositPercent: doc.depositPercent,
    depositAmount: doc.depositAmount ?? 0,
    ...(doc.type === "invoice" ? { allowPartialPayments: doc.allowPartialPayments ?? null } : {}),
    // A payment schedule (null removes it), when the editor sent one.
    ...(doc.type === "invoice" && doc.paymentScheduleInput !== undefined
      ? { paymentSchedule: doc.paymentScheduleInput }
      : {}),
    type: doc.type ?? "invoice",
    // One schema for proposals everywhere: documentType + an array of {id,title,type,content} sections.
    documentType: isProposal
      ? "proposal"
      : doc.type === "estimate"
        ? "estimate"
        : (doc.type ?? "invoice"),
    rich_proposal: isProposal,
    proposalSections: isProposal ? (doc.proposalSections ?? []) : [],
    // Only a style chosen in the editor is saved on the document; otherwise it follows Settings → Brand Appearance.
    ...(doc.styleOverride
      ? {
          accentColor: doc.accentColor,
          fontFamily: doc.fontFamily,
          templateStyle: doc.templateStyle,
          styleOverride: true,
        }
      : {}),
    onlinePaymentsEnabled: doc.onlinePaymentsEnabled ?? true,
    paymentRemindersEnabled: doc.paymentRemindersEnabled ?? true,
    lateFeesEnabled: doc.lateFeesEnabled ?? false,
    // Only when edited in the invoice's settings panel (see PaperDocument).
    ...(doc.lateReminders !== undefined ? { lateReminders: doc.lateReminders } : {}),
    ...(doc.lateFee !== undefined ? { lateFee: doc.lateFee } : {}),
    attachments: doc.attachments ?? [],
    ...(statusOverride ? { status: statusOverride, uiStatus: statusOverride } : {}),
  };
}

// ============================ Invoice / Estimate / Proposal Paper Editors ============================

/** Wraps a save handler so a failed request shows an error toast instead of an unhandled rejection. */
/**
 * One required field's error: `check(ok, message)` clears it when ok, else shows the message on
 * the field (tied to it by Field), moves focus there and stops the save with that message.
 */
function useFieldError() {
  const [error, setError] = useState<string | null>(null);
  const check = (ok: boolean, message: string) => {
    if (ok) {
      setError(null);
      return;
    }
    setError(message);
    focusFirstInvalid();
    throw new FieldProblem(message);
  };
  return [error, check] as const;
}

function guardSave(
  toast: (msg: string, kind?: "default" | "success" | "error") => void,
  fn: () => unknown,
) {
  // true once saved, false when it wasn't (FormShell keeps asking before leaving then, #634).
  return async (): Promise<boolean> => {
    try {
      // A save that resolves false didn't save (and said why).
      return (await fn()) !== false;
    } catch (err) {
      if (err instanceof FieldProblem) return false;
      toast(
        err instanceof FormProblem ? err.message : `Couldn't save: ${errorMessage(err)}`,
        "error",
      );
      return false;
    }
  };
}

/** One inline "Add client" implementation for every editor: splits the contact name and keeps city/country. */
function useInlineClientCreator(currency?: string) {
  const createClient = useCreateResource<ClientRow>("clients");
  const toast = useToast();
  return async (c: PaperClientInfo): Promise<PaperClientInfo> => {
    const parts = (c.contactName ?? "").trim().split(/\s+/).filter(Boolean);
    const res = await createClient.mutateAsync({
      organization: c.organization,
      firstName: parts[0] ?? "",
      lastName: parts.slice(1).join(" "),
      email: c.email,
      p_city: c.city ?? "",
      p_country: c.country ?? "",
      currencyCode: currency || defaultCurrency(),
    });
    const id = res.data?.sourceId;
    if (!id) throw new Error("The server didn't return the new client.");
    toast(`Client ${c.organization || c.contactName} created`, "success");
    return { ...c, id };
  };
}

/** The invoice editor's "Add Unbilled Time & Expenses" (pages/documents/unbilled-import.tsx). */
const renderUnbilledImport: PaperDocumentEditorProps["renderUnbilledImport"] = (ctx) => (
  <UnbilledImportButton {...ctx} />
);

export function InvoiceFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  // One request id for this new invoice: Save clicked twice still makes one invoice.
  const createInvoice = useCreateResource<InvoiceRow>("invoices", { idempotent: true });
  const preselectedClientId = useNewDocumentClientId();
  const {
    editorActions,
    paperClients,
    catalogItems,
    availableTaxes,
    loading: resourcesLoading,
  } = usePaperEditorResources([preselectedClientId]);

  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);
  // Set once the draft is saved during a send attempt, so a retry doesn't create a duplicate.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const preselectedClient = useMemo(
    () =>
      preselectedClientId ? paperClients.find((c) => c.id === preselectedClientId) : undefined,
    [paperClients, preselectedClientId],
  );

  const handleCreateInlineClient = useInlineClientCreator();
  const today = useToday();
  // FreshBooks' "Make Recurring": saving makes a recurring template from this invoice instead.
  const [makeRecurring, setMakeRecurring] = useState(false);
  const businessTermsDays = useBusinessProfile().paymentTermsDays;
  const [recurring, setRecurring] = useState<TemplateSettingsValues>(() =>
    templateSettingsFrom(null, today, businessTermsDays),
  );
  const saveRecurring = useSaveRecurringTemplate();
  const [recurringClientId, setRecurringClientId] = useState<string | undefined>();
  const [recurringOnlinePayments, setRecurringOnlinePayments] = useState(true);

  const handleSaveDraft = async (doc: PaperDocumentData) => {
    if (!doc.client?.id) {
      toast("Please select or add a client before saving", "error");
      return false;
    }
    if (makeRecurring) {
      return saveRecurring(doc, recurring, null);
    }
    const body = paperDocToApiBody(doc, "draft");
    let res: Awaited<ReturnType<typeof createInvoice.mutateAsync>>;
    try {
      res = await createInvoice.mutateAsync(body);
    } catch (err) {
      toast(`Couldn't save the invoice: ${errorMessage(err)}`, "error");
      return false;
    }
    toast(`Invoice ${res.data?.invoiceNumber ?? doc.documentNumber} saved as draft`, "success");
    const id = res.data?.sourceId;
    if (id) navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: id }) });
    else navigate({ to: "/invoices" });
  };

  // Send from a new invoice: save it as a draft first, so the email's subject and the attachment
  // carry its number (the server marks it sent only after delivery).
  const handleSendInit = async (doc: PaperDocumentData) => {
    if (!doc.client?.id) {
      toast("Please select or add a client before sending", "error");
      return false;
    }
    // A recurring invoice is emailed by its template, on each issue date, as its settings say
    // ("Save it as a draft" is kept).
    if (makeRecurring) {
      return saveRecurring(doc, recurring, null);
    }
    let number = doc.documentNumber;
    if (!createdId) {
      let res: Awaited<ReturnType<typeof createInvoice.mutateAsync>>;
      try {
        res = await createInvoice.mutateAsync(paperDocToApiBody(doc, "draft"));
      } catch (err) {
        toast(`Couldn't save the invoice: ${errorMessage(err)}`, "error");
        return false;
      }
      const id = res.data?.sourceId;
      if (!id) {
        toast("The invoice could not be saved, so it can't be sent.", "error");
        return false;
      }
      setCreatedId(id);
      number = res.data?.invoiceNumber ?? number;
    }
    setPendingSendDoc({ ...doc, documentNumber: number });
  };

  return (
    <>
      <PaperDocumentEditor
        {...editorActions}
        type="invoice"
        initialData={{
          documentNumber: "",
          currencyCode: defaultCurrency(),
          client: preselectedClient,
          terms: "",
          notes: "",
        }}
        clients={paperClients}
        onSearchClients={searchPaperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={createInvoice.isPending}
        loading={resourcesLoading}
        onCancel={() => navigate({ to: "/invoices" })}
        onSaveDraft={handleSaveDraft}
        onSend={handleSendInit}
        onCreateInlineClient={handleCreateInlineClient}
        attachmentsSlot={<DocumentAttachments kind="invoice" sourceId={undefined} compact />}
        // A template bills unbilled time with its own unbilled line (Recurring Template Settings),
        // not with time imported once (#313).
        renderUnbilledImport={makeRecurring ? undefined : renderUnbilledImport}
        saveLabel={makeRecurring ? "Save Recurring Template" : undefined}
        // A template has no dates, deposit, payment schedule, partial payments, reminders or late
        // fee of its own (each invoice it makes gets the client's), so they're hidden, as in the
        // template editor, rather than shown and dropped.
        recurringTemplate={makeRecurring}
        onClientChange={setRecurringClientId}
        onOnlinePaymentsChange={setRecurringOnlinePayments}
        settingsSlot={
          <RecurringTemplateSettings
            value={recurring}
            onChange={setRecurring}
            enabled={makeRecurring}
            onToggle={setMakeRecurring}
            onlinePaymentsEnabled={recurringOnlinePayments}
            clientSourceId={recurringClientId}
          />
        }
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => {
            setPendingSendDoc(null);
            if (createdId)
              navigate({
                to: "/invoices/$invoiceId",
                params: (p) => ({ ...p, invoiceId: createdId }),
              });
          }}
          documentType="Invoice"
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          // As on the invoice page: "$100.00 USD".
          amountFormatted={moneyWithCode(
            pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          depositDue={pendingSendDoc.depositAmount}
          onSent={async (emailPayload) => {
            // Save as a draft first (once), then send. The server marks it sent only after delivery.
            let id = createdId;
            if (!id) {
              const res = await createInvoice.mutateAsync(
                paperDocToApiBody(pendingSendDoc, "draft"),
              );
              id = res.data?.sourceId ?? null;
              if (!id) throw new Error("The invoice could not be saved, so it was not sent.");
              setCreatedId(id);
            }
            const sendRes = await apiSend(
              `/api/resources/invoices/${id}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            const sentId = id;
            navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: sentId }) });
            return sendRes;
          }}
        />
      )}
    </>
  );
}

export function InvoiceEditPage() {
  const { invoiceId } = useParams({ from: "/invoices/$invoiceId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<InvoiceRow>("invoices", invoiceId);
  const updateInvoice = useUpdateResource<InvoiceRow>("invoices");
  // Saves are refused (409) if the invoice changed in another tab since this page loaded it.
  const loadedVersion = useLoadedVersion(data?.version);
  // Marks the editor saved once the Send dialog has saved the document (#599).
  const saveControl = useRef<PaperEditorSaveControl | null>(null);
  const invoiceAttachments = useDocumentAttachments("invoice", invoiceId);
  const {
    editorActions,
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList,
    clientLoading,
    loading: resourcesLoading,
  } = usePaperEditorResources([data?.data?.clientSourceId]);
  const createInlineClient = useInlineClientCreator(data?.data?.currencyCode ?? undefined);
  const today = useToday();
  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);

  // The invoice, then its client (the editor starts from the client's details).
  if (isLoading || clientLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Invoice not found"
        error={error}
        onBack={() => navigate({ to: "/invoices" })}
        backLabel="Back to invoices"
      />
    );

  const inv = data.data;
  // An archived invoice is read-only (the server refuses the save too): unarchive it first.
  if (Number(inv.visibilityState ?? 0) === 2)
    return (
      <NotFoundState
        title={`Invoice ${inv.invoiceNumber ?? inv.sourceId} is archived`}
        onBack={() =>
          navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId }) })
        }
        backLabel="Back to the invoice"
      >
        Archived invoices can&apos;t be edited. Unarchive it from the invoice page first.
      </NotFoundState>
    );
  const raw = (inv.rawJson ?? {}) as Raw;
  const matchedClientRow = clientsList.find((c) => c.sourceId === inv.clientSourceId);
  const clientInfo = mapClientRowToPaperClient(matchedClientRow, raw);
  const lines = mapRawLinesToPaperLines(raw);
  // What the invoice was saved with, so an edit that leaves the description alone keeps it.
  const saved = { description: raw.description, lines };
  // What the payments add up to (can be more than the total when overpaid).
  const paidAmount =
    inv.paidAmount != null
      ? amt(inv.paidAmount)
      : Math.max(0, amt(inv.amount) - amt(inv.outstanding ?? inv.amount));

  const initialData: Partial<PaperDocumentData> = {
    type: "invoice",
    // Lets the editor count the stock this invoice already holds (sent invoices have taken it).
    status: String((inv as { displayStatus?: string }).displayStatus ?? inv.status ?? "draft"),
    documentNumber: inv.invoiceNumber ?? inv.sourceId,
    issueDate: inv.createDate ?? today,
    dueDate: inv.dueDate ?? inv.createDate ?? today,
    poNumber: String(raw.po_number ?? raw.poNumber ?? ""),
    currencyCode: inv.currencyCode ?? defaultCurrency(),
    language: raw.language ? String(raw.language) : undefined,
    client: clientInfo,
    lines: lines.length > 0 ? lines : undefined,
    discountPercent: amt(raw.discountPercent ?? raw.discount_value ?? 0),
    // A flat discount: the stored discount, used when there is no percent.
    discountAmount: Math.abs(amt(inv.discountTotal ?? 0)) || undefined,
    paymentScheduleInput: invoicePaymentSchedule(raw),
    depositPercent: amt(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent ?? 0),
    depositAmount: amt(raw.depositAmount ?? raw.deposit_amount ?? 0),
    amountPaid: paidAmount,
    notes: String(raw.notes ?? ""),
    terms: String(raw.terms ?? ""),
    ...documentStyle(raw),
    onlinePaymentsEnabled:
      raw.onlinePaymentsEnabled !== undefined ? Boolean(raw.onlinePaymentsEnabled) : true,
    paymentRemindersEnabled:
      raw.paymentRemindersEnabled !== undefined ? Boolean(raw.paymentRemindersEnabled) : true,
    lateFeesEnabled: Boolean(raw.lateFeesEnabled),
    lateReminders: normalizeReminders(inv.lateRemindersJson),
    lateFee: normalizeLateFee(inv.lateFeeJson),
    allowPartialPayments:
      typeof raw.allowPartialPayments === "boolean" ? raw.allowPartialPayments : null,
    attachments: Array.isArray(raw.attachments)
      ? (raw.attachments as Array<{ name: string; size?: string }>)
      : [],
  };

  // Replaces the edit form in the history: Back from the saved invoice goes to the list, not
  // to the form again (QA R6 bug 5).
  const back = () =>
    navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId }), replace: true });
  // Who Send To… addresses: the client picked in the editor, from the client list (the editor can
  // open before the list arrives, so its own copy may have no email), as on the invoice page.
  const sendClient = (doc: PaperDocumentData): PaperClientInfo | undefined => {
    const id = doc.client?.id ?? inv.clientSourceId ?? undefined;
    const row = clientsList.find((c) => c.sourceId === id);
    const fromList = row ? mapClientRowToPaperClient(row, raw) : undefined;
    return fromList
      ? { ...doc.client, ...fromList, email: fromList.email || doc.client?.email }
      : doc.client;
  };

  const handleSave = async (doc: PaperDocumentData) => {
    const body = paperDocToUpdateBody(doc, saved);
    try {
      await updateInvoice.mutateAsync({
        sourceId: invoiceId,
        body,
        expectedVersion: loadedVersion.current,
      });
    } catch (err) {
      toast(`Couldn't save the invoice: ${errorMessage(err)}`, "error");
      return false;
    }
    toast(`Invoice ${doc.documentNumber} updated`, "success");
    back();
  };

  return (
    <>
      <PaperDocumentEditor
        {...editorActions}
        type="invoice"
        mode="edit"
        initialData={initialData}
        clients={paperClients}
        onSearchClients={searchPaperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={updateInvoice.isPending}
        loading={resourcesLoading}
        onCancel={back}
        onSaveDraft={handleSave}
        // Only opens the Send dialog: nothing is saved until the email goes (#599).
        onSend={(doc) => {
          setPendingSendDoc(doc);
          return false;
        }}
        saveControl={saveControl}
        onCreateInlineClient={createInlineClient}
        attachmentsSlot={<DocumentAttachments kind="invoice" sourceId={invoiceId} compact />}
        renderUnbilledImport={renderUnbilledImport}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => setPendingSendDoc(null)}
          documentType="Invoice"
          attachmentCount={invoiceAttachments.data?.length ?? 0}
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={sendClient(pendingSendDoc)?.email ?? ""}
          clientSourceId={sendClient(pendingSendDoc)?.id}
          recipientName={emailGreetingName(sendClient(pendingSendDoc))}
          language={sendClient(pendingSendDoc)?.language}
          // As on the invoice page: "$100.00 USD".
          amountFormatted={moneyWithCode(
            pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          depositDue={Math.max(
            0,
            (pendingSendDoc.depositAmount ?? 0) - (pendingSendDoc.amountPaid ?? 0),
          )}
          onSent={async (emailPayload) => {
            await updateInvoice.mutateAsync({
              sourceId: invoiceId,
              body: paperDocToUpdateBody(pendingSendDoc, saved),
              expectedVersion: loadedVersion.current,
            });
            saveControl.current?.markSaved();
            const sendRes = await apiSend(
              `/api/resources/invoices/${invoiceId}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            back();
            return sendRes;
          }}
        />
      )}
    </>
  );
}

/**
 * Saves a recurring template from the invoice editor: creates it (`existing` null) or updates it.
 * A new template whose first issue date is today issues that invoice right away, as FreshBooks
 * does, and opens it; otherwise it goes back to the template list.
 */
function useSaveRecurringTemplate() {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const today = useToday();
  // One id per form: a repeated create (Save clicked twice) makes one template.
  const [requestId] = useState(() =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  );
  return async (
    doc: PaperDocumentData,
    settings: TemplateSettingsValues,
    existing: {
      sourceId: string;
      createDate?: string | null;
      occurrences?: number | null;
      nextDate?: string | null;
      description?: string | null;
    } | null,
    /** The version the edit form loaded: the save is refused (409) if it changed since. */
    expectedVersion?: string,
  ): Promise<boolean> => {
    if (!doc.client?.id) {
      toast("Please select or add a client before saving", "error");
      return false;
    }
    const problem =
      scheduleProblem(settings.schedule, "invoice", Number(existing?.occurrences ?? 0)) ??
      templateSettingsProblem(settings) ??
      pastNextDateProblem(settings.schedule.nextDate, today, existing?.nextDate);
    if (problem) {
      toast(problem, "error");
      return false;
    }
    const invoiceBody = paperDocToApiBody(doc);
    const imported = splitImportedUnbilled(invoiceBody.lines);
    const body = templateBody(invoiceBody, settings, {
      createDate: existing?.createDate || today,
      occurrences: Number(existing?.occurrences ?? 0),
      isNew: !existing,
      description: existing?.description,
    });
    if (imported.time || imported.expenses)
      toast(
        "Imported unbilled time and expenses are billed once, so they aren't kept on the template. Its unbilled time and expenses line bills new ones on each invoice.",
      );
    try {
      const res = existing
        ? await apiSend<{ data: { sourceId: string } }>(
            `/api/resources/recurringProfiles/${encodeURIComponent(existing.sourceId)}`,
            "PUT",
            expectedVersion ? { ...body, [EXPECTED_VERSION_KEY]: expectedVersion } : body,
          )
        : await apiSend<{ data: { sourceId: string } }>(
            "/api/resources/recurringProfiles",
            "POST",
            { ...body, [CLIENT_REQUEST_ID_KEY]: requestId },
          );
      qc.invalidateQueries({ queryKey: ["resources", "recurringProfiles"] });
      qc.invalidateQueries({ queryKey: ["resource", "recurringProfiles"] });
      const id = res.data?.sourceId;
      // Only a template that starts today issues now (a past date is refused above). The schedule
      // may already have issued it in the meantime: that is the same invoice, not a second one.
      if (!existing && id && String(body.nextDate) === today) {
        let run: GenerateNowResult;
        try {
          run = await apiSend<GenerateNowResult>(
            `/api/resources/recurringProfiles/${encodeURIComponent(id)}/actions/generate_now`,
            "POST",
            {},
          );
        } catch (err) {
          if ((err as { status?: number })?.status !== 409) throw err;
          // The scheduler issued today's invoice between the save and this call (#574): the 409
          // names it, so the editor opens it as if it had issued it itself.
          const issued = (err as { body?: { invoiceSourceId?: unknown; sent?: unknown } }).body;
          if (typeof issued?.invoiceSourceId !== "string") {
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            toast("Recurring template created. Today's invoice has been issued.", "success");
            navigate({ to: "/recurring-templates" });
            return true;
          }
          run = { invoiceSourceId: issued.invoiceSourceId, sent: issued.sent === true };
        }
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
        const { message, tone } = generateNowMessage(run);
        toast(`Recurring template created. ${message}`, tone);
        const invoiceId = run.invoiceSourceId;
        if (invoiceId) {
          navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId }) });
          return true;
        }
      } else {
        toast(existing ? "Recurring template updated" : "Recurring template created", "success");
      }
      navigate({ to: "/recurring-templates" });
      return true;
    } catch (err) {
      toast(`Couldn't save the template: ${errorMessage(err)}`, "error");
      // Nothing was saved: the editor keeps asking before leaving (trackSave).
      return false;
    }
  };
}

function withCurrency(
  client: PaperClientInfo | undefined,
  currencyCode: string | null | undefined,
): PaperClientInfo | undefined {
  return client && currencyCode ? { ...client, currencyCode } : client;
}

/** A stored recurring template, as the editor reads it. */
export type RecurringTemplateRow = {
  sourceId: string;
  profileNumber?: string | null;
  clientSourceId?: string | null;
  currencyCode?: string | null;
  createDate?: string | null;
  nextDate?: string | null;
  frequency?: string | null;
  occurrences?: number | null;
  totalOccurrences?: number | null;
  sendEmail?: boolean | null;
  includePdf?: boolean | null;
  autoBill?: boolean | null;
  status?: string | null;
  description?: string | null;
  notes?: string | null;
  terms?: string | null;
  poNumber?: string | null;
  discountValue?: string | null;
  discountTotal?: string | null;
  linesJson?: unknown;
  rawJson?: Raw | null;
};

/** What the template editor starts from for a stored template (tested in template-save.test.ts). */
export function templateEditorData(
  tpl: RecurringTemplateRow,
  clientRow: ClientRow | undefined,
): Partial<PaperDocumentData> {
  const raw = (tpl.rawJson ?? {}) as Raw;
  const lines = mapRawLinesToPaperLines({
    lines: Array.isArray(tpl.linesJson) ? tpl.linesJson : raw.lines,
  });
  return {
    type: "invoice",
    documentNumber: tpl.profileNumber ?? tpl.sourceId,
    poNumber: tpl.poNumber ?? String(raw.po_number ?? ""),
    currencyCode: tpl.currencyCode ?? defaultCurrency(),
    client: mapClientRowToPaperClient(clientRow, { customerid: tpl.clientSourceId }),
    lines: lines.length > 0 ? lines : undefined,
    discountPercent: amt(tpl.discountValue ?? raw.discount_value ?? 0),
    discountAmount: Math.abs(amt(tpl.discountTotal ?? 0)) || undefined,
    notes: tpl.notes ?? String(raw.notes ?? ""),
    terms: tpl.terms ?? String(raw.terms ?? ""),
    onlinePaymentsEnabled: raw.onlinePaymentsEnabled !== false,
  };
}

/**
 * New and Edit Recurring Template: the invoice editor, with the template's schedule and delivery in
 * its settings panel. `/recurring-templates/new?fromInvoice=` starts from an invoice ("Make
 * Recurring" on an invoice or its duplicate).
 */
function RecurringTemplateEditor({ templateId }: { templateId?: string }) {
  const navigate = useNavigate();
  const today = useToday();
  const business = useBusinessProfile();
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const fromInvoiceId =
    !templateId && typeof search.fromInvoice === "string" ? search.fromInvoice : undefined;
  const preselectedClientId = useNewDocumentClientId();
  const template = useResource<RecurringTemplateRow>("recurringProfiles", templateId);
  const fromInvoice = useResource<InvoiceRow>("invoices", fromInvoiceId);
  const {
    editorActions,
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList,
    loading: resourcesLoading,
  } = usePaperEditorResources([
    template.data?.data?.clientSourceId,
    fromInvoice.data?.data?.clientSourceId,
    preselectedClientId,
  ]);
  const createInlineClient = useInlineClientCreator();
  const save = useSaveRecurringTemplate();
  const [saving, setSaving] = useState(false);
  const tpl = template.data?.data;
  const loadedVersion = useLoadedVersion(template.data?.version);
  const [clientId, setClientId] = useState<string | undefined>();
  const [onlinePayments, setOnlinePayments] = useState(true);
  const [settings, setSettings] = useState<TemplateSettingsValues | null>(null);
  // A new template is due on its client's payment terms, else the business's (#735).
  const businessTermsDays = business.paymentTermsDays;
  const termsDays =
    paperClients.find((c) => c.id === (clientId ?? preselectedClientId))?.paymentTermsDays ??
    businessTermsDays;
  const effectiveSettings = settings ?? templateSettingsFrom(tpl, today, termsDays);

  if ((templateId && template.isLoading) || (fromInvoiceId && fromInvoice.isLoading))
    return <Loading />;
  if (templateId && !tpl)
    return (
      <NotFoundState
        title="Recurring template not found"
        error={template.error}
        onBack={() => navigate({ to: "/recurring-templates" })}
        backLabel="Back to recurring templates"
      />
    );

  let initialData: Partial<PaperDocumentData>;
  if (tpl) {
    initialData = templateEditorData(
      tpl,
      clientsList.find((c) => c.sourceId === tpl.clientSourceId),
    );
  } else if (fromInvoice.data?.data) {
    const inv = fromInvoice.data.data;
    const raw = (inv.rawJson ?? {}) as Raw;
    const clientRow = clientsList.find((c) => c.sourceId === inv.clientSourceId);
    // Late fee lines belong to that invoice, not to the ones the template will make.
    const lines = mapRawLinesToPaperLines(raw)
      .filter((l) => !l.lateFee)
      .map((l) => ({ ...l, modernTimeEntries: [], expenseSourceId: undefined }));
    initialData = {
      type: "invoice",
      documentNumber: "",
      poNumber: String(raw.po_number ?? raw.poNumber ?? ""),
      currencyCode: inv.currencyCode ?? defaultCurrency(),
      // A new editor starts in its client's currency: the invoice's own currency wins here (#313).
      client: withCurrency(mapClientRowToPaperClient(clientRow, raw), inv.currencyCode),
      lines: lines.length > 0 ? lines : undefined,
      discountPercent: amt(raw.discountPercent ?? raw.discount_value ?? 0),
      discountAmount: Math.abs(amt(inv.discountTotal ?? 0)) || undefined,
      notes: String(raw.notes ?? ""),
      terms: String(raw.terms ?? ""),
      onlinePaymentsEnabled: raw.onlinePaymentsEnabled !== false,
    };
  } else {
    initialData = {
      type: "invoice",
      documentNumber: "",
      currencyCode: defaultCurrency(),
      client: preselectedClientId
        ? paperClients.find((c) => c.id === preselectedClientId)
        : undefined,
      notes: "",
      terms: "",
    };
  }

  const onSave = async (doc: PaperDocumentData) => {
    setSaving(true);
    try {
      // false when nothing was saved, so leaving still asks (trackSave).
      return await save(doc, effectiveSettings, tpl ?? null, loadedVersion.current);
    } finally {
      setSaving(false);
    }
  };

  return (
    <PaperDocumentEditor
      {...editorActions}
      // Remount once the template, the invoice or the clients arrive, so the editor starts from them.
      key={`${tpl?.sourceId ?? fromInvoiceId ?? "new"}-${clientsList.length > 0}`}
      type="invoice"
      mode={tpl ? "edit" : "new"}
      heading={
        tpl ? `Edit Recurring Template ${tpl.profileNumber ?? ""}`.trim() : "New Recurring Template"
      }
      recurringTemplate
      saveLabel="Save Recurring Template"
      initialData={initialData}
      clients={paperClients}
      onSearchClients={searchPaperClients}
      catalogItems={catalogItems}
      availableTaxes={availableTaxes}
      saving={saving}
      loading={resourcesLoading}
      onCancel={() => navigate({ to: "/recurring-templates" })}
      onSaveDraft={onSave}
      onSend={onSave}
      onCreateInlineClient={createInlineClient}
      onClientChange={setClientId}
      onOnlinePaymentsChange={setOnlinePayments}
      settingsSlot={
        <RecurringTemplateSettings
          value={effectiveSettings}
          onChange={setSettings}
          onlinePaymentsEnabled={onlinePayments}
          showStatus={Boolean(tpl)}
          clientSourceId={clientId}
          templateSourceId={tpl?.sourceId}
        />
      }
    />
  );
}

export function RecurringTemplateFormPage() {
  return <RecurringTemplateEditor />;
}

export function RecurringTemplateEditPage() {
  const { templateId } = useParams({ from: "/recurring-templates/$templateId/edit" });
  return (
    <>
      <RecurringTemplateEditor templateId={templateId} />
      <LinkedAgreements
        filter={{ recurringProfileSourceId: templateId }}
        note={(r) =>
          r.onSignedActivateRecurring
            ? r.status === "completed"
              ? "this template was activated when it was signed"
              : "this template is activated when it's signed"
            : null
        }
      />
    </>
  );
}

/**
 * What a new estimate starts from when it is made from a recent one (Create from Recent…): what
 * Duplicate copies (lines, taxes, discount, PO, deposit, notes, terms, style), with a new number and
 * today's date (tested in estimate-from-recent.test.ts).
 */
export function estimateCopyEditorData(
  est: EstimateRow,
  clientRow: ClientRow | undefined,
): Partial<PaperDocumentData> {
  const raw = (est.rawJson ?? {}) as Raw;
  const copied = copiedDocumentFields(est, raw);
  const lines = mapRawLinesToPaperLines({ lines: copyLines(raw.lines) });
  const proposal =
    raw.documentType === "proposal" ||
    Boolean(raw.rich_proposal) ||
    (Array.isArray(raw.proposalSections) && raw.proposalSections.length > 0);
  return {
    type: proposal ? "proposal" : "estimate",
    documentNumber: "",
    poNumber: String(copied.poNumber ?? ""),
    currencyCode: est.currencyCode ?? defaultCurrency(),
    client: withCurrency(mapClientRowToPaperClient(clientRow, raw), est.currencyCode),
    lines: lines.length > 0 ? lines : undefined,
    discountPercent: amt(copied.discountValue ?? 0),
    discountAmount: amt(copied.discountTotal ?? 0) || undefined,
    depositPercent: amt(copied.depositPercent ?? 0),
    depositAmount: amt(copied.depositAmount ?? 0),
    notes: String(raw.notes ?? ""),
    terms: String(raw.terms ?? ""),
    proposalSections: Array.isArray(raw.proposalSections)
      ? (raw.proposalSections as PaperProposalSection[])
      : undefined,
    ...documentStyle(raw),
  };
}

export function EstimateFormPage() {
  const w = useEstimateWording();
  const navigate = useNavigate();
  const toast = useToast();
  // One request id for this new estimate: Save clicked twice still makes one estimate.
  const createEstimate = useCreateResource<EstimateRow>("estimates", { idempotent: true });
  const preselectedClientId = useNewDocumentClientId();
  // Create from Recent… (`?from=<estimate>`) starts from a recent estimate (#515).
  const fromId = clientIdParam((useSearch({ strict: false }) as Record<string, unknown>).from);
  const fromEstimate = useResource<EstimateRow>("estimates", fromId);
  const source = fromEstimate.data?.data;
  // Terms are remembered from the last estimate created (FreshBooks; #516).
  const lastEstimate = useQuery({
    queryKey: ["estimates", "recent", 1],
    queryFn: () => apiGet<{ data: EstimateRow[] }>("/api/estimates/recent?limit=1"),
    enabled: !fromId,
    // Read fresh each time, so the estimate saved a moment ago counts.
    gcTime: 0,
  });
  const rememberedTerms = String((lastEstimate.data?.data[0]?.rawJson as Raw)?.terms ?? "");
  const {
    editorActions,
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList,
    clientLoading,
    loading: resourcesLoading,
  } = usePaperEditorResources([preselectedClientId, source?.clientSourceId]);
  const createInlineClient = useInlineClientCreator();
  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);
  // Set once the draft is saved during a send attempt, so a retry doesn't create a duplicate.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const isProposalQuery = useMemo(() => {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search);
    return (
      params.get("type") === "proposal" ||
      params.get("richProposal") === "true" ||
      params.get("defaultSections") === "true"
    );
  }, []);

  const preselectedClient = useMemo(
    () =>
      preselectedClientId ? paperClients.find((c) => c.id === preselectedClientId) : undefined,
    [paperClients, preselectedClientId],
  );

  const handleSaveDraft = async (doc: PaperDocumentData) => {
    if (!doc.client?.id) {
      toast("Please select or add a client before saving", "error");
      return false;
    }
    const body = paperDocToApiBody(doc, "draft");
    let res: Awaited<ReturnType<typeof createEstimate.mutateAsync>>;
    try {
      res = await createEstimate.mutateAsync(body);
    } catch (err) {
      toast(
        `Couldn't save the ${doc.type === "proposal" ? "proposal" : w("estimate")}: ${errorMessage(err)}`,
        "error",
      );
      return false;
    }
    toast(
      `${doc.type === "proposal" ? "Proposal" : w("Estimate")} ${res.data?.estimateNumber ?? doc.documentNumber} saved`,
      "success",
    );
    const id = res.data?.sourceId;
    if (id) navigate({ to: "/estimates/$estimateId", params: (p) => ({ ...p, estimateId: id }) });
    else navigate({ to: "/estimates" });
  };

  if (fromId ? fromEstimate.isLoading || clientLoading : lastEstimate.isLoading) return <Loading />;
  const initialData: Partial<PaperDocumentData> = source
    ? estimateCopyEditorData(
        source,
        clientsList.find((c) => c.sourceId === source.clientSourceId),
      )
    : {
        type: isProposalQuery ? "proposal" : "estimate",
        documentNumber: "",
        currencyCode: defaultCurrency(),
        client: preselectedClient,
        terms: rememberedTerms,
        notes: "",
      };
  const docType = initialData.type === "proposal" ? "proposal" : "estimate";

  return (
    <>
      <PaperDocumentEditor
        {...editorActions}
        key={fromId ?? "new"}
        type={docType}
        initialData={initialData}
        clients={paperClients}
        onSearchClients={searchPaperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={createEstimate.isPending}
        loading={resourcesLoading}
        onCancel={() => navigate({ to: "/estimates" })}
        onSaveDraft={handleSaveDraft}
        attachmentsSlot={<DocumentAttachments kind="estimate" sourceId={undefined} compact />}
        onSend={async (doc) => {
          if (!doc.client?.id) {
            toast("Please select or add a client before sending", "error");
            return false;
          }
          // Saved as a draft first, so the email's subject and attachment carry its number.
          let number = doc.documentNumber;
          if (!createdId) {
            const label = doc.type === "proposal" ? "proposal" : w("estimate");
            let res: Awaited<ReturnType<typeof createEstimate.mutateAsync>>;
            try {
              res = await createEstimate.mutateAsync(paperDocToApiBody(doc, "draft"));
            } catch (err) {
              toast(`Couldn't save the ${label}: ${errorMessage(err)}`, "error");
              return false;
            }
            const id = res.data?.sourceId;
            if (!id) {
              toast(`The ${label} could not be saved, so it can't be sent.`, "error");
              return false;
            }
            setCreatedId(id);
            number = res.data?.estimateNumber ?? number;
          }
          setPendingSendDoc({ ...doc, documentNumber: number });
        }}
        onCreateInlineClient={createInlineClient}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => {
            setPendingSendDoc(null);
            if (createdId)
              navigate({
                to: "/estimates/$estimateId",
                params: (p) => ({ ...p, estimateId: createdId }),
              });
          }}
          documentType={pendingSendDoc.type === "proposal" ? "Proposal" : "Estimate"}
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          amountFormatted={money(
            pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          onSent={async (emailPayload) => {
            // Save as a draft first (once), then send. The server marks it sent only after delivery.
            let id = createdId;
            if (!id) {
              const res = await createEstimate.mutateAsync(
                paperDocToApiBody(pendingSendDoc, "draft"),
              );
              id = res.data?.sourceId ?? null;
              if (!id) throw new Error("The document could not be saved, so it was not sent.");
              setCreatedId(id);
            }
            const sendRes = await apiSend(
              `/api/resources/estimates/${id}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            const sentId = id;
            navigate({
              to: "/estimates/$estimateId",
              params: (p) => ({ ...p, estimateId: sentId }),
            });
            return sendRes;
          }}
        />
      )}
    </>
  );
}

export function EstimateEditPage() {
  const w = useEstimateWording();
  const { estimateId } = useParams({ from: "/estimates/$estimateId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<EstimateRow>("estimates", estimateId);
  const updateEstimate = useUpdateResource<EstimateRow>("estimates");
  // Saves are refused (409) if the estimate changed in another tab since this page loaded it.
  const loadedVersion = useLoadedVersion(data?.version);
  // Marks the editor saved once the Send dialog has saved the document (#599).
  const saveControl = useRef<PaperEditorSaveControl | null>(null);
  const estimateAttachments = useDocumentAttachments("estimate", estimateId);
  const {
    editorActions,
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList,
    clientLoading,
    loading: resourcesLoading,
  } = usePaperEditorResources([data?.data?.clientSourceId]);
  const createInlineClient = useInlineClientCreator(data?.data?.currencyCode ?? undefined);
  const today = useToday();
  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);

  // The estimate, then its client (the editor starts from the client's details).
  if (isLoading || clientLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title={w("Estimate not found")}
        error={error}
        onBack={() => navigate({ to: "/estimates" })}
        backLabel={w("Back to estimates")}
      />
    );

  const est = data.data;
  const raw = (est.rawJson ?? {}) as Raw;
  const matchedClientRow = clientsList.find((c) => c.sourceId === est.clientSourceId);
  const clientInfo = mapClientRowToPaperClient(matchedClientRow, raw);
  const lines = mapRawLinesToPaperLines(raw);
  // What the estimate was saved with, so an edit that leaves the description alone keeps it.
  const saved = { description: raw.description, lines };
  const isProposal = Boolean(
    raw.documentType === "proposal" ||
    raw.rich_proposal ||
    raw.type === "proposal" ||
    (Array.isArray(raw.proposalSections) && raw.proposalSections.length > 0),
  );

  const initialData: Partial<PaperDocumentData> = {
    type: isProposal ? "proposal" : "estimate",
    documentNumber: est.estimateNumber ?? est.sourceId,
    issueDate: est.createDate ?? today,
    // Valid Until as saved (#509); an estimate saved without one shows none.
    dueDate: String(raw.dueDate ?? raw.due_date ?? ""),
    poNumber: String(raw.po_number ?? raw.poNumber ?? ""),
    currencyCode: est.currencyCode ?? defaultCurrency(),
    language: raw.language ? String(raw.language) : undefined,
    client: clientInfo,
    lines: lines.length > 0 ? lines : undefined,
    discountPercent: amt(raw.discountPercent ?? raw.discount_value ?? 0),
    discountAmount: Math.abs(amt(est.discountTotal ?? 0)) || undefined,
    depositPercent: amt(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent ?? 0),
    depositAmount: amt(raw.depositAmount ?? raw.deposit_amount ?? 0),
    notes: String(raw.notes ?? ""),
    terms: String(raw.terms ?? ""),
    proposalSections: Array.isArray(raw.proposalSections)
      ? (raw.proposalSections as PaperProposalSection[])
      : undefined,
    ...documentStyle(raw),
    onlinePaymentsEnabled:
      raw.onlinePaymentsEnabled !== undefined ? Boolean(raw.onlinePaymentsEnabled) : true,
    paymentRemindersEnabled:
      raw.paymentRemindersEnabled !== undefined ? Boolean(raw.paymentRemindersEnabled) : true,
    lateFeesEnabled: Boolean(raw.lateFeesEnabled),
    attachments: Array.isArray(raw.attachments)
      ? (raw.attachments as Array<{ name: string; size?: string }>)
      : [],
  };

  const back = () =>
    navigate({ to: "/estimates/$estimateId", params: (p) => ({ ...p, estimateId }) });

  // An accepted estimate whose lines or total change goes back to Sent (#509): say so first.
  const confirmReoffer = (doc: PaperDocumentData) =>
    !isAcceptedNotInvoiced(est) ||
    !estimateOfferChanged({ lines, total: est.amount }, { lines: doc.lines, total: doc.total }) ||
    window.confirm(REOFFER_CONFIRM);

  // A converted estimate is what its invoice billed (#509): the server refuses line and total changes.
  const convertedChange = (doc: PaperDocumentData) => {
    if (!est.invoiced) return false;
    if (!estimateOfferChanged({ lines, total: est.amount }, { lines: doc.lines, total: doc.total }))
      return false;
    toast(w(CONVERTED_ESTIMATE_LOCKED), "error");
    return true;
  };

  const handleSave = async (doc: PaperDocumentData) => {
    if (convertedChange(doc) || !confirmReoffer(doc)) return false;
    const body = paperDocToUpdateBody(doc, saved);
    try {
      await updateEstimate.mutateAsync({
        sourceId: estimateId,
        body,
        expectedVersion: loadedVersion.current,
      });
    } catch (err) {
      toast(
        `Couldn't save the ${doc.type === "proposal" ? "proposal" : w("estimate")}: ${errorMessage(err)}`,
        "error",
      );
      return false;
    }
    toast(
      `${doc.type === "proposal" ? "Proposal" : w("Estimate")} ${doc.documentNumber} saved`,
      "success",
    );
    back();
  };

  return (
    <>
      <PaperDocumentEditor
        {...editorActions}
        type={isProposal ? "proposal" : "estimate"}
        mode="edit"
        // The lines are read-only, with the reason (#528); the server refuses the change anyway.
        linesLockedReason={est.invoiced ? w(CONVERTED_ESTIMATE_LOCKED) : undefined}
        initialData={initialData}
        clients={paperClients}
        onSearchClients={searchPaperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={updateEstimate.isPending}
        loading={resourcesLoading}
        onCancel={back}
        onSaveDraft={handleSave}
        onSend={(doc) => {
          if (convertedChange(doc) || !confirmReoffer(doc)) return false;
          // Only opens the Send dialog: nothing is saved until the email goes (#599).
          setPendingSendDoc(doc);
          return false;
        }}
        saveControl={saveControl}
        onCreateInlineClient={createInlineClient}
        attachmentsSlot={<DocumentAttachments kind="estimate" sourceId={estimateId} compact />}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => setPendingSendDoc(null)}
          documentType={pendingSendDoc.type === "proposal" ? "Proposal" : "Estimate"}
          attachmentCount={estimateAttachments.data?.length ?? 0}
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          amountFormatted={money(
            pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          onSent={async (emailPayload) => {
            await updateEstimate.mutateAsync({
              sourceId: estimateId,
              body: paperDocToUpdateBody(pendingSendDoc, saved),
              expectedVersion: loadedVersion.current,
            });
            saveControl.current?.markSaved();
            const sendRes = await apiSend(
              `/api/resources/estimates/${estimateId}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            back();
            return sendRes;
          }}
        />
      )}
    </>
  );
}

// ============================ Rich Client Form (Billing, Shipping, Secondary Contacts, VAT, Settings) ============================

export type SecondaryContact = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
};

export type ClientValues = {
  firstName: string;
  lastName: string;
  organization: string;
  email: string;
  phone: string;
  mobilePhone: string;
  currencyCode: string;
  language: string;
  // Billing Address
  p_street: string;
  p_street2: string;
  p_city: string;
  p_province: string;
  p_code: string;
  p_country: string;
  // Shipping Address
  shippingSameAsBilling: boolean;
  s_street: string;
  s_street2: string;
  s_city: string;
  s_province: string;
  s_code: string;
  s_country: string;
  // Secondary Contacts
  contacts: SecondaryContact[];
  // Tax / VAT & Settings
  vatName: string;
  vatNumber: string;
  allowLateFees: boolean;
  lateFeePercent: string;
  allowLateNotifications: boolean;
  allowEmailIncludePdf: boolean;
  note: string;
  /** The client's own reminders and late fee; null = Settings → Reminders (src/server/reminders). */
  lateReminders: LateReminder[] | null;
  lateFee: LateFee | null;
  /** The client's own payment terms in days; "" uses Settings → Invoices (#735). */
  paymentTermsDays: string;
  /** Sent only when changed: saving a client's reminders also updates their unpaid invoices. */
  lateTouched: { reminders: boolean; fee: boolean };
};

const emptyClient: ClientValues = {
  firstName: "",
  lastName: "",
  organization: "",
  email: "",
  phone: "",
  mobilePhone: "",
  currencyCode: "",
  language: "en",
  p_street: "",
  p_street2: "",
  p_city: "",
  p_province: "",
  p_code: "",
  p_country: "",
  shippingSameAsBilling: true,
  s_street: "",
  s_street2: "",
  s_city: "",
  s_province: "",
  s_code: "",
  s_country: "",
  contacts: [],
  vatName: "VAT / Tax ID",
  vatNumber: "",
  allowLateFees: false,
  lateFeePercent: "",
  allowLateNotifications: false,
  allowEmailIncludePdf: true,
  note: "",
  lateReminders: null,
  lateFee: null,
  paymentTermsDays: "",
  lateTouched: { reminders: false, fee: false },
};

export type ClientFormErrors = { name?: string; email?: string; paymentTermsDays?: string };

/**
 * What's wrong with the client form before it's saved: it needs a name (a person or a company, as
 * in FreshBooks) and, when an email is typed, a valid one. Keys are the fields the message is on.
 */
export function clientFormErrors(v: ClientValues): ClientFormErrors {
  const errors: ClientFormErrors = {};
  if (!v.firstName.trim() && !v.lastName.trim() && !v.organization.trim())
    errors.name = "Enter the client's name or company name.";
  if (v.email.trim() && !isValidEmail(v.email))
    errors.email = "Enter a valid email address, like jane@example.com.";
  if (v.paymentTermsDays.trim() && normalizePaymentTermsDays(v.paymentTermsDays) === null)
    errors.paymentTermsDays =
      "Payment terms must be a whole number of days from 0 (due on receipt) to 365.";
  return errors;
}

function ClientForm({
  initial,
  title,
  saving,
  onSubmit,
  onCancel,
}: {
  initial: ClientValues;
  title: string;
  saving: boolean;
  onSubmit: (v: ClientValues) => void | boolean | Promise<void | boolean>;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [f, setF] = useState<ClientValues>(initial);
  const [errors, setErrors] = useState<ClientFormErrors>({});
  const businessTermsDays = useBusinessProfile().paymentTermsDays;
  const set =
    <K extends keyof ClientValues>(k: K) =>
    (v: ClientValues[K]) =>
      setF((s) => ({ ...s, [k]: v }));

  const addSecondaryContact = () => {
    setF((s) => ({
      ...s,
      contacts: [
        ...s.contacts,
        { id: `contact-${Date.now()}`, firstName: "", lastName: "", email: "", phone: "" },
      ],
    }));
  };

  const updateSecondaryContact = (idx: number, patch: Partial<SecondaryContact>) => {
    setF((s) => ({
      ...s,
      contacts: s.contacts.map((c, i) => (i === idx ? { ...c, ...patch } : c)),
    }));
  };

  const removeSecondaryContact = (idx: number) => {
    setF((s) => ({
      ...s,
      contacts: s.contacts.filter((_, i) => i !== idx),
    }));
  };

  return (
    <FormShell
      unsavedValues={f}
      title={title}
      onCancel={onCancel}
      onSave={guardSave(toast, () => {
        const found = clientFormErrors(f);
        setErrors(found);
        const first = found.name ?? found.email ?? found.paymentTermsDays;
        if (first) {
          focusFirstInvalid();
          throw new FieldProblem(first);
        }
        return onSubmit(f);
      })}
      saving={saving}
      saveLabel="Save Client"
    >
      <div
        className="form-two-col"
        style={{
          gap: 24,
          alignItems: "start",
        }}
      >
        {/* Left Column: Primary Info, Contacts, Addresses, Notes */}
        <div style={{ display: "grid", gap: 24 }}>
          <div>
            <h2 style={{ margin: "0 0 14px", fontSize: 16, color: "var(--ui-navy)" }}>
              Basic Information
            </h2>
            <div className="form-grid">
              <TextField
                label="First Name"
                value={f.firstName}
                onChange={set("firstName")}
                placeholder="Jane"
                error={errors.name}
              />
              <TextField
                label="Last Name"
                value={f.lastName}
                onChange={set("lastName")}
                placeholder="Doe"
              />
              <TextField
                label="Company / Organization Name"
                value={f.organization}
                onChange={set("organization")}
                full
                placeholder="e.g. Acme Inc."
              />
              <TextField
                label="Email Address"
                value={f.email}
                onChange={set("email")}
                type="email"
                placeholder="billing@example.com"
                error={errors.email}
              />
              <TextField
                label="Work Phone Number"
                value={f.phone}
                onChange={set("phone")}
                placeholder="+1 (555) 234-5678"
              />
              <TextField
                label="Mobile Phone"
                value={f.mobilePhone}
                onChange={set("mobilePhone")}
                placeholder="Optional"
              />
            </div>

            {/* Secondary Contacts */}
            <div style={{ marginTop: 16 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 10,
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-muted)" }}>
                  Secondary Contacts ({f.contacts.length})
                </span>
                <button type="button" className="btn sm" onClick={addSecondaryContact}>
                  <UserPlus size={14} /> Add Contact
                </button>
              </div>
              {f.contacts.length > 0 && (
                <div style={{ display: "grid", gap: 10 }}>
                  {f.contacts.map((ct, idx) => (
                    <div
                      key={ct.id}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr 1.4fr 1fr auto",
                        gap: 8,
                        padding: 10,
                        background: "var(--surface-subtle)",
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        alignItems: "center",
                      }}
                    >
                      <input
                        className="input"
                        placeholder="First Name"
                        value={ct.firstName}
                        onChange={(e) => updateSecondaryContact(idx, { firstName: e.target.value })}
                      />
                      <input
                        className="input"
                        placeholder="Last Name"
                        value={ct.lastName}
                        onChange={(e) => updateSecondaryContact(idx, { lastName: e.target.value })}
                      />
                      <input
                        className="input"
                        type="email"
                        placeholder="Email address"
                        value={ct.email}
                        onChange={(e) => updateSecondaryContact(idx, { email: e.target.value })}
                      />
                      <input
                        className="input"
                        placeholder="Phone"
                        value={ct.phone}
                        onChange={(e) => updateSecondaryContact(idx, { phone: e.target.value })}
                      />
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => removeSecondaryContact(idx)}
                        title="Remove contact"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", margin: 0 }} />

          {/* Billing Address */}
          <div>
            <h2 style={{ margin: "0 0 14px", fontSize: 16, color: "var(--ui-navy)" }}>
              Billing Address
            </h2>
            <div className="form-grid">
              <TextField
                label="Address Line 1"
                value={f.p_street}
                onChange={set("p_street")}
                full
                placeholder="Street address, P.O. box"
              />
              <TextField
                label="Address Line 2"
                value={f.p_street2}
                onChange={set("p_street2")}
                full
                placeholder="Suite, unit, building, floor, etc."
              />
              <TextField label="City" value={f.p_city} onChange={set("p_city")} />
              <TextField
                label="State / Province"
                value={f.p_province}
                onChange={set("p_province")}
              />
              <TextField label="ZIP / Postal Code" value={f.p_code} onChange={set("p_code")} />
              <TextField label="Country" value={f.p_country} onChange={set("p_country")} />
            </div>
          </div>

          {/* Shipping Address */}
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 12,
              }}
            >
              <h2 style={{ margin: 0, fontSize: 16, color: "var(--ui-navy)" }}>Shipping Address</h2>
              <Toggle
                checked={f.shippingSameAsBilling}
                onChange={set("shippingSameAsBilling")}
                label="Same as billing address"
              />
            </div>
            {!f.shippingSameAsBilling && (
              <div className="form-grid">
                <TextField
                  label="Shipping Street 1"
                  value={f.s_street}
                  onChange={set("s_street")}
                  full
                />
                <TextField
                  label="Shipping Street 2"
                  value={f.s_street2}
                  onChange={set("s_street2")}
                  full
                />
                <TextField label="City" value={f.s_city} onChange={set("s_city")} />
                <TextField
                  label="State / Province"
                  value={f.s_province}
                  onChange={set("s_province")}
                />
                <TextField label="ZIP / Postal Code" value={f.s_code} onChange={set("s_code")} />
                <TextField label="Country" value={f.s_country} onChange={set("s_country")} />
              </div>
            )}
          </div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", margin: 0 }} />

          {/* Internal Notes */}
          <div>
            <Field label="Internal Client Notes" full>
              <textarea
                className="input"
                placeholder="Private notes about this client (not visible on invoices)..."
                value={f.note}
                onChange={(e) => set("note")(e.target.value)}
              />
            </Field>
          </div>
        </div>

        {/* Right Column: Client Settings Panel (Currency, Language, VAT) */}
        <aside
          style={{
            border: "1px solid var(--border)",
            borderRadius: 8,
            background: "var(--surface-subtle)",
            padding: 18,
            display: "grid",
            gap: 16,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 15, color: "var(--ui-navy)" }}>Client Settings</h2>

          <Field label="Currency">
            <Select value={f.currencyCode} options={CURRENCIES} onChange={set("currencyCode")} />
          </Field>

          <Field label="Language">
            <Select
              value={f.language}
              options={languageOptions([f.language])}
              onChange={set("language")}
            />
          </Field>

          <Field label="Payment terms" error={errors.paymentTermsDays}>
            <PaymentTermsField
              value={f.paymentTermsDays}
              onChange={set("paymentTermsDays")}
              defaultLabel={`Business default (${paymentTermsLabel(businessTermsDays)})`}
            />
          </Field>

          <div
            style={{
              borderTop: "1px solid var(--border)",
              paddingTop: 14,
              display: "grid",
              gap: 10,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--text-muted)" }}>
              Tax / VAT Identification
            </div>
            <TextField
              label="Tax ID Label"
              value={f.vatName}
              onChange={set("vatName")}
              placeholder="e.g. VAT, GST, EIN"
            />
            <TextField
              label="Tax / VAT Number"
              value={f.vatNumber}
              onChange={set("vatNumber")}
              placeholder="e.g. GB123456789"
            />
          </div>

          <ClientLatePaymentSettings f={f} setF={setF} />
        </aside>
      </div>
    </FormShell>
  );
}

function storedSecondaryContacts(rows: unknown): SecondaryContact[] {
  if (!Array.isArray(rows)) return [];
  return (rows as Raw[])
    .filter((r) => !r.isPrimary)
    .map((r, i) => ({
      id: String(r.sourceId ?? `contact-${i}`),
      firstName: String(r.firstName ?? ""),
      lastName: String(r.lastName ?? ""),
      email: String(r.email ?? ""),
      phone: String(r.phone ?? r.mobilePhone ?? ""),
    }));
}

function clientValuesToPayload(v: ClientValues): Record<string, unknown> {
  return {
    firstName: v.firstName,
    lastName: v.lastName,
    fname: v.firstName,
    lname: v.lastName,
    organization: v.organization,
    email: v.email,
    phone: v.phone,
    bus_phone: v.phone,
    mob_phone: v.mobilePhone,
    currencyCode: v.currencyCode,
    currency_code: v.currencyCode,
    language: v.language,
    // "" uses the business's terms (Settings → Invoices, #735).
    paymentTermsDays: v.paymentTermsDays.trim() === "" ? null : Number(v.paymentTermsDays),
    p_street: v.p_street,
    p_street2: v.p_street2,
    p_city: v.p_city,
    p_province: v.p_province,
    p_code: v.p_code,
    p_country: v.p_country,
    s_street: v.shippingSameAsBilling ? v.p_street : v.s_street,
    s_street2: v.shippingSameAsBilling ? v.p_street2 : v.s_street2,
    s_city: v.shippingSameAsBilling ? v.p_city : v.s_city,
    s_province: v.shippingSameAsBilling ? v.p_province : v.s_province,
    s_code: v.shippingSameAsBilling ? v.p_code : v.s_code,
    s_country: v.shippingSameAsBilling ? v.p_country : v.s_country,
    contacts: v.contacts,
    vat_name: v.vatName,
    vat_number: v.vatNumber,
    allow_late_fees: v.allowLateFees,
    late_fee_percent: v.lateFeePercent,
    allow_late_notifications: v.allowLateNotifications,
    allow_email_include_pdf: v.allowEmailIncludePdf,
    note: v.note,
    // [] / null clear the client's own settings, so Settings → Reminders applies.
    ...(v.lateTouched.reminders ? { lateReminders: v.lateReminders ?? [] } : {}),
    ...(v.lateTouched.fee ? { lateFee: v.lateFee } : {}),
  };
}

/** "Send Reminders" and "Charge Late Fees" for one client (FreshBooks: Client Settings). */
function ClientLatePaymentSettings({
  f,
  setF,
}: {
  f: ClientValues;
  setF: React.Dispatch<React.SetStateAction<ClientValues>>;
}) {
  const can = useCanRequest();
  const defaults = useQuery({
    queryKey: ["settings", "reminders"],
    queryFn: async () =>
      normalizeRemindersSettings(await apiGet<Record<string, unknown>>("/api/settings/reminders")),
    enabled: can("GET", "/api/settings/reminders"),
    staleTime: 60_000,
  });
  const mode = (on: boolean) => (on ? "custom" : "default");
  const box = {
    borderTop: "1px solid var(--border)",
    paddingTop: 14,
    display: "grid",
    gap: 10,
  } as const;
  const label = { fontSize: 12.5, fontWeight: 700, color: "var(--text-muted)" } as const;
  return (
    <>
      <div style={box}>
        <div style={label}>Payment Reminders</div>
        <select
          className="select"
          aria-label="Payment reminders for this client"
          value={mode(f.lateReminders !== null)}
          onChange={(e) =>
            setF((s) => ({
              ...s,
              lateReminders:
                e.target.value === "custom"
                  ? reminderSlots(defaults.data?.reminders ?? null)
                  : null,
              lateTouched: { ...s.lateTouched, reminders: true },
            }))
          }
        >
          <option value="default">Use the defaults</option>
          <option value="custom">Set for this client</option>
        </select>
        {f.lateReminders === null ? (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            Default: {summarizeReminders(defaults.data?.reminders)}.
            {can("PUT", "/api/settings/reminders") ? (
              <>
                {" "}
                Change it in{" "}
                <Link
                  to="/settings/$section"
                  params={{ section: "reminders" }}
                  style={{ color: "var(--accent)", fontWeight: 600 }}
                >
                  Settings → Reminders
                </Link>
                .
              </>
            ) : null}
          </div>
        ) : null}
        {f.lateReminders !== null ? (
          <>
            <ReminderRowsEditor
              showMessages
              value={f.lateReminders}
              onChange={(v) =>
                setF((s) => ({
                  ...s,
                  lateReminders: v,
                  lateTouched: { ...s.lateTouched, reminders: true },
                }))
              }
            />
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              Saving also updates this client's unpaid invoices.
            </div>
          </>
        ) : null}
      </div>
      <div style={box}>
        <div style={label}>Late Fees</div>
        <select
          className="select"
          aria-label="Late fees for this client"
          value={mode(f.lateFee !== null)}
          onChange={(e) =>
            setF((s) => ({
              ...s,
              lateFee:
                e.target.value === "custom" ? (defaults.data?.lateFee ?? defaultLateFee()) : null,
              lateTouched: { ...s.lateTouched, fee: true },
            }))
          }
        >
          <option value="default">Use the default</option>
          <option value="custom">Set for this client</option>
        </select>
        {f.lateFee === null ? (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            Default: {summarizeLateFee(defaults.data?.lateFee, f.currencyCode)}.
            {can("PUT", "/api/settings/reminders") ? (
              <>
                {" "}
                Change it in{" "}
                <Link
                  to="/settings/$section"
                  params={{ section: "reminders" }}
                  style={{ color: "var(--accent)", fontWeight: 600 }}
                >
                  Settings → Reminders
                </Link>
                .
              </>
            ) : null}
          </div>
        ) : null}
        {f.lateFee !== null ? (
          <>
            <LateFeeEditor
              value={f.lateFee}
              currencyCode={f.currencyCode}
              onChange={(v) =>
                setF((s) => ({ ...s, lateFee: v, lateTouched: { ...s.lateTouched, fee: true } }))
              }
            />
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              Applies to this client's new invoices.
            </div>
          </>
        ) : null}
      </div>
    </>
  );
}

/**
 * A new client's starting values. FreshBooks parity: their currency and language default to the
 * business's (Settings → Business).
 */
export function newClientValues(business: { currency?: string; locale?: string }): ClientValues {
  return {
    ...emptyClient,
    currencyCode: (business.currency || defaultCurrency() || "").toUpperCase(),
    language: normalizeDocumentLanguage(business.locale || defaultLocale()) ?? "en",
  };
}

export function ClientFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource<ClientRow>("clients", { idempotent: true });
  const business = useBusinessProfile();
  // Wait for the business profile, so the form starts in the business currency.
  if (business.isLoading) return <Loading />;
  return (
    <ClientForm
      initial={newClientValues(business)}
      title="New Client"
      saving={create.isPending}
      onCancel={() => navigate({ to: "/clients" })}
      onSubmit={async (v) => {
        const res = await create.mutateAsync(clientValuesToPayload(v));
        toast("Client created", "success");
        const id = res.data?.sourceId;
        if (id) navigate({ to: "/clients/$clientId", params: (p) => ({ ...p, clientId: id }) });
        else navigate({ to: "/clients" });
      }}
    />
  );
}

export function ClientEditPage() {
  const { clientId } = useParams({ from: "/clients/$clientId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<ClientRow>("clients", clientId);
  const update = useUpdateResource<ClientRow>("clients");
  const loadedVersion = useLoadedVersion(data?.version);
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Client not found"
        error={error}
        onBack={() => navigate({ to: "/clients" })}
        backLabel="Back to clients"
      />
    );
  const c = data.data;
  const raw = (c.rawJson ?? {}) as Raw;
  const initial: ClientValues = {
    firstName: c.firstName ?? String(raw.fname ?? ""),
    lastName: c.lastName ?? String(raw.lname ?? ""),
    organization: c.organization ?? String(raw.organization ?? ""),
    email: c.email ?? String(raw.email ?? ""),
    phone: c.phone ?? String(raw.bus_phone ?? ""),
    mobilePhone: String(raw.mob_phone ?? ""),
    currencyCode: c.currencyCode ?? String(raw.currency_code ?? defaultCurrency()),
    language: c.language || String(raw.language ?? "") || "en",
    paymentTermsDays: String(clientPaymentTermsDays(raw) ?? ""),
    p_street: String(raw.p_street ?? ""),
    p_street2: String(raw.p_street2 ?? ""),
    p_city: String(raw.p_city ?? ""),
    p_province: String(raw.p_province ?? ""),
    p_code: String(raw.p_code ?? ""),
    p_country: String(raw.p_country ?? ""),
    shippingSameAsBilling: shippingSameAsBilling(raw),
    s_street: String(raw.s_street ?? ""),
    s_street2: String(raw.s_street2 ?? ""),
    s_city: String(raw.s_city ?? ""),
    s_province: String(raw.s_province ?? ""),
    s_code: String(raw.s_code ?? ""),
    s_country: String(raw.s_country ?? ""),
    // Secondary contacts are stored rows (getResource returns them as `contacts`); the primary one is the client itself.
    contacts: storedSecondaryContacts((c as unknown as Raw).contacts),
    vatName: String(raw.vat_name ?? "VAT / Tax ID"),
    vatNumber: String(raw.vat_number ?? ""),
    allowLateFees: Boolean(raw.allow_late_fees),
    lateFeePercent: String(raw.late_fee_percent ?? ""),
    allowLateNotifications: Boolean(raw.allow_late_notifications),
    allowEmailIncludePdf:
      raw.allow_email_include_pdf !== undefined ? Boolean(raw.allow_email_include_pdf) : true,
    note: String(raw.note ?? ""),
    lateReminders: normalizeReminders(c.lateRemindersJson),
    lateFee: normalizeLateFee(c.lateFeeJson),
    lateTouched: { reminders: false, fee: false },
  };
  const back = () => navigate({ to: "/clients/$clientId", params: (p) => ({ ...p, clientId }) });
  return (
    <ClientForm
      initial={initial}
      title={`Edit ${c.organization || c.email || "Client"}`}
      saving={update.isPending}
      onCancel={back}
      onSubmit={async (v) => {
        await update.mutateAsync({
          sourceId: clientId,
          body: clientValuesToPayload(v),
          expectedVersion: loadedVersion.current,
        });
        toast("Client saved", "success");
        back();
      }}
    />
  );
}

// ============================ Expense Form (receipt upload, multiple taxes, billable + markup) ============================

export type ExpenseTaxEntry = {
  id: string;
  name: string;
  percent: string;
  amount: string;
};

export type ExpenseValues = {
  vendor: string;
  categorySourceId: string;
  date: string;
  description: string;
  amount: string;
  /** The amount typed in is the total from the receipt, tax included (FreshBooks' option). */
  amountIncludesTax: boolean;
  currencyCode: string;
  taxes: ExpenseTaxEntry[];
  billable: boolean;
  clientSourceId: string;
  projectSourceId: string;
  markupPercent: string;
  receiptFileSourceId: string;
  receiptUrl: string;
  receiptFilename: string;
  receiptMediaType: string;
};

const emptyExpense = (today: string, amountIncludesTax = false): ExpenseValues => ({
  vendor: "",
  categorySourceId: "",
  date: today,
  description: "",
  amount: "",
  amountIncludesTax,
  currencyCode: defaultCurrency(),
  taxes: [],
  billable: false,
  clientSourceId: "",
  projectSourceId: "",
  markupPercent: "0",
  receiptFileSourceId: "",
  receiptUrl: "",
  receiptFilename: "",
  receiptMediaType: "",
});

/** Expense tax shortcuts come from the user's configured taxes. */
function useTaxPresets(): Array<{ name: string; percent: string; compound: boolean }> {
  const taxes = useResourceList<GenericRow>("taxes");
  return useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ name: string; percent: string; compound: boolean }> = [];
    for (const t of taxes.data ?? []) {
      const raw = (t.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? t.title ?? "").trim();
      const percent = String(amt(raw.amount ?? t.amount ?? 0));
      if (!name || seen.has(`${name}:${percent}`)) continue;
      seen.add(`${name}:${percent}`);
      const compound = Boolean((t as { compound?: unknown }).compound ?? raw.compound);
      out.push({ name, percent, compound });
    }
    return out;
  }, [taxes.data]);
}

/**
 * The expense's taxes with each amount worked out again from its percent on the amount typed in (a
 * tax with no percent keeps the amount typed in). The amount is the pre-tax subtotal, or the total
 * from the receipt when `includesTax` (the taxes are backed out of it). A compound tax goes on the
 * subtotal plus the primary tax.
 */
export function withExpenseTaxAmounts(
  entered: number,
  taxes: ExpenseTaxEntry[],
  isCompound: (taxName: string) => boolean,
  includesTax = false,
  currency?: string | null,
): ExpenseTaxEntry[] {
  if (!(entered > 0)) return taxes;
  // In the currency's decimals: 3 for KWD and the other three-decimal currencies (#481).
  return expenseTaxesForEntry(entered, taxes, includesTax, isCompound, currency);
}

function ExpenseForm({
  initial,
  title,
  saving,
  onSubmit,
  onCancel,
  settings,
  recurring,
  saveLabel = "Save Expense",
  allowZero = false,
}: {
  initial: ExpenseValues;
  title: string;
  saving: boolean;
  /** Resolve `false` when nothing was saved (the form stays dirty). */
  onSubmit: (v: ExpenseValues) => void | boolean | Promise<void | boolean>;
  onCancel: () => void;
  /** Extra "Expense Settings" shown under the details (Make Recurring). */
  settings?: ReactNode;
  /**
   * A recurring expense: no Expense Date (the schedule's Next Expense Date sets it) and no receipt
   * (each expense it creates gets its own).
   */
  recurring?: boolean;
  saveLabel?: string;
  /** Editing a saved expense: a $0 grand total records a full refund (FreshBooks). */
  allowZero?: boolean;
}) {
  const taxPresets = useTaxPresets();
  const isCompound = useMemo(() => compoundTaxLookup(taxPresets), [taxPresets]);
  const [f, setF] = useState<ExpenseValues>(initial);
  // The field the last failed save was about: its message is shown on (and tied to) that field.
  const [problem, setProblem] = useState<ReturnType<typeof expenseFieldProblem>>(null);
  const fieldError = (field: ExpenseProblemField) =>
    problem?.field === field ? problem.message : null;
  const [uploading, setUploading] = useState(false);
  const toast = useToast();

  const categories = useResourceList<GenericRow>("expenseCategories");
  const projects = useResourceList<GenericRow>("projects");
  // A new expense started on a project (its Expenses tab) starts with the project's markup (#578).
  const presetMarkupDone = useRef(allowZero || !initial.projectSourceId);
  useEffect(() => {
    if (presetMarkupDone.current || !projects.data) return;
    presetMarkupDone.current = true;
    setF((s) =>
      s.projectSourceId === initial.projectSourceId
        ? {
            ...s,
            markupPercent: markupForProject(
              projects.data ?? [],
              s.projectSourceId,
              s.markupPercent,
            ),
          }
        : s,
    );
  }, [projects.data, initial.projectSourceId]);

  // Category is optional, as in FreshBooks: a blank one is reported under Uncategorized Expenses.
  // Every category named Uncategorized is that one choice (#430); an expense already in one keeps it.
  const catOptions: Option[] = useMemo(() => {
    const folded = foldUncategorized(
      (categories.data ?? []).map((c) => ({
        value: c.sourceId,
        label: c.title ?? String((c.rawJson as Raw)?.category ?? c.sourceId),
      })),
      (o) => o.label,
      (o) => o.value,
      initial.categorySourceId,
    );
    return [{ value: folded.uncategorizedValue, label: UNCATEGORIZED_LABEL }, ...folded.items];
  }, [categories.data, initial.categorySourceId]);
  // Merchants already used, offered as suggestions (FreshBooks' merchant list): from the most
  // recent expenses, not every expense of large books (#492).
  const expenseRows = useExpenses({ limit: 1000 });
  const merchants = useMemo(() => expenseMerchants(expenseRows.data ?? []), [expenseRows.data]);
  const merchantOptions: Option[] = useMemo(
    () => merchants.map((m) => ({ value: m, label: m })),
    [merchants],
  );

  // Only the chosen client's projects, as in FreshBooks.
  const projectOptions: Option[] = useMemo(
    () => [
      { value: "", label: "No specific project" },
      ...expenseProjectsForClient(projects.data ?? [], f.clientSourceId, f.projectSourceId).map(
        (p) => ({
          value: p.sourceId,
          label: p.title ?? p.sourceId,
        }),
      ),
    ],
    [projects.data, f.clientSourceId, f.projectSourceId],
  );

  const set = <K extends keyof ExpenseValues>(k: K, v: ExpenseValues[K]) =>
    setF((s) => ({ ...s, [k]: v }));

  const addTaxPreset = (preset: { name: string; percent: string }) => {
    const subtotalVal = typedAmount(f.amount) ?? 0;
    setF((s) => ({
      ...s,
      taxes: withExpenseTaxAmounts(
        subtotalVal,
        [
          ...s.taxes,
          {
            id: `tax-${Date.now()}-${s.taxes.length}`,
            name: preset.name,
            percent: preset.percent,
            amount: "0.00",
          },
        ],
        isCompound,
        s.amountIncludesTax,
        s.currencyCode,
      ),
    }));
  };

  const handleReceiptFileChange = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      // The receipt must be stored in file storage; never fall back to embedding it in the expense row.
      const uploaded = await uploadReceipt(file);
      setF((s) => ({
        ...s,
        receiptFileSourceId: uploaded.fileSourceId,
        receiptUrl: uploaded.url,
        receiptFilename: uploaded.filename,
        receiptMediaType: uploaded.mediaType,
      }));
      toast(`Receipt "${uploaded.filename}" attached`, "success");
    } catch (err) {
      toast(`Couldn't upload the receipt: ${errorMessage(err)}`, "error");
    } finally {
      setUploading(false);
    }
  };

  const receiptHref = safeReceiptUrl(f.receiptUrl);

  const baseAmount = typedAmount(f.amount) ?? 0;
  const totals = expenseEntryTotals(
    baseAmount,
    f.taxes.map((t) => ({ amount: typedAmount(t.amount) ?? 0 })),
    f.amountIncludesTax,
    f.currencyCode,
  );
  const totalTax = Number(totals.tax);
  const grandTotal = Number(totals.total);
  const markupPct = Number(f.markupPercent || 0);
  // The same rule the invoice line uses (half-up in cents): 108.50 + 15% bills 124.78.
  const billableTotal = expenseBilledAmount(
    { amount: totals.total, markup_percent: markupPct },
    f.currencyCode,
  );

  return (
    <FormShell
      unsavedValues={f}
      title={title}
      onCancel={onCancel}
      onSave={guardSave(toast, () => {
        const found = expenseFieldProblem(f, allowZero);
        setProblem(found);
        if (found) {
          focusFirstInvalid();
          // Tax problems have no field of their own to show on: they stay a toast.
          throw found.field === "taxes"
            ? new FormProblem(found.message)
            : new FieldProblem(found.message);
        }
        return onSubmit(f);
      })}
      saving={saving}
      saveLabel={saveLabel}
    >
      <div className="expense-form-layout">
        {/* Left Column: Expense Details, Multi-Tax, Billable Settings */}
        <div style={{ display: "grid", gap: 20 }}>
          <div className="form-grid">
            <Field label="Merchant / Vendor" required error={fieldError("vendor")}>
              <FreeTextCombobox
                value={f.vendor}
                options={merchantOptions}
                placeholder="e.g. Office supply store"
                onChange={(v) => set("vendor", v)}
              />
            </Field>
            <Field label="Category">
              <div style={{ display: "grid", gap: 2 }}>
                <Select
                  value={f.categorySourceId}
                  options={catOptions}
                  onChange={(v) => set("categorySourceId", v)}
                  placeholder="Uncategorized Expenses"
                  searchable
                />
                <NewExpenseCategory
                  categories={categories.data ?? []}
                  onCreated={(id) => set("categorySourceId", id)}
                />
              </div>
            </Field>
            {!recurring && (
              <Field label="Expense Date">
                <DatePicker value={f.date} onChange={(v) => set("date", v)} />
              </Field>
            )}
            <Field
              label={`${f.amountIncludesTax ? "Total (tax included)" : "Subtotal / Amount"} (${f.currencyCode})`}
              required
              error={fieldError("amount")}
            >
              <MoneyInput
                value={f.amount}
                onChange={(v) => {
                  setF((s) => ({
                    ...s,
                    amount: v,
                    taxes: withExpenseTaxAmounts(
                      typedAmount(v) ?? 0,
                      s.taxes,
                      isCompound,
                      s.amountIncludesTax,
                      s.currencyCode,
                    ),
                  }));
                }}
                currency={f.currencyCode}
              />
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12.5,
                  marginTop: 6,
                  fontWeight: 400,
                }}
              >
                <input
                  type="checkbox"
                  checked={f.amountIncludesTax}
                  onChange={(e) => {
                    const includesTax = e.target.checked;
                    setF((s) => ({
                      ...s,
                      amountIncludesTax: includesTax,
                      taxes: withExpenseTaxAmounts(
                        typedAmount(s.amount) ?? 0,
                        s.taxes,
                        isCompound,
                        includesTax,
                        s.currencyCode,
                      ),
                    }));
                  }}
                />
                Amount includes tax
              </label>
            </Field>
            <Field label="Currency">
              <Select
                value={f.currencyCode}
                options={CURRENCIES}
                onChange={(v) => set("currencyCode", v)}
              />
            </Field>
            <TextField
              label="Description / Notes"
              value={f.description}
              onChange={(v) => set("description", v)}
              placeholder="What was this expense for?"
              full
            />
          </div>

          {/* Multi-Tax Selector Section */}
          <div
            style={{
              padding: 16,
              borderRadius: 8,
              background: "var(--surface-subtle)",
              border: "1px solid var(--border)",
              display: "grid",
              gap: 12,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 700, color: "var(--ui-navy)" }}>
                Taxes ({f.taxes.length})
              </span>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {/* An expense keeps up to two taxes (taxName1/taxName2). */}
                {f.taxes.length < 2 &&
                  taxPresets
                    // Each tax once: a tax already on the expense isn't offered again.
                    .filter(
                      (preset) =>
                        !f.taxes.some(
                          (t) => t.name.trim().toLowerCase() === preset.name.trim().toLowerCase(),
                        ),
                    )
                    .map((preset) => (
                      <button
                        key={preset.name}
                        type="button"
                        className="btn sm"
                        onClick={() => addTaxPreset(preset)}
                      >
                        + {preset.name} ({preset.percent}%)
                      </button>
                    ))}
                {/* A tax that isn't saved in Settings → Taxes: type its name, rate or amount. */}
                {f.taxes.length < 2 && (
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() =>
                      setF((s) => ({
                        ...s,
                        taxes: [
                          ...s.taxes,
                          {
                            id: `tax-${Date.now()}-${s.taxes.length}`,
                            name: "",
                            percent: "",
                            amount: "",
                          },
                        ],
                      }))
                    }
                  >
                    <Plus size={12} /> {taxPresets.length ? "Other tax" : "Add tax"}
                  </button>
                )}
              </div>
            </div>

            {f.taxes.length > 0 && (
              <div style={{ display: "grid", gap: 8 }}>
                {f.taxes.map((t, idx) => (
                  <div key={t.id} className="expense-tax-row">
                    <input
                      className="input"
                      placeholder="Tax name (e.g. Sales tax)"
                      value={t.name}
                      onChange={(e) =>
                        setF((s) => ({
                          ...s,
                          taxes: s.taxes.map((item, i) =>
                            i === idx ? { ...item, name: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <DecimalInput
                      className="input"
                      maxDecimals={4}
                      maxIntegerDigits={3}
                      placeholder="Rate %"
                      aria-label={`Tax ${idx + 1} rate %`}
                      value={t.percent}
                      onValueChange={(_, pct) => {
                        setF((s) => ({
                          ...s,
                          taxes: withExpenseTaxAmounts(
                            baseAmount,
                            s.taxes.map((item, i) =>
                              i === idx ? { ...item, percent: pct } : item,
                            ),
                            isCompound,
                            s.amountIncludesTax,
                            s.currencyCode,
                          ),
                        }));
                      }}
                    />
                    <MoneyInput
                      value={t.amount}
                      currency={f.currencyCode}
                      onChange={(val) =>
                        setF((s) => ({
                          ...s,
                          taxes: s.taxes.map((item, i) =>
                            i === idx ? { ...item, amount: val } : item,
                          ),
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        setF((s) => ({
                          ...s,
                          taxes: withExpenseTaxAmounts(
                            baseAmount,
                            s.taxes.filter((_, i) => i !== idx),
                            isCompound,
                            s.amountIncludesTax,
                            s.currencyCode,
                          ),
                        }))
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                borderTop: "1px solid var(--border)",
                paddingTop: 10,
                fontSize: 13.5,
              }}
            >
              <span className="muted">
                {f.amountIncludesTax
                  ? `Subtotal ${money(Number(totals.subtotal), f.currencyCode)} + ${money(totalTax, f.currencyCode)} tax = Expense Total:`
                  : `Expense Total (incl. ${money(totalTax, f.currencyCode)} tax):`}
              </span>
              <strong style={{ fontSize: 15, color: "var(--ui-navy)" }}>
                {money(grandTotal, f.currencyCode)}
              </strong>
            </div>
          </div>

          {/* Billable to Client / Project & Markup % */}
          <div
            style={{
              padding: 16,
              borderRadius: 8,
              background: "var(--surface)",
              border: "1px solid var(--border)",
              display: "grid",
              gap: 14,
            }}
          >
            {/* FreshBooks keeps the client/project assignment separate from billable (#276), so
                project profitability counts an expense that isn't rebilled. */}
            <div className="form-grid">
              <Field label="Assign to Client">
                <ClientPicker
                  value={f.clientSourceId}
                  onChange={(v) =>
                    setF((s) => ({
                      ...s,
                      clientSourceId: v,
                      projectSourceId: projectAfterClientChange(
                        projects.data ?? [],
                        s.projectSourceId,
                        v,
                      ),
                    }))
                  }
                  placeholder="Select client…"
                />
              </Field>
              <Field label="Assign to Project">
                <Select
                  value={f.projectSourceId}
                  options={projectOptions}
                  onChange={(v) =>
                    setF((s) => ({
                      ...s,
                      projectSourceId: v,
                      clientSourceId: clientForProject(projects.data ?? [], v, s.clientSourceId),
                      markupPercent: markupForProject(
                        projects.data ?? [],
                        v,
                        s.markupPercent,
                        s.projectSourceId,
                      ),
                    }))
                  }
                />
              </Field>
            </div>
            <Toggle
              checked={f.billable}
              onChange={(v) => set("billable", v)}
              label="Mark as billable to the client"
            />
            {f.billable && (
              <div className="form-grid" style={{ paddingTop: 6 }}>
                <DecimalField
                  label="Markup (%)"
                  error={fieldError("markup")}
                  value={f.markupPercent}
                  onChange={(v) => set("markupPercent", v)}
                  maxDecimals={2}
                  maxIntegerDigits={4}
                  placeholder="0"
                />
                <Field label="Billable Amount to Client">
                  <div
                    style={{
                      height: 36,
                      display: "flex",
                      alignItems: "center",
                      padding: "0 12px",
                      background: "var(--green-soft)",
                      border: "1px solid var(--green-border)",
                      borderRadius: 6,
                      fontWeight: 700,
                      color: "var(--green)",
                    }}
                  >
                    {money(billableTotal, f.currencyCode)}
                  </div>
                </Field>
              </div>
            )}
          </div>

          {settings}
        </div>

        {/* Right Column: Receipt Upload & Live Image/PDF Preview Pane */}
        {recurring ? (
          <aside
            style={{
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "var(--surface-subtle)",
              padding: 18,
              fontSize: 13,
              color: "var(--text-muted)",
              alignSelf: "start",
            }}
          >
            <h3 style={{ margin: "0 0 6px", fontSize: 15, color: "var(--ui-navy)" }}>
              <Paperclip size={15} /> Receipts
            </h3>
            Each expense this creates is saved on its own date. Attach that period's receipt to it
            from the Expenses list.
          </aside>
        ) : (
          <aside
            className="expense-receipt-pane"
            style={{
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "var(--surface-subtle)",
              padding: 18,
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <h2
                style={{
                  margin: 0,
                  fontSize: 15,
                  color: "var(--ui-navy)",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Paperclip size={15} /> Receipt Attachment
              </h2>
              {f.receiptUrl && (
                <button
                  type="button"
                  className="btn ghost sm"
                  style={{ color: "var(--red)" }}
                  onClick={() =>
                    setF((s) => ({
                      ...s,
                      receiptFileSourceId: "",
                      receiptUrl: "",
                      receiptFilename: "",
                      receiptMediaType: "",
                    }))
                  }
                >
                  Remove
                </button>
              )}
            </div>

            <label
              style={{
                border: "2px dashed var(--accent-border)",
                borderRadius: 8,
                background: "var(--info-bg)",
                padding: "20px 16px",
                textAlign: "center",
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Upload size={22} style={{ color: "var(--accent)" }} />
              <span style={{ fontWeight: 600, color: "var(--accent)", fontSize: 13.5 }}>
                {uploading
                  ? "Uploading receipt…"
                  : f.receiptFilename
                    ? "Replace Receipt File"
                    : "Upload Receipt Image or PDF"}
              </span>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Supports JPG, PNG, PDF up to 25 MB
              </span>
              <input
                type="file"
                accept="image/*,application/pdf"
                style={{ display: "none" }}
                onChange={(e) => handleReceiptFileChange(e.target.files?.[0])}
              />
            </label>
            <CameraCaptureButton
              onFile={(file) => void handleReceiptFileChange(file)}
              disabled={uploading}
              label={f.receiptFilename ? "Retake photo" : "Take a photo"}
            />

            {f.receiptUrl && !receiptHref ? (
              <div role="alert" style={{ fontSize: 12.5, color: "var(--danger-text)" }}>
                This receipt link can't be previewed. Upload the file again to replace it.
              </div>
            ) : null}
            {receiptHref ? (
              <div
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  background: "var(--surface)",
                  overflow: "hidden",
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border)",
                    fontSize: 12,
                    fontWeight: 600,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    background: "var(--surface-muted)",
                  }}
                >
                  <span
                    style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    {f.receiptFilename || "Attached Receipt"}
                  </span>
                  <a
                    href={receiptHref}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: "var(--accent)", fontWeight: 600, flexShrink: 0 }}
                  >
                    Open ↗
                  </a>
                </div>
                {f.receiptMediaType?.includes("pdf") ||
                f.receiptFilename?.toLowerCase().endsWith(".pdf") ? (
                  <iframe
                    src={receiptHref}
                    title="Receipt PDF Preview"
                    style={{ width: "100%", height: 340, border: 0 }}
                  />
                ) : (
                  <img
                    src={receiptHref}
                    alt="Receipt preview"
                    style={{
                      width: "100%",
                      maxHeight: 360,
                      objectFit: "contain",
                      background: "var(--surface-subtle)",
                    }}
                  />
                )}
              </div>
            ) : (
              <div
                style={{
                  padding: "32px 16px",
                  textAlign: "center",
                  color: "var(--text-faint)",
                  fontSize: 12.5,
                  border: "1px dashed var(--border)",
                  borderRadius: 6,
                  background: "var(--surface)",
                }}
              >
                <FileText size={28} style={{ opacity: 0.4, marginBottom: 6 }} />
                <div>
                  No receipt attached yet. Upload a photo or PDF to preview it alongside this
                  expense.
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </FormShell>
  );
}

/** What's wrong with an expense form before it is sent, or null. */
/** Which expense field a validation problem is about, so the message is tied to it. */
export type ExpenseProblemField = "vendor" | "amount" | "taxes" | "markup";

export function expenseProblem(v: ExpenseValues, allowZero = false): string | null {
  return expenseFieldProblem(v, allowZero)?.message ?? null;
}

export function expenseFieldProblem(
  v: ExpenseValues,
  allowZero = false,
): { field: ExpenseProblemField; message: string } | null {
  const at = (field: ExpenseProblemField, message: string) => ({ field, message });
  if (!v.vendor.trim()) return at("vendor", "Enter the merchant or vendor.");
  const amount = typedAmount(v.amount);
  if (amount === null)
    return at(
      "amount",
      `Enter the amount as a number, like ${(1250.5).toLocaleString(defaultLocale(), { minimumFractionDigits: 2 })}.`,
    );
  // FreshBooks records a full refund by setting a saved expense's Grand Total to $0.
  if (amount < 0 || (amount === 0 && !allowZero))
    return at("amount", "The amount must be greater than zero.");
  if (amount >= 1_000_000_000) return at("amount", "That amount is too large.");
  for (const t of v.taxes) {
    const a = typedAmount(t.amount || "0");
    if (a === null || a < 0)
      return at("taxes", `Enter the ${t.name || "tax"} amount as a positive number.`);
    if (!t.name.trim() && (a > 0 || Number(t.percent) > 0))
      return at("taxes", "Give each tax a name.");
  }
  const names = v.taxes.map((t) => t.name.trim().toLowerCase()).filter(Boolean);
  if (new Set(names).size < names.length) return at("taxes", "The same tax can't be added twice.");
  if (
    v.amountIncludesTax &&
    Number(
      expenseEntryTotals(
        amount,
        v.taxes.map((t) => ({ amount: typedAmount(t.amount || "0") ?? 0 })),
        true,
        v.currencyCode,
      ).subtotal,
    ) < 0
  )
    return at("amount", "The tax can't be more than the total.");
  const markup = Number(v.markupPercent || 0);
  if (v.billable && (!Number.isFinite(markup) || markup < 0 || markup > 1000))
    return at("markup", "Markup must be between 0 and 1000%.");
  return null;
}

/**
 * The API body for an expense form. `initialReceipt` is the receipt the expense already had: the
 * receipt is only sent when it changed (a file ID attaches it, null detaches it).
 */
export function expenseValuesToPayload(
  v: ExpenseValues,
  initialReceipt = "",
): Record<string, unknown> {
  const entered = typedAmount(v.amount) ?? 0;
  const taxes = v.taxes
    // An "Other tax" row left empty isn't a tax.
    .filter(
      (t) => t.name.trim() || Number(t.percent) > 0 || (typedAmount(t.amount || "0") ?? 0) > 0,
    )
    .slice(0, 2)
    .map((t) => ({ ...t, amount: storedMoney(typedAmount(t.amount || "0") ?? 0, v.currencyCode) }));
  // Sum in minor units so 0.1 + 0.2 style float errors never reach the stored total. With "amount
  // includes tax" the amount typed is already the total and the taxes were backed out of it.
  const totalAmt = Number(
    expenseEntryTotals(entered, taxes, v.amountIncludesTax, v.currencyCode).total,
  );
  const body: Record<string, unknown> = {
    vendor: v.vendor.trim(),
    categorySourceId: v.categorySourceId || null,
    date: v.date,
    notes: v.description,
    amount: storedMoney(totalAmt, v.currencyCode),
    // `amount` above is already the total (subtotal + tax), so the server must not add tax again.
    taxInclusive: true,
    currencyCode: v.currencyCode,
    taxName1: taxes[0]?.name ?? null,
    taxPercent1: taxes[0]?.percent || null,
    taxAmount1: taxes[0]?.amount ?? null,
    taxName2: taxes[1]?.name ?? null,
    taxPercent2: taxes[1]?.percent || null,
    taxAmount2: taxes[1]?.amount ?? null,
    billable: v.billable,
    // Client and project are kept whether or not it's billable (#276): a recurring template
    // with a client but billable off must not lose them on save.
    clientSourceId: v.clientSourceId || null,
    projectSourceId: v.projectSourceId || null,
    markupPercent: v.billable ? Number(v.markupPercent || 0) : 0,
  };
  if (v.receiptFileSourceId !== initialReceipt)
    body.receiptFileSourceId = v.receiptFileSourceId || null;
  return body;
}

/** FreshBooks' "Expense Settings" box: a toggle and, when on, the schedule. */
function RecurringSettingsBox({
  enabled,
  onToggle,
  schedule,
  onScheduleChange,
}: {
  enabled: boolean;
  onToggle?: (v: boolean) => void;
  schedule: ScheduleValues;
  onScheduleChange: (v: ScheduleValues) => void;
}) {
  return (
    <div
      style={{
        padding: 16,
        borderRadius: 8,
        background: "var(--surface)",
        border: "1px solid var(--border)",
        display: "grid",
        gap: 14,
      }}
    >
      <span style={{ fontSize: 13, fontWeight: 700, color: "var(--ui-navy)" }}>
        Expense Settings
      </span>
      {onToggle && <Toggle checked={enabled} onChange={onToggle} label="Make Recurring" />}
      {enabled && (
        <>
          <RecurringScheduleFields value={schedule} onChange={onScheduleChange} />
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            The expense is created on the next expense date (early that morning in your business
            time zone), then again on each date after it.
          </div>
        </>
      )}
    </div>
  );
}

/**
 * A new expense's values. From a client's page it is billable to that client (#227, #242).
 */
export function newExpenseValues(
  today: string,
  clientId: string | null | undefined,
  amountIncludesTax = true,
): ExpenseValues {
  // FreshBooks asks for the receipt's Grand Total; the business setting expenseAmountsIncludeTax
  // (the API's default too) can switch new expenses to pre-tax entry. The quick panel agrees (#315).
  const base = emptyExpense(today, amountIncludesTax);
  return clientId ? { ...base, billable: true, clientSourceId: clientId } : base;
}

export function ExpenseFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource("expenses", { idempotent: true });
  const createRecurring = useCreateRecurringExpense();
  const today = useToday();
  // "New Recurring Expense" opens this form with ?recurring=true (see validateNewExpenseSearch).
  const search = useSearch({ from: "/expenses/new" });
  const [recurring, setRecurring] = useState(Boolean(search.recurring));
  const [schedule, setSchedule] = useState<ScheduleValues>(() => emptySchedule(today));
  // "New Expense" from a client's page opens this form with ?clientId=.
  const clientId = useNewDocumentClientId();
  const { expenseAmountsIncludeTax } = useBusinessProfile();
  // Opened from the quick panel's "Advanced expense settings": start from what was typed there.
  const [initial] = useState(() => {
    const base = newExpenseValues(today, clientId, expenseAmountsIncludeTax);
    base.currencyCode = lastExpenseCurrency(base.currencyCode);
    // "New Expense" on a project's Expenses tab starts it on the project (?projectId=).
    if (search.projectId) base.projectSourceId = search.projectId;
    const draft = search.draft ? readExpenseDraft() : null;
    return draft ? expenseValuesFromDraft(base, draft) : base;
  });
  useEffect(() => {
    if (search.draft) clearExpenseDraft();
  }, [search.draft]);
  // Warns before saving one that looks like an expense already in the books (#301), also when
  // the quick panel handed off to this form ("Advanced expense settings").
  const duplicates = useDuplicateExpenseCheck();
  return (
    <>
      <ExpenseForm
        initial={initial}
        title={recurring ? "New Recurring Expense" : "New Expense"}
        saving={create.isPending || createRecurring.isPending}
        recurring={recurring}
        saveLabel={recurring ? "Save Recurring Expense" : "Save Expense"}
        settings={
          <RecurringSettingsBox
            enabled={recurring}
            onToggle={setRecurring}
            schedule={schedule}
            onScheduleChange={setSchedule}
          />
        }
        onCancel={() => navigate({ to: "/expenses" })}
        onSubmit={async (v) => {
          if (recurring) {
            const problem = scheduleProblem(schedule);
            if (problem) throw new FormProblem(problem);
            await createRecurring.mutateAsync({
              ...schedulePayload(schedule),
              template: templateFromExpensePayload(expenseValuesToPayload(v)),
            });
            rememberExpenseCurrency(v.currencyCode);
            toast("Recurring expense created", "success");
            navigate({ to: "/recurring-expenses" });
            return;
          }
          const payload = expenseValuesToPayload(v);
          // Not saved (the duplicate prompt was cancelled): leaving still asks.
          if ((await duplicates.check(payload)) !== "save") return false;
          await create.mutateAsync(payload);
          rememberExpenseCurrency(v.currencyCode);
          toast("Expense created", "success");
          navigate({ to: "/expenses" });
        }}
      />
      {duplicates.dialog}
    </>
  );
}

/** The full form's values for what was typed in the quick New Expense panel (#315). */
export function expenseValuesFromDraft(base: ExpenseValues, d: QuickExpenseDraft): ExpenseValues {
  const taxes: ExpenseTaxEntry[] = d.tax
    ? expenseTaxesForEntry(
        typedAmount(d.amount) ?? 0,
        [{ id: "tax-1", name: d.tax.name, percent: d.tax.percent, amount: d.tax.amount }],
        d.amountIncludesTax,
        undefined,
        d.currencyCode || base.currencyCode,
      ).map((t) => (d.tax?.amount ? { ...t, amount: d.tax.amount } : t))
    : [];
  return {
    ...base,
    vendor: d.vendor,
    categorySourceId: d.categorySourceId,
    date: d.date || base.date,
    description: d.notes,
    amount: d.amount,
    amountIncludesTax: d.amountIncludesTax,
    currencyCode: d.currencyCode || base.currencyCode,
    taxes,
    clientSourceId: d.clientSourceId,
    projectSourceId: d.projectSourceId,
    billable: d.billable,
    receiptFileSourceId: d.receipt?.fileSourceId ?? "",
    receiptUrl: d.receipt?.url ?? "",
    receiptFilename: d.receipt?.filename ?? "",
    receiptMediaType: d.receipt?.mediaType ?? "",
  };
}

/** The expense form's values for a recurring expense's stored template. */
function expenseValuesFromTemplate(t: Record<string, unknown>, today: string): ExpenseValues {
  const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const templateCurrency = str(t.currencyCode) || defaultCurrency();
  const taxes: ExpenseTaxEntry[] = [1, 2]
    .filter(
      (n) =>
        t[`taxName${n}`] || Number(t[`taxAmount${n}`] ?? 0) || Number(t[`taxPercent${n}`] ?? 0),
    )
    .map((n) => ({
      id: `tax-${n}`,
      name: str(t[`taxName${n}`]),
      percent: Number(t[`taxPercent${n}`] ?? 0) ? String(Number(t[`taxPercent${n}`])) : "",
      amount: storedMoney(amt(t[`taxAmount${n}`]), templateCurrency),
    }));
  // Stored amounts include tax unless the template says otherwise; the form edits the subtotal.
  // In thousandths, so a KWD template keeps its fils (#460).
  const total = amt(t.amount);
  const subtotal =
    t.taxInclusive === false
      ? total
      : fromMinor(
          toMinor(total, 3) - taxes.reduce((sum, x) => sum + toMinor(amt(x.amount), 3), 0),
          3,
        );
  return {
    ...emptyExpense(today),
    vendor: str(t.vendor),
    categorySourceId: str(t.categorySourceId),
    description: str(t.notes ?? t.description),
    amount: subtotal ? storedMoney(subtotal, templateCurrency) : "",
    currencyCode: templateCurrency,
    taxes,
    billable: Boolean(t.billable),
    clientSourceId: str(t.clientSourceId),
    projectSourceId: str(t.projectSourceId),
    markupPercent: String(Number(t.markupPercent ?? 0) || 0),
  };
}

export function RecurringExpenseEditPage() {
  const { recurringExpenseId } = useParams({
    from: "/recurring-expenses/$recurringExpenseId/edit",
  });
  const navigate = useNavigate();
  const toast = useToast();
  const today = useToday();
  const { data, isLoading, error } = useRecurringExpense(recurringExpenseId);
  const update = useUpdateRecurringExpense();
  const [schedule, setSchedule] = useState<ScheduleValues | null>(null);
  if (isLoading) return <Loading />;
  if (!data)
    return (
      <NotFoundState
        title="Recurring expense not found"
        error={error}
        onBack={() => navigate({ to: "/recurring-expenses" })}
        backLabel="Back to recurring expenses"
      />
    );
  const current = schedule ?? scheduleFromTemplate(data, today);
  const back = () => navigate({ to: "/recurring-expenses" });
  return (
    <ExpenseForm
      initial={{ ...expenseValuesFromTemplate(data.template ?? {}, today), date: current.nextDate }}
      title="Edit Recurring Expense"
      saving={update.isPending}
      recurring
      saveLabel="Save Recurring Expense"
      settings={<RecurringSettingsBox enabled schedule={current} onScheduleChange={setSchedule} />}
      onCancel={back}
      onSubmit={async (v) => {
        const problem = scheduleProblem(current, "expense", data.occurrences);
        if (problem) throw new FormProblem(problem);
        await update.mutateAsync({
          sourceId: recurringExpenseId,
          body: {
            ...schedulePayload(current, data.occurrences),
            template: templateFromExpensePayload(expenseValuesToPayload(v)),
          },
        });
        toast("Recurring expense saved. Expenses already created are unchanged.", "success");
        back();
      }}
    />
  );
}

type ExpenseDetail = ExpenseRow & {
  subtotalAmount?: string | null;
  projectSourceId?: string | null;
  clientSourceId?: string | null;
  markupPercent?: string | null;
  taxes?: Array<{
    slot: number;
    taxName: string | null;
    taxPercent: string | null;
    taxAmount: string | null;
  }>;
  attachments?: Array<{ sourceId: string; fileSourceId: string | null; mediaType: string | null }>;
};

export function ExpenseEditPage() {
  const { expenseId } = useParams({ from: "/expenses/$expenseId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<ExpenseDetail>("expenses", expenseId);
  const update = useUpdateResource("expenses");
  const loadedVersion = useLoadedVersion(data?.version);
  const today = useToday();
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Expense not found"
        error={error}
        onBack={() => navigate({ to: "/expenses" })}
        backLabel="Back to expenses"
      />
    );
  const e = data.data;
  const raw = (e.rawJson ?? {}) as Raw;

  // Taxes come from the stored tax rows; the subtotal is the total minus those taxes.
  const existingTaxes: ExpenseTaxEntry[] = (e.taxes ?? []).map((t) => ({
    id: `tax-${t.slot}`,
    name: t.taxName ?? "",
    percent: t.taxPercent && Number(t.taxPercent) !== 0 ? String(Number(t.taxPercent)) : "",
    amount: storedMoney(amt(t.taxAmount), e.currencyCode),
  }));
  const receipt = (e.attachments ?? [])[0];
  const receiptFileSourceId = receipt?.fileSourceId ?? "";

  const initial: ExpenseValues = {
    vendor: e.vendor ?? String(raw.vendor ?? ""),
    categorySourceId: e.categorySourceId ?? e.category_source_id ?? String(raw.categoryid ?? ""),
    date: e.date ?? today,
    description: e.notes ?? String(raw.notes ?? ""),
    amount: String(e.subtotalAmount ?? e.amount ?? ""),
    amountIncludesTax: false,
    currencyCode: e.currencyCode ?? e.currency_code ?? defaultCurrency(),
    taxes: existingTaxes,
    billable: Boolean(e.billable ?? raw.billable),
    clientSourceId: e.clientSourceId ?? e.client_source_id ?? "",
    projectSourceId: e.projectSourceId ?? "",
    markupPercent: String(Number(e.markupPercent ?? raw.markup_percent ?? 0) || 0),
    receiptFileSourceId,
    // Older (imported) receipts have no file ID; they are served by attachment ID.
    receiptUrl: receiptFileSourceId
      ? fileContentUrl(receiptFileSourceId)
      : receipt
        ? fileContentUrl(receipt.sourceId)
        : "",
    receiptFilename: receipt ? "Attached receipt" : "",
    receiptMediaType: receipt?.mediaType ?? "",
  };
  const back = () => navigate({ to: "/expenses" });
  return (
    <ExpenseForm
      initial={initial}
      title="Edit Expense"
      allowZero
      saving={update.isPending}
      onCancel={back}
      onSubmit={async (v) => {
        // A legacy receipt without a file ID can't be "kept" by ID: only send a change the user made.
        const unchanged = !receiptFileSourceId && v.receiptUrl === initial.receiptUrl;
        const body = expenseValuesToPayload(
          unchanged ? { ...v, receiptFileSourceId: "" } : v,
          receiptFileSourceId,
        );
        if (!receiptFileSourceId && receipt && !v.receiptUrl) body.receiptFileSourceId = null;
        await update.mutateAsync({
          sourceId: expenseId,
          body,
          expectedVersion: loadedVersion.current,
        });
        toast("Expense saved", "success");
        back();
      }}
    />
  );
}

// ============================ Item / Project / Vendor / Bill ============================

/**
 * Track Inventory, as in FreshBooks (support.freshbooks.com/hc/en-us/articles/360004173612): the
 * count in stock goes down as invoices for the item are sent, and the items list flags it as low on
 * stock at or below the threshold (out of stock at 0).
 */
type StockValues = { track: boolean; inventory: string; threshold: string };
const NO_STOCK: StockValues = { track: false, inventory: "", threshold: "0" };

function stockPayload(v: StockValues) {
  return v.track
    ? { trackInventory: true, inventory: v.inventory.trim() || "0", lowStockThreshold: v.threshold }
    : { trackInventory: false };
}

function StockFields({
  value,
  onChange,
}: {
  value: StockValues;
  onChange: (v: StockValues) => void;
}) {
  return (
    <>
      <Field label="Inventory" full>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="checkbox"
            className="ui-checkbox"
            checked={value.track}
            onChange={(e) => onChange({ ...value, track: e.target.checked })}
          />
          <span>Track inventory: sending an invoice for this item reduces its stock</span>
        </label>
      </Field>
      {value.track ? (
        <>
          <DecimalField
            label="In stock"
            value={value.inventory}
            onChange={(v) => onChange({ ...value, inventory: v })}
            allowNegative
            maxDecimals={4}
          />
          <DecimalField
            label="Low-stock warning at"
            value={value.threshold}
            onChange={(v) => onChange({ ...value, threshold: v })}
            maxDecimals={4}
          />
        </>
      ) : null}
    </>
  );
}

export function ItemFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [nameError, checkName] = useFieldError();
  const create = useCreateResource("items");
  const [f, setF] = useState({
    name: "",
    description: "",
    sku: "",
    unit_cost: "",
    taxSourceId: "",
  });
  const [stock, setStock] = useState<StockValues>(NO_STOCK);
  const set = (k: keyof typeof f) => (v: string | boolean) => setF((s) => ({ ...s, [k]: v }));
  const taxesQuery = useResourceList<GenericRow>("taxes");
  const taxOptions: Option[] = [
    { value: "", label: "No tax" },
    ...(taxesQuery.data ?? []).map((t) => {
      const raw = (t.rawJson ?? {}) as Raw;
      return {
        value: t.sourceId,
        label: `${String(raw.name ?? t.title ?? "Tax")} (${amt(raw.amount ?? t.amount)}%)`,
      };
    }),
  ];
  return (
    <FormShell
      unsavedValues={[f, stock]}
      title="New Item"
      onCancel={() => navigate({ to: "/items" })}
      onSave={guardSave(toast, async () => {
        checkName(Boolean(f.name.trim()), "Enter an item name.");
        await create.mutateAsync({
          ...f,
          ...stockPayload(stock),
          title: f.name,
          type: "item",
          amount: f.unit_cost,
          unit_cost: { amount: f.unit_cost || "0.00", code: defaultCurrency() },
          tax1: f.taxSourceId || 0,
        });
        toast("Item created", "success");
        navigate({ to: "/items" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <TextField label="Name" value={f.name} onChange={set("name")} required error={nameError} />
        <TextField label="SKU" value={f.sku} onChange={set("sku")} />
        <TextField label="Description" value={f.description} onChange={set("description")} full />
        <Field label="Rate / Unit Cost">
          <MoneyInput
            currency={defaultCurrency()}
            value={f.unit_cost}
            onChange={set("unit_cost")}
            maxDecimals={UNIT_COST_DECIMALS}
          />
        </Field>
        <StockFields value={stock} onChange={setStock} />
        <Field label="Tax">
          {taxOptions.length > 1 ? (
            <Select value={f.taxSourceId} options={taxOptions} onChange={set("taxSourceId")} />
          ) : (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
              No taxes set up yet. <a href="/settings">Add taxes in Settings</a>.
            </div>
          )}
        </Field>
      </div>
    </FormShell>
  );
}

/** The client's active retainer, which a project can apply its time to (FreshBooks "Apply Time to Retainer"). */
function useClientRetainer(clientId: string): GenericRow | null {
  const retainers = useResourceList<GenericRow>("retainers");
  if (!clientId) return null;
  return (
    (retainers.data ?? []).find(
      (r) =>
        String(r.clientSourceId ?? "") === clientId &&
        Number((r as Raw).visibilityState ?? 0) === 0 &&
        String(r.status ?? "active").toLowerCase() === "active",
    ) ?? null
  );
}

/** "Apply time to retainer" for a project: shown only when its client has an active retainer. */
function ProjectRetainerField({
  retainer,
  checked,
  onChange,
}: {
  retainer: GenericRow | null;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  if (!retainer) return null;
  return (
    <Field label="Retainer" full>
      <Toggle
        checked={checked}
        onChange={onChange}
        label={`Apply time to retainer${retainer.title ? ` (${String(retainer.title)})` : ""}`}
      />
    </Field>
  );
}

type TeamMemberOption = { userSourceId: string; name: string; active: boolean };

/** Active team members, for the project manager picker (roles that can list the team). */
function useProjectManagerOptions(): Option[] | null {
  const can = useCanRequest();
  const allowed = can("GET", "/api/team-members") && can("POST", "/api/resources/projects");
  const q = useQuery({
    queryKey: ["team-members", "project-managers"],
    queryFn: async (): Promise<TeamMemberOption[]> => {
      const res = await fetch("/api/team-members", { credentials: "same-origin" });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
      return (json.data ?? []).map((m) => ({
        userSourceId: String(m.userSourceId ?? ""),
        name:
          String(m.fullName ?? "").trim() ||
          [m.firstName, m.lastName].filter(Boolean).join(" ").trim() ||
          String(m.email ?? ""),
        active: m.active !== false,
      }));
    },
    enabled: allowed,
    staleTime: 60_000,
    meta: { silentError: true },
  });
  if (!allowed) return null;
  return (q.data ?? [])
    .filter((m) => m.active && m.userSourceId)
    .map((m) => ({ value: m.userSourceId, label: m.name || m.userSourceId }));
}

/**
 * Project manager (FreshBooks: one per project; they can edit it and see the team's time) and
 * client access (the invited client sees the project's discussion and files in their account).
 */
function ProjectTeamFields({
  managerId,
  onManager,
  hasClient,
  clientAccess,
  onClientAccess,
  invite,
  onInvite,
}: {
  managerId: string;
  onManager: (v: string) => void;
  hasClient: boolean;
  clientAccess: boolean;
  onClientAccess: (v: boolean) => void;
  /** "Email the client an invitation", offered while Client Access is being turned on (#554). */
  invite: boolean | null;
  onInvite: (v: boolean) => void;
}) {
  const options = useProjectManagerOptions();
  return (
    <>
      {options ? (
        <Field label="Project Manager">
          <Select
            value={managerId}
            options={[
              { value: "", label: "No project manager" },
              ...options,
              ...(managerId && !options.some((o) => o.value === managerId)
                ? [{ value: managerId, label: "Former team member" }]
                : []),
            ]}
            onChange={onManager}
          />
        </Field>
      ) : null}
      {hasClient ? (
        <Field label="Client Access" full>
          <Toggle
            checked={clientAccess}
            onChange={onClientAccess}
            label="Invite the client: they see this project's discussion and files in their client account"
          />
          {clientAccess && invite !== null ? (
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 13.5,
                cursor: "pointer",
                marginTop: 8,
              }}
            >
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={invite}
                onChange={(e) => onInvite(e.target.checked)}
              />
              <span>Email the client an invitation with a link to the project</span>
            </label>
          ) : null}
        </Field>
      ) : null}
    </>
  );
}

/**
 * What stayed with the previous client when a project moved (#660): unbilled expenses in another
 * currency than the new client's, or unbilled expenses and time when the project became internal.
 * "" when nothing stayed; else a sentence starting with a space.
 */
export function keptWithPreviousClientNote(
  expenses: Array<{ amount: string; currencyCode: string; reason?: "currency" | "internal" }>,
  time: Array<{ seconds: number }>,
): string {
  if (expenses.length === 0 && time.length === 0) return "";
  const internal = time.length > 0 || expenses.some((e) => e.reason === "internal");
  const parts: string[] = [];
  if (time.length > 0)
    parts.push(
      `${time.length === 1 ? "1 unbilled time entry" : `${time.length} unbilled time entries`} (${formatDuration(
        time.reduce((sum, t) => sum + (Number(t.seconds) || 0), 0),
      )})`,
    );
  if (expenses.length > 0)
    parts.push(
      `${expenses.length === 1 ? "1 unbilled expense" : `${expenses.length} unbilled expenses`} (${expenses
        .map((e) => moneyWithCode(Number(e.amount) || 0, e.currencyCode))
        .join(", ")})`,
    );
  const what = parts.join(" and ");
  const count = time.length + expenses.length;
  return internal
    ? ` ${what[0].toUpperCase()}${what.slice(1)} stayed with the previous client, so ${count === 1 ? "it" : "they"} can still be invoiced: an internal project bills no one.`
    : ` ${what[0].toUpperCase()}${what.slice(1)} stayed with the previous client: ${count === 1 ? "it's" : "they're"} in another currency than the new client's.`;
}

/**
 * What a project move did to its recurring expenses (#660): the ones taken off the project, which
 * keep recording expenses for the previous client. "" when none were. Starts with a space.
 */
export function recurringExpensesMovedNote(
  templates: Array<{ vendor: string; action: "moved" | "detached" }>,
): string {
  const detached = templates.filter((t) => t.action === "detached");
  if (detached.length === 0) return "";
  const names = detached.map((t) => t.vendor || "Recurring expense").join(", ");
  return ` ${detached.length === 1 ? "A recurring expense" : `${detached.length} recurring expenses`} (${names}) ${detached.length === 1 ? "is" : "are"} no longer on this project and still record${detached.length === 1 ? "s" : ""} expenses for the previous client.`;
}

/** The save toast, with whether the client was emailed an invitation (#554). */
export function projectSavedMessage(saved: string, res: unknown): [string, "success" | "error"] {
  const r = res as {
    clientInvite?: { sent: boolean; email?: string; message?: string };
    expensesKeptWithPreviousClient?: Array<{
      amount: string;
      currencyCode: string;
      reason?: "currency" | "internal";
    }>;
    timeKeptWithPreviousClient?: Array<{ seconds: number }>;
    recurringExpensesOnMove?: Array<{ vendor: string; action: "moved" | "detached" }>;
  } | null;
  const keptNote =
    keptWithPreviousClientNote(
      r?.expensesKeptWithPreviousClient ?? [],
      r?.timeKeptWithPreviousClient ?? [],
    ) + recurringExpensesMovedNote(r?.recurringExpensesOnMove ?? []);
  const invite = r?.clientInvite;
  if (!invite) return [keptNote ? `${saved}.${keptNote}` : saved, "success"];
  return invite.sent
    ? [`${saved}. Invitation emailed to ${invite.email}.${keptNote}`, "success"]
    : [`${saved}, but the invitation wasn't sent: ${invite.message}${keptNote}`, "error"];
}

export function ProjectFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [nameError, checkName] = useFieldError();
  const [flatRateError, checkFlatRate] = useFieldError();
  const create = useCreateResource("projects");

  const initialProjectType = useMemo(() => {
    if (typeof window === "undefined") return "fixed_price";
    const params = new URLSearchParams(window.location.search);
    const t = (
      params.get("type") ||
      params.get("projectType") ||
      params.get("billingMethod") ||
      ""
    ).toLowerCase();
    if (t.includes("hour")) return "hourly_rate";
    if (t.includes("fix") || t.includes("flat")) return "fixed_price";
    return "fixed_price";
  }, []);

  // "New Project" from a client's page opens this form with ?clientId=.
  const presetClientId = useNewDocumentClientId();
  const [f, setF] = useState({
    title: "",
    client_id: presetClientId ?? "",
    project_type: initialProjectType,
    billing_method: "project_rate",
    fixed_price: "",
    rate: "",
    budget_hours: "",
    expense_markup: "",
    due_date: "",
    description: "",
  });
  const [applyToRetainer, setApplyToRetainer] = useState(false);
  const [managerId, setManagerId] = useState<string | null>(null);
  const [clientAccess, setClientAccess] = useState(false);
  const [sendInvite, setSendInvite] = useState(true);
  const clientRetainer = useClientRetainer(f.client_id);
  const currentUserId = useCurrentUser().id;
  // The project's services: Settings → Time Tracking's defaults until picked here.
  const serviceOptions = useResourceList<GenericRow>("services").data ?? [];
  const defaultServiceIds = (useBusinessProfile().defaultProjectServiceIds ?? []).filter((id) =>
    serviceOptions.some((o) => String(o.sourceId) === id),
  );
  const [serviceIds, setServiceIds] = useState<string[] | null>(null);

  useEffect(() => {
    setF((prev) => ({ ...prev, project_type: initialProjectType }));
  }, [initialProjectType]);

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  return (
    <FormShell
      unsavedValues={[f, applyToRetainer, managerId, clientAccess]}
      title={f.project_type === "hourly_rate" ? "New Hourly Project" : "New Flat Rate Project"}
      onCancel={() => navigate({ to: "/projects" })}
      onSave={guardSave(toast, async () => {
        checkName(Boolean(f.title.trim()), "Enter a project name.");
        const flat = f.project_type === "fixed_price";
        checkFlatRate(
          !flat || (Number.isFinite(Number(f.fixed_price)) && Number(f.fixed_price) > 0),
          "Enter a flat rate amount greater than zero.",
        );
        const res = await create.mutateAsync({
          title: f.title.trim(),
          description: f.description,
          dueDate: f.due_date || null,
          projectType: f.project_type,
          billingMethod: flat ? "project_rate" : f.billing_method,
          ...(flat ? { fixedPrice: f.fixed_price || "0" } : { rate: f.rate || "0" }),
          budgetHours: f.budget_hours || null,
          ...(f.expense_markup ? { expenseMarkupPercent: f.expense_markup } : {}),
          clientSourceId: f.client_id || null,
          retainerId: clientRetainer && applyToRetainer ? clientRetainer.sourceId : null,
          // Left alone, the server makes whoever creates the project its manager.
          ...(managerId !== null ? { projectManagerId: managerId || null } : {}),
          clientAccess: Boolean(f.client_id) && clientAccess,
          ...(f.client_id && clientAccess && sendInvite ? { sendClientInvite: true } : {}),
          // Left alone, the server starts the project with the default services.
          ...(serviceIds !== null ? { serviceIds } : {}),
        });
        toast(...projectSavedMessage("Project created", res));
        navigate({ to: "/projects" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <TextField
          label="Project Name"
          value={f.title}
          onChange={(v) => set("title", v)}
          error={nameError}
          required
          full
          placeholder="e.g. Website redesign"
        />
        <Field label="Client">
          <ClientPicker
            value={f.client_id}
            options={[{ value: "", label: "Internal Project (No Client)" }]}
            onChange={(v) => set("client_id", v)}
            placeholder="Internal Project"
          />
        </Field>
        <Field label="Project Type">
          <Select
            value={f.project_type}
            options={[
              { value: "fixed_price", label: "Flat Rate Project" },
              { value: "hourly_rate", label: "Hourly Project" },
            ]}
            onChange={(v) => {
              set("project_type", v);
              if (v !== "fixed_price") checkFlatRate(true, "");
            }}
          />
        </Field>
        {f.project_type === "fixed_price" ? (
          <Field label={`Flat Rate Amount (${defaultCurrency()})`} required error={flatRateError}>
            <MoneyInput
              currency={defaultCurrency()}
              value={f.fixed_price}
              onChange={(v) => set("fixed_price", v)}
            />
          </Field>
        ) : (
          <>
            <Field label="Bill Time At">
              <Select
                value={f.billing_method}
                options={BILLING_METHODS.map((b) => ({ value: b.value, label: b.label }))}
                onChange={(v) => set("billing_method", v)}
              />
            </Field>
            <Field label={`Project Rate (${defaultCurrency()} / hr)`}>
              <MoneyInput
                currency={defaultCurrency()}
                value={f.rate}
                onChange={(v) => set("rate", v)}
              />
            </Field>
          </>
        )}
        <DecimalField
          label="Estimated Hours Budget"
          value={f.budget_hours}
          onChange={(v) => set("budget_hours", v)}
          maxDecimals={2}
          maxIntegerDigits={6}
          placeholder="e.g. 40"
        />
        <DecimalField
          label="Expense Markup (%)"
          value={f.expense_markup}
          onChange={(v) => set("expense_markup", v)}
          maxDecimals={2}
          maxIntegerDigits={4}
          placeholder="0"
        />
        <Field label="End / Due Date">
          <DatePicker value={f.due_date} onChange={(v) => set("due_date", v)} />
        </Field>
        <Field label="Project Scope & Description" full>
          <textarea
            className="input"
            rows={3}
            value={f.description}
            onChange={(e) => set("description", e.target.value)}
          />
        </Field>
        <ServicesChecklist
          legend="Services"
          hint="The services time on this project is logged to. With none selected, every service is offered."
          services={serviceOptions}
          value={serviceIds ?? defaultServiceIds}
          onChange={setServiceIds}
        />
        <ProjectTeamFields
          managerId={managerId ?? currentUserId}
          onManager={setManagerId}
          hasClient={Boolean(f.client_id)}
          clientAccess={clientAccess}
          onClientAccess={setClientAccess}
          invite={sendInvite}
          onInvite={setSendInvite}
        />
        <ProjectRetainerField
          retainer={clientRetainer}
          checked={applyToRetainer}
          onChange={setApplyToRetainer}
        />
      </div>
    </FormShell>
  );
}

export function VendorFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [nameError, checkName] = useFieldError();
  const create = useCreateResource("billVendors");
  const [f, setF] = useState({
    name: "",
    contactName: "",
    email: "",
    phone: "",
    website: "",
    currencyCode: defaultCurrency(),
    accountNumber: "",
  });
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  return (
    <FormShell
      unsavedValues={f}
      title="New Vendor"
      onCancel={() => navigate({ to: "/vendors" })}
      onSave={guardSave(toast, async () => {
        checkName(Boolean(f.name.trim()), "Enter the vendor name.");
        await create.mutateAsync({
          ...f,
          name: f.name.trim(),
          vendor_name: f.name.trim(),
          title: f.name.trim(),
          status: "active",
        });
        toast("Vendor created", "success");
        navigate({ to: "/vendors" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <TextField
          label="Vendor Name"
          value={f.name}
          onChange={set("name")}
          required
          full
          error={nameError}
        />
        <TextField
          label="Primary Contact Name"
          value={f.contactName}
          onChange={set("contactName")}
        />
        <TextField label="Email" value={f.email} onChange={set("email")} type="email" />
        <TextField label="Phone" value={f.phone} onChange={set("phone")} />
        <TextField
          label="Website"
          value={f.website}
          onChange={set("website")}
          placeholder="https://"
        />
        <TextField label="Account Number" value={f.accountNumber} onChange={set("accountNumber")} />
        <Field label="Default Currency">
          <Select value={f.currencyCode} options={CURRENCIES} onChange={set("currencyCode")} />
        </Field>
      </div>
    </FormShell>
  );
}

/** A project moving to a client in another currency: its rate isn't converted (#682). */
function RateCurrencyNote({
  amount,
  from,
  to,
  keep,
  onKeep,
}: {
  amount: string;
  from: string;
  to: string;
  keep: boolean;
  onKeep: (v: boolean) => void;
}) {
  return (
    <div role="alert" className="muted" style={{ fontSize: 12, marginTop: 4 }}>
      This is {amount} {from} now. The new client is billed in {to}, and the amount isn&apos;t
      converted: enter it in {to}.
      <label style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 4 }}>
        <input type="checkbox" checked={keep} onChange={(e) => onKeep(e.target.checked)} />
        Keep {amount} as {to}
      </label>
    </div>
  );
}

/** On Edit Project, require a positive flat price only when switching to flat or editing the price. */
export function needsPositiveFlatPrice(
  projectType: string,
  fixedPrice: string,
  loaded: { type: string; fixedPrice: string },
): boolean {
  return (
    projectType === "fixed_price" &&
    (loaded.type !== "fixed_price" || Number(fixedPrice || 0) !== Number(loaded.fixedPrice || 0))
  );
}

export function ProjectEditPage() {
  const { projectId } = useParams({ from: "/projects/$projectId/edit" });
  const navigate = useNavigate();
  // Project settings are for roles that see every project, and the project's own manager (#758).
  const canAddProjects = useCanRequest()("POST", "/api/resources/projects");
  const currentUserId = useCurrentUser().id;
  const toast = useToast();
  const [nameError, checkName] = useFieldError();
  const [flatRateError, checkFlatRate] = useFieldError();
  const { data, isLoading, error } = useResource<GenericRow>("projects", projectId);
  const update = useUpdateResource("projects");
  const [f, setF] = useState({
    title: "",
    description: "",
    client_id: "",
    project_type: "fixed_price",
    billing_method: "project_rate",
    fixed_price: "",
    rate: "",
    budget_hours: "",
    expense_markup: "",
    due_date: "",
  });
  const [applyToRetainer, setApplyToRetainer] = useState(false);
  const [managerId, setManagerId] = useState("");
  const [clientAccess, setClientAccess] = useState(false);
  const [sendInvite, setSendInvite] = useState(true);
  const clientRetainer = useClientRetainer(f.client_id);
  const serviceOptions = useResourceList<GenericRow>("services").data ?? [];
  // The project's services as loaded; sent only when changed.
  const [serviceIds, setServiceIds] = useState<string[]>([]);
  const [loadedServiceIds, setLoadedServiceIds] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  // The hours budget as loaded: the field shows it rounded to 2 decimals, so it's only sent when
  // edited (saving unchanged would turn 1h20m into 1h19m48s, #275).
  const [loadedBudget, setLoadedBudget] = useState("");
  // The client and project type as loaded: a change moves the project's time (#343).
  const [loaded, setLoaded] = useState({ client: "", type: "", clientAccess: false });
  // The rate or price as loaded, and in which currency: a client in another currency doesn't
  // silently relabel it (USD 80/hr is not KWD 80/hr, #682).
  const [loadedRates, setLoadedRates] = useState({ rate: "", fixed_price: "" });
  const [keepRate, setKeepRate] = useState(false);
  const oldClientRow = useResource<GenericRow>("clients", loaded.client || undefined).data?.data;
  const newClientRow = useResource<GenericRow>("clients", f.client_id || undefined).data?.data;
  const clientCurrency = (row: GenericRow | undefined, id: string) =>
    (id ? String((row as { currencyCode?: string | null } | undefined)?.currencyCode ?? "") : "") ||
    defaultCurrency();
  const oldCurrency = clientCurrency(oldClientRow, loaded.client);
  const newCurrency = clientCurrency(newClientRow, f.client_id);
  if (data?.data && !ready) {
    const row = data.data as GenericRow & {
      projectType?: string | null;
      billingMethod?: string | null;
      fixedPriceAmount?: string | null;
      flatRate?: string | null;
      rateAmount?: string | null;
      budget?: string | null;
      description?: string | null;
      retainerId?: string | null;
      projectManagerId?: string | null;
      clientAccess?: boolean | null;
    };
    const r = (row.rawJson ?? {}) as Raw;
    const budgetSec = amt(row.budget ?? r.budget);
    setF({
      title: row.title ?? String(r.title ?? ""),
      description: String(row.description ?? r.description ?? ""),
      client_id: String(row.clientSourceId ?? r.client_id ?? ""),
      project_type: String(row.projectType ?? r.project_type ?? "hourly_rate"),
      billing_method: normalizeBillingMethod(
        row.billingMethod ?? (r.billing_method as string | undefined),
      ),
      fixed_price: String(amt(row.fixedPriceAmount ?? row.flatRate ?? r.fixed_price)),
      rate: row.rateAmount != null || r.rate != null ? String(amt(row.rateAmount ?? r.rate)) : "",
      budget_hours: budgetSec > 0 ? String(Math.round((budgetSec / 3600) * 100) / 100) : "",
      expense_markup: projectExpenseMarkup(row) ? String(projectExpenseMarkup(row)) : "",
      due_date: String(r.due_date ?? data.data.dueDate ?? ""),
    });
    setLoadedBudget(budgetSec > 0 ? String(Math.round((budgetSec / 3600) * 100) / 100) : "");
    setLoadedRates({
      rate: row.rateAmount != null || r.rate != null ? String(amt(row.rateAmount ?? r.rate)) : "",
      fixed_price: String(amt(row.fixedPriceAmount ?? row.flatRate ?? r.fixed_price)),
    });
    setLoaded({
      client: String(row.clientSourceId ?? r.client_id ?? ""),
      type: String(row.projectType ?? r.project_type ?? "hourly_rate"),
      clientAccess: Boolean(row.clientAccess),
    });
    setApplyToRetainer(Boolean(row.retainerId));
    setManagerId(String(row.projectManagerId ?? ""));
    setClientAccess(Boolean(row.clientAccess));
    const svcIds = projectServiceIds(row);
    setServiceIds(svcIds);
    setLoadedServiceIds(svcIds);
    setReady(true);
  }
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Project not found"
        error={error}
        onBack={() => navigate({ to: "/projects" })}
        backLabel="Back to projects"
      />
    );
  const back = () => navigate({ to: "/projects/$projectId", params: (p) => ({ ...p, projectId }) });
  if (!canAddProjects && !(currentUserId && projectManagerId(data.data) === currentUserId))
    return (
      <NotFoundState title="You can't edit this project" onBack={back} backLabel="Back to project">
        <p className="muted">
          Your role can view this project and track time on it. An owner, admin or manager (or the
          project's manager) changes its settings.
        </p>
      </NotFoundState>
    );
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  // Client Access is being turned on (it was off, or the project moves to another client).
  const invitesNow =
    Boolean(f.client_id) && clientAccess && (!loaded.clientAccess || f.client_id !== loaded.client);
  // Moving to a client in another currency with the same rate or price: say so, and ask (#682).
  const priceField = f.project_type === "fixed_price" ? "fixed_price" : "rate";
  const currencyMoves =
    f.client_id !== loaded.client && oldCurrency.toUpperCase() !== newCurrency.toUpperCase();
  const rateUnchanged = Number(f[priceField] || 0) > 0 && f[priceField] === loadedRates[priceField];
  const rateNeedsCurrency = currencyMoves && rateUnchanged;
  return (
    <FormShell
      unsavedValues={[f, applyToRetainer, managerId, clientAccess]}
      title={`Edit ${f.title || "Project"}`}
      onCancel={back}
      onSave={guardSave(toast, async () => {
        checkName(Boolean(f.title.trim()), "Enter a project name.");
        const flat = f.project_type === "fixed_price";
        const checkPrice = needsPositiveFlatPrice(f.project_type, f.fixed_price, {
          type: loaded.type,
          fixedPrice: loadedRates.fixed_price,
        });
        checkFlatRate(
          !checkPrice || (Number.isFinite(Number(f.fixed_price)) && Number(f.fixed_price) > 0),
          "Enter a flat rate amount greater than zero.",
        );
        if (rateNeedsCurrency && !keepRate)
          throw new Error(
            `The new client is billed in ${newCurrency}. Enter the ${f.project_type === "fixed_price" ? "flat rate" : "project rate"} in ${newCurrency}, or tick "Keep ${f[priceField]} as ${newCurrency}".`,
          );
        const res = await update.mutateAsync({
          sourceId: projectId,
          body: {
            title: f.title.trim(),
            description: f.description,
            clientSourceId: f.client_id || null,
            dueDate: f.due_date || null,
            projectType: f.project_type,
            ...(flat
              ? { fixedPrice: f.fixed_price || "0" }
              : { rate: f.rate || "0", billingMethod: f.billing_method }),
            ...(f.budget_hours !== loadedBudget ? { budgetHours: f.budget_hours || null } : {}),
            expenseMarkupPercent: f.expense_markup || 0,
            retainerId: clientRetainer && applyToRetainer ? clientRetainer.sourceId : null,
            projectManagerId: managerId || null,
            clientAccess: Boolean(f.client_id) && clientAccess,
            ...(invitesNow && sendInvite ? { sendClientInvite: true } : {}),
            ...([...serviceIds].sort().join() !== [...loadedServiceIds].sort().join()
              ? {
                  // A service deleted since it was picked comes off the project.
                  serviceIds: serviceIds.filter((id) =>
                    serviceOptions.some((o) => String(o.sourceId) === id),
                  ),
                }
              : {}),
          },
        });
        toast(...projectSavedMessage("Project saved", res));
        back();
      })}
      saving={update.isPending}
    >
      <div className="form-grid">
        <TextField
          label="Project Name"
          value={f.title}
          onChange={set("title")}
          required
          full
          error={nameError}
        />
        <Field label="Client">
          <ClientPicker
            value={f.client_id}
            options={[{ value: "", label: "Internal Project (No Client)" }]}
            onChange={(v) => {
              set("client_id")(v);
              // Client Access was for the old client: invite the new one on purpose (#343).
              if (v !== f.client_id) setClientAccess(false);
            }}
            placeholder="Internal Project"
          />
          {loaded.client && f.client_id !== loaded.client ? (
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              The project&apos;s time that isn&apos;t on an invoice, and its unbilled expenses, move
              to the new client. Invoices already made stay with the old client, and so do unbilled
              expenses in another currency than the new client&apos;s: the old client can invoice
              the ones in its own currency.
              {f.client_id
                ? null
                : " As an internal project it bills no one, so its unbilled billable time and unbilled expenses stay with the old client too."}
            </div>
          ) : null}
        </Field>
        <Field label="Project Type">
          <Select
            value={f.project_type}
            options={[
              { value: "fixed_price", label: "Flat Rate" },
              { value: "hourly_rate", label: "Hourly" },
            ]}
            onChange={(v) => {
              set("project_type")(v);
              if (v !== "fixed_price") checkFlatRate(true, "");
            }}
          />
          {loaded.type === "fixed_price" && f.project_type === "hourly_rate" ? (
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              Time already logged stays non-billable. Only time logged from now on bills by the
              hour.
            </div>
          ) : null}
        </Field>
        {f.project_type === "fixed_price" ? (
          <Field label="Flat Rate Amount" required error={flatRateError}>
            <MoneyInput
              currency={newCurrency}
              value={f.fixed_price}
              onChange={set("fixed_price")}
            />
            {rateNeedsCurrency ? (
              <RateCurrencyNote
                amount={f.fixed_price}
                from={oldCurrency}
                to={newCurrency}
                keep={keepRate}
                onKeep={setKeepRate}
              />
            ) : null}
          </Field>
        ) : (
          <>
            <Field label="Bill Time At">
              <Select
                value={f.billing_method}
                options={BILLING_METHODS.map((b) => ({ value: b.value, label: b.label }))}
                onChange={set("billing_method")}
              />
            </Field>
            <Field label="Project Rate (per hour)">
              <MoneyInput currency={newCurrency} value={f.rate} onChange={set("rate")} />
              {rateNeedsCurrency ? (
                <RateCurrencyNote
                  amount={f.rate}
                  from={oldCurrency}
                  to={newCurrency}
                  keep={keepRate}
                  onKeep={setKeepRate}
                />
              ) : null}
            </Field>
          </>
        )}
        <DecimalField
          label="Estimated Hours Budget"
          value={f.budget_hours}
          onChange={set("budget_hours")}
          maxDecimals={2}
          maxIntegerDigits={6}
          placeholder="e.g. 40"
        />
        <DecimalField
          label="Expense Markup (%)"
          value={f.expense_markup}
          onChange={set("expense_markup")}
          maxDecimals={2}
          maxIntegerDigits={4}
          placeholder="0"
        />
        <Field label="Due Date">
          <DatePicker value={f.due_date} onChange={set("due_date")} />
        </Field>
        <Field label="Description" full>
          <textarea
            className="input"
            rows={3}
            value={f.description}
            onChange={(e) => set("description")(e.target.value)}
          />
        </Field>
        <ServicesChecklist
          legend="Services"
          hint="The services time on this project is logged to. With none selected, every service is offered."
          services={serviceOptions}
          value={serviceIds}
          onChange={setServiceIds}
        />
        <ProjectTeamFields
          managerId={managerId}
          onManager={setManagerId}
          hasClient={Boolean(f.client_id)}
          clientAccess={clientAccess}
          onClientAccess={setClientAccess}
          invite={invitesNow ? sendInvite : null}
          onInvite={setSendInvite}
        />
        <ProjectRetainerField
          retainer={clientRetainer}
          checked={applyToRetainer}
          onChange={setApplyToRetainer}
        />
      </div>
    </FormShell>
  );
}

export function ItemEditPage() {
  const { itemId } = useParams({ from: "/items/$itemId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const [nameError, checkName] = useFieldError();
  const { data, isLoading, error } = useResource<GenericRow>("items", itemId);
  const update = useUpdateResource("items");
  const [f, setF] = useState({
    name: "",
    description: "",
    sku: "",
    unit_cost: "",
    taxSourceId: "",
  });
  const [stock, setStock] = useState<StockValues>(NO_STOCK);
  const [ready, setReady] = useState(false);
  const taxesQuery = useResourceList<GenericRow>("taxes");
  const taxOptions: Option[] = [
    { value: "", label: "No tax" },
    ...(taxesQuery.data ?? []).map((t) => {
      const raw = (t.rawJson ?? {}) as Raw;
      return {
        value: t.sourceId,
        label: `${String(raw.name ?? t.title ?? "Tax")} (${amt(raw.amount ?? t.amount)}%)`,
      };
    }),
  ];
  if (data?.data && !ready) {
    const r = (data.data.rawJson ?? {}) as Raw;
    const tax1 = String(
      (data.data as { tax1SourceId?: string | null }).tax1SourceId ?? r.tax1 ?? "",
    );
    setF({
      name: String(r.name ?? data.data.title ?? ""),
      description: String(r.description ?? ""),
      sku: String(r.sku ?? ""),
      unit_cost: String(amt(r.unit_cost ?? data.data.amount)),
      taxSourceId: tax1 && tax1 !== "0" ? tax1 : "",
    });
    const inventory = (data.data as { inventory?: string | null }).inventory;
    setStock({
      track: inventory !== null && inventory !== undefined && String(inventory).trim() !== "",
      inventory: String(inventory ?? ""),
      threshold: String(
        (data.data as { lowStockThreshold?: string }).lowStockThreshold ??
          r.low_stock_threshold ??
          "0",
      ),
    });
    setReady(true);
  }
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Item not found"
        error={error}
        onBack={() => navigate({ to: "/items" })}
        backLabel="Back to items"
      />
    );
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  return (
    <FormShell
      unsavedValues={[f, stock]}
      title={`Edit ${f.name || "Item"}`}
      onCancel={() => navigate({ to: "/items" })}
      onSave={guardSave(toast, async () => {
        checkName(Boolean(f.name.trim()), "Enter an item name.");
        const { taxSourceId, ...rest } = f;
        await update.mutateAsync({
          sourceId: itemId,
          body: {
            ...rest,
            ...stockPayload(stock),
            title: f.name,
            amount: f.unit_cost,
            unit_cost: { amount: f.unit_cost, code: defaultCurrency() },
            tax1SourceId: taxSourceId || "0",
          },
        });
        toast("Item saved", "success");
        navigate({ to: "/items" });
      })}
      saving={update.isPending}
    >
      <div className="form-grid">
        <TextField label="Name" value={f.name} onChange={set("name")} required error={nameError} />
        <TextField label="SKU" value={f.sku} onChange={set("sku")} />
        <TextField label="Description" value={f.description} onChange={set("description")} full />
        <Field label="Rate / Unit Cost">
          <MoneyInput
            currency={defaultCurrency()}
            value={f.unit_cost}
            onChange={set("unit_cost")}
            maxDecimals={UNIT_COST_DECIMALS}
          />
        </Field>
        <StockFields value={stock} onChange={setStock} />
        <Field label="Tax">
          {taxOptions.length > 1 ? (
            <Select value={f.taxSourceId} options={taxOptions} onChange={set("taxSourceId")} />
          ) : (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
              No taxes set up yet. <a href="/settings">Add taxes in Settings</a>.
            </div>
          )}
        </Field>
      </div>
    </FormShell>
  );
}

/** /bills/new: the same bill form as the Bills page's New Bill dialog (src/client/pages/bill-form.tsx). */
export function BillFormPage() {
  const navigate = useNavigate();
  const form = useBillForm({ onSaved: () => void navigate({ to: "/bills" }) });
  return (
    <FormShell
      unsavedValues={form.values}
      title="New Bill"
      onCancel={() => navigate({ to: "/bills" })}
      onSave={() => form.save()}
      saving={form.saving}
    >
      {form.fields}
    </FormShell>
  );
}

// ============================ Shared Modals ============================

export function TeamMemberModal({ onClose }: { onClose: () => void }) {
  const create = useCreateResource("businessMemberships");
  const toast = useToast();
  const [f, setF] = useState({ name: "", email: "", role: "Employee" });
  const [emailError, checkEmail] = useFieldError();
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  const save = guardSave(toast, async () => {
    checkEmail(isValidEmail(f.email), "Enter a valid email address.");
    await create.mutateAsync({ title: f.name, role: f.role, email: f.email, status: "active" });
    toast("Team member invited", "success");
    onClose();
  });
  return (
    <Modal
      title="Add Team Member"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            Send Invite
          </button>
        </>
      }
    >
      <TextField label="Name" value={f.name} onChange={set("name")} />
      <TextField
        label="Email"
        value={f.email}
        onChange={set("email")}
        type="email"
        required
        error={emailError}
      />
      <Field label="Role">
        <Select
          value={f.role}
          options={["Admin", "Manager", "Employee", "Contractor", "Accountant"].map((r) => ({
            value: r,
            label: r,
          }))}
          onChange={set("role")}
        />
      </Field>
    </Modal>
  );
}

/**
 * Manual payment types. "Stripe" and "Credit Note" aren't offered: a Stripe payment is recorded by
 * Stripe itself (and a manual "Stripe" looked like an online one), and credit is applied with Apply
 * Credit, not recorded as a payment type.
 */
export const PAYMENT_METHODS: Option[] = [
  "Check",
  "Cash",
  "Credit Card",
  "Bank Transfer",
  "PayPal",
  "ACH",
  "Other",
].map((m) => ({ value: m, label: m }));

/** The manual types, plus a payment's own type when it isn't one of them (an older "Stripe"). */
export function paymentMethodOptions(current?: string | null): Option[] {
  return current && !PAYMENT_METHODS.some((m) => m.value === current)
    ? [...PAYMENT_METHODS, { value: current, label: current }]
    : PAYMENT_METHODS;
}

/**
 * Options for the Payments list's Payment Method filter: the manual types, plus any other stored
 * payment types in the books (older FreshBooks card types like VISA, applied Credit, Stripe, or
 * imported methods) and the active filter value. Case-insensitive deduplication matches
 * filterPaymentList.
 */
export function paymentMethodFilterOptions(
  stored: ReadonlyArray<string | null | undefined> = [],
  active?: string | null,
): Option[] {
  const out: Option[] = [...PAYMENT_METHODS];
  const seen = new Set(out.map((m) => m.value.toLowerCase()));
  for (const raw of [...stored, active]) {
    const value = (raw ?? "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ value, label: value });
  }
  return out;
}

/** Returns an error message for an invalid payment amount, or null. Overpayment needs confirmation. */
function validatePaymentAmount(
  amount: string,
  outstanding: number,
  currency?: string,
): string | null {
  const n = Number(amount);
  if (!amount.trim() || !Number.isFinite(n) || n <= 0)
    return "Enter a payment amount greater than zero.";
  // 150.005 would show as 150.01 here and be stored as another amount: refuse it, as the server does
  // (a pre-#459 JPY or UGX fraction only when it is exactly what's owed, #508).
  const problem = settleAmountProblem(amount, currency, [outstanding]);
  if (problem) return `${problem}.`;
  if (outstanding > 0 && n > outstanding + 0.0001) {
    const ok = window.confirm(
      `This payment (${money(n, currency)}) is more than the ${money(outstanding, currency)} outstanding. Record it anyway?`,
    );
    if (!ok) return PAYMENT_NOT_RECORDED;
  }
  return null;
}
const PAYMENT_NOT_RECORDED = "Payment not recorded.";
/** The amount field's message for a validatePaymentAmount result (a declined overpayment isn't one). */
const amountFieldError = (error: string | null) =>
  error && error !== PAYMENT_NOT_RECORDED ? error : null;

/**
 * FreshBooks' "Send client a payment notification email" box: the server emails the client a receipt
 * with the amount and the balance left (src/server/notifications). Off by default.
 */
export function PaymentNotificationCheckbox({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: 13.5,
        cursor: "pointer",
        marginTop: 4,
      }}
    >
      <input
        type="checkbox"
        className="ui-checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>Send client a payment notification email</span>
    </label>
  );
}

export function AddPaymentPickerModal({ onClose }: { onClose: () => void }) {
  const create = useCreateResource("payments");
  const toast = useToast();
  // Owed invoices are searched on the server as you type (#492).
  const [sel, setSel] = useState<InvoiceRow | undefined>();
  const invoiceId = sel?.sourceId ?? "";
  const [amount, setAmount] = useState("");
  const today = useToday();
  const [date, setDate] = useState(today);
  useEffect(() => setDate(today), [today]);
  const [type, setType] = useState("Bank Transfer");
  const [amountError, setAmountError] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [notifyClient, setNotifyClient] = useState(false);
  const save = async () => {
    if (!invoiceId) {
      toast("Select an invoice", "error");
      return;
    }
    const error = validatePaymentAmount(
      amount,
      Number(sel?.outstanding ?? 0),
      sel?.currencyCode ?? undefined,
    );
    setAmountError(amountFieldError(error));
    if (error) {
      toast(error, "error");
      focusFirstInvalid();
      return;
    }
    try {
      // The server recomputes the invoice's paid/outstanding/status from its payments.
      await create.mutateAsync({
        invoiceSourceId: invoiceId,
        clientSourceId: sel?.clientSourceId,
        amount: storedMoney(amount, sel?.currencyCode || defaultCurrency()),
        date,
        type,
        note: notes,
        currencyCode: sel?.currencyCode || defaultCurrency(),
        sendClientNotification: notifyClient,
      });
      toast("Payment recorded", "success");
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't record the payment", "error");
    }
  };
  return (
    <Modal
      title="Add a Payment"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            Add Payment
          </button>
        </>
      }
    >
      <Field label="Invoice">
        <OwedInvoicePicker
          value={invoiceId}
          selected={sel}
          onChange={(_v, inv) => {
            setSel(inv);
            setAmount(String(inv?.outstanding ?? ""));
          }}
        />
      </Field>
      <Field label="Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      <Field label="Amount" error={amountError}>
        <MoneyInput
          value={amount}
          onChange={setAmount}
          currency={sel?.currencyCode ?? defaultCurrency()}
          maxDecimals={settleDecimals(sel?.currencyCode ?? defaultCurrency(), [sel?.outstanding])}
        />
      </Field>
      <Field label="Payment Method">
        <Select value={type} options={paymentMethodOptions(type)} onChange={setType} />
      </Field>
      <TextField
        label="Notes"
        value={notes}
        onChange={setNotes}
        placeholder="Optional reference or check number"
      />
      <PaymentNotificationCheckbox checked={notifyClient} onChange={setNotifyClient} />
    </Modal>
  );
}

export function TimeEntryModal({ onClose }: { onClose: () => void }) {
  const create = useCreateResource("timeEntries");
  const toast = useToast();
  const projects = useResourceList<GenericRow>("projects");
  const projectOptions: Option[] = [
    { value: "", label: "No project" },
    ...(projects.data ?? []).map((p) => ({ value: p.sourceId, label: p.title ?? p.sourceId })),
  ];
  const [project_id, setProject] = useState("");
  const [hours, setHours] = useState("1");
  const [note, setNote] = useState("");
  const today = useToday();
  const [date, setDate] = useState(today);
  const save = guardSave(toast, async () => {
    await create.mutateAsync({
      title: note || "Time entry",
      project_id,
      note,
      duration: Math.round(Number(hours || 0) * 3600),
      started_at: date,
      billable: true,
      type: "time",
    });
    toast("Time logged", "success");
    onClose();
  });
  return (
    <Modal
      title="Log Time"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            {create.isPending ? "Saving…" : "Log Time"}
          </button>
        </>
      }
    >
      <Field label="Project">
        <Select value={project_id} options={projectOptions} onChange={setProject} />
      </Field>
      <Field label="Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      <DecimalField
        label="Hours"
        value={hours}
        onChange={setHours}
        maxDecimals={4}
        maxIntegerDigits={4}
      />
      <Field label="Note">
        <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Modal>
  );
}

export function AssignProjectModal({
  current,
  clientSourceId,
  billedWork = false,
  onAssign,
  onClose,
}: {
  current?: string;
  /** The invoice's client: only their projects are offered (the API refuses another client's). */
  clientSourceId: string | null;
  /** The invoice bills tracked time or expenses, which stay on the project they came from. */
  billedWork?: boolean;
  onAssign: (projectId: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const projects = useResourceList<GenericRow>("projects");
  const options: Option[] = [
    { value: "", label: "No project" },
    ...invoiceProjectChoices(projects.data ?? [], clientSourceId, current ?? "").map((p) => ({
      value: p.sourceId,
      label: p.title ?? p.sourceId,
    })),
  ];
  const [project, setProject] = useState(current ?? "");
  return (
    <Modal
      title="Assign to Project"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => onAssign(project)}>
            Assign
          </button>
        </>
      }
    >
      <Field label="Project">
        <Select value={project} options={options} onChange={setProject} />
      </Field>
      {options.length === 1 && <p className="muted">This invoice's client has no projects.</p>}
      {billedWork && (
        <p className="muted" role="note">
          This invoice bills tracked time or expenses. They stay on the project they were logged to;
          only the invoice's project link changes.
        </p>
      )}
    </Modal>
  );
}

export function HistoryModal({
  events,
  onClose,
}: {
  events: Array<{ when: string; text: string }>;
  onClose: () => void;
}) {
  return (
    <Modal
      title="History & Audit Log"
      onClose={onClose}
      footer={
        <button className="btn primary" onClick={onClose}>
          Close
        </button>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 0 }}>
        {events.length === 0 && <p className="muted">No history yet.</p>}
        {events.map((e, i) => (
          <div
            key={i}
            style={{
              display: "flex",
              gap: 12,
              padding: "10px 0",
              borderBottom: i < events.length - 1 ? "1px solid var(--border)" : 0,
            }}
          >
            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                background: "var(--accent)",
                marginTop: 5,
                flex: "none",
              }}
            />
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>{e.text}</div>
              <div className="faint" style={{ fontSize: 12 }}>
                {e.when}
              </div>
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/**
 * Add a Payment, or (with `payment`) edit one from the invoice, as FreshBooks does: "Go to the
 * bottom of the invoice to find the payments associated. Select the payment you want to edit. Edit
 * any information as needed, and select Save". A payment taken online (Stripe, PayPal) is what the
 * gateway took: only its notes change, and money goes back with Refund.
 */
export function PaymentModal({
  invoiceSourceId,
  clientSourceId,
  currency,
  outstanding: invoiceOutstanding,
  payment,
  prefill,
  onClose,
}: {
  invoiceSourceId: string;
  clientSourceId: string | null;
  currency: string;
  outstanding: number;
  payment?: EditablePayment;
  /** A new payment's amount when it isn't the whole balance: the deposit or next installment due. */
  prefill?: PaymentPrefill;
  onClose: () => void;
}) {
  const create = useCreateResource("payments");
  const update = useUpdateResource("payments");
  const editing = Boolean(payment);
  const notesOnly = payment ? isNotesOnlyPayment(payment) : false;
  // The version the payment had when the form opened: a save over someone else's edit is refused.
  const openedVersion = useOpenedVersion("payments", payment?.sourceId);
  // What was owed before this payment: the balance an edited amount is checked against.
  const outstanding = payment ? owedBeforePayment(invoiceOutstanding, payment) : invoiceOutstanding;
  const qc = useQueryClient();
  const toast = useToast();
  // FreshBooks fills "the full outstanding total, the full deposit, or the next available payment
  // schedule" (documents/payment-prefill.ts).
  const startAmount = !payment && prefill && prefill.amount > 0 ? prefill.amount : outstanding;
  const [amountError, setAmountError] = useState<string | null>(null);
  const [amount, setAmount] = useState(
    payment
      ? moneyText(payment.amount ?? 0, currency)
      : startAmount > 0
        ? moneyText(startAmount, currency)
        : "",
  );
  const prefillHint =
    !payment && prefill && prefill.amount > 0
      ? prefill.kind === "deposit"
        ? `The deposit still due. ${money(outstanding, currency)} is owed in all.`
        : prefill.kind === "installment"
          ? `Installment ${prefill.position} of ${prefill.count}. ${money(outstanding, currency)} is owed in all.`
          : null
      : null;
  const today = useToday();
  const [date, setDate] = useState(payment?.date || today);
  useEffect(() => {
    if (!editing) setDate(today);
  }, [today, editing]);
  const [type, setType] = useState(payment?.type || "Bank Transfer");
  const [notes, setNotes] = useState(payment?.note ?? "");
  const [notifyClient, setNotifyClient] = useState(false);
  // Payments above what is still owed become credit on the client's account (an Overpayment credit):
  // say so first, as the Payments page does.
  // In thousandths: exact for KWD's fils as well as cents.
  const excessCents = toThousandths(amount) - toThousandths(Math.max(0, outstanding));
  // The client's credit in this currency can pay the invoice instead, in one click.
  // Only this client's credits (#492).
  const creditsQuery = useResourceList<GenericRow>("creditNotes", undefined, {
    list: { clientSourceId: clientSourceId ?? undefined },
    enabled: Boolean(clientSourceId),
  });
  const credits = availableCredits(creditsQuery.data ?? [], clientSourceId, currency);
  const creditCents = credits.reduce((acc, c) => acc + creditRemainingThousandths(c), 0);
  const outstandingCents = toThousandths(Math.max(0, outstanding));
  const applicableCents = Math.min(creditCents, outstandingCents);
  const [applying, setApplying] = useState(false);
  // Set before the requests go out (state lags a render): a double click applies the credit once.
  const applyingRef = useRef(false);
  const applyCredit = async () => {
    if (applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    try {
      const applied = await applyCreditsToInvoice(invoiceSourceId, credits, outstandingCents);
      qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
      qc.invalidateQueries({ queryKey: ["resources", "clients"] });
      toast(`Applied ${money(thousandthsToAmount(applied), currency)} of credit`, "success");
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't apply the credit", "error");
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };
  const saveEdit = async (edited: EditablePayment) => {
    if (!notesOnly) {
      const error = validatePaymentAmount(amount, outstanding, currency);
      setAmountError(amountFieldError(error));
      if (error) {
        toast(error, "error");
        focusFirstInvalid();
        return;
      }
    }
    const body = paymentEditBody(edited, { amount, date, type, notes }, currency);
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    try {
      // The server keeps the invoice's paid/outstanding/status and any Overpayment credit in step.
      await update.mutateAsync({
        sourceId: edited.sourceId,
        body,
        expectedVersion: openedVersion.current,
      });
      qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
      qc.invalidateQueries({ queryKey: ["resources", "clients"] });
      toast(notesOnly ? "Payment notes updated" : "Payment updated", "success");
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't save the payment", "error");
    }
  };
  const save = async () => {
    if (payment) return saveEdit(payment);
    const error = validatePaymentAmount(amount, outstanding, currency);
    setAmountError(amountFieldError(error));
    if (error) {
      toast(error, "error");
      focusFirstInvalid();
      return;
    }
    // validatePaymentAmount confirms a payment above a balance; an invoice with nothing owed needs its own.
    if (excessCents > 0 && outstanding <= 0) {
      const ok = window.confirm(
        `Nothing is owed on this invoice. Record ${money(Number(amount), currency)} as an overpayment? It becomes credit for the client.`,
      );
      if (!ok) return;
    }
    try {
      // The server recomputes the invoice's paid/outstanding/status from its payments.
      await create.mutateAsync({
        invoiceSourceId,
        clientSourceId,
        // At the currency's scale: KWD 28.861 stays 28.861 (#460).
        amount: storedMoney(amount, currency),
        date,
        type,
        note: notes,
        currencyCode: currency,
        sendClientNotification: notifyClient,
      });
      qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
      qc.invalidateQueries({ queryKey: ["resources", "clients"] });
      toast(
        excessCents > 0
          ? `Payment recorded. ${money(thousandthsToAmount(excessCents), currency)} added to the client's credit.`
          : "Payment recorded",
        "success",
      );
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't record the payment", "error");
    }
  };
  return (
    <Modal
      title={editing ? "Edit Payment" : "Add a Payment"}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={save}
            disabled={create.isPending || update.isPending}
          >
            {create.isPending || update.isPending ? "Saving…" : editing ? "Save" : "Add Payment"}
          </button>
        </>
      }
    >
      {notesOnly ? (
        <p className="faint" style={{ margin: "0 0 12px", fontSize: 13 }}>
          This payment was made online through {payment?.gateway}. Only its notes can change; use
          Refund to give money back.
        </p>
      ) : null}
      {!editing && applicableCents > 0 ? (
        <div className="credit-offer" role="status">
          <span>
            This client has <strong>{money(thousandthsToAmount(creditCents), currency)}</strong> of
            credit available.
          </span>
          <button type="button" className="btn sm" onClick={applyCredit} disabled={applying}>
            {applying
              ? "Applying…"
              : `Apply ${money(thousandthsToAmount(applicableCents), currency)} credit`}
          </button>
        </div>
      ) : null}
      {notesOnly ? null : (
        <>
          <Field label="Payment Date">
            <DatePicker value={date} onChange={setDate} />
          </Field>
          <Field label={`Payment Amount (${currency})`} error={amountError}>
            <MoneyInput value={amount} onChange={setAmount} currency={currency} />
          </Field>
          {prefillHint ? (
            <p className="faint" style={{ margin: "-4px 0 12px", fontSize: 13 }}>
              {prefillHint}{" "}
              {toMinor(Number(amount) || 0, 3) !== toMinor(outstanding, 3) ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => setAmount(moneyText(outstanding, currency))}
                >
                  Pay the full balance
                </button>
              ) : null}
            </p>
          ) : null}
        </>
      )}
      {!notesOnly && excessCents > 0 ? (
        <p role="alert" style={{ margin: "-4px 0 12px", fontSize: 13, color: "var(--amber)" }}>
          This is {money(thousandthsToAmount(excessCents), currency)} more than the{" "}
          {money(outstanding, currency)} still owed. The extra{" "}
          {money(thousandthsToAmount(excessCents), currency)} becomes credit on the client's
          account.
        </p>
      ) : null}
      {notesOnly ? null : (
        <Field label="Payment Method">
          <Select
            value={type}
            options={paymentMethodOptions(payment?.type || type)}
            onChange={setType}
          />
        </Field>
      )}
      <TextField
        label="Notes / Reference"
        value={notes}
        onChange={setNotes}
        placeholder="e.g. Wire confirmation #"
      />
      {editing ? null : (
        <PaymentNotificationCheckbox checked={notifyClient} onChange={setNotifyClient} />
      )}
    </Modal>
  );
}
