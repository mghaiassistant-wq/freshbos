import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { bankRefreshPendingAt } from "./bank-refresh";
import { handlePlaidWebhookEvent, verifyPlaidWebhook } from "./plaid-webhook";
import type { PlaidJwk } from "./plaid-webhook";

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

async function signer(kid: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const publicJwk: PlaidJwk & { kid: string; alg: string } = {
    kty: "EC",
    crv: "P-256",
    x: jwk.x!,
    y: jwk.y!,
    kid,
    alg: "ES256",
    expired_at: null,
  };
  async function sign(body: string, opts: { iat?: number; alg?: string; hashOf?: string } = {}) {
    const header = b64url(JSON.stringify({ alg: opts.alg ?? "ES256", kid, typ: "JWT" }));
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(opts.hashOf ?? body),
    );
    const payload = b64url(
      JSON.stringify({
        iat: opts.iat ?? Math.floor(Date.now() / 1000),
        request_body_sha256: Buffer.from(new Uint8Array(digest)).toString("hex"),
      }),
    );
    const sig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
  }
  return { publicJwk, sign };
}

describe("Plaid webhook verification", () => {
  it("accepts a genuine webhook and rejects tampered, old or wrongly signed ones", async () => {
    const { publicJwk, sign } = await signer("key-a");
    const getKey = async (kid: string) => (kid === "key-a" ? publicJwk : null);
    const body = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "X" }, null, 2);
    const token = await sign(body);
    expect(await verifyPlaidWebhook({ rawBody: body, token, getKey })).toBeNull();
    expect(await verifyPlaidWebhook({ rawBody: `${body} `, token, getKey })).toMatch(/body/);
    expect(await verifyPlaidWebhook({ rawBody: body, token: null, getKey })).toMatch(/header/);
    expect(
      await verifyPlaidWebhook({
        rawBody: body,
        token: await sign(body, { iat: Math.floor(Date.now() / 1000) - 600 }),
        getKey,
      }),
    ).toMatch(/too old/);
    expect(
      await verifyPlaidWebhook({
        rawBody: body,
        token: await sign(body, { alg: "HS256" }),
        getKey,
      }),
    ).toMatch(/algorithm/);
    const other = await signer("key-a");
    expect(
      await verifyPlaidWebhook({ rawBody: body, token: await other.sign(body), getKey }),
    ).toMatch(/signature/);
    expect(
      await verifyPlaidWebhook({
        rawBody: body,
        token,
        getKey: async () => ({ ...publicJwk, expired_at: 1 }),
      }),
    ).toMatch(/expired/);
  });
});

describe("Plaid webhook events", () => {
  let sqlite: Database.Database;
  let db: DatabaseClient;
  let events: Array<{ type: string; payload: Record<string, unknown> }>;
  const recordEvent = (type: string, _source: string, payload: Record<string, unknown>) =>
    events.push({ type, payload });

  beforeEach(() => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
    events = [];
    const synced = new Date(Date.now() - 60_000).toISOString();
    for (const [id, item] of [
      ["plaid-acc1", "item1"],
      ["plaid-acc2", "item1"],
      ["plaid-acc3", "item2"],
    ])
      sqlite
        .prepare(
          "INSERT INTO bank_connections (source_id, institution_name, account_name, status, last_synced_at, raw_json) VALUES (?, 'First Platypus Bank', ?, 'connected', ?, ?)",
        )
        .run(
          id,
          `Account ${id}`,
          synced,
          JSON.stringify({ provider: "plaid", itemId: item, plaidAccountId: id.slice(6) }),
        );
  });
  afterEach(() => sqlite.close());

  const rows = () =>
    sqlite
      .prepare(
        "SELECT source_id AS id, status, json_extract(raw_json, '$.connection_error.message') AS error, json_extract(raw_json, '$.connection_warning.message') AS warning, json_extract(raw_json, '$.syncRequestedAt') AS requested FROM bank_connections ORDER BY source_id",
      )
      .all() as Array<Record<string, string | null>>;

  it("SYNC_UPDATES_AVAILABLE makes the login's accounts due for a sync now", () => {
    const daily = bankRefreshPendingAt(db)!;
    expect(daily).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
    const result = handlePlaidWebhookEvent(
      { db, recordEvent },
      { webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item1" },
    );
    expect(result).toMatchObject({ action: "sync", accounts: 2 });
    expect(rows().map((r) => Boolean(r.requested))).toEqual([true, true, false]);
    expect(bankRefreshPendingAt(db)!).toBeLessThanOrEqual(Date.now());
    // A sync after the request makes it daily again.
    sqlite
      .prepare("UPDATE bank_connections SET last_synced_at = ?")
      .run(new Date(Date.now() + 1000).toISOString());
    expect(bankRefreshPendingAt(db)!).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
  });

  it("ITEM_LOGIN_REQUIRED and revoked access mark accounts Reconnect needed and tell the owners once", () => {
    const login = {
      webhook_type: "ITEM",
      webhook_code: "ERROR",
      item_id: "item1",
      error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "the login details changed" },
    };
    expect(handlePlaidWebhookEvent({ db, recordEvent }, login)).toMatchObject({
      action: "reconnect_needed",
      accounts: 2,
    });
    handlePlaidWebhookEvent({ db, recordEvent }, login);
    expect(rows().map((r) => [r.status, r.error])).toEqual([
      ["disconnected", "the login details changed"],
      ["disconnected", "the login details changed"],
      ["connected", null],
    ]);
    expect(events.filter((e) => e.type === "banking.connection_broken")).toHaveLength(2);

    // A transient error isn't a reason to reconnect.
    expect(
      handlePlaidWebhookEvent(
        { db, recordEvent },
        { ...login, item_id: "item2", error: { error_code: "INTERNAL_SERVER_ERROR" } },
      ),
    ).toMatchObject({ ignored: true });
    expect(
      handlePlaidWebhookEvent(
        { db, recordEvent },
        {
          webhook_type: "ITEM",
          webhook_code: "USER_ACCOUNT_REVOKED",
          item_id: "item2",
          account_id: "acc3",
        },
      ),
    ).toMatchObject({ action: "reconnect_needed", accounts: 1 });
    expect(rows()[2]!.status).toBe("disconnected");

    // LOGIN_REPAIRED: connected again and synced.
    handlePlaidWebhookEvent(
      { db, recordEvent },
      { webhook_type: "ITEM", webhook_code: "LOGIN_REPAIRED", item_id: "item1" },
    );
    expect(
      rows()
        .slice(0, 2)
        .map((r) => [r.status, r.error, Boolean(r.requested)]),
    ).toEqual([
      ["connected", null, true],
      ["connected", null, true],
    ]);
  });

  it("PENDING_EXPIRATION warns once and keeps syncing", () => {
    const expiring = {
      webhook_type: "ITEM",
      webhook_code: "PENDING_EXPIRATION",
      item_id: "item1",
      consent_expiration_time: "2027-01-05T00:00:00Z",
    };
    expect(handlePlaidWebhookEvent({ db, recordEvent }, expiring)).toMatchObject({
      action: "expiring",
    });
    handlePlaidWebhookEvent({ db, recordEvent }, expiring);
    expect(rows()[0]).toMatchObject({
      status: "connected",
      warning: expect.stringMatching(/2027-01-05/),
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ expiring: true });
  });

  it("ignores logins it doesn't know and webhooks it doesn't handle", () => {
    expect(
      handlePlaidWebhookEvent(
        { db, recordEvent },
        { webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "other" },
      ),
    ).toMatchObject({ ignored: true });
    expect(
      handlePlaidWebhookEvent(
        { db, recordEvent },
        { webhook_type: "ITEM", webhook_code: "WEBHOOK_UPDATE_ACKNOWLEDGED", item_id: "item1" },
      ),
    ).toMatchObject({ ignored: true });
  });

  it("NEW_ACCOUNTS_AVAILABLE marks the login's accounts so Banking offers them (#340)", () => {
    const flags = () =>
      (
        sqlite
          .prepare(
            "SELECT json_extract(raw_json, '$.newAccountsAvailable') AS at FROM bank_connections ORDER BY source_id",
          )
          .all() as Array<{ at: string | null }>
      ).map((r) => r.at);
    const event = {
      webhook_type: "ITEM",
      webhook_code: "NEW_ACCOUNTS_AVAILABLE",
      item_id: "item1",
    };
    expect(
      handlePlaidWebhookEvent({ db, recordEvent }, event, new Date("2026-12-18T10:00:00Z")),
    ).toMatchObject({ action: "new_accounts", accounts: 2 });
    // A repeat keeps the first time.
    handlePlaidWebhookEvent({ db, recordEvent }, event, new Date("2026-12-19T10:00:00Z"));
    expect(flags()).toEqual(["2026-12-18T10:00:00.000Z", "2026-12-18T10:00:00.000Z", null]);
    // Still syncing as before.
    expect(rows().map((r) => r.status)).toEqual(["connected", "connected", "connected"]);
  });
});

describe("POST /api/webhooks/plaid", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("verifies the JWT with Plaid's key, then queues the sync", async () => {
    const { publicJwk, sign } = await signer("key-http");
    const keyRequests: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/webhook_verification_key/get") {
          keyRequests.push(JSON.parse(String(init?.body)));
          return Response.json({ key: publicJwk, request_id: "r1" });
        }
        return Response.json({}, { status: 404 });
      }),
    );
    const alarms: number[] = [];
    const t = createTestApp(
      { vars: { PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret" } },
      { scheduleAlarm: (at) => void alarms.push(at) },
    );
    try {
      t.sqlite
        .prepare(
          "INSERT INTO bank_connections (source_id, status, last_synced_at, raw_json) VALUES ('plaid-acc1', 'connected', ?, ?)",
        )
        .run(
          new Date(Date.now() - 60_000).toISOString(),
          JSON.stringify({ provider: "plaid", itemId: "item1" }),
        );
      const body = JSON.stringify({
        webhook_type: "TRANSACTIONS",
        webhook_code: "SYNC_UPDATES_AVAILABLE",
        item_id: "item1",
        initial_update_complete: true,
        historical_update_complete: true,
        environment: "sandbox",
      });
      const post = (token: string | null) =>
        t.app.request("https://books.example.com/api/webhooks/plaid", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { "Plaid-Verification": token } : {}),
          },
          body,
        });
      expect((await post(null)).status).toBe(400);
      expect((await post(await sign(body, { hashOf: "{}" }))).status).toBe(400);
      const ok = await post(await sign(body));
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ action: "sync" });
      expect(keyRequests[0]).toMatchObject({ key_id: "key-http", client_id: "client" });
      expect(alarms.length).toBe(1);
      expect(
        t.sqlite
          .prepare("SELECT json_extract(raw_json, '$.syncRequestedAt') AS r FROM bank_connections")
          .get(),
      ).toEqual({ r: expect.any(String) });
    } finally {
      t.close();
    }
  });
});
