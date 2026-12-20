/**
 * Forgot-password is limited per address across the whole install: asking from another business,
 * another IP or with the address in other case doesn't get one inbox more than 3 reset emails an
 * hour.
 */
import { afterEach, expect, it, vi } from "vite-plus/test";
import { configureEmailBinding } from "./services/email-service";
import type { EmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
});

it("sends at most 3 reset emails an hour to one address, from any business", async () => {
  const deferred: Promise<unknown>[] = [];
  const defer = (p: Promise<unknown>) => void deferred.push(p);
  const acme = createTestApp({}, { defer });
  apps.push(acme);
  const { businessId, doName } = acme.world.directory.service.createBusiness("Globex Ltd.");
  const globex = createTestApp({}, { world: acme.world, doName, businessId, defer });
  apps.push(globex);
  for (const [t, name, email] of [
    [acme, "Acme Inc.", TEST_OWNER.email],
    [globex, "Globex Ltd.", "sam@globex.example.com"],
  ] as const) {
    const res = await t.request("POST", "/api/setup", {
      business: { ...TEST_BUSINESS, name },
      owner: { ...TEST_OWNER, email },
    });
    expect(res.status).toBe(200);
    writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "books@example.com" });
  }
  // Jane (Acme's owner) joins Globex too.
  const invited = await globex.request("POST", "/api/team-members", {
    firstName: "Jane",
    email: TEST_OWNER.email,
    role: "contractor",
  });
  expect(invited.status).toBe(201);
  acme.verifySignInEmail(TEST_OWNER.email);
  expect((await acme.request("POST", `/api/businesses/${businessId}/accept`, {})).status).toBe(200);

  const sent: string[] = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      if (/reset your/i.test(m.subject)) sent.push(String(m.to));
      return { messageId: `<m${sent.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);

  let ip = 0;
  const ask = async (t: App, email: string) => {
    t.setCookie("");
    const res = await t.request(
      "POST",
      "/api/auth/forgot-password",
      { email },
      { "cf-connecting-ip": `198.51.100.${++ip}` },
    );
    expect(res.status).toBe(200);
    expect(res.json.message).toMatch(/If an account exists/);
  };
  await ask(acme, TEST_OWNER.email);
  await ask(globex, TEST_OWNER.email);
  await ask(acme, TEST_OWNER.email.toUpperCase());
  await Promise.all(deferred);
  expect(sent).toHaveLength(3);
  // A 4th, from the other business and another IP, gets the same answer but no email.
  await ask(globex, TEST_OWNER.email.toUpperCase());
  await ask(acme, ` ${TEST_OWNER.email}`);
  await Promise.all(deferred);
  expect(sent).toHaveLength(3);
  // Another address isn't affected.
  await ask(globex, "sam@globex.example.com");
  await Promise.all(deferred);
  expect(sent).toHaveLength(4);
});
