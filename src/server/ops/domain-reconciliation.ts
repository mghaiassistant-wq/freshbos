/**
 * Bank reconciliation (/api/banking/reconciliations/*, /api/banking/transactions/:id/*).
 * Business logic lives in services/reconciliation-service.ts. Access is the banking rule in
 * src/shared/api-permissions.ts: the Banking module to read, Manage Bank Connections to change.
 */
import { z } from "zod";
import {
  completeReconciliation,
  createExpenseForTransaction,
  createIncomeForTransaction,
  deleteReconciliation,
  findMatchCandidates,
  getReconciliation,
  listReconciliations,
  MATCH_TYPES,
  RECORD_MATCH_TYPES,
  matchBankTransaction,
  matchBankTransactionToSeveral,
  setCleared,
  startReconciliation,
  suggestExpenseForTransaction,
  undoReconciliation,
  updateReconciliation,
} from "../services/reconciliation-service";
import {
  recordTransfer,
  suggestTransfers,
  transferCandidates,
  unmatchWithTransferPair,
} from "../banking/transfers";
import { aiCategoryForBankTransaction } from "../ai/bank-category";
import { actorOf, asClientError, PathId } from "./domain-shared";
import { defineOp } from "./types";

const Balance = z.union([z.number(), z.string().max(32)]);
const IsoDate = z.string().max(32);

export const list = defineOp({
  access: "session",
  run: (ctx) => asClientError(() => listReconciliations(ctx.db)),
});

export const ReconciliationIdInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: (ctx, { sourceId }) => asClientError(() => getReconciliation(ctx.db, sourceId)),
});

export const StartReconciliationInput = z.object({
  bankConnectionSourceId: PathId,
  statementEndDate: IsoDate,
  endingBalance: Balance,
  openingBalance: Balance.nullable().optional(),
  statementStartDate: IsoDate.nullable().optional(),
});

export const start = defineOp({
  access: "session",
  input: StartReconciliationInput,
  run: async (ctx, input) => {
    const result = await asClientError(() => startReconciliation(ctx.db, input, actorOf(ctx)));
    ctx.services.recordEvent("banking.reconciliation.start", "reconciliation", {
      sourceId: result.reconciliation.sourceId,
      bankConnectionSourceId: input.bankConnectionSourceId,
    });
    ctx.setStatus(201);
    return result;
  },
});

export const UpdateReconciliationBody = z.object({
  statementEndDate: IsoDate.optional(),
  endingBalance: Balance.optional(),
  openingBalance: Balance.optional(),
  statementStartDate: IsoDate.nullable().optional(),
});

export const update = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: UpdateReconciliationBody }),
  run: (ctx, { sourceId, body }) =>
    asClientError(() => updateReconciliation(ctx.db, sourceId, body)),
});

export const ClearBody = z.object({
  transactionSourceIds: z.array(PathId).max(5000),
  cleared: z.boolean(),
});

export const clear = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: ClearBody }),
  run: (ctx, { sourceId, body }) =>
    asClientError(() => setCleared(ctx.db, sourceId, body.transactionSourceIds, body.cleared)),
});

export const finish = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() =>
      completeReconciliation(ctx.db, sourceId, actorOf(ctx)),
    );
    ctx.services.recordEvent("banking.reconciliation.complete", "reconciliation", {
      sourceId,
      clearedCount: result.summary.clearedCount,
    });
    return result;
  },
});

export const undo = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() => undoReconciliation(ctx.db, sourceId));
    ctx.services.recordEvent("banking.reconciliation.undo", "reconciliation", { sourceId });
    return result;
  },
});

export const remove = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: (ctx, { sourceId }) => asClientError(() => deleteReconciliation(ctx.db, sourceId)),
});

export const TransactionIdInput = z.object({ transactionId: PathId });

export const matchCandidates = defineOp({
  access: "session",
  input: TransactionIdInput.extend({
    several: z.boolean().optional(),
    search: z.string().max(200).optional(),
  }),
  run: (ctx, { transactionId, several, search }) =>
    asClientError(() => {
      const result = findMatchCandidates(ctx.db, transactionId, { several, search });
      if (several) return result;
      // The other side of a transfer in another of your accounts comes first (#339); matching one
      // posts to …/transfer, which records both sides.
      return {
        ...result,
        candidates: [...transferCandidates(ctx.db, transactionId), ...result.candidates],
      };
    }),
});

export const MatchBody = z.object({
  type: z.enum(MATCH_TYPES),
  sourceId: z.string().max(300).nullable().optional(),
  /** An expense refund's category (FreshBooks asks for one); left out: Uncategorized Expenses. */
  categorySourceId: z.string().max(300).nullable().optional(),
});

export const match = defineOp({
  access: "session",
  input: z.object({ transactionId: PathId, body: MatchBody }),
  run: async (ctx, { transactionId, body }) => {
    const result = await asClientError(() => matchBankTransaction(ctx.db, transactionId, body));
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: body.type,
      sourceId: body.sourceId ?? null,
    });
    return result;
  },
});

export const MatchSeveralBody = z.object({
  records: z
    .array(z.object({ type: z.enum(RECORD_MATCH_TYPES), sourceId: z.string().min(1).max(300) }))
    .min(2, "Choose at least two records to match")
    .max(500),
});

/** Matches a transaction to several records that add up to it (a payout less its fees). */
export const matchSeveral = defineOp({
  access: "session",
  input: TransactionIdInput.extend({ body: MatchSeveralBody }),
  run: async (ctx, { transactionId, body }) => {
    const result = await asClientError(() =>
      matchBankTransactionToSeveral(ctx.db, transactionId, body.records),
    );
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: "multiple",
      records: body.records,
    });
    return result;
  },
});

export const unmatch = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => {
    // A transfer recorded with both sides is unmatched on both.
    const result = await asClientError(() => unmatchWithTransferPair(ctx.db, transactionId));
    ctx.services.recordEvent("banking.transaction.unmatch", "reconciliation", {
      transactionId,
      ...(result.counterpartSourceId ? { counterpartSourceId: result.counterpartSourceId } : {}),
    });
    return result;
  },
});

/** Suggested transfers between your own accounts (equal and opposite amounts, a few days apart). */
export const transferSuggestions = defineOp({
  access: "session",
  run: (ctx) => {
    const data = suggestTransfers(ctx.db);
    return { ok: true as const, data };
  },
});

export const TransferBody = z.object({ counterpartSourceId: z.string().min(1).max(300) });

/** Marks a transaction and its other side in another account as one transfer. */
export const transfer = defineOp({
  access: "session",
  input: TransactionIdInput.extend({ body: TransferBody }),
  run: async (ctx, { transactionId, body }) => {
    const result = await asClientError(() =>
      recordTransfer(ctx.db, transactionId, body.counterpartSourceId),
    );
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: "transfer",
      counterpartSourceId: body.counterpartSourceId,
    });
    return { ok: true as const, data: result, ...result };
  },
});

/** Records unmatched money in as new other income and matches the two. */
export const createIncome = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => {
    const result = await asClientError(() => createIncomeForTransaction(ctx.db, transactionId));
    ctx.services.recordEvent("banking.transaction.create_income", "reconciliation", {
      transactionId,
      incomeSourceId: result.incomeSourceId,
    });
    ctx.setStatus(201);
    return result;
  },
});

/** The Create expense dialog's choices; all optional (left out = the suggestion). */
export const CreateExpenseBody = z.object({
  categorySourceId: z.string().max(300).nullable().optional(),
  vendor: z.string().max(300).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
  taxName1: z.string().max(200).nullable().optional(),
  taxPercent1: z
    .union([z.string().max(32), z.number()])
    .nullable()
    .optional(),
  clientSourceId: z.string().max(300).nullable().optional(),
  projectSourceId: z.string().max(300).nullable().optional(),
  billable: z.boolean().optional(),
  markupPercent: z
    .union([z.string().max(32), z.number()])
    .nullable()
    .optional(),
});

/** What Create expense fills in for an unmatched charge (category suggestion, vendor, tax). */
export const expenseSuggestion = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => ({
    data: await asClientError(() => suggestExpenseForTransaction(ctx.db, transactionId)),
  }),
});

/** The AI's category for an unmatched charge (Create expense dialog), cached on the transaction. */
export const aiCategory = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => ({
    data: await asClientError(() => aiCategoryForBankTransaction(ctx.db, transactionId)),
  }),
});

/** Records an unmatched charge as a new expense (with the dialog's choices) and matches the two. */
export const createExpense = defineOp({
  access: "session",
  input: TransactionIdInput.extend({ body: CreateExpenseBody.optional() }),
  run: async (ctx, { transactionId, body }) => {
    const result = await asClientError(() =>
      createExpenseForTransaction(ctx.db, transactionId, {
        ...body,
        taxPercent1:
          body?.taxPercent1 === undefined || body.taxPercent1 === null
            ? body?.taxPercent1
            : String(body.taxPercent1),
      }),
    );
    ctx.services.recordEvent("banking.transaction.create_expense", "reconciliation", {
      transactionId,
      expenseSourceId: result.expenseSourceId,
    });
    ctx.setStatus(201);
    return result;
  },
});
