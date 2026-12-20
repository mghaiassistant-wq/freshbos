/**
 * In production, a set-password (invite or reset) link only ever travels by email. An API response
 * carries one only when the email couldn't be delivered (no email set up, or the send failed), so
 * the inviter can pass it on. A development server, which only logs email, shows it always.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configureEmailBinding } from "./services/email-service";
import type { EmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
});

/** Any set-password link: `/login?reset=<token>` (invites add `&invite=1`). */
const SET_PASSWORD_LINK = /reset=|invite=1/;

async function install(production: boolean, email: "works" | "fails" | "none") {
  const t = createTestApp({ production });
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  if (email !== "none") {
    const binding: EmailBinding = {
      send: vi.fn(async () => {
        if (email === "fails") throw new Error("The mail server is down");
        return { messageId: "<m@example.com>" };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "books@example.com" });
  }
  return t;
}

const invite = (t: App, email = "lee@example.com") =>
  t.request("POST", "/api/team-members", { firstName: "Lee", email, role: "contractor" });

describe("set-password links in API responses (production)", () => {
  it("never returns one when the email was sent", async () => {
    const t = await install(true, "works");
    const created = await invite(t);
    expect(created.status).toBe(201);
    expect(created.json.emailSent).toBe(true);
    const memberId = created.json.data.sourceId as string;
    const resent = await t.request("POST", `/api/team-members/${memberId}/invite`, {});
    expect(resent.json.emailSent).toBe(true);
    const reset = await t.request("POST", `/api/team-members/${memberId}/reset-password`, {});
    const cookie = t.getCookie();
    t.setCookie("");
    const forgot = await t.request("POST", "/api/auth/forgot-password", {
      email: TEST_OWNER.email,
    });
    t.setCookie(cookie);
    for (const res of [created, resent, reset, forgot])
      expect(JSON.stringify(res.json)).not.toMatch(SET_PASSWORD_LINK);
    expect(created.json.inviteUrl).toBeUndefined();
    expect(resent.json.inviteUrl).toBeUndefined();
  });

  it("never returns one for someone who already has a login", async () => {
    const acme = await install(true, "none");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await globex.request("POST", "/api/setup", {
      business: { ...TEST_BUSINESS, name: "Globex Ltd." },
      owner: { ...TEST_OWNER, email: "sam@globex.example.com" },
    });
    const res = await invite(globex, TEST_OWNER.email);
    expect(res.status).toBe(201);
    expect(res.json.existingAccount).toBe(true);
    expect(JSON.stringify(res.json)).not.toMatch(SET_PASSWORD_LINK);
  });

  it("returns one when the email failed", async () => {
    const t = await install(true, "fails");
    const res = await invite(t);
    expect(res.json.emailSent).toBe(false);
    expect(res.json.emailError).toContain("The mail server is down");
    expect(res.json.inviteUrl).toMatch(/\/login\?reset=[^&]+&invite=1$/);
  });

  it("returns one when email isn't set up", async () => {
    const t = await install(true, "none");
    const res = await invite(t);
    expect(res.json.emailSent).toBe(false);
    expect(res.json.inviteUrl).toMatch(/invite=1$/);
  });

  it("a development server returns it even when the email was sent", async () => {
    const t = await install(false, "works");
    const res = await invite(t);
    expect(res.json.emailSent).toBe(true);
    expect(res.json.inviteUrl).toMatch(/invite=1$/);
  });
});
