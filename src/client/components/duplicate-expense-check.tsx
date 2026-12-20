/**
 * The duplicate check before saving an expense (#301): typed in, made from a receipt, reviewed from
 * an emailed receipt or created from a bank line. When it looks like one already in the books the
 * dialog says which ("This looks like the $42.50 Acme expense from Mar 3") and why, with
 * Save anyway / Open existing (and Match, for a bank line).
 *
 *   const duplicates = useDuplicateExpenseCheck();
 *   if ((await duplicates.check(body)) !== "save") return;
 *   ...
 *   {duplicates.dialog}
 */
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { duplicateHeadline } from "../../shared/expense-duplicates";
import { toMinor } from "../../shared/business";
import { ApiError, apiSend } from "../lib/api";
import { reportClientError } from "../lib/error-tracking";
import { formatDate, money } from "../lib/format";
import { Modal } from "./form-bits";
import { useToast } from "./toast";
import { RefusedAmountError } from "../lib/refused-amount";

/** One look-alike, as /api/expenses/duplicates/check returns it. */
export type DuplicateHit = {
  sourceId: string;
  kind: "expense" | "draft";
  score: number;
  reasons: string[];
  date: string | null;
  amount: string;
  currencyCode: string;
  vendor: string | null;
  fromBank: boolean;
  bankMatched: boolean;
};

/** "save": go on; "cancel": don't save; or the expense to match the bank line to instead. */
export type DuplicateDecision = "save" | "cancel" | { match: string };

export function duplicateHitHeadline(hit: DuplicateHit): string {
  return duplicateHeadline(
    {
      vendor: hit.vendor,
      date: hit.date,
      amountMinor: toMinor(hit.amount, 3),
      currency: hit.currencyCode,
    },
    { money: (n, c) => money(n, c), date: (d) => formatDate(d) },
  );
}

/** The reasons as one line: "Same amount · 2 days apart · Similar merchant". */
export function duplicateReasonsText(reasons: string[]): string {
  return reasons.join(" · ");
}

/**
 * Why the duplicate check failed. "invalid": the server refused the body (a 4xx), which is a bug in
 * the form that sent it, so it is logged and reported, never passed off as "no duplicates".
 * "unavailable": offline or a server error; saving goes on with a warning.
 */
export function duplicateCheckFailure(err: unknown): "invalid" | "unavailable" {
  return err instanceof ApiError && err.status >= 400 && err.status < 500
    ? "invalid"
    : "unavailable";
}

export const DUPLICATE_CHECK_FAILED_MESSAGE =
  "Couldn't check for duplicate expenses, so this was saved without the check.";

export function useDuplicateExpenseCheck() {
  const navigate = useNavigate();
  const toast = useToast();
  const [pending, setPending] = useState<{
    hits: DuplicateHit[];
    allowMatch: boolean;
  } | null>(null);
  const resolver = useRef<((d: DuplicateDecision) => void) | null>(null);

  const finish = (decision: DuplicateDecision) => {
    setPending(null);
    resolver.current?.(decision);
    resolver.current = null;
  };

  /**
   * Checks `body` (the expense as it would be POSTed; add `receiptFileSourceId`, `draftSourceId`,
   * `excludeSourceId` or `onlyUnmatchedManual`). Resolves "save" straight away when nothing looks
   * like it. A failed check never blocks saving, but it is never silent either: a refused body is
   * logged and reported, and either kind of failure shows a warning.
   */
  async function check(
    body: Record<string, unknown>,
    opts: { allowMatch?: boolean } = {},
  ): Promise<DuplicateDecision> {
    let hits: DuplicateHit[] = [];
    try {
      const res = await apiSend<{ data: DuplicateHit[] }>(
        "/api/expenses/duplicates/check",
        "POST",
        body,
      );
      hits = res.data ?? [];
    } catch (err) {
      // A field that can't be saved as it is (#827): the check stops the save, and says why.
      if (err instanceof RefusedAmountError) {
        toast(err.message, "error");
        return "cancel";
      }
      if (duplicateCheckFailure(err) === "invalid") {
        console.error("The duplicate expense check refused the expense body", err, body);
        reportClientError(err, { area: "expense-duplicate-check" });
      }
      toast(DUPLICATE_CHECK_FAILED_MESSAGE);
      return "save";
    }
    if (!hits.length) return "save";
    return new Promise<DuplicateDecision>((resolve) => {
      resolver.current = resolve;
      setPending({ hits, allowMatch: Boolean(opts.allowMatch) });
    });
  }

  const openExisting = (hit: DuplicateHit) => {
    finish("cancel");
    if (hit.kind === "draft") navigate({ to: "/expenses" });
    else navigate({ to: "/expenses/$expenseId", params: { expenseId: hit.sourceId } });
  };

  let dialog: ReactNode = null;
  if (pending) {
    const [best, ...others] = pending.hits;
    dialog = (
      <Modal
        title="Possible duplicate expense"
        onClose={() => finish("cancel")}
        footer={
          <>
            <button type="button" className="btn" onClick={() => finish("cancel")}>
              Cancel
            </button>
            <button type="button" className="btn" onClick={() => openExisting(best)}>
              Open existing
            </button>
            {pending.allowMatch && best.kind === "expense" ? (
              <button
                type="button"
                className="btn primary"
                onClick={() => finish({ match: best.sourceId })}
              >
                Match to it
              </button>
            ) : null}
            <button
              type="button"
              className={pending.allowMatch ? "btn" : "btn primary"}
              onClick={() => finish("save")}
            >
              Save anyway
            </button>
          </>
        }
      >
        <p style={{ marginTop: 0, fontWeight: 600 }} role="alert">
          {duplicateHitHeadline(best)}
        </p>
        <p className="muted" style={{ margin: "0 0 8px", fontSize: 13 }}>
          {best.kind === "draft" ? "An emailed receipt waiting for review. " : ""}
          {best.fromBank ? "Made from a bank transaction. " : ""}
          Why: {duplicateReasonsText(best.reasons)} ({best.score}% match).
        </p>
        {pending.allowMatch && best.kind === "expense" ? (
          <p className="muted" style={{ margin: "0 0 8px", fontSize: 13 }}>
            Match the bank transaction to it so the spending is in your books once.
          </p>
        ) : null}
        {others.length ? (
          <div style={{ fontSize: 13 }}>
            <div className="muted" style={{ marginBottom: 4 }}>
              Also similar:
            </div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {others.map((h) => (
                <li key={`${h.kind}-${h.sourceId}`}>
                  <button
                    type="button"
                    className="link-btn"
                    style={{ padding: 0, border: "none", background: "none", cursor: "pointer" }}
                    onClick={() => openExisting(h)}
                  >
                    {money(Number(h.amount), h.currencyCode)} {h.vendor || "no merchant"}
                    {h.date ? `, ${formatDate(h.date)}` : ""}
                  </button>{" "}
                  <span className="muted">({duplicateReasonsText(h.reasons)})</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Modal>
    );
  }
  return { check, dialog };
}
