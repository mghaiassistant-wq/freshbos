import { api, create, createClient, expect, test, today, uniq } from "./helpers";

test("project services, time per service, Hours Logged, Reports and the team picker", async ({
  page,
}) => {
  const client = await createClient(page);
  const design = await create(page, "services", { name: uniq("Design") });
  const build = await create(page, "services", { name: uniq("Build") });
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    serviceIds: [design.sourceId],
  });
  const projectId = String(project.sourceId);
  for (const [serviceSourceId, duration, billable] of [
    [design.sourceId, 7200, true],
    [design.sourceId, 1800, false],
    [build.sourceId, 3600, true],
  ] as const) {
    await create(page, "timeEntries", {
      projectSourceId: projectId,
      clientSourceId: client.sourceId,
      serviceSourceId,
      duration,
      billable,
      isLogged: true,
      startedAt: `${today()}T12:00:00`,
    });
  }

  await page.goto(`/projects/${projectId}`);
  // Hours Logged chart, with the same numbers as a table.
  const chart = page.getByRole("region", { name: "Hours Logged" });
  await expect(chart).toContainText("3.5 hours");
  await chart.getByRole("button", { name: "Show table" }).click();
  await expect(chart.getByRole("table")).toContainText("3");
  await expect(chart.getByRole("table")).toContainText("0.5");

  // Services & Rates: the project's service, plus time logged to another; rows open their time.
  await page.getByRole("tab", { name: /Services & Rates/ }).click();
  const designRow = page.getByRole("row").filter({ hasText: design.name });
  await expect(designRow).toContainText("2h 30m");
  await designRow.getByRole("button", { name: /View 2 time entries/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "only" })).toContainText(design.name);
  await expect(page.getByRole("heading", { name: /Time Entries \(2\)/ })).toBeVisible();
  await page.getByRole("button", { name: "Show all time" }).click();
  await expect(page.getByRole("heading", { name: /Time Entries \(3\)/ })).toBeVisible();

  // Reports: time by service and team member, and the project-only reports.
  await page.getByRole("tab", { name: "Reports" }).click();
  await expect(page.getByRole("heading", { name: "Time by Service" })).toBeVisible();
  await page.getByRole("link", { name: "Time Entry Details report" }).click();
  await expect(page).toHaveURL(/\/reports\/time-entry-details\?.*project=/);
  await expect(page.getByRole("main")).toContainText(project.title);
  await expect(page.getByRole("button", { name: "Show all projects" })).toBeVisible();

  // Manage Team: search, role filter, and invite someone straight onto the project.
  await page.goto(`/projects/${projectId}`);
  await page.getByRole("button", { name: "Manage Team" }).click();
  const team = page.getByRole("dialog", { name: /^Team — / });
  await team.getByRole("button", { name: "Invite a Team Member" }).click();
  const invite = page.getByRole("dialog", { name: /^Invite a Team Member to/ });
  const email = `${uniq("pat")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/g, "")}@example.com`;
  await invite.getByLabel("First name").fill("Pat");
  await invite.getByLabel("Last name").fill("Example");
  await invite.getByLabel("Email").fill(email);
  await invite.getByLabel("Role").selectOption("contractor");
  await invite.getByRole("button", { name: "Send Invite" }).click();
  await expect(team).toBeVisible();
  await team.getByLabel("Search team members").fill(email);
  await team.getByLabel("Role").selectOption("contractor");
  await expect(team.getByRole("checkbox", { name: "Pat Example" })).toBeChecked();
  const { data: members } = await api(page, "GET", "/api/team-members");
  const pat = (members as Array<{ email: string; assignedProjectIds: string[] }>).find(
    (m) => m.email === email,
  );
  expect(pat?.assignedProjectIds).toContain(projectId);
  await team.getByRole("button", { name: "Clear" }).click();
  await expect(team.getByRole("checkbox", { name: "Pat Example" })).not.toBeChecked();
  await team.getByRole("button", { name: "Select All" }).click();
  await expect(team.getByRole("checkbox", { name: "Pat Example" })).toBeChecked();
});

test("reply to a project discussion post", async ({ page }) => {
  const project = await create(page, "projects", { title: uniq("Discussion project") });
  await page.goto(`/projects/${project.sourceId}`);
  await page.getByRole("tab", { name: "Discussion" }).click();
  const post = uniq("Kickoff notes");
  await page.getByLabel("Write a post").fill(post);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const item = page.getByRole("listitem").filter({ hasText: post });
  await item.getByRole("button", { name: /^Reply/ }).click();
  const reply = uniq("Thanks");
  await item.getByRole("textbox", { name: /^Reply to/ }).fill(reply);
  await item.getByRole("button", { name: "Post reply" }).click();
  await expect(item.getByRole("list", { name: /^Replies to/ })).toContainText(reply);
});
