import type { Page } from "@playwright/test";
import {
  api,
  create,
  createClient,
  createInvoice,
  expect,
  test,
  today,
  uniq,
  signInToPortal,
} from "./helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** The page doesn't scroll sideways: nothing is wider than the 390px screen. */
async function expectNoSideScroll(page: Page) {
  const screen = page.viewportSize()?.width ?? 0;
  const { overflow, culprits } = await page.evaluate((width) => {
    const doc = document.scrollingElement ?? document.documentElement;
    // The elements sticking out past the screen's right edge, to say what to fix.
    // (Elements inside a scroller that clips them don't count.)
    const clipped = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement)
        if (getComputedStyle(p).overflowX !== "visible") return true;
      return false;
    };
    const culprits = [...document.querySelectorAll("body *")]
      .filter((el) => el.getBoundingClientRect().right > width + 1 && !clipped(el))
      .slice(0, 5)
      .map((el) => {
        const cls = typeof el.className === "string" ? el.className.split(" ")[0] : "";
        const r = Math.round(el.getBoundingClientRect().right);
        return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}→${r}px`;
      });
    return { overflow: doc.scrollWidth - doc.clientWidth, culprits };
  }, screen);
  expect(
    overflow,
    `${page.url()} scrolls sideways by ${overflow}px (${culprits.join(", ")})`,
  ).toBeLessThanOrEqual(1);
}

/** The element is fully inside the screen's width. */
async function expectOnScreen(page: Page, locator: import("@playwright/test").Locator) {
  const width = page.viewportSize()?.width ?? 0;
  const box = await locator.boundingBox();
  expect(box, "element is rendered").not.toBeNull();
  expect(box!.x, "left edge on screen").toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width, "right edge on screen").toBeLessThanOrEqual(width + 1);
}

test("key pages work at 390px wide", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 321.5);

  const pages: Array<[string, string | RegExp]> = [
    ["/", /Dashboard|Getting started|Welcome/i],
    ["/clients", "Clients"],
    [`/clients/${client.sourceId}`, client.organization],
    ["/invoices", "Invoices"],
    [`/invoices/${invoice.sourceId}`, `Invoice ${invoice.invoiceNumber}`],
    ["/invoices/new", "New Invoice"],
    ["/expenses", "Expenses"],
    ["/expenses/new", "New Expense"],
    ["/time-tracking", "Time Tracking"],
    ["/reports", "Reports"],
    ["/reports/profit-loss", "Profit and Loss"],
    ["/settings", "Settings"],
    ["/accounting", "Accounting"],
  ];
  for (const [path, heading] of pages) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first(), path).toContainText(heading);
    await expectNoSideScroll(page);
  }

  // The navigation opens from the menu button.
  await page.goto("/invoices");
  await page.getByRole("button", { name: /menu/i }).first().click();
  await expect(
    page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Clients" }),
  ).toBeVisible();
});

test("the client's invoice page works at 390px wide", async ({ page, browser }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 88);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const clientPage = await context.newPage();
  await clientPage.goto(url);
  await expect(clientPage.getByRole("main")).toContainText("$88.00");
  await expectNoSideScroll(clientPage);
  await clientPage.goto("/portal");
  await expect(
    clientPage.getByRole("heading", { name: "Sign in to your client account" }),
  ).toBeVisible();
  await expectNoSideScroll(clientPage);
  await context.close();
});

test.describe("at 320px wide (#523)", () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

  test("pages don't scroll sideways and forms stack", async ({ page }) => {
    const client = await createClient(page);
    await createInvoice(page, client.sourceId, 1234.5);

    for (const path of ["/", "/invoices", "/clients/new", "/agreements/new"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
      await expectNoSideScroll(page);
    }

    // New Agreement's main column (title, agreement text) is not squeezed to nothing.
    const title = page.getByRole("textbox", { name: /^Title/ }).first();
    expect((await title.boundingBox())?.width ?? 0).toBeGreaterThan(200);

    // The invoice list shows each row's amount and status without scrolling the table.
    await page.goto("/invoices");
    const summary = page.locator(".list-narrow-summary").first();
    await expect(summary).toBeVisible();
    const box = await summary.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
    // The row's action pill sits under it, on screen, not in the off-screen last cell (#542).
    const row = page.locator("tbody tr").filter({ has: summary }).first();
    const pill = row.locator(".ui-row-hover-pill-first");
    await expect(pill).toBeVisible();
    await expect(row.locator(".ui-row-hover-pill-last")).toBeHidden();
    const p = await pill.boundingBox();
    expect((p?.x ?? 0) + (p?.width ?? 0)).toBeLessThanOrEqual(320);
    expect(p?.y ?? 0).toBeGreaterThan(box?.y ?? 0);

    // The notifications menu stays on screen.
    await page.getByRole("button", { name: /Notifications/ }).click();
    const menu = page.locator(".notif-menu");
    await expect(menu).toBeVisible();
    const m = await menu.boundingBox();
    expect(m?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((m?.x ?? 0) + (m?.width ?? 0)).toBeLessThanOrEqual(320);
  });
});

test.describe("phones, part 2 (#686)", () => {
  test("Accounting's bank accounts table scrolls inside its card at 390px", async ({ page }) => {
    await create(page, "bankConnections", {
      institutionName: "Acme Bank of Examples",
      accountName: "Acme Everyday Checking",
      accountMask: "1234",
      balance: 110,
    });
    await page.goto("/accounting");
    await expect(page.getByText("Acme Bank of Examples").first()).toBeVisible();
    await expectNoSideScroll(page);
    await expectOnScreen(page, page.getByRole("button", { name: /menu/i }).first());
  });

  test.describe("at 320px", () => {
    test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

    test("staff pages don't scroll sideways", async ({ page }) => {
      await create(page, "bankConnections", {
        institutionName: "Acme Bank of Examples",
        accountName: "Acme Everyday Checking",
        balance: 110,
      });
      const client = await createClient(page);
      const invoice = await createInvoice(page, client.sourceId, 1234.5);
      for (const path of [
        "/accounting",
        `/clients/${client.sourceId}`,
        `/invoices/${invoice.sourceId}`,
        `/invoices/${invoice.sourceId}/edit`,
        "/reports/general-ledger",
        "/reports/accounts-aging",
        "/settings/payments",
      ]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
        await expectNoSideScroll(page);
      }

      // The invoice's actions fit, and More Actions opens on screen.
      await page.goto(`/invoices/${invoice.sourceId}`);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expectOnScreen(page, page.getByRole("button", { name: /^Send/ }).first());
      await page.getByRole("button", { name: "More Actions" }).first().click();
      const menu = page.getByRole("menu").first();
      await expect(menu).toBeVisible();
      await expectOnScreen(page, menu);
      // It ends above the bottom of the screen (scrolling inside itself when it's long).
      const m = await menu.boundingBox();
      expect((m?.y ?? 0) + (m?.height ?? 0)).toBeLessThanOrEqual(640);
      const del = menu.getByRole("menuitem", { name: "Delete" });
      await del.scrollIntoViewIfNeeded();
      await expect(del).toBeInViewport();
    });

    test("the signed-in client portal doesn't scroll sideways", async ({ page, browser }) => {
      const client = await createClient(page);
      await createInvoice(page, client.sourceId, 1234.5);
      const context = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        viewport: { width: 320, height: 640 },
        isMobile: true,
        hasTouch: true,
      });
      const clientPage = await context.newPage();
      await signInToPortal(clientPage, client.email);
      await expect(clientPage.getByRole("main")).toContainText(client.organization);
      await expect(clientPage.getByRole("main")).toContainText("$1,234.50");
      await expectNoSideScroll(clientPage);
      await context.close();
    });
  });
});

test.describe("phones, part 3 (#760)", () => {
  for (const width of [390, 320]) {
    test.describe(`at ${width}px`, () => {
      test.use({ viewport: { width, height: 700 }, isMobile: true, hasTouch: true });

      test("Time Tracking, the estimate view and Apps don't scroll sideways", async ({ page }) => {
        const client = await createClient(page);
        const project = await create(page, "projects", {
          title: uniq("Website redesign"),
          clientSourceId: client.sourceId,
          projectType: "hourly_rate",
          billingMethod: "project_rate",
          rateAmount: 90,
        });
        const note = uniq("Homepage wireframes and a long note about the work");
        await create(page, "timeEntries", {
          projectSourceId: project.sourceId,
          clientSourceId: client.sourceId,
          duration: 9000,
          billable: true,
          isLogged: true,
          note,
          startedAt: `${today()}T12:00:00`,
        });
        const estimate = await create(page, "estimates", {
          clientSourceId: client.sourceId,
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        });

        await page.goto("/time-tracking");
        await expect(page.getByRole("row").filter({ hasText: note })).toBeVisible();
        await expectNoSideScroll(page);

        await page.goto(`/estimates/${estimate.sourceId}`);
        await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await expectNoSideScroll(page);
        await expectOnScreen(page, page.getByRole("button", { name: /^Send/ }).first());
        await expectOnScreen(page, page.getByRole("button", { name: /on behalf of client/ }));

        // Email set up with Cloudflare, the longest status label ("Configured (Cloudflare Email Service)").
        await page.route("**/api/settings", async (route) => {
          const res = await route.fetch();
          const json = await res.json();
          const settings = json.data ?? json;
          settings.emails = { ...settings.emails, configured: true, activeProvider: "cloudflare" };
          await route.fulfill({ response: res, json });
        });
        await page.goto("/apps");
        await expect(page.getByText("Configured (Cloudflare Email Service)")).toBeVisible();
        await expectNoSideScroll(page);
      });
    });
  }
});
