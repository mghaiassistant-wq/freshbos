/**
 * A client's invoice and credit balances are billing data: members without Invoices (employees,
 * as in FreshBooks) see the clients they work with but not what those clients owe (#681). The
 * Clients list leaves the balances out for them, and client rows drop the cached balance columns.
 */
import type { OpContext } from "./types";

const BALANCE_COLUMNS = [
  "outstandingBalanceJson",
  "overdueBalanceJson",
  "draftBalanceJson",
  "creditBalanceJson",
  "grandTotalBalanceJson",
] as const;

const RAW_BALANCE_KEYS = [
  "outstanding_balance",
  "overdue_balance",
  "draft_balance",
  "credit_balance",
  "grand_total_balance",
] as const;

/** True when this member may see clients' invoice and credit balances (the Invoices module). */
export function seesClientBalances(ctx: OpContext): boolean {
  const perms = ctx.session?.member.permissions;
  // No member session (internal calls): nothing to hide.
  return !perms || perms.modules.invoices === true;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A client row without its cached balances. */
export function withoutClientBalances<T>(row: T): T {
  if (!isRecord(row)) return row;
  const out: Record<string, unknown> = { ...row };
  for (const k of BALANCE_COLUMNS) delete out[k];
  if (isRecord(out.rawJson)) {
    const raw = { ...out.rawJson };
    for (const k of RAW_BALANCE_KEYS) delete raw[k];
    out.rawJson = raw;
  }
  for (const k of RAW_BALANCE_KEYS) delete out[k];
  return out as T;
}

/** Client rows (or one row) as this member may see them. Other resources pass through. */
export function scopeClientBalances<T>(ctx: OpContext, resource: string, data: T): T {
  if (resource !== "clients" || seesClientBalances(ctx)) return data;
  if (Array.isArray(data)) return data.map((r) => withoutClientBalances(r)) as T;
  return withoutClientBalances(data);
}
