import { useState } from "react";
import { ArrowLeft, Download, FileText, Inbox, Mail, Search, Trash2 } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal } from "../components/form-bits";
import { DecimalInput, parseDecimalText } from "../components/decimal-input";
import { DatePicker } from "../components/date-input";
import { useToast } from "../components/toast";
import { apiGet, useCreateResource, useResourceList } from "../lib/api";
import type { GenericRow } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { useBusinessProfile, useToday } from "../lib/business";
import { defaultCurrency, formatDate, money } from "../lib/format";
import { tabUrl } from "../lib/tab-business";
import { todayISO, toMinor } from "../../shared/business";
import { storedMoney } from "../../shared/money";
import { billsToPay } from "./expense-bill-payment";
import { PAYMENT_METHODS } from "./forms";
import type { ExpenseDraft, FileRow } from "./expenses";
import { SafePdfFrame, isSafeImageType, NoPreview } from "./ops/FilePreview";
import { currencyOptions } from "./ops/shared";
import "./document-inbox.css";

export type InboxItem = { file: FileRow; draft?: ExpenseDraft };
export type InboxAction = "expense" | "bill" | "payment";

export function documentRef({ file, draft }: InboxItem) {
  return { fileSourceId: file.source_id, draftSourceId: draft?.sourceId };
}

/** A scanned email and its original upload are a single item, even if the names repeat. */
export function inboxItems(files: FileRow[], drafts: ExpenseDraft[]): InboxItem[] {
  const byFile = new Map(drafts.map((d) => [d.fileSourceId, d]));
  return files
    .filter((f) => f.inbox_origin && !f.entity_source_id && !f.links?.length)
    .map((file) => ({ file, draft: byFile.get(file.source_id) }))
    .sort((a, b) => (b.file.downloaded_at ?? "").localeCompare(a.file.downloaded_at ?? ""));
}

function filename(item: InboxItem) {
  return item.file.original_filename || item.file.source_id;
}
function displayName(item: InboxItem) {
  return filename(item).replaceAll("_", " ");
}
function field(item: InboxItem, key: string) {
  return String(item.draft?.fields[key] ?? "");
}

function Paper({ item }: { item: InboxItem }) {
  const { file } = item;
  // The tab's business (#290): an <img> or frame can't send the business header.
  const url = tabUrl("/api/files/" + encodeURIComponent(file.source_id) + "/content");
  return (
    <div className="inbox-paper" key={file.source_id}>
      {file.media_type === "application/pdf" ? (
        <SafePdfFrame
          src={url}
          title={filename(item)}
          style={{ width: "100%", height: "100%", border: 0 }}
        />
      ) : isSafeImageType(file.media_type) ? (
        <img src={url} alt={filename(item)} />
      ) : (
        <NoPreview filename={filename(item)} />
      )}
    </div>
  );
}

export function OriginalDocument({ item }: { item: InboxItem }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="inbox-original" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>View original · {displayName(item)}</summary>
      {open && <Paper item={item} />}
    </details>
  );
}

export function DocumentInbox({
  items,
  onReview,
  onDelete,
}: {
  items: InboxItem[];
  onReview: (item: InboxItem, action: InboxAction) => void;
  onDelete: (file: FileRow) => void;
}) {
  const can = useCanRequest();
  // Upload dates are the business's calendar days, not the browser's (#842).
  const { timezone } = useBusinessProfile();
  const uploadDay = (at: string) => {
    const d = new Date(at);
    return Number.isNaN(d.getTime()) ? formatDate(at) : formatDate(todayISO(timezone, d));
  };
  // The same file more than once in the inbox (FreshBooks warns about duplicates, #842).
  const shaCount = new Map<string, number>();
  for (const { file } of items)
    if (file.sha256) shaCount.set(file.sha256, (shaCount.get(file.sha256) ?? 0) + 1);
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const filtered = items.filter((item) =>
    [filename(item), displayName(item), field(item, "vendor"), item.draft?.staffName].some(
      (value) => value?.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  const chosen = filtered.find((item) => item.file.source_id === selected);
  const current = chosen ?? filtered[0];

  if (!items.length)
    return (
      <div className="card inbox-empty">
        <Inbox size={30} />
        <strong>No documents to review</strong>Upload a receipt or supplier bill. Nothing is
        recorded until you save.
      </div>
    );
  const file = current?.file;
  const path = file ? "/api/files/" + encodeURIComponent(file.source_id) : "";
  const url = tabUrl(path + "/content");
  return (
    <section
      aria-label="Documents to review"
      className={`card doc-inbox ${chosen ? "show-document" : ""}`}
    >
      <div className="inbox-list">
        <label className="inbox-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search inbox"
            placeholder="Search documents"
            value={query}
            onChange={(e) => {
              setSelected("");
              setQuery(e.target.value);
            }}
          />
        </label>
        {filtered.map((item) => {
          const f = item.file;
          const source = f.inbox_origin === "email" ? "Email" : "Upload";
          const title = field(item, "vendor") || displayName(item);
          const amount = field(item, "amount");
          return (
            <button
              type="button"
              className="inbox-row"
              key={f.source_id}
              aria-pressed={current === item}
              onClick={() => setSelected(f.source_id)}
            >
              {source === "Email" ? <Mail size={18} /> : <FileText size={18} />}
              <span>
                <strong>{title}</strong>
                <small>
                  {source}
                  {f.downloaded_at && " · " + uploadDay(f.downloaded_at)}
                  {amount &&
                    " · " + money(amount, field(item, "currencyCode") || defaultCurrency())}
                </small>
                {title !== displayName(item) && <small>{displayName(item)}</small>}
                {item.draft?.duplicates?.length ? (
                  <small className="inbox-duplicate">Possible duplicate</small>
                ) : f.sha256 && (shaCount.get(f.sha256) ?? 0) > 1 ? (
                  <small className="inbox-duplicate">Same file uploaded twice</small>
                ) : null}
              </span>
            </button>
          );
        })}
        {!current && (
          <p role="status" className="inbox-empty">
            No matching documents.
          </p>
        )}
      </div>
      {current && file && (
        <div className="inbox-detail">
          <div className="inbox-tools">
            <button type="button" className="btn sm inbox-back" onClick={() => setSelected("")}>
              <ArrowLeft size={15} /> Inbox
            </button>
            <strong title={filename(current)}>{displayName(current)}</strong>
            <a
              className="btn sm ghost"
              href={url}
              download={filename(current)}
              aria-label="Download original"
              title="Download original"
            >
              <Download size={16} />
            </a>
            {!current.draft && can("DELETE", path) && (
              <button
                type="button"
                className="btn sm ghost"
                aria-label="Delete document"
                title="Delete document"
                onClick={() => onDelete(file)}
              >
                <Trash2 size={16} />
              </button>
            )}
          </div>
          <Paper item={current} />
          <div className="inbox-actions">
            <strong>How should this be recorded?</strong>
            {current.draft?.staffName && <small>Sent by {current.draft.staffName}</small>}
            <div>
              <button className="btn" type="button" onClick={() => onReview(current, "expense")}>
                New expense
              </button>
              {can("POST", "/api/resources/bills") && (
                <button className="btn" type="button" onClick={() => onReview(current, "bill")}>
                  Unpaid bill
                </button>
              )}
              {can("POST", "/api/resources/billPayments") && (
                <button className="btn" type="button" onClick={() => onReview(current, "payment")}>
                  Bill payment
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export type PaymentDetails = { vendor: string; amount: string; currency: string; date: string };

/**
 * Every vendor's open bills in `currency`, the receipt's vendor's first: only open bills are
 * fetched (GET /api/bills/vendors?open=1), never every bill.
 */
function useOpenBills(currency: string, vendor: string) {
  const bills = useQuery({
    // Under ["resources", "bills"], so every bill change refreshes it.
    queryKey: ["resources", "bills", "open", currency],
    enabled: Boolean(currency),
    queryFn: () =>
      apiGet<{ data: { rows: GenericRow[] } }>(
        `/api/bills/vendors?${new URLSearchParams({ open: "1", currency })}`,
      ).then((r) => r.data.rows),
  });
  const vendors = useResourceList("billVendors");
  const names = new Map(
    (vendors.data ?? []).map((v) => [String(v.sourceId), String(v.title ?? "")]),
  );
  return {
    bills,
    vendors,
    options: billsToPay(bills.data ?? [], names, currency, vendor, { anyVendor: true }),
  };
}

/** The existing expense duplicate check covers purchases. A bill can still be open for this amount. */
export function OpenBillNotice({
  details,
  onReview,
}: {
  details: PaymentDetails;
  onReview: (details: PaymentDetails) => void;
}) {
  const { options } = useOpenBills(details.currency, details.vendor);
  // Compared in thousandths: KWD keeps 3 decimals (#460).
  const amount = toMinor(parseDecimalText(details.amount), 3);
  if (!amount || !options.some((o) => o.sameVendor && toMinor(o.owed, 3) === amount)) return null;
  return (
    <div role="status" className="notice">
      An open bill for this vendor has the same balance. If this receipt pays that bill, a new
      expense would count the purchase twice.{" "}
      <button type="button" className="btn sm" onClick={() => onReview(details)}>
        Review bill payment
      </button>
    </div>
  );
}

/** The bill is already in the books. Record its payment once and keep the receipt on that bill. */
export function InboxPayment({
  item,
  details,
  onClose,
  onSaved,
}: {
  item: InboxItem;
  details?: PaymentDetails;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const create = useCreateResource("billPayments", { idempotent: true });
  const today = useToday();
  const [date, setDate] = useState(details?.date || field(item, "date") || today);
  const [amount, setAmount] = useState(details?.amount || field(item, "amount"));
  const [currency, setCurrency] = useState(
    details?.currency || field(item, "currencyCode") || defaultCurrency(),
  );
  const [method, setMethod] = useState("");
  const [billId, setBillId] = useState("");
  const { bills, vendors, options } = useOpenBills(
    currency,
    details?.vendor || field(item, "vendor"),
  );
  const bill = options.find((o) => o.id === billId);
  const value = parseDecimalText(amount);
  // In the currency's decimals (KWD 2.225 stays 2.225, #460), compared in thousandths.
  const payText = value > 0 ? storedMoney(value, currency) : "";
  const over = bill && toMinor(payText, 3) > toMinor(bill.owed, 3);
  const ready = bill && value > 0 && !over && date && method && !create.isPending;
  async function save() {
    if (!ready || !bill) return;
    try {
      await create.mutateAsync({
        billSourceId: bill.id,
        vendorSourceId: bill.vendorSourceId,
        amount: payText,
        currencyCode: currency,
        date,
        type: method,
        inboxDocument: documentRef(item),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["resources", "bills"] }),
        qc.invalidateQueries({ queryKey: ["bill-files", bill.id] }),
      ]);
      toast("Payment recorded and receipt attached to the bill", "success");
      onSaved();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }
  return (
    <Modal
      title="Record bill payment"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!ready}
            onClick={() => void save()}
          >
            Record payment
          </button>
        </>
      }
    >
      <div className="notice">
        Record a payment you already made. The receipt will be attached to the bill you select.
      </div>
      <OriginalDocument item={item} />
      <div className="form-grid">
        <label className="field">
          Payment amount
          <DecimalInput
            className="input"
            aria-label="Payment amount"
            currency={currency}
            value={amount}
            onValueChange={(_, s) => setAmount(s)}
          />
        </label>
        <label className="field">
          Currency
          <select
            className="select"
            value={currency}
            onChange={(e) => {
              setCurrency(e.target.value);
              setBillId("");
            }}
          >
            {currencyOptions(
              currency,
              defaultCurrency(),
              ...(bills.data ?? []).map((b) => String(b.currencyCode ?? "")),
            ).map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="field">
        Existing bill
        <select className="select" value={billId} onChange={(e) => setBillId(e.target.value)}>
          <option value="">
            {bills.isError || vendors.isError
              ? "Could not load bills"
              : bills.isLoading
                ? "Loading bills…"
                : options.length
                  ? "Choose a bill…"
                  : "No open bills in " + currency}
          </option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {bill && <div className="notice">{bill.label}</div>}
      {over && <div role="alert">Enter an amount within the outstanding balance.</div>}
      <div className="form-grid">
        <label className="field">
          Payment date
          <DatePicker aria-label="Payment date" value={date} onChange={(v) => setDate(v)} />
        </label>
        <label className="field">
          Method
          <select className="select" value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="">Choose a method…</option>
            {PAYMENT_METHODS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </Modal>
  );
}
