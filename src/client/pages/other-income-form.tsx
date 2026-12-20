import { Fragment, useMemo, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import {
  clientNameMap,
  useCreateResource,
  useOpenedVersion,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { GenericRow } from "../lib/api";
import { fetchClientsNamed } from "../lib/client-picker";
import { ClientPicker } from "../components/client-picker";
import { FreeTextCombobox } from "../components/inputs";
import type { Option } from "../components/inputs";
import { DecimalInput } from "../components/decimal-input";
import { FileButton } from "../components/inputs";
import { useToast } from "../components/toast";
import { useToday } from "../lib/business";
import { changedFields } from "../lib/changed-fields";
import { fromMinor, toMinor } from "../../shared/business";
import { moneyAmountProblem, storedMoney } from "../../shared/money";
import { compoundTaxLookup } from "../../shared/document-math";
import { currencyOptions, parseAmount, useBaseCurrency } from "./ops/shared";
import {
  DEFAULT_OTHER_INCOME_CATEGORY,
  categoryForSource,
  otherIncomeCategoryOptions,
  OTHER_INCOME_CSV_COLUMNS,
  otherIncomeSuggestedTaxes,
  otherIncomeTaxesOf,
  parseOtherIncomeCsv,
  pastOtherIncomeSources,
} from "./other-income";
import type { OtherIncomeImportRow } from "./other-income";
import { Modal } from "../components/form-bits";
import { parseCsv, readFileText } from "../lib/csv";
import type { OtherIncomeTax } from "./other-income";
import { DatePicker } from "../components/date-input";
import { paymentMethodOptions } from "./forms";

type TaxSlot = { name: string; percent: string | null; amount: string };

function rawOf(row: GenericRow | null): Record<string, unknown> {
  const raw = row?.rawJson as unknown;
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Record or edit an other-income entry (Payments → Other Income). Mounted per entry (keyed by its
 * id), so the version it sends back is the one this entry had when the form opened (#362).
 */
export function OtherIncomeForm({
  row,
  past,
  pastCategories,
  onClose,
}: {
  /** The entry being edited, or null for a new one. */
  row: GenericRow | null;
  /** The sources used before, newest first, with their category (GET /api/other-income/list). */
  past: Array<{ sourceName: string; categoryName: string | null; date: string | null }>;
  /** The categories in use. */
  pastCategories: string[];
  onClose: () => void;
}) {
  const toast = useToast();
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  // One request id per new entry: Save clicked several times records it once.
  const create = useCreateResource("otherIncomes", { idempotent: true });
  const update = useUpdateResource("otherIncomes");
  const opened = useOpenedVersion("otherIncomes", row?.sourceId);
  const taxesQuery = useResourceList<
    GenericRow & { name?: string | null; amount?: string | null; compound?: unknown }
  >("taxes");
  const pastSources = useMemo(() => pastOtherIncomeSources(past), [past]);
  const sourceOptions: Option[] = useMemo(
    () => pastSources.map((p) => ({ value: p.source, label: p.source })),
    [pastSources],
  );

  const raw = rawOf(row);
  const rowRecord = (row ?? {}) as Record<string, unknown>;
  const initialCategory = String(
    rowRecord.categoryName ?? raw.category_name ?? raw.categoryName ?? "",
  );
  const initialMethod = String(row?.type ?? raw.payment_type ?? "Bank Transfer");
  const initialTaxes = otherIncomeTaxesOf(rowRecord.taxesJson ?? raw.taxes);
  const [source, setSource] = useState(() =>
    String(rowRecord.sourceName ?? row?.title ?? raw.source ?? ""),
  );
  const [category, setCategory] = useState(() => initialCategory || DEFAULT_OTHER_INCOME_CATEGORY);
  const [date, setDate] = useState(() => String(row?.issueDate ?? raw.date ?? today));
  const [method, setMethod] = useState(initialMethod);
  const [amount, setAmount] = useState(() => (row ? String(row.amount ?? "") : ""));
  const [currency, setCurrency] = useState(() => row?.currencyCode || baseCurrency);
  const [note, setNote] = useState(() => String(rowRecord.note ?? raw.note ?? ""));
  const [clientId, setClientId] = useState(() =>
    String(rowRecord.clientSourceId ?? raw.clientid ?? ""),
  );
  // What the form opened with, to send only the fields that change.
  const initial = useRef({ source, category, date, method, amount, currency, note, clientId });
  // Two taxes are edited here, as on invoice lines; any further taxes (from an import) are kept.
  const [slots, setSlots] = useState<TaxSlot[]>(() =>
    [0, 1].map((i) => ({
      name: initialTaxes[i]?.name ?? "",
      percent: initialTaxes[i]?.percent ?? null,
      amount: initialTaxes[i]?.amount ?? "",
    })),
  );
  const setSlot = (i: number, patch: Partial<TaxSlot>) =>
    setSlots((list) => list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const extraTaxes = initialTaxes.slice(2);

  const taxOptions = useMemo(
    () =>
      (taxesQuery.data ?? [])
        .map((t) => ({
          name: String(t.name ?? t.title ?? "").trim(),
          percent: parseAmount(t.amount ?? (t as { rate?: string | null }).rate ?? null),
        }))
        .filter((t) => t.name),
    [taxesQuery.data],
  );
  // Compound taxes (Settings → Taxes) are charged on the amount plus the primary tax.
  const isCompound = useMemo(
    () =>
      compoundTaxLookup(
        (taxesQuery.data ?? []).map((t) => {
          const raw = (t.rawJson ?? {}) as Record<string, unknown>;
          return {
            name: String(t.name ?? raw.name ?? t.title ?? ""),
            compound: Boolean(t.compound ?? raw.compound),
          };
        }),
      ),
    [taxesQuery.data],
  );
  /** A slot's choices: the configured taxes, plus the slot's own tax if it is no longer one. */
  const taxChoices = (slot: TaxSlot) => {
    const list = [...taxOptions];
    if (slot.name && !list.some((t) => t.name === slot.name))
      list.unshift({ name: slot.name, percent: parseAmount(slot.percent) });
    return list;
  };
  const categories = otherIncomeCategoryOptions(category, pastCategories);

  /** The tax each rate gives on the tax-inclusive amount, compounding as invoices do. */
  const suggested = otherIncomeSuggestedTaxes(parseAmount(amount), slots, isCompound, currency);

  const pending = create.isPending || update.isPending;

  const save = async () => {
    const amt = parseAmount(amount);
    if (!source.trim() || amt === null || amt <= 0) {
      toast("Please enter an income source and an amount greater than zero", "error");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      toast("Please enter the date the income was received", "error");
      return;
    }
    const decimals = moneyAmountProblem(amt, currency);
    if (decimals) {
      toast(decimals, "error");
      return;
    }
    const taxes: OtherIncomeTax[] = [];
    for (const [i, slot] of slots.entries()) {
      if (!slot.name) continue;
      const typed = slot.amount.trim() ? parseAmount(slot.amount) : parseAmount(suggested[i]);
      if (typed === null || typed < 0) {
        toast(`Please enter the amount of ${slot.name}`, "error");
        return;
      }
      if (typed > 0)
        taxes.push({
          name: slot.name,
          percent: slot.percent,
          amount: storedMoney(typed, currency),
        });
    }
    taxes.push(...extraTaxes);
    const taxMinor = taxes.reduce((n, t) => n + toMinor(Number(t.amount), 3), 0);
    if (taxMinor > toMinor(amt, 3)) {
      toast("The tax can't be more than the amount, which includes it", "error");
      return;
    }
    const body = {
      sourceName: source.trim(),
      categoryName: category,
      paymentType: method,
      date,
      amount: storedMoney(amt, currency),
      currencyCode: currency,
      taxes,
      clientSourceId: clientId || null,
      note: note.trim(),
    };
    try {
      if (row) {
        // Only what changed: the form's values come from the list row, which can be older than
        // the version fetched when it opened, so unchanged fields aren't written back (#427).
        const changed = changedFields(
          {
            sourceName: initial.current.source.trim(),
            categoryName: initial.current.category,
            paymentType: initial.current.method,
            date: initial.current.date,
            amount: (() => {
              const a = parseAmount(initial.current.amount);
              return a === null ? initial.current.amount : storedMoney(a, initial.current.currency);
            })(),
            currencyCode: initial.current.currency,
            taxes: initialTaxes,
            clientSourceId: initial.current.clientId || null,
            note: initial.current.note.trim(),
          },
          body,
        );
        if (Object.keys(changed).length === 0) {
          onClose();
          return;
        }
        // The tax is part of the amount: a new amount goes with its taxes.
        if ("amount" in changed) changed.taxes = body.taxes;
        await update.mutateAsync({
          sourceId: row.sourceId,
          body: changed,
          expectedVersion: opened.current,
        });
        toast("Other income updated", "success");
      } else {
        await create.mutateAsync(body);
        toast("Other income recorded", "success");
      }
    } catch (err) {
      toast(`Could not save income: ${(err as Error).message}`, "error");
      return;
    }
    onClose();
  };

  return (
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
          {row ? "Edit Other Income" : "Record New Other Income"}
        </strong>
        <button type="button" className="btn ghost sm" aria-label="Close" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="other-income-fields">
        <div className="field">
          <label htmlFor="oi-source">Source</label>
          <FreeTextCombobox
            id="oi-source"
            placeholder="e.g. Example Shop"
            value={source}
            options={sourceOptions}
            onChange={(v) => {
              setSource(v);
              // A source used before brings the category it was last recorded under.
              const previous = categoryForSource(pastSources, v);
              if (previous && !row) setCategory(previous);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor="oi-category">Category</label>
          <select
            id="oi-category"
            className="select"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="oi-date">Date</label>
          <DatePicker id="oi-date" required value={date} onChange={(v) => setDate(v)} />
        </div>
        <div className="field">
          <label htmlFor="oi-method">Payment Method</label>
          <select
            id="oi-method"
            className="select"
            value={method}
            onChange={(e) => setMethod(e.target.value)}
          >
            {paymentMethodOptions(initialMethod).map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="oi-note">Notes</label>
          <input
            id="oi-note"
            type="text"
            className="input"
            placeholder="Internal notes…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="oi-client">Client</label>
          <ClientPicker
            id="oi-client"
            value={clientId}
            options={[{ value: "", label: "No client" }]}
            onChange={(id) => setClientId(id)}
          />
        </div>
        <div className="field">
          <label>Amount ({currency})</label>
          <div style={{ display: "flex", gap: 4 }}>
            <DecimalInput
              className="input"
              aria-label={`Amount (${currency})`}
              currency={currency}
              style={{ textAlign: "right", flex: 1, minWidth: 0 }}
              placeholder="0.00"
              value={amount}
              onValueChange={(_, text) => setAmount(text)}
            />
            <select
              className="select"
              aria-label="Currency"
              style={{ width: 74, padding: "0 4px", flex: "none" }}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {currencyOptions(currency, baseCurrency).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        {slots.map((slot, i) => {
          const n = i + 1;
          const label = i === 0 ? "Tax" : "Second Tax";
          return (
            <Fragment key={n}>
              <div className="field">
                <label htmlFor={`oi-tax-${n}`}>{label}</label>
                <select
                  id={`oi-tax-${n}`}
                  className="select"
                  value={slot.name}
                  onChange={(e) => {
                    const t = taxChoices(slot).find((x) => x.name === e.target.value);
                    setSlot(i, {
                      name: e.target.value,
                      percent: t?.percent != null ? String(t.percent) : null,
                      amount: "",
                    });
                  }}
                >
                  <option value="">No tax</option>
                  {taxChoices(slot).map((t) => {
                    // The entry's own tax shows the rate it was recorded with.
                    const pct = t.name === slot.name ? parseAmount(slot.percent) : t.percent;
                    return (
                      <option key={t.name} value={t.name}>
                        {t.name}
                        {pct !== null ? ` (${pct}%)` : ""}
                        {isCompound(t.name) ? " (compound)" : ""}
                      </option>
                    );
                  })}
                </select>
                {i === 1 && extraTaxes.length > 0 ? (
                  <span className="faint" style={{ fontSize: 12 }}>
                    Also: {extraTaxes.map((t) => `${t.name} ${t.amount}`).join(", ")}
                  </span>
                ) : null}
              </div>
              <div className="field">
                <label htmlFor={`oi-tax-amount-${n}`}>{label} Amount</label>
                <DecimalInput
                  id={`oi-tax-amount-${n}`}
                  currency={currency}
                  className="input"
                  style={{ textAlign: "right" }}
                  disabled={!slot.name}
                  placeholder={slot.name ? (suggested[i] ?? "0.00") : "—"}
                  value={slot.name ? slot.amount : ""}
                  onValueChange={(_, text) => setSlot(i, { amount: text })}
                />
              </div>
            </Fragment>
          );
        })}
        <div style={{ display: "flex", gap: 6, alignSelf: "end" }}>
          <button
            type="button"
            className="btn primary sm"
            style={{ height: 36, padding: "0 14px" }}
            disabled={pending}
            onClick={() => void save()}
          >
            <Check size={14} /> Save
          </button>
          <button type="button" className="btn sm" style={{ height: 36 }} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
      <p className="faint" style={{ fontSize: 12, margin: "8px 0 0" }}>
        The amount includes any tax.
      </p>
    </div>
  );
}

/** 0 active, 2 archived, 1 deleted. */
export function otherIncomeVisibility(row: GenericRow): number {
  const r = row as { visibilityState?: number | null };
  const raw = rawOf(row);
  return Number(r.visibilityState ?? raw.vis_state ?? 0) || 0;
}

/** The list table's view: 0 active, 1 archived, 2 deleted (the server's 1 and 2 swapped). */
export function otherIncomeTableVisibility(row: GenericRow): number {
  const v = otherIncomeVisibility(row);
  return v === 2 ? 1 : v === 1 ? 2 : 0;
}

/** One entry as a CSV row, in the columns the import reads back. */
export function otherIncomeCsvRow(
  row: GenericRow,
  clientNames: Map<string, string>,
): Record<string, unknown> {
  const r = row as Record<string, unknown>;
  const raw = rawOf(row);
  const taxes = otherIncomeTaxesOf(r.taxesJson ?? raw.taxes);
  const clientId = String(r.clientSourceId ?? "");
  return {
    date: String(r.date ?? row.issueDate ?? ""),
    source: String(r.sourceName ?? row.title ?? ""),
    category: String(r.categoryName ?? raw.category_name ?? ""),
    client: clientId ? (clientNames.get(clientId) ?? "") : "",
    method: String(r.paymentType ?? row.type ?? ""),
    notes: String(r.note ?? ""),
    amount: String(row.amount ?? ""),
    taxName: taxes.map((t) => t.name).join("; "),
    taxPercent: taxes.map((t) => t.percent ?? "").join("; "),
    taxAmount: taxes.length
      ? storedMoney(
          fromMinor(
            taxes.reduce((n, t) => n + toMinor(Number(t.amount), 3), 0),
            3,
          ),
          row.currencyCode,
        )
      : "",
    currency: row.currencyCode || "",
  };
}

/** Payments → More Actions → Import Other Income (CSV). Checks every row before importing any. */
export function ImportOtherIncomeCsvModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const baseCurrency = useBaseCurrency();
  const create = useCreateResource("otherIncomes");
  const [rows, setRows] = useState<OtherIncomeImportRow[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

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
    // Only the clients the file names, matched on the server (#492).
    const named = parsed.flatMap((r) =>
      Object.entries(r)
        .filter(([k]) => /^client[ _]?(name)?$/i.test(k.trim()))
        .map(([, v]) => v.trim())
        .filter(Boolean),
    );
    let clientList: Array<{ sourceId: string; name: string }> = [];
    try {
      clientList = [...clientNameMap(await fetchClientsNamed(named)).entries()].map(
        ([sourceId, name]) => ({ sourceId, name }),
      );
    } catch (e) {
      setRows([]);
      setErrors([`Couldn't look up the clients: ${e instanceof Error ? e.message : String(e)}`]);
      return;
    }
    const result = parseOtherIncomeCsv(parsed, { baseCurrency, clients: clientList });
    setErrors(result.problems);
    setRows(result.problems.length ? [] : result.rows);
  };

  const runImport = async () => {
    setBusy(true);
    let ok = 0;
    try {
      for (const item of rows) {
        try {
          await create.mutateAsync(item);
          ok++;
        } catch (err) {
          toast(
            `Imported ${ok} of ${rows.length} entries, then stopped: ${(err as Error).message}. Remove the imported rows before retrying.`,
            "error",
          );
          return;
        }
      }
      toast(`Imported ${ok} other income entr${ok === 1 ? "y" : "ies"}`, "success");
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Import Other Income (CSV)"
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
            onClick={() => void runImport()}
          >
            {busy ? "Importing…" : `Import ${rows.length} Entr${rows.length === 1 ? "y" : "ies"}`}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        Upload a CSV file with columns: <code>{OTHER_INCOME_CSV_COLUMNS.join(", ")}</code>. Date,
        source and amount are required; dates use <code>YYYY-MM-DD</code>, the amount includes any
        tax, and a client is matched by name. Export Other Income gives a file in this layout.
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
        <div className="notice">Ready to import {rows.length} other income entries.</div>
      )}
    </Modal>
  );
}
