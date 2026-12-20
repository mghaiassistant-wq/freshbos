/**
 * The business side of sign-in (#290): a business Durable Object asks the directory
 * (./service.ts) who a request is and keeps its people's sign-in data there.
 *
 * On first contact the business registers itself and, once, copies the sign-in data that older
 * versions kept in its own database (Better Auth's tables, personal access tokens, reset and invite
 * links, Better Auth's secret) to the directory, keeping every id: nobody is signed out, passwords
 * and two-factor keep working, and connected apps' tokens stay valid. Those tables are then left
 * as they are (a rollback to the previous version still finds them), apart from a backup download
 * refreshing them from the directory so the file is complete (mirrorIdentity).
 *
 * For 30 days after the copy, a session or personal access token the directory doesn't know is
 * looked for in the old tables and copied over: it was made by the previous version during the
 * deploy.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { users } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { sha256Hex } from "../security/passwords";
import {
  getPrimaryBusiness,
  getTeamMemberByUserId,
  touchLastLogin,
} from "../services/auth-service";
import type { AppServices } from "../app-context";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import { getMeta } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import type { IdentityProfile, TokenPurpose } from "../services/auth-store";
import { setBusinessContext } from "../business-context";
import { IDENTITY_TABLES } from "./schema";
import type { IdentityTable } from "./schema";
import type {
  AuthenticateResult,
  CredentialMeta,
  DirectoryClient,
  IdentityRows,
  RequestInfo,
} from "./service";

/** Business #1's Durable Object name. Other businesses' objects are `business:<id>`. */
export const PRIMARY_DO_NAME = "primary";

/** The directory's Durable Object name. */
export const DIRECTORY_DO_NAME = "directory";

/** How long sessions and tokens made by the previous version are looked for in the old tables. */
export const LATE_CREDENTIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Rows per RPC while copying (Workers RPC carries at most 32 MiB). */
const IMPORT_PAGE_ROWS = 200;

/** Members who may sign in to the business as far as the directory is concerned. */
function memberIds(db: DatabaseClient): string[] {
  return db
    .select({ id: users.sourceId, rawJson: users.rawJson })
    .from(users)
    .all()
    .filter((u) => {
      const raw = (u.rawJson ?? {}) as Record<string, unknown>;
      return raw.status !== "Deleted";
    })
    .map((u) => u.id);
}

/** A member's name and email for the directory, from the business's `users` table. */
export function identityProfile(db: DatabaseClient, userId: string): IdentityProfile {
  const row = db
    .select({ firstName: users.firstName, lastName: users.lastName, email: users.email })
    .from(users)
    .where(eq(users.sourceId, userId))
    .get();
  return {
    name: [row?.firstName, row?.lastName].filter(Boolean).join(" ").trim(),
    email: row?.email ?? "",
    roleLabel: row ? (getTeamMemberByUserId(db, userId)?.roleLabel ?? null) : null,
  };
}

function tableExists(sqlite: SqliteDatabase, table: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/** Every identity row of the business's own (old) tables, a page at a time. */
function* legacyPages(sqlite: SqliteDatabase): Generator<IdentityRows> {
  for (const table of IDENTITY_TABLES) {
    if (!tableExists(sqlite, table)) continue;
    let after = 0;
    for (;;) {
      const rows = sqlite
        .prepare(`SELECT rowid AS _rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`)
        .all(after, IMPORT_PAGE_ROWS) as Array<Record<string, unknown>>;
      if (!rows.length) break;
      after = Number(rows.at(-1)!._rowid);
      yield { [table]: rows.map(({ _rowid, ...row }) => row) } as IdentityRows;
      if (rows.length < IMPORT_PAGE_ROWS) break;
    }
  }
}

type Deps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  directory: DirectoryClient;
  /** The business's Durable Object name (PRIMARY_DO_NAME). */
  doName?: string;
};

export type Registration = {
  businessId: string;
  identityImportedAt: string;
  /** Rows copied and skipped by this start's copy (null when the copy was done before). */
  imported: { added: number; skipped: number } | null;
};

/**
 * Registers the business with the directory and copies its sign-in data over the first time.
 * Safe to run again: the copy keeps what is already there.
 */
export async function registerWithDirectory(deps: Deps): Promise<Registration> {
  let name = "";
  try {
    name = getBusinessProfile(deps.db).name || getPrimaryBusiness(deps.db)?.name || "";
  } catch {
    // A database that can't say yet (no settings): the name is filled in on a later start.
  }
  const reg = await deps.directory.registerBusiness(deps.doName ?? PRIMARY_DO_NAME, name);
  if (reg.identityImportedAt)
    return {
      businessId: reg.businessId,
      identityImportedAt: reg.identityImportedAt,
      imported: null,
    };
  const imported = { added: 0, skipped: 0 };
  for (const page of legacyPages(deps.sqlite)) {
    const result = await deps.directory.importIdentity(reg.businessId, page);
    imported.added += result.added;
    imported.skipped += result.skipped;
  }
  const done = await deps.directory.finishIdentityImport(reg.businessId, {
    memberIds: memberIds(deps.db),
    secret: tableExists(deps.sqlite, "app_meta")
      ? getMeta(deps.sqlite, "better_auth_secret")
      : null,
  });
  if (imported.added || imported.skipped)
    console.log(
      `[${APP_NAME}] Copied sign-in data to the directory: ${imported.added} rows${imported.skipped ? `, ${imported.skipped} already there or skipped` : ""}.`,
    );
  return { businessId: reg.businessId, identityImportedAt: done.identityImportedAt, imported };
}

/** The old tables' rows for one person: user, password, two-factor. */
function legacyUserRows(sqlite: SqliteDatabase, userId: string): IdentityRows {
  const pick = (table: IdentityTable, column: string) =>
    tableExists(sqlite, table)
      ? (sqlite.prepare(`SELECT * FROM "${table}" WHERE "${column}" = ?`).all(userId) as Array<
          Record<string, unknown>
        >)
      : [];
  return {
    auth_user: pick("auth_user", "id"),
    auth_account: pick("auth_account", "user_id"),
    auth_two_factor: pick("auth_two_factor", "user_id"),
  };
}

/** A session or token made by the previous version after the copy, from the old tables. */
function lateCredentialRows(
  sqlite: SqliteDatabase,
  unknown: NonNullable<AuthenticateResult["unknown"]>,
): { rows: IdentityRows; userId: string } | null {
  if (unknown.kind === "session") {
    if (!tableExists(sqlite, "auth_session")) return null;
    const session = sqlite
      .prepare("SELECT * FROM auth_session WHERE token = ?")
      .get(unknown.token) as Record<string, unknown> | undefined;
    if (!session) return null;
    const userId = String(session.user_id);
    return { rows: { ...legacyUserRows(sqlite, userId), auth_session: [session] }, userId };
  }
  if (!tableExists(sqlite, "auth_api_tokens")) return null;
  const token = sqlite
    .prepare("SELECT * FROM auth_api_tokens WHERE token_hash = ?")
    .get(sha256Hex(unknown.token)) as Record<string, unknown> | undefined;
  if (!token) return null;
  const userId = String(token.user_source_id);
  return { rows: { ...legacyUserRows(sqlite, userId), auth_api_tokens: [token] }, userId };
}

/**
 * Writes the directory's current sign-in data of the business's members into the business's own
 * identity tables, so a backup file made from them is complete (Settings → Backups, `pnpm run
 * backup`). The previous version reads the same tables, so this also keeps a rollback current.
 */
export async function mirrorIdentity(deps: Deps & { businessId: string }): Promise<void> {
  const rows = await deps.directory.exportMembers(deps.businessId);
  const { sqlite } = deps;
  const columnsOf = (table: string) =>
    new Set(
      (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
  sqlite.transaction(() => {
    const userIds = (rows.auth_user ?? []).map((u) => String(u.id));
    for (const id of userIds) {
      sqlite.prepare("DELETE FROM auth_two_factor WHERE user_id = ?").run(id);
      sqlite.prepare("DELETE FROM auth_account WHERE user_id = ?").run(id);
      sqlite.prepare("DELETE FROM auth_api_tokens WHERE user_source_id = ?").run(id);
    }
    for (const table of [
      "auth_user",
      "auth_account",
      "auth_two_factor",
      "auth_api_tokens",
    ] as const) {
      const have = columnsOf(table);
      for (const source of rows[table] ?? []) {
        const row = Object.fromEntries(Object.entries(source).filter(([k]) => have.has(k)));
        const cols = Object.keys(row);
        const verb = table === "auth_user" ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
        sqlite
          .prepare(
            `${verb} INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          )
          .run(...cols.map((c) => row[c] as never));
      }
    }
  })();
}

/** After a backup file was restored: the directory takes the restored members' sign-in data. */
export async function pushRestoredIdentity(deps: Deps & { businessId: string }): Promise<void> {
  const { sqlite } = deps;
  const all = (table: string) =>
    tableExists(sqlite, table)
      ? (sqlite.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>)
      : [];
  await deps.directory.replaceMembers(
    deps.businessId,
    {
      auth_user: all("auth_user"),
      auth_account: all("auth_account"),
      auth_two_factor: all("auth_two_factor"),
      auth_api_tokens: all("auth_api_tokens"),
    },
    memberIds(deps.db),
  );
}

/** The business's sign-in calls, with its id and its members' profiles filled in. */
export function createIdentity(deps: Deps) {
  let ready: Promise<Registration> | null = null;
  const registration = (): Promise<Registration> => {
    ready ??= registerWithDirectory(deps).then(
      (reg) => {
        const context = {
          businessId: reg.businessId,
          primary: (deps.doName ?? PRIMARY_DO_NAME) === PRIMARY_DO_NAME,
        };
        // Both handles: helpers get one or the other.
        setBusinessContext(deps.sqlite, context);
        setBusinessContext(deps.db, context);
        return reg;
      },
      (err) => {
        ready = null;
        throw err;
      },
    );
    return ready;
  };
  const businessId = async () => (await registration()).businessId;
  const dir = deps.directory;
  const profile = (userId: string) => identityProfile(deps.db, userId);

  return {
    directory: dir,
    registration,
    businessId,

    /**
     * Who the request is (in this business), or null. A session or token the directory doesn't know
     * is looked for in the old tables for 30 days after the copy (see the file comment).
     */
    async authenticate(meta: CredentialMeta): Promise<AuthenticateResult> {
      const reg = await registration();
      const first = await dir.authenticate(reg.businessId, meta);
      if (!first.unknown) return first;
      if (Date.now() - Date.parse(reg.identityImportedAt) > LATE_CREDENTIAL_WINDOW_MS) return first;
      const late = lateCredentialRows(deps.sqlite, first.unknown);
      if (!late) return first;
      const ids = memberIds(deps.db).filter((id) => id === late.userId);
      await dir.importLateCredential(reg.businessId, late.rows, ids);
      return dir.authenticate(reg.businessId, meta);
    },
    async startSession(userId: string, userAgent: string | null) {
      return dir.startSession(await businessId(), userId, profile(userId), userAgent);
    },
    async signIn(userId: string, password: string, request: RequestInfo) {
      return dir.signIn(await businessId(), userId, profile(userId), password, request);
    },
    logout: (raw: string) => dir.logout(raw),
    verifyPassword: (userId: string, password: string) => dir.verifyPassword(userId, password),
    hasCredential: (userId: string) => dir.hasCredential(userId),
    hasTwoFactor: (userId: string) => dir.hasTwoFactor(userId),
    usersWithCredentials: (userIds: string[]) => dir.usersWithCredentials(userIds),
    async setPassword(
      userId: string,
      password: string,
      opts: { revokeSessions: boolean; keepToken?: string | null },
    ) {
      return dir.setPassword(await businessId(), userId, profile(userId), password, opts);
    },
    revokeSessions: (userId: string, exceptToken: string | null = null) =>
      dir.revokeSessions(userId, exceptToken),
    createUserToken: (userId: string, purpose: TokenPurpose) =>
      dir.createUserToken(userId, purpose),
    peekUserToken: (token: string) => dir.peekUserToken(token),
    consumeUserToken: (token: string) => dir.consumeUserToken(token),
    async createApiToken(
      userId: string,
      opts: { name: string; readOnly?: boolean; expiresInDays?: number | null },
    ) {
      return dir.createApiToken(await businessId(), userId, opts);
    },
    async listApiTokens(userId: string) {
      return dir.listApiTokens(await businessId(), userId);
    },
    async revokeApiToken(userId: string, id: string) {
      return dir.revokeApiToken(await businessId(), userId, id);
    },
    async cutAccess(userId: string) {
      return dir.cutAccess(await businessId(), userId);
    },
    async revokeApiTokens(userId: string) {
      return dir.revokeApiTokens(await businessId(), userId);
    },
    async listConnectedApps(userId: string) {
      return dir.listConnectedApps(await businessId(), userId);
    },
    async disconnectConsent(userId: string, consentId: string) {
      return dir.disconnectConsent(await businessId(), userId, consentId);
    },
    async disconnectAllApps(userId: string) {
      return dir.disconnectAllApps(await businessId(), userId);
    },
    async removeMember(userId: string) {
      return dir.removeMember(await businessId(), userId);
    },
    verifyTwoFactorCode: (request: RequestInfo, code: string) =>
      dir.verifyTwoFactorCode(request, code),
    authRequest: (request: Parameters<DirectoryClient["authRequest"]>[0]) =>
      dir.authRequest(request),
    // One login, several businesses (#290 stage 4).
    findUserByEmail: (email: string) => dir.findUserByEmail(email),
    listBusinessesOf: (userId: string) => dir.listBusinessesOf(userId),
    nameOf: (userId: string) => dir.nameOf(userId),
    noteInviteEmailed: (token: string, email: string) => dir.noteInviteEmailed(token, email),
    async inviteMember(userId: string, roleLabel: string | null) {
      return dir.inviteMember(await businessId(), userId, roleLabel);
    },
    async setMembershipRole(userId: string, roleLabel: string | null) {
      return dir.setMembershipRole(await businessId(), userId, roleLabel);
    },
    async acceptInvitation(userId: string) {
      return dir.acceptInvitation(await businessId(), userId);
    },
    async declineInvitation(userId: string) {
      return dir.declineInvitation(await businessId(), userId);
    },
    async touchMembership(userId: string, roleLabel: string | null) {
      return dir.touchMembership(await businessId(), userId, roleLabel);
    },
    whoIs: (meta: CredentialMeta) => dir.whoIs(meta),
    isEmailVerified: (userId: string) => dir.isEmailVerified(userId),
    rateLimit: (key: string, limit: number, windowMs: number) =>
      dir.rateLimit(key, limit, windowMs),
    rateLimitReached: (key: string, limit: number) => dir.rateLimitReached(key, limit),
    resetRateLimit: (key: string) => dir.resetRateLimit(key),
    startEmailVerification: (userId: string) => dir.startEmailVerification(userId),
    confirmEmailVerification: (token: string) => dir.confirmEmailVerification(token),
    startEmailChange: (userId: string, newEmail: string) => dir.startEmailChange(userId, newEmail),
    confirmEmailChange: (token: string) => dir.confirmEmailChange(token),
    loginEmailOf: (userId: string) => dir.loginEmailOf(userId),
    async hasEstablishedLogin(userId: string) {
      return dir.hasEstablishedLogin(await businessId(), userId);
    },
    profileOf: (userId: string) => dir.profileOf(userId),
    updateProfile: (userId: string, profile: Parameters<DirectoryClient["updateProfile"]>[1]) =>
      dir.updateProfile(userId, profile),
    async otherBusinessesOf(userId: string) {
      return dir.otherBusinessesOf(userId, await businessId());
    },
    signInAnywhere: (
      email: string,
      password: string,
      request: RequestInfo,
      excludeBusinessId: string | null = null,
    ) => dir.signInAnywhere(email, password, request, excludeBusinessId),
    /** A new business, with `userId` (an owner here) as its first member. */
    async createBusiness(userId: string, name: string) {
      const created = await dir.createBusiness(name);
      // Its owner there, whatever their role here.
      await dir.ensureMember(created.businessId, userId, {
        ...profile(userId),
        roleLabel: "Owner",
      });
      return created;
    },
    async mirrorForBackup() {
      return mirrorIdentity({ ...deps, businessId: await businessId() });
    },
    async afterRestore() {
      return pushRestoredIdentity({ ...deps, businessId: await businessId() });
    },
  };
}

export type Identity = ReturnType<typeof createIdentity>;

/**
 * A Better Auth request (/api/auth/*, OAuth discovery) for this business: run in the directory, then
 * its audit events recorded here (Reports → Audit Log), and a sign-in finished there (two-factor)
 * noted on the member.
 */
export async function forwardAuthRequest(
  services: Pick<AppServices, "identity" | "recordEvent" | "db">,
  request: SerializedRequest,
): Promise<SerializedResponse> {
  const { response, events } = await services.identity.authRequest(request);
  for (const event of events) {
    services.recordEvent(event.type, event.source, event.payload);
    const userId = event.payload.userSourceId;
    if (event.type === "auth.login" && typeof userId === "string")
      touchLastLogin(services.db, userId);
  }
  return response;
}
