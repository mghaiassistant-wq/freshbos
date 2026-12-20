import { test as base, expect } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";

export { expect };

/** Playwright's test, with window.confirm()/alert() accepted (the app confirms deletes and overpayments). */
export const test = base.extend({
  page: async ({ page }, provide) => {
    page.on("dialog", (d) => void d.accept());
    await provide(page);
  },
});
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The owner made by first-run setup (global.setup.ts). Fictional, local to the test database. */
export const OWNER = {
  firstName: "Jane",
  lastName: "Doe",
  email: "owner@example.com",
  password: "e2e-owner-password-1",
  business: "Acme Inc.",
};
export const OWNER_STATE = fileURLToPath(new URL(".auth/owner.json", import.meta.url));

/** A short unique suffix, so parallel specs never collide on names. */
export function uniq(prefix: string): string {
  return `${prefix} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Today in UTC (the test business's timezone), as YYYY-MM-DD. */
export function today(offsetDays = 0): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

type Requester = Page | APIRequestContext;
const requestOf = (r: Requester): APIRequestContext => ("request" in r ? r.request : r);

/**
 * Calls the public API with the page's session, like scripts/seed-demo.mjs. Writes send a
 * matching Origin header, as a browser does (the API's CSRF check wants it).
 */
export async function api<T = any>(
  r: Requester,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  { expectStatus }: { expectStatus?: number } = {},
): Promise<T> {
  const req = requestOf(r);
  const res = await req.fetch(path, {
    method,
    data: body,
    headers: method === "GET" ? {} : { Origin: originOf(r) },
    failOnStatusCode: false,
  });
  const text = await res.text();
  if (expectStatus !== undefined) {
    expect(res.status(), `${method} ${path}: ${text.slice(0, 300)}`).toBe(expectStatus);
  } else if (res.status() >= 400) {
    throw new Error(`${method} ${path} failed with ${res.status()}: ${text.slice(0, 500)}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

function originOf(r: Requester): string {
  if ("url" in r && typeof r.url === "function") {
    const url = r.url();
    if (url.startsWith("http")) return new URL(url).origin;
  }
  return process.env.E2E_BASE_URL || `http://localhost:${process.env.E2E_PORT ?? 4391}`;
}

/** POST /api/resources/<resource>, returning the created record. */
export async function create<T = any>(r: Requester, resource: string, body: unknown): Promise<T> {
  return (await api<{ data: T }>(r, "POST", `/api/resources/${resource}`, body)).data;
}

/** A client with a unique organization name. */
export async function createClient(r: Requester, name = uniq("Acme Client")) {
  return create(r, "clients", {
    organization: name,
    firstName: "Jane",
    lastName: "Client",
    email: `client-${Math.random().toString(36).slice(2, 10)}@example.com`,
  });
}

function escapeRe(s: string): string {
  return s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** An invoice made through the API: one untaxed line, sent, dated today unless given. */
export async function createInvoice(
  r: Requester,
  clientSourceId: string,
  amount: number,
  extra: Record<string, unknown> = {},
) {
  return create(r, "invoices", {
    clientSourceId,
    status: "sent",
    lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
    ...extra,
  });
}

/** Picks the client on an invoice-style editor (invoice, estimate, recurring template). */
export async function pickClient(page: Page, organization: string) {
  const search = page.getByPlaceholder("Search clients...");
  const option = page.getByRole("button", { name: new RegExp(escapeRe(organization)) });
  // The editor re-renders as its data loads, which can close the picker: retry until picked.
  await expect(async () => {
    if (!(await search.isVisible()))
      await page.getByRole("button", { name: "Add a Client", exact: true }).click();
    await search.fill(organization, { timeout: 2000 });
    await option.click({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByRole("main")).toContainText(organization);
}

/**
 * Messages the local Email Service simulation wrote since `since` (it saves each one as a file in
 * .cloudflare/tmp/email). Account emails such as client sign-in links aren't in the sent-email log.
 */
export function simulatedEmailsSince(since: number): string[] {
  const root = new URL("../.cloudflare/tmp/email/", import.meta.url).pathname;
  const out: Array<{ at: number; text: string }> = [];
  for (const run of safeReaddir(root)) {
    const dir = join(root, run, "email-text");
    for (const file of safeReaddir(dir)) {
      const path = join(dir, file);
      const at = statSync(path).mtimeMs;
      if (at >= since) out.push({ at, text: readFileSync(path, "utf-8") });
    }
  }
  return out.sort((a, b) => b.at - a.at).map((m) => m.text);
}
function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Signs a client in to the client portal with the emailed one-time link. The simulated mailbox
 * doesn't say who an email is to, so tests in other workers asking for links at the same time could
 * take each other's (single-use) link: one at a time, across workers, with a lock directory.
 */
export async function signInToPortal(clientPage: Page, email: string): Promise<void> {
  const lock = join(tmpdir(), `freshbos-e2e-portal-sign-in-${process.env.E2E_PORT ?? "4391"}`);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      // A lock left by a crashed worker is taken over after a minute.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { recursive: true });
      } catch {
        // Gone already.
      }
      if (Date.now() > deadline) throw new Error("Timed out waiting for the portal sign-in lock");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    const since = Date.now() - 1000;
    await clientPage.goto("/portal");
    await clientPage.getByLabel("Email").fill(email);
    await clientPage.getByRole("button", { name: "Email me a sign-in link" }).click();
    await expect(clientPage.getByRole("main")).toContainText(/emailed a sign-in link/);
    let link: string | undefined;
    await expect
      .poll(() => {
        link = simulatedEmailsSince(since)
          .map((text) => /https?:\/\/\S+\/portal#token=\S+/.exec(text)?.[0])
          .find(Boolean);
        return link;
      })
      .toBeTruthy();
    await clientPage.goto(link!);
    // The link asks for a click first, so an email scanner opening it doesn't use it up.
    await clientPage.getByRole("button", { name: "Continue" }).click();
    await expect(clientPage.getByRole("main")).not.toContainText("Signing in");
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
