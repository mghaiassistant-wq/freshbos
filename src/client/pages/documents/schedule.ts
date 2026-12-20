// An invoice's payment schedule with each installment's progress, for the invoice page's sheet
// (the server sends the same rows to the client portal: src/server/repositories/payment-schedule.ts).
import { lateFeeLinesMinor } from "../../../shared/late-payments";
import { currencyMinor, formatCurrencyMinor } from "../../../shared/money";
import {
  copiedSchedule,
  invoicePaymentSchedule,
  scheduleProgress,
} from "../../../shared/payment-schedule";
import type { PaymentSchedule } from "../../../shared/payment-schedule";
import type { PaperLineItem, PaperScheduleRow } from "../../components/kit/PaperDocument";

/** What an invoice's late fee lines add up to, with their taxes, in minor units. */
export function lateFeeMinorOf(lines: PaperLineItem[], currency?: string | null): number {
  return lateFeeLinesMinor(
    lines.map((l) => ({
      qty: l.qty,
      unitCost: l.rate,
      taxRate1: l.taxName1 ? (l.taxPercent1 ?? 0) : 0,
      taxRate2: l.taxName2 ? (l.taxPercent2 ?? 0) : 0,
      lateFee: Boolean(l.lateFee),
    })),
    currency,
  );
}

export function invoiceScheduleRows(input: {
  rawJson: unknown;
  lines: PaperLineItem[];
  amount: unknown;
  outstanding: unknown;
  today: string;
  currency?: string | null;
}): PaperScheduleRow[] | undefined {
  const schedule = invoicePaymentSchedule(input.rawJson);
  if (!schedule) return undefined;
  const totalMinor = currencyMinor(String(input.amount ?? 0), input.currency);
  const outstandingMinor = currencyMinor(
    String(input.outstanding ?? input.amount ?? 0),
    input.currency,
  );
  const lateFeeMinor = lateFeeMinorOf(input.lines, input.currency);
  const raw = (input.rawJson ?? {}) as Record<string, unknown>;
  const applied = (raw.late_fee_applied ?? {}) as Record<string, unknown>;
  return scheduleProgress({
    schedule,
    baseMinor: totalMinor - lateFeeMinor,
    lateFeeMinor,
    lateFeeInstallment: Number(applied.installment) || null,
    coveredMinor: Math.max(0, totalMinor - Math.max(0, outstandingMinor)),
    today: input.today,
    currency: input.currency,
  }).map((i) => ({
    position: i.position,
    dueDate: i.dueDate,
    amount: formatCurrencyMinor(i.amountMinor, input.currency),
    paid: formatCurrencyMinor(i.paidMinor, input.currency),
    due: formatCurrencyMinor(i.dueMinor, input.currency),
    status: i.status,
  }));
}

/**
 * The payment schedule a duplicate of an invoice gets: the same installments, their dates moved by as
 * many days as the copy's issue date (see copiedSchedule). {} without a schedule.
 */
export function duplicatedScheduleFields(
  rawJson: unknown,
  fromDate: string | null | undefined,
  toDate: string,
): { paymentSchedule?: PaymentSchedule } {
  const schedule = copiedSchedule(rawJson, fromDate, toDate);
  return schedule ? { paymentSchedule: schedule } : {};
}
