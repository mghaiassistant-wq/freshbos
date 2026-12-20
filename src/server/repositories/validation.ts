import { invalidDateMessage, isRealIsoDay } from "../../shared/iso-date";
import { z } from "zod";

/**
 * Input validation for the generic resource API (create/update). It checks the shape of
 * the common fields every resource shares (dates, currency codes, money and quantity
 * values, line items) before anything is written, so a malformed request fails with a
 * clear 400 instead of half-writing a document. Unknown fields pass through untouched;
 * each resource handler still applies its own defaults.
 */

const isBlank = (v: unknown) => v === undefined || v === null || v === "";

const numeric = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(\.\d+)?$/, "must be a number"),
  z
    .object({
      amount: z.union([
        z.number().finite(),
        z
          .string()
          .trim()
          .regex(/^-?\d+(\.\d+)?$/, "must be a number"),
      ]),
    })
    .passthrough(),
]);

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/, "must be a date (YYYY-MM-DD)")
  .refine(isRealIsoDay, { error: (iss) => invalidDateMessage(String(iss.input)) });

const currency = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "must be a 3-letter ISO 4217 currency code");

const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (isBlank(v) ? undefined : v), schema.optional());

const DATE_FIELDS = [
  "date",
  "createDate",
  "create_date",
  "dueDate",
  "due_date",
  "issueDate",
  "issue_date",
  "userEnteredDate",
  "startDate",
  "endDate",
  "nextDate",
  "datePaid",
] as const;

const MONEY_FIELDS = [
  "amount",
  "rate",
  "unitCost",
  "unit_cost",
  "qty",
  "quantity",
  "discountValue",
  "discount_value",
  "discountTotal",
  "discount_total",
  "taxPercent1",
  "taxPercent2",
  "taxRate1",
  "taxRate2",
  "taxAmount1",
  "taxAmount2",
  "duration",
] as const;

const lineSchema = z
  .object({
    qty: optional(numeric),
    quantity: optional(numeric),
    unitCost: optional(numeric),
    unit_cost: optional(numeric),
    rate: optional(numeric),
    amount: optional(numeric),
    taxRate1: optional(numeric),
    taxRate2: optional(numeric),
    taxAmount1: optional(numeric),
    taxAmount2: optional(numeric),
    debit: optional(numeric),
    credit: optional(numeric),
  })
  .passthrough();

const bodySchema = z
  .object({
    ...Object.fromEntries(DATE_FIELDS.map((k) => [k, optional(isoDate)])),
    ...Object.fromEntries(MONEY_FIELDS.map((k) => [k, optional(numeric)])),
    currencyCode: optional(currency),
    currency_code: optional(currency),
    lines: optional(z.array(lineSchema)),
  })
  .passthrough();

const taxNameOf = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");

/**
 * True when a record or line names the same tax in both tax slots (QST + QST charges it twice).
 * FreshBooks only lets each tax be picked once per line.
 */
export function hasDuplicateTax(row: Record<string, unknown>): boolean {
  const a = taxNameOf(row.taxName1 ?? row.tax_name1 ?? row.tax_name_1);
  const b = taxNameOf(row.taxName2 ?? row.tax_name2 ?? row.tax_name_2);
  return a !== "" && a === b;
}

/** Throws an Error (mapped to HTTP 400 by the routes) describing every invalid field. */
export function validateResourceBody(body: Record<string, unknown>): void {
  const result = bodySchema.safeParse(body);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
    throw new Error(`Invalid input: ${problems.join("; ")}`);
  }
  if (hasDuplicateTax(body))
    throw new Error(
      "Invalid input: the same tax can't be charged twice. Pick a different second tax.",
    );
  if (Array.isArray(body.lines)) {
    body.lines.forEach((line, i) => {
      if (line && typeof line === "object" && hasDuplicateTax(line as Record<string, unknown>))
        throw new Error(
          `Invalid input: line ${i + 1} has the same tax twice. Pick a different second tax.`,
        );
    });
  }
}
