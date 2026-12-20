/**
 * Security: invite and password reset emails carry a one-time link that sets the account's
 * password. Sent Emails must never hold that link, and only owners see those emails at all.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { migrateDatabase, MIGRATIONS } from "../../db/migrations";
import { LINK_REMOVED, storedEmailBody } from "../../shared/account-emails";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  configureEmailBinding(null);
});

const SECRET = /reset=|#token=/;

async function setup() {
  const deferred: Promise<unknown>[] = [];
  t = createTestApp({}, { defer: (p) => void deferred.push(p) });
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<{ to: unknown; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sent.push({ to: m.to, text: m.text });
      return { messageId: `<m${sent.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  return { t, owner: t.getCookie(), sent, deferred };
}

async function join(app: App, sent: Array<{ text: string }>, role: string, email: string) {
  const res = await app.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  const before = app.getCookie();
  app.setCookie("");
  // Emailed, so not in the answer: the link is in the invite email (Sent Emails keeps it out).
  expect(res.json.inviteUrl).toBeUndefined();
  const link = /\/login\?reset=([^&\s]+)/.exec(sent.at(-1)!.text)!;
  const token = decodeURIComponent(link[1]!);
  const done = await app.request("POST", "/api/auth/reset-password", {
    token,
    password: `pw-${crypto.randomUUID()}`,
  });
  expect(done.status).toBe(200);
  const cookie = app.getCookie();
  app.setCookie(before);
  return { member: res.json.data, cookie };
}

describe("account emails in Sent Emails", () => {
  it("are stored without their one-time link, and only owners see them", async () => {
    const { t, owner, sent, deferred } = await setup();
    const manager = await join(t, sent, "manager", "manager@example.com");
    const accountant = await join(t, sent, "accountant", "accountant@example.com");

    // An admin invite that hasn't been accepted, a reset sent by the owner, and the owner's own
    // Forgot password: each emails a link that would sign someone in.
    const victim = await t.request("POST", "/api/team-members", {
      firstName: "Avery",
      email: "victim@example.com",
      role: "admin",
    });
    expect(victim.status).toBe(201);
    expect(
      (
        await t.request(
          "POST",
          `/api/team-members/${accountant.member.userSourceId}/reset-password`,
        )
      ).status,
    ).toBe(200);
    t.setCookie("");
    expect(
      (await t.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email })).status,
    ).toBe(200);
    await Promise.all(deferred);
    t.setCookie(owner);

    // The emails themselves did carry the links.
    expect(sent.filter((m) => SECRET.test(m.text)).length).toBeGreaterThanOrEqual(5);

    // The stored copies don't.
    const rows = t.sqlite
      .prepare("SELECT entity_type, body, raw_json FROM sent_emails")
      .all() as Array<{ entity_type: string; body: string; raw_json: string }>;
    const account = rows.filter((r) =>
      ["team_invite", "auth_password_reset"].includes(r.entity_type),
    );
    expect(account.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      expect(row.body).not.toMatch(SECRET);
      expect(row.raw_json).not.toMatch(SECRET);
    }
    for (const row of account) expect(row.body).toContain(LINK_REMOVED);

    // The owner sees them (without the link).
    const ownerList = (await t.request("GET", "/api/emails")).json.data as Array<{
      entityType: string;
    }>;
    expect(ownerList.some((e) => e.entityType === "team_invite")).toBe(true);
    expect(ownerList.some((e) => e.entityType === "auth_password_reset")).toBe(true);

    const anInvite = t.sqlite
      .prepare("SELECT source_id FROM sent_emails WHERE entity_type = 'team_invite' LIMIT 1")
      .get() as { source_id: string };

    for (const { cookie } of [manager, accountant]) {
      t.setCookie(cookie);
      const emails = await t.request("GET", "/api/emails?limit=50");
      expect(emails.status).toBe(200);
      expect(JSON.stringify(emails.json)).not.toMatch(SECRET);
      expect(
        (emails.json.data as Array<{ entityType: string }>).filter((e) =>
          ["team_invite", "auth_password_reset"].includes(e.entityType),
        ),
      ).toEqual([]);
      const searched = await t.request("GET", "/api/emails?q=password");
      expect(searched.json.data).toEqual([]);

      const resources = await t.request("GET", "/api/resources/sentEmails");
      expect(resources.status).toBe(200);
      expect(resources.json.data).toEqual([]);
      expect(
        (await t.request("GET", `/api/resources/sentEmails/${anInvite.source_id}`)).status,
      ).toBe(404);

      const viaMcp = await t.request(
        "POST",
        "/api/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_resources", arguments: { resource: "sentEmails" } },
        },
        { Accept: "application/json, text/event-stream" },
      );
      const text = JSON.stringify(viaMcp.json);
      expect(text).not.toMatch(SECRET);
      expect(text).not.toContain("victim@example.com");

      // Can't send one either (it would hide from everyone but owners).
      const spoof = await t.request("POST", "/api/emails/send", {
        entityType: "team_invite",
        toEmail: "someone@example.com",
        subject: "Hi",
        body: "Hi",
      });
      expect([400, 403]).toContain(spoof.status);
    }
  });
});

describe("storedEmailBody", () => {
  it("removes sign-in links but keeps document links", () => {
    expect(
      storedEmailBody(
        "team_invite",
        "Set it here:\n\nhttps://books.example.com/login?reset=abc_DEF-123&invite=1\n\nThanks",
      ),
    ).toBe(`Set it here:\n\n${LINK_REMOVED}\n\nThanks`);
    expect(
      storedEmailBody("client_portal_invite", "Open https://x.example.com/portal#token=q1"),
    ).toBe(`Open ${LINK_REMOVED}`);
    expect(storedEmailBody("auth_magic_link", "Use https://x.example.com/m?code=123456 now")).toBe(
      `Use ${LINK_REMOVED} now`,
    );
    const invoice = "View it: https://books.example.com/view/invoice/tok123";
    expect(storedEmailBody("invoice", invoice)).toBe(invoice);
    expect(storedEmailBody("custom", "Go to https://books.example.com/login?reset=zzz")).toBe(
      `Go to ${LINK_REMOVED}`,
    );
  });
});

describe("migration 33", () => {
  it("redacts links in account emails stored before the fix", async () => {
    const { t } = await setup();
    const insert = t.sqlite.prepare(
      "INSERT INTO sent_emails (source_id, entity_type, body, raw_json) VALUES (?, ?, ?, ?)",
    );
    insert.run(
      "old-invite",
      "team_invite",
      "Sign in: https://books.example.com/login?reset=OLDTOKEN&invite=1",
      "{}",
    );
    insert.run(
      "old-reset",
      "auth_password_reset",
      "Reset: https://books.example.com/login?reset=OLDRESET",
      "{}",
    );
    insert.run("old-invoice", "invoice", "View https://books.example.com/view/invoice/k1", "{}");
    t.sqlite.prepare("DELETE FROM schema_migrations WHERE id = 33").run();
    expect(MIGRATIONS.some((m) => m.id === 33)).toBe(true);
    expect(migrateDatabase(t.sqlite)).toEqual(["33_redact_account_email_links"]);
    const body = (id: string) =>
      (
        t.sqlite.prepare("SELECT body FROM sent_emails WHERE source_id = ?").get(id) as {
          body: string;
        }
      ).body;
    expect(body("old-invite")).toBe(`Sign in: ${LINK_REMOVED}`);
    expect(body("old-reset")).toBe(`Reset: ${LINK_REMOVED}`);
    expect(body("old-invoice")).toBe("View https://books.example.com/view/invoice/k1");
  });
});
