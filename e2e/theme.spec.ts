import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { api, createClient, createInvoice, expect, test } from "./helpers";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

async function expectDarkA11yClean(page: Page, label: string, testInfo: TestInfo) {
  await page.waitForLoadState("networkidle").catch(() => {});
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""));
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length) {
    await testInfo.attach(`axe dark ${label} (moderate)`, {
      body: other.map(describe).join("\n"),
      contentType: "text/plain",
    });
  }
  expect.soft(failing.map(describe), `dark mode ${label} (${page.url()})`).toEqual([]);
}

test("dark theme follows system preference, persists manual overrides, keeps paper sheets light, and passes WCAG 2.2 AA", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 450);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();

  const systemMeta = await page.locator('meta[name="color-scheme"]').getAttribute("content");
  expect(systemMeta).toBe("light dark");

  const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(darkBg).toBe("rgb(17, 19, 22)");

  await page.emulateMedia({ colorScheme: "light" });
  const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(lightBg).toBe("rgb(250, 251, 252)");

  const accountBtn = page.getByRole("button", { name: /account menu/i });
  await accountBtn.click();
  await page.getByRole("radio", { name: "Dark" }).click();

  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("color-scheme"))).toBe("dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(17, 19, 22)",
  );

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(17, 19, 22)",
  );

  const pages = [
    "/",
    "/invoices",
    `/invoices/${invoice.sourceId}`,
    `/invoices/${invoice.sourceId}/edit`,
    "/estimates",
    "/clients",
    "/payments",
    "/expenses",
    "/projects",
    "/time-tracking",
    "/accounting",
    "/reports",
    "/reports/profit-loss",
    "/bills",
    "/vendors",
    "/banking",
    "/items",
    "/team-members",
    "/settings",
    "/settings/business",
    "/settings/payments",
  ];

  for (const path of pages) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
    await expectDarkA11yClean(page, path, testInfo);
  }

  await page.goto(`/invoices/${invoice.sourceId}`);
  const paperBg = await page
    .locator(".ui-paper-sheet")
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(paperBg).toBe("rgb(255, 255, 255)");

  await page.getByRole("button", { name: /account menu/i }).click();
  await expectDarkA11yClean(page, "account menu", testInfo);
  await page.getByRole("button", { name: /your account/i }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectDarkA11yClean(page, "your account modal", testInfo);
  await page.getByRole("button", { name: /close/i }).first().click();

  await page.getByRole("button", { name: /account menu/i }).click();
  await page.getByRole("radio", { name: "System" }).click();
  expect(await page.evaluate(() => localStorage.getItem("color-scheme"))).toBeNull();
  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe(
    "light dark",
  );
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(250, 251, 252)",
  );
});

test("login screen renders dark theme and passes WCAG 2.2 AA", async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    colorScheme: "dark",
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  try {
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe("rgb(17, 19, 22)");
    await expectDarkA11yClean(page, "/login", testInfo);
  } finally {
    await context.close();
  }
});

test("the inline theme script carries the page's CSP nonce and runs on its own", async ({
  browser,
  request,
}) => {
  // The server sends a nonce-based CSP (src/server/document-headers.ts): the inline script in the
  // head that applies a saved theme before first paint must carry that page's nonce, or it's blocked.
  const res = await request.get("/login");
  const csp = res.headers()["content-security-policy"] ?? "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  expect(nonce, `CSP: ${csp}`).toBeTruthy();
  const html = await res.text();
  const themeScript =
    /<script\b[^>]*>[^<]*localStorage\.getItem\("color-scheme"\)[^<]*<\/script>/.exec(html)?.[0];
  expect(themeScript, "the theme script is in the page").toBeTruthy();
  expect(themeScript).toContain(`nonce="${nonce}"`);

  // In the browser, with the app's own scripts blocked, the inline script alone applies a saved
  // Dark theme, and nothing on the page is refused by the CSP.
  const context = await browser.newContext({
    colorScheme: "light",
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  try {
    await page.addInitScript(() => {
      localStorage.setItem("color-scheme", "dark");
      const w = window as unknown as { cspViolations: string[] };
      w.cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) =>
        w.cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`),
      );
    });
    await page.route(/\/assets\/.*\.js(\?.*)?$/, (route) => route.abort());
    await page.goto("/login");
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
    expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
    expect(
      await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
    ).toEqual([]);
  } finally {
    await context.close();
  }
});

test("public invoice page follows dark mode with the invoice itself on white paper", async ({
  page,
  browser,
}, testInfo) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const context = await browser.newContext({
    colorScheme: "dark",
    storageState: { cookies: [], origins: [] },
  });
  const clientPage = await context.newPage();
  try {
    await clientPage.goto(url);
    const paper = clientPage.locator(".ui-paper-sheet").first();
    await expect(paper).toBeVisible();
    expect(await paper.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      "rgb(255, 255, 255)",
    );
    expect(await clientPage.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      "rgb(17, 19, 22)",
    );
    await expectDarkA11yClean(clientPage, "public invoice", testInfo);
    // Printed, it's all light again.
    await clientPage.emulateMedia({ media: "print" });
    expect(
      await clientPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
    ).toBe("light");
  } finally {
    await context.close();
  }
});
