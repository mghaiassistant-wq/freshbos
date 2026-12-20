/**
 * Payment schedules: one invoice paid in installments on set dates (FreshBooks "Add a Payment Schedule",
 * https://support.freshbooks.com/hc/en-us/articles/115013879027). Shared by the server (portal Checkout,
 * reminders, late fees, the PDF) and the app (the editor and the invoice page).
 *
 * - 2 to 12 installments, each with a due date and either a percent of the invoice or a fixed amount.
 *   Percents add up to 100; amounts add up to the invoice total. The dates go forward in time.
 * - The schedule covers the invoice total without late fees. A late fee is due with the installment
 *   that was late when it was added (`late_fee_applied.installment` in the invoice's raw JSON), or with
 *   the last installment for a fee that came from elsewhere (an import, typed by hand).
 * - Payments count toward the installments in order: the first is paid off before the second, and so on.
 * - The schedule doesn't change the invoice's status or due date (FreshBooks: "Payment schedules do not
 *   affect the status of the invoice"); reminders go out for each installment instead of the due date.
 * - A schedule and a deposit don't go together: a schedule's first installment is its deposit.
 *
 * Stored on the invoice's raw JSON as `paymentSchedule: { mode, installments: [{ dueDate, value }] }`.
 * All amounts are integer minor units (see money.ts).
 */
import { isRealIsoDay } from "./iso-date";
import {
  formatMinor,
  moneyAmountProblem,
  moneyScale,
  parseMinor,
  percentOfMinor,
  roundMinorToCurrency,
} from "./money";

export const MIN_INSTALLMENTS = 2;
export const MAX_INSTALLMENTS = 12;

export type ScheduleMode = "percent" | "amount";

export type ScheduleInstallment = {
  /** YYYY-MM-DD */
  dueDate: string;
  /** A percent of the invoice ("25") or an amount in its currency ("250.00"), by the schedule's mode. */
  value: string;
};

export type PaymentSchedule = {
  mode: ScheduleMode;
  installments: ScheduleInstallment[];
};

export type InstallmentStatus = "paid" | "partial" | "due" | "overdue";

export type InstallmentProgress = {
  /** 1-based */
  position: number;
  dueDate: string;
  /** What the installment asks for, late fee included. */
  amountMinor: number;
  paidMinor: number;
  /** What is still owed on it. */
  dueMinor: number;
  status: InstallmentStatus;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decimalText(value: unknown): string {
  const raw = isRecord(value) ? value.amount : value;
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return "0";
  return String(Math.round(n * 10_000) / 10_000);
}

/**
 * A schedule from an invoice's raw JSON or a request body (`paymentSchedule` or `payment_schedule`, an
 * object or its JSON). Null when there is none. Lenient: checking is validatePaymentSchedule's job.
 */
export function normalizePaymentSchedule(input: unknown): PaymentSchedule | null {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const list = Array.isArray(value.installments) ? value.installments : [];
  const mode: ScheduleMode = value.mode === "amount" ? "amount" : "percent";
  const installments = list.filter(isRecord).map((i): ScheduleInstallment => ({
    dueDate: String(i.dueDate ?? i.due_date ?? "").slice(0, 10),
    value: decimalText(i.value ?? (mode === "percent" ? i.percent : i.amount)),
  }));
  return installments.length ? { mode, installments } : null;
}

/** The schedule saved on an invoice (its raw JSON), or null. */
export function invoicePaymentSchedule(rawJson: unknown): PaymentSchedule | null {
  const raw = isRecord(rawJson) ? rawJson : {};
  return normalizePaymentSchedule(raw.paymentSchedule ?? raw.payment_schedule);
}

/**
 * What's wrong with a schedule for an invoice of `baseMinor` (its total without late fees), or null
 * when it may be saved. The messages are for the person editing the invoice.
 */
export function validatePaymentSchedule(
  schedule: PaymentSchedule,
  baseMinor: number,
  /** The invoice's currency: amounts are at its scale (thousandths for KWD, moneyScale). */
  currency?: string | null,
  /** Refuse amounts with more decimals than the currency keeps (#717): off for a stored schedule. */
  checkPrecision = true,
): string | null {
  const scale = moneyScale(currency);
  const list = schedule.installments;
  if (list.length < MIN_INSTALLMENTS || list.length > MAX_INSTALLMENTS)
    return `A payment schedule has ${MIN_INSTALLMENTS} to ${MAX_INSTALLMENTS} installments.`;
  for (const [i, inst] of list.entries()) {
    if (!ISO_DATE.test(inst.dueDate) || !isRealIsoDay(inst.dueDate))
      return `Installment ${i + 1} needs a due date.`;
    if (i > 0 && inst.dueDate <= list[i - 1].dueDate)
      return `Installment ${i + 1} must be due after installment ${i}.`;
    if (!(Number(inst.value) > 0)) return `Installment ${i + 1} needs an amount.`;
    // An amount with more decimals than the currency keeps is refused, not rounded (#717).
    if (checkPrecision && schedule.mode !== "percent") {
      const problem = moneyAmountProblem(inst.value, currency);
      if (problem) return `Installment ${i + 1}: ${problem}`;
    }
  }
  if (schedule.mode === "percent") {
    // In ten-thousandths of a percent (what a percent is kept to), so 33.33 + 33.33 + 33.34 and
    // 33.3333 + 33.3333 + 33.3334 both add up exactly.
    const total = list.reduce((sum, i) => sum + Math.round(Number(i.value) * 10_000), 0);
    if (total !== 1_000_000) return "The installments must add up to 100%.";
  } else {
    const total = list.reduce((sum, i) => sum + parseMinor(i.value, scale), 0);
    if (total !== baseMinor)
      return `The installments add up to ${formatMinor(total, scale)}, not the invoice total of ${formatMinor(baseMinor, scale)}.`;
  }
  return null;
}

/**
 * Each installment's share of `baseMinor`, adding up to it exactly. Percents are rounded and the last
 * installment takes what's left. Fixed amounts that no longer add up (the invoice changed through the
 * API without its schedule) are fitted: the last installment takes the difference, never going below 0.
 */
export function installmentAmountsMinor(
  schedule: PaymentSchedule,
  baseMinor: number,
  /** The invoice's currency: in JPY or UGX each installment is whole units (src/shared/money.ts). */
  currency?: string | null,
): number[] {
  const base = Math.max(0, baseMinor);
  const list = schedule.installments;
  if (!list.length) return [];
  const amounts = (
    schedule.mode === "percent"
      ? list.map((i) => percentOfMinor(base, i.value))
      : list.map((i) => Math.max(0, parseMinor(i.value, moneyScale(currency))))
  ).map((m) => roundMinorToCurrency(m, currency));
  // Fit to the base from the end: the last installment absorbs rounding and changes.
  let diff = base - amounts.reduce((a, b) => a + b, 0);
  for (let i = amounts.length - 1; i >= 0 && diff !== 0; i--) {
    const next = Math.max(0, amounts[i] + diff);
    diff -= next - amounts[i];
    amounts[i] = next;
  }
  return amounts;
}

/**
 * The schedule's installments and how far each is paid.
 *
 * @param baseMinor the invoice total without late fees
 * @param lateFeeMinor what the late fee lines add (tax included)
 * @param lateFeeInstallment 1-based installment the late fee is due with (default: the last)
 * @param coveredMinor what has been paid or credited on the invoice (total − outstanding)
 * @param today YYYY-MM-DD, for "overdue"
 */
export function scheduleProgress(input: {
  schedule: PaymentSchedule;
  baseMinor: number;
  lateFeeMinor?: number;
  lateFeeInstallment?: number | null;
  coveredMinor: number;
  today: string;
  currency?: string | null;
}): InstallmentProgress[] {
  const amounts = installmentAmountsMinor(input.schedule, input.baseMinor, input.currency);
  const fee = Math.max(0, input.lateFeeMinor ?? 0);
  if (fee > 0 && amounts.length) {
    const at = Number(input.lateFeeInstallment);
    const index =
      Number.isInteger(at) && at >= 1 && at <= amounts.length ? at - 1 : amounts.length - 1;
    amounts[index] += fee;
  }
  let left = Math.max(0, input.coveredMinor);
  return input.schedule.installments.map((inst, i) => {
    const amountMinor = amounts[i] ?? 0;
    const paidMinor = Math.min(left, amountMinor);
    left -= paidMinor;
    const dueMinor = amountMinor - paidMinor;
    const status: InstallmentStatus =
      dueMinor <= 0
        ? "paid"
        : inst.dueDate < input.today
          ? "overdue"
          : paidMinor > 0
            ? "partial"
            : "due";
    return { position: i + 1, dueDate: inst.dueDate, amountMinor, paidMinor, dueMinor, status };
  });
}

/** The first installment with something still owed on it, or null when all are paid. */
export function nextInstallment(progress: InstallmentProgress[]): InstallmentProgress | null {
  return progress.find((p) => p.dueMinor > 0) ?? null;
}

/** A schedule as the editor sends it, with amounts as strings rounded to cents or 4-decimal percents. */
export function schedulePayload(
  schedule: PaymentSchedule,
  /** The invoice's currency: a KWD amount keeps 3 decimals (moneyScale). */
  currency?: string | null,
): PaymentSchedule {
  const scale = moneyScale(currency);
  return {
    mode: schedule.mode,
    installments: schedule.installments.map((i) => ({
      dueDate: i.dueDate,
      value:
        schedule.mode === "amount"
          ? formatMinor(parseMinor(i.value, scale), scale)
          : decimalText(i.value),
    })),
  };
}

/**
 * An even split of `count` installments for the editor: equal percents (the last takes the rounding),
 * a month apart from `firstDate`.
 */
export function evenSchedule(count: number, firstDate: string): PaymentSchedule {
  const n = Math.min(MAX_INSTALLMENTS, Math.max(MIN_INSTALLMENTS, Math.round(count)));
  const share = Math.floor(10_000 / n);
  return {
    mode: "percent",
    installments: Array.from({ length: n }, (_, i) => ({
      dueDate: addMonths(firstDate, i),
      value: String((i === n - 1 ? 10_000 - share * (n - 1) : share) / 100),
    })),
  };
}

/** `date` plus whole months, kept to the month's last day (Jan 31 + 1 month = Feb 28). */
export function addMonths(date: string, months: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1 + months;
  const d = Number(m[3]);
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, mo, Math.min(d, last))).toISOString().slice(0, 10);
}

/**
 * The schedule for a duplicate of an invoice issued on `fromDate`, issued on `toDate`: each installment
 * moves by the same number of days; percents and fixed amounts stay as they are (a copy leaves the
 * original's late fee out, so its total is the one the amounts add up to). Null when the invoice has no
 * schedule.
 */
export function copiedSchedule(
  rawJson: unknown,
  fromDate: string | null | undefined,
  toDate: string,
): PaymentSchedule | null {
  const schedule = invoicePaymentSchedule(rawJson);
  if (!schedule) return null;
  const from = Date.parse(`${String(fromDate ?? "").slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${toDate}T00:00:00Z`);
  const offset = Number.isNaN(from) || Number.isNaN(to) ? 0 : Math.round((to - from) / 86_400_000);
  const shift = (date: string) => {
    const t = Date.parse(`${date}T00:00:00Z`);
    return Number.isNaN(t) ? date : new Date(t + offset * 86_400_000).toISOString().slice(0, 10);
  };
  return {
    mode: schedule.mode,
    installments: schedule.installments.map((i) => ({ ...i, dueDate: shift(i.dueDate) })),
  };
}

/** Amounts as percents of their sum, in hundredths of a percent, adding up to exactly 100 (the last takes the rounding). */
function percentShares(amounts: number[]): string[] {
  const total = amounts.reduce((a, b) => a + b, 0);
  if (total <= 0 || !amounts.length) return amounts.map(() => "0");
  // Rounded, not cut, so $361.67 of $1,085.01 is 33.33 (not 33.32) and the last one only takes a cent.
  const shares = amounts.map((a) => Math.round((a * 10_000) / total));
  shares[shares.length - 1] += 10_000 - shares.reduce((a, b) => a + b, 0);
  return shares.map((s) => String(s / 100));
}

/**
 * The editor's schedule switched between percents and fixed amounts, keeping the split: amounts become
 * percents that add up to exactly 100 (3 × $100 of $300 is 33.33, 33.33, 33.34), percents become the
 * amounts they come to. Unchanged when the invoice has no total yet.
 */
export function convertedSchedule(
  schedule: PaymentSchedule,
  mode: ScheduleMode,
  baseMinor: number,
  /** The invoice's currency: `baseMinor` is at its scale (moneyScale). */
  currency?: string | null,
): PaymentSchedule {
  if (schedule.mode === mode) return schedule;
  const scale = moneyScale(currency);
  if (baseMinor <= 0) return { mode, installments: schedule.installments.map((i) => ({ ...i })) };
  const n = schedule.installments.length;
  // An even split in percents (33.33, 33.33, 33.34) is an even split in money too: $1,085.01 in
  // three is 361.67 each, not 361.63, 361.63 and 361.75.
  const even =
    schedule.mode === "percent" &&
    evenSchedule(n, "").installments.length === n &&
    evenSchedule(n, "").installments.every(
      (inst, i) => Number(inst.value) === Number(schedule.installments[i]?.value),
    );
  const amounts = even
    ? Array.from({ length: n }, (_, i) =>
        i === n - 1 ? baseMinor - Math.floor(baseMinor / n) * (n - 1) : Math.floor(baseMinor / n),
      )
    : installmentAmountsMinor(schedule, baseMinor, currency);
  const values =
    mode === "amount" ? amounts.map((a) => formatMinor(a, scale)) : percentShares(amounts);
  return {
    mode,
    installments: schedule.installments.map((inst, i) => ({
      dueDate: inst.dueDate,
      value: values[i],
    })),
  };
}

/**
 * The editor's installments after choosing a new count: the dates already chosen are kept, and each new
 * installment comes a month after the one before it (so 2 → 4 adds the next two months, in order).
 * Values come from `even` (evenSchedule for the new count).
 */
export function resizedInstallments(
  current: ScheduleInstallment[],
  even: ScheduleInstallment[],
): ScheduleInstallment[] {
  const out: ScheduleInstallment[] = [];
  for (const [i, inst] of even.entries()) {
    const kept = current[i]?.dueDate;
    const dueDate = kept || (i > 0 ? addMonths(out[i - 1].dueDate, 1) : inst.dueDate);
    out.push({ dueDate, value: inst.value });
  }
  return out;
}
