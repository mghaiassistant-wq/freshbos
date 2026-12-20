import { useEffect, useRef, useState } from "react";
import { formatDate, formatDateTime } from "../lib/format";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, Landmark, RotateCw, Send } from "lucide-react";
import { useToast } from "../components/toast";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useCanRequest } from "../lib/can";

type SavedCardResponse = {
  data: {
    kind?: "card" | "bank";
    label?: string;
    brand: string;
    last4: string;
    expMonth: number | null;
    expYear: number | null;
    savedAt: string;
  } | null;
  autoBill: { enabled: boolean; stripeReady: boolean };
  cardRequest?: { requestedAt: string | null; hasEmail: boolean; verifying: boolean };
};

function cardName(brand: string, last4: string): string {
  const b = brand && brand !== "card" ? brand.charAt(0).toUpperCase() + brand.slice(1) : "Card";
  return last4 ? `${b} ending ${last4}` : b;
}

function shortDate(iso: string): string {
  return formatDate(iso);
}

/**
 * The client's card or bank account on file for AutoPay and Charge Card (brand, last 4, expiry),
 * with Remove, and Request card details: emails the client a link to add one in their client
 * account without paying anything (FreshBooks Advanced Payments). Shown on the client's page
 * whenever Stripe is set up, and on a recurring template with AutoPay (`forAutoPay`).
 */
export function SavedCardBar({
  clientSourceId,
  forAutoPay = false,
}: {
  clientSourceId: string;
  /** On a recurring template with AutoPay on: shown even before the template is saved. */
  forAutoPay?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [removing, setRemoving] = useState(false);
  const [requesting, setRequesting] = useState(false);
  // Set the moment a click starts: a second click in the same tick, before React re-renders the
  // disabled button, would otherwise send a second request (and a second email).
  const busy = useRef(false);
  const path = `/api/clients/${encodeURIComponent(clientSourceId)}/saved-card`;
  const requestPath = `/api/clients/${encodeURIComponent(clientSourceId)}/card-request`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["saved-card", clientSourceId],
    queryFn: () => apiGet<SavedCardResponse>(path),
  });
  if (!canRead || !q.data) return null;
  const { data: card, autoBill, cardRequest } = q.data;
  const autoPayOn = autoBill.enabled || forAutoPay;
  if (!card && !autoPayOn && !autoBill.stripeReady) return null;

  const canRequestCard =
    autoBill.stripeReady && Boolean(cardRequest?.hasEmail) && can("POST", requestPath);
  const requestCard = async () => {
    if (busy.current) return;
    busy.current = true;
    setRequesting(true);
    try {
      const res = await apiSend<{ email: string; alreadySent?: boolean }>(requestPath, "POST", {});
      await qc.invalidateQueries({ queryKey: ["saved-card", clientSourceId] });
      toast(
        res.alreadySent
          ? `Card details were just requested from ${res.email}. Wait a minute to send another email.`
          : `Card details requested from ${res.email}`,
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't send the request"), "error");
    } finally {
      busy.current = false;
      setRequesting(false);
    }
  };
  const requestButton = canRequestCard ? (
    <button type="button" className="btn sm" onClick={requestCard} disabled={requesting}>
      <Send size={14} aria-hidden /> {requesting ? "Sending…" : "Request card details"}
    </button>
  ) : null;
  const requested = cardRequest?.requestedAt
    ? ` Card details were requested on ${shortDate(cardRequest.requestedAt)}.`
    : "";
  const verifying = cardRequest?.verifying
    ? " A bank account the client added is waiting for their bank to verify it."
    : "";

  if (!card) {
    return (
      <div className="saved-card-bar" role="status">
        <span>
          <CreditCard size={15} aria-hidden />{" "}
          {autoPayOn
            ? "Automatic billing is on, but no card or bank account is saved yet. "
            : "No card or bank account on file. "}
          {autoBill.stripeReady
            ? canRequestCard
              ? "Request the client's card details, or it's saved the next time they pay one of their invoices online."
              : "The client's card or bank account is saved the next time they pay one of their invoices online, or when they add one in their client account."
            : "Set up Stripe in Settings → Payments so clients can pay online and save a card or bank account."}
          {requested}
          {verifying}
        </span>
        {requestButton}
      </div>
    );
  }

  const bank = card.kind === "bank";
  const name = card.label || cardName(card.brand, card.last4);
  const expires =
    card.expMonth && card.expYear
      ? `expires ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`
      : "";
  const remove = async () => {
    if (
      !window.confirm(
        `Remove the ${name}? Recurring invoices will go out with a pay link until the client pays online again.`,
      )
    )
      return;
    if (busy.current) return;
    busy.current = true;
    setRemoving(true);
    try {
      await apiSend(path, "DELETE");
      await qc.invalidateQueries({ queryKey: ["saved-card", clientSourceId] });
      toast(bank ? "Saved bank account removed" : "Saved card removed", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't remove the card"), "error");
    } finally {
      busy.current = false;
      setRemoving(false);
    }
  };

  return (
    <div className="saved-card-bar" role="status">
      <span>
        {bank ? <Landmark size={15} aria-hidden /> : <CreditCard size={15} aria-hidden />}{" "}
        {bank ? "Saved bank account" : "Saved card"}: <strong>{name}</strong>
        {expires ? ` (${expires})` : ""}
        {autoPayOn
          ? bank
            ? ". Recurring invoices set to auto-bill are debited from it (bank debits take a few business days to clear)."
            : ". Recurring invoices set to auto-bill are charged to it."
          : ". No recurring template charges it right now."}
        {verifying}
      </span>
      {canRequestCard ? (
        <button type="button" className="btn sm" onClick={requestCard} disabled={requesting}>
          <Send size={14} aria-hidden /> {requesting ? "Sending…" : "Ask for new card details"}
        </button>
      ) : null}
      {can("DELETE", path) ? (
        <button type="button" className="btn sm" onClick={remove} disabled={removing}>
          {removing ? "Removing…" : bank ? "Remove bank account" : "Remove card"}
        </button>
      ) : null}
    </div>
  );
}

type AutoPayResponse = {
  data: {
    status: "pending" | "paid" | "failed" | "retrying";
    method: "card" | "bank";
    paymentMethod: string | null;
    message: string | null;
    attempt: number;
    retryAt: string | null;
    canRetry: boolean;
    /** The client's saved card now: what Retry payment charges. */
    savedMethod?: string | null;
  } | null;
};

/**
 * The reason a charge failed, ready to be followed by ". ": Stripe's and our own messages often end
 * in a full stop already ("…pay with the invoice's link.").
 */
export function failureReason(message: string | null | undefined): string {
  const text = (message ?? "").trim().replace(/[.\s]+$/, "");
  return text || "the payment didn't go through";
}

/**
 * The banner for a declined AutoPay. A reason that already says to use the invoice's link (as older
 * failures recorded) doesn't get it said twice.
 */
export function autoPayDeclinedText(message: string | null | undefined): string {
  const reason = failureReason(message);
  const tail = /invoice's link/i.test(reason) ? "" : "; the client can pay with the invoice's link";
  return `AutoPay declined: ${reason}. It won't be retried automatically${tail}.`;
}

/**
 * An invoice's automatic payment, as FreshBooks shows it: charging (a bank debit takes days),
 * Retry (failed, tried again within 24 hours) or Declined, with Retry payment for owners and admins.
 * Hidden when the invoice was never auto-billed or is paid.
 */
export function AutoPayBar({ invoiceSourceId }: { invoiceSourceId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [retrying, setRetrying] = useState(false);
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/autopay`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["autopay", invoiceSourceId],
    queryFn: () => apiGet<AutoPayResponse>(path),
    // While a charge is going through, look again until Stripe's answer is recorded.
    refetchInterval: (query) => (query.state.data?.data?.status === "pending" ? 4000 : false),
  });
  const state = q.data?.data;
  // The charge settled (paid, failed, retrying): the invoice's balance and status changed too.
  const lastStatus = useRef(state?.status);
  useEffect(() => {
    const prev = lastStatus.current;
    lastStatus.current = state?.status;
    if (prev === "pending" && state?.status !== "pending") {
      void qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      void qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      void qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      void qc.invalidateQueries({ queryKey: ["resources", "clients"] });
    }
  }, [state?.status, qc, invoiceSourceId]);
  if (!canRead || !state || state.status === "paid") return null;
  const what =
    state.paymentMethod || (state.method === "bank" ? "The saved bank account" : "The saved card");
  // In the business's date format, with the time of day (#761).
  const when = state.retryAt ? formatDateTime(state.retryAt) : null;
  let text: string;
  if (state.status === "pending") {
    text =
      state.method === "bank"
        ? `AutoPay: ${what} is being debited. Bank payments take a few business days to clear; the payment is recorded when it does.`
        : `AutoPay: ${what} is being charged. The payment is recorded when Stripe confirms it.`;
  } else if (state.status === "retrying") {
    text = `AutoPay failed: ${failureReason(state.message)}. ${what} will be tried again${when ? ` on ${when}` : " within 24 hours"}. The client was emailed.`;
  } else {
    text = autoPayDeclinedText(state.message);
  }
  const retry = async () => {
    const charged =
      state.savedMethod || (state.method === "bank" ? "the saved bank account" : "the saved card");
    const again = state.savedMethod && state.savedMethod === state.paymentMethod ? " again" : "";
    if (!window.confirm(`Charge ${charged}${again} now for what's due on this invoice?`)) return;
    setRetrying(true);
    try {
      await apiSend(path, "POST", {});
      toast("Payment retried", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't retry the payment"), "error");
    } finally {
      setRetrying(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["autopay", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] }),
        qc.invalidateQueries({ queryKey: ["resources", "payments"] }),
        qc.invalidateQueries({ queryKey: ["resources", "clients"] }),
      ]);
    }
  };
  return (
    <div className="saved-card-bar" role="status" style={{ marginBottom: 14 }}>
      <span>
        {state.method === "bank" ? (
          <Landmark size={15} aria-hidden />
        ) : (
          <CreditCard size={15} aria-hidden />
        )}{" "}
        {text}
      </span>
      {state.canRetry && can("POST", path) ? (
        <button type="button" className="btn sm" onClick={retry} disabled={retrying}>
          <RotateCw size={14} aria-hidden /> {retrying ? "Retrying…" : "Retry payment"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * A PayPal payment whose capture answer was lost holds the invoice until PayPal says what happened
 * (#659). Freshbos asks PayPal again itself; if PayPal was removed from Settings it can't, so owners
 * and admins can release the hold after checking the order in PayPal.
 */
export function PayPalHoldBar({ invoiceSourceId }: { invoiceSourceId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [releasing, setReleasing] = useState(false);
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge/paypal-hold`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["paypal-hold", invoiceSourceId],
    queryFn: () =>
      apiGet<{ data: { held: boolean; orderId: string | null; paypalConfigured: boolean } }>(path),
  });
  const state = q.data?.data;
  if (!canRead || !state?.held) return null;
  const release = async () => {
    if (
      !state.paypalConfigured &&
      !window.confirm(
        `Check PayPal first: open order ${state.orderId} in your PayPal account. If it was captured, the client paid: record that payment on this invoice yourself. Release the hold, so the invoice can be paid or charged again?`,
      )
    )
      return;
    setReleasing(true);
    try {
      const res = await apiSend<{ released: boolean; outcome: string }>(path, "POST", {});
      // With PayPal set up, PayPal is asked about the order rather than the hold being let go.
      toast(
        res.outcome === "released"
          ? "PayPal hold released"
          : res.outcome === "recorded"
            ? "PayPal took the payment: it's recorded on the invoice"
            : res.released
              ? "PayPal didn't take the payment: the invoice can be paid again"
              : "PayPal hasn't confirmed it yet. Try again in a few minutes.",
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't release the hold"), "error");
    } finally {
      setReleasing(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["paypal-hold", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resources", "payments"] }),
      ]);
    }
  };
  return (
    <div className="saved-card-bar" role="status" style={{ marginBottom: 14 }}>
      <span>
        {state.paypalConfigured
          ? "A PayPal payment for this invoice is being confirmed with PayPal. It can't be paid or charged another way until then."
          : "A PayPal payment for this invoice couldn't be confirmed, and PayPal is no longer set up in Settings → Payments, so Freshbos can't ask PayPal about it."}
      </span>
      {can("POST", path) ? (
        <button type="button" className="btn sm" onClick={release} disabled={releasing}>
          {releasing ? "Checking…" : state.paypalConfigured ? "Check with PayPal" : "Release hold"}
        </button>
      ) : null}
    </div>
  );
}
