// Generate Invoice from time (FreshBooks: https://support.freshbooks.com/hc/en-us/articles/227602308):
// 1. Choose a client: each client's unbilled time (hours and amount) and expenses next to the name,
//    clients with something to bill first.
// 2. Review Unbilled Time: date range, projects, expenses, time format, an optional hourly rate and
//    the preview the server works out (generate_invoice with preview: true).
// Opened from Time Tracking (both steps, or the time picked in the All view) and from a project's
// page (straight to the review, that project picked). The invoice editor's "Add Unbilled Time &
// Expenses" uses ReviewFields too (pages/documents/unbilled-import.tsx).
import { useCallback, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal } from "../../components/form-bits";
import { useToast } from "../../components/toast";
import { useClientSearch, usePickedClient } from "../../lib/client-picker";
import { useDebouncedValue } from "../../lib/use-debounced-value";
import { useToday } from "../../lib/business";
import { useSession } from "../../lib/session";
import { money, unitPrice } from "../../lib/format";
import { hourlyRateProblem } from "../../../shared/money";
import { addMoney } from "../../../shared/business";
import { RATE_SOURCE_LABEL } from "../../../shared/time-rates";
import type { RateSource } from "../../../shared/time-rates";
import { TIME_INVOICE_FORMATS, TIME_INVOICE_FORMAT_LABEL } from "../../../shared/time-entry-times";
import type { TimeInvoiceFormat } from "../../../shared/time-entry-times";
import { runGenerateInvoice } from "./projects";
import type { GenerateInvoiceResult } from "./projects";
import {
  DATE_RANGE_LABEL,
  DEFAULT_REVIEW,
  EXPENSE_MODE_LABEL,
  fetchUnbilledSummary,
  hasSomethingToBill,
  projectKey,
  rankClientsForInvoicing,
  reviewBody,
  reviewError,
  reviewForProject,
  summaryParams,
  timeFiguresLabel,
  toggleProject,
} from "./generate-invoice-review";
import type {
  DateRangePreset,
  ExpenseMode,
  ReviewState,
  UnbilledClientSummary,
  UnbilledProjectSummary,
} from "./generate-invoice-review";
import { DecimalInput } from "../../components/decimal-input";
import { DatePicker } from "../../components/date-input";

/**
 * Whether the member can use the review (invoicing time picked by client): the Invoices module and
 * everyone's time. A project manager without them still invoices their project in one click.
 */
export function useCanReviewTimeInvoice(): boolean {
  const perms = useSession().state?.permissions;
  if (!perms || perms.modules.invoices !== true) return false;
  return (
    perms.capabilities.canViewAllTimeEntries === true ||
    perms.capabilities.canApproveTimeAndExpenses === true
  );
}

const DATE_RANGES = Object.keys(DATE_RANGE_LABEL) as DateRangePreset[];
const EXPENSE_MODES = Object.keys(EXPENSE_MODE_LABEL) as ExpenseMode[];

/** The client's unbilled time and expenses as one line: "2h 30m · $250.00 · 2 expenses $81.60". */
export function UnbilledFigures({ summary }: { summary: UnbilledClientSummary | undefined }) {
  if (!hasSomethingToBill(summary) || !summary)
    return <span className="muted">Nothing unbilled</span>;
  const cur = summary.currencyCode;
  const parts: string[] = [];
  const time = timeFiguresLabel(summary, (n) => money(n, cur));
  if (time) parts.push(time);
  if (summary.expenseCount > 0)
    parts.push(
      `${summary.expenseCount} expense${summary.expenseCount === 1 ? "" : "s"} ${money(summary.expenseAmount, cur)}`,
    );
  return <span style={{ fontVariantNumeric: "tabular-nums" }}>{parts.join(" · ")}</span>;
}

/**
 * Step 1: choose a client. The clients with unbilled time or expenses (the summary), and the
 * clients a search finds on the server (large books: never every client, #492).
 */
function ClientStep({
  summaries,
  loading,
  selected,
  onSelect,
}: {
  summaries: UnbilledClientSummary[];
  loading: boolean;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const found = useClientSearch(useDebouncedValue(search, 200), { includeArchived: true });
  const clients = useMemo(() => {
    const byId = new Map<string, { sourceId: string; name: string }>();
    for (const s of summaries)
      if (!q || (s.clientName ?? "").toLowerCase().includes(q))
        byId.set(s.clientSourceId, { sourceId: s.clientSourceId, name: s.clientName ?? "" });
    for (const c of found.data ?? [])
      if (!byId.has(c.sourceId)) byId.set(c.sourceId, { sourceId: c.sourceId, name: c.name });
    return Array.from(byId.values());
  }, [summaries, found.data, q]);
  const shown = useMemo(
    () => rankClientsForInvoicing(clients, summaries, (c) => c.name),
    [clients, summaries],
  );
  const clientName = (id: string) => clients.find((c) => c.sourceId === id)?.name ?? "";
  return (
    <>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        Each client's unbilled time and expenses are shown next to their name.
      </p>
      <input
        className="input"
        type="search"
        placeholder="Search clients"
        aria-label="Search clients"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <div
        role="radiogroup"
        aria-label="Client"
        className="gen-client-list"
        style={{
          border: "1px solid var(--border)",
          borderRadius: 6,
          maxHeight: 360,
          overflowY: "auto",
        }}
      >
        {shown.length === 0 && (
          <div className="muted" style={{ padding: 12, fontSize: 13 }}>
            {found.isFetching ? "Searching…" : q ? "No clients match." : "No clients yet."}
          </div>
        )}
        {shown.map(({ client, summary }) => {
          const id = client.sourceId;
          const something = hasSomethingToBill(summary);
          return (
            <label
              key={id}
              className="gen-client-row"
              style={{
                display: "flex",
                gap: 10,
                alignItems: "center",
                padding: "9px 12px",
                borderBottom: "1px solid var(--border)",
                cursor: "pointer",
                fontSize: 13.5,
                background: selected === id ? "var(--accent-soft)" : undefined,
              }}
            >
              <input
                type="radio"
                name="gen-client"
                value={id}
                checked={selected === id}
                onChange={() => onSelect(id)}
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontWeight: something ? 600 : 400,
                  overflowWrap: "anywhere",
                }}
              >
                {clientName(id)}
                {summary?.archived && <span className="muted"> (archived)</span>}
              </span>
              <span style={{ fontSize: 12.5, textAlign: "right" }}>
                {loading ? <span className="muted">…</span> : <UnbilledFigures summary={summary} />}
              </span>
            </label>
          );
        })}
      </div>
    </>
  );
}

/**
 * The review step's choices (FreshBooks: Review Unbilled Time): date range, projects, expenses and
 * time format. `projects` lists the client's projects with unbilled time or expenses.
 */
export function ReviewFields({
  state,
  onChange,
  projects,
  currency,
  idPrefix,
}: {
  state: ReviewState;
  onChange: (next: ReviewState) => void;
  projects: UnbilledProjectSummary[];
  currency: string;
  idPrefix: string;
}) {
  const keys = projects.map(projectKey);
  const picked = (k: string) => !state.projects || state.projects.includes(k);
  const allPicked = !state.projects;
  const [projectSearch, setProjectSearch] = useState("");
  const pq = projectSearch.trim().toLowerCase();
  const shownProjects = pq
    ? projects.filter((p) =>
        (p.projectSourceId ? p.title || "Untitled project" : "No project")
          .toLowerCase()
          .includes(pq),
      )
    : projects;
  return (
    <>
      <div className="field">
        <label htmlFor={`${idPrefix}-range`}>Date Range</label>
        <select
          id={`${idPrefix}-range`}
          className="select"
          value={state.range}
          onChange={(e) => onChange({ ...state, range: e.target.value as DateRangePreset })}
        >
          {DATE_RANGES.map((r) => (
            <option key={r} value={r}>
              {DATE_RANGE_LABEL[r]}
            </option>
          ))}
        </select>
        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
          Picks the time and expenses dated in this range. A flat-rate project with no time is
          billed whatever the range.
        </div>
      </div>
      {state.range === "custom" && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <div className="field">
            <label htmlFor={`${idPrefix}-from`}>From</label>
            <DatePicker
              id={`${idPrefix}-from`}
              value={state.from}
              onChange={(v) => onChange({ ...state, from: v })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-to`}>To</label>
            <DatePicker
              id={`${idPrefix}-to`}
              value={state.to}
              onChange={(v) => onChange({ ...state, to: v })}
            />
          </div>
        </div>
      )}

      {projects.length > 0 && (
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>Projects</legend>
          {projects.length > 8 && (
            <input
              className="input"
              type="search"
              placeholder="Search projects"
              aria-label="Search projects"
              value={projectSearch}
              onChange={(e) => setProjectSearch(e.target.value)}
              style={{ marginBottom: 6 }}
            />
          )}
          <div
            style={{
              border: "1px solid var(--border)",
              borderRadius: 6,
              maxHeight: 180,
              overflowY: "auto",
            }}
          >
            <label style={projectRowStyle}>
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={allPicked}
                onChange={() => onChange({ ...state, projects: allPicked ? [] : null })}
              />
              <span style={{ flex: 1, fontWeight: 600 }}>Select All</span>
            </label>
            {shownProjects.map((p) => {
              const k = projectKey(p);
              return (
                <label key={k || "none"} style={projectRowStyle}>
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={picked(k)}
                    onChange={() => onChange({ ...state, projects: toggleProject(state, k, keys) })}
                  />
                  <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                    {p.projectSourceId ? p.title || "Untitled project" : "No project"}
                  </span>
                  <span
                    className="muted"
                    style={{ fontSize: 12, fontVariantNumeric: "tabular-nums", textAlign: "right" }}
                  >
                    {[
                      timeFiguresLabel(p, (n) => money(n, currency)),
                      p.expenseCount > 0
                        ? `${p.expenseCount} expense${p.expenseCount === 1 ? "" : "s"} ${money(p.expenseAmount, currency)}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}

      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>Expenses</legend>
        {EXPENSE_MODES.map((m) => (
          <label
            key={m}
            style={{
              display: "flex",
              gap: 8,
              alignItems: "center",
              fontSize: 13,
              padding: "2px 0",
            }}
          >
            <input
              type="radio"
              name={`${idPrefix}-expenses`}
              value={m}
              checked={state.expenses === m}
              onChange={() => onChange({ ...state, expenses: m })}
            />
            {EXPENSE_MODE_LABEL[m]}
          </label>
        ))}
      </fieldset>

      <FormatField
        id={`${idPrefix}-format`}
        value={state.format}
        onChange={(format) => onChange({ ...state, format })}
      />
    </>
  );
}

const projectRowStyle = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  padding: "6px 10px",
  borderBottom: "1px solid var(--border)",
  fontSize: 13,
} as const;

function FormatField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: TimeInvoiceFormat;
  onChange: (f: TimeInvoiceFormat) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>Time Entry Format</label>
      <select
        id={id}
        className="select"
        value={value}
        onChange={(e) => onChange(e.target.value as TimeInvoiceFormat)}
      >
        {TIME_INVOICE_FORMATS.map((f) => (
          <option key={f} value={f}>
            {TIME_INVOICE_FORMAT_LABEL[f]}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The client's projects for the review step, with `ensure` listed even when it has nothing unbilled. */
export function reviewProjects(
  summary: UnbilledClientSummary | undefined,
  ensure?: { projectSourceId: string; title: string },
): UnbilledProjectSummary[] {
  const list = [...(summary?.projects ?? [])];
  if (ensure && !list.some((p) => p.projectSourceId === ensure.projectSourceId))
    list.unshift({
      projectSourceId: ensure.projectSourceId,
      title: ensure.title,
      seconds: 0,
      amount: 0,
      entries: 0,
      unratedSeconds: 0,
      expenseCount: 0,
      expenseAmount: 0,
    });
  return list;
}

export function GenerateInvoiceModal({
  onClose,
  baseCurrency,
  selectedIds: initialSelectedIds,
  project,
  clientId: initialClientId,
  refreshKey,
}: {
  onClose: () => void;
  baseCurrency: string;
  /** Time picked in the All view: the invoice bills exactly these. */
  selectedIds?: string[] | null;
  /** From a project's page: straight to the review, this project picked. */
  project?: { sourceId: string; title: string; clientSourceId: string; clientName?: string };
  /** A client to start with (the dashboard's Unbilled Time by client, #565). */
  clientId?: string;
  /** Changes when time entries change, to refresh the figures. */
  refreshKey?: number;
}) {
  const today = useToday();
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [selectedIds, setSelectedIds] = useState(
    initialSelectedIds && initialSelectedIds.length > 0 ? initialSelectedIds : null,
  );
  const [step, setStep] = useState<"client" | "review">(project ? "review" : "client");
  const [clientId, setClientId] = useState(project?.clientSourceId ?? initialClientId ?? "");
  const [review, setReview] = useState<ReviewState>(
    project ? reviewForProject(project.sourceId) : DEFAULT_REVIEW,
  );
  const [rate, setRate] = useState("");
  const [rebill, setRebill] = useState(false);
  const [busy, setBusy] = useState(false);

  const summaryQuery = useQuery({
    queryKey: ["unbilled-summary", refreshKey],
    queryFn: () => fetchUnbilledSummary(),
    enabled: !selectedIds,
  });
  const summaries = summaryQuery.data ?? [];
  const summary = summaries.find((s) => s.clientSourceId === clientId);
  // The review's project figures follow its date range and format (unbilled_summary filtered).
  const reviewParams = summaryParams(review, today);
  const reviewSummaryQuery = useQuery({
    queryKey: ["unbilled-summary", "review", reviewParams, refreshKey],
    queryFn: () => fetchUnbilledSummary(reviewParams),
    enabled: !selectedIds && step === "review" && !reviewError(review),
    placeholderData: (prev) => prev,
  });
  const reviewSummary = reviewSummaryQuery.data
    ? reviewSummaryQuery.data.find((s) => s.clientSourceId === clientId)
    : summary;
  const client = usePickedClient(clientId || undefined);
  const nameOf = useCallback(
    (id: string) =>
      summaries.find((s) => s.clientSourceId === id)?.clientName ||
      (client?.sourceId === id ? client.name : "") ||
      project?.clientName ||
      "",
    [summaries, client, project],
  );
  const projects = reviewProjects(
    reviewSummary,
    project ? { projectSourceId: project.sourceId, title: project.title } : undefined,
  );

  const rateTrim = rate.trim();
  const rateNum = Number(rateTrim);
  const rateError =
    rateTrim === ""
      ? ""
      : !Number.isFinite(rateNum) || rateNum <= 0
        ? "Enter a rate greater than zero, or leave it blank to use each entry's rate."
        : (hourlyRateProblem(rateTrim) ?? "");
  const formError = selectedIds ? "" : reviewError(review);

  const body = useMemo(() => {
    const b: Record<string, unknown> = selectedIds
      ? { timeEntryIds: selectedIds, format: review.format }
      : reviewBody(clientId, review, today);
    if (rateTrim && !rateError) b.rate = rateNum;
    if (rebill) b.rebill = true;
    return b;
  }, [selectedIds, clientId, review, today, rateTrim, rateError, rateNum, rebill]);

  const reviewing = Boolean(selectedIds) || (step === "review" && Boolean(clientId));
  const previewQuery = useQuery({
    enabled: reviewing && !rateError && !formError,
    queryKey: ["time-invoice-preview", body, refreshKey],
    queryFn: () => runGenerateInvoice("timeEntries", "all", { ...body, preview: true }),
  });
  const preview: GenerateInvoiceResult["preview"] | undefined = previewQuery.data?.ok
    ? previewQuery.data.preview
    : undefined;
  const currency =
    preview?.currencyCode || summary?.currencyCode || client?.currencyCode || baseCurrency;
  const lineCount = (preview?.lines.length ?? 0) + (preview?.extraLines?.length ?? 0);
  const blockReason = rateError
    ? rateError
    : formError
      ? formError
      : previewQuery.isLoading
        ? "Working out the total…"
        : previewQuery.data && !previewQuery.data.ok
          ? /No unbilled time/i.test(previewQuery.data.error ?? "")
            ? "There is no unbilled billable time or expenses for this selection."
            : previewQuery.data.error || "This time can't be invoiced."
          : preview && lineCount === 0
            ? preview.alreadyBilled.length > 0
              ? "This flat-rate project was already billed. Tick “Bill it again” to bill it again."
              : "There is no unbilled billable time or expenses for this selection."
            : "";
  const otherCurrency = previewQuery.data?.expensesOtherCurrency ?? 0;

  const create = async () => {
    if (blockReason) {
      toast(blockReason, "error");
      return;
    }
    setBusy(true);
    let res: GenerateInvoiceResult;
    try {
      // The time and expenses the preview showed: the server refuses if they changed since.
      res = await runGenerateInvoice("timeEntries", "all", {
        ...body,
        ...(preview
          ? {
              expectTimeEntryIds: preview.lines.flatMap((l) => l.modernTimeEntries),
              expectExpenseIds: (preview.extraLines ?? [])
                .map((l) => l.expenseSourceId)
                .filter(Boolean),
            }
          : {}),
      });
    } catch (err) {
      setBusy(false);
      toast(
        `Could not create invoice: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
    setBusy(false);
    if (!res.ok) {
      toast(res.error || "Could not create the invoice.", "error");
      // The time may have changed since the preview: show the current figures.
      void qc.invalidateQueries({ queryKey: ["time-invoice-preview"] });
      void qc.invalidateQueries({ queryKey: ["unbilled-summary"] });
      return;
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["resources"] }),
      qc.invalidateQueries({ queryKey: ["expenses"] }),
      qc.invalidateQueries({ queryKey: ["dashboard"] }),
      qc.invalidateQueries({ queryKey: ["unbilled-summary"] }),
    ]);
    const n = preview?.entriesCount ?? 0;
    const x = res.expensesAdded ?? 0;
    toast(
      `Draft invoice created${n ? ` from ${n} time ${n === 1 ? "entry" : "entries"}` : ""}${x ? `${n ? " and" : " with"} ${x} expense${x === 1 ? "" : "s"}` : ""}`,
      "success",
    );
    onClose();
    const invId = res.invoiceSourceId;
    if (invId)
      navigate({ to: "/invoices/$invoiceId", params: (pp) => ({ ...pp, invoiceId: invId }) });
  };

  const title =
    step === "client" && !selectedIds
      ? "Generate Invoice: Choose a Client"
      : selectedIds
        ? "Generate Invoice from Selected Time"
        : `Review Unbilled Time for ${nameOf(clientId) || "Client"}`;

  const footer =
    step === "client" && !selectedIds ? (
      <>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!clientId}
          onClick={() => {
            setReview(DEFAULT_REVIEW);
            setRebill(false);
            setStep("review");
          }}
        >
          Continue
        </button>
      </>
    ) : (
      <>
        <div style={{ marginRight: "auto", fontSize: 13.5, alignSelf: "center" }}>
          Invoice Total:{" "}
          <strong>
            {preview && lineCount > 0
              ? money(
                  addMoney(preview.total, ...(preview.extraLines ?? []).map((l) => l.unitCost)),
                  currency,
                )
              : "—"}
          </strong>
        </div>
        {!project && !selectedIds && (
          <button type="button" className="btn" onClick={() => setStep("client")}>
            Back
          </button>
        )}
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={create}
          disabled={busy || Boolean(blockReason)}
          title={blockReason || undefined}
        >
          Create Draft Invoice
        </button>
      </>
    );

  return (
    <Modal title={title} onClose={onClose} footer={footer}>
      {step === "client" && !selectedIds ? (
        <ClientStep
          summaries={summaries}
          loading={summaryQuery.isLoading}
          selected={clientId}
          onSelect={setClientId}
        />
      ) : (
        <>
          {selectedIds ? (
            <div
              className="notice"
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 8,
                alignItems: "center",
              }}
            >
              <span>
                Billing the <strong>{selectedIds.length}</strong> selected time{" "}
                {selectedIds.length === 1 ? "entry" : "entries"}.
              </span>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setSelectedIds(null);
                  setStep("client");
                }}
              >
                Pick by client instead
              </button>
            </div>
          ) : (
            <ReviewFields
              state={review}
              onChange={(next) => {
                setReview(next);
                setRebill(false);
              }}
              projects={projects}
              currency={currency}
              idPrefix="gen"
            />
          )}
          {selectedIds && (
            <FormatField
              id="gen-format"
              value={review.format}
              onChange={(format) => setReview({ ...review, format })}
            />
          )}
          <div className="field">
            <label htmlFor="gen-rate">Override Hourly Rate ({currency}, optional)</label>
            <DecimalInput
              currency={currency}
              id="gen-rate"
              className="input"
              placeholder="Blank = each project's billing method"
              value={rate}
              onValueChange={(_, text) => setRate(text)}
            />
          </div>
          <PreviewLines
            preview={preview}
            currency={currency}
            lineCount={lineCount}
            blockReason={blockReason}
            rebill={rebill}
            setRebill={setRebill}
            otherCurrency={otherCurrency}
          />
        </>
      )}
    </Modal>
  );
}

function PreviewLines({
  preview,
  currency,
  lineCount,
  blockReason,
  rebill,
  setRebill,
  otherCurrency,
}: {
  preview: GenerateInvoiceResult["preview"] | undefined;
  currency: string;
  lineCount: number;
  blockReason: string;
  rebill: boolean;
  setRebill: (v: boolean) => void;
  otherCurrency: number;
}) {
  const rowStyle = {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    fontSize: 12.5,
    padding: "4px 0",
    borderBottom: "1px solid var(--border)",
  } as const;
  return (
    <div
      className="gen-preview"
      style={{
        padding: 12,
        background: "var(--surface-subtle)",
        border: "1px solid var(--border)",
        borderRadius: 6,
        maxHeight: 240,
        overflowY: "auto",
      }}
    >
      <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
        Preview: Invoice Lines ({lineCount})
      </div>
      {lineCount === 0 && (
        <div className="muted" style={{ fontSize: 12.5 }}>
          {blockReason || "No unbilled billable time for this selection."}
        </div>
      )}
      {preview?.lines.map((l, i) => (
        <div key={i} style={rowStyle}>
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <strong>{l.name}</strong> ·{" "}
            <span style={{ whiteSpace: "pre-line" }}>{l.description}</span>
            <span className="muted">
              {" "}
              (
              {l.rateSource === "flat"
                ? "flat rate"
                : l.rateSource === "blended"
                  ? "blended rate"
                  : `${l.qty} h × ${unitPrice(l.unitCost, currency)}, ${RATE_SOURCE_LABEL[l.rateSource as RateSource] ?? l.rateSource}`}
              )
            </span>
          </span>
          <strong style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
            {money(l.amount, currency)}
          </strong>
        </div>
      ))}
      {preview?.extraLines?.map((l, i) => (
        <div key={`x${i}`} style={rowStyle}>
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <strong>{l.name}</strong> · {l.description}
            <span className="muted"> (expense)</span>
          </span>
          <strong style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
            {money(l.unitCost, currency)}
          </strong>
        </div>
      ))}
      {preview && preview.alreadyBilled.length > 0 && (
        <label
          style={{
            display: "flex",
            gap: 6,
            marginTop: 8,
            fontSize: 12.5,
            alignItems: "flex-start",
          }}
        >
          <input
            type="checkbox"
            className="ui-checkbox"
            checked={rebill}
            onChange={(e) => setRebill(e.target.checked)}
          />
          <span>
            {preview.alreadyBilled
              .map(
                (a) =>
                  `“${a.title}” (flat rate) was already billed ${money(Number(a.billedAmount), a.currencyCode || currency)}`,
              )
              .join("; ")}
            . Bill it again
          </span>
        </label>
      )}
      {lineCount > 0 && blockReason && (
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          {blockReason}
        </div>
      )}
      {otherCurrency > 0 && (
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          {otherCurrency} expense{otherCurrency === 1 ? " is" : "s are"} in another currency than{" "}
          {currency} and can't go on this invoice.
        </div>
      )}
    </div>
  );
}
