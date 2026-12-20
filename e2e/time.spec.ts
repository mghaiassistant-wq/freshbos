import { api, create, createClient, expect, test, uniq } from "./helpers";

test("time entry, Generate Invoice review, then the invoice", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });

  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).click();
  // The client picker searches clients on the server as you type (#492).
  await page.getByRole("combobox", { name: "Client", exact: true }).click();
  await page.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await page.getByRole("option").filter({ hasText: client.organization }).first().click();
  await page.getByLabel("Project", { exact: true }).selectOption({ label: project.title });
  const note = uniq("Homepage wireframes");
  await page.getByLabel("Note", { exact: true }).fill(note);
  await page.getByLabel("Time (H:MM)").fill("2:30");
  await page.getByRole("checkbox", { name: "Billable" }).check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const entry = page.getByRole("row").filter({ hasText: note });
  await expect(entry).toContainText(/2:30\s*Unbilled/);

  await page.getByRole("button", { name: "Generate Invoice" }).first().click();
  const chooser = page.getByRole("dialog", { name: "Generate Invoice: Choose a Client" });
  await expect(chooser.getByRole("radiogroup", { name: "Client" })).toBeVisible();
  // The search box shows once there are many clients (a full run makes plenty).
  const search = chooser.getByRole("searchbox", { name: "Search clients" });
  if (await search.isVisible()) await search.fill(client.organization);
  await chooser.getByRole("radio", { name: `${client.organization} 2h 30m · $225.00` }).check();
  await chooser.getByRole("button", { name: "Continue" }).click();
  const review = page.getByRole("dialog", {
    name: `Review Unbilled Time for ${client.organization}`,
  });
  await expect(
    review.getByRole("checkbox", { name: `${project.title} 2h 30m · $225.00` }),
  ).toBeChecked();
  await expect(review).toContainText(`${note} (2.5 h × $90.00, project rate)`);
  await expect(review).toContainText(/Invoice Total:\s*\$225\.00/);
  await review.getByRole("button", { name: "Create Draft Invoice" }).click();

  await expect(page).toHaveURL(/\/invoices\/\d+/);
  await expect(page.getByRole("main")).toContainText(client.organization);
  await expect(page.getByRole("main")).toContainText("$225.00");
  const id = /\/invoices\/(\d+)/.exec(page.url())![1];
  const { data: invoice } = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(invoice).toMatchObject({
    clientSourceId: client.sourceId,
    amount: "225.00",
    status: "draft",
  });

  // The time is billed now, so it isn't offered again.
  await page.goto("/time-tracking");
  const billed = page.getByRole("row").filter({ hasText: note });
  await expect(billed).toContainText(/Billed/);
  await expect(billed).not.toContainText(/Unbilled/);
});

// When the calendar views' entries fail to load, Day and Week say so with Retry instead of an empty
// day and 0:00 totals, like the All tab (#540).
test("Day, Week and Month views show a failed load with Retry", async ({ page }) => {
  let fail = true;
  await page.route(/\/api\/time-entries\/list\?.*window=1/, (route) =>
    fail
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Internal error" }),
        })
      : route.fallback(),
  );
  await page.goto("/time-tracking");
  const failed = page.getByRole("alert").filter({ hasText: "Couldn't load time entries." });
  // While the 500 is retried, the day says it's loading, not "No time logged" and 0:00 (#660).
  await expect(page.getByText("Loading…").first()).toBeVisible();
  await expect(page.getByText(/No time logged on/)).toHaveCount(0);
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toHaveCount(0);
  // A 500 is retried twice before the query fails.
  await expect(failed).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/No time logged on/)).toHaveCount(0);
  await expect(page.getByText("Daily Total: —")).toBeVisible();

  await page.getByRole("tab", { name: "Week" }).click();
  await expect(failed).toBeVisible();
  await expect(page.getByText(/No time logged this week/)).toHaveCount(0);

  // Month's day panel: no 0:00 total and no "No entries logged" line.
  await page.getByRole("tab", { name: "Month" }).click();
  await expect(page.getByRole("heading", { name: /^Entries for .*\(—\)$/ })).toBeVisible();
  await expect(page.getByText(/No entries logged on/)).toHaveCount(0);

  fail = false;
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(failed).toHaveCount(0);
  await page.getByRole("tab", { name: "Day" }).click();
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toBeVisible();
});

// A window that hasn't loaded yet, while its load is retried, says it's loading: not the previous
// window's entries standing in as an empty day (#660).
test("going to a window that hasn't loaded shows Loading while it's retried", async ({ page }) => {
  let fail = false;
  await page.route(/\/api\/time-entries\/list\?.*window=1/, (route) =>
    fail
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Internal error" }),
        })
      : route.fallback(),
  );
  await page.goto("/time-tracking");
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toBeVisible();
  fail = true;
  await page.getByRole("tab", { name: "Month" }).click();
  for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Previous period" }).click();
  await page.getByRole("tab", { name: "Day" }).click();
  await expect(page.getByText("Loading…").first()).toBeVisible();
  await expect(page.getByText(/No time logged on/)).toHaveCount(0);
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toHaveCount(0);
  await expect(
    page.getByRole("alert").filter({ hasText: "Couldn't load time entries." }),
  ).toBeVisible({ timeout: 20_000 });
});

// At 390px the Week view's load error and Retry sit outside the wide week table, in full (#660).
test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("Week shows a failed load with Retry in full", async ({ page }) => {
    await page.route(/\/api\/time-entries\/list\?.*window=1/, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Internal error" }),
      }),
    );
    await page.goto("/time-tracking");
    await page.getByRole("tab", { name: "Week" }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Couldn't load time entries." });
    await expect(failed).toBeVisible({ timeout: 20_000 });
    // Not inside the week table, which is wider than the screen and scrolls sideways.
    await expect(page.locator("table").getByRole("alert")).toHaveCount(0);
    const retry = failed.getByRole("button", { name: "Retry" });
    await expect(retry).toBeInViewport({ ratio: 1 });
    const box = await retry.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  });
});
