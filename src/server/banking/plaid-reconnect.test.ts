import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  addPlaidItemAccounts,
  configureBankingEnv,
  createPlaidLinkToken,
  exchangePlaidPublicToken,
  listPlaidItemAccounts,
  refreshPlaidItemAccounts,
  relinkPlaidConnection,
  syncBankConnection,
} from "../services/banking-service";
import { isCreditAccount } from "../../shared/bank-account-kind";
import { disconnectBankConnection, planBankConnectionRemoval } from "./connection-removal";

let sqlite: Database.Database;
let db: DatabaseClient;

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  sqlite
    .prepare(
      "INSERT INTO business_settings (business_source_id, company_name, base_currency, country, raw_json) VALUES ('b1', 'Acme Inc.', 'USD', 'US', '{}')",
    )
    .run();
  configureBankingEnv({
    SETTINGS_ENCRYPTION_KEY: "test-key",
    PLAID_CLIENT_ID: "client",
    PLAID_SECRET: "secret",
  });
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
  configureBankingEnv({});
});

const all = (sql: string) => sqlite.prepare(sql).all() as Array<Record<string, unknown>>;
const count = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;

/**
 * A fake Plaid where every public token is a new login (item) at the same bank: the same accounts
 * and transactions, under new account and transaction ids, as Plaid does for a second connection.
 */
function fakePlaid() {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let items = 0;
  const accounts = [
    { key: "chk", name: "Plaid Checking", mask: "0000", type: "depository", subtype: "checking" },
    { key: "cc", name: "Plaid Credit Card", mask: "3333", type: "credit", subtype: "credit card" },
    { key: "mtg", name: "Plaid Mortgage", mask: "8888", type: "loan", subtype: "mortgage" },
    { key: "ira", name: "Plaid IRA", mask: "5555", type: "investment", subtype: "ira" },
  ];
  const tokenItem = new Map<string, number>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      requests.push({ path, body });
      const item = tokenItem.get(String(body.access_token)) ?? 0;
      const id = (key: string) => `${key}-item${item}`;
      if (path === "/link/token/create") return Response.json({ link_token: "link-sandbox-1" });
      if (path === "/item/public_token/exchange") {
        items++;
        tokenItem.set(`access-${items}`, items);
        return Response.json({ access_token: `access-${items}`, item_id: `item${items}` });
      }
      if (path === "/item/get") return Response.json({ item: { institution_id: "ins_1" } });
      if (path === "/item/remove") return Response.json({});
      if (path === "/accounts/get")
        return Response.json({
          accounts: accounts.map((a) => ({
            account_id: id(a.key),
            name: a.name,
            mask: a.mask,
            type: a.type,
            subtype: a.subtype,
            balances: { current: 10, iso_currency_code: "USD" },
          })),
        });
      if (path === "/transactions/sync") {
        if (body.cursor) return Response.json({ added: [], removed: [], next_cursor: body.cursor });
        const tx = (n: number, key: string, amount: number, name: string) => ({
          transaction_id: `t${n}-item${item}`,
          account_id: id(key),
          date: "2026-12-0" + n,
          name,
          amount,
          iso_currency_code: "USD",
          pending: false,
        });
        return Response.json({
          added: [
            tx(1, "chk", 12.5, "Coffee Shop"),
            tx(2, "chk", 12.5, "Coffee Shop"),
            tx(3, "cc", 40, "Office Store"),
            tx(4, "mtg", 900, "Mortgage payment"),
          ],
          removed: [],
          next_cursor: "c1",
          has_more: false,
        });
      }
      return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
    }),
  );
  // The bank's accounts, so a test can open a new one (NEW_ACCOUNTS_AVAILABLE).
  return Object.assign(requests, { accounts });
}

describe("choosing accounts", () => {
  it("imports bank and card accounts by default; loans and investments can be added later", async () => {
    fakePlaid();
    const result = await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    expect(result.accounts.map((a) => [a.name, a.connectionSourceId !== null])).toEqual([
      ["Plaid Checking", true],
      ["Plaid Credit Card", true],
      ["Plaid Mortgage", false],
      ["Plaid IRA", false],
    ]);
    // The mortgage's transaction isn't filed under another account.
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(3);

    const listed = listPlaidItemAccounts(db, "plaid-chk-item1");
    expect(listed.accounts.filter((a) => !a.connectionSourceId).map((a) => a.name)).toEqual([
      "Plaid Mortgage",
      "Plaid IRA",
    ]);
    const added = await addPlaidItemAccounts(db, "plaid-chk-item1", ["mtg-item1"]);
    expect(added.added).toEqual(["plaid-mtg-item1"]);
    expect(
      all(
        "SELECT bank_connection_source_id AS c FROM bank_transactions WHERE source_id = 'plaid-tx-t4-item1'",
      ),
    ).toEqual([{ c: "plaid-mtg-item1" }]);
    // Nothing imported twice when the history is fetched again.
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(4);
    const mortgage = sqlite
      .prepare("SELECT account_type, raw_json FROM bank_connections WHERE source_id = ?")
      .get("plaid-mtg-item1") as { account_type: string; raw_json: string };
    expect(isCreditAccount(mortgage.account_type, JSON.parse(mortgage.raw_json))).toBe(true);
  });

  it("imports only the accounts picked in Plaid Link", async () => {
    fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1", accountIds: ["cc-item1"] });
    expect(all("SELECT source_id FROM bank_connections")).toEqual([
      { source_id: "plaid-cc-item1" },
    ]);
  });
});

describe("reconnecting the same bank", () => {
  it("reuses the accounts and doesn't duplicate transactions or expenses", async () => {
    const requests = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(3);
    expect(count("SELECT COUNT(*) AS n FROM expenses")).toBe(3);

    // Connected again as a new login (e.g. after disconnecting).
    await disconnectBankConnection(db, "plaid-chk-item1");
    const again = await exchangePlaidPublicToken(db, { publicToken: "public-2" });
    expect(again.accounts.filter((a) => a.reused).map((a) => a.connectionSourceId)).toEqual([
      "plaid-chk-item1",
      "plaid-cc-item1",
    ]);
    expect(count("SELECT COUNT(*) AS n FROM bank_connections")).toBe(2);
    expect(all("SELECT status FROM bank_connections")).toEqual([
      { status: "connected" },
      { status: "connected" },
    ]);
    // Both same-day coffees stay single, the card charge too.
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(3);
    expect(count("SELECT COUNT(*) AS n FROM expenses")).toBe(3);
    // The old login is revoked once nothing uses it.
    expect(requests.filter((r) => r.path === "/item/remove")).toHaveLength(1);
    // Syncs go on with the new login.
    await syncBankConnection(db, "plaid-cc-item1");
    expect(requests.at(-1)?.body.access_token).toBe("access-2");
  });

  it("opens Plaid Link in update mode for an account whose login needs attention", async () => {
    const requests = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    const token = await createPlaidLinkToken(db, { connectionSourceId: "plaid-chk-item1" });
    expect(token.updateMode).toBe(true);
    const sent = requests.filter((r) => r.path === "/link/token/create").at(-1)!.body;
    expect(sent.access_token).toBe("access-1");
    expect(sent.products).toBeUndefined();

    // A new connection (no account given) asks for transactions.
    await createPlaidLinkToken(db);
    const fresh = requests.filter((r) => r.path === "/link/token/create").at(-1)!.body;
    expect(fresh.products).toEqual(["transactions"]);
    expect(fresh.access_token).toBeUndefined();
  });
});

describe("reconnecting one disconnected account on a shared login", () => {
  it("uses update mode with the login's token and puts the account back on the same login", async () => {
    const requests = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    // The dialogs say the card keeps syncing on the login.
    expect(planBankConnectionRemoval(db, "plaid-chk-item1").otherAccountsOnLogin).toBe(1);
    // The card keeps syncing on the login, so Disconnect doesn't revoke it at Plaid.
    await disconnectBankConnection(db, "plaid-chk-item1");
    expect(planBankConnectionRemoval(db, "plaid-cc-item1").otherAccountsOnLogin).toBe(0);
    expect(requests.filter((r) => r.path === "/item/remove")).toHaveLength(0);

    const token = await createPlaidLinkToken(db, { connectionSourceId: "plaid-chk-item1" });
    expect(token.updateMode).toBe(true);
    const sent = requests.filter((r) => r.path === "/link/token/create").at(-1)!.body;
    expect(sent.access_token).toBe("access-1");
    expect(sent.products).toBeUndefined();

    // After Link succeeds, the account is on the same login again: no new item, no exchange.
    expect(await relinkPlaidConnection(db, "plaid-chk-item1")).toBe(true);
    expect(all("SELECT status FROM bank_connections WHERE source_id = 'plaid-chk-item1'")).toEqual([
      { status: "connected" },
    ]);
    await syncBankConnection(db, "plaid-chk-item1");
    expect(requests.filter((r) => r.path === "/item/public_token/exchange")).toHaveLength(1);
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(3);
  });

  it("needs a new Link once the login was revoked (the last account on it disconnected)", async () => {
    const requests = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    await disconnectBankConnection(db, "plaid-chk-item1");
    await disconnectBankConnection(db, "plaid-cc-item1");
    expect(requests.filter((r) => r.path === "/item/remove")).toHaveLength(1);
    const token = await createPlaidLinkToken(db, { connectionSourceId: "plaid-chk-item1" });
    expect(token.updateMode).toBe(false);
    expect(await relinkPlaidConnection(db, "plaid-chk-item1")).toBe(false);
  });
});

describe("new accounts at the bank (#340)", () => {
  const flagged = () =>
    all(
      "SELECT source_id AS id FROM bank_connections WHERE json_extract(raw_json, '$.newAccountsAvailable') IS NOT NULL ORDER BY source_id",
    ).map((r) => r.id);
  const flag = () =>
    sqlite
      .prepare(
        "UPDATE bank_connections SET raw_json = json_set(raw_json, '$.newAccountsAvailable', '2026-12-18T00:00:00Z')",
      )
      .run();

  it("opens Link update mode with account selection, lists the new account and clears the notice", async () => {
    const plaid = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    const token = await createPlaidLinkToken(db, {
      connectionSourceId: "plaid-chk-item1",
      accountSelection: true,
    });
    expect(token.updateMode).toBe(true);
    const sent = plaid.filter((r) => r.path === "/link/token/create").at(-1)!.body;
    expect(sent).toMatchObject({
      access_token: "access-1",
      update: { account_selection_enabled: true },
    });
    expect(sent.products).toBeUndefined();
    // A plain reconnect doesn't ask for account selection.
    await createPlaidLinkToken(db, { connectionSourceId: "plaid-chk-item1" });
    expect(
      plaid.filter((r) => r.path === "/link/token/create").at(-1)!.body.update,
    ).toBeUndefined();

    // The user opened a savings account and shared it in Link.
    flag();
    plaid.accounts.push({
      key: "sav",
      name: "Plaid Saving",
      mask: "1111",
      type: "depository",
      subtype: "savings",
    });
    const listed = await refreshPlaidItemAccounts(db, "plaid-chk-item1");
    expect(listed.accounts.filter((a) => !a.connectionSourceId).map((a) => a.name)).toEqual([
      "Plaid Mortgage",
      "Plaid IRA",
      "Plaid Saving",
    ]);
    expect(flagged()).toEqual([]);
    const added = await addPlaidItemAccounts(db, "plaid-chk-item1", ["sav-item1"]);
    expect(added.added).toEqual(["plaid-sav-item1"]);
  });

  it("clears the notice when accounts are added or it is dismissed", async () => {
    fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    flag();
    expect(flagged()).toEqual(["plaid-cc-item1", "plaid-chk-item1"]);
    await refreshPlaidItemAccounts(db, "plaid-cc-item1", { dismiss: true });
    expect(flagged()).toEqual([]);
    flag();
    await addPlaidItemAccounts(db, "plaid-chk-item1", ["mtg-item1"]);
    expect(flagged()).toEqual([]);
  });

  it("needs a connected login to choose accounts in Link", async () => {
    fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    await disconnectBankConnection(db, "plaid-chk-item1");
    await disconnectBankConnection(db, "plaid-cc-item1");
    await expect(
      createPlaidLinkToken(db, { connectionSourceId: "plaid-chk-item1", accountSelection: true }),
    ).rejects.toThrow(/Reconnect it first/);
  });
});

describe("unticking an imported account in Plaid Link (#351)", () => {
  const removedFlags = () =>
    all(
      "SELECT source_id AS id FROM bank_connections WHERE json_extract(raw_json, '$.removedAtBank') IS NOT NULL ORDER BY source_id",
    ).map((r) => r.id);

  it("marks it Removed at the bank login, stops syncing it clearly, and clears when shared again", async () => {
    const plaid = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    // The user unticked the credit card in Link's account selection.
    const card = plaid.accounts.splice(1, 1)[0]!;
    const listed = await refreshPlaidItemAccounts(db, "plaid-chk-item1");
    expect(listed.removedAtBank.map((a) => a.sourceId)).toEqual(["plaid-cc-item1"]);
    expect(removedFlags()).toEqual(["plaid-cc-item1"]);
    // It stays imported (history kept) and is not shown as a generic failure.
    expect(listed.accounts.find((a) => a.accountId === "cc-item1")?.connectionSourceId).toBe(
      "plaid-cc-item1",
    );
    await expect(syncBankConnection(db, "plaid-cc-item1")).rejects.toMatchObject({
      message: expect.stringMatching(/removed from the bank login/),
      status: 409,
    });
    const status = () =>
      (
        sqlite
          .prepare("SELECT status FROM bank_connections WHERE source_id = 'plaid-cc-item1'")
          .get() as {
          status: string;
        }
      ).status;
    expect(status()).toBe("connected");
    // The other account still syncs.
    await expect(syncBankConnection(db, "plaid-chk-item1")).resolves.toMatchObject({ ok: true });

    // Add it back: shared again in Link.
    plaid.accounts.splice(1, 0, card);
    const again = await refreshPlaidItemAccounts(db, "plaid-chk-item1");
    expect(again.removedAtBank).toEqual([]);
    expect(removedFlags()).toEqual([]);
  });

  it("Disconnect (keep history) clears the mark", async () => {
    const plaid = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    plaid.accounts.splice(1, 1);
    await refreshPlaidItemAccounts(db, "plaid-chk-item1");
    await disconnectBankConnection(db, "plaid-cc-item1");
    expect(removedFlags()).toEqual([]);
    expect(
      count(
        "SELECT COUNT(*) AS n FROM bank_transactions WHERE bank_connection_source_id = 'plaid-cc-item1'",
      ),
    ).toBe(1);
    // The login stays: the checking account keeps its access.
    expect(plaid.some((r) => r.path === "/item/remove")).toBe(false);
  });
});

describe("isCreditAccount", () => {
  it("treats loans of every kind as money owed", () => {
    for (const type of ["mortgage", "student", "auto", "home equity", "line of credit"])
      expect(isCreditAccount(type), type).toBe(true);
    expect(isCreditAccount("business", { plaidType: "loan" })).toBe(true);
    expect(isCreditAccount("checking")).toBe(false);
  });
});
