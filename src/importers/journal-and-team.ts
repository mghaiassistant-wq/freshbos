/**
 * FreshBooks manual journal entries and team members (#391).
 *
 * - Manual journal entries (https://www.freshbooks.com/api/journal-entries) become Freshbos manual
 *   journal entries with their ledger lines. Each line's FreshBooks account (a UUID) is looked up in
 *   FreshBooks' chart of accounts (the `ledgerAccounts` resource, imported just before) and mapped
 *   to the Freshbos account with the same number, else the same name. An account Freshbos doesn't
 *   have is added to its chart, so no entry is lost.
 * - Team members (https://www.freshbooks.com/api/team-members) become Freshbos team members without
 *   access: no password and no invite sent. An admin sends the invite from Team Members.
 */
import { isRecord, money, numberOrNull, stringOrNull } from "./context";
import type { ImportContext, JsonRecord } from "./context";
import { DEFAULT_CHART_OF_ACCOUNTS } from "../server/repositories/chart-of-accounts";
import { parseRoleName } from "../shared/roles";
import type { RoleName } from "../shared/roles";

const pad = (n: number) => String(n).padStart(2, "0");

/** A journal entry's date: `{ year, month, day }` in the API, or already `YYYY-MM-DD`. */
export function journalEntryDate(value: unknown): string | null {
  if (isRecord(value)) {
    const y = numberOrNull(value.year);
    const m = numberOrNull(value.month);
    const d = numberOrNull(value.day);
    return y && m && d ? `${y}-${pad(m)}-${pad(d)}` : null;
  }
  const s = stringOrNull(value)?.slice(0, 10) ?? null;
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

type FbAccount = {
  uuid: string;
  name: string;
  number: string | null;
  type: string | null;
  /** Set for a sub-account: its parent account. */
  parent: FbAccount | null;
  raw: JsonRecord;
};

const fbAccountsCache = new WeakMap<ImportContext, Map<string, FbAccount>>();

/** FreshBooks' chart of accounts by UUID, accounts and sub-accounts, from the imported lists. */
function fbAccounts(ctx: ImportContext): Map<string, FbAccount> {
  const cached = fbAccountsCache.get(ctx);
  if (cached) return cached;
  const out = new Map<string, FbAccount>();
  const rows = ctx.sqlite
    .prepare("SELECT raw_json AS raw FROM source_records WHERE endpoint_id = 'ledgerAccounts'")
    .all() as Array<{ raw: string | null }>;
  for (const row of rows) {
    let raw: unknown;
    try {
      raw = row.raw ? JSON.parse(row.raw) : null;
    } catch {
      continue;
    }
    if (!isRecord(raw)) continue;
    const uuid = stringOrNull(raw.account_uuid ?? raw.uuid);
    if (!uuid) continue;
    const account: FbAccount = {
      uuid,
      name: stringOrNull(raw.account_name ?? raw.name) ?? "Account",
      number: stringOrNull(raw.account_number ?? raw.number),
      type: stringOrNull(raw.account_type ?? raw.type),
      parent: null,
      raw,
    };
    out.set(uuid, account);
    for (const sub of Array.isArray(raw.sub_accounts) ? raw.sub_accounts : []) {
      if (!isRecord(sub)) continue;
      const subUuid = stringOrNull(sub.account_uuid ?? sub.uuid);
      if (!subUuid) continue;
      out.set(subUuid, {
        uuid: subUuid,
        name: stringOrNull(sub.account_name ?? sub.name) ?? account.name,
        number: stringOrNull(sub.account_number ?? sub.number),
        type: account.type,
        parent: account,
        raw: sub,
      });
    }
  }
  fbAccountsCache.set(ctx, out);
  return out;
}

type LocalAccount = {
  sourceId: string;
  name: string;
  number: string | null;
  type: string | null;
};

/**
 * Seeds Freshbos' starter chart of accounts first when the business has none yet (what opening the
 * chart does: ensureDefaultChartOfAccounts), so journal entry lines map onto it rather than leave
 * the chart with only the accounts the entries use.
 */
function seedStarterChart(ctx: ImportContext): void {
  const has = (table: string) => ctx.sqlite.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
  if (has("journal_entry_accounts") || has("journal_entry_details")) return;
  const insert = ctx.sqlite.prepare(
    `INSERT OR IGNORE INTO journal_entry_accounts (
      source_id, account_number, name, account_name, account_type, balance, currency_code, custom,
      created_at, sub_accounts_json, raw_json
    ) VALUES (?, ?, ?, ?, ?, '0.00', ?, 0, ?, '[]', ?)`,
  );
  for (const a of DEFAULT_CHART_OF_ACCOUNTS) {
    const sourceId = `default-${a.number}`;
    insert.run(
      sourceId,
      a.number,
      a.name,
      a.name,
      a.type,
      ctx.identity.baseCurrency,
      ctx.importedAt,
      JSON.stringify({
        id: sourceId,
        account_name: a.name,
        account_number: a.number,
        account_type: a.type,
        seeded: true,
      }),
    );
  }
}

/** The Freshbos account for a FreshBooks top-level account: by number, then name, else added. */
function localAccountFor(ctx: ImportContext, fb: FbAccount): LocalAccount {
  seedStarterChart(ctx);
  const select = `SELECT source_id AS sourceId, COALESCE(account_name, name) AS name,
      account_number AS number, account_type AS type FROM journal_entry_accounts`;
  const found =
    (ctx.sqlite.prepare(`${select} WHERE source_id = ?`).get(fb.uuid) as
      | LocalAccount
      | undefined) ??
    (fb.number
      ? (ctx.sqlite
          .prepare(`${select} WHERE account_number = ? ORDER BY id LIMIT 1`)
          .get(fb.number) as LocalAccount | undefined)
      : undefined) ??
    (ctx.sqlite
      .prepare(
        `${select} WHERE LOWER(TRIM(COALESCE(account_name, name))) = LOWER(TRIM(?)) ORDER BY id LIMIT 1`,
      )
      .get(fb.name) as LocalAccount | undefined);
  if (found) return found;
  ctx.sqlite
    .prepare(
      `INSERT INTO journal_entry_accounts (
        source_id, account_number, name, account_name, account_type, currency_code, custom,
        created_at, sub_accounts_json, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, '[]', ?)`,
    )
    .run(
      fb.uuid,
      fb.number,
      fb.name,
      fb.name,
      fb.type,
      ctx.identity.baseCurrency,
      ctx.importedAt,
      JSON.stringify(fb.raw),
    );
  return { sourceId: fb.uuid, name: fb.name, number: fb.number, type: fb.type };
}

type LocalSub = { sourceId: string; name: string; number: string | null };

/** The Freshbos sub-account under `parent` for a FreshBooks sub-account: by number, name, else added. */
function localSubFor(ctx: ImportContext, parent: LocalAccount, fb: FbAccount): LocalSub {
  const select = `SELECT source_id AS sourceId, name, sub_account_number AS number
      FROM journal_entry_sub_accounts WHERE parent_account_source_id = ?`;
  const found =
    (ctx.sqlite.prepare(`${select} AND source_id = ?`).get(parent.sourceId, fb.uuid) as
      | LocalSub
      | undefined) ??
    (fb.number
      ? (ctx.sqlite
          .prepare(`${select} AND sub_account_number = ? ORDER BY id LIMIT 1`)
          .get(parent.sourceId, fb.number) as LocalSub | undefined)
      : undefined) ??
    (ctx.sqlite
      .prepare(`${select} AND LOWER(TRIM(name)) = LOWER(TRIM(?)) ORDER BY id LIMIT 1`)
      .get(parent.sourceId, fb.name) as LocalSub | undefined);
  if (found) return found;
  ctx.sqlite
    .prepare(
      `INSERT INTO journal_entry_sub_accounts (
        source_id, parent_account_source_id, sub_account_number, name, account_type,
        currency_code, custom, created_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      fb.uuid,
      parent.sourceId,
      fb.number,
      fb.name,
      parent.type,
      ctx.identity.baseCurrency,
      ctx.importedAt,
      JSON.stringify(fb.raw),
    );
  return { sourceId: fb.uuid, name: fb.name, number: fb.number };
}

const toMinor = (amount: string | null) => Math.round(Number(amount ?? 0) * 100);
const fmt = (minor: number) => (minor / 100).toFixed(2);

/**
 * Writes one manual journal entry with its ledger lines, replacing the lines of an earlier import.
 * Throws (so the import lists it as not saved) when a line's account isn't in FreshBooks' chart
 * of accounts or the entry doesn't balance.
 */
export function importManualJournalEntry(ctx: ImportContext, raw: JsonRecord): void {
  const id = stringOrNull(raw.id);
  if (!id) throw new Error("The journal entry has no id");
  const date = journalEntryDate(raw.userEnteredDate ?? raw.user_entered_date);
  if (!date) throw new Error("The journal entry has no date");
  const name =
    stringOrNull(raw.name) ??
    (raw.journalEntryNumber ? `Journal Entry ${raw.journalEntryNumber}` : "Manual Journal Entry");
  const description = stringOrNull(raw.description) ?? "";
  const accounts = fbAccounts(ctx);
  const details = (Array.isArray(raw.details) ? raw.details : []).filter(isRecord);
  let currency: string | null = null;
  const lines = details.map((d, i) => {
    const uuid = stringOrNull(d.accountId ?? d.account_id ?? d.accountUuid);
    const fb = uuid ? accounts.get(uuid) : undefined;
    if (!fb)
      throw new Error(
        `Line ${i + 1}: account ${uuid ?? "(none)"} is not in FreshBooks' chart of accounts`,
      );
    const top = fb.parent ?? fb;
    const account = localAccountFor(ctx, top);
    const sub = fb.parent ? localSubFor(ctx, account, fb) : null;
    const amount = money(d.amount);
    currency ??= amount.code;
    const minor = Math.abs(toMinor(amount.amount));
    const credit = String(d.type ?? "")
      .toUpperCase()
      .includes("CREDIT");
    return {
      account,
      sub,
      debitMinor: credit ? 0 : minor,
      creditMinor: credit ? minor : 0,
      description: stringOrNull(d.description) ?? description,
    };
  });
  const debit = lines.reduce((n, l) => n + l.debitMinor, 0);
  const creditTotal = lines.reduce((n, l) => n + l.creditMinor, 0);
  if (debit <= 0 || debit !== creditTotal)
    throw new Error(
      `The journal entry doesn't balance (debits ${fmt(debit)}, credits ${fmt(creditTotal)})`,
    );
  const code = (currency ?? ctx.identity.baseCurrency ?? "USD").toUpperCase();
  const linesJson = lines.map((l) => ({
    accountSourceId: l.account.sourceId,
    subAccountSourceId: l.sub?.sourceId ?? null,
    debit: l.debitMinor / 100,
    credit: l.creditMinor / 100,
    description: l.description,
  }));

  ctx.sqlite
    .prepare(
      `INSERT INTO manual_journal_entries (
        source_id, name, description, user_entered_date, currency_code, total_debit, total_credit,
        lines_json, created_at, visibility_state, raw_json
      ) VALUES (
        @sourceId, @name, @description, @date, @currency, @debit, @credit, @linesJson, @createdAt,
        @vis, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        user_entered_date = excluded.user_entered_date,
        currency_code = excluded.currency_code,
        total_debit = excluded.total_debit,
        total_credit = excluded.total_credit,
        lines_json = excluded.lines_json,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: id,
      name,
      description,
      date,
      currency: code,
      debit: fmt(debit),
      credit: fmt(creditTotal),
      linesJson: JSON.stringify(linesJson),
      createdAt: ctx.importedAt,
      vis: numberOrNull(raw.vis_state) === 1 ? 1 : 0,
      rawJson: JSON.stringify(raw),
    });

  ctx.sqlite
    .prepare("DELETE FROM journal_entry_details WHERE entry_id = ? AND detail_type = 'manual'")
    .run(id);
  const insert = ctx.sqlite.prepare(
    `INSERT INTO journal_entry_details (
      source_id, detail_id, entry_id, account_source_id, account_name, account_number,
      account_type, sub_account_source_id, sub_account_name, sub_account_number,
      user_entered_date, name, description, detail_type, debit_amount, credit_amount, balance,
      currency_code, entry_json, raw_json
    ) VALUES (
      @sourceId, @sourceId, @entryId, @accountSourceId, @accountName, @accountNumber,
      @accountType, @subSourceId, @subName, @subNumber,
      @date, @name, @description, 'manual', @debit, @credit, @balance,
      @currency, @entryJson, @rawJson
    )
    ON CONFLICT(source_id) DO UPDATE SET
      entry_id = excluded.entry_id,
      account_source_id = excluded.account_source_id,
      account_name = excluded.account_name,
      account_number = excluded.account_number,
      account_type = excluded.account_type,
      sub_account_source_id = excluded.sub_account_source_id,
      sub_account_name = excluded.sub_account_name,
      sub_account_number = excluded.sub_account_number,
      user_entered_date = excluded.user_entered_date,
      name = excluded.name,
      description = excluded.description,
      detail_type = excluded.detail_type,
      debit_amount = excluded.debit_amount,
      credit_amount = excluded.credit_amount,
      balance = excluded.balance,
      currency_code = excluded.currency_code,
      entry_json = excluded.entry_json,
      raw_json = excluded.raw_json`,
  );
  lines.forEach((l, i) => {
    const detailId = `${id}-${i + 1}`;
    insert.run({
      sourceId: detailId,
      entryId: id,
      accountSourceId: l.account.sourceId,
      accountName: l.account.name,
      accountNumber: l.account.number,
      accountType: l.account.type,
      subSourceId: l.sub?.sourceId ?? null,
      subName: l.sub?.name ?? null,
      subNumber: l.sub?.number ?? null,
      date,
      name,
      description: l.description,
      debit: l.debitMinor ? fmt(l.debitMinor) : null,
      credit: l.creditMinor ? fmt(l.creditMinor) : null,
      balance: fmt(l.debitMinor - l.creditMinor),
      currency: code,
      entryJson: JSON.stringify({ id, entryid: id }),
      rawJson: JSON.stringify(details[i]),
    });
  });
}

/** A FreshBooks business role (`business_employee`, `business_admin`, ...) as a Freshbos role. */
export function teamRoleFor(value: unknown): RoleName {
  const name = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^business_/, "");
  const role = parseRoleName(name) ?? "employee";
  // The owner is the person who runs the import; nobody else comes in as an owner.
  return role === "owner" ? "admin" : role;
}

/**
 * Adds a FreshBooks team member as a Freshbos team member without access (status Invited, no
 * password, no invite sent). Skips the person running the import and anyone already on the team
 * (same email); a member imported earlier is left as it is, so changes made in Freshbos are kept.
 */
export function importTeamMember(ctx: ImportContext, raw: JsonRecord): void {
  const uuid = stringOrNull(raw.uuid ?? raw.id);
  const email = stringOrNull(raw.email)?.trim().toLowerCase();
  if (!uuid || !email) return;
  if (stringOrNull(raw.identity_id) === ctx.identity.userSourceId) return;
  const userSourceId = `fb-team-${uuid}`;
  const exists = ctx.sqlite
    .prepare("SELECT 1 FROM users WHERE source_id = ? OR LOWER(TRIM(email)) = ? LIMIT 1")
    .get(userSourceId, email);
  if (exists) return;

  const firstName = stringOrNull(raw.first_name)?.trim() || email.split("@")[0]!;
  const lastName = stringOrNull(raw.last_name)?.trim() ?? "";
  const role = teamRoleFor(raw.business_role_name ?? raw.role);
  const active = raw.active !== false;
  const status = active ? "Invited" : "Archived";
  const vis = active ? 0 : 1;
  const jobTitle = stringOrNull(raw.job_title) ?? undefined;
  const phone = stringOrNull(raw.phone_number) ?? "";
  const username = email
    .split("@")[0]!
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, "");
  const settings = ctx.sqlite
    .prepare("SELECT business_source_id AS id FROM business_settings LIMIT 1")
    .get() as { id: string | null } | undefined;
  const businessSourceId = settings?.id || ctx.identity.businessSourceId;
  const membershipSourceId = `fb-team-${uuid}`;
  const common = {
    username,
    email,
    phone,
    role,
    jobTitle,
    billableRate: 0,
    status,
    vis_state: vis,
    assignedProjectIds: [],
    clientAccess: null,
    clientAccessPending: true,
    freshbooks_team_member_uuid: uuid,
  };

  ctx.sqlite
    .prepare(
      `INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      userSourceId,
      crypto.randomUUID(),
      firstName,
      lastName,
      email,
      JSON.stringify({
        id: userSourceId,
        first_name: firstName,
        last_name: lastName,
        hasPassword: false,
        ...common,
      }),
    );
  ctx.sqlite
    .prepare(
      `INSERT INTO memberships (user_source_id, business_source_id, account_source_id, role, active, raw_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      userSourceId,
      businessSourceId,
      ctx.identity.accountSourceId,
      role,
      active ? 1 : 0,
      JSON.stringify({
        id: membershipSourceId,
        sourceId: membershipSourceId,
        user_source_id: userSourceId,
        business_source_id: businessSourceId,
        firstName,
        lastName,
        name: [firstName, lastName].filter(Boolean).join(" "),
        visibilityState: vis,
        active,
        customPermissions: null,
        ...common,
      }),
    );
}
