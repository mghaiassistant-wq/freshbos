/**
 * Agreement notifications (#407): owners get an email (and a push) when a signer signs or declines,
 * when the countersignature is needed and when the agreement is completed, behind the
 * "agreementActivity" switch in Settings → Notifications; webhooks can subscribe to
 * agreement.signed, agreement.declined and agreement.completed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { normalizeWebhookEvents } from "../../shared/webhook-events";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { createTypedResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let clientId = "";
let sends: Array<{ to: string[]; subject: string; text: string }>;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  sends = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  clientId = String(
    (
      createTypedResource(t.db, "clients", {
        organization: "Globex Corp",
        firstName: "Sam",
        email: "sam@example.com",
      }) as Record<string, unknown>
    ).sourceId,
  );
});

afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

function tokenFor(email: string): string {
  const mail = [...sends].reverse().find((s) => s.to.includes(email) && s.text.includes("/sign/"));
  const m = mail ? /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text) : null;
  if (!m) throw new Error(`No signing link sent to ${email}`);
  return m[1];
}

async function sent(body: Record<string, unknown> = {}) {
  t.setCookie(owner);
  const created = await t.request("POST", "/api/agreements", {
    title: "Services agreement",
    bodyHtml: "<p>Globex Corp hires Acme Inc.</p>",
    clientSourceId: clientId,
    signers: [
      { name: "Sam Client", email: "sam@example.com" },
      { name: "Pat Partner", email: "pat@example.com" },
    ],
    ...body,
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const id = created.json.data.sourceId as string;
  const res = await t.request("POST", `/api/agreements/${id}/send`, {});
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.data as Record<string, any>;
}

const sign = (token: string, name: string) =>
  t.request("POST", `/api/public/agreements/${token}/sign`, {
    signature: { type: "typed", text: name },
    consent: true,
  });

/** Delivers the notification outbox and returns the owner emails it sent. */
async function ownerMails() {
  sends.length = 0;
  await deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  return sends.filter((s) => s.to.includes(TEST_OWNER.email));
}

describe("agreement notifications", () => {
  it("emails the owner when a signer signs and when the countersignature is needed, not after they countersign", async () => {
    const a = await sent({ requiresCountersign: true });
    const link = `https://books.example.com/agreements/${a.sourceId}`;
    const sam = tokenFor("sam@example.com");
    const pat = tokenFor("pat@example.com");
    t.setCookie("");

    expect((await sign(sam, "Sam Client")).status).toBe(200);
    let mails = await ownerMails();
    expect(mails.map((m) => m.subject)).toEqual([
      `Sam Client signed agreement ${a.agreementNumber} ("Services agreement")`,
    ]);
    expect(mails[0].text).toContain("1 more signer has still to sign.");
    expect(mails[0].text).toContain(`View the agreement: ${link}`);
    expect(mails[0].text).toContain(
      '"An agreement is signed, declined or needs your countersignature"',
    );

    // The last signature: "needs your countersignature" says it, not a second "signed".
    expect((await sign(pat, "Pat Partner")).status).toBe(200);
    mails = await ownerMails();
    expect(mails.map((m) => m.subject)).toEqual([
      `Agreement ${a.agreementNumber} ("Services agreement") needs your countersignature`,
    ]);
    expect(mails[0].text).toContain(link);

    t.setCookie(owner);
    const cs = await t.request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Jane Doe" },
      consent: true,
    });
    expect(cs.status, JSON.stringify(cs.json)).toBe(200);
    // The owner who countersigned it last isn't emailed that it's signed: they just did it.
    mails = await ownerMails();
    expect(mails.map((m) => m.subject)).toEqual([]);
  });

  it("emails the owner when the last signer completes it", async () => {
    const a = await sent();
    const sam = tokenFor("sam@example.com");
    const pat = tokenFor("pat@example.com");
    t.setCookie("");
    expect((await sign(sam, "Sam Client")).status).toBe(200);
    await ownerMails();
    expect((await sign(pat, "Pat Partner")).status).toBe(200);
    const mails = await ownerMails();
    expect(mails.map((m) => m.subject)).toEqual([
      `Agreement ${a.agreementNumber} ("Services agreement") is signed`,
    ]);
  });

  it("emails the owner the decline reason", async () => {
    const a = await sent();
    t.setCookie("");
    const res = await t.request(
      "POST",
      `/api/public/agreements/${tokenFor("pat@example.com")}/decline`,
      { reason: "The start date doesn't work for us." },
    );
    expect(res.status).toBe(200);
    const mails = await ownerMails();
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe(
      `Pat Partner declined agreement ${a.agreementNumber} ("Services agreement")`,
    );
    expect(mails[0].text).toContain("> The start date doesn't work for us.");
    expect(mails[0].text).toContain(`https://books.example.com/agreements/${a.sourceId}`);
  });

  it("sends nothing when the agreement switch is off", async () => {
    writeSettingsSection(t.db, "notifications", { agreementActivity: false });
    await sent();
    t.setCookie("");
    expect((await sign(tokenFor("sam@example.com"), "Sam Client")).status).toBe(200);
    expect((await sign(tokenFor("pat@example.com"), "Pat Partner")).status).toBe(200);
    expect(await ownerMails()).toHaveLength(0);
    const queued = t.sqlite
      .prepare("SELECT count(*) AS n FROM notification_emails WHERE kind LIKE 'agreement%'")
      .get() as { n: number };
    expect(queued.n).toBe(0);
  });
});

describe("agreement webhooks", () => {
  it("lists the agreement events and expands the `agreement` shorthand", () => {
    expect(normalizeWebhookEvents(["agreement"]).events).toEqual([
      "agreement.signed",
      "agreement.declined",
      "agreement.completed",
    ]);
    expect(normalizeWebhookEvents(["*"]).events).toContain("agreement.completed");
    expect(normalizeWebhookEvents(["agreement.create"]).unknown).toEqual(["agreement.create"]);
  });

  it("queues agreement.signed, agreement.declined and agreement.completed with the agreement and its signers", async () => {
    t.setCookie(owner);
    const hook = await t.request("POST", "/api/integrations/webhooks", {
      url: "https://hooks.example.com/freshbos",
      events: ["agreement"],
    });
    expect(hook.status, JSON.stringify(hook.json)).toBe(201);

    const a = await sent();
    t.setCookie("");
    expect((await sign(tokenFor("sam@example.com"), "Sam Client")).status).toBe(200);
    expect((await sign(tokenFor("pat@example.com"), "Pat Partner")).status).toBe(200);
    const b = await sent({ title: "Second agreement" });
    t.setCookie("");
    await t.request("POST", `/api/public/agreements/${tokenFor("sam@example.com")}/decline`, {
      reason: "Not now",
    });

    const rows = t.sqlite
      .prepare("SELECT event_name, object_id, payload FROM webhook_deliveries ORDER BY id")
      .all() as Array<{ event_name: string; object_id: string; payload: string }>;
    expect(rows.map((r) => `${r.event_name}:${r.object_id}`)).toEqual([
      `agreement.signed:${a.sourceId}`,
      `agreement.signed:${a.sourceId}`,
      `agreement.completed:${a.sourceId}`,
      `agreement.declined:${b.sourceId}`,
    ]);
    const completed = JSON.parse(rows[2].payload);
    expect(completed).toMatchObject({
      name: "agreement.completed",
      object: "agreement",
      action: "completed",
      data: { sourceId: a.sourceId, status: "completed", clientSourceId: clientId },
    });
    expect(completed.data.signers.map((s: any) => [s.email, s.status])).toEqual([
      ["sam@example.com", "signed"],
      ["pat@example.com", "signed"],
    ]);
    // No text, signature images, IP addresses or signing links in the payload.
    expect(completed.data.contentHtml).toBeUndefined();
    expect(rows[2].payload).not.toContain("/sign/");
    expect(completed.data.signers[0].ip).toBeUndefined();
    const declined = JSON.parse(rows[3].payload);
    expect(declined.data.signers[0]).toMatchObject({
      status: "declined",
      declineReason: "Not now",
    });
  });
});
