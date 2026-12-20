/**
 * A client's credit (credit notes and overpayments): what is available per currency, with
 * Apply (to one of the client's unpaid invoices) and Refund, as in FreshBooks.
 */
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { apiSend } from "../lib/api";
import type { GenericRow, InvoiceRow } from "../lib/api";
import {
  creditLabel,
  creditTypeLabel,
  overpaymentInvoiceSourceId,
  refundCredit,
} from "../lib/credits";
import { creditRefunds } from "../../shared/credits";
import {
  fromThousandths,
  applyCreditAmountProblem,
  applyCreditDefaultThousandths,
  settleDecimals,
  toThousandths,
} from "../../shared/money";
import { formatDate, money } from "../lib/format";
import { useToday } from "../lib/business";
import { useToast } from "../components/toast";
import { Field, Modal } from "../components/form-bits";
import { DatePicker, MoneyInput, Select } from "../components/inputs";
import { StatusBadge } from "../components/ui";
import {
  creditRemainingThousandths,
  invoiceIsDraft,
  invoiceOutstandingThousandths,
  thousandthsToAmount,
} from "./ops/clients";

const REFUND_METHODS = ["Check", "Cash", "Bank Transfer", "Credit Card", "PayPal", "Other"].map(
  (m) => ({ value: m, label: m }),
);

const vis = (c: GenericRow) =>
  (c as unknown as { visibilityState?: number | null }).visibilityState ?? 0;
const typeOf = (c: GenericRow) =>
  (c as unknown as { creditType?: string | null }).creditType ??
  (c.rawJson?.credit_type as string | undefined);

/** Applied to invoices / refunded / left, in thousandths. */
function creditFigures(c: GenericRow) {
  const total = toThousandths(c.amount);
  const refunded = creditRefunds(c.rawJson).reduce((acc, r) => acc + toThousandths(r.amount), 0);
  const remaining = creditRemainingThousandths(c);
  const applied = Math.max(0, total - remaining - refunded);
  return { total, applied, refunded, remaining };
}

export function useInvalidateCredits() {
  const qc = useQueryClient();
  return () => {
    for (const r of ["creditNotes", "invoices", "payments", "clients"]) {
      qc.invalidateQueries({ queryKey: ["resources", r] });
      qc.invalidateQueries({ queryKey: ["resource", r] });
    }
    qc.invalidateQueries({ queryKey: ["report"] });
  };
}

/** One line per currency: "Available credit: $40.95 USD". */
export function ClientCreditBar({
  credits,
  clientSourceId,
  defaultCurrency,
  onView,
}: {
  credits: GenericRow[];
  clientSourceId: string;
  defaultCurrency: string;
  onView: () => void;
}) {
  const byCur = new Map<string, number>();
  for (const c of credits) {
    if (c.clientSourceId !== clientSourceId || vis(c) !== 0) continue;
    const cents = creditRemainingThousandths(c);
    if (cents <= 0) continue;
    const cur = (c.currencyCode || defaultCurrency).toUpperCase();
    byCur.set(cur, (byCur.get(cur) ?? 0) + cents);
  }
  if (byCur.size === 0) return null;
  return (
    <div className="credit-offer" role="status">
      <span>
        Available credit:{" "}
        {Array.from(byCur.entries()).map(([cur, cents], i) => (
          <span key={cur}>
            {i > 0 ? " · " : ""}
            <strong>
              {money(thousandthsToAmount(cents), cur)} {cur}
            </strong>
          </span>
        ))}
      </span>
      <button type="button" className="btn sm" onClick={onView}>
        View credits
      </button>
    </div>
  );
}

export function ClientCreditsPanel({
  clientName,
  clientSourceId,
  defaultCurrency,
  credits,
  invoices,
  onNewCredit,
}: {
  clientName: string;
  clientSourceId: string;
  defaultCurrency: string;
  credits: GenericRow[];
  invoices: InvoiceRow[];
  onNewCredit: () => void;
}) {
  const [applying, setApplying] = useState<GenericRow | null>(null);
  const [refunding, setRefunding] = useState<GenericRow | null>(null);
  const toast = useToast();
  const invalidate = useInvalidateCredits();
  const mine = credits.filter((c) => c.clientSourceId === clientSourceId && vis(c) === 0);
  const invoiceNumber = new Map(invoices.map((i) => [i.sourceId, i.invoiceNumber ?? i.sourceId]));

  const available = new Map<string, number>();
  for (const c of mine) {
    const cur = (c.currencyCode || defaultCurrency).toUpperCase();
    available.set(cur, (available.get(cur) ?? 0) + creditRemainingThousandths(c));
  }

  const deleteRefund = async (c: GenericRow, refundId: string) => {
    if (!window.confirm("Delete this refund? The amount goes back on the client's credit.")) return;
    try {
      await apiSend(`/api/resources/creditNotes/${c.sourceId}/actions/delete_refund`, "POST", {
        refundId,
      });
      invalidate();
      toast("Refund deleted", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't delete the refund", "error");
    }
  };

  return (
    <>
      {available.size > 0 ? (
        <div className="credit-summary">
          {Array.from(available.entries()).map(([cur, cents]) => (
            <div key={cur} className="credit-summary-item">
              <div className="label">Available credit ({cur})</div>
              <div className="value">{money(thousandthsToAmount(cents), cur)}</div>
            </div>
          ))}
        </div>
      ) : null}

      {mine.length === 0 ? (
        <div className="card pad mb">
          <p className="muted" style={{ margin: 0 }}>
            {clientName} has no credit. Overpayments on their invoices are added here automatically.{" "}
            <button type="button" className="btn sm" onClick={onNewCredit}>
              New Credit
            </button>
          </p>
        </div>
      ) : (
        <div className="card mb table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>Credit #</th>
                <th>Type</th>
                <th>Issued</th>
                <th>Description</th>
                <th className="num">Amount</th>
                <th className="num">Applied</th>
                <th className="num">Refunded</th>
                <th className="num">Available</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {mine.map((c) => {
                const cur = (c.currencyCode || defaultCurrency).toUpperCase();
                const f = creditFigures(c);
                const fromInvoice = overpaymentInvoiceSourceId(c);
                const refunds = creditRefunds(c.rawJson);
                const label =
                  f.remaining <= 0
                    ? f.refunded > 0 && f.applied === 0
                      ? "Refunded"
                      : "Applied"
                    : f.remaining < f.total
                      ? "Partial"
                      : "Available";
                return (
                  <tr key={c.sourceId}>
                    <td style={{ fontWeight: 600 }}>{c.sourceNumber || c.sourceId}</td>
                    <td>{creditTypeLabel(typeOf(c))}</td>
                    <td>{formatDate(c.issueDate)}</td>
                    <td>
                      {fromInvoice ? (
                        <>
                          Overpayment on{" "}
                          <Link to="/invoices/$invoiceId" params={{ invoiceId: fromInvoice }}>
                            invoice #{invoiceNumber.get(fromInvoice) ?? fromInvoice}
                          </Link>
                        </>
                      ) : (
                        (c.rawJson?.description as string) || c.title || "Credit"
                      )}
                      {refunds.map((r) => (
                        <div key={r.id} className="cell-sub">
                          Refunded {money(r.amount, cur)} on {formatDate(r.date)}
                          {r.method ? ` (${r.method})` : ""}{" "}
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => deleteRefund(c, r.id)}
                          >
                            Delete
                          </button>
                        </div>
                      ))}
                    </td>
                    <td className="num">
                      {money(thousandthsToAmount(f.total), cur)} {cur}
                    </td>
                    <td className="num">{money(thousandthsToAmount(f.applied), cur)}</td>
                    <td className="num">{money(thousandthsToAmount(f.refunded), cur)}</td>
                    <td className="num">
                      <strong>{money(thousandthsToAmount(f.remaining), cur)}</strong>
                    </td>
                    <td>
                      <StatusBadge status={label} />
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      {f.remaining > 0 ? (
                        <>
                          <button type="button" className="btn sm" onClick={() => setApplying(c)}>
                            Apply
                          </button>{" "}
                          <button type="button" className="btn sm" onClick={() => setRefunding(c)}>
                            Refund
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {applying ? (
        <ApplyToInvoiceModal
          credit={applying}
          invoices={invoices.filter(
            (i) =>
              i.clientSourceId === clientSourceId &&
              (i.visibilityState ?? 0) === 0 &&
              !invoiceIsDraft(i) &&
              (i.currencyCode || defaultCurrency).toUpperCase() ===
                (applying.currencyCode || defaultCurrency).toUpperCase() &&
              invoiceOutstandingThousandths(i) > 0,
          )}
          currency={(applying.currencyCode || defaultCurrency).toUpperCase()}
          onClose={() => setApplying(null)}
          onDone={() => {
            setApplying(null);
            invalidate();
          }}
        />
      ) : null}
      {refunding ? (
        <RefundCreditModal
          credit={refunding}
          clientName={clientName}
          currency={(refunding.currencyCode || defaultCurrency).toUpperCase()}
          onClose={() => setRefunding(null)}
          onDone={() => {
            setRefunding(null);
            invalidate();
          }}
        />
      ) : null}
    </>
  );
}

function ApplyToInvoiceModal({
  credit,
  invoices,
  currency,
  onClose,
  onDone,
}: {
  credit: GenericRow;
  invoices: InvoiceRow[];
  currency: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const remaining = creditRemainingThousandths(credit);
  const [invoiceId, setInvoiceId] = useState(invoices[0]?.sourceId ?? "");
  const selected = invoices.find((i) => i.sourceId === invoiceId);
  const maxCents = Math.min(remaining, selected ? invoiceOutstandingThousandths(selected) : 0);
  // The most the invoice can take, cut to a whole amount when it would move a pre-#459 fraction (#508).
  const defaultAmount = (inv: InvoiceRow | undefined) => {
    const start = applyCreditDefaultThousandths(
      currency,
      fromThousandths(remaining),
      fromThousandths(inv ? invoiceOutstandingThousandths(inv) : 0),
    );
    return start > 0 ? fromThousandths(start) : "";
  };
  const [amount, setAmount] = useState(() => defaultAmount(selected));
  const [saving, setSaving] = useState(false);
  // Set before the request goes out (state lags a render): a double click sends one request, and
  // the request id makes a retried one apply the credit once.
  const inFlight = useRef(false);
  const requestId = useRef(crypto.randomUUID());

  const save = async () => {
    if (inFlight.current) return;
    // A pre-#459 JPY or UGX fraction can be applied only when it leaves both sides whole (#508).
    const problem = applyCreditAmountProblem(
      amount,
      currency,
      fromThousandths(remaining),
      fromThousandths(selected ? invoiceOutstandingThousandths(selected) : 0),
    );
    if (problem) return toast(problem, "error");
    const cents = toThousandths(amount);
    if (!selected) return toast("Choose an invoice", "error");
    if (cents <= 0) return toast("Enter an amount greater than zero", "error");
    if (cents > maxCents)
      return toast(
        `You can apply at most ${money(thousandthsToAmount(maxCents), currency)}`,
        "error",
      );
    inFlight.current = true;
    setSaving(true);
    try {
      await apiSend(`/api/resources/creditNotes/${credit.sourceId}/actions/apply_credit`, "POST", {
        invoiceSourceId: selected.sourceId,
        amount: fromThousandths(cents),
        requestId: requestId.current,
      });
      toast(
        `Applied ${money(thousandthsToAmount(cents), currency)} to invoice #${selected.invoiceNumber ?? selected.sourceId}`,
        "success",
      );
      onDone();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't apply the credit", "error");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      title={`Apply ${creditLabel(credit)}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={saving || invoices.length === 0}>
            {saving ? "Applying…" : "Apply Credit"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        {money(thousandthsToAmount(remaining), currency)} {currency} available.
      </p>
      {invoices.length === 0 ? (
        <p>This client has no unpaid invoices in {currency}.</p>
      ) : (
        <>
          <Field label="Invoice">
            <Select
              value={invoiceId}
              options={invoices.map((i) => ({
                value: i.sourceId,
                label: `#${i.invoiceNumber ?? i.sourceId} — ${money(thousandthsToAmount(invoiceOutstandingThousandths(i)), currency)} owed`,
              }))}
              onChange={(v) => {
                setInvoiceId(v);
                setAmount(defaultAmount(invoices.find((i) => i.sourceId === v)));
              }}
            />
          </Field>
          <Field label={`Amount to apply (${currency})`}>
            <MoneyInput
              value={amount}
              onChange={setAmount}
              currency={currency}
              maxDecimals={settleDecimals(currency, [
                fromThousandths(remaining),
                selected ? fromThousandths(invoiceOutstandingThousandths(selected)) : null,
              ])}
            />
          </Field>
        </>
      )}
    </Modal>
  );
}

function RefundCreditModal({
  credit,
  clientName,
  currency,
  onClose,
  onDone,
}: {
  credit: GenericRow;
  clientName: string;
  currency: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const today = useToday();
  const remaining = creditRemainingThousandths(credit);
  const [amount, setAmount] = useState(fromThousandths(remaining));
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState("Bank Transfer");
  const [note, setNote] = useState("");
  const [notifyClient, setNotifyClient] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const cents = toThousandths(amount);
    if (cents <= 0) return toast("Enter an amount greater than zero", "error");
    if (cents > remaining)
      return toast(
        `The credit only has ${money(thousandthsToAmount(remaining), currency)} left`,
        "error",
      );
    setSaving(true);
    try {
      await refundCredit(credit.sourceId, {
        amount: fromThousandths(cents),
        date,
        method,
        note,
        sendClientNotification: notifyClient,
      });
      toast(
        `Recorded a ${money(thousandthsToAmount(cents), currency)} refund to ${clientName}`,
        "success",
      );
      onDone();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't record the refund", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={`Refund ${creditLabel(credit)}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Record Refund"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        Records money paid back to {clientName} from this credit (
        {money(thousandthsToAmount(remaining), currency)} {currency} available). It reduces the
        credit and comes out of cash.
      </p>
      <Field label="Refund Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      <Field label={`Refund Amount (${currency})`}>
        <MoneyInput
          value={amount}
          onChange={setAmount}
          currency={currency}
          maxDecimals={settleDecimals(currency, [fromThousandths(remaining)])}
        />
      </Field>
      <Field label="Method">
        <Select value={method} options={REFUND_METHODS} onChange={setMethod} />
      </Field>
      <Field label="Note">
        <input
          className="input"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="e.g. Check #"
        />
      </Field>
      <label
        style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, cursor: "pointer" }}
      >
        <input
          type="checkbox"
          className="ui-checkbox"
          checked={notifyClient}
          onChange={(e) => setNotifyClient(e.target.checked)}
        />
        <span>Email {clientName} about this refund</span>
      </label>
    </Modal>
  );
}
