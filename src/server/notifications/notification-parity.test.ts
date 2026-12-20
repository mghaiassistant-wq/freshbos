/**
 * FreshBooks-parity notifications: admins' own switches (#569), not viewed after a week / now
 * overdue / Send a thank you (#570), team members told about their projects (#571), a declined
 * online payment (#572), and the bell's red count cleared on every device (#595).
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, SESSION_COOKIE_NAME } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { runDocumentAlertsStep } from "./document-alerts";
import { listNotificationEmails } from "./notification-emails";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

type Item = {
  type: string;
  title: string;
  message: string;
  linkUrl: string;
  action: { label: string; linkUrl: string } | null;
  read: boolean;
};

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  writeSettingsSection(t.db, "payments", { stripe: true });
  const binding: EmailBinding = {
    send: vi.fn(async () => ({ messageId: "<m@example.com>" })),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const member = (role: string, extra: Record<string, unknown> = {}) => {
    const m = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role, ...extra },
      { status: "Active" },
    );
    const cookie = t.sessionCookie(m.userSourceId);
    return { ...m, cookie };
  };
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c-acme",
      organization: "Acme Inc.",
      email: "ap@example.com",
      currencyCode: "USD",
      rawJson: {},
    })
    .run();
  const as = async (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => {
    t.setCookie(cookie);
    return t.request(method, path, body, headers);
  };
  const bell = async (cookie: string) => {
    const res = await as(cookie, "GET", "/api/notifications");
    expect(res.status).toBe(200);
    return res.json as { data: Item[]; unreadCount: number; unseenCount: number; seenAt: string };
  };
  const emailsTo = (address: string) =>
    listNotificationEmails(t.db).filter((e) => e.toEmail === address);
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const invoice = (values: Partial<typeof schema.invoices.$inferInsert> = {}) =>
    t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-1",
        invoiceNumber: "0042",
        clientSourceId: "c-acme",
        organization: "Acme Inc.",
        status: "sent",
        displayStatus: "sent",
        currencyCode: "USD",
        amount: "500.00",
        outstanding: "500.00",
        paidAmount: "0",
        rawJson: {},
        ...values,
      })
      .run();
  return { t, ownerCookie, member, as, bell, emailsTo, webhook, invoice };
}

const paid = {
  invoiceSourceId: "inv-1",
  invoiceNumber: "0042",
  organization: "Acme Inc.",
  amount: "500.00",
  currencyCode: "USD",
};

describe("admins' own notifications (#569)", () => {
  it("emails admins too, each by their own switches", async () => {
    const { t, member, as, emailsTo, invoice } = await setup();
    invoice();
    const admin = member("admin");
    const off = await as(admin.cookie, "PUT", "/api/notifications/preferences", {
      invoicePaid: false,
    });
    expect(off.status).toBe(200);
    expect(off.json.settings.invoicePaid).toBe(false);
    expect(off.json.ownerEvents).toBe(true);

    t.services.recordEvent("invoice.paid", "stripe-webhook", paid);
    expect(emailsTo(TEST_OWNER.email)).toHaveLength(1);
    expect(emailsTo("admin@example.com")).toHaveLength(0);

    t.services.recordEvent("estimate.accepted", "public-portal", { estimateSourceId: "none" });
    t.services.recordEvent("invoice.viewed", "public-portal", { invoiceSourceId: "inv-1" });
    // "A client views an invoice" is off for everyone by default; the admin turns theirs on.
    await as(admin.cookie, "PUT", "/api/notifications/preferences", { invoiceViewed: true });
    t.services.recordEvent("invoice.viewed", "public-portal", { invoiceSourceId: "inv-1" });
    expect(emailsTo("admin@example.com").map((e) => e.kind)).toEqual(["invoice_viewed"]);
    expect(emailsTo(TEST_OWNER.email).map((e) => e.kind)).not.toContain("invoice_viewed");

    const push = await as(admin.cookie, "GET", "/api/auth/push");
    expect(push.json.receivesEvents).toBe(true);
  });

  it("lets other members change only their project switches", async () => {
    const { member, as } = await setup();
    const employee = member("employee");
    const mine = await as(employee.cookie, "GET", "/api/notifications/preferences");
    expect(mine.json.ownerEvents).toBe(false);
    expect(Object.keys(mine.json.settings).sort()).toEqual(["enabled", "projectActivity"]);
    expect(
      (await as(employee.cookie, "PUT", "/api/notifications/preferences", { invoicePaid: true }))
        .status,
    ).toBe(400);
    expect(
      (
        await as(employee.cookie, "PUT", "/api/notifications/preferences", {
          projectActivity: false,
        })
      ).json.settings.projectActivity,
    ).toBe(false);
  });
});

describe("bell opened (#595)", () => {
  it("keeps the red count cleared on every device", async () => {
    const { t, ownerCookie, bell, as, invoice } = await setup();
    invoice();
    t.services.recordEvent("invoice.paid", "stripe-webhook", paid);
    const before = await bell(ownerCookie);
    expect(before.unseenCount).toBe(1);
    expect(before.seenAt).toBe("");
    const latest = before.data[0];
    expect(
      (await as(ownerCookie, "POST", "/api/notifications/seen", { at: "2001-01-01T00:00:00Z" }))
        .status,
    ).toBe(200);
    expect((await bell(ownerCookie)).unseenCount).toBe(1);
    await as(ownerCookie, "POST", "/api/notifications/seen", {});
    const after = await bell(ownerCookie);
    expect(after.unseenCount).toBe(0);
    // Still unread (bold) until clicked.
    expect(after.data.find((i) => i.title === latest.title)?.read).toBe(false);
  });
});

describe("not viewed, overdue and thank you (#570)", () => {
  const now = new Date("2027-03-10T15:00:00Z");

  it("tells the owner once about a document not viewed a week after it was sent", async () => {
    const { t, ownerCookie, bell, emailsTo, invoice } = await setup();
    invoice();
    invoice({ sourceId: "inv-2", invoiceNumber: "0043", displayStatus: "viewed" });
    const sent = (id: string, at: string, entity = "invoice") =>
      t.db
        .insert(schema.sentEmails)
        .values({
          sourceId: `se-${id}-${at}`,
          entityType: entity,
          entitySourceId: id,
          clientSourceId: "c-acme",
          toEmail: "ap@example.com",
          status: "sent",
          sentAt: at,
          rawJson: {},
        })
        .run();
    sent("inv-1", "2027-03-02T10:00:00Z");
    sent("inv-2", "2027-03-02T10:00:00Z");
    t.db
      .insert(schema.estimates)
      .values({
        sourceId: "est-1",
        estimateNumber: "E-7",
        clientSourceId: "c-acme",
        organization: "Acme Inc.",
        status: "sent",
        amount: "900.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    sent("est-1", "2027-03-01T10:00:00Z", "estimate");
    // Sent again three days ago: not "last week" any more.
    t.db
      .insert(schema.estimates)
      .values({
        sourceId: "est-2",
        estimateNumber: "E-8",
        clientSourceId: "c-acme",
        status: "sent",
        rawJson: {},
      })
      .run();
    sent("est-2", "2027-03-01T10:00:00Z", "estimate");
    sent("est-2", "2027-03-07T10:00:00Z", "estimate");

    const step = () =>
      runDocumentAlertsStep({
        db: t.db,
        sqlite: t.sqlite,
        recordEvent: t.services.recordEvent,
        now,
      });
    vi.useFakeTimers({ now, toFake: ["Date"] });
    try {
      expect(step()).toBeGreaterThan(now.getTime());
      t.sqlite.prepare("DELETE FROM app_meta WHERE key = 'notification_alerts_day'").run();
      step();
    } finally {
      vi.useRealTimers();
    }

    const items = (await bell(ownerCookie)).data.filter((i) => i.type.endsWith(".not_viewed"));
    expect(items.map((i) => i.title).sort()).toEqual([
      "Acme Inc. still hasn't viewed the estimate you sent last week",
      "Acme Inc. still hasn't viewed the invoice you sent last week",
    ]);
    const inv = items.find((i) => i.type === "invoice.not_viewed")!;
    expect(inv.action).toEqual({ label: "Follow-up", linkUrl: "/invoices/inv-1?email=send" });
    expect(
      emailsTo(TEST_OWNER.email)
        .map((e) => e.kind)
        .sort(),
    ).toEqual(["estimate_not_viewed", "invoice_not_viewed"]);
  });

  it("tells the owner when an invoice is now overdue, once per due date", async () => {
    const { t, ownerCookie, bell, emailsTo, invoice, as } = await setup();
    // Due yesterday in the business's time zone (UTC in tests), half paid.
    invoice({ dueDate: "2027-03-09", outstanding: "250.00", paidAmount: "250.00" });
    invoice({
      sourceId: "inv-paid",
      invoiceNumber: "0050",
      dueDate: "2027-03-09",
      outstanding: "0",
      paymentStatus: "paid",
    });
    invoice({ sourceId: "inv-old", invoiceNumber: "0051", dueDate: "2027-01-09" });
    invoice({
      sourceId: "inv-draft",
      invoiceNumber: "0052",
      dueDate: "2027-03-09",
      status: "draft",
      displayStatus: "draft",
    });
    const run = () => {
      t.sqlite.prepare("DELETE FROM app_meta WHERE key = 'notification_alerts_day'").run();
      runDocumentAlertsStep({
        db: t.db,
        sqlite: t.sqlite,
        recordEvent: t.services.recordEvent,
        now,
      });
    };
    vi.useFakeTimers({ now, toFake: ["Date"] });
    try {
      run();
      run();
    } finally {
      vi.useRealTimers();
    }
    const items = (await bell(ownerCookie)).data.filter((i) => i.type === "invoice.overdue");
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Acme Inc. is now late to pay invoice 0042 ($250.00)");
    expect(emailsTo(TEST_OWNER.email).map((e) => e.subject)).toEqual([
      "Acme Inc. is now late to pay invoice 0042 ($250.00)",
    ]);
    // Turned off: no email (the bell still shows it).
    await as(ownerCookie, "PUT", "/api/notifications/preferences", { invoiceOverdue: false });
    expect(
      (await as(ownerCookie, "GET", "/api/notifications/preferences")).json.settings.invoiceOverdue,
    ).toBe(false);
  });
});

describe("team members and their projects (#571)", () => {
  it("tells a member they were added to a project, and only them", async () => {
    const { t, ownerCookie, member, as, bell, emailsTo } = await setup();
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-site", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    const contractor = member("contractor");
    const other = member("employee");
    const res = await as(ownerCookie, "PUT", `/api/team-members/${contractor.sourceId}`, {
      assignedProjectIds: ["p-site"],
    });
    expect(res.status).toBe(200);
    const items = (await bell(contractor.cookie)).data.filter(
      (i) => i.type === "project.member_added",
    );
    expect(items.map((i) => i.title)).toEqual(["Jane Doe added you to the project Website"]);
    expect(items[0].linkUrl).toBe("/projects/p-site");
    expect((await bell(other.cookie)).data.some((i) => i.type === "project.member_added")).toBe(
      false,
    );
    expect((await bell(ownerCookie)).data.some((i) => i.type === "project.member_added")).toBe(
      false,
    );
    expect(emailsTo("contractor@example.com").map((e) => e.subject)).toEqual([
      "Jane Doe added you to the project Website",
    ]);
    // Saving again adds nothing new.
    await as(ownerCookie, "PUT", `/api/team-members/${contractor.sourceId}`, {
      assignedProjectIds: ["p-site"],
    });
    expect(emailsTo("contractor@example.com")).toHaveLength(1);
  });

  it("emails the project's team about a new post, not its author", async () => {
    const { t, ownerCookie, member, as, emailsTo } = await setup();
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-site", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    const a = member("employee", { assignedProjectIds: ["p-site"] });
    const b = member("contractor", { assignedProjectIds: ["p-site"] });
    const outsider = member("manager");
    await as(b.cookie, "PUT", "/api/notifications/preferences", { projectActivity: false });
    const res = await as(a.cookie, "POST", "/api/projects/p-site/comments", {
      body: "Draft designs are up.",
    });
    expect(res.status).toBeLessThan(300);
    expect(emailsTo("employee@example.com")).toHaveLength(0);
    expect(emailsTo("contractor@example.com")).toHaveLength(0);
    expect(emailsTo("manager@example.com")).toHaveLength(0);
    await as(b.cookie, "PUT", "/api/notifications/preferences", { projectActivity: true });
    await as(ownerCookie, "POST", "/api/projects/p-site/comments", { body: "Looks good." });
    const toB = emailsTo("contractor@example.com");
    expect(toB.map((e) => e.subject)).toEqual(["Jane Doe posted a new message in Website"]);
    expect(emailsTo("employee@example.com")).toHaveLength(1);
    expect(emailsTo(TEST_OWNER.email)).toHaveLength(0);
    expect(emailsTo(outsider.email)).toHaveLength(0);
  });

  it("tells only a post's author about a reply to it (#608)", async () => {
    const { t, ownerCookie, member, as, emailsTo, bell } = await setup();
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-site", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    const a = member("employee", { assignedProjectIds: ["p-site"] });
    const b = member("contractor", { assignedProjectIds: ["p-site"] });
    const post = await as(a.cookie, "POST", "/api/projects/p-site/comments", {
      body: "Draft designs are up.",
    });
    const postId = post.json.data[0].id as string;
    const before = emailsTo("employee@example.com").length;
    const contractorBefore = emailsTo("contractor@example.com").length;
    const reply = await as(ownerCookie, "POST", "/api/projects/p-site/comments", {
      body: "Love these.",
      parentSourceId: postId,
    });
    expect(reply.status).toBeLessThan(300);
    expect(
      emailsTo("employee@example.com")
        .slice(before)
        .map((e) => e.subject),
    ).toEqual(["Jane Doe commented on your post in Website"]);
    // The rest of the team isn't told about a reply.
    expect(emailsTo("contractor@example.com")).toHaveLength(contractorBefore);
    const mine = (await bell(a.cookie)).data.filter(
      (i) => i.type === "document.comment_added" && /your post/.test(i.title),
    );
    expect(mine.map((i) => i.title)).toEqual([
      "Jane Doe commented on your post in the project Website",
    ]);
    expect((await bell(b.cookie)).data.some((i) => /your post/.test(String(i.title ?? "")))).toBe(
      false,
    );
  });
});

describe("declined online payments (#572)", () => {
  it("tells the owner when a client's card is declined at Checkout, once per Stripe event", async () => {
    const { webhook, bell, ownerCookie, emailsTo, invoice } = await setup();
    invoice();
    const declined = {
      id: "evt_declined_1",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: "pi_1",
          amount: 50000,
          currency: "usd",
          payment_method_types: ["card"],
          metadata: { freshbos_kind: "invoice", invoice_source_id: "inv-1" },
          last_payment_error: {
            message: "Your card was declined.",
            decline_code: "generic_decline",
          },
        },
      },
    };
    expect((await webhook(declined)).status).toBe(200);
    expect((await webhook(declined)).json.duplicate).toBe(true);
    const items = (await bell(ownerCookie)).data.filter(
      (i) => i.type === "invoice.online_payment_declined",
    );
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Acme Inc.'s online payment for invoice 0042 was declined");
    expect(items[0].message).toContain("Your card was declined.");
    const emails = emailsTo(TEST_OWNER.email);
    expect(emails.map((e) => e.subject)).toEqual([
      "Acme Inc.'s payment for invoice 0042 was declined",
    ]);
    expect(emails[0].body).toContain(
      "Acme Inc. has attempted to process a payment of $500.00 on invoice 0042. This payment was declined.",
    );
  });

  it("tells the owner about a bank payment that failed later, from the session event only", async () => {
    const { webhook, bell, ownerCookie, invoice } = await setup();
    invoice();
    const meta = { freshbos_kind: "invoice", invoice_source_id: "inv-1" };
    // The bank debit's PaymentIntent event is left to the session's.
    await webhook({
      id: "evt_pi_bank",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: "pi_2",
          amount: 50000,
          currency: "usd",
          metadata: meta,
          last_payment_error: { payment_method: { type: "us_bank_account" } },
        },
      },
    });
    await webhook({
      id: "evt_async_failed",
      type: "checkout.session.async_payment_failed",
      data: {
        object: {
          id: "cs_2",
          amount_total: 50000,
          currency: "usd",
          payment_intent: "pi_2",
          metadata: meta,
        },
      },
    });
    const items = (await bell(ownerCookie)).data.filter(
      (i) => i.type === "invoice.online_payment_declined",
    );
    expect(items).toHaveLength(1);
    expect(items[0].message).toContain("The bank payment failed.");
  });
});

describe("Client Access on notification emails (#606 review)", () => {
  const limited = { mode: "specific", clientIds: ["c-other"] };

  it("doesn't email an admin about a client they can't see", async () => {
    const { t, member, emailsTo, invoice } = await setup();
    invoice();
    member("admin", { clientAccess: limited });
    t.services.recordEvent("invoice.paid", "stripe-webhook", paid);
    expect(emailsTo(TEST_OWNER.email)).toHaveLength(1);
    expect(emailsTo("admin@example.com")).toHaveLength(0);
  });

  it("doesn't email a team member about a project of a client they can't see", async () => {
    const { t, ownerCookie, member, as, emailsTo } = await setup();
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-site", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    const employee = member("employee", { clientAccess: limited });
    const open = member("contractor", { assignedProjectIds: ["p-site"] });
    await as(ownerCookie, "PUT", `/api/team-members/${employee.sourceId}`, {
      assignedProjectIds: ["p-site"],
    });
    await as(ownerCookie, "POST", "/api/projects/p-site/comments", { body: "Kickoff." });
    expect(emailsTo("employee@example.com")).toHaveLength(0);
    expect(emailsTo(open.email).map((e) => e.kind)).toEqual(["project_post"]);
  });
});

describe("project client events in the bell (#606 review)", () => {
  it("words a removed file and a sent invitation, linking to the project", async () => {
    const { t, ownerCookie, bell } = await setup();
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-site", title: "Website", clientSourceId: "c-acme", rawJson: {} })
      .run();
    t.services.recordEvent("project.client_file_removed", "client-portal", {
      projectSourceId: "p-site",
      clientSourceId: "c-acme",
      fileSourceId: "f-1",
      filename: "brief.pdf",
    });
    t.services.recordEvent("project.client_invite_sent", "domain-api", {
      userSourceId: "someone-else",
      projectSourceId: "p-site",
      clientSourceId: "c-acme",
    });
    const items = (await bell(ownerCookie)).data;
    const removed = items.find((i) => i.type === "project.client_file_removed")!;
    expect(removed.title).toBe("Acme Inc. removed a file from Website");
    expect(removed.message).toBe("brief.pdf");
    expect(removed.linkUrl).toBe("/projects/p-site");
    const invite = items.find((i) => i.type === "project.client_invite_sent")!;
    expect(invite.title).toBe("Invitation to Website sent to Acme Inc.");
    expect(invite.linkUrl).toBe("/projects/p-site");
  });
});

describe("module permissions on notification emails (#624 review)", () => {
  it("doesn't email or push an admin about invoices when their Invoices module is off", async () => {
    const { t, member, emailsTo, invoice, bell } = await setup();
    invoice();
    const admin = member("admin", { customPermissions: { modules: { invoices: false } } });
    expect(admin.permissions.modules.invoices).toBe(false);
    t.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, user_source_id, endpoint, p256dh, auth, created_at)
         VALUES ('push_admin', ?, 'https://fcm.googleapis.com/fcm/send/x', 'k', 'a', '2027-01-01')`,
      )
      .run(admin.userSourceId);
    t.services.recordEvent("invoice.overdue", "alerts", {
      invoiceSourceId: "inv-1",
      invoiceNumber: "0042",
      clientSourceId: "c-acme",
      dueDate: "2027-03-09",
    });
    expect(emailsTo(TEST_OWNER.email)).toHaveLength(1);
    expect(emailsTo("admin@example.com")).toHaveLength(0);
    expect(t.sqlite.prepare("SELECT count(*) AS n FROM notification_pushes").get()).toEqual({
      n: 0,
    });
    expect((await bell(admin.cookie)).data.some((i) => i.type === "invoice.overdue")).toBe(false);
    // Banking is still theirs.
    t.services.recordEvent("banking.connection_broken", "banking", {
      connectionSourceId: "b-1",
      institutionName: "Example Bank",
    });
    expect(emailsTo("admin@example.com").map((e) => e.kind)).toEqual(["bank_connection_broken"]);
    expect(t.sqlite.prepare("SELECT count(*) AS n FROM notification_pushes").get()).toEqual({
      n: 1,
    });
  });
});
