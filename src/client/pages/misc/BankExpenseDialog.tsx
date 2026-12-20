// The Create expense dialog for a bank transaction (Banking and Reconcile), like FreshBooks'
// categorize-transaction step: category (pre-filled with the Auto-Categorizer's suggestion), vendor,
// tax, client/billable and notes. Saving creates the expense and matches it to the transaction.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiGet, apiSend, errorMessage, useResourceList } from "../../lib/api";
import type { GenericRow, Raw } from "../../lib/api";
import { ClientPicker } from "../../components/client-picker";
import { Field, Modal } from "../../components/form-bits";
import { money } from "../../lib/format";
import { expenseProjectsForClient } from "../../lib/expense-form";
import {
  bankExpensePayload,
  bankExpenseProblem,
  initialBankExpenseValues,
  shouldPrefillAiCategory,
  suggestionSourceLabel,
  taxKey,
} from "./bank-expense";
import type { BankAiCategory, BankExpenseSuggestion, BankExpenseValues } from "./bank-expense";
import { DecimalInput } from "../../components/decimal-input";
import { foldUncategorized, UNCATEGORIZED_LABEL } from "../../../shared/uncategorized";

export type CreatedBankExpense = {
  expenseSourceId: string;
  deletedExpenseSourceId?: string | null;
};

export function BankExpenseDialog({
  transactionSourceId,
  onClose,
  onCreated,
}: {
  transactionSourceId: string;
  onClose: () => void;
  onCreated: (result: CreatedBankExpense, vendor: string) => void | Promise<void>;
}) {
  const url = `/api/banking/transactions/${encodeURIComponent(transactionSourceId)}/create-expense`;
  const suggestion = useQuery({
    queryKey: ["banking", "expense-suggestion", transactionSourceId],
    queryFn: async () =>
      (await apiGet<{ data: BankExpenseSuggestion }>(url)).data as BankExpenseSuggestion,
  });
  return (
    <Modal
      title="Create expense"
      onClose={onClose}
      footer={
        suggestion.data ? null : (
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        )
      }
    >
      {suggestion.isLoading ? <div className="muted">Loading…</div> : null}
      {suggestion.isError ? (
        <div role="alert" className="muted">
          {errorMessage(suggestion.error)}
        </div>
      ) : null}
      {suggestion.data ? (
        <BankExpenseForm
          url={url}
          suggestion={suggestion.data}
          onClose={onClose}
          onCreated={onCreated}
        />
      ) : null}
    </Modal>
  );
}

function BankExpenseForm({
  url,
  suggestion,
  onClose,
  onCreated,
}: {
  url: string;
  suggestion: BankExpenseSuggestion;
  onClose: () => void;
  onCreated: (result: CreatedBankExpense, vendor: string) => void | Promise<void>;
}) {
  const [v, setV] = useState<BankExpenseValues>(() => initialBankExpenseValues(suggestion));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof BankExpenseValues>(k: K, value: BankExpenseValues[K]) =>
    setV((s) => ({ ...s, [k]: value }));

  // The AI's pick, when AI categorization is on (#288): asked after the dialog opens, cached server-side.
  const ai = useQuery({
    queryKey: ["banking", "ai-category", suggestion.transactionSourceId],
    queryFn: async () =>
      (
        await apiGet<{ data: BankAiCategory }>(
          `/api/banking/transactions/${encodeURIComponent(suggestion.transactionSourceId)}/ai-category`,
        )
      ).data,
    staleTime: Infinity,
    retry: false,
  });
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !ai.data) return;
    prefilled.current = true;
    if (shouldPrefillAiCategory(suggestion, ai.data, v.categorySourceId))
      setV((s) => ({ ...s, categorySourceId: ai.data!.categorySourceId! }));
  }, [ai.data, suggestion, v.categorySourceId]);

  const categories = useResourceList<GenericRow>("expenseCategories");
  const taxes = useResourceList<GenericRow>("taxes");
  const projects = useResourceList<GenericRow>("projects");

  const categoryOptions = useMemo(
    () =>
      (categories.data ?? [])
        .filter((c) => Number((c as { visibilityState?: number }).visibilityState ?? 0) === 0)
        .map((c) => ({
          value: String(c.sourceId),
          label: String(c.title ?? (c.rawJson as Raw)?.category ?? c.sourceId),
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [categories.data],
  );
  // Uncategorized Expenses is listed once (#430), whichever Uncategorized category it is.
  const picker = foldUncategorized(
    categoryOptions,
    (o) => o.label,
    (o) => o.value,
    v.categorySourceId,
  );
  const uncategorizedValue = picker.uncategorizedValue || picker.canonicalId;
  const taxOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ value: string; label: string }> = [];
    for (const t of taxes.data ?? []) {
      const raw = (t.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? t.title ?? "").trim();
      const percent = String(Number(raw.amount ?? (t as { amount?: unknown }).amount ?? 0));
      const key = taxKey(name, percent);
      if (!name || seen.has(key)) continue;
      seen.add(key);
      out.push({ value: key, label: `${name} (${percent}%)` });
    }
    // The suggested tax stays listed even when it isn't one of the configured taxes.
    if (v.tax && !seen.has(v.tax)) {
      const [name, percent] = v.tax.split("|");
      out.unshift({ value: v.tax, label: `${name} (${percent}%)` });
    }
    return out;
  }, [taxes.data, v.tax]);
  const projectOptions = useMemo(
    () => expenseProjectsForClient(projects.data ?? [], v.clientSourceId, v.projectSourceId),
    [projects.data, v.clientSourceId, v.projectSourceId],
  );

  const sourceLabel = suggestion.suggested ? suggestionSourceLabel(suggestion.source) : "";
  const aiPick = ai.data?.available && ai.data.categorySourceId ? ai.data : null;
  const aiChosen = Boolean(aiPick && v.categorySourceId === aiPick.categorySourceId);
  const save = async () => {
    const problem = bankExpenseProblem(v);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await apiSend<CreatedBankExpense>(url, "POST", bankExpensePayload(v));
      await onCreated(res, v.vendor.trim() || suggestion.vendor);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        {suggestion.date} · {money(Number(suggestion.amount), suggestion.currencyCode)} paid. The
        expense is matched to this transaction.
      </p>
      <div className="form-grid">
        <Field
          label="Category"
          required
          full
          hint={
            aiChosen && !(sourceLabel && suggestion.categorySourceId === v.categorySourceId)
              ? "Suggested by AI."
              : sourceLabel
                ? `Suggested ${sourceLabel}.`
                : undefined
          }
        >
          <select
            className="select"
            value={v.categorySourceId}
            onChange={(e) => set("categorySourceId", e.target.value)}
          >
            <option value="">Choose a category…</option>
            {uncategorizedValue ? (
              <option value={uncategorizedValue}>{UNCATEGORIZED_LABEL}</option>
            ) : null}
            {picker.items.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
        {ai.isLoading ? (
          <div className="muted" style={{ gridColumn: "1 / -1", fontSize: 12.5 }}>
            Asking the AI for a category…
          </div>
        ) : aiPick ? (
          <div
            style={{
              gridColumn: "1 / -1",
              fontSize: 12.5,
              background: "var(--surface-subtle)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              padding: "8px 10px",
              display: "flex",
              gap: 8,
              alignItems: "flex-start",
              justifyContent: "space-between",
            }}
          >
            <span>
              <strong>AI suggests {aiPick.categoryName}</strong>
              {aiPick.reason ? <span className="muted"> — {aiPick.reason}</span> : null}
            </span>
            {aiChosen ? null : (
              <button
                type="button"
                className="btn sm"
                onClick={() => set("categorySourceId", aiPick.categorySourceId!)}
              >
                Use it
              </button>
            )}
          </div>
        ) : ai.data?.available && ai.data.message ? (
          <div className="muted" style={{ gridColumn: "1 / -1", fontSize: 12.5 }}>
            {ai.data.message}
          </div>
        ) : ai.data?.available && ai.data.reason ? (
          <div className="muted" style={{ gridColumn: "1 / -1", fontSize: 12.5 }}>
            AI: {ai.data.reason}
          </div>
        ) : null}
        <Field label="Vendor">
          <input
            className="input"
            value={v.vendor}
            onChange={(e) => set("vendor", e.target.value)}
          />
        </Field>
        <Field label="Tax (included in the amount)">
          <select className="select" value={v.tax} onChange={(e) => set("tax", e.target.value)}>
            <option value="">No tax</option>
            {taxOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Client">
          <ClientPicker
            value={v.clientSourceId}
            options={[{ value: "", label: "No client" }]}
            onChange={(id) =>
              setV((s) => ({
                ...s,
                clientSourceId: id,
                projectSourceId: "",
                billable: id ? s.billable : false,
              }))
            }
          />
        </Field>
        <Field label="Project">
          <select
            className="select"
            value={v.projectSourceId}
            onChange={(e) => set("projectSourceId", e.target.value)}
          >
            <option value="">No project</option>
            {projectOptions.map((p) => (
              <option key={String(p.sourceId)} value={String(p.sourceId)}>
                {String(p.title ?? p.sourceId)}
              </option>
            ))}
          </select>
        </Field>
        {v.clientSourceId ? (
          <>
            <Field label="Billable">
              <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={v.billable}
                  onChange={(e) => set("billable", e.target.checked)}
                />
                Bill this expense to the client
              </label>
            </Field>
            {v.billable ? (
              <Field label="Markup %">
                <DecimalInput
                  className="input"
                  maxDecimals={2}
                  maxIntegerDigits={4}
                  value={v.markupPercent}
                  onValueChange={(_, text) => set("markupPercent", text)}
                />
              </Field>
            ) : null}
          </>
        ) : null}
        <Field label="Notes" full>
          <input className="input" value={v.notes} onChange={(e) => set("notes", e.target.value)} />
        </Field>
      </div>
      {error ? (
        <div role="alert" style={{ color: "var(--danger)", fontSize: 13 }}>
          {error}
        </div>
      ) : null}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={save}>
          {busy ? "Creating…" : "Create expense"}
        </button>
      </div>
    </div>
  );
}
