/**
 * Multi-business identity leftovers (#831): a shared login's password is the person's own, their
 * name is the same everywhere, an emailed invite link confirms the address, and a new business's
 * date format follows its country.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { localeForCountry } from "./ops/setup";
import { getTeamMemberByUserId } from "./services/auth-service";
import { configureEmailBinding } from "./services/email-service";
import type { EmailBinding } from "./services/email-service";
import { readSettings, writeSettingsSection } from "./settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
});

function setUpEmail(app: App) {
  const sent: Array<{ to: string[]; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sent.push({ to: m.to, text: String(m.text ?? "") });
      return { messageId: `<m${sent.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(app.db, "emails", { provider: "cloudflare", smtpFrom: "books@example.com" });
  return sent;
}

async function install() {
  const acme = createTestApp();
  apps.push(acme);
  expect(
    (await acme.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  expect(
    (
      await globex.request("POST", "/api/setup", {
        business: { ...TEST_BUSINESS, name: "Globex Ltd.", country: "GB", currency: "GBP" },
        owner: { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" },
      })
    ).status,
  ).toBe(200);
  return { acme, globex, globexId: globex.businessId! };
}

const userIdOf = (app: App, email: string) =>
  (
    app.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(email) as {
      source_id: string;
    }
  ).source_id;

describe("identity leftovers (#831)", () => {
  it("a business doesn't send a reset link to someone who belongs to another business", async () => {
    const { acme, globex, globexId } = await install();
    setUpEmail(globex);
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const reset = await globex.request(
      "POST",
      `/api/team-members/${invited.json.data.sourceId}/reset-password`,
      {},
    );
    expect(reset.status).toBe(400);
    expect(reset.json.error).toMatch(/Forgot password/);
  });

  it("uses the person's own name, not the one typed in the invite", async () => {
    const { acme, globex } = await install();
    const janeId = userIdOf(acme, TEST_OWNER.email);
    await globex.request("POST", "/api/team-members", {
      firstName: "Someone",
      lastName: "Else",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    const there = getTeamMemberByUserId(globex.db, janeId)!;
    expect([there.firstName, there.lastName]).toEqual([TEST_OWNER.firstName, TEST_OWNER.lastName]);
  });

  it("an emailed invite link confirms the address; a link the inviter passed on doesn't", async () => {
    const { acme } = await install();
    const sent = setUpEmail(acme);
    const emailed = await acme.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    expect(emailed.json.emailSent).toBe(true);
    const text = sent.find((m) => m.to.includes("lee@example.com"))!.text;
    const token = decodeURIComponent(/reset=([^&\s]+)/.exec(text)![1]!);
    const owner = acme.getCookie();
    acme.setCookie("");
    expect(
      (
        await acme.request("POST", "/api/auth/reset-password", {
          token,
          password: "A-good-new-password-1",
        })
      ).status,
    ).toBe(200);
    const leeId = emailed.json.data.userSourceId as string;
    expect(acme.world.directory.service.isEmailVerified(leeId)).toBe(true);

    // Email down: the inviter gets the link to pass on, and using it proves nothing.
    acme.setCookie(owner);
    configureEmailBinding({
      send: vi.fn(async () => {
        throw new Error("The mail server is down");
      }),
    });
    const shown = await acme.request("POST", "/api/team-members", {
      firstName: "Max",
      email: "max@example.com",
      role: "contractor",
    });
    expect(shown.json.emailSent).toBe(false);
    const shownToken = new URL(shown.json.inviteUrl as string).searchParams.get("reset")!;
    acme.setCookie("");
    expect(
      (
        await acme.request("POST", "/api/auth/reset-password", {
          token: shownToken,
          password: "A-good-new-password-2",
        })
      ).status,
    ).toBe(200);
    expect(
      acme.world.directory.service.isEmailVerified(shown.json.data.userSourceId as string),
    ).toBe(false);
  });

  it("a new business's date format follows its country", async () => {
    const { globex } = await install();
    expect((readSettings(globex.db) as { business: { locale: string } }).business.locale).toBe(
      "en-GB",
    );
    expect(localeForCountry("CA")).toBe("en-CA");
    expect(localeForCountry("DE")).toBe("de-DE");
    expect(localeForCountry("")).toBe("");
    expect(localeForCountry("not a country")).toBe("");
  });
});
