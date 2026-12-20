/**
 * The one New / Edit Bill form. /bills/new shows it as a page, the Bills page's New Bill and Edit
 * Bill buttons show it in a dialog. Like FreshBooks' bill editor (support.freshbooks.com "How do
 * bills work?"): vendor, bill number, issue and due dates, currency, lines (category, description,
 * rate × qty and tax), notes and attached documents. A saved bill opens in the same form to edit it.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { tabUrl } from "../lib/tab-business";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import {
  ApiError,
  apiGet,
  apiSend,
  useCreateResource,
  useOpenedVersion,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { GenericRow } from "../lib/api";
import { FileButton } from "../components/inputs";
import { useToast } from "../components/toast";
import { useToday } from "../lib/business";
import { money } from "../lib/format";
import { fromMinor, toMinor } from "../../shared/business";
import { RECEIPT_ACCEPT, currencyOptions, useBaseCurrency } from "./ops/shared";
import {
  billLinesBody,
  billLineAmountMinor,
  billLinesFromRaw,
  billLineTaxesMinor,
  billTotalsMinor,
  blankBillLine,
} from "./bill-lines";
import type { BillLineDraft, BillTaxOption } from "./bill-lines";
import { documentRef, OriginalDocument } from "./document-inbox";
import type { InboxItem } from "./document-inbox";
import { DecimalInput } from "../components/decimal-input";
import {
  formatCurrencyMinor,
  moneyScale,
  QTY_DECIMALS,
  storedMoney,
  UNIT_COST_DECIMALS,
} from "../../shared/money";
import { DatePicker } from "../components/date-input";
import { FreeTextCombobox } from "../components/inputs";
import type { Option } from "../components/inputs";

type Json = Record<string, unknown>;

/** Not deleted (taxes are listed with their deleted ones). */
const visible = (row: unknown) => (row as Json).visibilityState !== 1;

function rawOf(row: unknown): Json {
  if (!row || typeof row !== "object") return {};
  const raw = (row as Json).rawJson ?? (row as Json).raw_json;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Json;
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? (raw as Json) : {};
}

/** Add days to a YYYY-MM-DD date without timezone drift. */
function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Uploads a vendor's bill for scanning (POST /api/bills/uploads); attached once the bill is saved. */
async function uploadBillDocument(file: File): Promise<{ sourceId: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/bills/uploads", {
    method: "POST",
    body: form,
    credentials: "same-origin",
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    data?: { sourceId?: string };
  };
  if (!res.ok) throw new Error(body.error ?? `Upload failed (${res.status})`);
  return { sourceId: String(body.data?.sourceId ?? "") };
}

type BillScanResponse =
  | {
      scanned: true;
      fields: {
        vendor: string | null;
        billNumber: string | null;
        date: string | null;
        dueDate: string | null;
        total: string | null;
        tax: string | null;
        currency: string | null;
      };
    }
  | { scanned: false; reason: string };

/** The documents attached to a bill, each opening in a new tab (Bills permission). */
export function BillDocuments({
  billSourceId,
  removable,
}: {
  billSourceId: string;
  /** Show a Remove button on each document (the edit form). */
  removable?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const docs = useQuery({
    queryKey: ["bill-files", billSourceId],
    queryFn: () =>
      apiGet<{ data: Array<{ fileSourceId: string; filename: string }> }>(
        `/api/bills/${encodeURIComponent(billSourceId)}/files`,
      ),
  });
  const list = docs.data?.data ?? [];
  if (list.length === 0) return null;
  async function remove(fileSourceId: string, filename: string) {
    if (!window.confirm(`Remove ${filename} from this bill?`)) return;
    try {
      await apiSend(
        `/api/bills/${encodeURIComponent(billSourceId)}/files/${encodeURIComponent(fileSourceId)}`,
        "DELETE",
      );
      await qc.invalidateQueries({ queryKey: ["bill-files", billSourceId] });
      await qc.invalidateQueries({ queryKey: ["files"] });
    } catch (err) {
      toast(`Could not remove ${filename}: ${(err as Error).message}`, "error");
    }
  }
  return (
    <div>
      <h4 style={{ margin: "0 0 6px", fontSize: 14 }}>Documents</h4>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
        {list.map((d) => (
          <li key={d.fileSourceId}>
            <a
              href={tabUrl(
                `/api/bills/${encodeURIComponent(billSourceId)}/files/${encodeURIComponent(d.fileSourceId)}`,
              )}
              target="_blank"
              rel="noreferrer"
            >
              {d.filename}
            </a>
            {removable ? (
              <button
                type="button"
                className="btn ghost sm"
                style={{ marginLeft: 8 }}
                onClick={() => void remove(d.fileSourceId, d.filename)}
              >
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export type BillFormApi = {
  /** The form's fields, to put in a page or a dialog. */
  fields: ReactNode;
  /** Resolves true once saved, false when nothing was saved. */
  save: () => Promise<boolean>;
  saving: boolean;
  /** What was entered, for the unsaved-changes prompt (#539). */
  values: Record<string, unknown>;
};

/**
 * The bill form's state and fields. `bill` edits a saved bill; without it the form makes a new one.
 * `onSaved` runs after a successful save with the bill's ID.
 */
export function useBillForm({
  bill,
  inboxItem,
  onSaved,
}: {
  bill?: GenericRow | null;
  inboxItem?: InboxItem;
  onSaved: (sourceId: string) => void;
}): BillFormApi {
  const toast = useToast();
  const qc = useQueryClient();
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const vendorsQuery = useResourceList<GenericRow>("billVendors");
  const taxesQuery = useResourceList<GenericRow & { name?: string | null; amount?: string | null }>(
    "taxes",
  );
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  // A new bill form makes one bill however often Save is clicked.
  const createBill = useCreateResource("bills", { idempotent: !bill });
  const updateBill = useUpdateResource("bills");
  // Saves are refused (409) if the bill changed elsewhere after this form opened.
  const openedVersion = useOpenedVersion("bills", bill?.sourceId);
  const createVendor = useCreateResource("billVendors");

  const taxes: BillTaxOption[] = useMemo(
    () =>
      (taxesQuery.data ?? [])
        .filter(visible)
        .map((t) => ({
          name: String(t.name ?? t.title ?? "").trim(),
          percent: t.amount === null || t.amount === undefined ? null : String(t.amount),
          compound: Boolean((t as Json).compound ?? rawOf(t).compound),
        }))
        .filter((t) => t.name),
    [taxesQuery.data],
  );
  const categoryNames = useMemo(
    () =>
      Array.from(
        new Set(
          (categoriesQuery.data ?? [])
            .filter(visible)
            .map((c) => String(c.title ?? "").trim())
            .filter(Boolean),
        ),
      ).sort((a, b) => a.localeCompare(b)),
    [categoriesQuery.data],
  );
  const vendorOptions: Option[] = useMemo(() => {
    const seen = new Set<string>();
    const out: Option[] = [];
    for (const v of (vendorsQuery.data ?? []).filter(visible)) {
      const name = String(v.title ?? v.sourceId).trim();
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      seen.add(key);
      out.push({ id: v.sourceId, value: name, label: name });
    }
    return out;
  }, [vendorsQuery.data]);
  const categoryOptions: Option[] = useMemo(
    () => categoryNames.map((c) => ({ value: c, label: c })),
    [categoryNames],
  );

  const editing = Boolean(bill);
  const raw = rawOf(bill);
  const cols = (bill ?? {}) as Json;
  const initialVendorId = String(cols.vendorSourceId ?? "");
  const initialVendorName =
    String(
      (vendorsQuery.data ?? []).find((v) => v.sourceId === initialVendorId)?.title ??
        raw.vendor ??
        "",
    ) || "";

  // The vendor is typed or picked by name; a new name becomes a vendor on save.
  const [vendorInput, setVendorName] = useState<string | null>(null);
  const vendorName = vendorInput ?? initialVendorName;
  const [billNumber, setBillNumber] = useState(String(cols.billNumber ?? raw.bill_number ?? ""));
  // Blank means "default": issue date = today (business timezone), due date = issue date + 30 days.
  const [issueDateInput, setIssueDate] = useState(String(cols.issueDate ?? raw.issue_date ?? ""));
  const [dueDateInput, setDueDate] = useState(String(cols.dueDate ?? raw.due_date ?? ""));
  const issueDate = issueDateInput || today;
  const dueDate = dueDateInput || addDays(issueDate, 30);
  const [currency, setCurrency] = useState(String(cols.currencyCode ?? raw.currency_code ?? ""));
  const [notes, setNotes] = useState(String(cols.notes ?? raw.notes ?? ""));
  const [linesState, setLines] = useState<BillLineDraft[] | null>(null);
  // An edited bill's lines are read once the taxes are known (a tax at its rate stays automatic).
  const initialLines = useMemo(
    () =>
      bill
        ? billLinesFromRaw(
            rawOf(bill),
            (bill as Json).amount as string | null,
            taxes,
            categoriesQuery.data,
          )
        : [blankBillLine()],
    [bill, taxes, categoriesQuery.data],
  );
  const lines = linesState ?? initialLines;
  const updateLine = (key: string, patch: Partial<BillLineDraft>) =>
    setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const [fileId, setFileId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(Boolean(inboxItem));
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const cur = currency || baseCurrency;
  // In the bill currency's minor units: fils for KWD and the other three-decimal currencies (#601).
  const scale = moneyScale(cur);
  const totals = billTotalsMinor(lines, taxes, cur);
  const major = (minor: number) => fromMinor(minor, scale);
  const zeroText = formatCurrencyMinor(0, cur);

  function pickVendor(name: string) {
    setVendorName(name);
    // A vendor's default currency becomes a new bill's currency.
    if (editing) return;
    const v = (vendorsQuery.data ?? []).find(
      (x) =>
        String(x.title ?? "")
          .trim()
          .toLowerCase() === name.trim().toLowerCase(),
    );
    const vCur = rawOf(v).currency_code;
    if (typeof vCur === "string" && vCur) setCurrency(vCur);
  }

  // Review the already stored upload once. Only Save Bill can attach it or consume a draft.
  const inboxId = inboxItem?.file.source_id;
  const scanned = useRef<string | null>(null);
  useEffect(() => {
    if (inboxId && scanned.current !== inboxId) {
      scanned.current = inboxId;
      void readBill(inboxId);
    }
  }, [inboxId]);

  // Scan a bill (FreshBooks: New Bill → Upload Bill): the picked PDF or photo is uploaded, read with
  // receipt scanning's provider (Settings → AI) to fill in the form, and attached to the bill.
  async function pickFile(f: File | null) {
    setFileId(null);
    setScanNote(null);
    if (!f) return;
    setScanning(true);
    try {
      // The Bills module is enough: bill documents have their own endpoints (not /api/files).
      const uploaded = await uploadBillDocument(f);
      setFileId(uploaded.sourceId);
      // A saved bill keeps what's typed: the document is only attached.
      if (editing) {
        setScanNote("The document will be attached when you save.");
        return;
      }
      await readBill(uploaded.sourceId);
    } catch (err) {
      setScanNote("The bill couldn't be uploaded: " + (err as Error).message);
    } finally {
      setScanning(false);
    }
  }

  async function readBill(fileSourceId: string) {
    try {
      const res = await apiSend<BillScanResponse>("/api/bills/scan", "POST", {
        fileSourceId,
      });
      if (!res.scanned) {
        setScanNote(`${res.reason} The document will still be attached to the bill.`);
        return;
      }
      const r = res.fields;
      if (r.vendor) pickVendor(r.vendor);
      if (r.billNumber) setBillNumber(r.billNumber);
      if (r.date) setIssueDate(r.date);
      if (r.dueDate) setDueDate(r.dueDate);
      if (r.currency) setCurrency(r.currency);
      if (r.total) {
        // A line takes the amount before tax plus the tax: back the tax out of the total.
        // In thousandths, then the scanned currency's decimals: KWD keeps its fils (#460).
        const scanCurrency = r.currency || cur;
        const totalMills = toMinor(Number(r.total), 3);
        const taxMills = r.tax ? toMinor(Number(r.tax), 3) : 0;
        const first = lines[0] ?? blankBillLine();
        setLines([
          {
            ...first,
            rate: storedMoney(fromMinor(totalMills - taxMills, 3), scanCurrency),
            quantity: "1",
            taxName: "",
            taxAmount: taxMills ? storedMoney(fromMinor(taxMills, 3), scanCurrency) : "",
            taxName2: "",
            taxAmount2: "",
          },
          ...lines.slice(1),
        ]);
      }
      setScanNote(
        r.total
          ? "Filled in from the bill. Check the details before saving."
          : "The total couldn't be read from this bill. Enter it below.",
      );
    } catch (err) {
      setScanNote(`The bill couldn't be read: ${(err as Error).message}`);
    } finally {
      setScanning(false);
    }
  }

  /** Resolves true once the bill is saved, false when it wasn't (the unsaved-changes guard, #645). */
  async function save(): Promise<boolean> {
    if (saving) return false;
    const name = vendorName.trim();
    if (!name) {
      toast("Choose or type the vendor for this bill", "error");
      return false;
    }
    if (dueDate < issueDate) {
      toast("The due date can't be before the issue date", "error");
      return false;
    }
    const body = billLinesBody(lines, editing);
    if (
      body.some(
        (l) =>
          !Number.isFinite(Number(l.unitCost)) ||
          Number(l.unitCost) < 0 ||
          !Number.isFinite(Number(l.quantity)) ||
          Number(l.quantity) < 0,
      )
    ) {
      toast("Each line's rate and quantity must be numbers", "error");
      return false;
    }
    if (totals.total <= 0) {
      toast("Enter a bill amount greater than zero", "error");
      return false;
    }
    setSaving(true);
    try {
      let vendorSourceId = (vendorsQuery.data ?? []).find(
        (v) =>
          String(v.title ?? "")
            .trim()
            .toLowerCase() === name.toLowerCase(),
      )?.sourceId;
      // A new vendor name becomes a vendor, so the bill shows up under it (and in AP aging).
      if (!vendorSourceId) {
        const created = (await createVendor.mutateAsync({ name })) as {
          data?: { sourceId?: string };
        };
        vendorSourceId = created.data?.sourceId;
      }
      const payload: Json = {
        vendorSourceId: vendorSourceId ?? null,
        billNumber: billNumber.trim() || null,
        issueDate,
        dueDate,
        currencyCode: cur,
        notes: notes.trim() || null,
        lines: body,
        ...(inboxItem ? { inboxDocument: documentRef(inboxItem) } : {}),
      };
      let savedId: string;
      if (bill) {
        await updateBill.mutateAsync({
          sourceId: bill.sourceId,
          body: payload,
          expectedVersion: openedVersion.current,
        });
        savedId = bill.sourceId;
      } else {
        const create = (extra: Json = {}) =>
          createBill.mutateAsync({ ...payload, status: "unpaid", ...extra }) as Promise<{
            data?: { sourceId?: string };
          }>;
        let created: { data?: { sourceId?: string } };
        try {
          created = await create();
        } catch (err) {
          // Same vendor, bill number, date and amount as a bill already saved: most likely entered
          // twice. Save a second one only when the user says so.
          const errBody = err instanceof ApiError ? (err.body as { code?: string } | null) : null;
          if (!(
            err instanceof ApiError &&
            err.status === 409 &&
            errBody?.code === "duplicate_bill"
          ))
            throw err;
          const label = billNumber.trim() ? `Bill ${billNumber.trim()}` : "A bill";
          if (
            !window.confirm(
              `${label} for ${name} with this date and amount is already saved. Save a second bill anyway?`,
            )
          )
            return false;
          created = await create({ force: true });
        }
        savedId = String(created.data?.sourceId ?? "");
      }
      if (fileId && savedId) {
        try {
          await apiSend(
            `/api/bills/${encodeURIComponent(savedId)}/files/${encodeURIComponent(fileId)}`,
            "POST",
          );
          await qc.invalidateQueries({ queryKey: ["files"] });
          await qc.invalidateQueries({ queryKey: ["bill-files", savedId] });
        } catch (err) {
          toast(
            `The bill was saved, but the document couldn't be attached: ${(err as Error).message}`,
            "error",
          );
        }
      }
      await qc.invalidateQueries({ queryKey: ["resources", "billPayments"] });
      toast(
        bill
          ? `Saved bill${billNumber.trim() ? ` ${billNumber.trim()}` : ""}`
          : `Created bill${billNumber.trim() ? ` ${billNumber.trim()}` : ""} for ${name}`,
        "success",
      );
      onSaved(savedId);
      return true;
    } catch (err) {
      toast(`Could not save the bill: ${(err as Error).message}`, "error");
      return false;
    } finally {
      setSaving(false);
    }
  }

  // In the same minor units as the totals, so a KWD bill's paid check counts the fils (#601).
  const paidCents = bill ? toMinor(Number(cols.paidAmount ?? 0), scale) : 0;

  const fields = (
    <div className="bill-form">
      {inboxItem ? (
        <OriginalDocument item={inboxItem} />
      ) : (
        <div className="field">
          <label htmlFor="bill-file" id="bill-file-label">
            {editing ? "Attach a document (PDF or photo)" : "Upload a bill (PDF or photo)"}
          </label>
          <FileButton
            id="bill-file"
            labelledBy="bill-file-label"
            accept={RECEIPT_ACCEPT}
            onFile={(f) => void pickFile(f ?? null)}
          />
        </div>
      )}
      {scanning ? (
        <div className="notice" role="status">
          Reading the bill…
        </div>
      ) : scanNote ? (
        <div className="notice" role="status">
          {scanNote}
        </div>
      ) : null}
      {bill ? <BillDocuments billSourceId={bill.sourceId} removable /> : null}

      <div className="form-grid">
        <div className="field">
          <label htmlFor="bill-vendor" className="req">
            Vendor
          </label>
          <FreeTextCombobox
            id="bill-vendor"
            placeholder="Select or type vendor name..."
            value={vendorName}
            options={vendorOptions}
            onChange={(v) => pickVendor(v)}
          />
        </div>
        <div className="field">
          <label htmlFor="bill-number">Bill Number</label>
          <input
            id="bill-number"
            className="input"
            placeholder="Assigned automatically"
            value={billNumber}
            onChange={(e) => setBillNumber(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="bill-issue-date">Issue Date</label>
          <DatePicker id="bill-issue-date" value={issueDate} onChange={(v) => setIssueDate(v)} />
        </div>
        <div className="field">
          <label htmlFor="bill-due-date">Due Date</label>
          <DatePicker id="bill-due-date" value={dueDate} onChange={(v) => setDueDate(v)} />
        </div>
        <div className="field">
          <label htmlFor="bill-currency">Currency</label>
          <select
            id="bill-currency"
            className="select"
            value={cur}
            onChange={(e) => setCurrency(e.target.value)}
            disabled={paidCents > 0}
            title={paidCents > 0 ? "A bill with payments keeps its currency" : undefined}
          >
            {currencyOptions(currency, baseCurrency).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="bill-lines" role="group" aria-label="Bill lines">
        <div className="bill-line bill-line-head" aria-hidden="true">
          <span>Category</span>
          <span>Description</span>
          <span className="num">Rate</span>
          <span className="num">Qty</span>
          <span className="num">Amount</span>
          <span>Tax</span>
          <span className="num">Tax amount</span>
          <span />
        </div>
        {lines.map((l, i) => {
          const n = lines.length > 1 ? ` (line ${i + 1})` : "";
          // What each tax comes to at its rate (shown as the placeholder when none is typed).
          const autoTax = [
            billLineTaxesMinor({ ...l, taxAmount: "" }, taxes, cur)[0],
            billLineTaxesMinor({ ...l, taxAmount2: "" }, taxes, cur)[1],
          ];
          const choicesWith = (name: string) =>
            name && !taxes.some((t) => t.name === name)
              ? [...taxes, { name, percent: null }]
              : taxes;
          const taxChoices = choicesWith(l.taxName);
          // The second tax leaves out the first (#310), as invoice lines do.
          const taxChoices2 = choicesWith(l.taxName2).filter((t) => t.name !== l.taxName);
          const showTax2 = Boolean(l.taxName || l.taxName2 || l.taxAmount2);
          return (
            <div className="bill-line" key={l.key}>
              <FreeTextCombobox
                ariaLabel={`Category${n}`}
                placeholder="Category"
                value={l.category}
                options={categoryOptions}
                onChange={(v) => updateLine(l.key, { category: v })}
              />
              <input
                className="input"
                aria-label={`Description${n}`}
                placeholder="Description"
                value={l.description}
                onChange={(e) => updateLine(l.key, { description: e.target.value })}
              />
              <DecimalInput
                className="input num"
                maxDecimals={UNIT_COST_DECIMALS}
                aria-label={`Rate${n}`}
                currency={cur}
                placeholder={zeroText}
                value={l.rate}
                onValueChange={(_, text) => updateLine(l.key, { rate: text })}
              />
              <DecimalInput
                className="input num"
                maxDecimals={QTY_DECIMALS}
                aria-label={`Qty${n}`}
                placeholder="1"
                value={l.quantity}
                onValueChange={(_, text) => updateLine(l.key, { quantity: text })}
              />
              <output className="num bill-line-amount" aria-label={`Amount${n}`}>
                {money(major(billLineAmountMinor(l, cur)), cur)}
              </output>
              <div className="bill-line-taxes">
                <select
                  className="select"
                  aria-label={`Tax${n}`}
                  value={l.taxName}
                  onChange={(e) =>
                    updateLine(l.key, {
                      taxName: e.target.value,
                      taxAmount: "",
                      // Picking the second tax as the first moves it up.
                      ...(e.target.value && e.target.value === l.taxName2
                        ? { taxName2: "", taxAmount2: "" }
                        : {}),
                    })
                  }
                >
                  <option value="">No tax</option>
                  {taxChoices.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.percent ? `${t.name} (${t.percent}%)` : t.name}
                    </option>
                  ))}
                </select>
                {showTax2 ? (
                  <select
                    className="select"
                    aria-label={`Second tax${n}`}
                    value={l.taxName2}
                    onChange={(e) =>
                      updateLine(l.key, { taxName2: e.target.value, taxAmount2: "" })
                    }
                  >
                    <option value="">No second tax</option>
                    {taxChoices2.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.percent ? `${t.name} (${t.percent}%)` : t.name}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
              <div className="bill-line-taxes">
                <DecimalInput
                  className="input num"
                  aria-label={`Tax amount${n}`}
                  currency={cur}
                  placeholder={autoTax[0] ? formatCurrencyMinor(autoTax[0], cur) : zeroText}
                  value={l.taxAmount}
                  onValueChange={(_, text) => updateLine(l.key, { taxAmount: text })}
                />
                {showTax2 ? (
                  <DecimalInput
                    className="input num"
                    aria-label={`Second tax amount${n}`}
                    currency={cur}
                    placeholder={autoTax[1] ? formatCurrencyMinor(autoTax[1], cur) : zeroText}
                    value={l.taxAmount2}
                    onValueChange={(_, text) => updateLine(l.key, { taxAmount2: text })}
                  />
                ) : null}
              </div>
              <button
                type="button"
                className="btn ghost sm"
                aria-label={`Remove line ${i + 1}`}
                disabled={lines.length === 1}
                onClick={() => setLines(lines.filter((x) => x.key !== l.key))}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
          );
        })}
        <div>
          <button
            type="button"
            className="btn sm"
            onClick={() => setLines([...lines, blankBillLine()])}
          >
            <Plus size={14} aria-hidden="true" /> Add a Line
          </button>
        </div>
        <div className="bill-totals">
          <span>Subtotal</span>
          <strong>{money(major(totals.subtotal), cur)}</strong>
          <span>Tax</span>
          <strong>{money(major(totals.tax), cur)}</strong>
          <span>Total</span>
          <strong className="grand">{money(major(totals.total), cur)}</strong>
          {paidCents > 0 ? (
            <>
              <span>Paid</span>
              <strong>{money(major(paidCents), cur)}</strong>
            </>
          ) : null}
        </div>
        {paidCents > 0 && totals.total < paidCents ? (
          <div className="notice" role="alert">
            The total can't be less than the {money(major(paidCents), cur)} already paid. Delete a
            payment first.
          </div>
        ) : null}
      </div>

      <div className="field">
        <label htmlFor="bill-notes">Notes</label>
        <textarea
          id="bill-notes"
          className="textarea input"
          rows={3}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>
    </div>
  );

  // What the person entered, for the unsaved-changes prompt (#539).
  const values = {
    vendorInput,
    billNumber,
    issueDateInput,
    dueDateInput,
    currency,
    notes,
    linesState,
    fileId,
  };
  return { fields, save, saving: saving || scanning, values };
}
