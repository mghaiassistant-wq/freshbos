/**
 * Charge card (the virtual terminal, FreshBooks Advanced Payments): an owner or admin enters the
 * client's card in Stripe's Payment Element and charges it on the invoice, optionally saving it for
 * AutoPay. The card is typed into Stripe's own field (an iframe from js.stripe.com) and goes to
 * Stripe directly; Freshbos only makes the PaymentIntent and records the payment. When the client has
 * a card or bank account on file (AutoPay), it's the default choice and is charged off-session, like
 * FreshBooks' Charge Card with a saved card.
 */
import { currencyMinor, formatCurrencyMinor, moneyAmountProblem } from "../../shared/money";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard } from "lucide-react";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { money } from "../lib/format";
import {
  cardAmountProblem,
  stripeCardCharge,
  stripeMinimumChargeMinor,
  toStripeAmount,
} from "../../shared/gateway-amounts";
import { Field, Modal } from "./form-bits";
import { MoneyInput } from "./inputs";
import { useToast } from "./toast";

type ChargeInfo = {
  available: boolean;
  reason: string | null;
  publishableKey: string | null;
  outstanding: string;
  currencyCode: string;
  canSaveCard: boolean;
  canEnterCard?: boolean;
  enterCardReason?: string | null;
  savedMethod?: {
    kind: "card" | "bank";
    brand: string;
    last4: string;
    expMonth: number | null;
    expYear: number | null;
    label: string;
    expired: boolean;
  } | null;
  pendingCharge?: { card: string; method: "card" | "bank" } | null;
  lastFailure?: { card: string; amount: string; message: string | null; at: string } | null;
};

type SavedChargeResponse = {
  data: {
    status: "succeeded" | "processing" | "requires_authentication" | "declined";
    message?: string;
    card: string;
    amount: string;
  };
};

/** "Visa ending 4242 · expires 12/2030": what the saved-method choice says. */
export function savedMethodText(m: NonNullable<ChargeInfo["savedMethod"]>): string {
  if (m.kind === "bank" || !m.expMonth || !m.expYear) return m.label;
  const exp = `${String(m.expMonth).padStart(2, "0")}/${m.expYear}`;
  return `${m.label} · ${m.expired ? "expired" : "expires"} ${exp}`;
}

/** The choice the modal opens with: the client's saved method when it can be charged. */
export function defaultChargeChoice(info: ChargeInfo | undefined): "saved" | "new" {
  const m = info?.savedMethod;
  return m && !m.expired && !info?.pendingCharge ? "saved" : "new";
}

/* Just the parts of Stripe.js used here. */
type StripeElement = {
  mount: (el: HTMLElement) => void;
  destroy: () => void;
  on: (event: string, handler: (e: { error?: { message?: string } }) => void) => void;
};
type StripeElements = {
  create: (type: "payment", options?: Record<string, unknown>) => StripeElement;
  update: (options: Record<string, unknown>) => void;
  submit: () => Promise<{ error?: { message?: string } }>;
};
type StripeJs = {
  elements: (options: Record<string, unknown>) => StripeElements;
  confirmPayment: (options: Record<string, unknown>) => Promise<{
    error?: { message?: string };
    paymentIntent?: { id: string; status: string };
  }>;
};
declare global {
  interface Window {
    Stripe?: (key: string) => StripeJs;
  }
}

let stripeScript: Promise<void> | null = null;
/** Loads Stripe.js from Stripe (it must be, for the card field to be Stripe's). */
function loadStripeJs(): Promise<void> {
  if (window.Stripe) return Promise.resolve();
  stripeScript ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://js.stripe.com/v3/";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      stripeScript = null;
      reject(new Error("Stripe couldn't be loaded. Check your connection and try again."));
    };
    document.head.appendChild(script);
  });
  return stripeScript;
}

/** "Charge card" for the invoice's More Actions: shown to owners and admins. */
/** Shown when the card's PaymentIntent was canceled because the invoice was paid another way. */
export const PAID_ANOTHER_WAY =
  "This invoice was just paid another way (the client paid it online, or AutoPay charged it), so nothing was charged.";

/** Shown when it was canceled because another payment was started, and the invoice still owes. */
export const ANOTHER_PAYMENT_STARTED =
  "This charge was canceled because another payment for this invoice was started (the client opened their payment page, or another Charge Card form). Nothing was charged and the invoice is still unpaid. Click Charge to try again.";

/**
 * Why a typed card wasn't charged, from the PaymentIntent's status and the invoice's balance that
 * Freshbos read back: canceled means something else took over the invoice (#558, #632), which Stripe
 * reports as a raw "unexpected state" error. Paid only when nothing is left to pay (#659): the
 * client may have opened Checkout without paying.
 */
export function typedChargeFailure(
  intentStatus: string | null,
  stripeMessage: string,
  outstanding?: string | null,
): string {
  if (intentStatus !== "canceled") return stripeMessage;
  const due = Number(outstanding);
  return outstanding != null && Number.isFinite(due) && due <= 0
    ? PAID_ANOTHER_WAY
    : ANOTHER_PAYMENT_STARTED;
}

/**
 * What's wrong with an amount typed into Charge Card, or null: nothing or less than zero, decimals
 * the currency doesn't have, more than is due, or below Stripe's smallest charge (#764, #766).
 * Blank charges the whole balance.
 */
export function chargeAmountError(
  amount: string,
  outstanding: string,
  currency: string,
): string | null {
  const typed = amount.trim();
  if (!typed) return null;
  const problem = moneyAmountProblem(typed, currency);
  if (problem) return `${problem}.`;
  const minor = currencyMinor(typed, currency);
  if (!(minor > 0)) return "Enter an amount greater than zero.";
  const dueMinor = currencyMinor(outstanding, currency);
  if (minor > dueMinor) return `Enter an amount up to ${money(Number(outstanding), currency)}.`;
  const minimum = stripeMinimumChargeMinor(currency);
  if (minor < minimum)
    return `Stripe can't charge less than ${money(Number(formatCurrencyMinor(minimum, currency)), currency)}. Record the payment instead.`;
  return null;
}

/** What Check with Stripe found for a pending saved-method charge (#659). */
export function pendingCheckMessage(outcome: string): string {
  switch (outcome) {
    case "recorded":
      return "It went through: the payment is recorded.";
    case "processing":
      return "Stripe is still processing it (a bank debit clears in a few business days).";
    case "cleared":
      return "Nothing was charged. The invoice can be paid or charged again.";
    case "waiting":
      return "Stripe doesn't show it yet. Try again in a few minutes.";
    default:
      return "Nothing is pending for this invoice.";
  }
}

/** Shown when it isn't known whether a typed card was charged (Freshbos couldn't read it back). */
export const TYPED_CHARGE_UNKNOWN =
  "It's not known yet whether the card was charged. Check the invoice's payments before charging again; charging again with this form won't charge the card twice.";

/**
 * What became of a typed card after Stripe.js reported an error, from the PaymentIntent's status
 * Freshbos read back: it may have gone through all the same (#659), and then the modal closes as
 * charged instead of showing the error.
 */
export function typedChargeOutcome(
  intentStatus: string | null,
): "charged" | "processing" | "not_charged" | "unknown" {
  if (intentStatus === "succeeded") return "charged";
  if (intentStatus === "processing" || intentStatus === "requires_capture") return "processing";
  if (!intentStatus) return "unknown";
  return "not_charged";
}

/**
 * What a charge changes, refetched before the modal closes: the open invoice itself (its Amount
 * Due, Amount Paid and status banner, so it doesn't look like the charge failed and get charged
 * again), the lists, the client's saved card and AutoPay state.
 */
export function queriesChangedByCharge(invoiceSourceId: string): ReadonlyArray<readonly unknown[]> {
  return [
    ["resource", "invoices", invoiceSourceId],
    ["resources", "invoices"],
    ["resources", "payments"],
    ["resources", "auditLogs"],
    ["resources", "clients"],
    ["saved-card"],
    ["autopay", invoiceSourceId],
  ];
}

export function useCanChargeCard(invoiceSourceId: string): boolean {
  const can = useCanRequest();
  return can("POST", `/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge`);
}

/**
 * The "Charge Card" item for More Actions. When cards can't be charged here yet (Stripe off, or no
 * publishable key), it's shown disabled with the reason instead of opening a dialog that can't charge.
 */
export function ChargeCardMenuItem({
  invoiceSourceId,
  onOpen,
}: {
  invoiceSourceId: string;
  onOpen: () => void;
}) {
  const q = useQuery({
    queryKey: ["charge-card", invoiceSourceId],
    queryFn: () =>
      apiGet<{ data: ChargeInfo }>(`/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge`),
  });
  const info = q.data?.data;
  if (!info) return null;
  if (info.available)
    return (
      <button onClick={onOpen}>
        <CreditCard size={15} /> Charge Card
      </button>
    );
  return (
    <button disabled title={info.reason ?? undefined} aria-disabled="true">
      <CreditCard size={15} />
      <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-start" }}>
        Charge Card
        {info.reason ? (
          <small style={{ fontWeight: 400, color: "var(--muted)", whiteSpace: "normal" }}>
            {info.reason}
          </small>
        ) : null}
      </span>
    </button>
  );
}

export function ChargeCardModal({
  invoiceSourceId,
  onClose,
  onSendInvoice,
}: {
  invoiceSourceId: string;
  onClose: () => void;
  /** Opens the invoice's email to the client (with its pay link), for a bank that wants them to confirm. */
  onSendInvoice?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge`;
  const q = useQuery({
    queryKey: ["charge-card", invoiceSourceId],
    queryFn: () => apiGet<{ data: ChargeInfo }>(path),
    // Each opening starts from the invoice's current state (saved card, a failure that cleared),
    // not what the modal showed last time.
    refetchOnMount: "always",
  });
  const info = q.data?.data;
  const [amount, setAmount] = useState("");
  // Why the amount field refuses what was typed or pasted: Charge stays off until it's fixed (#701).
  const [amountRefused, setAmountRefused] = useState<string | null>(null);
  const [saveCard, setSaveCard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Set the moment Charge is clicked: a second click in the same tick, before React re-renders the
  // disabled button, would otherwise send another charge request.
  const charging = useRef(false);
  const [ready, setReady] = useState(false);
  const [picked, setPicked] = useState<"saved" | "new" | null>(null);
  const [needsClient, setNeedsClient] = useState<string | null>(null);
  // One per form: a retried request gets the same PaymentIntent back from Stripe. A new one after a
  // decline, so trying again asks Stripe again instead of getting the cached answer.
  const newRequestId = () => crypto.randomUUID().replaceAll("-", "");
  const [requestId, setRequestId] = useState(newRequestId);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const stripeRef = useRef<{ stripe: StripeJs; elements: StripeElements } | null>(null);

  const currency = info?.currencyCode ?? "USD";
  const choice = picked ?? defaultChargeChoice(info);
  const saved = info?.savedMethod ?? null;
  const canEnterCard = info?.canEnterCard ?? Boolean(info?.publishableKey);
  const enteringCard = choice === "new" && canEnterCard;
  const value = amount.trim() ? Number(amount) : Number(info?.outstanding ?? 0);
  // What Stripe charges: the amount rounded up to a step it charges exactly (KWD 24.696 → 24.700,
  // #523), as the server does. The extra fils are recorded as Card Rounding income.
  const charged =
    value > 0
      ? Number(
          formatCurrencyMinor(
            stripeCardCharge(currencyMinor(value, currency), 0, currency).chargeMinor,
            currency,
          ),
        )
      : 0;
  // What's wrong with the amount typed, shown as it's typed and keeping Charge off (#766, #764).
  const amountError = info ? chargeAmountError(amount, info.outstanding, currency) : null;
  /** An amount Stripe can't charge exactly (a partial KWD 10.005, a ¥8,765.50 balance), or null. */
  const stepProblem = () => {
    if (!info) return null;
    const outstandingMinor = currencyMinor(info.outstanding, currency);
    const amountMinor = amount.trim() ? currencyMinor(amount.trim(), currency) : outstandingMinor;
    return (
      cardAmountProblem(amountMinor, outstandingMinor, currency, "stripe", "staff")?.message ?? null
    );
  };

  useEffect(() => {
    if (!enteringCard || !info?.available || !info.publishableKey || !mountRef.current) return;
    let element: StripeElement | null = null;
    let live = true;
    loadStripeJs()
      .then(() => {
        if (!live || !window.Stripe || !mountRef.current) return;
        const stripe = window.Stripe(info.publishableKey!);
        const elements = stripe.elements({
          mode: "payment",
          amount: toStripeAmount(
            formatCurrencyMinor(
              stripeCardCharge(
                currencyMinor(info.outstanding, info.currencyCode),
                0,
                info.currencyCode,
              ).chargeMinor,
              info.currencyCode,
            ),
            info.currencyCode,
          ),
          currency: info.currencyCode.toLowerCase(),
          paymentMethodTypes: ["card"],
        });
        element = elements.create("payment", { layout: "tabs" });
        element.on("ready", () => live && setReady(true));
        // A wrong publishable key, or Stripe unreachable: say so instead of an empty box.
        element.on(
          "loaderror",
          (e) =>
            live &&
            setError(
              e.error?.message ||
                "Stripe's card field couldn't load. Check the publishable key in Settings → Payments.",
            ),
        );
        element.mount(mountRef.current);
        stripeRef.current = { stripe, elements };
      })
      .catch((err) => live && setError(errorMessage(err, "Stripe couldn't be loaded")));
    return () => {
      live = false;
      element?.destroy();
      stripeRef.current = null;
      setReady(false);
    };
  }, [enteringCard, info?.available, info?.publishableKey, info?.outstanding, info?.currencyCode]);

  // Stripe's field must know the amount and whether the card is saved before it confirms.
  useEffect(() => {
    if (!ready || !stripeRef.current || !(charged > 0)) return;
    stripeRef.current.elements.update({
      amount: toStripeAmount(charged, currency),
      setupFutureUsage: saveCard ? "off_session" : null,
    });
  }, [ready, charged, currency, saveCard]);

  const refresh = () =>
    Promise.all(
      queriesChangedByCharge(invoiceSourceId).map((queryKey) => qc.invalidateQueries({ queryKey })),
    );

  const chargeSaved = async () => {
    if (!info) return;
    const outstanding = Number(info.outstanding);
    if (!(value > 0) || value > outstanding + 1e-9) {
      setError(`Enter an amount up to ${money(outstanding, currency)}.`);
      return;
    }
    // Whole units in JPY or UGX, as the server checks (src/shared/money.ts moneyAmountProblem).
    const problem = amount.trim() ? moneyAmountProblem(amount.trim(), currency) : null;
    if (problem) {
      setError(`${problem}.`);
      return;
    }
    const step = stepProblem();
    if (step) {
      setError(step);
      return;
    }
    setError(null);
    setNeedsClient(null);
    setBusy(true);
    try {
      const res = await apiSend<SavedChargeResponse>(path, "POST", {
        // The amount on the button, never "whatever is due now": a balance that changed since the
        // dialog opened is refused, not charged instead (#829).
        amount: amount.trim() || info.outstanding,
        useSavedMethod: true,
        requestId,
      });
      const r = res.data;
      if (r.status === "succeeded" || r.status === "processing") {
        await refresh();
        toast(
          r.status === "succeeded"
            ? `Charged ${money(r.amount, currency)} to ${r.card}`
            : `${money(r.amount, currency)} from ${r.card} is processing. Bank debits take a few business days to clear.`,
          "success",
        );
        onClose();
        return;
      }
      setRequestId(newRequestId());
      if (r.status === "requires_authentication") {
        setNeedsClient(r.message ?? "The client's bank wants them to confirm this payment.");
        return;
      }
      setError(`${r.card} was declined: ${r.message ?? "the payment failed"}`);
    } catch (err) {
      setError(errorMessage(err, "The payment method wasn't charged"));
      // What's due may have changed (another tab, the client): the dialog shows it now (#829).
      void q.refetch();
      void q.refetch();
    } finally {
      setBusy(false);
    }
  };

  const charge = async () => {
    if (charging.current) return;
    charging.current = true;
    try {
      await (choice === "saved" ? chargeSaved() : chargeNewCard());
    } finally {
      charging.current = false;
    }
  };

  /** Switching between the saved method and a new card starts over: an old decline no longer applies. */
  const pick = (next: "saved" | "new") => {
    setPicked(next);
    setError(null);
    setNeedsClient(null);
  };

  /**
   * A charge left pending because Stripe's answer was lost (#659): Freshbos asks Stripe now. It is
   * recorded if it went through, keeps waiting while a bank debit clears, or is cleared.
   */
  const [checking, setChecking] = useState(false);
  const checkWithStripe = async () => {
    setChecking(true);
    try {
      const res = await apiSend<{ outcome: string }>(`${path}/pending`, "POST");
      await Promise.all([
        q.refetch(),
        ...queriesChangedByCharge(invoiceSourceId).map((queryKey) =>
          qc.invalidateQueries({ queryKey }),
        ),
      ]);
      toast(pendingCheckMessage(res.outcome), "success");
    } catch (err) {
      setError(errorMessage(err, "Stripe couldn't be reached. Try again."));
    } finally {
      setChecking(false);
    }
  };

  const chargeNewCard = async () => {
    let keepRequest = false;
    const s = stripeRef.current;
    if (!s || !info) return;
    const outstanding = Number(info.outstanding);
    if (!(value > 0) || value > outstanding + 1e-9) {
      setError(`Enter an amount up to ${money(outstanding, currency)}.`);
      return;
    }
    // Whole units in JPY or UGX, as the server checks (src/shared/money.ts moneyAmountProblem).
    const problem = amount.trim() ? moneyAmountProblem(amount.trim(), currency) : null;
    if (problem) {
      setError(`${problem}.`);
      return;
    }
    const step = stepProblem();
    if (step) {
      setError(step);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const submitted = await s.elements.submit();
      if (submitted.error) throw new Error(submitted.error.message || "Check the card details.");
      const res = await apiSend<{ data: { clientSecret: string; paymentIntentId: string } }>(
        path,
        "POST",
        { amount: amount.trim() || info.outstanding, saveCard, requestId },
      );
      // Stripe.js can report an error (or throw) for a charge that went through: the PaymentIntent is
      // read back from Freshbos before any error is shown, so it's never charged again (#659).
      let result: Awaited<ReturnType<typeof s.stripe.confirmPayment>>;
      try {
        result = await s.stripe.confirmPayment({
          elements: s.elements,
          clientSecret: res.data.clientSecret,
          redirect: "if_required",
          confirmParams: { return_url: window.location.href },
        });
      } catch (err) {
        result = { error: { message: errorMessage(err, "The card wasn't charged.") } };
      }
      let status = result.paymentIntent?.status ?? "";
      let recorded = false;
      if (result.error) {
        const read = await apiSend<{ status?: string; outstanding?: string }>(
          `${path}/confirm`,
          "POST",
          { paymentIntentId: res.data.paymentIntentId },
        ).catch(() => null);
        const outcome = typedChargeOutcome(read?.status ?? null);
        if (outcome === "unknown") {
          // Not known whether it went through: the same request goes on, so a second click gets
          // this charge back, never a new one.
          keepRequest = true;
          throw new Error(TYPED_CHARGE_UNKNOWN);
        }
        if (outcome === "not_charged") {
          const why = typedChargeFailure(
            read?.status ?? null,
            result.error.message || "The card wasn't charged.",
            read?.outstanding ?? null,
          );
          if (why !== result.error.message)
            await Promise.all(
              queriesChangedByCharge(invoiceSourceId).map((queryKey) =>
                qc.invalidateQueries({ queryKey }),
              ),
            );
          throw new Error(why);
        }
        // It went through: closed as charged, whatever Stripe.js said.
        status = read!.status!;
        recorded = true;
      }
      if (status === "succeeded" || status === "processing") {
        if (!recorded)
          await apiSend(`${path}/confirm`, "POST", {
            paymentIntentId: result.paymentIntent?.id ?? res.data.paymentIntentId,
          }).catch(() => undefined); // the webhook records it anyway
        await Promise.all(
          queriesChangedByCharge(invoiceSourceId).map((queryKey) =>
            qc.invalidateQueries({ queryKey }),
          ),
        );
        toast(
          status === "succeeded"
            ? `Charged ${money(charged, currency)}`
            : `Charge of ${money(charged, currency)} is processing`,
          "success",
        );
        onClose();
        return;
      }
      throw new Error(`The charge is ${status.replaceAll("_", " ")}.`);
    } catch (err) {
      setError(errorMessage(err, "The card wasn't charged"));
      void q.refetch();
      // The next click is a new charge: Stripe would hand a canceled PaymentIntent back for this
      // request's idempotency key (#659). The server cancels this one when it makes the next. Not
      // when it's unknown whether this one went through: the same request gets it back instead.
      if (!keepRequest) setRequestId(newRequestId());
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Charge Card"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={charge}
            disabled={
              busy ||
              Boolean(amountRefused) ||
              Boolean(amountError) ||
              !info?.available ||
              (choice === "saved" ? !saved || saved.expired || !!info.pendingCharge : !ready)
            }
          >
            <CreditCard size={14} aria-hidden />{" "}
            {/* A refused amount isn't rounded into the label (5.555 isn't "Charge $5.56"). */}
            {busy ? "Charging…" : amountError ? "Charge" : `Charge ${money(charged, currency)}`}
          </button>
        </>
      }
    >
      {q.isLoading ? (
        <p className="muted" style={{ marginTop: 0 }}>
          Loading…
        </p>
      ) : !info?.available ? (
        <p className="muted" style={{ marginTop: 0 }}>
          {info?.reason ?? (q.error ? errorMessage(q.error, "Unavailable") : "Unavailable")}
        </p>
      ) : (
        <>
          {info.pendingCharge ? (
            <div role="status" className="muted" style={{ marginTop: 0, marginBottom: 10 }}>
              {info.pendingCharge.card} is being charged for this invoice. Wait for it to clear
              before charging again.{" "}
              <button
                type="button"
                className="btn sm"
                disabled={checking}
                onClick={() => void checkWithStripe()}
              >
                {checking ? "Checking…" : "Check with Stripe"}
              </button>
            </div>
          ) : null}
          {info.lastFailure ? (
            <div role="status" style={{ color: "var(--danger-text)", marginBottom: 10 }}>
              The {money(Number(info.lastFailure.amount), currency)} debit from{" "}
              {info.lastFailure.card} failed
              {info.lastFailure.message ? `: ${info.lastFailure.message}` : "."}
            </div>
          ) : null}
          <Field label={`Amount (${money(Number(info.outstanding), currency)} due)`}>
            <MoneyInput
              value={amount}
              onChange={setAmount}
              currency={currency}
              placeholder={info.outstanding}
              keepRefusedPaste
              onRefusedChange={setAmountRefused}
            />
            {amount.trim() && amountError ? (
              <div role="status" style={{ color: "var(--danger-text)", marginTop: 6 }}>
                {amountError}
              </div>
            ) : null}
          </Field>
          {saved ? (
            <div
              role="radiogroup"
              aria-label="Payment method"
              style={{ display: "grid", gap: 6, margin: "10px 0", fontSize: 13.5 }}
            >
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="radio"
                  name="charge-method"
                  checked={choice === "saved"}
                  disabled={saved.expired}
                  onChange={() => pick("saved")}
                />
                <span>
                  Charge the {saved.kind === "bank" ? "bank account" : "card"} on file:{" "}
                  <strong>{savedMethodText(saved)}</strong>
                </span>
              </label>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="radio"
                  name="charge-method"
                  checked={choice === "new"}
                  disabled={!canEnterCard}
                  onChange={() => pick("new")}
                />
                <span>
                  Use a different card
                  {!canEnterCard && info.enterCardReason ? (
                    <small className="muted"> ({info.enterCardReason})</small>
                  ) : null}
                </span>
              </label>
            </div>
          ) : null}
          {enteringCard ? (
            <>
              <p className="muted" style={{ margin: "8px 0 0" }}>
                Enter the card your client gave you. It goes straight to Stripe in Stripe's secure
                field; Freshbos never sees the card number.
              </p>
              <div ref={mountRef} style={{ margin: "12px 0", minHeight: 120 }} />
            </>
          ) : choice === "saved" && saved?.kind === "bank" ? (
            <p className="muted" style={{ margin: "8px 0 0" }}>
              A bank debit takes a few business days to clear. The payment is recorded when it does.
            </p>
          ) : null}
          {needsClient ? (
            <div role="alert" style={{ color: "var(--danger-text)", marginTop: 10 }}>
              {needsClient}
              {onSendInvoice ? (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      onClose();
                      onSendInvoice();
                    }}
                  >
                    Send invoice to client
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {enteringCard && info.canSaveCard ? (
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
              <input
                type="checkbox"
                checked={saveCard}
                onChange={(e) => setSaveCard(e.target.checked)}
              />
              Save this card to the client for AutoPay (it replaces any saved card or bank account)
            </label>
          ) : null}
          {error ? (
            <div role="alert" style={{ color: "var(--danger-text)", marginTop: 10 }}>
              {error}
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}
