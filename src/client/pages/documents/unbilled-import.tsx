// "Add Unbilled Time & Expenses" in the invoice editor: lists the client's unbilled billable time and
// expenses (with or without a project) and adds the picked ones as lines. Saving the invoice bills
// them; removing a line (or deleting the invoice) makes them unbilled again. FreshBooks parity: Add a
// Line → Import Unbilled Time, Expenses and Projects
// (https://support.freshbooks.com/hc/en-us/articles/231963968).
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Modal } from "../../components/form-bits";
import type { PaperLineItem } from "../../components/kit/PaperDocument";
import { money } from "../../lib/format";
import { useToday } from "../../lib/business";
import { runGenerateInvoice } from "../ops/projects";
import { ReviewFields, reviewProjects } from "../ops/generate-invoice-modal";
import {
  DEFAULT_REVIEW,
  fetchUnbilledSummary,
  reviewBody,
  summaryParams,
  reviewError,
} from "../ops/generate-invoice-review";
import type { ReviewState } from "../ops/generate-invoice-review";
import { candidatesToPaperLines, unbilledCandidates } from "./unbilled-lines";
import type { UnbilledPreviewLine } from "./unbilled-lines";

export function UnbilledImportButton(props: {
  clientId: string | undefined;
  currencyCode: string;
  lines: PaperLineItem[];
  addLines: (lines: PaperLineItem[]) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!props.clientId) return null;
  return (
    <>
      <button
        type="button"
        className="btn sm"
        style={{ marginTop: 8 }}
        onClick={() => setOpen(true)}
      >
        + Add Unbilled Time &amp; Expenses
      </button>
      {open && (
        <UnbilledImportModal {...props} clientId={props.clientId} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function UnbilledImportModal({
  clientId,
  currencyCode,
  lines,
  addLines,
  onClose,
}: {
  clientId: string;
  currencyCode: string;
  lines: PaperLineItem[];
  addLines: (lines: PaperLineItem[]) => void;
  onClose: () => void;
}) {
  // The same review as Generate Invoice: date range, projects, expenses and time format.
  const today = useToday();
  const [review, setReview] = useState<ReviewState>(DEFAULT_REVIEW);
  const reviewProblem = reviewError(review);
  // The project figures follow the review's date range and format.
  const params = summaryParams(review, today);
  const summary = useQuery({
    queryKey: ["unbilled-summary", "invoice-editor", params],
    queryFn: () => fetchUnbilledSummary(params),
    enabled: !reviewProblem,
    placeholderData: (prev) => prev,
  });
  const projects = reviewProjects(summary.data?.find((s) => s.clientSourceId === clientId));
  const body = { ...reviewBody(clientId, review, today), currencyCode };
  const query = useQuery({
    queryKey: ["invoice-unbilled", body],
    enabled: !reviewProblem,
    queryFn: () =>
      runGenerateInvoice("timeEntries", "all", { ...body, preview: true, skipUnrated: true }),
  });
  const data = query.data;
  const preview = data?.ok ? data.preview : undefined;
  const candidates = useMemo(
    () =>
      unbilledCandidates(
        (preview?.lines ?? []) as UnbilledPreviewLine[],
        (preview?.extraLines ?? []) as UnbilledPreviewLine[],
        lines,
      ),
    [preview, lines],
  );
  const [unpicked, setUnpicked] = useState<Set<string>>(new Set());
  const picked = candidates.filter((c) => !unpicked.has(c.key));
  const toggle = (key: string) =>
    setUnpicked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  // "Nothing to invoice" from the server just means an empty list here.
  const nothing = data && !data.ok && /No unbilled time/i.test(data.error ?? "");
  const error = data && !data.ok && !nothing ? data.error : query.error ? String(query.error) : "";
  const unrated = preview?.unratedCount ?? 0;
  const otherCurrency = data?.expensesOtherCurrency ?? 0;
  const time = candidates.filter((c) => c.kind === "time");
  const expenses = candidates.filter((c) => c.kind === "expense");

  const row = (c: (typeof candidates)[number]) => (
    <label
      key={c.key}
      style={{
        display: "flex",
        gap: 8,
        alignItems: "flex-start",
        padding: "6px 0",
        borderBottom: "1px solid var(--border)",
        fontSize: 13,
      }}
    >
      <input
        type="checkbox"
        className="ui-checkbox"
        checked={!unpicked.has(c.key)}
        onChange={() => toggle(c.key)}
      />
      <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
        <strong>{c.line.name}</strong>
        {c.line.description ? (
          <span className="muted" style={{ whiteSpace: "pre-line" }}>
            {" "}
            · {c.line.description}
          </span>
        ) : null}
        {c.kind === "time" && c.line.rateSource !== "flat" ? (
          <span className="muted">
            {" "}
            ({c.line.qty} h × {money(c.line.unitCost, currencyCode)})
          </span>
        ) : null}
      </span>
      <strong style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
        {money(c.amount, currencyCode)}
      </strong>
    </label>
  );

  return (
    <Modal
      title="Add Unbilled Time & Expenses"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={picked.length === 0}
            onClick={() => {
              addLines(candidatesToPaperLines(picked));
              onClose();
            }}
          >
            Add {picked.length || ""} {picked.length === 1 ? "Line" : "Lines"}
          </button>
        </>
      }
    >
      <ReviewFields
        state={review}
        onChange={(next) => {
          setReview(next);
          setUnpicked(new Set());
        }}
        projects={projects}
        currency={currencyCode}
        idPrefix="unbilled"
      />
      {reviewProblem ? (
        <p className="error" role="alert">
          {reviewProblem}
        </p>
      ) : query.isLoading ? (
        <p className="muted">Looking for unbilled time and expenses…</p>
      ) : error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : candidates.length === 0 ? (
        <p className="muted">
          This client has no unbilled billable time or expenses for this selection.
        </p>
      ) : (
        <div style={{ marginTop: 12 }}>
          {time.length > 0 && (
            <fieldset style={{ border: 0, padding: 0, margin: "0 0 12px" }}>
              <legend style={{ fontWeight: 700, fontSize: 12.5 }}>Time ({time.length})</legend>
              {time.map(row)}
            </fieldset>
          )}
          {expenses.length > 0 && (
            <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend style={{ fontWeight: 700, fontSize: 12.5 }}>
                Expenses ({expenses.length})
              </legend>
              {expenses.map(row)}
            </fieldset>
          )}
        </div>
      )}
      {(unrated > 0 || otherCurrency > 0) && (
        <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
          {unrated > 0
            ? `${unrated} time ${unrated === 1 ? "entry has" : "entries have"} no hourly rate and ${unrated === 1 ? "isn't" : "aren't"} listed. `
            : ""}
          {otherCurrency > 0
            ? `${otherCurrency} expense${otherCurrency === 1 ? " is" : "s are"} in another currency than ${currencyCode} and can't go on this invoice.`
            : ""}
        </p>
      )}
    </Modal>
  );
}
