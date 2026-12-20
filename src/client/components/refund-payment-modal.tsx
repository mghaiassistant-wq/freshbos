/**
 * Refund an online (Stripe or PayPal) payment, as in FreshBooks: Full Refund or Other Amount, with a
 * reason. The refund goes through the gateway; the payment and its invoice update when it confirms.
 */
import { useEffect, useRef, useState } from "react";
import {
  chargeStepDecimals,
  chargeStepMinor,
  refundAmountProblem,
} from "../../shared/gateway-amounts";
import { currencyMinor, formatMinor, moneyAmountProblem, storedMoney } from "../../shared/money";
import { apiGet, apiSend } from "../lib/api";
import type { GenericRow } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { formatDate, money } from "../lib/format";
import { Field, Modal } from "./form-bits";
import { MoneyInput, Select } from "./inputs";
import { useToast } from "./toast";
import {
  forgetRefundRequest,
  pendingRefundRequest,
  refundOutcomeUnknown,
  rememberRefundRequest,
} from "../lib/refund-request";

type RefundInfo = {
  currencyCode: string;
  charged: string;
  refunded: string;
  pending: string;
  refundable: string;
  refunds: Array<{
    id: string;
    amount: string;
    status: string;
    date: string;
    source: string;
    requestId?: string | null;
  }>;
};

const REASONS = [
  { value: "requested_by_customer", label: "Requested by Customer" },
  { value: "duplicate", label: "Duplicate" },
  { value: "fraudulent", label: "Fraudulent" },
];

type PaymentLike = Pick<GenericRow, "sourceId"> & {
  gateway?: string | null;
  rawJson?: Record<string, unknown> | null;
};

/** Online payments made through Stripe or PayPal; the server has the final say. */
export function isStripePayment(p: PaymentLike): boolean {
  const gw = String(p.gateway ?? p.rawJson?.gateway ?? "").toLowerCase();
  return gw === "stripe" || gw === "paypal";
}

/**
 * A payment taken online (any gateway, as the server's onlinePaymentGateway decides): it can't be
 * deleted or edited, only refunded (FreshBooks). Credit applied to an invoice isn't one.
 */
export function isOnlinePayment(p: PaymentLike & { fromCredit?: unknown }): boolean {
  if (p.fromCredit) return false;
  return Boolean(String(p.gateway ?? "").trim());
}

/** The refund endpoint is for owners and admins: `false` hides the Refund action for others. */
export function useCanRefundPayments(): boolean {
  const can = useCanRequest();
  return can("POST", "/api/payments/0/refund");
}

/**
 * Whether anything of the payment's charge is left to refund (#699): after a refund of the invoice
 * part, a tip or Card Rounding can still be (the payment shows 0.00 then). The server has the final say.
 */
export function hasRefundableLeft(p: PaymentLike & { amount?: unknown }): boolean {
  const raw = p.rawJson ?? {};
  if (raw.original_amount === undefined || raw.original_amount === null)
    return Number(p.amount ?? 0) > 0;
  return Number(raw.original_amount) - Number(raw.refunded_amount ?? 0) > 0.0005;
}

/** "Refunded 25.00 USD" for a payment Stripe refunded, else null. */
export function refundedLabel(p: PaymentLike, currency: string): string | null {
  const refunded = Number(p.rawJson?.refunded_amount ?? 0);
  if (!(refunded > 0)) return null;
  const original = Number(p.rawJson?.original_amount ?? 0);
  return original > 0 && refunded >= original
    ? `Refunded in full (${money(refunded, currency)})`
    : `Refunded ${money(refunded, currency)}`;
}

/**
 * The refundable amount as the Other Amount field's starting text, in the decimals the gateway
 * refunds in (KWD 24.70 on Stripe, HUF 101 on PayPal); as stored when it isn't on a step.
 */
function stepAmountText(refundable: string, currency: string, gateway: "Stripe" | "PayPal") {
  const gw = gateway === "PayPal" ? "paypal" : "stripe";
  const decimals = chargeStepDecimals(currency, gw);
  const minor = currencyMinor(refundable, currency);
  const step = chargeStepMinor(currency, gw);
  return minor % step === 0 ? formatMinor(minor / step, decimals) : refundable;
}

export function RefundPaymentModal({
  payment,
  onClose,
  onDone,
}: {
  payment: PaymentLike;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [info, setInfo] = useState<RefundInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"full" | "other">("full");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("requested_by_customer");
  const [saving, setSaving] = useState(false);
  // Set before the request goes out (state lags a render): a double click sends one request.
  const inFlight = useRef(false);
  const [gateway, setGateway] = useState<"Stripe" | "PayPal">("Stripe");
  // One per refund attempt: the gateway returns the same refund if this request is sent again. An
  // attempt that got no clear answer is picked up again here, even after closing the form.
  const [requestId, setRequestId] = useState(
    () => pendingRefundRequest(payment.sourceId) ?? crypto.randomUUID(),
  );
  const [reload, setReload] = useState(0);
  const path = `/api/payments/${encodeURIComponent(payment.sourceId)}/refund`;

  useEffect(() => {
    let live = true;
    apiGet<{ data: RefundInfo; warning: string | null; gateway?: string }>(path)
      .then((res) => {
        if (!live) return;
        const gw = res.gateway === "PayPal" ? "PayPal" : "Stripe";
        setGateway(gw);
        setInfo(res.data);
        setAmount(stepAmountText(res.data.refundable, res.data.currencyCode, gw));
        // The earlier attempt did refund: say so, and make a new id for the next refund.
        const pending = pendingRefundRequest(payment.sourceId);
        const made = pending ? res.data.refunds.find((r) => r.requestId === pending) : null;
        if (pending && made) {
          forgetRefundRequest(payment.sourceId);
          setRequestId(crypto.randomUUID());
          toast(
            `Your earlier refund of ${money(made.amount, res.data.currencyCode)} went through in ${gw}.`,
            "success",
          );
        }
      })
      .catch((err) => live && setLoadError(err instanceof Error ? err.message : String(err)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, reload]);

  const currency = info?.currencyCode ?? "";
  const refundable = Number(info?.refundable ?? 0);
  const gw = gateway === "PayPal" ? "paypal" : "stripe";
  /** Why this Other Amount can't be refunded: the money rules, then the gateway's steps (#546). */
  const otherAmountProblem = (text: string): string | null => {
    if (!text || !info) return null;
    return (
      moneyAmountProblem(text, currency) ??
      refundAmountProblem(
        currencyMinor(text, currency),
        currencyMinor(info.refundable, currency),
        currency,
        gw,
      )
    );
  };

  /** Why the amount chosen can't be refunded, or null: shown as typed, and Refund stays off (#766). */
  const amountError = (() => {
    if (!info || mode === "full") return null;
    const text = amount.trim();
    if (!text) return "Enter an amount greater than zero";
    const problem = otherAmountProblem(text);
    if (problem) return problem;
    const value = Number(text);
    if (!(value > 0)) return "Enter an amount greater than zero";
    if (value > refundable) return `You can refund up to ${money(refundable, currency)}`;
    return null;
  })();

  const save = async () => {
    if (!info || inFlight.current) return;
    // The same rules as payments (1.005 is refused, not rounded), and only amounts the gateway can
    // refund exactly: KWD in 0.010 steps on Stripe, whole HUF and TWD on PayPal (#546).
    const problem = mode === "full" ? null : otherAmountProblem(amount.trim());
    if (problem) return toast(problem, "error");
    const value = mode === "full" ? refundable : Number(amount) || 0;
    if (!(value > 0)) return toast("Enter an amount greater than zero", "error");
    if (value > refundable)
      return toast(`You can refund up to ${money(refundable, currency)}`, "error");
    inFlight.current = true;
    setSaving(true);
    rememberRefundRequest(payment.sourceId, requestId);
    try {
      const res = await apiSend<{
        refund: { status: string; amount: string } | null;
        replayed?: boolean;
      }>(path, "POST", {
        amount: mode === "full" ? null : storedMoney(amount, currency),
        reason,
        requestId,
      });
      forgetRefundRequest(payment.sourceId);
      const made = res.refund ? Number(res.refund.amount) : value;
      const pending = res.refund && res.refund.status !== "succeeded";
      toast(
        res.replayed
          ? `This refund was already made: ${money(made, currency)} refunded. Nothing more was refunded.`
          : pending
            ? `Refund of ${money(made, currency)} started. The payment updates when ${gateway} completes it.`
            : `Refunded ${money(made, currency)}`,
        "success",
      );
      onDone();
    } catch (err) {
      if (refundOutcomeUnknown(err)) {
        // Keep the id: sending this refund again returns the first one if it was made.
        toast(
          `Freshbos couldn't confirm the refund with ${gateway}. Check the refunds below before trying again: trying again here won't refund twice.`,
          "error",
        );
        setInfo(null);
        setReload((n) => n + 1);
      } else {
        forgetRefundRequest(payment.sourceId);
        setRequestId(crypto.randomUUID());
        toast(err instanceof Error ? err.message : "Couldn't refund the payment", "error");
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Refund Payment"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={save}
            disabled={saving || !info || refundable <= 0 || Boolean(amountError)}
          >
            {saving ? "Refunding…" : "Refund"}
          </button>
        </>
      }
    >
      {loadError ? (
        <p className="muted" style={{ marginTop: 0 }}>
          {loadError}
        </p>
      ) : !info ? (
        <p className="muted" style={{ marginTop: 0 }}>
          Loading…
        </p>
      ) : (
        <>
          <p className="muted" style={{ marginTop: 0 }}>
            {gateway === "PayPal"
              ? "The money goes back to the client's PayPal account. PayPal may keep its fee."
              : "The money goes back to the client's card through Stripe. Stripe's fee isn't returned."}{" "}
            Charged {money(info.charged, currency)}
            {Number(info.refunded) > 0 ? `, refunded ${money(info.refunded, currency)}` : ""}
            {Number(info.pending) > 0 ? `, ${money(info.pending, currency)} pending` : ""}.
          </p>
          {info.refunds.length > 0 ? (
            <ul className="muted" style={{ margin: "0 0 12px", paddingLeft: 18, fontSize: 13 }}>
              {info.refunds.map((r) => (
                <li key={r.id}>
                  {money(r.amount, currency)} on {formatDate(r.date)} ({r.status.replace("_", " ")}
                  {r.source === "stripe"
                    ? ", in Stripe"
                    : r.source === "paypal"
                      ? ", in PayPal"
                      : ""}
                  )
                </li>
              ))}
            </ul>
          ) : null}
          {refundable > 0 ? (
            <>
              <Field label="Refund">
                <div style={{ display: "flex", gap: 16 }}>
                  <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="radio"
                      checked={mode === "full"}
                      onChange={() => setMode("full")}
                    />
                    Full Refund ({money(refundable, currency)})
                  </label>
                  <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="radio"
                      checked={mode === "other"}
                      onChange={() => setMode("other")}
                    />
                    Other Amount
                  </label>
                </div>
              </Field>
              {mode === "other" ? (
                <Field
                  label={`Amount (${currency})`}
                  hint={
                    amount.trim() && amountError ? (
                      <span style={{ color: "var(--red)" }}>{amountError}</span>
                    ) : undefined
                  }
                >
                  <MoneyInput
                    value={amount}
                    onChange={setAmount}
                    currency={currency}
                    maxDecimals={chargeStepDecimals(currency, gw)}
                  />
                </Field>
              ) : null}
              <Field label="Reason">
                <Select value={reason} options={REASONS} onChange={setReason} />
              </Field>
            </>
          ) : (
            <p style={{ margin: 0 }}>This payment has been refunded in full.</p>
          )}
        </>
      )}
    </Modal>
  );
}
