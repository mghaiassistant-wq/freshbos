/**
 * What uses an account or sub-account in the chart, so editing, archiving and deleting it never
 * moves postings that are already in the books.
 *
 * Postings reach an account in three ways: journal lines stored against it (manual journal entries
 * and imports), an expense category's, a tax's or a bank account's mapping (today's, or the one
 * recorded for a locked period), or being the default account for a posting role (src/server/repositories/account-mapping.ts).
 * Its sub-accounts count too.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankConnections,
  expenseCategories,
  journalEntryDetails,
  journalEntrySubAccounts,
  periodCloses,
  taxes,
} from "../../db/schema";
import { accountRoleSummary, SUB_ACCOUNT_PREFIX } from "./account-mapping";
import type { PostingSettings } from "./account-mapping";

export type AccountUsage = {
  /** Journal lines stored against it. */
  journalLines: number;
  /** Expense categories, taxes and bank accounts mapped to it, by name. */
  mappedBy: string[];
  /** Mapped to it in a locked period. */
  lockedMappings: number;
  /** Posting roles it is the default account for (e.g. "Expenses"). */
  defaultFor: string[];
  subAccounts: number;
};

/**
 * What uses an account (`kind` "account") or a sub-account ("sub"). Their ids are separate
 * sequences, so a mapping to a sub-account is stored as `sub:<id>`.
 */
export function accountUsage(
  db: DatabaseClient,
  sourceId: string,
  kind: "account" | "sub" = "account",
): AccountUsage {
  const isSub = kind === "sub";
  const journalLines = db
    .select({ id: journalEntryDetails.id })
    .from(journalEntryDetails)
    .where(
      isSub
        ? eq(journalEntryDetails.subAccountSourceId, sourceId)
        : eq(journalEntryDetails.accountSourceId, sourceId),
    )
    .all().length;
  const mappingKey = isSub ? `${SUB_ACCOUNT_PREFIX}${sourceId}` : sourceId;
  const mappedBy = [
    ...db
      .select()
      .from(expenseCategories)
      .where(eq(expenseCategories.accountSourceId, mappingKey))
      .all()
      .map((c) => `expense category "${c.category ?? c.sourceId}"`),
    ...db
      .select()
      .from(taxes)
      .where(eq(taxes.accountSourceId, mappingKey))
      .all()
      .map((t) => `tax "${t.name ?? t.sourceId}"`),
    ...db
      .select()
      .from(bankConnections)
      .where(eq(bankConnections.accountSourceId, mappingKey))
      .all()
      .map((c) => `bank account "${c.accountName ?? c.institutionName ?? c.sourceId}"`),
  ];
  let lockedMappings = 0;
  for (const row of db.select().from(periodCloses).all()) {
    const settings = row.settingsJson as Partial<PostingSettings> | null;
    lockedMappings += [
      ...(settings?.categories ?? []),
      ...(settings?.taxes ?? []),
      ...(settings?.bankAccounts ?? []),
    ].filter((x) => x.accountSourceId === mappingKey).length;
  }
  const defaultFor = isSub
    ? []
    : accountRoleSummary(db)
        .filter((r) => r.candidates[0]?.sourceId === sourceId)
        .map((r) => r.label);
  const subAccounts = isSub
    ? 0
    : db
        .select({ id: journalEntrySubAccounts.id })
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.parentAccountSourceId, sourceId))
        .all().length;
  return { journalLines, mappedBy, lockedMappings, defaultFor, subAccounts };
}

/** Why an account can't be archived (it would stop being choosable while postings still go to it), or null. */
export function archiveBlocker(usage: AccountUsage): string | null {
  if (usage.mappedBy.length > 0)
    return `It is mapped to ${usage.mappedBy.join(", ")}. Choose another account there first.`;
  if (usage.defaultFor.length > 0)
    return `It is the default account for ${usage.defaultFor.join(", ")}.`;
  return null;
}

/** Why an account can't be deleted, or null when nothing uses it. */
export function deleteBlocker(usage: AccountUsage): string | null {
  const archive = archiveBlocker(usage);
  if (archive) return archive;
  if (usage.journalLines > 0 || usage.lockedMappings > 0)
    return "It has transactions. Archive it instead.";
  if (usage.subAccounts > 0) return "It has sub-accounts. Delete or archive them first.";
  return null;
}

/** True when changing the account's type would move postings already in the books. */
export function typeLocked(usage: AccountUsage): boolean {
  return (
    usage.journalLines > 0 ||
    usage.lockedMappings > 0 ||
    usage.mappedBy.length > 0 ||
    usage.defaultFor.length > 0 ||
    usage.subAccounts > 0
  );
}
