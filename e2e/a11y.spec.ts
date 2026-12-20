import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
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

/**
 * Automated accessibility checks (issue #414): axe-core on the key pages, open dialogs and menus,
 * and the signed-out pages. Any `serious` or `critical` WCAG 2.2 A/AA violation fails the test;
 * `moderate` and `minor` ones are logged and attached to the report. Headings must not skip a
 * level either (axe `heading-order`, issue #415).
 */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

async function expectNoSeriousViolations(page: Page, label: string, testInfo: TestInfo) {
  // Let data and fonts settle so axe sees the finished page, not a loading state.
  await page.waitForLoadState("networkidle").catch(() => {});
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  // heading-order is an axe best practice (not tagged WCAG), so it's checked on its own.
  const headings = await new AxeBuilder({ page }).withRules(["heading-order"]).analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = [
    ...results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? "")),
    ...headings.violations,
  ];
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length) {
    const text = other.map(describe).join("\n");
    console.log(`[a11y] ${label}: ${other.length} moderate/minor\n${text}`);
    await testInfo.attach(`axe ${label} (moderate)`, { body: text, contentType: "text/plain" });
  }
  expect.soft(failing.map(describe), `${label} (${page.url()})`).toEqual([]);
}

/** Opens `path` and waits for its main heading (pages render client-side after the shell). */
async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
}

test("owner pages have no serious accessibility violations", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 450);
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });

  // Two lines, so the editor shows each line's reorder handle (#518).
  const estimate = await create(page, "estimates", {
    clientSourceId: client.sourceId,
    lines: [
      { name: "Consulting", qty: 1, unitCost: 100 },
      { name: "Hosting", qty: 2, unitCost: 25 },
    ],
  });

  const pages = [
    "/",
    "/invoices",
    "/invoices/new",
    `/invoices/${invoice.sourceId}`,
    `/invoices/${invoice.sourceId}/edit`,
    `/estimates/${estimate.sourceId}/edit`,
    "/estimates",
    "/clients",
    `/clients/${client.sourceId}`,
    "/clients/new",
    "/expenses",
    "/expenses/new",
    "/payments",
    "/payments/online",
    "/journal-entries",
    "/reports",
    "/reports/profit-loss",
    `/projects/${project.sourceId ?? project.id}`,
    "/time-tracking",
    "/accounting",
    "/settings",
    "/settings/business",
    "/settings/payments",
    "/items",
    "/bills",
    "/vendors",
    "/mileage",
    "/banking",
    "/team-members",
  ];
  for (const path of pages) {
    await visit(page, path);
    await expectNoSeriousViolations(page, path, testInfo);
  }
});

test("open dialogs and menus have no serious accessibility violations", async ({
  page,
}, testInfo) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  await visit(page, `/invoices/${invoice.sourceId}`);

  await page.getByRole("button", { name: "More Actions" }).first().click();
  await expect(page.getByRole("button", { name: "More Actions" }).first()).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expectNoSeriousViolations(page, "More Actions menu", testInfo);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Send..." }).click();
  const send = page.getByRole("dialog", { name: /^Send Invoice/ });
  await expect(send).toBeVisible();
  await expectNoSeriousViolations(page, "Send email dialog", testInfo);
  await page.keyboard.press("Escape");
  await expect(send).toBeHidden();

  await page.getByRole("button", { name: "Apply Credit" }).click();
  const apply = page.getByRole("dialog", { name: /^Apply Credit to Invoice/ });
  await expect(apply).toBeVisible();
  await expectNoSeriousViolations(page, "Apply Credit dialog", testInfo);
  await page.keyboard.press("Escape");

  // The editor's Edit Client and Create Tax dialogs (#519).
  await visit(page, `/invoices/${invoice.sourceId}/edit`);
  await page.getByRole("button", { name: "Edit Client" }).click();
  const editClient = page.getByRole("dialog", { name: "Edit Client" });
  await expect(editClient).toBeVisible();
  await expectNoSeriousViolations(page, "Edit Client dialog", testInfo);
  await page.keyboard.press("Escape");
  await expect(editClient).toBeHidden();
  await page
    .getByRole("combobox", { name: "Tax", exact: true })
    .first()
    .selectOption({ label: "+ Create Tax" });
  const createTax = page.getByRole("dialog", { name: "Create Tax" });
  await expect(createTax).toBeVisible();
  await expectNoSeriousViolations(page, "Create Tax dialog", testInfo);
});

test("a dialog opens with Enter, keeps Tab inside, and Escape returns focus", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 75);
  await visit(page, `/invoices/${invoice.sourceId}`);

  const opener = page.getByRole("button", { name: "Send..." });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /^Send Invoice/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");

  // Focus moved into the dialog and stays there through more Tabs than it has controls.
  const insideDialog = () =>
    page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  await expect.poll(insideDialog).toBe(true);
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press("Tab");
    expect(await insideDialog(), `focus left the dialog after ${i + 1} Tabs`).toBe(true);
  }
  await page.keyboard.press("Shift+Tab");
  expect(await insideDialog()).toBe(true);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("signed-out pages have no serious accessibility violations", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 210);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);

  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const anon = await context.newPage();

  for (const path of ["/login", "/recovery"]) {
    await anon.goto(path);
    await expect(anon.getByRole("heading").first()).toBeVisible();
    await expectNoSeriousViolations(anon, path, testInfo);
  }

  await anon.goto(url);
  await expect(anon.getByRole("main")).toContainText("$210.00");
  await expectNoSeriousViolations(anon, "client invoice view", testInfo);

  // The client portal: sign-in page, then signed in through the emailed one-time link.
  await anon.goto("/portal");
  await expect(anon.getByLabel("Email")).toBeVisible();
  await expectNoSeriousViolations(anon, "portal sign-in", testInfo);

  await signInToPortal(anon, client.email);
  await expect(anon.getByRole("main")).toContainText(client.organization);
  await expectNoSeriousViolations(anon, "signed-in portal", testInfo);

  // Its tabs: one Tab stop, arrow keys move between them and select (issue #415). Each tab's
  // table is checked too (their action columns have a translated, visually hidden header).
  const tabs = anon.getByRole("tablist").first().getByRole("tab");
  const count = await tabs.count();
  expect(count).toBeGreaterThan(1);
  await expect(anon.getByRole("tablist").first().locator('[role="tab"][tabindex="0"]')).toHaveCount(
    1,
  );
  await tabs.first().click();
  for (let i = 1; i < count; i++) {
    await anon.keyboard.press("ArrowRight");
    await expect(tabs.nth(i)).toBeFocused();
    await expect(tabs.nth(i)).toHaveAttribute("aria-selected", "true");
    await expectNoSeriousViolations(anon, `portal tab ${i + 1}`, testInfo);
  }
  await anon.keyboard.press("Home");
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await context.close();
});

test("row menus, folder tabs and section toggles work from the keyboard", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 64);

  // A row's More Actions menu: Escape closes it and focus goes back to its button; arrows move.
  await page.goto("/invoices");
  const row = page.getByRole("row").filter({ hasText: invoice.invoiceNumber });
  const more = row.getByRole("button", { name: "More Actions" });
  await row.hover();
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  const items = row.locator(".menu button");
  await items.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row.locator(".menu")).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute("aria-expanded", "false");

  // Folder tabs on the client's page: only the selected tab is a Tab stop; arrows select.
  await visit(page, `/clients/${client.sourceId}`);
  const tablist = page.getByRole("tablist").first();
  await expect(tablist.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
  const selected = tablist.locator('[role="tab"][aria-selected="true"]');
  await selected.focus();
  const before = await selected.textContent();
  await page.keyboard.press("ArrowRight");
  const now = tablist.locator('[role="tab"][aria-selected="true"]');
  await expect(now).not.toHaveText(before ?? "");
  await expect(now).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tablist.locator('[role="tab"][aria-selected="true"]')).toHaveText(before ?? "");

  // History and Comments on the invoice is a button that says whether it's open.
  await visit(page, `/invoices/${invoice.sourceId}`);
  const toggle = page.getByRole("button", { name: /History and Comments/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
});

test("list rows: Open and the row actions are reachable both ways from the keyboard", async ({
  page,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 81);
  await page.goto("/invoices");
  const row = page.getByRole("row").filter({ hasText: invoice.invoiceNumber });
  await expect(row).toHaveCount(1);
  const more = row.getByRole("button", { name: "More Actions" });

  // Tab from the row's checkbox: first the Open button (visible once focused), then the actions.
  await row.getByRole("checkbox").focus();
  await page.keyboard.press("Tab");
  const open = row.getByRole("button", { name: /^Open\b/ });
  await expect(open).toBeFocused();
  await expect(open).toBeVisible();
  // Shift+Tab back from whatever follows the row's last action lands on More Actions.
  await more.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(more).toBeFocused();
  await expect(row.locator(".ui-row-hover-pill-last")).toHaveCSS("opacity", "1");

  // The row's menu is a WAI-ARIA menu: Enter opens it on its first item, End / Home jump, and
  // Tab out of it closes it.
  await page.keyboard.press("Enter");
  const menu = row.getByRole("menu");
  await expect(menu).toBeVisible();
  const items = menu.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");

  // Open goes to the invoice.
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
});

test("closing a dialog opened from a menu returns focus to the menu's button", async ({ page }) => {
  await visit(page, "/invoices");
  const more = page.getByRole("button", { name: "More Actions" }).first();
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.getByRole("menuitem", { name: "Export Invoices" }).press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
});

test("Time Tracking's Choose a date button opens the shared calendar", async ({ page }) => {
  await visit(page, "/time-tracking");
  const choose = page.getByRole("button", { name: "Choose a date", exact: true });
  await choose.click();
  const calendar = page.getByRole("dialog", { name: "Choose a date" });
  await expect(calendar).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(calendar).toBeHidden();
  await expect(choose).toBeFocused();
});

/**
 * Date fields (#504): one shared field everywhere, a text box with a single name and a calendar
 * button. Chrome's native date input exposes its parts as spinbuttons named Year, Month and Day,
 * which screen readers read on top of the label ("Year Year").
 */
async function expectAccessibleDateFields(page: Page, label: string) {
  await expect(page.locator('input[type="date"]'), `${label}: native date input`).toHaveCount(0);
  await expect(page.getByRole("spinbutton"), `${label}: date part spinbuttons`).toHaveCount(0);
  const fields = page.locator(".date-input input");
  const count = await fields.count();
  expect(count, `${label}: date fields`).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const field = fields.nth(i);
    if (!(await field.isVisible())) continue;
    // Named once, by its label: never empty, never a word said twice in a row.
    await expect(field).toHaveAccessibleName(/\S/);
    await expect(field).not.toHaveAccessibleName(/\b(\w+) \1\b/i);
    await expect(field).toHaveAttribute("type", "text");
  }
}

test("date fields have one name, take typed dates, and open a calendar", async ({
  page,
}, testInfo) => {
  for (const path of ["/expenses/new", "/settings/accounting", "/bills/new"]) {
    await visit(page, path);
    await expectAccessibleDateFields(page, path);
    await expectNoSeriousViolations(page, `${path} date fields`, testInfo);
  }

  await visit(page, "/expenses/new");
  const date = page.getByRole("textbox", { name: "Expense Date" });
  await expect(date).toHaveAccessibleName("Expense Date");

  // Shown in the business's date format (en-US here, #544). Typed that way or as YYYY-MM-DD, and
  // tidied into the format when the field is left.
  await date.fill("2026-03-31");
  await date.press("Tab");
  await expect(date).toHaveValue("03/31/2026");
  await date.fill("4/5/2026");
  await date.press("Tab");
  await expect(date).toHaveValue("04/05/2026");
  await date.fill("2026/4/5");
  await date.press("Tab");
  await expect(date).toHaveValue("04/05/2026");

  // An impossible date is refused the way the API refuses it, and the error is tied to the field.
  await date.fill("02/30/2026");
  await date.press("Tab");
  const refusal = page.getByRole("alert").filter({ hasText: "02/30/2026 isn't a real date" });
  await expect(refusal).toBeVisible();
  await expect(date).toHaveAttribute("aria-invalid", "true");
  await expect(date).toHaveAccessibleDescription(/02\/30\/2026 isn't a real date/);
  await expect(date).toHaveValue("04/05/2026");
  await date.fill("04/06/2026");
  await expect(refusal).toHaveCount(0);
  await expect(date).not.toHaveAttribute("aria-invalid", "true");

  // The calendar button: opens on the chosen day, arrows move, Enter picks, focus comes back.
  const choose = page
    .locator(".date-input")
    .filter({ has: date })
    .getByRole("button", { name: "Choose date" });
  await choose.focus();
  await page.keyboard.press("Enter");
  const calendar = page.getByRole("dialog", { name: "Choose date" });
  await expect(calendar).toBeVisible();
  await expectNoSeriousViolations(page, "open calendar", testInfo);
  await expect(calendar.locator('[data-day="2026-04-06"]')).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await expect(calendar.locator('[data-day="2026-04-14"]')).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(calendar).toBeHidden();
  await expect(date).toHaveValue("04/14/2026");
  await expect(choose).toBeFocused();
});

test("a project's Reports tab, team picker and invite have no serious accessibility violations", async ({
  page,
}, testInfo) => {
  const project = await create(page, "projects", { title: uniq("A11y Project") });
  await create(page, "timeEntries", {
    projectSourceId: project.sourceId,
    duration: 3600,
    billable: false,
    isLogged: true,
    startedAt: `${today()}T12:00:00`,
  });
  await visit(page, `/projects/${project.sourceId}`);
  const chart = page.getByRole("region", { name: "Hours Logged" });
  await chart.getByRole("button", { name: "Show table" }).click();
  await page.getByRole("tab", { name: "Reports" }).click();
  await expect(page.getByRole("heading", { name: "Time by Team Member" })).toBeVisible();
  await expectNoSeriousViolations(page, "Project Reports tab", testInfo);

  await page.getByRole("button", { name: "Manage Team" }).click();
  const team = page.getByRole("dialog", { name: /^Team — / });
  await expect(team.getByLabel("Search team members")).toBeVisible();
  await expectNoSeriousViolations(page, "Project team picker", testInfo);
  await team.getByRole("button", { name: "Invite a Team Member" }).click();
  await expect(page.getByRole("dialog", { name: /^Invite a Team Member to/ })).toBeVisible();
  await expectNoSeriousViolations(page, "Invite to project dialog", testInfo);
});
