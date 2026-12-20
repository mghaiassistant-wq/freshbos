/**
 * Deposits and partial payments, shared by the server (portal Checkout validation) and the app.
 *
 * A document requests a deposit as a percent of its total or as a flat amount (FreshBooks: "Request a
 * Deposit"). Payments count toward the deposit first: once they cover it the deposit is paid and the rest of
 * the balance is due as usual. All amounts are integer minor units (see money.ts).
 */
import {
  formatMinor,
  moneyDecimals,
  moneyScale,
  parseMinor,
  percentOfMinor,
  roundMinorToCurrency,
} from "./money";

export type DepositStatus = "none" | "due" | "partial" | "paid";

/** Smallest amount a client may choose for a partial payment (Stripe's minimum charge is about 0.50). */
export const MIN_PARTIAL_PAYMENT_MINOR = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A number from a stored deposit field ("25", 25, or a FreshBooks import's { amount, code }). */
function depositNumber(value: unknown): number {
  const n = Number(isRecord(value) ? value.amount : value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The deposit a document requests, in minor units: a percent of `totalMinor`, else the flat amount, never more
 * than the total. Reads the editor's fields (`depositPercent`, `depositAmount`), then a FreshBooks import's,
 * then the invoice columns.
 */
export function requestedDepositMinor(
  rawJson: unknown,
  totalMinor: number,
  columns: {
    depositPercentage?: string | null;
    depositAmount?: string | null;
    /**
     * The document's currency: a deposit in JPY or UGX is whole units, and amounts in a three-decimal
     * currency (KWD) are in thousandths (moneyScale, src/shared/money.ts).
     */
    currencyCode?: string | null;
  } = {},
): { percent: number; amountMinor: number } {
  const raw = isRecord(rawJson) ? rawJson : {};
  const percent = Math.min(
    100,
    depositNumber(
      raw.depositPercent ??
        raw.deposit_percentage ??
        raw.deposit_percent ??
        columns.depositPercentage,
    ),
  );
  const flat = depositNumber(raw.depositAmount ?? raw.deposit_amount ?? columns.depositAmount);
  const amountMinor = roundMinorToCurrency(
    percent > 0
      ? percentOfMinor(totalMinor, percent)
      : parseMinor(flat, moneyScale(columns.currencyCode)),
    columns.currencyCode,
  );
  return { percent, amountMinor: Math.max(0, Math.min(amountMinor, Math.max(0, totalMinor))) };
}

/** How much of the deposit is still due, and its status, given what has been paid on the document. */
export function depositProgress(
  depositMinor: number,
  paidMinor: number,
): { dueMinor: number; status: DepositStatus } {
  if (depositMinor <= 0) return { dueMinor: 0, status: "none" };
  const dueMinor = Math.max(0, depositMinor - Math.max(0, paidMinor));
  const status = dueMinor === 0 ? "paid" : dueMinor < depositMinor ? "partial" : "due";
  return { dueMinor, status };
}

export const DEPOSIT_STATUS_LABELS: Record<Exclude<DepositStatus, "none">, string> = {
  due: "Deposit Due",
  partial: "Deposit Partially Paid",
  paid: "Deposit Paid",
};

/**
 * Whether a client may pay part of an invoice: the invoice's own setting when it has one (the editor's
 * `allowPartialPayments`, or a FreshBooks import's `allow_partial_payments`), else the business default from
 * Settings → Payment Options.
 */
export function partialPaymentsAllowed(
  invoiceRaw: unknown,
  businessDefault: unknown,
  importedOverride?: unknown,
): boolean {
  const raw = isRecord(invoiceRaw) ? invoiceRaw : {};
  const own = raw.allowPartialPayments ?? raw.allow_partial_payments ?? importedOverride;
  if (typeof own === "boolean") return own;
  return businessDefault === true;
}

/** The amounts a client may pay on an invoice through the portal. */
export type PaymentChoices = {
  outstandingMinor: number;
  depositMinor: number;
  depositDueMinor: number;
  depositStatus: DepositStatus;
  allowPartial: boolean;
  /**
   * Smallest partial amount (the whole balance when it is smaller). While a deposit is still due it's
   * that deposit: FreshBooks asks for the full deposit before any other partial payment.
   */
  minimumMinor: number;
  /**
   * A payment schedule's next installment: what is still owed on it, its number (1-based), how many
   * there are and its due date. Null without a schedule (see payment-schedule.ts).
   */
  installment: {
    dueMinor: number;
    position: number;
    count: number;
    dueDate: string;
  } | null;
  /**
   * A payment schedule's installments still owed on, in order, from the next one: the client may tick
   * several and pay them at once (FreshBooks), which is the next one plus those after it, in order.
   */
  openInstallments: Array<{ position: number; dueDate: string; dueMinor: number }>;
  /** The invoice's currency: amounts are at its scale (thousandths for KWD, moneyScale). */
  currency?: string | null;
};

export function paymentChoices(input: {
  outstandingMinor: number;
  paidMinor: number;
  depositMinor: number;
  allowPartial: boolean;
  installment?: PaymentChoices["installment"];
  openInstallments?: PaymentChoices["openInstallments"];
  currency?: string | null;
}): PaymentChoices {
  const outstandingMinor = Math.max(0, input.outstandingMinor);
  const { dueMinor, status } = depositProgress(input.depositMinor, input.paidMinor);
  const depositDueMinor = Math.min(dueMinor, outstandingMinor);
  return {
    outstandingMinor,
    depositMinor: input.depositMinor,
    depositDueMinor,
    depositStatus: status,
    allowPartial: input.allowPartial,
    minimumMinor: Math.min(
      Math.max(MIN_PARTIAL_PAYMENT_MINOR * 10 ** (moneyScale(input.currency) - 2), depositDueMinor),
      outstandingMinor,
    ),
    currency: input.currency,
    openInstallments: (input.openInstallments ?? []).filter((i) => i.dueMinor > 0),
    installment:
      input.installment && input.installment.dueMinor > 0
        ? {
            ...input.installment,
            dueMinor: Math.min(input.installment.dueMinor, outstandingMinor),
          }
        : null,
  };
}

/**
 * What paying the next installment and each one after it comes to: [next, next + following, …], never
 * more than the balance. Paying several installments at once is one of these.
 */
export function installmentSumsMinor(
  choices: Pick<PaymentChoices, "openInstallments" | "outstandingMinor">,
): number[] {
  const sums: number[] = [];
  let sum = 0;
  for (const i of choices.openInstallments) {
    sum += i.dueMinor;
    sums.push(Math.min(sum, choices.outstandingMinor));
  }
  return sums;
}

/**
 * Checks an amount the client chose: the whole balance, the deposit still due, a payment schedule's next
 * installment (or it and the ones after it, in order), or (with partial payments on) anything from the minimum up to the balance. Returns an error
 * message, or null when it may be charged.
 */
export function chosenAmountError(choices: PaymentChoices, amountMinor: number): string | null {
  const { outstandingMinor, depositDueMinor, allowPartial, minimumMinor, installment } = choices;
  if (amountMinor === outstandingMinor && amountMinor > 0) return null;
  if (depositDueMinor > 0 && amountMinor === depositDueMinor) return null;
  if (installment && installment.dueMinor > 0 && amountMinor === installment.dueMinor) return null;
  if (amountMinor > 0 && installmentSumsMinor(choices).includes(amountMinor)) return null;
  if (
    allowPartial &&
    amountMinor >= minimumMinor &&
    amountMinor > 0 &&
    amountMinor <= outstandingMinor
  )
    return null;
  if (!allowPartial)
    return installment
      ? "This invoice can only be paid in full, or by its next installment and any that follow it in order."
      : "This invoice can only be paid in full or by its deposit.";
  const scale = moneyScale(choices.currency);
  // In the currency's own decimals: ¥50, not 50.00 (#828).
  const decimals = moneyDecimals(choices.currency);
  const show = (minor: number) => Number(formatMinor(minor, scale)).toFixed(decimals);
  return `Choose an amount between ${show(minimumMinor)} and ${show(outstandingMinor)}.`;
}
