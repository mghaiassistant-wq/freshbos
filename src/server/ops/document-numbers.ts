/**
 * GET /api/invoices/next-number and /api/estimates/next-number: the number a new invoice or
 * estimate gets if it's saved now (#717). New Invoice and New Estimate show it in the number field,
 * as FreshBooks prefills the next number; the rule is the server's own (#509, #513:
 * src/server/repositories/document-numbers.ts).
 */
import { z } from "zod";
import { nextDocumentNumber } from "../repositories/document-numbers";
import { defineOp } from "./types";

export const nextInvoiceNumber = defineOp({
  access: "session",
  input: z.object({}).passthrough(),
  run: ({ db }) => ({ data: { number: nextDocumentNumber(db, "invoices") } }),
});

export const nextEstimateNumber = defineOp({
  access: "session",
  input: z.object({}).passthrough(),
  run: ({ db }) => ({ data: { number: nextDocumentNumber(db, "estimates") } }),
});
